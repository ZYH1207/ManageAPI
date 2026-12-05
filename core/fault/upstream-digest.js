/**
 * 把上游站点的原始报错整理成「可以给客户端看」的一条摘要。
 *
 * ## 为什么需要
 *
 * 上游的报错比我们自己的分类有用得多。同一个 402，站点给的是：
 *   `白橙et6: 余额不足，无法预扣本次请求费用。当前可用余额：＄0.026952，本次需预扣：＄0.039774`
 * 而网关以前只回「余额/quota 1 个（中转站余额或额度不足，去对应站点充值）」——
 * **余额多少、差多少，全丢了**。用户想知道的就是这两个数字。
 *
 * ## 三条边界
 *
 * 1. **只挑一条**：把整串「所有站都失败」的名单泼给客户端毫无用处（还会被客户端
 *    贴给模型）。挑最有代表性的一条：余额/凭据类优先（那是最可行动的信息），
 *    其次第一条真正来自站点的失败。
 * 2. **脱敏**：上游有些站会把请求头回显进报错，里面可能带 Key。`sk-` / `gk_` /
 *    `Bearer xxx` / 32 位以上的长 token 串一律换成 `[REDACTED]`。
 * 3. **截断**：超长 HTML 错误页（502 页面）不能塞满响应，默认 500 字符。
 *
 * 本模块是纯函数，不读 db、不写库，方便单测直接钉住。
 */

export const UPSTREAM_DIGEST_MAX = 500

/** 疑似密钥：sk-xxx / gk_xxx / Bearer xxx / 32+ 位长的无空格 token 串 */
const SECRET_PATTERNS = [
  /\b(sk|gk|pk|rk)[-_][A-Za-z0-9_-]{6,}/gi,
  /\bBearer\s+[A-Za-z0-9._~+/-]{8,}=*/gi,
  /\b[A-Fa-f0-9]{32,}\b/g,
]

/** 上游原文脱敏：宁可多打几个 [REDACTED]，也别把 Key 漏进客户端响应 */
export function redactUpstream(text) {
  let out = String(text || '')
  for (const re of SECRET_PATTERNS) out = out.replace(re, '[REDACTED]')
  return out
}

/** 从 `HTTP 402 ...` 这种失败文本里取状态码；取不到就是 null */
export function upstreamStatusOf(text) {
  const m = /HTTP\s+(\d{3})/i.exec(String(text || ''))
  return m ? Number(m[1]) : null
}

const QUOTA_HINT = /402|insufficient|quota|balance|余额|额度|欠费/i
const AUTH_HINT = /401|403|unauthorized|invalid.?key|forbidden|invalid.?token/i

/**
 * 从失败列表里挑一条最有代表性的，做成 `{provider, status, message}`。
 *
 * @param {{providerName?:string, error?:string}[]} failures
 * @param {{maxChars?:number, isLocal?:(text:string)=>boolean}} options
 *   isLocal —— 判「这条失败其实是网关自己的问题」（那种不该当站点原话展示）
 * @returns {{provider:string, status:number|null, message:string}|null}
 */
export function upstreamDigest(failures, { maxChars = UPSTREAM_DIGEST_MAX, isLocal = () => false } = {}) {
  const rows = (Array.isArray(failures) ? failures : []).filter((f) => f && typeof f.error === 'string' && f.error.trim())
  if (rows.length === 0) return null
  const site = rows.filter((f) => !isLocal(f.error))
  const pool = site.length > 0 ? site : rows
  // 余额/凭据优先：这两类里带着「差多少钱 / 哪把 Key 坏了」这种能立刻行动的信息
  const picked =
    pool.find((f) => QUOTA_HINT.test(f.error)) ||
    pool.find((f) => AUTH_HINT.test(f.error)) ||
    pool[0]
  if (!picked) return null
  const raw = String(picked.error || '').replace(/\s+/g, ' ').trim()
  // 去掉我们自己的 `HTTP 402 ` 前缀：状态码单独给，正文才是站点原话
  const body = raw.replace(/^HTTP\s+\d{3}\s*/i, '')
  const message = redactUpstream(body).slice(0, maxChars)
  if (!message) return null
  return {
    provider: String(picked.providerName || ''),
    status: upstreamStatusOf(raw),
    message,
  }
}

/** 拼在 `error.message` 末尾的那一小段；没有摘要就返回空串 */
export function digestSuffix(digest) {
  if (!digest || !digest.message) return ''
  const who = digest.provider ? `${digest.provider}: ` : ''
  return `（中转站原文：${who}${digest.message}）`
}
