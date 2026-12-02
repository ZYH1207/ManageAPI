/**
 * 路由层：给定一个客户端请求的模型名，决定这一单交给谁。
 *
 * 决策规则（刻意做成可解释的两步，而不是加权打分）：
 *   1. 硬约束：只留评分健康（healthy）的供给；首字超限的排除
 *   2. 排序：按用户选的「决策侧重」升序（settings.decisionMode，见 decision-mode.js）：
 *        价格档比名义单价、性价比档比有效成本、质量档先比质量再比价格
 *
 * 排序偏好只决定「谁能排前面」，不参与第 1 步的准入；两个开关各管一件事，
 * 混成一个滑块用户就说不清自己改的是哪条规则。
 *
 * 但用户可以在探针页打开「放行可疑供给」：打开后探针判定不可信/过期的照样参与排序，
 * 由「价格 ÷ 质量」自己去权衡——质量差一半，成本就翻倍，贵不到哪里去才轮得到它。
 * 快慢不是准入门槛：首字与速度按「同模型在售供给的中位」折算成体验分乘进质量，
 * 慢的站照样能参选，只是有效成本被除得更高（固定毫秒上限会误杀——探针量的是
 * 1k 级短请求，真实首字要慢 3~4 倍）。
 *
 * 全都不可用时不做硬拒绝——按排序键排下去试（routable=false 的留在候选尾部），
 * 并在响应头打 X-ManageAPI-Degraded: 1，让客户端知道这一单是「硬试」出来的。
 * 库里根本没有候选时不是降级，而是 404/402，并带 blockedModelReport 的结构化原因。
 * 个人工具里「能用」通常比「严格」更重要。
 */
import { offerCost } from './pricing.js'
import { isRoutable, effectiveCost, THRESHOLDS, NO_EVIDENCE_QUALITY } from './score.js'
import { experienceScores } from './experience.js'
import { normalizeModelKey } from './inventory.js'
import { normalizeDecisionMode, compareByMode, sortValueOf } from './decision-mode.js'
import { bucketLabel } from './speed-profile.js'

const INFINITY_COST = Number.POSITIVE_INFINITY

/** scoreOffers 返回 Map，但也允许传普通对象，两种都兼容。 */
function getScore(scores, offerId) {
  if (!scores) return undefined
  return scores instanceof Map ? scores.get(offerId) : scores[offerId]
}

/**
 * @param {{offers, providers, credentials, scores, benchmarks, settings, model, order?, profiles?}} input
 *   order —— 用户手动调过的 offerId 顺序；只影响可用的那几条，不影响可用性判定
 *   profiles —— offerId → {cacheHitRate, inputShare} 的流量画像；缺省时按设置里的固定值算
 * @returns {Array<{offer,provider,credential,price,priceUsd,quality,routable,effective,status,ttftMs}>}
 */
export function selectCandidates({
  offers,
  providers,
  credentials,
  scores,
  benchmarks,
  settings,
  model,
  order,
  profiles,
  stickyOfferId = null,
  stickinessPct = 0.05,
  // 时段口径：'peak' 峰价 | 'offpeak' 谷价。调用方（daemon）按此刻是否谷段决定传什么；
  // 决策页排序与网关选站必须用同一个值，否则又会出现「页面排头 ≠ 网关会调谁」这种自相矛盾的界面。
  slot = 'peak',
  // 成本口径：'conservative' 保守价（不假设缓存命中）| 'measured' 实测价（按缓存命中率折算）。
  // 由 settings.costBasis 决定，页面顶部「排序口径」按钮写的就是这个开关——
  // 它以前只管表格怎么排，网关照样按保守价选站，于是「第 1 行最便宜，当前却在第 7 行」。
  basis = 'conservative',
}) {
  const key = normalizeModelKey(model)
  // 用户开关：探针说可疑的也让它正常参与排序（快慢不设门槛，由体验分折算）
  const allowUntrusted = Boolean(settings?.allowUntrusted)
  // 排序偏好（价格 / 性价比 / 质量）：只改排序键，不改上面两条准入判定
  const decisionMode = normalizeDecisionMode(settings?.decisionMode)
  // 流量画像：Map 或普通对象都兼容（网关热路径传 Map，测试可以传对象）
  const profileOf = (offer) =>
    (profiles instanceof Map ? profiles.get(offer.id) : profiles?.[offer.id]) || null
  const matched = offers.filter(
    (offer) =>
      offer.modelKey === key ||
      offer.upstreamName === model ||
      normalizeModelKey(offer.upstreamName) === key,
  )

  const rows = matched.map((offer) => {
    const provider = providers.find((p) => p.id === offer.providerId)
    const credential =
      (offer.credentialId && credentials.find((c) => c.id === offer.credentialId)) ||
      // 优先用同分组的 Key：不同分组的 Key 权限和倍率可能不同
      credentials.find(
        (c) => c.providerId === offer.providerId && (c.group || '') === (offer.group || ''),
      ) ||
      credentials.find((c) => c.providerId === offer.providerId)
    const profile = profileOf(offer)
    // 两套成本口径：
    //   保守 = 假设这次请求完全没命中缓存（cacheHitRate 传 null），牌价 × 你的输入/输出结构；
    //   实测 = 套上这条供给自己的命中率。
    // 排序与选站一律用保守口径——命中率是「你最近怎么用」的属性，不是站点的属性，
    // 拿它排序会让「你反复问同一个 prompt」的站显得便宜 7 倍（秋 0.169 → 0.023）。
    const cost = offerCost(offer, settings, benchmarks, profile ? { ...profile, cacheHitRate: null } : {})
    const costMeasured = offerCost(offer, settings, benchmarks, profile || {})
    const score = getScore(scores, offer.id)
    const quality = score?.quality ?? null
    // 两个价格口径，分工写在定价模块里：比较一律按美元（pricing.js 的声明），
    // 所以排序和有效成本用 priceUsd；price 字段是给前端展示的人民币值，
    // 由前端 priceText 按显示币种换算——此前排序直接拿 CNY 值，排序结果虽
    // 不受影响（汇率对全部候选是同一标量），但和声明的口径自相矛盾。
    // 期望成本口径：输入占比按真实流量、输入价按缓存命中打折。
    // 旧口径（固定输入权重、不看缓存）保留在 priceUsdLegacy 里，供界面并列展示与回滚核对。
    const priceUsdLegacy = cost.blendedUsdPerMtok
    const priceUsd = cost.blendedUsdPerMtokExpected ?? priceUsdLegacy
    const price = cost.blendedCnyPerMtokExpected ?? cost.blendedCnyPerMtok
    const priceLegacy = cost.blendedCnyPerMtok
    // 实测口径（带这条供给的命中率）：只用于展示「你实际大概会付多少」，
    // 不参与排序，也不参与网关选站。
    const priceMeasuredUsd =
      costMeasured.blendedUsdPerMtokExpected ?? costMeasured.blendedUsdPerMtok ?? null
    const priceMeasured = costMeasured.blendedCnyPerMtokExpected ?? costMeasured.blendedCnyPerMtok ?? null
    // 实测口径下的谷价：缓存折扣与谷价是两个维度，能同时存在（INAI 那种）
    const priceMeasuredOffUsd = Number.isFinite(costMeasured.offPeakBlendedUsdPerMtokExpected)
      ? costMeasured.offPeakBlendedUsdPerMtokExpected
      : Number.isFinite(costMeasured.offPeakBlendedUsdPerMtok)
        ? costMeasured.offPeakBlendedUsdPerMtok
        : null
    const priceMeasuredOff = Number.isFinite(costMeasured.offPeakBlendedCnyPerMtokExpected)
      ? costMeasured.offPeakBlendedCnyPerMtokExpected
      : Number.isFinite(costMeasured.offPeakBlendedCnyPerMtok)
        ? costMeasured.offPeakBlendedCnyPerMtok
        : null
    // 谷价（空闲时段）：只有站点确实分时段计价时才有值。谷段（slot='offpeak'）
    // 排序与网关路由都用它；峰段仍按峰价。
    const priceOffUsd = Number.isFinite(cost.offPeakBlendedUsdPerMtokExpected)
      ? cost.offPeakBlendedUsdPerMtokExpected
      : Number.isFinite(cost.offPeakBlendedUsdPerMtok)
        ? cost.offPeakBlendedUsdPerMtok
        : null
    const priceOff = Number.isFinite(cost.offPeakBlendedCnyPerMtokExpected)
      ? cost.offPeakBlendedCnyPerMtokExpected
      : Number.isFinite(cost.offPeakBlendedCnyPerMtok)
        ? cost.offPeakBlendedCnyPerMtok
        : null
    const hasOffPeak = Boolean(cost.hasOffPeak) && priceOffUsd !== null
    const ttftMs = score?.ttftMs ?? null
    // 真实流量的首字与速度（traffic 行里累积的样本中位）。探针量的是 1k 级
    // 短请求，实测同一站同一时刻真实首字要慢 3~4 倍，所以两者分开走两档尺子。
    const trafficTtftMs = Number.isFinite(Number(score?.trafficTtftMs)) ? Number(score.trafficTtftMs) : null
    const trafficTps = Number.isFinite(Number(score?.trafficTps)) ? Number(score.trafficTps) : null
    // 这组实测数字取自哪一档 prompt：null 表示「没有与本次请求同档的样本，退回了全档」，
    // 那种情况下体验分不给超额（见 experience.js），界面上也要说清「未同档」
    const trafficTtftBucket = score?.trafficTtftBucket ?? null
    const trafficTtftMatched = score?.trafficTtftMatched !== false
    const trafficSpeedByBucket = score?.trafficSpeedByBucket ?? null
    const trafficSpeedSamples = Number.isFinite(Number(score?.trafficSpeedSamples))
      ? Number(score.trafficSpeedSamples)
      : 0
    // 输出速度（解码阶段 tok/s）：体验分的另一半，和首字一起构成「快不快」
    const tps = score?.tps ?? null
    // 首字相对值（同轮「比最快的那条慢多少毫秒」）：绝对值含本机链路，
    // 打平链优先用它，两条都有相对值时才比相对值，否则回落到绝对值
    const ttftRelMs = score?.ttftRelMs ?? null
    // 把「为什么不可用」拆成人话，决策页直接显示。
    // 注意口径：fingerprint/truncation/billingRate 都是「正常比例」（未截断/未虚报），
    // 给用户看的要换算成异常比例——此前直接把 80% 未截断显示成「截断 80%」，意思完全反了
    const reasons = []
    // 冷却中（额度不足/限流/模型不在分组）由状态标签单独表达，不塞进 reasons——
    // 决策页那一格已经显示「额度不足 · 冷却中」，再拼一遍等于同一句话说两次
    if (score?.stale) reasons.push('评分过期')
    // 探针全被额度/限流挡住时，可用率没有分母（null）——这不是「能用」，
    // 而是「没有任何可靠性证据」，必须说清楚，否则用户看不懂为什么没选它
    if (!score || score.samples === 0) reasons.push('还没探测过')
    if (score && score.availability === null && !score.blocked) reasons.push('没有可信样本')
    if (typeof score?.availability === 'number' && score.availability < THRESHOLDS.availability) {
      reasons.push(`可用率 ${Math.round(score.availability * 100)}%`)
    }
    // 完整性只说「哪一项不合格」，不再拿平滑后的通过率当理由：
    // 平滑值 50% 可能只是「测了 1 次、错了 1 次」，写成「指纹 50%」会误导
    if (Array.isArray(score?.integrityFaults) && score.integrityFaults.length > 0) {
      reasons.push(score.integrityFaults.join(' · '))
    }

    return {
      offer,
      provider,
      credential,
      price,
      priceOff,
      priceOffUsd,
      hasOffPeak,
      peakBasis: cost.peakBasis || 'none',
      peakBasisEvidence: cost.peakBasisEvidence || null,
      peakFactor: cost.peakFactor || 1,
      // 美元口径的期望单价：排序用这个（CNY 值只是展示口径，见上）
      priceUsd,
      // 旧口径（未按流量画像折算）——只用于对照，不参与排序
      priceUsdLegacy,
      priceLegacy,
      // 实测口径（带命中率）：只在界面上当参考，不参与排序与选站
      priceMeasured,
      priceMeasuredUsd,
      priceMeasuredOff,
      priceMeasuredOffUsd,
      // 这一条用了多少缓存命中折扣：null 表示没测到（按先验值算的）。
      // 注意取的是「实测口径」那条成本，保守口径里命中率被显式置空。
      cacheHitRate: costMeasured.costProfile?.cacheHitRate ?? profile?.cacheHitRate ?? null,
      // 命中率来源要跟着走：实测/先验/探针在界面上是三种可信度，混在一起显示会误导
      cacheHitSource: profile?.cacheHitSource || null,
      cacheHitRaw: profile?.cacheHitRaw ?? null,
      cacheHitLowConfidence: Boolean(profile?.cacheHitLowConfidence),
      cacheHitWarmSamples: profile?.cacheHitWarmSamples ?? null,
      cacheHitColdSamples: profile?.cacheHitColdSamples ?? null,
      costProfile: cost.costProfile || null,
      // 这一条是不是「上次成功的站」：粘性只在价差 <stickinessPct 时生效
      sticky: Boolean(stickyOfferId) && offer.id === stickyOfferId,
      quality,
      // 质量是否有实测证据：null 不是「质量 0」，而是「一次都没成功过」；
      // 有效成本里按 NO_EVIDENCE_QUALITY（0.5）算，界面要能看出这个区别
      qualityKnown: quality !== null && quality !== undefined,
      // probeOk 是探针的原始判定；routable 是「这一单会不会考虑它」
      probeOk: isRoutable(score),
      routable: allowUntrusted || isRoutable(score),
      // effective 是展示口径（人民币）；排序用 effectiveUsd，见上
      effective: effectiveCost(price, quality),
      effectiveUsd: effectiveCost(priceUsd, quality),
      // 当前档位下这一条拿什么键参与排序（界面「排序键」列直接显示它，
      // 否则用户看到的数字和排名顺序对不上，会以为排序坏了）
      decisionMode,
      sortValue: sortValueOf({ priceUsd, quality, effectiveUsd: effectiveCost(priceUsd, quality) }, decisionMode),
      status: score?.status || 'unknown',
      // 证据量与置信度：1 个样本的「健康」和 10 个样本的「健康」确定性差很多，
      // 界面必须能看出来，否则用户会以为 healthy 等于「已验证可靠」
      samples: (score?.samples || 0) + (score?.trafficSamples || 0),
      confidence: score?.confidence ?? null,
      // 冷却中（额度不足/限流/模型不在分组）：不是坏站，但此刻不派过去
      blocked: score?.blocked || null,
      statusReason: reasons.join(' · ') || null,
      ttftMs,
      tps,
      trafficTtftMs,
      trafficTps,
      trafficTtftBucket,
      trafficTtftMatched,
      trafficSpeedByBucket,
      trafficSpeedSamples,
      ttftRelMs,
    }
  })

  // 体验分：同一模型横向比一次「快不快」，再乘进质量。
  // 放在这里而不是 score.js，是因为尺子是「同模型全部在售供给的中位」，
  // 单站评分阶段还看不到别人；决策页走同一个函数，否则页面和网关会又对不上。
  const experienceEnabled = settings?.quality?.experienceEnabled !== false
  const { map: expMap, baseline: expBaseline } = experienceEnabled
    ? experienceScores(
        rows.map((row) => ({
          offerId: row.offer.id,
          ttftMs: row.ttftMs,
          tps: row.tps,
          // 真实流量的首字/速度：有就让体验分走真实档（探针是 1k 级短请求，
          // 真实是十几万 token 长前缀，量纲不同，混着比没有意义）
          trafficTtftMs: row.trafficTtftMs ?? null,
          trafficTps: row.trafficTps ?? null,
          // 这一批样本是否「与本次请求同档」：不同档就不许拿它给超额
          trafficTtftBucket: row.trafficTtftBucket ?? null,
          trafficTtftMatched: row.trafficTtftMatched !== false,
          // 这条实测背后有几条样本：一两条样本只说明「这一次」，experience.js 会按
          // 证据量把偏差往 1.00 收缩
          trafficSpeedSamples: row.trafficSpeedSamples ?? null,
        })),
      )
    : { map: new Map(), baseline: null }
  for (const row of rows) {
    const exp = expMap.get(row.offer.id) || { score: 1, ttftScore: 1, tpsScore: 1, source: 'none' }
    row.experience = exp.score
    row.experienceDetail = {
      score: exp.score,
      ttftScore: exp.ttftScore,
      tpsScore: exp.tpsScore,
      source: exp.source,
      // 'real' = 按真实流量量（十几万 token 长前缀）折算，'probe' = 只有探针（1k 级短请求），
      // 'none' = 没测到，按中位水平
      tier: exp.tier || 'probe',
      capped: Boolean(exp.capped),
      // 实测取自哪一档前缀（'short' 短前缀 / 'mid' 中前缀 / 'long' 长前缀）；
      // bucketMatched=false 表示这批样本跟本次请求不是一个大小，界面要写「未同档」
      bucket: exp.bucket ?? null,
      bucketLabel: exp.bucket ? bucketLabel(exp.bucket) : null,
      bucketMatched: exp.bucketMatched !== false,
      // 这条实测背后有几条样本、偏差按多大比例计入（证据少时会往 1.00 收缩）
      confidence: exp.confidence ?? 1,
      samples: exp.samples ?? null,
      ttftMs: exp.ttftMs ?? null,
      tps: exp.tps ?? null,
      baseline: exp.baseline || expBaseline,
    }
    // 可靠度没证据时按 0.5 的先验（与 effectiveCost 的约定一致），再乘体验分。
    // 注意：质量可以 >1（比中位快），这不是错误——1.00 是「中位水平」。
    const reliable = row.quality === null || row.quality === undefined ? NO_EVIDENCE_QUALITY : row.quality
    const qualityScore = reliable * exp.score
    row.qualityScore = qualityScore
    if (row.quality !== null && row.quality !== undefined) row.quality = row.quality * exp.score
    row.effective = effectiveCost(row.price, qualityScore)
    row.effectiveUsd = effectiveCost(row.priceUsd, qualityScore)
    row.sortValue = sortValueOf(
      { priceUsd: row.priceUsd, quality: qualityScore, effectiveUsd: row.effectiveUsd },
      decisionMode,
    )
    // 谷段口径的排序键（只有分时段计价的站才有）：决策页开关打开时用它重排，
    // 否则谷段会一直按峰价推荐，把 INAI 这类站在半夜排到后面。
    row.effectiveOff = row.hasOffPeak ? effectiveCost(row.priceOff, qualityScore) : null
    row.effectiveOffUsd = row.hasOffPeak ? effectiveCost(row.priceOffUsd, qualityScore) : null
    row.sortValueOff = row.hasOffPeak
      ? sortValueOf(
          { priceUsd: row.priceOffUsd, quality: qualityScore, effectiveUsd: row.effectiveOffUsd },
          decisionMode,
        )
      : null
    // 实测口径的排序键：把这条供给自己的缓存命中率算进去。
    // 决策页可以按它重排（只影响这张表），网关选站仍用上面的保守 sortValue。
    row.effectiveMeasured = row.priceMeasured === null ? null : effectiveCost(row.priceMeasured, qualityScore)
    row.effectiveMeasuredUsd =
      row.priceMeasuredUsd === null ? null : effectiveCost(row.priceMeasuredUsd, qualityScore)
    row.sortValueMeasured =
      row.priceMeasuredUsd === null
        ? null
        : sortValueOf(
            { priceUsd: row.priceMeasuredUsd, quality: qualityScore, effectiveUsd: row.effectiveMeasuredUsd },
            decisionMode,
          )
    // 实测 × 谷段：谷段时「按实测口径看」也要落到谷价，不然两个维度只生效一个
    row.effectiveMeasuredOff =
      row.hasOffPeak && row.priceMeasuredOff !== null ? effectiveCost(row.priceMeasuredOff, qualityScore) : null
    row.effectiveMeasuredOffUsd =
      row.hasOffPeak && row.priceMeasuredOffUsd !== null
        ? effectiveCost(row.priceMeasuredOffUsd, qualityScore)
        : null
    row.sortValueMeasuredOff =
      row.hasOffPeak && row.priceMeasuredOffUsd !== null
        ? sortValueOf(
            {
              priceUsd: row.priceMeasuredOffUsd,
              quality: qualityScore,
              effectiveUsd: row.effectiveMeasuredOffUsd,
            },
            decisionMode,
          )
        : null
  }

  const manualIndex =
    Array.isArray(order) && order.length > 0
      ? new Map(order.map((id, index) => [id, index]))
      : null

  const sorted = rows
    .filter((row) => row.provider && row.credential)
    .sort((a, b) => {
      // 可用性永远优先：手动排序不能把不可信的站提到前面
      if (a.routable !== b.routable) return a.routable ? -1 : 1
      if (manualIndex) {
        const ia = manualIndex.has(a.offer.id) ? manualIndex.get(a.offer.id) : Number.MAX_SAFE_INTEGER
        const ib = manualIndex.has(b.offer.id) ? manualIndex.get(b.offer.id) : Number.MAX_SAFE_INTEGER
        if (ia !== ib) return ia - ib
      }
      // 排序键随「决策侧重」变：价格档比名义单价、性价比档比有效成本、
      // 质量档先比质量再比价格。缺值在 orderKey 里统一按 Infinity 处理。
      const byMode = compareByMode(a, b, decisionMode, slot, basis)
      if (byMode !== 0) {
        // 粘性：两条价格差很小（默认 <5%）时，优先留在「上次成功的那个站」——
        // 换站会让上游的前缀缓存作废，一次抖动就换站的代价比省下的那点钱高。
        // 差得多了就照常按排序键走，粘性不能盖过真实价差。
        if (stickyOfferId && (a.offer.id === stickyOfferId || b.offer.id === stickyOfferId)) {
          const av = sortValueOf(a, decisionMode, slot, basis)
          const bv = sortValueOf(b, decisionMode, slot, basis)
          if (Number.isFinite(av) && Number.isFinite(bv)) {
            const base = Math.min(av, bv)
            const gap = Math.abs(av - bv)
            const tolerance = Math.max(0, Number(stickinessPct) || 0)
            if (base > 0 && gap / base < tolerance) {
              return a.offer.id === stickyOfferId ? -1 : 1
            }
          }
        }
        return byMode
      }
      // 完全打平（排序键相同）时的次序。命中率在价格里、首字与速度在质量里，
      // 这里再比一次等于把同一个优势罚两遍，所以只比「没被建模过」的因素：
      // 证据多的先（更可预测）→ 余额多的先（能跑更久）→ offerId 稳定序。
      const sa = Number.isFinite(a.samples) ? a.samples : 0
      const sb = Number.isFinite(b.samples) ? b.samples : 0
      if (sa !== sb) return sb - sa
      const qa = Number.isFinite(a.provider?.quotaRemaining) ? a.provider.quotaRemaining : -1
      const qb = Number.isFinite(b.provider?.quotaRemaining) ? b.provider.quotaRemaining : -1
      if (qa !== qb) return qb - qa
      return String(a.offer.id).localeCompare(String(b.offer.id))
    })

  // 排完之后给每一行补一句「为什么排在这里」：它跟上一名的差别是什么。
  // 排序本身在上面完成，这里只做解释，不改顺序——但两处必须用同一套判定，
  // 所以解释函数读的是同一批字段（routable / manualIndex / sortValue / 命中率 / 首字）。
  sorted.forEach((row, index) => {
    const reason = orderReasonBetween(sorted[index - 1], row, {
      decisionMode,
      stickinessPct,
      stickyOfferId,
      manualIndex,
      slot,
      basis,
    })
    row.orderReason = reason.code
    row.orderReasonText = reason.text
  })
  return sorted
}

/**
 * 第 cur 条为什么排在 prev 后面——把排序时真正生效的那一步翻译成人话。
 * 纯解释函数：只读候选行，不修改、不参与排序。
 */
export function orderReasonBetween(
  prev,
  cur,
  { decisionMode = 'value', stickinessPct = 0, stickyOfferId = null, manualIndex = null, slot = 'peak', basis = 'conservative' } = {},
) {
  if (!prev) return { code: 'first', text: '排序键最优（同模型里它最便宜/质量最高）' }
  // 1. 准入：能不能用排在第一位，价格再好也翻不过去
  if (prev.routable !== cur.routable) {
    return cur.routable
      ? { code: 'gate', text: '它可用，上一条不可用（准入优先于价格）' }
      : { code: 'gate', text: '它不可路由：没有可信证据/被探针判可疑，排在有证据的后面' }
  }
  // 2. 手动顺序
  if (manualIndex) {
    const ip = manualIndex.has(prev.offer.id) ? manualIndex.get(prev.offer.id) : Number.MAX_SAFE_INTEGER
    const ic = manualIndex.has(cur.offer.id) ? manualIndex.get(cur.offer.id) : Number.MAX_SAFE_INTEGER
    if (ip !== ic) return { code: 'manual', text: '你在决策页手动排的顺序' }
  }
  // 3. 排序键（档位决定比什么）
  const byMode = compareByMode(prev, cur, decisionMode, slot, basis)
  const pv = sortValueOf(prev, decisionMode, slot, basis)
  const cv = sortValueOf(cur, decisionMode, slot, basis)
  const pct = Number.isFinite(pv) && Number.isFinite(cv) && Math.min(pv, cv) > 0
    ? Math.abs(cv - pv) / Math.min(pv, cv)
    : null
  if (byMode !== 0) {
    // 粘性：价差在阈值内时，优先留在上次成功的站（避免换站导致上游前缀缓存作废）
    if (stickyOfferId && (prev.offer.id === stickyOfferId || cur.offer.id === stickyOfferId)) {
      const tolerance = Math.max(0, Number(stickinessPct) || 0)
      if (pct !== null && pct < tolerance) {
        return {
          code: 'sticky',
          text: `粘住上次成功的站（价差 ${(pct * 100).toFixed(1)}% < 阈值 ${(tolerance * 100).toFixed(0)}%，换站会让上游缓存作废）`,
          gapPct: pct,
        }
      }
    }
    return {
      code: 'key',
      text: pct === null ? '排序键更低' : `排序键比上一条高 ${(pct * 100).toFixed(1)}%`,
      gapPct: pct,
    }
  }
  // 4. 排序键完全相同时的打平链：只比「没被价格/质量建模过」的因素。
  // 命中率已经在价格里折算过、首字与速度已经在体验分里折算过，
  // 这里再比一次等于把同一个优势罚两遍，所以这里不比它们。
  const spa = Number.isFinite(prev.samples) ? prev.samples : 0
  const spc = Number.isFinite(cur.samples) ? cur.samples : 0
  if (spa !== spc) {
    return {
      code: 'tie-samples',
      text: `排序键相同，它只有 ${spc} 条证据、上一条有 ${spa} 条（证据多的先，更可预测）`,
    }
  }
  const qp = Number.isFinite(prev.provider?.quotaRemaining) ? prev.provider.quotaRemaining : null
  const qc = Number.isFinite(cur.provider?.quotaRemaining) ? cur.provider.quotaRemaining : null
  if (qp !== qc && qp !== null && qc !== null) {
    return {
      code: 'tie-balance',
      text: `排序键与证据量相同，它的余额更少（余额多的先，能跑更久）`,
    }
  }
  return { code: 'tie-order', text: '前面全都相同，按固定次序兜底（避免刷新后顺序跳动）' }
}

/** 网关对外的模型清单：按归一化名去重，客户端用这个名字请求即可。 */
export function listPublicModels({ offers, scores }) {
  const seen = new Map()
  for (const offer of offers) {
    const id = offer.modelKey || normalizeModelKey(offer.upstreamName)
    if (!id) continue
    const entry = seen.get(id)
    const score = getScore(scores, offer.id)
    const healthy = isRoutable(score)
    if (!entry) {
      seen.set(id, { id, providers: 1, healthy: healthy ? 1 : 0 })
    } else {
      entry.providers += 1
      if (healthy) entry.healthy += 1
    }
  }
  return [...seen.values()].sort((a, b) => a.id.localeCompare(b.id))
}

/** 生成给人看的决策说明，写进日志与响应头。 */
export function explain(candidates) {
  return candidates.map((c, index) => ({
    rank: index + 1,
    offerId: c.offer.id,
    providerId: c.offer.providerId,
    providerName: c.provider?.name ?? null,
    upstreamName: c.offer.upstreamName,
    group: c.offer.group || '',
    price: c.price,
    priceUsd: c.priceUsd,
    priceUsdLegacy: c.priceUsdLegacy ?? null,
    cacheHitRate: c.cacheHitRate ?? null,
    cacheHitSource: c.cacheHitSource || null,
    cacheHitRaw: c.cacheHitRaw ?? null,
    cacheHitLowConfidence: Boolean(c.cacheHitLowConfidence),
    quality: c.quality,
    qualityKnown: c.qualityKnown,
    // 体验分拆解：决策页要显示「质量 = 可靠度 × 体验(首字分 × 速度分)」，
    // 只给最终质量的话，用户看到 1.88 会以为是评分算错了
    experience: c.experience ?? null,
    experienceDetail: c.experienceDetail ?? null,
    qualityScore: c.qualityScore ?? null,
    effective: c.effective,
    // 决策页要显示「排序键比上一条低/高多少」：下面这个值是排序时真正比的那个数，
    // 换算成人民币只用于兜底显示（真实金额走 price / effective）
    effectiveUsd: c.effectiveUsd ?? null,
    // 当前档位与它真正用来排序的值：决策页「排序键」列直接显示这个值，
    // 否则用户切到价格档后看到「有效成本」一列的数字和排名对不上
    decisionMode: c.decisionMode,
    sortValue: c.sortValue,
    // 谷段口径的排序键（只有分时段计价的站有）：决策页开关打开时按它重排，
    // 峰价仍留在 price / sortValue 里，两个口径都能解释给用户看
    priceOff: c.priceOff ?? null,
    priceOffUsd: c.priceOffUsd ?? null,
    hasOffPeak: Boolean(c.hasOffPeak),
    peakBasis: c.peakBasis || 'none',
    peakFactor: c.peakFactor || 1,
    effectiveOff: c.effectiveOff ?? null,
    effectiveOffUsd: c.effectiveOffUsd ?? null,
    sortValueOff: c.sortValueOff ?? null,
    // 实测口径（含该供给自己的缓存命中率）：决策页「排序口径」切到实测时用它，
    // 只影响展示；网关选站仍按上面的保守 sortValue
    priceMeasured: c.priceMeasured ?? null,
    priceMeasuredUsd: c.priceMeasuredUsd ?? null,
    effectiveMeasured: c.effectiveMeasured ?? null,
    effectiveMeasuredUsd: c.effectiveMeasuredUsd ?? null,
    sortValueMeasured: c.sortValueMeasured ?? null,
    priceMeasuredOff: c.priceMeasuredOff ?? null,
    priceMeasuredOffUsd: c.priceMeasuredOffUsd ?? null,
    effectiveMeasuredOff: c.effectiveMeasuredOff ?? null,
    effectiveMeasuredOffUsd: c.effectiveMeasuredOffUsd ?? null,
    sortValueMeasuredOff: c.sortValueMeasuredOff ?? null,
    routable: c.routable,
    probeOk: c.probeOk,
    ttftMs: c.ttftMs,
    tps: c.tps,
    trafficTtftMs: c.trafficTtftMs ?? null,
    trafficTps: c.trafficTps ?? null,
    // 实测口径落在哪一档前缀：路由日志里带上它，事后才能解释「当时为什么觉得它快」
    trafficTtftBucket: c.trafficTtftBucket ?? null,
    trafficTtftMatched: c.trafficTtftMatched !== false,
    trafficSpeedSamples: c.trafficSpeedSamples ?? 0,
    trafficSpeedByBucket: c.trafficSpeedByBucket ?? null,
    ttftRelMs: c.ttftRelMs ?? null,
    status: c.status,
    samples: c.samples,
    confidence: c.confidence,
    // 冷却中（额度不足/限流/模型不在分组）：决策页用它显示「额度不足 · 冷却中」，
    // 不然用户看到一条看着健康的站却没被选，会以为评分出错
    blocked: c.blocked ? { kind: c.blocked.kind, until: c.blocked.until } : null,
    statusReason: c.statusReason ?? null,
    // 为什么排在这里（相对上一名）：决策页单独一列显示，纯解释不改顺序
    orderReason: c.orderReason ?? null,
    orderReasonText: c.orderReasonText ?? null,
  }))
}
