/**
 * 「你去浏览器过验证，我自动把令牌捡回来」。
 *
 * 为什么需要它：北辰这类站的登录走 Cloudflare Turnstile，程序登录过不去
 * （站点认的是验证令牌，不是 UA）。但用户在浏览器里登录是没问题的——所以正确做法
 * 不是硬绕验证码，而是：**打开站点 → 用户自己过验证 → 我们轮询 Chrome 的 localStorage
 * 把新令牌捡回来 → 自动导入 → 自动跑续期链**。
 *
 * 行为：
 *   - POST capture-login：用系统浏览器打开该站登录页，后台每 2s 读一次 Chrome，最多 180s；
 *   - 读到**与库里不同**的 access/refresh 才导入（同一份不动，绝不覆盖）；
 *   - 导入后立刻跑续期链，能续就顺延、判绿；
 *   - 超时什么都不写（不覆盖现有令牌），只把 phase 记成 timeout。
 *
 * 安全：不打印、不返回任何令牌原文；同站并发直接拒（一站在跑就别再开一个）。
 */

import { spawn } from 'node:child_process'
import { readDb, mutate, decryptSecret } from '../store/store.js'
import { importProviderSession, revealAdminToken, isCaptchaError, markManualVerify } from '../model/inventory.js'
import { browserStorageDirs, toImportSession } from './chrome-local-storage.js'
import { selectUsableSession } from './browser-token-select.js'
import { runRenewChain } from './renew-chain.js'

const nowIso = () => new Date().toISOString()

/** 每个站最近一次捕获的状态（内存即可：刷新页面能看 phase，重启后视为 idle） */
const jobs = new Map()

const POLL_MS = 2000
const TIMEOUT_MS = 180000

/** 用系统默认浏览器打开一个 URL（只有 macOS 有可靠的一行命令） */
export function openInBrowser(url, { platform = process.platform, spawnImpl = spawn } = {}) {
  if (!/^https?:\/\//i.test(String(url || ''))) throw new Error('站点地址不合法，无法打开浏览器')
  const [cmd, args] = platform === 'darwin'
    ? ['open', [url]]
    : platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : ['xdg-open', [url]]
  return new Promise((resolve, reject) => {
    let child
    try {
      child = spawnImpl(cmd, args, { stdio: 'ignore', detached: true })
    } catch (error) {
      reject(new Error(`打不开系统浏览器（${cmd}）：${error.message}`))
      return
    }
    child.on?.('error', (error) => reject(new Error(`打不开系统浏览器（${cmd}）：${error.message}`)))
    // open/xdg-open 立刻就返回，不等它退出
    resolve({ cmd, args })
    child.unref?.()
  })
}

/** 该站的登录页：优先 siteUrl，退而求其次 baseUrl 的 origin */
export function loginPageOf(provider) {
  const raw = String((provider && (provider.siteUrl || provider.baseUrl || provider.apiBase)) || '').trim()
  if (!raw) return ''
  try {
    const url = new URL(raw)
    return `${url.origin}/login`
  } catch {
    return ''
  }
}

function browserHome() {
  return process.env.MANAGE_API_BROWSER_HOME || process.env.HOME || ''
}

/** 读本机 Chrome 里这个站的登录态；测试可注入 */
function readTokens(provider, options = {}) {
  if (typeof options.readTokens === 'function') return options.readTokens(provider)
  const home = browserHome()
  const dirs = browserStorageDirs(home).map((item) => item.dir)
  // 同站可能有多份（北辰：api 子域那份过期、根域那份有效），要按「未过期最新 → 只读校验通过」挑
  return selectUsableSession(provider, {
    homeDir: home,
    dirs,
    entriesByDir: options.entriesByDir,
    verify: options.verify,
  }).then((picked) => {
    if (!picked || !picked.usable) return null
    return { tokens: picked.tokens, source: picked.source || '', origin: picked.origin || '' }
  })
}

/**
 * 库里的令牌与 Chrome 里读到的这份是不是同一份。
 * access 和 refresh 都要比：站点可能只轮换了其中一个，只比 access 会当成「没更新」。
 */
async function isSameAsStored(provider, tokens) {
  const nextAccess = tokens && tokens.accessToken
  if (!nextAccess) return true
  const current = await revealAdminToken(provider.id).catch(() => null)
  if (!current || nextAccess !== current) return false
  const nextRefresh = tokens.refreshToken || null
  const storedRefresh = provider.refreshTokenEnc
    ? await decryptSecret(provider.refreshTokenEnc).catch(() => null)
    : null
  return String(nextRefresh || '') === String(storedRefresh || '')
}

export function captureStatus(providerId) {
  const job = jobs.get(providerId)
  if (!job) return { phase: 'idle' }
  return {
    phase: job.phase,
    startedAt: job.startedAt ? new Date(job.startedAt).toISOString() : null,
    at: job.at || null,
    detail: job.detail || null,
    expiresAt: job.expiresAt || null,
    elapsedMs: job.startedAt ? Date.now() - job.startedAt : 0,
  }
}

/**
 * 发起一次捕获（**不阻塞**：立刻返回 waiting，前端用 status 轮询）。
 *
 * @returns {{phase:'waiting'|'captured', captured:boolean, detail?:string}}
 */
export function startCaptureLogin(providerId, options = {}) {
  const running = jobs.get(providerId)
  if (running && running.phase === 'waiting') {
    const error = new Error('该站已经在等你完成一次验证了，先完成或等它超时')
    error.code = 'CAPTURE_BUSY'
    throw error
  }
  jobs.set(providerId, { phase: 'waiting', startedAt: Date.now() })
  captureLogin(providerId, options)
    .then((result) => {
      jobs.set(providerId, {
        ...(jobs.get(providerId) || {}),
        ...result,
        startedAt: jobs.get(providerId)?.startedAt || Date.now(),
        at: nowIso(),
      })
    })
    .catch((error) => {
      jobs.set(providerId, {
        phase: 'timeout',
        startedAt: jobs.get(providerId)?.startedAt || Date.now(),
        at: nowIso(),
        detail: `捕获失败：${error && error.message ? error.message : error}`,
      })
    })
  return { phase: 'waiting', captured: false, detail: '已在浏览器打开站点，等你完成验证后自动导入' }
}

/**
 * 捕获主循环（可单测：注入 readTokens / opener / intervalMs / timeoutMs）。
 *
 * @returns {Promise<{phase:'captured'|'timeout', captured:boolean, detail:string, chain?:any}>}
 */
export async function captureLogin(providerId, options = {}) {
  const db = await readDb()
  const provider = (db.providers || []).find((p) => p && p.id === providerId)
  if (!provider) throw new Error('站点不存在')

  const page = loginPageOf(provider)
  if (!page) throw new Error('这个站没有可打开的站点地址（siteUrl/apiBase 都为空）')
  if (options.open !== false) {
    await (options.opener ? options.opener(page) : openInBrowser(page))
  }

  const intervalMs = Number(options.intervalMs) > 0 ? Number(options.intervalMs) : POLL_MS
  const timeoutMs = Number(options.timeoutMs) > 0 ? Number(options.timeoutMs) : TIMEOUT_MS
  const deadline = Date.now() + timeoutMs

  // 轮询 Chrome：读到「与库里不同」的那份才动手
  while (Date.now() < deadline) {
    let found = null
    try {
      found = await readTokens(provider, options)
    } catch {
      found = null
    }
    if (found && found.tokens) {
      const same = await options.sameToken
        ? await options.sameToken(provider, found.tokens)
        : await isSameAsStored(provider, found.tokens)
      if (!same) {
        const session = toImportSession(found.tokens)
        if (!session) return { phase: 'timeout', captured: false, detail: '读到的登录态里没有 access_token，未导入' }
        await importProviderSession(providerId, session)
        // 导入成功立刻跑一次续期链：能续就顺延、判绿；顺带清掉「等你验证」的标记
        const chain = await runRenewChain(providerId, { reason: 'after-login', logger: options.logger })
        await mutate((live) => {
          const p = (live.providers || []).find((x) => x && x.id === providerId)
          if (!p) return
          p.manualVerifyNeeded = null
          p.browserSync = {
            phase: 'synced',
            at: nowIso(),
            error: null,
            source: found.source || '',
            expiresAt: p.adminTokenExpiresAt || null,
          }
        })
        return {
          phase: 'captured',
          captured: true,
          detail: `${found.source ? found.source + '：' : ''}读到新令牌，已导入${chain && chain.ok ? `并续期（${chain.method}）` : '；续期链没成功，见详情'}`,
          expiresAt: chain && chain.expiresAt ? chain.expiresAt : null,
          chain: chain
            ? {
                ok: Boolean(chain.ok),
                method: chain.method || null,
                final: chain.final || null,
                steps: (chain.steps || []).map((s) => ({ name: s.name, ok: s.ok, error: s.error })),
              }
            : null,
        }
      }
    }
    if (typeof options.sleep === 'function') await options.sleep(intervalMs)
    else await new Promise((resolve) => setTimeout(resolve, intervalMs))
  }

  // 超时：什么都不写，绝不覆盖现有令牌
  return {
    phase: 'timeout',
    captured: false,
    detail: `等了 ${Math.round(timeoutMs / 1000)} 秒没读到新令牌：确认你在浏览器里登录的是这个站；也可以改用「粘贴登录响应」`,
  }
}

export { markManualVerify, isCaptchaError }
