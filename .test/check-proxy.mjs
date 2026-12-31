#!/usr/bin/env node
/**
 * 出站代理自测（不联网）。
 *
 * 用本机一个假 HTTP 代理验证 core/http.js：
 *   - 设置里的 proxyUrl 生效（HTTP 目标走绝对 URL 请求，带 Proxy-Authorization）；
 *   - 响应是标准 Response：text() / json() / 流式 body 都能正常消费；
 *   - 本机地址（127.0.0.1）永远直连，不走代理；
 *   - 强制直连（'direct'）真的不经过代理；
 *   - 超时抛出 TimeoutError、代理连不上抛 TypeError('fetch failed') + cause.code；
 *   - socks5:// 之类的无效代理地址被识别为非法。
 *
 * 用法：node .test/check-proxy.mjs
 */
import { cleanupTmp } from './lib/recycle.mjs'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'mapi-proxy-'))
process.env.MANAGE_API_HOME = home

let pass = 0
let fail = 0
const check = (name, ok, extra = '') => {
  if (ok) {
    pass += 1
    console.log(`  ok ${name}`)
  } else {
    fail += 1
    console.log(`  FAIL ${name} ${extra}`)
  }
}

const seen = []
const proxy = createServer((req, res) => {
  seen.push({
    url: req.url,
    method: req.method,
    host: req.headers.host,
    auth: req.headers['proxy-authorization'],
    body: null,
  })
  if (req.url.endsWith('/slow')) return // 故意不响应，测超时
  if (req.url.endsWith('/stream')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream' })
    res.write('data: one\n\n')
    setTimeout(() => res.end('data: [DONE]\n\n'), 20)
    return
  }
  const chunks = []
  req.on('data', (c) => chunks.push(c))
  req.on('end', () => {
    seen[seen.length - 1].body = Buffer.concat(chunks).toString()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ ok: true, url: req.url, method: req.method }))
  })
})
await new Promise((resolve) => proxy.listen(0, '127.0.0.1', resolve))
const proxyPort = proxy.address().port

const local = createServer((req, res) => res.end('local-ok'))
await new Promise((resolve) => local.listen(0, '127.0.0.1', resolve))
const localPort = local.address().port

// 先引入 store（副作用会装上代理版 fetch），再拿 http 里的解析函数
const store = await import('../core/store.js')
const { normalizeProxyUrl } = await import('../core/http.js')

try {
  console.log('1) 代理地址解析')
  check('空 = 自动', normalizeProxyUrl('').kind === 'auto')
  check('direct = 强制直连', normalizeProxyUrl('direct').kind === 'direct')
  check('system = 跟随系统', normalizeProxyUrl('system').kind === 'system')
  check('裸主机端口补 http://', normalizeProxyUrl('127.0.0.1:7890')?.text === 'http://127.0.0.1:7890')
  check('带账号密码保留', normalizeProxyUrl('http://u:p@127.0.0.1:7890/')?.text === 'http://u:p@127.0.0.1:7890')
  check('socks5 视为非法', normalizeProxyUrl('socks5://127.0.0.1:1080') === null)

  console.log('2) 设置里的 proxyUrl 生效')
  const db = await store.readDb()
  check('默认 proxyUrl 为空串', db.settings.proxyUrl === '')
  await store.mutate((live) => {
    live.settings.proxyUrl = `http://u:p@127.0.0.1:${proxyPort}`
  })

  const r1 = await fetch('http://proxy-target.invalid/api/v1/settings/public', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
    body: JSON.stringify({ hello: 'world' }),
  })
  const j1 = await r1.json()
  check('经代理返回 200', r1.status === 200 && j1.ok === true)
  check('请求行是绝对 URL', seen[0]?.url === 'http://proxy-target.invalid/api/v1/settings/public', seen[0]?.url)
  check('Host 是目标站点', seen[0]?.host === 'proxy-target.invalid')
  check('带 Proxy-Authorization', seen[0]?.auth === `Basic ${Buffer.from('u:p').toString('base64')}`)
  check('POST body 原样送达', seen[0]?.body === '{"hello":"world"}')

  console.log('3) 流式响应可被 for await 消费')
  const r2 = await fetch('http://proxy-target.invalid/stream')
  let chunks = ''
  for await (const chunk of r2.body) chunks += Buffer.from(chunk).toString()
  check('SSE 两段都收到', chunks === 'data: one\n\ndata: [DONE]\n\n', JSON.stringify(chunks))

  console.log('4) 本机地址直连、不经过代理')
  const hitsBefore = seen.length
  const r3 = await fetch(`http://127.0.0.1:${localPort}/x`)
  check('localhost 请求成功', (await r3.text()) === 'local-ok')
  check('代理没有收到 localhost 请求', seen.length === hitsBefore)

  console.log('5) 强制直连不经过代理')
  await store.mutate((live) => {
    live.settings.proxyUrl = 'direct'
  })
  let directFailed = null
  try {
    await fetch('http://proxy-target.invalid/x', { signal: AbortSignal.timeout(3000) })
  } catch (error) {
    directFailed = error
  }
  check('direct 时不再走代理（请求失败）', Boolean(directFailed))
  check('代理没收到 direct 的请求', seen.length === hitsBefore)

  console.log('6) 超时与连接失败语义')
  await store.mutate((live) => {
    live.settings.proxyUrl = `http://127.0.0.1:${proxyPort}`
  })
  let timeoutError = null
  try {
    await fetch('http://proxy-target.invalid/slow', { signal: AbortSignal.timeout(80) })
  } catch (error) {
    timeoutError = error
  }
  check('超时抛 TimeoutError', timeoutError?.name === 'TimeoutError', timeoutError?.name)

  await store.mutate((live) => {
    live.settings.proxyUrl = 'http://127.0.0.1:1'
  })
  let refused = null
  try {
    await fetch('http://proxy-target.invalid/x', { signal: AbortSignal.timeout(3000) })
  } catch (error) {
    refused = error
  }
  check('代理连不上抛 TypeError(fetch failed)', refused?.name === 'TypeError' && refused?.message === 'fetch failed')
  check('cause.code 保留 ECONNREFUSED', refused?.cause?.code === 'ECONNREFUSED', refused?.cause?.code)
} finally {
  proxy.close()
  local.close()
  await cleanupTmp(home)
}

console.log(`\n${pass} 通过，${fail} 失败`)
if (fail > 0) process.exit(1)
