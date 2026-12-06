/**
 * 从 Chrome 里**多份**登录态里挑出「真能用」的那一份。
 *
 * 为什么需要：北辰实测有两份——`api.beichenapi.com`（baseUrl 那个子域，11-06 就过期）
 * 和 `beichenapi.com`（根域，12-08 仍有效、还带 refresh_token）。只取第一个匹配的
 * 就会拿到过期那份、报 401，而有效令牌就在旁边。所以按下面的顺序挑：
 *
 *   ① `token_expires_at` 未过期且最新的 → ② 没有到期时间的 → ③ 已过期的
 *   然后逐个**只读校验**（sub2api `/api/v1/user/profile`、one-api `/api/user/self`），
 *   第一个 2xx 的胜出；胜出那份的 refresh_token 一并带走。
 *
 * 全部 401 才报失败，错误里写「找到 N 份令牌，均校验失败」并列出 origin（不打印令牌）。
 * 全是超时/限流（unknown）时**不导入**——宁可让用户重试，也不把没验过的令牌写进库。
 */

import { findAllProviderTokens, toImportSession } from './chrome-local-storage.js'

const expiresValue = (iso) => {
  const at = iso ? Date.parse(iso) : NaN
  return Number.isFinite(at) ? at : null
}

/**
 * 排序：未过期且最新 → 无到期时间 → 已过期（按到期时间从新到旧）
 */
export function sortCandidates(candidates, now = Date.now()) {
  const rank = (entry) => {
    const at = expiresValue(entry && entry.expiresAt)
    if (at === null) return { group: 1, at: 0 }
    return at > now ? { group: 0, at } : { group: 2, at }
  }
  return [...(candidates || [])].sort((a, b) => {
    const ra = rank(a)
    const rb = rank(b)
    if (ra.group !== rb.group) return ra.group - rb.group
    // 第 0/2 组按时间从新到旧；第 1 组保持原序
    if (ra.group === 1) return 0
    return rb.at - ra.at
  })
}

/**
 * 选出一份**校验通过**的登录态。
 *
 * @param {any} provider
 * @param {{homeDir?:string, dirs?:string[], entriesByDir?:Map, verify?:Function, now?:number}} [options]
 * @returns {Promise<{
 *   found:boolean, usable:boolean, unverified?:boolean,
 *   session?:any, tokens?:any, origin?:string, source?:string, expiresAt?:string|null,
 *   tried:Array<{origin:string, expiresAt:string|null, verdict:string}>,
 *   message?:string
 * }>}
 */
export async function selectUsableSession(provider, options = {}) {
  const candidates = findAllProviderTokens(provider, options)
  if (!candidates.length) return { found: false, usable: false, tried: [] }

  const ordered = sortCandidates(candidates, options.now || Date.now())
  const verify = options.verify
  const tried = []
  let unknown = 0

  for (const candidate of ordered) {
    let verdict = 'unknown'
    try {
      verdict = verify
        ? await verify(provider, candidate.tokens)
        : await defaultVerify(provider, candidate.tokens)
    } catch {
      verdict = 'unknown'
    }
    tried.push({ origin: candidate.origin, expiresAt: candidate.expiresAt, verdict })
    if (verdict === 'found-valid') {
      return {
        found: true,
        usable: true,
        session: toImportSession(candidate.tokens),
        tokens: candidate.tokens,
        origin: candidate.origin,
        source: candidate.browser,
        expiresAt: candidate.expiresAt,
        tried,
      }
    }
    if (verdict === 'unknown') unknown += 1
  }

  const origins = tried.map((t) => t.origin).join('、')
  if (unknown === tried.length) {
    return {
      found: true,
      usable: false,
      unverified: true,
      tried,
      message: `找到 ${tried.length} 份令牌，但校验都超时/被限流（${origins}）——没有导入，稍后重试`,
    }
  }
  return {
    found: true,
    usable: false,
    tried,
    message: `找到 ${tried.length} 份令牌，均校验失败（${origins}），请在浏览器重新登录该站`,
  }
}

/** 默认校验：复用 longterm-probe 里那次廉价只读鉴权（懒加载，避免循环依赖） */
async function defaultVerify(provider, tokens) {
  const { verifyBrowserToken } = await import('./longterm-probe.js')
  return verifyBrowserToken(provider, tokens)
}