/**
 * 按站（provider）的熔断器：closed → open → half-open 三态。
 *
 * ## 它和「失败作用域」的分工
 *
 * - **失败作用域**（core/fault/failure.js 的 `scope`）回答的是「**这一单**还要不要
 *   再撞同一家/同一把钥匙」，作用范围就是当前这次请求。
 * - **熔断器**回答的是「**接下来一段时间**这个站整体还参不参与」。
 *
 * 两者都保留，**熔断优先**：先看熔断状态，open 期间这家一个请求都不发，
 * 连作用域判断都省了。恢复后作用域逻辑照旧。
 *
 * ## 规则
 *
 * - 连续失败 ≥ `failureThreshold`（5）→ open，隔离 `openMs`（60s）
 * - open 期满 → half-open，**只放一个**试探请求通过
 * - half-open 成功 → 回 closed，连续失败清零，隔离时长复位
 * - half-open 失败 → 回 open，隔离时长**翻倍**（封顶 600s）
 * - 任何一次成功都把连续失败清零
 *
 * ## 只有「这家自己的问题」才计入
 *
 * 用 `classifyFailure().scope`：只有 `credential` / `provider` 计入。
 * - `request`（budget 超限、上下文超长这类）是**这一单**的问题，不该让站背锅；
 * - `transient` 是本地网络抖动/我方缺陷，更不能算站点的账；
 * - `model` 是「这个模型在这家没了」，站本身可能是好的，也不拉黑整站。
 *
 * ## 不持久化
 *
 * 进程重启清零。这是运行期保护状态，不是配置也不是账本；重启后重新积累即可。
 */

/** 连续失败多少次开闸 */
export const failureThreshold = 5
/** 初始隔离时长与上限 */
export const openMs = 60_000
export const maxOpenMs = 600_000
/** 计入熔断的作用域（与 classifyFailure().scope 同一套取值） */
export const COUNTED_SCOPES = new Set(['credential', 'provider'])

const CLOSED = 'closed'
const OPEN = 'open'
const HALF_OPEN = 'halfOpen'

/** providerId → 状态记录。地图有界：只在真的失败过的站上建条目，且随熔断恢复保留（有上限见下） */
let records = new Map()

/** 上限保护：站点数不会多到这个量级，但也不许无界 */
const MAX_RECORDS = 500

export function resetCircuit() {
  records = new Map()
}

function recordOf(providerId) {
  const key = String(providerId || '')
  if (!key) return null
  let rec = records.get(key)
  if (!rec) {
    if (records.size >= MAX_RECORDS) {
      // 淘汰一个已经恢复（closed）的，避免列表无限长
      for (const [id, old] of records) {
        if (old.state === CLOSED) {
          records.delete(id)
          break
        }
      }
      if (records.size >= MAX_RECORDS) return null
    }
    rec = { state: CLOSED, failures: 0, openedAt: null, retryAt: null, currentOpenMs: openMs, probing: false }
    records.set(key, rec)
  }
  return rec
}

/**
 * 这一单能不能打这家。**热路径调用**：O(1)，不分配对象以外的开销。
 *
 * half-open 的「只放一个」用 `probing` 标记实现：第一个请求放行并置位，
 * 后面来的继续跳过，直到试探有结果（recordSuccess / recordFailure）。
 *
 * @returns {{allowed:boolean, state:string, reason:string}}
 */
export function circuitDecision(providerId, now = Date.now()) {
  const key = String(providerId || '')
  if (!key) return { allowed: true, state: CLOSED, reason: 'no-provider' }
  const rec = records.get(key)
  if (!rec || rec.state === CLOSED) return { allowed: true, state: CLOSED, reason: 'closed' }
  if (rec.state === HALF_OPEN) {
    if (rec.probing) return { allowed: false, state: HALF_OPEN, reason: 'probe-in-flight' }
    rec.probing = true
    return { allowed: true, state: HALF_OPEN, reason: 'probe' }
  }
  // open：到期放一个试探，没到期直接跳过
  if (now >= (rec.retryAt || 0)) {
    rec.state = HALF_OPEN
    rec.probing = true
    return { allowed: true, state: HALF_OPEN, reason: 'retry-window-open' }
  }
  return { allowed: false, state: OPEN, reason: 'open' }
}

/** 任何一次成功：清零并复位隔离时长 */
export function recordSuccess(providerId) {
  const rec = recordOf(providerId)
  if (!rec) return
  rec.state = CLOSED
  rec.failures = 0
  rec.openedAt = null
  rec.retryAt = null
  rec.currentOpenMs = openMs
  rec.probing = false
}

/**
 * 记一次失败。
 *
 * @param {string} providerId
 * @param {{scope?:string, now?:number}} opts  scope 取自 classifyFailure().scope
 * @returns {{counted:boolean, state:string, failures:number}}
 */
export function recordFailure(providerId, { scope = 'provider', now = Date.now() } = {}) {
  const key = String(providerId || '')
  if (!key) return { counted: false, state: CLOSED, failures: 0 }
  // 这一单的问题 / 本地抖动 / 单个模型下架，都不拉黑整站
  if (!COUNTED_SCOPES.has(String(scope || ''))) {
    const rec = records.get(key)
    return { counted: false, state: rec?.state || CLOSED, failures: rec?.failures || 0 }
  }
  const rec = recordOf(key)
  if (!rec) return { counted: false, state: CLOSED, failures: 0 }
  rec.failures += 1
  rec.probing = false
  if (rec.state === HALF_OPEN) {
    // 试探失败：重新开闸，隔离时长翻倍（封顶）
    rec.currentOpenMs = Math.min(rec.currentOpenMs * 2, maxOpenMs)
    rec.state = OPEN
    rec.openedAt = now
    rec.retryAt = now + rec.currentOpenMs
    return { counted: true, state: OPEN, failures: rec.failures }
  }
  if (rec.state === OPEN) {
    // open 期间本该没有请求；真出现了（并发在途）就顺延窗口
    rec.retryAt = now + rec.currentOpenMs
    return { counted: true, state: OPEN, failures: rec.failures }
  }
  if (rec.failures >= failureThreshold) {
    rec.state = OPEN
    rec.openedAt = now
    rec.currentOpenMs = openMs
    rec.retryAt = now + rec.currentOpenMs
  }
  return { counted: true, state: rec.state, failures: rec.failures }
}

/**
 * 给 `/api/metrics` 的 `circuit` 段。
 * @param {{id:string,name?:string}[]} providers 用来把 providerId 翻成站名
 */
export function circuitSnapshot(providers = [], now = Date.now()) {
  const nameOf = new Map((Array.isArray(providers) ? providers : []).map((p) => [String(p?.id || ''), String(p?.name || '')]))
  const rows = []
  let openCount = 0
  let halfCount = 0
  let closedCount = 0
  for (const [providerId, rec] of records) {
    if (rec.state === OPEN) openCount += 1
    else if (rec.state === HALF_OPEN) halfCount += 1
    else closedCount += 1
    // 全 closed 且没失败过的条目不必下发，省得列表全是噪音
    if (rec.state === CLOSED && rec.failures === 0) continue
    rows.push({
      providerId,
      name: nameOf.get(providerId) || providerId,
      state: rec.state,
      consecutiveFailures: rec.failures,
      openedAt: rec.openedAt ? new Date(rec.openedAt).toISOString() : null,
      retryAt: rec.retryAt ? new Date(rec.retryAt).toISOString() : null,
      retryInSec: rec.retryAt && rec.retryAt > now ? Math.ceil((rec.retryAt - now) / 1000) : 0,
      openMs: rec.currentOpenMs,
    })
  }
  rows.sort((a, b) => (a.state === b.state ? a.providerId.localeCompare(b.providerId) : a.state.localeCompare(b.state)))
  return {
    enabled: true,
    threshold: failureThreshold,
    openMs,
    maxOpenMs,
    open: openCount,
    halfOpen: halfCount,
    closed: closedCount,
    providers: rows,
  }
}
