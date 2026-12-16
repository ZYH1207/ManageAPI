/**
 * ingest 去重：同一笔账被报了两次。
 *
 * 实测（真实审计日志，按 `ts + provider + model + inputTokens + outputTokens` 完全签名去重）：
 *   12-08  ingest 2606 条 → 重复 639 条（24.5%）
 *   12-09  ingest  860 条 → 重复 239 条（27.8%）
 * 12-09 token 合计（含缓存）原始 3.59 亿 → 去重后 2.57 亿，虚高约 28%。
 * 也就是说面板上「今日 5.6 亿 token」里有相当一部分是同一笔被记了两遍。
 *
 * 判据是**完全签名**：provider + model + ts + inputTokens + outputTokens + cachedTokens。
 * ts 不同就算两笔——真实并发请求各自有 ts，不会被误杀。
 * 没有 ts 的上报**不去重**：拿不出证据证明是同一笔，宁可多记也不吞数据。
 *
 * 窗口默认 24 小时，可配（settings.ingestDedupeHours 或 MANAGE_API_INGEST_DEDUPE_HOURS）；
 * 条目上限防爆内存，超了从最旧的开始丢（这些只是判重指纹，丢了最多让窗口提前失效）。
 */

export const DEFAULT_INGEST_DEDUPE_HOURS = 24
export const MAX_INGEST_DEDUPE_ENTRIES = 20000

/**
 * 一笔 ingest 的去重指纹。没有 ts 时返回 null（= 不参与去重）。
 *
 * @param {{provider?:string, providerId?:string, model?:string, ts?:string,
 *          inputTokens?:number, outputTokens?:number, cachedTokens?:number}} entry
 * @returns {string|null}
 */
export function ingestSignature(entry = {}) {
  const ts = typeof entry.ts === 'string' ? entry.ts : ''
  if (!ts) return null
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  return [
    entry.providerId || entry.provider || '',
    entry.model || '',
    ts,
    num(entry.inputTokens),
    num(entry.outputTokens),
    num(entry.cachedTokens),
  ].join('|')
}

/**
 * 归一去重窗口（小时）：1 分钟 ~ 30 天；非法值退回默认 24 小时。
 * 0 或负数不是「关掉去重」，而是配置写坏了——关掉去重要走显式 false，不靠 0 猜。
 */
export function resolveDedupeHours(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_INGEST_DEDUPE_HOURS
  return Math.min(24 * 30, Math.max(1 / 60, n))
}

/**
 * 建一个去重器。`now` 可注入，测试里造时间旅行用。
 *
 * @param {{windowHours?:number, maxEntries?:number, now?:()=>number}} options
 */
export function createIngestDeduper({
  windowHours = DEFAULT_INGEST_DEDUPE_HOURS,
  maxEntries = MAX_INGEST_DEDUPE_ENTRIES,
  now = () => Date.now(),
} = {}) {
  const hours = resolveDedupeHours(windowHours)
  const windowMs = hours * 3600 * 1000
  /** @type {Map<string, number>} 指纹 → 最后一次见到的时间 */
  const entries = new Map()
  let deduped = 0
  let recorded = 0

  function prune(at) {
    // Map 按插入顺序迭代：从头开始删过期项，第一个没过期的就停
    for (const [sig, seenAt] of entries) {
      if (at - seenAt <= windowMs) break
      entries.delete(sig)
    }
  }

  return {
    /** 窗口（小时），给日志/接口透出 */
    get windowHours() {
      return hours
    },
    /** 指纹是否在窗口内出现过。true = 这一笔是重复上报，**不要落库**。 */
    seen(sig, at = now()) {
      if (!sig) {
        recorded += 1
        return false
      }
      prune(at)
      if (entries.has(sig)) {
        // 续期：连续重复上报也一并按窗口吞掉
        entries.delete(sig)
        entries.set(sig, at)
        deduped += 1
        return true
      }
      entries.set(sig, at)
      while (entries.size > maxEntries) {
        const oldest = entries.keys().next()
        if (oldest.done) break
        entries.delete(oldest.value)
      }
      recorded += 1
      return false
    },
    stats() {
      return { windowHours: hours, size: entries.size, deduped, recorded }
    },
  }
}
