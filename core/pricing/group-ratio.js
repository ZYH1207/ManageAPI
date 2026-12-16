/**
 * 分组倍率的兜底推导：站点没给倍率时，按「分组名里的疑似倍率 → 输入输出价对比官方基准价」
 * 依次猜。站点公布的倍率永远是第一优先级，这里只填 rate 为空的值，不覆盖站点值。
 *
 * 推导结果统一写进 pricing.groups 与 pricing.byGroup 的 rate / rateSource，
 * apply-group、detect-groups、站点定价页都读这一份，避免在调用方各写一套。
 */
import { benchmarkEntry } from '../model/model-name.js'
import { normalizeGroup } from '../store/store.js'

const RATIO_MIN = 0.001
const RATIO_MAX = 10

function cleanRatio(value) {
  if (!Number.isFinite(value) || value < RATIO_MIN || value > RATIO_MAX) return null
  return Math.round(value * 10000) / 10000
}

function positive(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function median(list) {
  const sorted = [...list].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * 从分组名里找疑似倍率。
 *
 * 先认显式标记：×0.05 / x0.5 / 0.5x / 1.5倍 / 倍率 0.07；
 * 再认独立的十进制数（前后不是字母数字、点、下划线、连字符），
 * 这样 GLM5.3、GPTimage2.6、GPT-4.5 这类模型版本不会当成倍率。
 *
 * @returns {number|null}
 */
export function parseGroupNameRatio(name) {
  const text = normalizeGroup(name)
  if (!text) return null
  const explicit = [
    /(?:倍率|比率|rate)\s*[:：=]?\s*(\d+(?:\.\d+)?)/i,
    /(?:^|[^A-Za-z0-9])[xX×*]\s*(\d+(?:\.\d+)?)/,
    /(\d+(?:\.\d+)?)\s*(?:倍|[xX×*])/,
  ]
  for (const re of explicit) {
    const m = text.match(re)
    if (!m) continue
    const value = cleanRatio(Number(m[1]))
    if (value !== null) return value
  }
  const bare = text.match(/(?<![0-9A-Za-z._-])(\d*\.\d+)(?![0-9A-Za-z._-])/)
  if (bare) {
    // 裸数字更保守：只收小于 2 且带小数部分的倍率（0.05、0.15、1.5），
    // 避免把「Claude 3.5 / GLM 5.3 / 2.0」这类模型版本号猜成倍率
    const value = cleanRatio(Number(bare[1]))
    if (value !== null && value < 2 && value % 1 !== 0) return value
  }
  return null
}

/**
 * 最后兜底：拿分组里各模型的输入/输出价对比官方基准价，反推统一倍率。
 *
 * 模型之间取中位数，先剔掉 in / out 比例互相打架的脏行，再剔掉偏离中位数
 * 超过 25% 的离群模型。至少要有 1 个可信样本；比例算出来不收敛时返回 null，
 * 宁可空着，也不给错数。
 */
export function inferRatioFromOfficialPrices(models, benchmarks) {
  if (!Array.isArray(models) || !benchmarks) return null
  const perModel = []
  for (const model of models) {
    if (!model || (model.billingMode && model.billingMode !== 'token')) continue
    const bench = benchmarkEntry(benchmarks, model.name)
    if (!bench) continue
    const ratios = []
    const siteIn = positive(model.inPrice)
    const siteOut = positive(model.outPrice)
    const offIn = positive(bench.in)
    const offOut = positive(bench.out)
    if (siteIn !== null && offIn !== null) ratios.push(siteIn / offIn)
    if (siteOut !== null && offOut !== null) ratios.push(siteOut / offOut)
    if (ratios.length === 0) continue
    if (ratios.length === 2) {
      const [a, b] = ratios
      const avg = (a + b) / 2
      if (Math.abs(a - b) / Math.max(avg, 1e-9) > 0.3) continue
      perModel.push(avg)
    } else {
      perModel.push(ratios[0])
    }
  }
  if (perModel.length === 0) return null
  const first = median(perModel)
  const kept = perModel.filter((r) => Math.abs(r - first) / Math.max(first, 1e-9) <= 0.25)
  if (kept.length === 0) return null
  return cleanRatio(median(kept))
}

/**
 * 对某个分组尝试两步兜底（名称 → 官方价对比）。
 * @returns {{rate:number, rateSource:'name'|'price'}|null}
 */
export function guessGroupRate(groupName, models, benchmarks) {
  const byName = parseGroupNameRatio(groupName)
  if (byName !== null) return { rate: byName, rateSource: 'name' }
  const byPrice = inferRatioFromOfficialPrices(models, benchmarks)
  if (byPrice !== null) return { rate: byPrice, rateSource: 'price' }
  return null
}

/**
 * 给一份 pricing 的分组和 (分组, 模型) 行补上兜底倍率，不修改入参。
 * 已有数字 rate 的保持原样并标 rateSource='site'，供界面区分来源。
 */
export function withGroupRateFallbacks(pricing, benchmarks) {
  if (!pricing || typeof pricing !== 'object') return pricing
  const rows = Array.isArray(pricing.byGroup) ? pricing.byGroup : []
  const rowsByGroup = new Map()
  for (const row of rows) {
    if (!row || !row.group) continue
    const key = normalizeGroup(row.group)
    if (!rowsByGroup.has(key)) rowsByGroup.set(key, [])
    rowsByGroup.get(key).push(row)
  }

  const resolved = new Map()
  const resolve = (key) => {
    if (resolved.has(key)) return resolved.get(key)
    const hit = guessGroupRate(key, rowsByGroup.get(key) || [], benchmarks) || { rate: null, rateSource: null }
    resolved.set(key, hit)
    return hit
  }

  const groups = (Array.isArray(pricing.groups) ? pricing.groups : []).map((g) => {
    if (!g) return g
    const key = normalizeGroup(g.name)
    if (!key) return { ...g }
    const copy = { ...g }
    if (typeof copy.rate === 'number' && Number.isFinite(copy.rate)) {
      copy.rateSource = copy.rateSource || 'site'
      resolved.set(key, { rate: copy.rate, rateSource: copy.rateSource })
      return copy
    }
    const hit = resolve(key)
    if (hit.rate !== null) {
      copy.rate = hit.rate
      copy.rateSource = hit.rateSource
    } else {
      copy.rateSource = null
    }
    return copy
  })

  const byGroup = rows.map((row) => {
    if (!row || !row.group) return row
    const key = normalizeGroup(row.group)
    const copy = { ...row }
    if (typeof copy.rate === 'number' && Number.isFinite(copy.rate)) {
      copy.rateSource = copy.rateSource || 'site'
      return copy
    }
    const hit = resolve(key)
    if (hit.rate !== null) {
      copy.rate = hit.rate
      copy.rateSource = hit.rateSource
    } else if (copy.rateSource === undefined) {
      copy.rateSource = null
    }
    return copy
  })

  return { ...pricing, groups, byGroup }
}
