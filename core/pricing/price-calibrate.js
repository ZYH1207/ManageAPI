/**
 * 基准价页的「一键校准（账单实测价）」：拿某个站的账单实付价，和它自己的标价逐模型对一遍。
 *
 * ## 它回答什么
 *
 * 标价 = 站点承诺「你按这个价付」；实付 = 它账单里实际扣了多少。
 * 两者不是一回事：有的站标价挂着原价、实收打一折（破甲AI：标 1.0，实扣 0.1），
 * 也有的站标价就是实收。这一页只回答「差多少」，**不改任何价格**——
 * 用户点了「校准」也只是一个报告，写库是另一件事（本轮不做）。
 *
 * ## 为什么按站一次只算一个站
 *
 * `billedFor` 传入 providerId 后只认该站的账单切片，不会把绿萝的折扣贴到秋头上。
 * 这一层刻意只接受一个 providerId：跨站汇总必然要回答「同一模型两个站口径差 10 倍时
 * 听谁的」，而答案取决于用户想校准哪个站，不该由代码替他决定。
 *
 * ## 证据过期要显式说
 *
 * 秋的账单停在 2026-11-27（站不可达，采集断了）。这时列表可能仍有行，
 * 但数字是 8 天前的。所以输出里必带 `stale` 与 `lastDay`，前端必须显示
 * 「证据已过期（最后一天 …）」，不能静默把旧数字当现状。
 */

import { buildBilledIndex, billedFor } from '../ledger/billed-price.js'
import { offerCost } from './pricing.js'

/** 差异在这个百分比以内视为「无需校准」 */
export const CALIBRATE_THRESHOLD_PCT = 10
/** 账单证据超过这么多天没更新就标记 stale */
export const STALE_AFTER_DAYS = 3

/**
 * 站点记账单位 → 人民币/Mtok 的换算系数。
 *
 * **唯一入口**：先看 provider.unitPrice（站点页那个「充值汇率：1 个站点货币单位值多少人民币」），
 * 再看 RUSD 的全局 fx；两者都没有时**返回 null**——
 * 因为本仓库对「USD」存在两种解释（`offerCost` 按 1:1，`overviewBalanceCny` 按 ×fx），
 * 在没有站点级汇率的情况下，任何一边都可能错。宁可不出数，也不出一个单位错配的数。
 *
 * @returns {{rate: number, source: 'provider.unitPrice'|'fx'} | null}
 */
export function billedRateOf(provider, settings = {}) {
  const direct = Number(provider && provider.unitPrice)
  if (Number.isFinite(direct) && direct > 0) return { rate: direct, source: 'provider.unitPrice' }
  const currency = String((provider && provider.currency) || '').toUpperCase()
  if (currency === 'RUSD') {
    const fx = Number(settings && settings.fx && settings.fx.rates && settings.fx.rates.CNY)
    if (Number.isFinite(fx) && fx > 0) return { rate: fx, source: 'fx' }
  }
  return null
}

const round1 = (v) => (v === null || v === undefined ? null : Math.round(v * 10) / 10)
const round6 = (v) => (v === null || v === undefined ? null : Math.round(v * 1e6) / 1e6)
const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : null)

/** 'YYYY-MM-DD' → 距今天数 */
function ageDays(day, now) {
  const t = Date.parse(`${day}T00:00:00Z`)
  if (!Number.isFinite(t)) return null
  const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate())
  return Math.round((today - t) / 86400000)
}

/**
 * 生成一个站的校准报告。
 *
 * @param {object} db 完整 db（读 ledger / offers / providers / settings / benchmarks）
 * @param {{providerId: string, days?: number, now?: Date}} options
 * @returns {{
 *   ok: boolean, providerId: string, providerName: string, days: number,
 *   lastDay: string|null, stale: boolean, thresholdPct: number,
 *   models: Array<object>, offenders: Array<object>, needsCalibration: boolean,
 *   reason?: string
 * }}
 */
export function buildCalibration(db, { providerId, days = 7, now = new Date() } = {}) {
  const id = String(providerId || '')
  const provider = (db?.providers || []).find((p) => p && p.id === id) || null
  const empty = {
    ok: false,
    providerId: id,
    providerName: provider ? provider.name || provider.id : '',
    days,
    lastDay: null,
    stale: false,
    thresholdPct: CALIBRATE_THRESHOLD_PCT,
    models: [],
    offenders: [],
    needsCalibration: false,
  }
  if (!id || !provider) return { ...empty, reason: '没有这个站点' }
  if (provider.paused) return { ...empty, reason: '站点已暂停，先恢复再校准' }

  const index = buildBilledIndex(db, {
    days,
    aliases: (db.settings && db.settings.modelAliases) || null,
    now,
  })
  const benchmarks = db.benchmarks || {}
  const settings = db.settings || {}

  const models = []
  let lastDay = null
  for (const offer of db.offers || []) {
    if (!offer || offer.providerId !== id) continue
    // 按分组取实付：同一模型挂多个分组时，不能把 A 组的实付贴到 B 组
    const billed = billedFor(index, offer, { groupAware: true })
    if (!billed) continue
    const cost = offerCost(offer, settings, benchmarks)
    const listedIn = num(cost.inCnyPerMtok)
    const listedOut = num(cost.outCnyPerMtok)
    const billedIn = num(billed.in)
    const billedOut = num(billed.out)
    // 单位：标价固定人民币/Mtok（offerCost 已归一）；实付是站点记账单位
    const billedUnit = String(provider.currency || '').toUpperCase() || 'unknown'
    const rateInfo = billedRateOf(provider, settings)
    const billedInCny = rateInfo && billedIn !== null ? round6(billedIn * rateInfo.rate) : null
    const billedOutCny = rateInfo && billedOut !== null ? round6(billedOut * rateInfo.rate) : null
    // 差异口径：(标价 − 实付) / 实付，**只在两边都换算成人民币之后**才允许算。
    // 单位不可换算时一律 null——单位错配算出来的百分比比没有更糟。
    const pct = (listed, actualCny) =>
      !rateInfo || listed === null || actualCny === null || actualCny <= 0
        ? null
        : round1(((listed - actualCny) / actualCny) * 100)
    const inPct = pct(listedIn, billedInCny)
    const outPct = pct(listedOut, billedOutCny)
    const worst = [inPct, outPct].filter((v) => v !== null).map(Math.abs)
    models.push({
      modelKey: offer.modelKey || offer.upstreamName || '',
      upstreamName: offer.upstreamName || null,
      group: offer.group || '',
      offerId: offer.id,
      listedIn,
      listedOut,
      listedUnit: 'CNY',
      billedIn: round6(billedIn),
      billedOut: round6(billedOut),
      billedUnit,
      // 换算后的实付（人民币/Mtok），与标价同口径；换算不了就是 null
      billedInCny,
      billedOutCny,
      rate: rateInfo ? rateInfo.rate : null,
      rateSource: rateInfo ? rateInfo.source : null,
      unitReason: rateInfo ? null : '账单单位未知或站点未设置充值汇率，无法与人民币标价比较',
      inPct,
      outPct,
      // 折扣 = 实付 ÷ 标价（<1 表示站点在打折）；同样要求单位可换算
      discount: !rateInfo || !listedIn || billedInCny === null || listedIn <= 0 ? null : round6(billedInCny / listedIn),
      requests: billed.requests ?? null,
      evidenceScope: billed.scope,
      lastDay: billed.lastDay || null,
    })
    if (billed.lastDay && (!lastDay || billed.lastDay > lastDay)) lastDay = billed.lastDay
    models[models.length - 1]._worst = worst.length ? Math.max(...worst) : null
  }

  const age = lastDay ? ageDays(lastDay, now) : null
  const stale = age === null ? false : age > STALE_AFTER_DAYS
  // 差异超阈值的项（按最差的那条排序，方便第一眼看到问题）
  const offenders = models
    .filter((m) => m._worst !== null && m._worst > CALIBRATE_THRESHOLD_PCT)
    .sort((a, b) => (b._worst || 0) - (a._worst || 0))
  for (const m of models) delete m._worst
  models.sort((a, b) => {
    const wa = Math.max(Math.abs(a.inPct ?? 0), Math.abs(a.outPct ?? 0))
    const wb = Math.max(Math.abs(b.inPct ?? 0), Math.abs(b.outPct ?? 0))
    return wb - wa
  })

  // 有任何一行算不出差异，就要在报告层面说明原因，不能只让前端逐行猜
  const unitBlocked = models.some((m) => m.unitReason)
  const unitReason = unitBlocked ? '部分模型的账单单位无法换算成人民币（站点未设置充值汇率），这些行不给差异' : null

  if (models.length === 0) {
    return { ...empty, lastDay, stale, reason: `这个站点在最近 ${days} 天里没有账单明细` }
  }
  return {
    ...empty,
    ok: true,
    lastDay,
    stale,
    models,
    offenders,
    needsCalibration: offenders.length > 0,
    unitBlocked,
    unitReason,
  }
}
