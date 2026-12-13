/**
 * 概览页榜单：调用次数 / 性价比 / 质量 / 稳定 / 宝藏 / 余额续航。
 *
 * 设计要点（都是踩过坑之后的结论）：
 *   - 性价比不能按挂牌价排：凌风 ¥0.049/Mtok 比「秋」便宜 8.6 倍，但可用性只有
 *     11.5%，按价格排它第一，按「能用」排它垫底。所以这里用
 *     `有效成本 = 实付单价 ÷ (质量 × 可用性)`，并且用同模型最低有效成本做归一，
 *     避免不同模型的绝对价格直接相减。
 *   - 质量不能只看探针：X-AI 探针质量 1.0，但 30 天真实请求 23% 报错。所以
 *     质量分 = 探针质量 与 真实成功率 的混合（样本够才混，不够只做惩罚）。
 *   - 实付单价走 `offerCost(..., {inputShare, cacheHitRate})`，用 buildState 已经
 *     实测出来的输入占比和该供给的缓存命中率，而不是 5:1 的挂牌 blended。
 *   - 稳定榜把「探针可用性」和「真实成功率」直接相乘：可用性 99%、但线上 23%
 *     报错的站，在稳定榜上会现形，不被探针分数盖住。
 *   - 宝藏榜奖励「好但没人用」：高质量 × 高可用 ×（1 − 调用占比）。Fox 有 0 次
 *     调用、98 分，会上榜；「秋」占了一半调用，自然排在后面。
 *   - 余额续航 = 余额 ÷ 本窗口日均实付花费。花费按每站实际用到的模型价目表折算
 *     （输入/输出/缓存读/缓存写分开算），不是拿挂牌 blended 价乘 token 数。
 *
 * 纯函数：输入全部来自 buildState 已经算好的结果，不读盘、不写盘，方便单测。
 */

import { offerCost } from './pricing/pricing.js'
import { localDayKey, localMonthStart, parseComposite } from './ledger/usage.js'

function localWeekStart(date = new Date()) {
  const d = new Date(date)
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return localDayKey(d)
}

/** 榜单可选统计窗口。 */
export const BOARD_WINDOWS = ['week', 'month']
/** 默认窗口：本月（和账单、限额的直觉一致）。 */
export const DEFAULT_BOARD_WINDOW = 'month'
/** 近 30 天窗口的天数（旧口径，保留）。 */
export const BOARD_WINDOW_DAYS = 30

/** 真实错误率要够样本才和探针质量混合，否则只做轻度惩罚。 */
const MIN_REQUESTS = 10
/** 长期评分要够探针才参与质量/宝藏/稳定榜。 */
const MIN_PROBES = 20
/** 可用性低于此不参与性价比榜（凌风 11.5% 就是被这条挡掉的）。 */
const MIN_AVAILABILITY = 0.8
/** 质量低于此不参与性价比榜。 */
const MIN_QUALITY = 0.8
/** 宝藏榜门槛：必须「好」，只是「没人用」。 */
const TREASURE_MIN_QUALITY = 0.9
const TREASURE_MIN_AVAILABILITY = 0.9
/** 已经占了一半以上调用，就不算「宝藏」了。 */
const TREASURE_MAX_SHARE = 0.5
/** 有效成本里质量的下限，避免除零把分数放到天上去。 */
const QUALITY_FLOOR = 0.05
/** 站点没公布缓存读价时，缓存命中按输入价的这个比例估算（与成本口径默认一致）。 */
const DEFAULT_CACHE_DISCOUNT = 0.9

const round = (n, digits = 2) =>
  Number.isFinite(n) ? Math.round(n * 10 ** digits) / 10 ** digits : null

/**
 * 两个自然窗口的边界（本周 / 本月），按本地时区算（和 usage.js 的记日键同一实现）。
 */
export function boardWindowSpecs(now = new Date()) {
  const today = localDayKey(now)
  const spanOf = (sinceDay) => {
    const since = new Date(`${sinceDay}T00:00:00`)
    const end = new Date(`${today}T00:00:00`)
    const diff = Math.round((end - since) / 86400000) + 1
    return Math.max(1, diff)
  }
  const weekStart = localWeekStart(now)
  const monthStart = localMonthStart(now)
  return [
    { id: 'week', label: '本周', sinceDay: weekStart, days: spanOf(weekStart) },
    { id: 'month', label: '本月', sinceDay: monthStart, days: spanOf(monthStart) },
  ]
}

function byProviderRows(usage) {
  return usage && usage.byProvider && typeof usage.byProvider === 'object' ? usage.byProvider : {}
}

/**
 * 把一个站点的探针口径与真实流量口径合成一份基础画像。
 * @param {object|undefined} rank buildSiteRanking 的一行
 * @param {object|undefined} use usage.byProvider[providerId]
 */
function profileOf(rank, use) {
  const requests = Number(use?.requests) || 0
  const errors = Number(use?.errors) || 0
  const errorRate = requests > 0 ? errors / requests : null
  const probeQuality = typeof rank?.avgQuality === 'number' ? rank.avgQuality : null
  const availability = typeof rank?.uptime === 'number' ? rank.uptime : null

  let quality = probeQuality
  if (errorRate !== null) {
    const success = 1 - errorRate
    if (requests >= MIN_REQUESTS) {
      // 样本足够：探针质量与真实成功率各占一半，谁也别想单独说了算
      quality = quality === null ? success : 0.5 * quality + 0.5 * success
    } else if (requests >= 5 && errorRate > 0.1) {
      // 样本少但已经看到明显报错：只做惩罚，不硬拉成 50/50（小样本会抖）
      quality = (quality === null ? 1 : quality) * success
    }
  }

  return {
    requests,
    errors,
    errorRate,
    probeQuality,
    availability,
    quality,
    avgTtftMs: Number.isFinite(use?.avgTtftMs) ? use.avgTtftMs : null,
    avgLatencyMs: Number.isFinite(use?.avgLatencyMs) ? use.avgLatencyMs : null,
  }
}

/** 汇率只有一个真源：settings.fx.rates.CNY（fxUsdCny 是兼容镜像）。 */
function cnyRateOf(settings) {
  const direct = Number(settings?.fx?.rates?.CNY)
  if (Number.isFinite(direct) && direct > 0) return direct
  const mirror = Number(settings?.fxUsdCny)
  return Number.isFinite(mirror) && mirror > 0 ? mirror : 7.2
}

/**
 * 同模型内的「实付有效成本」。只收 token 计费、可信、价格完整的供给。
 * 返回 [{ group, rows: [{ offer, cny, eff, premiumPct }] }]。
 */
function effectiveCostGroups({ ranked, paidOffers, settings, benchmarks, costProfile }) {
  const offerById = new Map((paidOffers || []).map((offer) => [offer.id, offer]))
  const groups = []

  for (const group of ranked || []) {
    const eligible = []
    for (const row of group?.rows || []) {
      if (row.perCall || row.pricingMode === 'per_call') continue
      if (!row.trusted || !row.complete) continue
      const offer = offerById.get(row.offerId)
      if (!offer) continue
      const profile = {
        inputShare: Number.isFinite(costProfile?.inputShareMeasured)
          ? costProfile.inputShareMeasured
          : undefined,
        cacheHitRate: Number.isFinite(row.cacheHitRate) ? row.cacheHitRate : undefined,
      }
      const cost = offerCost(offer, settings || {}, benchmarks || {}, profile)
      const cny = Number.isFinite(cost.blendedCnyPerMtokExpected)
        ? cost.blendedCnyPerMtokExpected
        : cost.blendedCnyPerMtok
      if (!Number.isFinite(cny) || cny <= 0) continue
      eligible.push({ offer, cny })
    }
    if (eligible.length === 0) continue
    groups.push({ group, rows: eligible })
  }

  return groups
}

/**
 * 按「每站实际用到的模型价目表」折算窗口内的实付花费（人民币）。
 * usage.byKey 的键是 keyId|providerId|model，行里 input 是净值（不含缓存读/写）。
 *
 * 返回 { spendByProvider: {id: cny}, unpricedProviders:Set(id) }。
 * 站点在该窗口用过的某个模型找不到可计价供给时，整站标记 unpriced，
 * 续航榜不拿一个少算了钱的日均去骗人。
 */
function estimateSpend({ usage, paidOffers, settings, benchmarks, costProfile }) {
  const spendByProvider = {}
  const unpricedProviders = new Set()
  const cacheDiscount = Number.isFinite(Number(costProfile?.cacheDiscount))
    ? Math.min(Math.max(Number(costProfile.cacheDiscount), 0), 1)
    : DEFAULT_CACHE_DISCOUNT

  const bestOfferCache = new Map()
  const bestOfferFor = (providerId, model) => {
    const key = `${providerId}|${model}`
    if (bestOfferCache.has(key)) return bestOfferCache.get(key)
    let best = null
    for (const offer of paidOffers || []) {
      if (offer.providerId !== providerId) continue
      if (model && offer.modelKey && offer.modelKey !== model) continue
      const cost = offerCost(offer, settings || {}, benchmarks || {})
      if (cost.perCall || !Number.isFinite(cost.blendedCnyPerMtok)) continue
      if (!best || cost.blendedCnyPerMtok < best.cost.blendedCnyPerMtok) best = { offer, cost }
    }
    bestOfferCache.set(key, best)
    return best
  }

  for (const [composite, row] of Object.entries(usage?.byKey || {})) {
    const { providerId, model } = parseComposite(composite)
    if (!providerId || providerId === '-' || String(providerId).startsWith('dsh:')) continue
    const hit = bestOfferFor(providerId, model)
    if (!hit) {
      const tokens =
        (Number(row.input) || 0) + (Number(row.output) || 0) + (Number(row.cached) || 0) + (Number(row.cacheCreation) || 0)
      if (tokens > 0) unpricedProviders.add(providerId)
      continue
    }
    const inCny = Number(hit.cost.inCnyPerMtok)
    const outCny = Number(hit.cost.outCnyPerMtok)
    const cacheRead = Number.isFinite(hit.cost.cacheReadCnyPerMtok)
      ? hit.cost.cacheReadCnyPerMtok
      : inCny * (1 - cacheDiscount)
    const cacheWrite = Number.isFinite(hit.cost.cacheWriteCnyPerMtok) ? hit.cost.cacheWriteCnyPerMtok : inCny
    const cny =
      ((Number(row.input) || 0) * inCny +
        (Number(row.cached) || 0) * cacheRead +
        (Number(row.cacheCreation) || 0) * cacheWrite +
        (Number(row.output) || 0) * outCny) /
      1e6
    if (Number.isFinite(cny)) spendByProvider[providerId] = (spendByProvider[providerId] || 0) + cny
  }

  // 网关记账常常只有 keyId，byKey 里拆不出 provider/model；
  // 这时退回到 byProvider 的整站用量，用该站可用模型价目的平均值折算。
  const avgRatesCache = new Map()
  const avgRatesOf = (providerId) => {
    if (avgRatesCache.has(providerId)) return avgRatesCache.get(providerId)
    const rates = []
    for (const offer of paidOffers || []) {
      if (offer.providerId !== providerId) continue
      const cost = offerCost(offer, settings || {}, benchmarks || {})
      if (cost.perCall || !Number.isFinite(cost.inCnyPerMtok) || !Number.isFinite(cost.outCnyPerMtok)) continue
      const inCny = cost.inCnyPerMtok
      rates.push({
        inCny,
        outCny: cost.outCnyPerMtok,
        cacheRead: Number.isFinite(cost.cacheReadCnyPerMtok) ? cost.cacheReadCnyPerMtok : inCny * (1 - cacheDiscount),
        cacheWrite: Number.isFinite(cost.cacheWriteCnyPerMtok) ? cost.cacheWriteCnyPerMtok : inCny,
      })
    }
    const avg =
      rates.length === 0
        ? null
        : rates.reduce(
            (acc, r) => ({
              inCny: acc.inCny + r.inCny / rates.length,
              outCny: acc.outCny + r.outCny / rates.length,
              cacheRead: acc.cacheRead + r.cacheRead / rates.length,
              cacheWrite: acc.cacheWrite + r.cacheWrite / rates.length,
            }),
            { inCny: 0, outCny: 0, cacheRead: 0, cacheWrite: 0 },
          )
    avgRatesCache.set(providerId, avg)
    return avg
  }

  for (const [providerId, row] of Object.entries(usage?.byProvider || {})) {
    if (!providerId || providerId === '-' || String(providerId).startsWith('dsh:')) continue
    if (spendByProvider[providerId] != null) continue // byKey 已经算过更精确的
    const rates = avgRatesOf(providerId)
    if (!rates) {
      const tokens =
        (Number(row.input) || 0) + (Number(row.output) || 0) + (Number(row.cached) || 0) + (Number(row.cacheCreation) || 0)
      if (tokens > 0) unpricedProviders.add(providerId)
      continue
    }
    const cny =
      ((Number(row.input) || 0) * rates.inCny +
        (Number(row.cached) || 0) * rates.cacheRead +
        (Number(row.cacheCreation) || 0) * rates.cacheWrite +
        (Number(row.output) || 0) * rates.outCny) /
      1e6
    if (Number.isFinite(cny) && cny > 0) spendByProvider[providerId] = cny
  }

  return { spendByProvider, unpricedProviders }
}

/** 单个窗口的六个榜。 */
function buildWindow({
  spec,
  usage,
  siteRanking,
  ranked,
  paidOffers,
  providerList,
  settings,
  benchmarks,
  costProfile,
}) {
  const providers = new Map(
    (siteRanking || []).map((rank) => [
      rank.providerId,
      { rank, ...profileOf(rank, byProviderRows(usage)[rank.providerId]) },
    ]),
  )
  const totalRequests = Number(usage?.totals?.requests) || 0

  // 站点可能没有长期评分（新站/没探过）：用 usage 里出现过的 providerId 补齐名字
  const extraIds = Object.keys(byProviderRows(usage)).filter((id) => !providers.has(id))
  for (const id of extraIds) {
    providers.set(id, { rank: null, ...profileOf(null, byProviderRows(usage)[id]) })
  }

  const nameOf = (id) => providers.get(id)?.rank?.providerName || (id === '-' ? '未归属' : id)

  // ------------------------------------------------------------ 调用次数
  const callsRows = []
  for (const [providerId, info] of providers) {
    if (info.requests <= 0) continue
    callsRows.push({
      providerId,
      providerName: nameOf(providerId),
      requests: info.requests,
      errors: info.errors,
      errorRate: info.errorRate,
      share: totalRequests > 0 ? info.requests / totalRequests : null,
      avgTtftMs: info.avgTtftMs,
      avgLatencyMs: info.avgLatencyMs,
    })
  }
  callsRows.sort((a, b) => b.requests - a.requests || String(a.providerName).localeCompare(String(b.providerName)))
  callsRows.forEach((row, index) => {
    row.rank = index + 1
  })

  // --------------------------------------------------------------- 质量
  const qualityRows = []
  for (const [providerId, info] of providers) {
    if (info.quality === null || !info.rank) continue
    const availability = info.availability ?? info.quality
    const score = round(100 * (0.6 * info.quality + 0.4 * availability), 1)
    qualityRows.push({
      providerId,
      providerName: nameOf(providerId),
      score,
      probeQuality: round(info.probeQuality, 3),
      quality: round(info.quality, 3),
      availability: round(info.availability, 3),
      errorRate: round(info.errorRate, 4),
      requests: info.requests,
      probes: info.rank.probes,
    })
  }
  qualityRows.sort((a, b) => b.score - a.score || a.providerName.localeCompare(b.providerName))
  qualityRows.forEach((row, index) => {
    row.rank = index + 1
  })

  // --------------------------------------------------------------- 稳定
  const stabilityRows = []
  for (const [providerId, info] of providers) {
    if (!info.rank) continue
    const probes = info.rank.probes || 0
    if (probes < MIN_PROBES) continue
    const availability = info.availability
    if (typeof availability !== 'number') continue
    const successRate = info.errorRate === null ? null : 1 - info.errorRate
    // 有真实流量就把可用性与成功率相乘；没流量时只体现探针可用性
    const score = round(100 * availability * (successRate === null ? 1 : successRate), 1)
    stabilityRows.push({
      providerId,
      providerName: nameOf(providerId),
      score,
      availability: round(availability, 3),
      successRate: round(successRate, 3),
      errorRate: round(info.errorRate, 4),
      requests: info.requests,
      probes,
    })
  }
  stabilityRows.sort((a, b) => b.score - a.score || a.providerName.localeCompare(b.providerName))
  stabilityRows.forEach((row, index) => {
    row.rank = index + 1
  })

  // ------------------------------------------------------------- 性价比
  const groups = effectiveCostGroups({ ranked, paidOffers, settings, benchmarks, costProfile })
  const bestByProvider = new Map()
  for (const { group, rows } of groups) {
    // 同模型内先算「有效成本」再归一，避免不同模型的绝对价格互相比较
    for (const entry of rows) {
      const info = providers.get(entry.offer.providerId)
      const quality = info?.quality
      const availability = info?.availability
      if (typeof quality !== 'number' || typeof availability !== 'number') continue
      if (availability < MIN_AVAILABILITY || quality < MIN_QUALITY) continue
      entry.eff = entry.cny / Math.max(quality * availability, QUALITY_FLOOR)
    }
    const usable = rows.filter((entry) => Number.isFinite(entry.eff))
    if (usable.length === 0) continue
    const minEff = Math.min(...usable.map((entry) => entry.eff))
    for (const entry of usable) {
      entry.premiumPct = minEff > 0 ? (entry.eff / minEff - 1) * 100 : 0
      entry.modelKey = group.modelKey
      const current = bestByProvider.get(entry.offer.providerId)
      if (!current || entry.eff < current.eff) bestByProvider.set(entry.offer.providerId, entry)
    }
  }
  const valueRows = [...bestByProvider.values()]
    .map((entry) => {
      const info = providers.get(entry.offer.providerId) || {}
      return {
        providerId: entry.offer.providerId,
        providerName: info.rank?.providerName || entry.offer.upstreamName || entry.offer.providerId,
        modelKey: entry.modelKey,
        // 实付有效单价（¥/百万 token）：展示用
        priceCny: round(entry.cny, 3),
        // 有效成本（已 ÷ 质量×可用性）：排序用
        effectiveCny: round(entry.eff, 3),
        premiumPct: round(entry.premiumPct, 1),
        trusted: true,
      }
    })
    // 有效成本几乎相同时，实付更低的排前面，避免同价并列时看起来顺序随机
    .sort((a, b) => a.effectiveCny - b.effectiveCny || a.priceCny - b.priceCny)
  valueRows.forEach((row, index) => {
    row.rank = index + 1
  })
  const isPriceEligible = new Set(valueRows.map((row) => row.providerId))
  const valueExcludedNames = [...providers.entries()]
    .filter(([id, info]) => info.rank && !isPriceEligible.has(id))
    .map(([id]) => nameOf(id))

  // --------------------------------------------------------------- 宝藏
  const treasureRows = []
  const treasureExcluded = []
  for (const [providerId, info] of providers) {
    if (!info.rank) continue
    const quality = info.quality
    const availability = info.availability
    const share = totalRequests > 0 ? info.requests / totalRequests : 0
    const probes = info.rank.probes || 0
    const reasons = []
    const why = []
    if (probes < MIN_PROBES) {
      reasons.push('probes')
      why.push('探测样本不足')
    }
    if (typeof quality !== 'number' || quality < TREASURE_MIN_QUALITY) {
      reasons.push('quality')
      why.push('质量不够高')
    }
    if (typeof availability !== 'number' || availability < TREASURE_MIN_AVAILABILITY) {
      reasons.push('availability')
      why.push('可用性不够高')
    }
    if (share > TREASURE_MAX_SHARE) {
      reasons.push('share')
      why.push('调用占比已很高')
    }
    if (why.length > 0) {
      if (probes >= MIN_PROBES) {
        // reasons 给前端做英文化（why 只是中文兜底，界面别直接用它拼英文句子）
        treasureExcluded.push({ providerId, providerName: nameOf(providerId), reasons, why: why.join('、') })
      }
      continue
    }
    treasureRows.push({
      providerId,
      providerName: nameOf(providerId),
      score: round(100 * quality * availability * (1 - Math.min(share, 1)), 1),
      quality: round(quality, 3),
      availability: round(availability, 3),
      share: round(share, 4),
      requests: info.requests,
      probes,
      avgTtftMs: info.avgTtftMs,
    })
  }
  treasureRows.sort((a, b) => b.score - a.score || a.share - b.share)
  treasureRows.forEach((row, index) => {
    row.rank = index + 1
  })

  // ---------------------------------------------------------- 余额续航
  const { spendByProvider, unpricedProviders } = estimateSpend({
    usage,
    paidOffers,
    settings,
    benchmarks,
    costProfile,
  })
  const quotaById = new Map((providerList || []).map((p) => [p.id, p]))
  const fx = cnyRateOf(settings)
  const runwayRows = []
  const runwayExcluded = []
  for (const [providerId, info] of providers) {
    if (!info.rank) continue
    const provider = quotaById.get(providerId)
    const quotaNative = Number(provider?.quotaRemaining)
    const reasons = []
    const why = []
    if (!Number.isFinite(quotaNative) || provider?.quotaRemaining === null) {
      reasons.push('noQuota')
      why.push('没有余额数据')
    }
    if (unpricedProviders.has(providerId)) {
      reasons.push('unpriced')
      why.push('用量模型没有可计价供给')
    }
    const spendCny = spendByProvider[providerId] || 0
    if (spendCny <= 0) {
      reasons.push('noSpend')
      why.push('本窗口没有消耗')
    }
    if (why.length > 0) {
      runwayExcluded.push({ providerId, providerName: nameOf(providerId), reasons, why: why.join('、') })
      continue
    }
    const quotaCny = quotaNative * (String(provider.currency || 'CNY').toUpperCase() === 'USD' ? fx : 1)
    const spendPerDay = spendCny / Math.max(1, spec.days)
    const daysLeft = spendPerDay > 0 ? quotaCny / spendPerDay : null
    runwayRows.push({
      providerId,
      providerName: nameOf(providerId),
      score: round(daysLeft, 1),
      quotaCny: round(quotaCny, 2),
      spendCny: round(spendCny, 2),
      spendPerDay: round(spendPerDay, 4),
      daysLeft: round(daysLeft, 1),
      requests: info.requests,
      days: spec.days,
    })
  }
  runwayRows.sort((a, b) => (b.daysLeft ?? -1) - (a.daysLeft ?? -1))
  runwayRows.forEach((row, index) => {
    row.rank = index + 1
  })

  const windowLabel = spec.sinceDay ? `${spec.label}（${spec.sinceDay} 起）` : spec.label

  return {
    id: spec.id,
    label: spec.label,
    sinceDay: spec.sinceDay,
    days: spec.days,
    windowLabel,
    totalRequests,
    boards: [
      {
        id: 'calls',
        title: '调用次数',
        unit: '次',
        kind: 'count',
        note: '真实网关请求（按所选时间窗口），错误率高的站要留个心眼',
        rows: callsRows,
      },
      {
        id: 'value',
        title: '性价比',
        unit: '¥/百万 token',
        kind: 'price',
        note: '实付单价（含缓存命中与实测输入占比）÷ 质量 × 可用性；只比同模型，已剔除不可信供给——和顶部挂牌 blended 价不是一个口径',
        rows: valueRows,
        excluded: valueExcludedNames,
      },
      {
        id: 'quality',
        title: '质量',
        unit: '分',
        kind: 'score',
        note: '探针质量与真实成功率各占一半，再叠可用性',
        rows: qualityRows,
      },
      {
        id: 'stability',
        title: '稳定',
        unit: '分',
        kind: 'score',
        note: '探针可用性 × 真实成功率：探针满分但线上报错的站会掉下来',
        rows: stabilityRows,
      },
      {
        id: 'treasure',
        title: '宝藏',
        unit: '分',
        kind: 'score',
        note: '质量与可用性都高、你还没怎么用的站',
        rows: treasureRows,
        excluded: treasureExcluded,
      },
      {
        id: 'runway',
        title: '余额续航',
        unit: '天',
        kind: 'days',
        note: '余额 ÷ 本窗口日均实付花费，能撑多少天；按每站实际用到的模型价目表折算',
        rows: runwayRows,
        excluded: runwayExcluded,
      },
    ],
  }
}

/**
 * @param {object} input
 * @param {Array}  input.windowSpecs   boardWindowSpecs() 的结果
 * @param {object} input.usageByWindow  { week: usageSummary, month: ..., days30: ... }
 * @param {Array}  input.siteRanking   buildSiteRanking 结果
 * @param {Array}  input.ranked        rankedWithCache（行上带 cacheHitRate）
 * @param {Array}  input.paidOffers    参与比价的付费供给
 * @param {Array}  input.providers     db.providers（取 quotaRemaining / currency）
 * @param {object} input.settings
 * @param {object} input.benchmarks
 * @param {object} input.costProfile   buildState 里的 costProfile（含 inputShareMeasured）
 * @param {object} input.usage         兼容旧调用：窗口数据缺失时当 days30 用
 */
export function buildLeaderboards({
  windowSpecs = boardWindowSpecs(),
  usageByWindow = {},
  siteRanking = [],
  ranked = [],
  paidOffers = [],
  providers = [],
  settings = {},
  benchmarks = {},
  costProfile = {},
  usage = null,
} = {}) {
  const fallback = usage || usageByWindow?.days30 || usageByWindow?.month || null
  const windows = (windowSpecs || []).map((spec) =>
    buildWindow({
      spec,
      usage: usageByWindow?.[spec.id] || fallback,
      siteRanking,
      ranked,
      paidOffers,
      providerList: providers,
      settings,
      benchmarks,
      costProfile,
    }),
  )
  return {
    generatedAt: new Date().toISOString(),
    defaultWindow: DEFAULT_BOARD_WINDOW,
    windowIds: windows.map((w) => w.id),
    windows,
  }
}

export { buildWindow }
