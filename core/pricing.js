/**
 * 比价层：把各站各不相同的计价方式，统一换算成「每百万 token 人民币」。
 *
 * 两种定价模式：
 *   manual —— 直接填该站的输入/输出单价
 *   ratio  —— 只填倍率，价格 = 基准价 × 倍率（中转站最常见的标法）
 *
 * 只有归一化之后，跨站横向比较才有意义。
 */

import { ensureFx } from './fx.js'
// 谷/峰比：手填价的谷价按基准价条目折算，口径只在这一处（core/peak.js）
import { offPeakRatioOf, peakBasisOf } from './peak.js'
// 币种只有一个真源（currency.js 零 import，不会成环）
import { normalizeCurrency } from './currency.js'
// 流量画像：输入占比与缓存命中率，用来算「期望成本」
import {
  costProfileOf,
  effectiveInPrice,
  blendedWithProfile,
  DEFAULT_INPUT_SHARE,
} from './traffic-profile.js'

const UNIT_MULTIPLIER = {
  per_mtok: 1,
  per_1k: 1000,
}

/** priceUnit 的合法值域（per_call 走独立的按次分支，不吃倍率换算） */
export const PRICE_UNITS = ['per_mtok', 'per_1k', 'per_call']

/** 人民币展示用的默认汇率；只在「把美元显示成人民币」时用到，不参与排序。
 *  必须是字面量而不是 import fx.js 的 FX_DEFAULT_CNY：fx→store→monitor→pricing
 *  存在循环，顶层取 fx 的绑定会撞 TDZ（实测 check-fx 直接 ReferenceError）。 */
export const DISPLAY_FX_DEFAULT = 7.2

/**
 * 把一条供给解析成「原始计价」，供后续换算。
 * @returns {{inPrice:number|null, outPrice:number|null, currency:string, source:string}}
 */
export function resolveOfferPrice(offer, benchmarks = {}) {
  // 定价模式是谁，就用谁：pricingMode 是权威，
  // 不能拿「倍率有没有填」猜——否则切成手动后残留的倍率会继续把价格乘一遍。
  const key = offer.benchmarkKey || offer.modelKey || offer.upstreamName
  const base = benchmarks[key]
  const ratio = Number(offer.ratio)
  const wantsRatio = offer.pricingMode === 'ratio'
  if (wantsRatio && Number.isFinite(ratio) && ratio > 0 && base) {
    const scale = (v) => (v === null || v === undefined ? null : Number(v) * ratio)
    const basisInfo = peakBasisOf(offer, base)
    // 用户的计费模型：不分峰谷的站就是「峰价 × 倍率」一路到底，
    // 只有真按峰谷计费的站才有两档。所以没有证据时一律单档，
    // 宁可少显示一行谷价，也不要给每个模型都编一个谷价（2026-11-30 反馈）。
    const useOff = basisInfo.basis === 'offpeak'
    // 倍率行同样可能是「站点拿谷价当基准价挂出来」：峰价 = 谷价 × (1/谷峰比)。
    // 系数只用于界面提示「0.09 ×2」，不改库里的 siteRatio。
    const ratioOffRatio = offPeakRatioOf(base)
    const ratioPeakFactor =
      basisInfo.basis === 'offpeak' && ratioOffRatio !== null && ratioOffRatio > 0 && ratioOffRatio < 1
        ? Math.round((1 / ratioOffRatio) * 1000) / 1000
        : 1
    return {
      inPrice: scale(base.in),
      outPrice: scale(base.out),
      offPeakInPrice: useOff ? scale(base.offPeakIn) : null,
      offPeakOutPrice: useOff ? scale(base.offPeakOut) : null,
      peakBasis: basisInfo.basis,
      peakBasisSource: basisInfo.source,
      // 判定依据（site-offpeak / custom-base / unknown…）：界面只在「判不了」时给出修正入口
      peakBasisEvidence: basisInfo.evidence || null,
      peakFactor: ratioPeakFactor,
      // 倍率口径的币种 = 基准价的币种：价格是由基准价乘出来的，不是站点报价
      currency: normalizeCurrency(base.currency),
      source: 'ratio',
    }
  }
  // 手填价同样可能是峰谷价：站点一般只报峰价，谷价按基准价条目的「谷/峰比」
  // 折算（offPeakIn / in）——这样只要在基准价表里把空闲价填上，所有手填行
  // 也能立刻算出谷价，不用逐条补绝对价。offer 上显式存过绝对谷价就以它为准。
  const manualIn = offer.inPrice === null || offer.inPrice === undefined || offer.inPrice === '' ? null : Number(offer.inPrice)
  const manualOut = offer.outPrice === null || offer.outPrice === undefined || offer.outPrice === '' ? null : Number(offer.outPrice)
  const baseOffPeakRatio = offPeakRatioOf(base)
  const explicitOffIn = Number(offer.siteBaseOffPeakIn)
  const explicitOffOut = Number(offer.siteBaseOffPeakOut)
  const hasExplicitOff =
    (Number.isFinite(explicitOffIn) && explicitOffIn > 0) ||
    (Number.isFinite(explicitOffOut) && explicitOffOut > 0)
  const basisInfo = peakBasisOf(offer, base)
  // 站点价目表里直接给了谷价绝对值的，等价于「标价是峰价」这条证据
  const basis = basisInfo.basis === 'none' && hasExplicitOff ? 'peak' : basisInfo.basis
  const ratioOk =
    baseOffPeakRatio !== null && Number.isFinite(baseOffPeakRatio) && baseOffPeakRatio > 0 && baseOffPeakRatio < 1
  // 等效倍率系数：标价是谷价时，真实倍率 = 站点倍率 × (峰价/谷价)。
  // 库里不改 siteRatio（那是站点账面值），只把系数带出去给界面显示「0.09 ×2」。
  const peakFactor = basis === 'offpeak' && ratioOk ? Math.round((1 / baseOffPeakRatio) * 1000) / 1000 : 1
  // 手填的绝对谷价（价目表里「谷价（入/出）」两列）：优先级最高。
  // 用户亲眼看过站点价格页，比我们从原价比对推出来的准；有了它就不用再猜峰/谷比。
  const listOffIn = Number(offer.offPeakIn)
  const listOffOut = Number(offer.offPeakOut)
  const hasListOff =
    manualIn !== null &&
    Number.isFinite(listOffIn) &&
    listOffIn > 0 &&
    Number.isFinite(listOffOut) &&
    listOffOut > 0
  if (hasListOff) {
    return {
      inPrice: manualIn,
      outPrice: manualOut,
      offPeakInPrice: listOffIn,
      offPeakOutPrice: listOffOut,
      peakBasis: 'peak',
      peakBasisSource: 'manual',
      peakBasisEvidence: 'manual-offpeak-price',
      // 标价是峰价、谷价是手填的：峰/谷比反过来给界面算「×N」用
      peakFactor: manualIn > 0 ? Math.round((manualIn / listOffIn) * 1000) / 1000 : 1,
      currency: normalizeCurrency(offer.currency),
      source: 'manual',
    }
  }
  // 库里 inPrice/outPrice 一律按**峰价**理解（用户定的规矩：有峰谷就填峰价）。
  // 只有「这家站确实分峰谷」才折出谷价：basis === 'offpeak'（站点标价是谷价 ⇒ 该站按时段收费），
  // 谷价 = 峰价 × 基准价的谷/峰比；basis === 'peak' 是单档价（秋 2/8），没有谷价。
  // 站点/用户明确给过绝对谷价的，走上面的 hasListOff 分支，优先。
  if ((basis === 'peak' || basis === 'offpeak') && manualIn !== null) {
    const foldOff = basis === 'offpeak' && ratioOk
    return {
      inPrice: manualIn,
      outPrice: manualOut,
      offPeakInPrice: foldOff ? manualIn * baseOffPeakRatio : null,
      offPeakOutPrice: foldOff && manualOut !== null ? manualOut * baseOffPeakRatio : null,
      peakBasis: 'peak',
      peakBasisSource: basisInfo.source,
      peakBasisEvidence: basisInfo.evidence || null,
      peakFactor: 1,
      currency: normalizeCurrency(offer.currency),
      source: 'manual',
    }
  }
  // 说它是谷价、却查不到谷/峰比：不能瞎除，退回「只有一个价」
  const noneBasis = basis === 'offpeak'
  return {
    inPrice: manualIn,
    outPrice: manualOut,
    offPeakInPrice:
      noneBasis
        ? null
        : Number.isFinite(explicitOffIn) && explicitOffIn > 0
          ? explicitOffIn
          : null,
    offPeakOutPrice:
      noneBasis
        ? null
        : Number.isFinite(explicitOffOut) && explicitOffOut > 0
          ? explicitOffOut
          : null,
    peakBasis: noneBasis ? 'none' : basis,
    peakBasisSource: noneBasis ? 'auto' : basisInfo.source,
    peakBasisEvidence: basisInfo.evidence || null,
    peakFactor: 1,
    // 手填价的币种：落价时由 inventory 按站点价目表写好（core/currency.js），
    // 这里只做归一化——缺字段/脏值一律当美元
    currency: normalizeCurrency(offer.currency),
    source: 'manual',
  }
}

/**
 * 单个模型供给的实际成本。
 *
 * 基准口径是 **美元 / 每百万 token** —— 绝大多数中转站按美元标价，用美元比较
 * 不需要经过汇率，汇率一变也不会让历史结论跟着变。人民币只是展示口径
 * （`*CnyPerMtok` 由美元乘汇率得出），不参与任何排序。
 *
 * @returns {{inUsdPerMtok:number|null, outUsdPerMtok:number|null, blendedUsdPerMtok:number|null,
 *            inCnyPerMtok:number|null, outCnyPerMtok:number|null, blendedCnyPerMtok:number|null,
 *            complete:boolean}}
 */
/**
 * 一条供给的成本。
 *
 * `profile` 是这条供给的流量画像（`{ cacheHitRate, inputShare }`）。
 * `blendedUsdPerMtok` 仍是**旧口径**（固定输入权重、忽略缓存），
 * 新口径在 `blendedUsdPerMtokExpected`；两者同时返回，便于并列展示与一键回滚。
 */
export function offerCost(offer, settings = {}, benchmarks = {}, profile = {}) {
  // 汇率只有 fx 模块一个真源；settings.fxUsdCny 是兼容镜像，别再直接读
  const fx = Number(ensureFx(settings).rates.CNY) || DISPLAY_FX_DEFAULT
  const rawWeight = Number(settings.blendInputWeight)
  const weight = Number.isFinite(rawWeight) ? Math.min(Math.max(rawWeight, 0), 1) : 0.25
  const mult = UNIT_MULTIPLIER[offer.priceUnit] ?? 1

  const resolved = resolveOfferPrice(offer, benchmarks)

  // 「1 个标价单位 = 多少人民币」（站点详情页填的「充 ¥__ 得 __ 额度」）。
  // 它不折进汇率里：站点写 $ 时数字是**额度**而不是美元，「充 100 得 100 额度」的站
  // 1 额度就是 1 元，和「美元 × 汇率」是两回事。缺省值按标价币种还原成旧口径
  // （人民币标价 ×1、美元标价 ×fx），所以没填这个字段的站结果一字不变。
  const siteUnit = Number(offer.billingUnitCny)
  const unit = Number.isFinite(siteUnit) && siteUnit > 0 ? siteUnit : resolved.currency === 'CNY' ? 1 : fx

  // ---- 按次计费：inPrice 即「每次请求的价格」，outPrice 不适用。
  // 与按 token 的供给量纲不同，token 口径字段全空——比价排序自然落到组尾，
  // 前端按「/次」显示；免费判定走 free.js 的 per_call 分支。
  if (offer.priceUnit === 'per_call') {
    const raw = Number(resolved.inPrice)
    const hasCall = resolved.inPrice !== null && Number.isFinite(raw)
    // 按次的单价同样是「标价单位」，要走同一个 unit 换算，否则同一站
    // token 行按 1 元/额度算、按次行却按 7.2 元/额度算，两栏对不上
    const callCny = hasCall ? raw * unit : null
    const callUsd = hasCall ? (raw * unit) / fx : null
    return {
      perCall: true,
      // 这一行实际按哪个币种算的钱（ratio 行是基准价的币种，手填行是站点价目表币种）
      currency: resolved.currency,
      callPriceUsd: callUsd,
      callPriceCny: callCny,
      inUsdPerMtok: null,
      outUsdPerMtok: null,
      blendedUsdPerMtok: null,
      offPeakInUsdPerMtok: null,
      offPeakOutUsdPerMtok: null,
      offPeakBlendedUsdPerMtok: null,
      inCnyPerMtok: null,
      outCnyPerMtok: null,
      blendedCnyPerMtok: null,
      offPeakBlendedCnyPerMtok: null,
      offPeakBlendedUsdPerMtokExpected: null,
      offPeakBlendedCnyPerMtokExpected: null,
      // 按次供给没有「每百万 token」概念，期望口径同样为空（保持字段齐整）
      inUsdPerMtokEffective: null,
      blendedUsdPerMtokExpected: null,
      blendedCnyPerMtokExpected: null,
      costProfile: null,
      hasOffPeak: false,
      complete: false,
    }
  }

  // 人民币标价的供给按汇率折成美元，参与比较的一律是美元。
  // `unit` 已在上面对齐到「1 个标价单位 = 多少人民币」，这里只做单位换算。
  const toUsd = (price) => {
    if (price === null || !Number.isFinite(price)) return null
    const perMtok = price * mult
    return (perMtok * unit) / fx
  }

  const inUsdPerMtok = toUsd(resolved.inPrice)
  const outUsdPerMtok = toUsd(resolved.outPrice)
  const complete = inUsdPerMtok !== null && outUsdPerMtok !== null

  let blendedUsdPerMtok = null
  if (complete) blendedUsdPerMtok = inUsdPerMtok * weight + outUsdPerMtok * (1 - weight)
  else if (inUsdPerMtok !== null) blendedUsdPerMtok = inUsdPerMtok
  else if (outUsdPerMtok !== null) blendedUsdPerMtok = outUsdPerMtok

  // 峰谷：只算空闲时段的展示价，排序仍用高峰价，避免选站结果随时间跳变
  const offPeakInUsd = toUsd(resolved.offPeakInPrice)
  const offPeakOutUsd = toUsd(resolved.offPeakOutPrice)
  const hasOffPeak = offPeakInUsd !== null || offPeakOutUsd !== null
  let offPeakBlendedUsdPerMtok = null
  if (hasOffPeak) {
    const i = offPeakInUsd ?? inUsdPerMtok
    const o = offPeakOutUsd ?? outUsdPerMtok
    if (i !== null && o !== null) offPeakBlendedUsdPerMtok = i * weight + o * (1 - weight)
  }

  const toCny = (usd) => (usd === null ? null : usd * fx)

  // ---- 期望成本：把「输入占比」与「缓存命中率」代入
  const cp = costProfileOf(settings)
  const share =
    cp.inputShare === 'auto'
      ? typeof profile?.inputShare === 'number' && Number.isFinite(profile.inputShare)
        ? profile.inputShare
        : DEFAULT_INPUT_SHARE
      : cp.inputShare
  const cacheHitRate =
    typeof profile?.cacheHitRate === 'number' && Number.isFinite(profile.cacheHitRate)
      ? profile.cacheHitRate
      : null
  const profileInEffective = cp.cacheDiscountEnabled
    ? effectiveInPrice(inUsdPerMtok, cacheHitRate, cp.cacheDiscount)
    : inUsdPerMtok
  const expectedBlend =
    cp.mode === 'legacy'
      ? blendedUsdPerMtok
      : blendedWithProfile({
          inUsdPerMtok,
          outUsdPerMtok,
          inputShare: share,
          hitRate: cacheHitRate,
          cacheDiscount: cp.cacheDiscount,
          cacheDiscountEnabled: cp.cacheDiscountEnabled,
        })
  // 谷段也要走同一条期望成本折算（真实输入占比 + 缓存折扣）。
  // 否则会拿「谷价 × 25/75 老权重」去比「峰价 × 实测占比」，两种口径混着比必错：
  // 实测 INAI 谷段算出来比峰段还贵，就是因为一边折了缓存、一边没折。
  const offPeakExpectedBlend =
    !hasOffPeak || cp.mode === 'legacy'
      ? offPeakBlendedUsdPerMtok
      : blendedWithProfile({
          inUsdPerMtok: offPeakInUsd ?? inUsdPerMtok,
          outUsdPerMtok: offPeakOutUsd ?? outUsdPerMtok,
          inputShare: share,
          hitRate: cacheHitRate,
          cacheDiscount: cp.cacheDiscount,
          cacheDiscountEnabled: cp.cacheDiscountEnabled,
        })

  const profileUsed = {
    mode: cp.mode,
    inputShare: share,
    cacheHitRate,
    cacheDiscount: cp.cacheDiscount,
    cacheDiscountEnabled: cp.cacheDiscountEnabled,
  }

  // 缓存读/写价：与 in/out 价出自同一张价目表、同一币种，必须走同样的
  // currency 折算——此前一律当人民币，美元标价站的缓存价会差一个汇率的平方
  const toCnyPrice = (raw) => {
    if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) return null
    const perM = Number(raw) * mult
    return perM * unit
  }
  const cacheReadCny = toCnyPrice(offer.cacheReadPrice)
  const cacheWriteCny = toCnyPrice(offer.cacheWritePrice)

  return {
    inUsdPerMtok,
    outUsdPerMtok,
    blendedUsdPerMtok,
    // 这一行实际按哪个币种算的钱（ratio 行是基准价的币种，手填行是站点价目表币种）
    currency: resolved.currency,
    // 缓存读价（人民币/百万 token）；站点没公布时为 null，调用方退回输入价
    cacheReadCnyPerMtok: cacheReadCny,
    cacheReadUsdPerMtok: cacheReadCny === null ? null : cacheReadCny / fx,
    cacheWriteCnyPerMtok: cacheWriteCny,
    cacheWriteUsdPerMtok: cacheWriteCny === null ? null : cacheWriteCny / fx,
    offPeakInUsdPerMtok: offPeakInUsd,
    offPeakOutUsdPerMtok: offPeakOutUsd,
    offPeakBlendedUsdPerMtok,
    // 谷段的期望成本（与峰段同一口径）：决策页「按时段价排序」用它，
    // 不要用上面那个老权重的 blended，两者不可比
    offPeakBlendedUsdPerMtokExpected: offPeakExpectedBlend,
    offPeakBlendedCnyPerMtokExpected: toCny(offPeakExpectedBlend),
    // ---- 期望成本口径（排序用它）
    inUsdPerMtokEffective: profileInEffective,
    blendedUsdPerMtokExpected: expectedBlend,
    blendedCnyPerMtokExpected: toCny(expectedBlend),
    costProfile: profileUsed,
    // 展示用的人民币值（只影响显示，不参与排序）
    inCnyPerMtok: toCny(inUsdPerMtok),
    outCnyPerMtok: toCny(outUsdPerMtok),
    // 谷段的输入/输出单价：比价页谷段要跟「综合成本」同口径，不能只换综合价、
    // 入出价还挂着峰价，否则一行里两个时段混着看
    offPeakInCnyPerMtok: toCny(offPeakInUsd),
    offPeakOutCnyPerMtok: toCny(offPeakOutUsd),
    blendedCnyPerMtok: toCny(blendedUsdPerMtok),
    offPeakBlendedCnyPerMtok: toCny(offPeakBlendedUsdPerMtok),
    hasOffPeak,
    // 这条供给的峰谷口径：none 不分峰谷 / peak 标价是峰价 / offpeak 标价是谷价
    peakBasis: resolved.peakBasis || 'none',
    peakBasisSource: resolved.peakBasisSource || 'auto',
    peakBasisEvidence: resolved.peakBasisEvidence || null,
    peakFactor: resolved.peakFactor || 1,
    complete,
  }
}

/**
 * 按归一化模型分组，组内按综合成本升序。
 *
 * 不可信的供给仍然列出（价格信息本身有用），但不参与「最便宜」与价差的判定，
 * 否则会和 headline、路由的选择打架。
 */
export function rankByModel(offers, settings = {}, benchmarks = {}, isTrusted = () => true, profile = {}) {
  const groups = new Map()
  const unpriced = []

  for (const offer of offers) {
    const cost = offerCost(offer, settings, benchmarks, profile)
    const row = { offer, cost }
    // 按次计费：有单价的进正常分组（前端显示「/次」、不参与按 token 的
    // 最便宜判定——量纲不同没法比），没填单价的才算未定价
    if (cost.perCall) {
      if (cost.callPriceUsd === null) unpriced.push(row)
      else {
        const key = offer.modelKey || offer.upstreamName
        if (!groups.has(key)) groups.set(key, [])
        groups.get(key).push(row)
      }
      continue
    }
    if (cost.blendedUsdPerMtok === null) {
      unpriced.push(row)
      continue
    }
    const key = offer.modelKey || offer.upstreamName
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }

  const ranked = [...groups.entries()].map(([modelKey, rows]) => {
    // 按次计价的行与按 token 的行量纲不同，不能同列比价：排在组尾，
    // 彼此之间按每次单价升序
    rows.sort((a, b) => {
      if (Boolean(a.cost.perCall) !== Boolean(b.cost.perCall)) return a.cost.perCall ? 1 : -1
      if (a.cost.perCall) return a.cost.callPriceUsd - b.cost.callPriceUsd
      if (a.cost.complete !== b.cost.complete) return a.cost.complete ? -1 : 1
      return a.cost.blendedUsdPerMtok - b.cost.blendedUsdPerMtok
    })

    // 最便宜 / 价差只在按 token 的行里算——把按次行混进来会得出假结论
    const tokenRows = rows.filter((r) => !r.cost.perCall)
    const trustedToken = tokenRows.filter((r) => isTrusted(r.offer.id))
    const statsRows = trustedToken.length > 0 ? trustedToken : tokenRows
    const cheapest = statsRows[0]?.cost.blendedUsdPerMtok ?? null
    const priciest = statsRows.length > 1 ? statsRows[statsRows.length - 1].cost.blendedUsdPerMtok : null
    // 0 是合法的「最便宜」（如 blendInputWeight=1 且输入价 0 的促销价），
    // 判空必须用显式 null 比较——此前 cheapest=0 被 falsy 判掉，整组价差全没
    const spreadPct =
      cheapest !== null && priciest !== null && priciest > 0
        ? Math.round(((priciest - cheapest) / priciest) * 100)
        : null
    const cheapestId = statsRows[0]?.offer.id ?? null

    return {
      modelKey,
      rows: rows.map((r) => ({
        offerId: r.offer.id,
        providerId: r.offer.providerId,
        credentialId: r.offer.credentialId,
        upstreamName: r.offer.upstreamName,
        group: r.offer.group || '',
        pricingMode: r.offer.pricingMode || 'manual',
        ratio: r.offer.ratio ?? null,
        siteRatio: r.offer.siteRatio ?? null,
        // 「单价 ÷ 基准价」算出来的倍率（core/quote.js）：这是全站唯一的折扣口径，
        // 站点自己填的 siteRatio 只当参考。面板、决策页都读这两个。
        ratioIn: Number.isFinite(r.offer.ratioIn) ? r.offer.ratioIn : null,
        ratioOut: Number.isFinite(r.offer.ratioOut) ? r.offer.ratioOut : null,
        ratioSource: r.offer.ratioSource ?? null,
        benchmarkKey: r.offer.benchmarkKey ?? null,
        // 显示币种必须跟着「算钱用的币种」走：ratio 行的价格是基准价乘出来的，
        // 行上残留的 offer.currency 可能是别的口径（曾出现显示美元、按人民币算）
        currency: r.cost.currency ?? r.offer.currency,
        priceUnit: r.offer.priceUnit,
        // 按次计费行：blended* 全 null、perCall 标位 + 单次价（CNY 展示口径）
        perCall: Boolean(r.cost.perCall),
        callPriceCny: r.cost.callPriceCny ?? null,
        inPrice: r.offer.inPrice,
        outPrice: r.offer.outPrice,
        inUsdPerMtok: r.cost.inUsdPerMtok,
        outUsdPerMtok: r.cost.outUsdPerMtok,
        blendedUsdPerMtok: r.cost.blendedUsdPerMtok,
        offPeakBlendedUsdPerMtok: r.cost.offPeakBlendedUsdPerMtok,
        inCnyPerMtok: r.cost.inCnyPerMtok,
        outCnyPerMtok: r.cost.outCnyPerMtok,
        offPeakInCnyPerMtok: r.cost.offPeakInCnyPerMtok,
        offPeakOutCnyPerMtok: r.cost.offPeakOutCnyPerMtok,
        blendedCnyPerMtok: r.cost.blendedCnyPerMtok,
        blendedCnyPerMtokExpected: r.cost.blendedCnyPerMtokExpected,
        offPeakBlendedCnyPerMtok: r.cost.offPeakBlendedCnyPerMtok,
        offPeakBlendedCnyPerMtokExpected: r.cost.offPeakBlendedCnyPerMtokExpected,
        hasOffPeak: r.cost.hasOffPeak,
        // 峰谷口径：解析结果（none/peak/offpeak）+ 用户声明的原始值（auto 表示跟随推断）
        peakBasis: r.cost.peakBasis || 'none',
        peakBasisDeclared: r.offer.peakBasis || 'auto',
        peakBasisSource: r.cost.peakBasisSource || 'auto',
        peakBasisEvidence: r.cost.peakBasisEvidence || null,
        peakFactor: r.cost.peakFactor || 1,
        complete: r.cost.complete,
        trusted: isTrusted(r.offer.id),
        isCheapest: r.offer.id === cheapestId,
        deltaPct:
          cheapest !== null && cheapest > 0 && r.cost.blendedUsdPerMtok !== null && isTrusted(r.offer.id)
            ? Math.round(((r.cost.blendedUsdPerMtok - cheapest) / cheapest) * 100)
            : null,
      })),
      cheapest,
      priciest,
      spreadPct,
      providerCount: new Set(rows.map((r) => r.offer.providerId)).size,
    }
  })

  ranked.sort((a, b) => {
    if (b.spreadPct !== null && a.spreadPct !== null) return b.spreadPct - a.spreadPct
    return (b.rows.length || 0) - (a.rows.length || 0)
  })

  return { ranked, unpriced: unpriced.map((r) => r.offer) }
}

/**
 * 汇总指标，供看板顶部展示。
 * 价差只统计 isTrusted 的供给——否则会把「便宜但不可用」的站算进去，
 * 和 headline 的口径不一致，用户会觉得两个数对不上。
 */
export function summarize(offers, settings = {}, benchmarks = {}, isTrusted = () => true, profile = {}) {
  const { ranked, unpriced } = rankByModel(offers, settings, benchmarks, isTrusted, profile)

  const spreads = []
  // 倍数口径：最贵 ÷ 最便宜。和「省百分之多少」是两回事——
  // 省 63% 的价差其实是 2.7 倍，卡片只写百分比会被读成「只贵 63%」。
  const ratios = []
  for (const group of ranked) {
    const rows = group.rows.filter((row) => isTrusted(row.offerId))
    if (rows.length < 2) continue
    const cheapest = rows[0].blendedUsdPerMtok
    const priciest = rows[rows.length - 1].blendedUsdPerMtok
    // cheapest=0 合法（同 rankByModel 的处理）；priciest=0 时除零无意义
    if (cheapest === null || priciest === null || priciest <= 0) continue
    spreads.push(Math.round(((priciest - cheapest) / priciest) * 100))
    if (cheapest > 0) ratios.push(priciest / cheapest)
  }

  const comparable = ranked.filter((group) => group.providerCount > 1)
  return {
    offerCount: offers.length,
    pricedCount: offers.length - unpriced.length,
    modelCount: ranked.length,
    comparableCount: comparable.length,
    providerCount: new Set(offers.map((o) => o.providerId)).size,
    avgSpreadPct: spreads.length ? Math.round(spreads.reduce((a, b) => a + b, 0) / spreads.length) : null,
    maxSpreadPct: spreads.length ? Math.max(...spreads) : null,
    maxSpreadRatio: ratios.length ? Math.round(Math.max(...ratios) * 10) / 10 : null,
  }
}

/**
 * 生成一句人话结论——看板与宣传截图的主角。
 *
 * 选择顺序：
 *   1. 用户「关心」的模型（按用量 > 手动排序 > 探过的顺序挑第一个能比价的）
 *   2. 都没有时，回落到价差最大的模型
 *
 * 光按价差排会出现「你只关心 gpt-4o，它却给你推 deepseek 省了 90%」的尴尬。
 *
 * isTrusted 用来剔除探针判定不可信的供给：结论句不能推荐一个会挂或掉包的站，
 * 否则它和路由的实际选择会自相矛盾。
 */
export function headline(ranked, providers, isTrusted = () => true, focusModels = [], settings = {}) {
  const fxFor = (s) => Number(ensureFx(s).rates.CNY) || DISPLAY_FX_DEFAULT
  const nameOf = (id) => providers.find((p) => p.id === id)?.name || '未知站'

  const groups = ranked
    .map((group) => {
      const rows = group.rows.filter((row) => isTrusted(row.offerId))
      if (rows.length < 2) return null
      const cheapest = rows[0].blendedUsdPerMtok
      const priciest = rows[rows.length - 1].blendedUsdPerMtok
      // cheapest=0 合法（同 rankByModel 的处理）；priciest=0 时除零无意义
      if (cheapest === null || priciest === null || priciest <= 0) return null
      return {
        modelKey: group.modelKey,
        top: rows[0],
        spreadPct: Math.round(((priciest - cheapest) / priciest) * 100),
      }
    })
    .filter(Boolean)

  let best = null
  for (const key of focusModels) {
    const hit = groups.find((g) => g.modelKey === key)
    if (hit) {
      best = hit
      break
    }
  }
  if (!best) best = [...groups].sort((a, b) => b.spreadPct - a.spreadPct)[0]
  if (!best) return null

  // 排序口径是美元；text 固定按人民币，界面自己按显示币种格式化
  const priceUsd = Math.round(best.top.blendedUsdPerMtok * 10000) / 10000
  const price = Math.round(priceUsd * fxFor(settings) * 100) / 100
  const providerName = nameOf(best.top.providerId)
  return {
    modelKey: best.modelKey,
    providerName,
    price,
    priceUsd,
    spreadPct: best.spreadPct,
    // 一句人话，别写成「模型 X 目前站点 Y 最便宜」这种机器腔
    text: `同样用 ${best.modelKey}，现在选「${providerName}」最划算：¥${price.toFixed(2)}/百万 token，比最贵的站省 ${best.spreadPct}%。`,
  }
}
