/**
 * 缓存读的健全性检查（**唯一口径**）。
 *
 * 上游的 `cached_tokens` 不可靠：同站同天报过 553216 / 128 两种值，真实审计里还见过
 * 单条 `inputTokens=3506` 而 `cachedTokens=369152`（缓存是净值输入的 105 倍）。
 * 这种值一旦进聚合，命中率会算出 10537% 这种数字，面板上的 token 总量也跟着虚胖
 * （今天 cached 占总量 97.8%，其中相当一部分就是这么来的）。
 *
 * 规则只有一条：**缓存读 > 净值输入 → 这条缓存数不可信。**
 *   - 计入聚合时按「以净值为上限」截断（最多等于净值输入）；
 *   - 打 cachedSuspicious 标记、计入 suspiciousSamples，不静默抹掉原始值——
 *     原始值由调用方单独保留（明细里写 cachedReported），事后能查是哪一站报的。
 *
 * 为什么上限取**净值输入**而不是「计费输入」：净值输入是这条请求真正付了输入价的部分，
 * 缓存读不可能超过它；用「净值 + 缓存读 + 缓存写」当上限，异常值会自己被算成合法。
 *
 * 为什么不在解析上游 usage 的时候改：core/gateway/wire.js 的 usageNumbers 是
 * 「怎么读上游字段」的唯一口径，这里管的是「读出来的数可不可信」，两件事拆开。
 */

/** 缓存读超过净值输入的信数上限：就是 1 倍，超了即异常 */
export const CACHE_SUSPICIOUS_RATIO = 1

/** 界面/tooltip 用的一句话（不要在各处自己现编） */
export const CACHE_SUSPICIOUS_LABEL =
  '缓存读超过净值输入（上游上报不可信，已按净值输入截断）'

/**
 * @param {number} inputTokens 净值输入（已扣掉缓存读/写）
 * @param {number} cachedTokens 上游上报的缓存读
 * @returns {{input:number, reported:number, cached:number, suspicious:boolean}}
 *   cached = 可以进聚合的值；reported = 上游原值（留证据用）
 */
export function sanitizeCachedTokens(inputTokens, cachedTokens) {
  const input = Math.max(0, Number(inputTokens) || 0)
  const reported = Number(cachedTokens) || 0
  if (reported < 0) {
    // 负数不是「缓存异常」而是脏数据：按 0 记，同样计入可疑样本
    return { input, reported, cached: 0, suspicious: true }
  }
  if (reported > 0 && reported > input * CACHE_SUSPICIOUS_RATIO) {
    return { input, reported, cached: input, suspicious: true }
  }
  return { input, reported, cached: reported, suspicious: false }
}

/**
 * 命中率（**唯一算法**）：缓存读 ÷ 计费输入（净值 + 缓存读 + 缓存写）。
 *
 * 返回值永远 ≤ 1：老数据/别的写入路径里可能残留未截断的异常值，
 * 这里兜一道 —「命中率 10537%」这种数字出现在任何界面上都是 bug。
 * 分母为 0 时返回 null（界面写「—」，不写 0%，那是「没数据」不是「没命中」）。
 */
export function cacheHitRateOf({ input, cached, cacheCreation }) {
  const billed = (Number(input) || 0) + (Number(cached) || 0) + (Number(cacheCreation) || 0)
  if (billed <= 0) return null
  return Math.min(1, (Number(cached) || 0) / billed)
}
