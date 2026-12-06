/**
 * 新站「长期能力」自动探测：加进来就知道它属于哪一档，不用用户自己试。
 *
 * ## 三段证据，风险从低到高
 *
 *   A. 浏览器登录态（只读）：Chrome 的 Local Storage 里有没有这个站 origin 的令牌。
 *      不写库、不导入，纯探测。
 *   B. refresh 探测：只调站点刷新接口（复用 test-renew 那次「只测 refresh」的实现），
 *      **不触发账号登录**，所以不会撞人机验证，也不会触发风控。
 *   C. 账号登录（**不自动跑**）：会真的发登录请求，可能触发验证码/风控，只有用户
 *      点「重新检测（深探）」即 `full=true` 时才做。
 *
 * 结论落成 `provider.longTermProbe`，`longTermTier` 优先用它；没有 probe 时仍按
 * 存量字段推导（老数据、老库都能用）。
 *
 * 安全：只写布尔与文案，绝不落令牌；probe 不覆盖现有令牌（B 走的是「只测不写」那条）。
 */

import { findProviderTokens, browserStorageDirs } from './chrome-local-storage.js'
import { testTokenRenewal, autoRelogin, publicProvider, isCaptchaError } from '../model/inventory.js'
import { readDb, mutate } from '../store/store.js'

const settle = (phase, tier, reason, evidence, error = null) => ({
  phase,
  at: new Date().toISOString(),
  tier,
  reason,
  evidence,
  error,
})

/**
 * 用 Chrome 里那份令牌做一次**廉价只读**鉴权，判断它还有没有效。
 *
 * 只发 GET：sub2api 是 `/api/v1/user/profile`，one-api/new-api 是 `/api/user/self`。
 * 不刷新、不轮换、不写库；超时/429/5xx 一律算「未验证」（unknown），
 * 不能因为一次网络抖动就把一个好好的站降成「需手动」。
 *
 * @returns {Promise<'found-valid'|'found-invalid'|'unknown'>}
 */
export async function verifyBrowserToken(provider, tokens, options = {}) {
  const token = tokens && tokens.accessToken
  if (!token) return 'unknown'
  const base = provider.siteUrl || provider.apiBase || provider.baseUrl || ''
  let origin
  try {
    origin = new URL(base).origin
  } catch {
    return 'unknown'
  }
  const kind = provider.kind
  const paths = kind === 'new-api' || kind === 'one-api'
    ? ['/api/user/self']
    : kind === 'sub2api' ? ['/api/v1/user/profile'] : ['/api/v1/user/profile', '/api/user/self']
  const timeoutMs = Number(options.verifyTimeoutMs) > 0 ? Number(options.verifyTimeoutMs) : 8000
  for (const path of paths) {
    try {
      const res = await fetch(`${origin}${path}`, {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'error',
      })
      await res.body?.cancel().catch(() => {})
      if (res.status === 401 || res.status === 403) return 'found-invalid'
      if (res.ok) return 'found-valid'
      // 5xx / 429 / 404（端点不在这类站上）都算「这次没验证成」，换下一个端点
    } catch {
      return 'unknown'
    }
  }
  return 'unknown'
}

/**
 * 探测一个站的长期能力。
 *
 * @param {string} providerId
 * @param {{full?:boolean, homeDir?:string}} [options]
 */
export async function probeLongTerm(providerId, options = {}) {
  const db = await readDb()
  const provider = (db.providers || []).find((p) => p && p.id === providerId)
  if (!provider) return settle('done', 'manual', '站点不存在', { browser: 'n/a', refresh: 'n/a', login: 'n/a' }, '站点不存在')

  const evidence = { browser: 'n/a', refresh: 'n/a', login: 'n/a' }

  // A. 浏览器登录态（只读）+ 用它做一次廉价只读鉴权，确认这份令牌还能不能用。
  // 只判「有没有」会把早已 401 的站标成「长期自动」——那是最误导人的标注。
  try {
    const homeDir = options.homeDir || process.env.MANAGE_API_BROWSER_HOME || process.env.HOME || ''
    const found = findProviderTokens(provider, {
      homeDir,
      dirs: browserStorageDirs(homeDir).map((item) => item.dir),
    })
    if (!found.found) {
      evidence.browser = 'not-found'
    } else {
      evidence.browser = await verifyBrowserToken(provider, found.tokens, options)
    }
  } catch {
    evidence.browser = 'n/a'
  }

  // B. 只测 refresh（不登录）
  const hasRefresh = Boolean(provider.refreshTokenEnc)
  if (provider.kind === 'sub2api' && hasRefresh) {
    try {
      const result = await testTokenRenewal(providerId)
      evidence.refresh = result && result.ok ? 'ok' : 'fail'
      if (!result || !result.ok) evidence.refreshError = String((result && (result.error || result.reason)) || '')
    } catch (error) {
      evidence.refresh = 'fail'
      evidence.refreshError = String(error && error.message ? error.message : error)
    }
  }

  // C. 账号登录：只有深探才真跑
  const hasLogin = Boolean(provider.loginCred)
  if (hasLogin) {
    if (options.full === true) {
      try {
        const result = await autoRelogin(providerId)
        if (result && result.ok) evidence.login = 'ok'
        else if (isCaptchaError(result && (result.error || result.reason))) evidence.login = 'captcha'
        else evidence.login = 'fail'
      } catch (error) {
        evidence.login = isCaptchaError(error && error.message) ? 'captcha' : 'fail'
      }
    } else {
      evidence.login = 'untested'
    }
  }

  const { tier, reason } = grade(provider, evidence, hasLogin, hasRefresh)

  const probe = settle('done', tier, reason, evidence)
  await mutate((live) => {
    const p = (live.providers || []).find((x) => x && x.id === providerId)
    if (p) p.longTermProbe = probe
  })
  return probe
}

/** 依据证据判档：证据优先于「推导」。 */
export function grade(provider, evidence, hasLogin, hasRefresh) {
  // 顺序即优先级：越靠前的证据越「确定能自助续期」。
  // 关键：Chrome 登录态有效必须排在「只有 refresh」之前——浏览器那份令牌能用就代表
  // 能静默同步，不该因为 refresh 探测失败就把它降成半自动（实测踩过）。
  if (evidence.login === 'ok') return { tier: 'auto', reason: '账号密码可自动重登（已实测）' }
  if (evidence.login === 'captcha') return { tier: 'manual', reason: '验证码拦截，请在 Chrome 登录该站' }
  if (hasLogin) return { tier: 'auto', reason: '有账号密码，可自动重登（未实测）' }
  if (evidence.browser === 'found-valid') return { tier: 'auto', reason: 'Chrome 登录态有效，可静默同步' }
  if (evidence.browser === 'unknown') {
    // 超时/限流导致的「没验证成」：不降级误伤，标明未验证
    return { tier: 'auto', reason: 'Chrome 有登录态（校验超时/限流，未验证）' }
  }
  if (evidence.refresh === 'ok') {
    return { tier: 'conditional', reason: '只测到 refresh 正常，没有账号密码——refresh 失效后需手动' }
  }
  if (hasRefresh) return { tier: 'conditional', reason: '只存了 refresh_token，且本次探测失败' }
  if (evidence.browser === 'found-invalid') {
    return { tier: 'manual', reason: 'Chrome 登录态已失效，请重新登录该站' }
  }
  return { tier: 'manual', reason: '没找到登录态、也没有凭据，需手动登录' }
}

/** 自动探（A+B，不登录）：建站/导入会话/浏览器同步成功后异步调。 */
export function probeLongTermInBackground(providerId, logger = console) {
  probeLongTerm(providerId, { full: false })
    .then((probe) => logger.info?.(`[长期探测] ${providerId} → ${probe.tier}（${probe.reason}）`))
    .catch((error) => logger.warn?.(`[长期探测] ${providerId} 失败：${error.message}`))
}

/** 供 state 使用：把 probe 暴露成前端能直接渲染的形状（不含任何密文）。 */
export function publicProbe(provider) {
  const probe = provider && provider.longTermProbe
  return probe && typeof probe === 'object'
    ? {
        phase: probe.phase || 'done',
        at: probe.at || null,
        tier: probe.tier || null,
        reason: probe.reason || '',
        evidence: probe.evidence || null,
      }
    : null
}

export { publicProvider }
