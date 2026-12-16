/**
 * 出站 HTTP 代理支持。
 *
 * 背景：部分站点（如 tntapi.com）的 Cloudflare 会拦截本机直连——TLS 握手被重置
 * （ECONNRESET）或返回 403，而浏览器因为走系统代理（Clash / FlClash 等）能正常访问。
 * 网关的 Node 进程默认直连，既不读 Windows 系统代理，也没有地方配代理地址，
 * 于是这些站点的登录、余额、探针、网关转发全部失败。
 *
 * 做法：把 globalThis.fetch 包一层，调用方一行都不用改。
 *   - 没有代理、目标命中 NO_PROXY 或是本机地址 → 原样调用 Node 原生 fetch，零行为变化；
 *   - 配了 HTTP(S) 代理 → 用 node:http / node:https 走代理：https 目标先 CONNECT 建隧道
 *     再 TLS，http 目标用标准绝对 URL 请求；返回真正的 Response（body 是 Web Stream），
 *     调用方照旧用 .text() / .json() / .body.getReader() / for await 消费。
 *
 * 代理来源优先级：
 *   1. 设置 settings.proxyUrl：
 *        ''       自动：环境变量 → Windows 系统代理 → 直连
 *        'system' 只跟随 Windows 系统代理
 *        'direct' 强制直连
 *        http://主机:端口（也接受 user:pass@ 与 https:// 代理）
 *   2. 环境变量 HTTPS_PROXY / HTTP_PROXY / ALL_PROXY（大小写都认）
 *   3. Windows 系统代理（注册表 Internet Settings；其它平台跳过）
 *
 * 只支持 HTTP(S) 代理（Clash / FlClash 的混合端口 7890 就是 HTTP 代理），
 * 不支持 socks5://——遇到会按无效地址处理，设置页保存时会直接报错。
 */
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { execFile } from 'node:child_process'

const DIRECT_VALUES = new Set(['direct', 'off', 'none', '直连'])
const PROXY_SCHEMES = new Set(['http:', 'https:'])

let installed = false
let nativeFetch = null

/** 把 fetch 换成带代理感知的版本。幂等，可重复调用。 */
export function installProxyFetch() {
  if (installed) return
  installed = true
  nativeFetch = typeof globalThis.fetch === 'function' ? globalThis.fetch.bind(globalThis) : null
  if (!nativeFetch) return
  globalThis.fetch = (input, init) => fetchWithProxy(input, init)
}

/**
 * 解析代理设置值。
 * @returns {{kind:'auto'|'direct'|'system'|'url', text:string, url?:URL}|null} null = 格式无效
 */
export function normalizeProxyUrl(raw) {
  const text = String(raw ?? '').trim()
  if (!text) return { kind: 'auto', text: '' }
  const lower = text.toLowerCase()
  if (DIRECT_VALUES.has(lower)) return { kind: 'direct', text: 'direct' }
  if (lower === 'system') return { kind: 'system', text: 'system' }
  let candidate = text
  if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(candidate)) candidate = `http://${candidate}`
  let url
  try {
    url = new URL(candidate)
  } catch {
    return null
  }
  if (!PROXY_SCHEMES.has(url.protocol) || !url.hostname) return null
  return { kind: 'url', text: candidate.replace(/\/+$/, ''), url }
}

function envProxyRaw(protocol) {
  const env = process.env
  const httpsVars = [env.HTTPS_PROXY, env.https_proxy]
  const httpVars = [env.HTTP_PROXY, env.http_proxy]
  const allVars = [env.ALL_PROXY, env.all_proxy]
  const list = protocol === 'https:' ? [...httpsVars, ...allVars] : [...httpVars, ...allVars]
  for (const value of list) {
    const text = String(value || '').trim()
    if (text) return text
  }
  return ''
}

function noProxyList() {
  return String(process.env.NO_PROXY || process.env.no_proxy || '')
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

let systemProxyCache = { at: 0, value: '' }

/** 读 Windows 系统代理（HKCU Internet Settings）。非 Windows 直接返回空。 */
function readSystemProxyRaw() {
  if (process.platform !== 'win32') return Promise.resolve('')
  if (Date.now() - systemProxyCache.at < 15000) return Promise.resolve(systemProxyCache.value)
  return new Promise((resolve) => {
    execFile(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { timeout: 2000, windowsHide: true },
      (error, stdout) => {
        if (error || !stdout) {
          systemProxyCache = { at: Date.now(), value: '' }
          return resolve('')
        }
        const enabled = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout)
        if (!enabled || parseInt(enabled[1], 16) === 0) {
          systemProxyCache = { at: Date.now(), value: '' }
          return resolve('')
        }
        const server = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout)
        if (!server) {
          systemProxyCache = { at: Date.now(), value: '' }
          return resolve('')
        }
        const raw = server[1].trim()
        // 可能是 "127.0.0.1:7890"，也可能是 "http=127.0.0.1:7890;https=127.0.0.1:7890;ftp=..."
        let address = raw
        if (raw.includes('=')) {
          const map = {}
          for (const part of raw.split(';')) {
            const index = part.indexOf('=')
            if (index > 0) map[part.slice(0, index).trim().toLowerCase()] = part.slice(index + 1).trim()
          }
          address = map.https || map.http || Object.values(map)[0] || ''
        }
        const value = address
          ? /^[a-z][a-z0-9+.-]*:\/\//i.test(address)
            ? address
            : `http://${address}`
          : ''
        systemProxyCache = { at: Date.now(), value }
        resolve(value)
      },
    )
  })
}

async function readSettingsProxyRaw() {
  try {
    // 动态引入避免 store.js → http.js → store.js 的静态循环依赖
    const { readDbCached } = await import('./store.js')
    const db = await readDbCached()
    return String(db?.settings?.proxyUrl ?? '').trim()
  } catch {
    return ''
  }
}

/** 当前生效的代理配置。 */
async function resolveProxyConfig(target) {
  const settings = normalizeProxyUrl(await readSettingsProxyRaw())
  if (settings && settings.kind === 'direct') return { url: null }
  if (settings && settings.kind === 'url') return { url: settings.url }
  if (settings && settings.kind === 'system') {
    const parsed = normalizeProxyUrl(await readSystemProxyRaw())
    return { url: parsed && parsed.kind === 'url' ? parsed.url : null }
  }
  const envRaw = envProxyRaw(target.protocol)
  if (envRaw) {
    const parsed = normalizeProxyUrl(envRaw)
    if (parsed && parsed.kind === 'url') return { url: parsed.url }
  }
  const parsedSystem = normalizeProxyUrl(await readSystemProxyRaw())
  return { url: parsedSystem && parsedSystem.kind === 'url' ? parsedSystem.url : null }
}

function isLocalHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  return host === 'localhost' || host === '::1' || /^127\./.test(host)
}

function shouldBypass(url) {
  if (isLocalHost(url.hostname)) return true
  const host = String(url.hostname || '').toLowerCase().replace(/^\[|\]$/g, '')
  const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80))
  for (const raw of noProxyList()) {
    let entry = raw.toLowerCase()
    if (entry === '*') return true
    entry = entry.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
    let entryHost = entry
    let entryPort = ''
    const colon = entry.lastIndexOf(':')
    if (colon > -1 && !entry.includes(']')) {
      const tail = entry.slice(colon + 1)
      if (/^\d+$/.test(tail)) {
        entryHost = entry.slice(0, colon)
        entryPort = tail
      }
    }
    if (entryPort && Number(entryPort) !== port) continue
    entryHost = entryHost.replace(/^\[|\]$/g, '')
    if (entryHost.startsWith('.')) {
      if (host === entryHost.slice(1) || host.endsWith(entryHost)) return true
    } else if (host === entryHost || host.endsWith(`.${entryHost}`)) {
      return true
    }
  }
  return false
}

function abortReason(signal) {
  if (signal && signal.reason !== undefined) return signal.reason
  return new DOMException('This operation was aborted', 'AbortError')
}

function isAbortError(error) {
  if (!error) return false
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return true
  return typeof DOMException !== 'undefined' && error instanceof DOMException
}

function wrapFetchError(cause) {
  return new TypeError('fetch failed', { cause })
}

function normalizeHeaders(input) {
  const out = {}
  if (!input) return out
  if (Array.isArray(input)) {
    for (const pair of input) {
      if (Array.isArray(pair) && pair.length >= 2) out[String(pair[0]).toLowerCase()] = String(pair[1])
    }
    return out
  }
  if (typeof input.forEach === 'function' && typeof input.get === 'function' && typeof input.entries === 'function') {
    for (const [key, value] of input.entries()) out[String(key).toLowerCase()] = String(value)
    return out
  }
  if (typeof input === 'object') {
    for (const [key, value] of Object.entries(input)) {
      if (value !== undefined && value !== null) out[String(key).toLowerCase()] = String(value)
    }
  }
  return out
}

function normalizeBody(body) {
  if (body === undefined || body === null) return null
  if (typeof body === 'string') return Buffer.from(body)
  if (Buffer.isBuffer(body)) return body
  if (body instanceof Uint8Array) return Buffer.from(body)
  if (body instanceof ArrayBuffer) return Buffer.from(new Uint8Array(body))
  if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return Buffer.from(body.toString())
  throw new TypeError('fetch body 类型不受代理请求支持')
}

function hasHeader(headers, name) {
  return Object.prototype.hasOwnProperty.call(headers, name)
}

function proxyAuthHeader(proxy) {
  if (!proxy.username && !proxy.password) return ''
  const user = decodeURIComponent(proxy.username || '')
  const pass = decodeURIComponent(proxy.password || '')
  return `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`
}

function openTunnel(proxy, target, signal) {
  return new Promise((resolve, reject) => {
    const mod = proxy.protocol === 'https:' ? https : http
    const proxyPort = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80))
    const targetPort = Number(target.port || (target.protocol === 'https:' ? 443 : 80))
    const authority = `${target.hostname}:${targetPort}`
    const auth = proxyAuthHeader(proxy)
    const req = mod.request({
      host: proxy.hostname,
      port: proxyPort,
      method: 'CONNECT',
      path: authority,
      headers: { host: authority, ...(auth ? { 'proxy-authorization': auth } : {}) },
      agent: false,
    })
    let done = false
    const finish = (error, socket) => {
      if (done) {
        if (socket) socket.destroy()
        return
      }
      done = true
      if (signal) signal.removeEventListener('abort', onAbort)
      if (error) reject(error)
      else resolve(socket)
    }
    const onAbort = () => {
      const reason = abortReason(signal)
      req.destroy(reason)
      finish(reason)
    }
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
    }
    req.once('connect', (res, socket) => {
      if (res.statusCode !== 200) {
        socket.destroy()
        const error = new Error(`代理 CONNECT 失败（HTTP ${res.statusCode}）`)
        error.code = 'ERR_PROXY_CONNECT'
        return finish(error)
      }
      finish(null, socket)
    })
    req.once('error', (error) => finish(error))
    req.end()
  })
}

function waitForTls(socket, signal) {
  return new Promise((resolve, reject) => {
    let done = false
    const onAbort = () => {
      const reason = abortReason(signal)
      socket.destroy(reason)
      if (!done) {
        done = true
        reject(reason)
      }
    }
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
    }
    const cleanup = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    socket.once('secureConnect', () => {
      cleanup()
      if (!done) {
        done = true
        resolve()
      }
    })
    socket.once('error', (error) => {
      cleanup()
      if (!done) {
        done = true
        reject(error)
      }
    })
  })
}

async function rawRequest(target, opts, proxy) {
  const { signal } = opts
  if (signal && signal.aborted) throw abortReason(signal)
  const isHttps = target.protocol === 'https:'
  const targetPort = Number(target.port || (isHttps ? 443 : 80))
  const proxyPort = Number(proxy.port || (proxy.protocol === 'https:' ? 443 : 80))
  const auth = proxyAuthHeader(proxy)
  const headers = { ...opts.headers, host: target.host }
  let tlsSocket = null
  let mod
  let requestOptions
  if (isHttps) {
    const tunnel = await openTunnel(proxy, target, signal)
    tlsSocket = tls.connect({
      socket: tunnel,
      servername: isIP(target.hostname) ? undefined : target.hostname,
      ALPNProtocols: ['http/1.1'],
    })
    await waitForTls(tlsSocket, signal)
    mod = https
    requestOptions = {
      host: target.hostname,
      port: targetPort,
      path: target.pathname + target.search,
      method: opts.method,
      headers,
      // 自定义 socket：不要再设 agent（agent: false 会让 Node 忽略 createConnection）
      createConnection: () => tlsSocket,
    }
  } else {
    mod = proxy.protocol === 'https:' ? https : http
    requestOptions = {
      host: proxy.hostname,
      port: proxyPort,
      // HTTP 目标走代理的标准形式：请求行里放绝对 URL
      path: target.href,
      method: opts.method,
      headers: { ...headers, ...(auth ? { 'proxy-authorization': auth } : {}) },
      agent: false,
    }
  }

  return new Promise((resolve, reject) => {
    let settled = false
    let resRef = null
    const cleanupAbort = () => {
      if (signal) signal.removeEventListener('abort', onAbort)
    }
    const onAbort = () => {
      const reason = abortReason(signal)
      req.destroy(reason)
      if (resRef) resRef.destroy(reason)
      if (!settled) {
        settled = true
        cleanupAbort()
        reject(reason)
      }
    }
    const req = mod.request(requestOptions, (res) => {
      if (settled) {
        res.destroy()
        return
      }
      settled = true
      resRef = res
      // 响应流读完/关闭前保持监听：流式读取途中客户端取消也要能中断上游
      res.once('close', cleanupAbort)
      resolve({ res, req })
    })
    if (signal) {
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
    }
    req.once('error', (error) => {
      if (settled) return
      settled = true
      cleanupAbort()
      if (tlsSocket) tlsSocket.destroy()
      reject(error)
    })
    if (opts.body && opts.body.length > 0) req.write(opts.body)
    req.end()
  })
}

function toResponse(res, method) {
  const status = res.statusCode || 200
  const headers = new Headers()
  for (let i = 0; i < res.rawHeaders.length; i += 2) {
    headers.append(res.rawHeaders[i], res.rawHeaders[i + 1])
  }
  const noBody = method === 'HEAD' || status === 204 || status === 205 || status === 304
  if (noBody) {
    res.resume()
    return new Response(null, { status, statusText: res.statusMessage || '', headers })
  }
  return new Response(Readable.toWeb(res), { status, statusText: res.statusMessage || '', headers })
}

async function proxyFetch(target, init, proxy) {
  const signal = init.signal || null
  const redirectMode = init.redirect || 'follow'
  let method = String(init.method || 'GET').toUpperCase()
  const headers = normalizeHeaders(init.headers)
  let body = normalizeBody(init.body)
  if (body && !hasHeader(headers, 'content-length')) headers['content-length'] = String(body.length)
  let currentUrl = target

  try {
    for (let redirects = 0; ; redirects += 1) {
      const { res } = await rawRequest(currentUrl, { method, headers, body, signal }, proxy)
      const status = res.statusCode || 200
      const location = res.headers.location
      if (status >= 300 && status < 400 && location) {
        if (redirectMode === 'error') {
          res.resume()
          throw wrapFetchError(new Error(`unexpected redirect (HTTP ${status})`))
        }
        if (redirectMode === 'manual') return toResponse(res, method)
        if (redirects >= 20) {
          res.resume()
          throw wrapFetchError(new Error('too many redirects'))
        }
        let next
        try {
          next = new URL(location, currentUrl)
        } catch {
          res.resume()
          throw wrapFetchError(new Error('invalid redirect location'))
        }
        res.resume()
        // 跨源重定向不带认证信息（和浏览器 fetch 一致）
        if (next.origin !== currentUrl.origin) {
          delete headers.authorization
          delete headers.cookie
        }
        if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
          if (method !== 'GET' && method !== 'HEAD') {
            method = 'GET'
            body = null
            delete headers['content-length']
            delete headers['content-type']
          }
        }
        currentUrl = next
        continue
      }
      return toResponse(res, method)
    }
  } catch (error) {
    if (isAbortError(error) || (signal && signal.aborted)) {
      throw signal && signal.aborted ? abortReason(signal) : error
    }
    if (error && error.name === 'TypeError' && error.message === 'fetch failed') throw error
    throw wrapFetchError(error)
  }
}

/**
 * 带代理感知的 fetch。签名与原生 fetch 一致（支持 string / URL；Request 对象在有代理时
 * 退回原生 fetch，避免丢 body）。没有代理配置时与原生 fetch 完全相同。
 */
export async function fetchWithProxy(input, init = {}) {
  const base = nativeFetch || globalThis.fetch
  const isRequestObject = typeof input !== 'string' && !(input instanceof URL)
  const rawUrl =
    typeof input === 'string'
      ? input
      : input instanceof URL
        ? input.href
        : input && typeof input === 'object' && typeof input.url === 'string'
          ? input.url
          : String(input)
  let target
  try {
    target = new URL(rawUrl)
  } catch {
    return base(input, init)
  }
  if (target.protocol !== 'http:' && target.protocol !== 'https:') return base(input, init)
  // 本机地址永远直连：不触发代理、也不触发系统代理探测
  if (isLocalHost(target.hostname)) return base(input, init)
  if (isRequestObject) return base(input, init)

  let config
  try {
    config = await resolveProxyConfig(target)
  } catch {
    config = { url: null }
  }
  if (!config.url || shouldBypass(target)) return base(input, init)
  return proxyFetch(target, init, config.url)
}

// 模块加载即生效：所有 `fetch(...)` 调用（含后续新增的）都自动获得代理支持
installProxyFetch()
