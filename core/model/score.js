/**
 * 评分层：把探测记录和真实流量压成路由可直接消费的几个数。
 *
 * 两个维度分开算，不要混成一个加权和：
 *   availability —— 连得上吗、成功率高不高（探针 + 真实流量合并，只算真正的故障）
 *   integrity    —— 连上了，但结果可不可信（掉包 / 截断 / 虚报，只来自探针）
 *
 * 额度不足 / 限流 / 模型不在分组不算「连不上」：它们让供给进入冷却，
 * 不拉低可用率（详见 core/fault/failure.js）。
 *
 * 路由时的用法是「硬约束 + 有效成本」：
 *   任一维度不达标直接排除；剩下的按 价格 ÷ 质量 排序。
 *
 * 时效很重要：探针数据会过期。一个站昨天健康、今天掉包了，
 * 如果评分还停在昨天，路由会继续用它——所以过期的评分一律不放行。
 */

import { classifyFailure, cooldownUntil, preflightLayerOf } from '../fault/failure.js'
import { REAL_QUALITY_MIN_SAMPLES, REAL_QUALITY_BAD_RATE } from '../fault/quality-signals.js'
import { afterReset } from '../fault/evidence-reset.js'

const DEFAULT_WINDOW = 20
const DEFAULT_MAX_AGE_MS = 6 * 3600 * 1000
/** 真实流量的统计窗口：与 inventory.addTraffic 的写入口径保持一致（1 小时） */
const DEFAULT_TRAFFIC_MAX_AGE_MS = 3600 * 1000

export const THRESHOLDS = {
  availability: 0.8,
  integrity: 0.8,
}

/**
 * 判定「确定坏」所需的最少失败样本数。样本更少时失败只说明「还没测出来」，
 * 判 unknown（不参与路由）而不是 unstable——否则探针间隔 6 小时、
 * 一轮只测到 1 次失败，这条供给就会在下一轮之前一直挂红。
 */
export const MIN_SAMPLES_FOR_VERDICT = 3

/**
 * 失败率冷却：真实流量里失败率高到一定程度，就不再看「最后一次成功有多新」。
 *
 * 为什么光有「最后一次失败晚于最后一次成功」不够：那条规则只能抓住
 * 「一路失败」的站。现实中更坑的是**间歇性失败**——一次 403、两次成功、
 * 又一次 403……lastOkAt 永远比 lastFailAt 新，于是永远进不了冷却，
 * 探针看着健康、网关使劲派。2026-10-28 实测：某站 23 分钟内 42 次 403，
 * 夹在几百次成功中间，全程都没进冷却。
 *
 * 所以补一条「比率」判定：窗口内失败占比超过阀值就强制进冷却。
 *
 * 门槛刻意不低（15% 且至少 5 次失败）——正常站也有偶发的 5xx，
 * 不能用一两次失败就把好站拉黑。
 *
 * 2026-11-03 曾把这套门槛放宽成「20 样本 30%，满 100 样本再换 20% + 10 次」，
 * 理由是「一个人一小时只有几十单，5 次失败很容易攒到」。那个现象是真的，
 * 但成因是**假失败**：网关自己的 ReferenceError 被当成站点故障记进 fail
 * （见 core/fault/failure.js#trafficDelta），一小时当然能「攒到」几十次根本不存在的失败。
 * 假失败在写入口被拦掉之后，fail 只剩真正的站点故障，5 次真故障/20 单本来就该避开。
 *
 * 所以阈值回到 15%：用宽阈值去兜记账缺陷，等缺陷修好后就只剩「真坏了也不躲」。
 * 同时去掉「99 样本放行、100 样本封禁」那个不连续边界——同一条供给在两次相邻
 * 请求里得到相反的判定，没人能解释得清。
 */
export const FAIL_RATE_MIN_SAMPLES = 20
export const FAIL_RATE_MIN_FAILS = 5
export const FAIL_RATE_THRESHOLD = 0.15
/** 比率型冷却的时长：比账号限流短——它证明的是「现在不稳」，不是「钱包空了」 */
export const FAIL_RATE_COOLDOWN_MS = 10 * 60_000

/**
 * 哪些「不可用」在等待窗口过后仍要一次成功证据才放行。
 *
 * 只收「上游确实拒绝服务、且拒绝的原因不会自己消失」的几类：账号被限流、
 * 分组里没这个模型、真实失败率过高。这几类放行一次就是白撞一次。
 *
 * **余额不足和单次请求超限不在其中**：它们是账单/参数问题，充值、缩小请求之后
 * 立刻就该能用，而「再试一次」本身就是最好的证据。以前这两类也要等成功证据，
 * 定时探测一关就永远等不到——供给被永久锁死（真实踩过，见 core/fault/failure.js）。
 *
 * **credential（预检 auth 层：Key 无效/无权限）必须在这里**。它 10 分钟的冷却
 * 一过期就三者皆无（blocked=null、pendingRecovery=null、halfOpen=null），而准入
 * 又按「样本 > 0 但没分母」判 no-evidence 硬拒——于是自愈探测不选它、真实流量
 * 也到不了它，**永久死锁**。2026-11-07 实测复现：
 *
 *     auth 失败  5min 前 → blocked=credential → 自愈会复测 ✓
 *     auth 失败 15min 前 → 三者皆 null      → 自愈复测 false，准入判 no-evidence ✗
 *
 * 换好 Key 的用户会发现供给怎么都不回来，因为没有任何路径再去验证它。
 * 加进来之后它走「按复测节奏探，探到成功才算恢复」，与限流同一档。
 */
const EVIDENCE_RECOVERY_KINDS = new Set(['rate-limit', 'model-missing', 'error-rate', 'credential'])

/**
 * 证据量分级：多少个样本才算「结论站得住」。
 * 注意这只是**置信度标注**，不是放行条件——1 个成功样本仍然算健康（能连上就是
 * 能连上），但界面必须能看出「这个 healthy 只有 1 个样本」。
 */
export const CONFIDENCE_SAMPLES = { high: 10, medium: 3 }

function median(numbers) {
  const list = numbers.filter((n) => typeof n === 'number' && Number.isFinite(n)).sort((a, b) => a - b)
  if (list.length === 0) return null
  const mid = Math.floor(list.length / 2)
  return list.length % 2 ? list[mid] : Math.round((list[mid - 1] + list[mid]) / 2)
}

/**
 * 取「还在窗口内」的真实流量计数，过期的一律当作没有。
 *
 * 写入侧（addTraffic）只在**下一条流量到来时**才重置窗口：一个站被用过一次、
 * 失败 1 次之后就不再被路由，这条记录永远不会被重置，却会被读取侧一直当成
 * 最新证据——站点于是永久停在「可用率 50% / 不稳定」上。窗口必须由读的这边
 * 也把关，两端口径一致才算数。
 */
function freshTraffic(row, now, maxAgeMs) {
  if (!row) return null
  const since = new Date(row.since).getTime()
  // 没有起点（旧数据）就无法证明它还在窗口内，按过期处理：
  // 宁可少一份证据（探针补位），也不留一份永远洗不掉的失败账
  if (!Number.isFinite(since)) return null
  if (now - since > maxAgeMs) return null
  return row
}

/**
 * @param {Array} probes 探针记录
 * @param {Object} traffic offerId → { ok, fail, since } 真实流量计数
 * @param {{window?:number, maxAgeMs?:number, now?:number}} options
 * @returns {Map<string, object>}
 */
/**
 * 从 offerStats 小时桶里取「真实流量首字」（最近 6 小时加权均值）。
 *
 * 与探针首字分开的理由见 scoreOffers 里 offerStats 选项的注释：探针是小请求，
 * 真实是 25 万上下文，两者差 4–6 倍，混算就是误判。
 *
 * @returns {{realTtftMs:number|null, realTtftSamples:number, realMsPerToken:number|null}}
 */
/**
 * 真实流量首字的**时间窗**（小时）。
 *
 * 原来是硬编码 6 小时。对高频网关够用，但对**个人使用**太短：
 * 实测这份库里 59 个小时桶中有 54 个带 ttft 样本，6 小时窗口只留下 3 个，
 * 其余 51 个全被丢掉 —— 于是 14 个供给里只有 1 个能算出真实首字，
 * 剩下 13 个永远退回探针口径，「真实优先」这个设计等于没生效。
 *
 * 现在的做法：**不设硬截止，改用指数衰减加权**（半衰期 48 小时）。
 * 这样：
 *   · 昨天用过的站，证据仍然算数（权重 ~0.7）
 *   · 一周前的证据权重 ~0.09，几乎可以忽略，但不会突然消失
 *   · 不会出现「刚过 6 小时，数据全没了」的断崖
 *
 * 为什么是 48 小时：个人使用的节奏通常是「这几天集中用一个站」，
 * 一周内的时间尺度才够覆盖；再长的历史对「现在快不快」没有说服力。
 */
export const REAL_TTFT_HALF_LIFE_HOURS = 48

export function realTtftOf(offerStats, offerId, now = Date.now()) {
  const empty = { realTtftMs: null, realTtftSamples: 0, realMsPerToken: null, realTtftHoursAgo: null }
  if (!offerStats || !offerId) return empty

  let ttftWeighted = 0
  let weightSum = 0
  let rawSamples = 0
  let genTimeSum = 0
  let genOutSum = 0
  let newestAt = null

  for (const key of Object.keys(offerStats)) {
    if (!key.startsWith(`${offerId}|`)) continue
    const hour = key.slice(offerId.length + 1)
    const bucketStart = Date.parse(`${hour}:00:00Z`)
    if (!Number.isFinite(bucketStart)) continue
    const b = offerStats[key]
    if (!b) continue

    // 指数衰减权重：半衰期 REAL_TTFT_HALF_LIFE_HOURS
    const ageHours = Math.max(0, (now - bucketStart) / 3600_000)
    const weight = Math.pow(0.5, ageHours / REAL_TTFT_HALF_LIFE_HOURS)

    if (Number(b.ttftCount) > 0) {
      const n = Number(b.ttftCount)
      // 桶内均值 × 样本数，再乘衰减权重 —— 样本多的桶自然更有说服力
      ttftWeighted += (Number(b.ttftSum) / n) * n * weight
      weightSum += n * weight
      rawSamples += n
      if (newestAt === null || bucketStart > newestAt) newestAt = bucketStart
    }
    if (Number(b.genTimeSum) > 0 && Number(b.genOutSum) > 0) {
      // 吐字速度同样加权（这里权重作用在时间/输出量上，比值仍成立）
      genTimeSum += Number(b.genTimeSum) * weight
      genOutSum += Number(b.genOutSum) * weight
    }
  }

  if (weightSum === 0 || rawSamples === 0) return empty
  return {
    realTtftMs: Math.round(ttftWeighted / weightSum),
    // 样本数报原始值（给人看「有多少条证据」），不报加权后的有效样本数
    realTtftSamples: rawSamples,
    // 每输出 token 的吐字毫秒（越大越慢）：判断「首字快但吐字慢」用
    realMsPerToken: genOutSum > 0 ? genTimeSum / genOutSum : null,
    // 最近一条证据是几小时前 —— 决策页用它标「这个真值有多新」
    realTtftHoursAgo: newestAt === null ? null : Math.round((now - newestAt) / 3600_000),
  }
}

export function scoreOffers(probes, traffic = {}, options = {}) {
  const window = options.window ?? DEFAULT_WINDOW
  const maxAgeMs = options.maxAgeMs ?? DEFAULT_MAX_AGE_MS
  const trafficMaxAgeMs = options.trafficMaxAgeMs ?? DEFAULT_TRAFFIC_MAX_AGE_MS
  const now = options.now ?? Date.now()
  // 用户点过「重新累积」的供给：界线之前的探针证据不再参与评分。
  // 记录本身一条没删（在 db.evidenceReset 里只存一个时间戳），
  // 所以这一步是可逆的——删掉标记，旧证据全部回来。
  const resetAtOf = options.evidenceReset || {}
  // 真实首字的来源（db.offerStats 的逐小时桶）。**刻意与探针首字分开**：
  // 探针只发 45 token 的小请求，量到的 2 秒和你 25 万上下文真实跑的 9 秒不是一回事，
  // 混在一起平均会让人以为这个站很快（真实踩过）。这里只取「最近 N 小时的加权均值」，
  // 由调用方决定用它做展示还是排序，scoreOffers 自己不混算。
  const offerStats = options.offerStats || null

  const byOffer = new Map()
  for (const record of probes) {
    if (!record.offerId) continue
    // 被「重新累积」作废的记录（见 core/fault/evidence-reset.js）：出口断网期间产生的
    // 网络类失败，不该再算这条供给的账。标记留在记录上，删掉标记就恢复。
    if (record.voidedBy) continue
    if (!byOffer.has(record.offerId)) byOffer.set(record.offerId, [])
    byOffer.get(record.offerId).push(record)
  }

  // 真实流量里出现过、但一次都没探过的 offer 也要给出评分
  for (const offerId of Object.keys(traffic || {})) {
    if (!byOffer.has(offerId)) byOffer.set(offerId, [])
  }

  const scores = new Map()
  for (const [offerId, records] of byOffer) {
    const reset = resetAtOf[offerId]
    // 只算有效期内的探针：一次失败不该在 20 小时后还在拖累可用率
    // 重置界线之前的探针同样不算——那是用户明确要求「从现在重新累积」的时刻
    const fresh = records.filter(
      (r) => now - new Date(r.ts).getTime() <= maxAgeMs && afterReset(reset, r.ts),
    )
    // 兜底「全过期时拿旧记录撑场面」在用户点过重置之后必须失效：
    // 否则界线之后一条新证据都还没有时，recent 会退回到重置前的整批记录，
    // 界面显示「重置了但还是红的」——恰好是这个功能要解决的那个毛病。
    const fallbackRecords = reset?.at ? [] : records
    const recent = (fresh.length > 0 ? fresh : fallbackRecords).slice(-window)
    const probeSamples = recent.length
    // 可用率只认「新鲜」的探针：记录全部过期时不能拿旧数据充当现况证据，
    // 那条供给的可用率只由窗口内的真实流量说话（没有流量就是 null）
    const evidence = fresh.slice(-window)

    // 完整性只统计「真的测到了这一项」的记录：探测失败的记录里这些字段是
    // undefined（请求都没成功，谈不上指纹/截断），不能当成「没通过」——
    // 否则一次失败就会把 integrity 拉到 0，被误判成 degraded（掉包）
    const has = (r, key) => r[key] !== null && r[key] !== undefined
    const fpChecks = recent.filter((r) => has(r, 'fingerprintOk'))
    const trChecks = recent.filter((r) => has(r, 'truncated'))
    const blChecks = recent.filter((r) => has(r, 'billingInflated'))
    const rsnChecks = recent.filter((r) => typeof r.reasoningScore === 'number')
    const fpPass = fpChecks.filter((r) => r.fingerprintOk).length
    const trPass = trChecks.filter((r) => r.truncated === false).length
    const blPass = blChecks.filter((r) => r.billingInflated === false).length
    const rsnPass = rsnChecks.filter((r) => r.reasoningScore >= 2).length

    // ── 平滑通过率（2026-11-02 改：从「先验 1 次」改成「先验按权重给」）──────
    //
    // 老写法 `(pass + 1) / (total + 1)` 的问题是**分辨率只有 0/1 两极**：
    //   0 次样本 → 1.000；1 次通过 → 1.000；1 次失败 → 0.500；2 次通过 → 1.000
    // 实测本机库 12 个候选里质量分只出现 3 种取值（0 / 0.67 / 1），而且「除质量」
    // 这一档（决策侧重 = 性价比）在质量全为 1 时和「价格」档**排序完全相同**——
    // 用户 2026-11-02 的原话是「好多质量都一样，它就选得不那啥」。
    //
    // 问题不在「除以质量」这个设计，在**质量分没有分辨率**：二值探针（通过/失败）
    // 喂进一个只会吐 0 或 1 的公式，中间那些「偶发一次异常」「大部分正常」的站
    // 全被压成同一个数。
    //
    // 现在改成 Laplace 平滑但**先验按该项的可信度分配**，让结果连续：
    //   k = 先验「假想通过次数」，样本越多越接近真实通过率，但不会一步跳到 0/1
    //   指纹 k=0.5（单次不符即判，惩罚最重，所以先验最弱）
    //   截断 k=1.5（要 2 个样本才下结论，先验中等）
    //   计费 k=2  （最可能是噪声，先验最保守）
    //
    // 这样 1/3 通过 → 0.43、2/3 → 0.64、3/4 → 0.73、10/11 → 0.88，是一条连续曲线，
    // 「除质量」才真的能分出高下。判定「是否掉包」仍然看下面的原始证据，不受影响。
    const smooth = (pass, total, k = 1) => (total === 0 ? null : (pass + k) / (total + k))
    const fingerprintRate = smooth(fpPass, fpChecks.length, 0.5)
    const truncationRate = smooth(trPass, trChecks.length, 1.5)
    const billingRate = smooth(blPass, blChecks.length, 2)
    const reasoningRate = smooth(rsnPass, rsnChecks.length, 1.5)

    // 真实流量取窗口内的那一份。放在质量分之前算：质量分要用它的响应质量
    // （逐单累计的空回答/虚报比率），这是「除质量」能有分辨率的关键输入。
    const trafficRow = freshTraffic(traffic?.[offerId], now, trafficMaxAgeMs)
    const realQuality = trafficRow?.quality || null
    const realSamples = Number(realQuality?.samples) || 0
    const realBad = Number(realQuality?.bad) || 0

    // 某一项还没测出来时不惩罚，用其余项归一，避免新站被误判
    const parts = [
      { value: fingerprintRate, weight: 0.5 },
      { value: truncationRate, weight: 0.3 },
      { value: billingRate, weight: 0.2 },
    ].filter((p) => p.value !== null)
    // ── 真实流量的响应质量：给 integrity 补上「只有探针时分子恒为 1」的盲区 ──
    //
    // 为什么必须补：探针三项全是「通过/失败」的二值判定，样本全通过时无论样本多少
    // 都恰好算出 1.000——于是所有健康站的质量分**完全相同**，「除以质量」这一档
    // 退化成「按价格排」。真实流量能提供连续信息：每一次真实请求的响应质量
    // （空回答 / 计费虚报）都被记进 trafficRow.quality，那是逐单累计的比率。
    //
    // 口径：只在样本足够时启用（样本太少时比率噪声大，宁可不改）；
    // 用「好样本占比」而不是原始 badRate，这样天然落在 (0,1] 开区间，
    // 不会因为 0 条坏样本就锁死在 1——样本越多、越接近 1，但不会提前等于 1。
    //
    // 但平滑必须**对称**：以前分母恒为 (n+2)、分子恒加 1，等于先验「1 好 1 坏」。
    // 结果是**证据越多质量越低**：0 样本时这一项不参与、integrity 正好 1.000，
    // 20 次全成功只有 0.988——有证据的站反而排在没证据的前面，激励完全反向。
    // 现在只在真正出现过坏样本时才启用平滑：全好就是 1.000，与样本多少无关；
    // 一旦出现坏样本，坏的那部分立刻体现在比率上（比先验惩罚更接近事实）。
    // ★ 但加权平均本身会把「出现坏样本」变成加分项（2026-11-04 实测抓到）：
    //
    //   探针质量 0.6687（指纹 5 次只对 3 次），真实 20 单全成功 →
    //     realGoodRate=null，integrity = 0.6687
    //   一旦出现 1 个坏样本 → realGoodRate = 19/20 = 0.95 参与加权：
    //     (0.6687*1.0 + 0.95*0.35) / 1.35 = 0.7417  ← 比全成功还高
    //
    // 也就是说：这条供给本来是「探针已经证实它掉包」，加了**一条坏证据**
    // 之后反而在排序里升了 11%。根因是把两类证据混在一个加权平均里——
    // 质量是「最差那块板」的度量，不是各项的平均值。
    //
    // 改成乘法（互不掩盖，且严格单调）：
    //   任一类证据变差，integrity 一定变小；全成功时 realGoodRate 取 1，
    //   这一项不影响结果，与「证据越多不该越吃亏」一致。
    const realGoodRate = realSamples > 0
      ? (realSamples - realBad) / realSamples
      : 1 // 没有真实样本 = 这一类不发言，不惩罚
    const probeQuality = parts.reduce((sum, p) => sum + p.value * p.weight, 0)
    const probeWeight = parts.reduce((sum, p) => sum + p.weight, 0)
    const probeParts = probeWeight === 0 ? null : probeQuality / probeWeight
    const integrity =
      probeParts === null
        ? (realSamples > 0 ? realGoodRate : null)
        : (realSamples > 0 ? probeParts * realGoodRate : probeParts)

    // 「结果可疑」的判定不看平滑值，看原始证据：
    //   指纹——单次不符即判（掉包是确定性的，网络抖动不会让答案变成别的数）
    //   截断 / 虚报——至少 2 个样本才下结论（单次异常可能是流被切断，不是站的问题）
    //   真实响应——空回答 / 计费虚报，样本 ≥5 且异常率 >20% 才判（网关能验的
    //              只有这两类客观异常，指纹和截断需要受控 prompt，探针才做得到）
    const integrityFaults = []
    if (fpChecks.length > 0 && fpPass < fpChecks.length) integrityFaults.push('指纹不符')
    if (trChecks.length >= 2 && trPass / trChecks.length < THRESHOLDS.integrity) integrityFaults.push('输出截断')
    if (blChecks.length >= 2 && blPass / blChecks.length < THRESHOLDS.integrity) integrityFaults.push('用量虚报')
    // 推理题单次答错可能是格式或采样偶然；和截断/虚报一样，至少 2 个样本、
    // 且通过率不到一半才定性，避免把偶尔一次算错挂成「结果可疑」。
    if (rsnChecks.length >= 2 && rsnPass / rsnChecks.length < 0.5) integrityFaults.push('推理不达标')

    // 可用率合并探针与真实流量：探针样本少，真实请求更能反映实际状况。
    // 流量只认窗口内的（1 小时），过期的失败不能一直压着站点。
    // 额度不足 / 限流 / 模型不在分组不是「站点坏了」：它们不进分母，
    // 只让这条供给进入冷却，否则一堆只是没余额的站会长期挂红，
    // 真正的故障（502、卡死）反而被淹没
    // （trafficRow / realQuality / realSamples / realBad 已在质量分之前取好）
    const realBadRate = realSamples >= REAL_QUALITY_MIN_SAMPLES ? realBad / realSamples : null
    if (realBadRate !== null && realBadRate > REAL_QUALITY_BAD_RATE) integrityFaults.push('真实响应异常')
    const trafficOk = trafficRow?.ok || 0
    const trafficFail = trafficRow?.fail || 0
    const trafficKinds = trafficRow?.kinds || {}
    let trafficUnavailable = 0
    for (const entry of Object.values(trafficKinds)) trafficUnavailable += Number(entry?.n) || 0

    let probeOk = 0
    let probeOutage = 0
    let probeUnavailable = 0
    // 手动点的探测（Lite / 全量 / 单条）真打到生成层且失败（countsAsOutage）→ 算一次明确结论。
    // 定时/轮巡探针仍按「样本 <3 的失败先算证据不足」的保守口径，避免 6 小时一轮的偶发失败挂红；
    // 但用户手动点一次探测就是明确要证据——不能探完还回「证据不足」，那这一轮就白探了。
    let manualOutage = false
    let manualFailureReason = ''
    let manualFailureLast = false
    // 打在预检层（连不上 / Key 无效 / 入口坏）的记录：**没测到可用性**，
    // 因为生成层根本没跑。它们不能进可用率分母——否则「网关这侧连不上」
    // 会被写成「站点可用率 0%」。2026-11-07 实测：53 条供给的评分由预检失败
    // 决定，33 条挂 unstable、28 条可用率归零，界面显示「站点完全不可用」，
    // 而直连各家全部正常。
    let probePreflight = 0
    let unavailableAt = 0
    let unavailableKind = null
    let unavailableRetryMs = 0
    let successAt = 0
    // 见过哪些「不可用」：判断「是不是纯粹的账单问题」（只有额度/预算失败）
    const unavailableKindsSeen = new Set()
    for (const record of evidence) {
      const tsMs = new Date(record.ts).getTime()
      if (record.ok) {
        probeOk += 1
        if (tsMs > successAt) successAt = tsMs
        if (record.manual === true) {
          manualFailureLast = false
          manualFailureReason = ''
        }
        continue
      }
      const { kind, countsAsOutage, retryAfterMs, localDefect } = classifyFailure(record.error)
      // 网关自己的 bug / 本机网络：既不是站点故障，也不该给它冷却窗口。
      // 它连「这条供给此刻拿不到」都算不上，纯粹是我方问题——直接跳过。
      if (localDefect) continue
      // 停在预检层的记录：生成层没跑，**没有可用性证据**。
      // 单独计数（界面要能说「这 20 条失败里有 20 条根本没打到生成层」），
      // 但不进 ok/outage 分母。
      //
      // 层从两个地方取：新记录带 preflightLayer 字段；历史记录只有错误原文里的
      // `预检未过（tls）：…` 前缀。修完代码前的脏数据必须照样认，否则那 53 条
      // 被写坏的评分要等 6 小时证据过期才自己好。
      //
      // 例外：auth 层仍要给它一个冷却窗口——Key 无效时反复去撞只会白等一个来回，
      // 那条路径走下面的 probeUnavailable（kind='credential'）。
      const preflightLayer = record.preflightLayer || preflightLayerOf(record.error)
      if (preflightLayer && preflightLayer !== 'auth') {
        probePreflight += 1
        continue
      }
      if (countsAsOutage) {
        probeOutage += 1
        if (record.manual === true) {
          manualOutage = true
          manualFailureLast = true
          manualFailureReason = String(record.error || '本轮探测失败')
        }
        continue
      }
      probeUnavailable += 1
      if (record.manual === true) {
        // 手动探测跑到生成层才失败（额度/限流/模型不在分组）：这也是用户此刻
        // 亲自要来的证据。它不进可用率分母，但要让界面明确写「不可用」并带上原因，
        // 不能只回一句没信息量的「证据不足」。
        manualOutage = true
        manualFailureLast = true
        manualFailureReason = String(record.error || '本轮探测不可用')
      }
      unavailableKindsSeen.add(kind)
      if (tsMs > unavailableAt) {
        unavailableAt = tsMs
        unavailableKind = kind
        // 上游自己说了多久就听它的：有的模型真的冷却 5 小时
        unavailableRetryMs = Number(retryAfterMs) || 0
      }
    }

    // 流量侧同口径：最后一次成功与最后一次「暂时不可用」谁更近，决定是否还在冷却。
    // 落盘的是 ISO 字符串，必须按时间解析（Number() 会得到 NaN）
    const tsOf = (value) => {
      if (value === null || value === undefined || value === '') return 0
      const ms = typeof value === 'number' ? value : new Date(value).getTime()
      return Number.isFinite(ms) ? ms : 0
    }
    if (tsOf(trafficRow?.lastOkAt) > successAt) successAt = tsOf(trafficRow.lastOkAt)
    for (const [kind, entry] of Object.entries(trafficKinds)) {
      unavailableKindsSeen.add(kind)
      const lastAt = tsOf(entry?.lastAt)
      if (lastAt > unavailableAt) {
        unavailableAt = lastAt
        unavailableKind = kind
        // 真实流量里的 kinds 只存了次数和时间，没有上游给的时长，回落本地表
        unavailableRetryMs = 0
      }
    }

    const totalSamples = probeOk + probeOutage + trafficOk + trafficFail
    const availability = totalSamples === 0 ? null : (probeOk + trafficOk) / totalSamples

    // ---- 失败率冷却（比率型）
    // 「最后一次失败晚于最后一次成功」只能抓住一路失败的站；间歇性失败
    // （失败夹在成功中间）永远满足不了它，于是永远不进冷却。见文件头常量注释。
    const rateSamples = trafficOk + trafficFail
    const failRate = rateSamples > 0 ? trafficFail / rateSamples : null
    const failRateBlocked =
      failRate !== null &&
      trafficFail >= FAIL_RATE_MIN_FAILS &&
      rateSamples >= FAIL_RATE_MIN_SAMPLES &&
      failRate >= FAIL_RATE_THRESHOLD

    // 冷却期内不放行，但不当成「坏站」：额度充上、限流过去就自动恢复，
    // 判断依据是「最后一次不可用失败」晚于「最后一次成功」。
    //
    // 注意：这里**不按作用域省略冷却**。repository 既有契约是 wallet/budget 都吃
    // 一个短窗口（见 UNAVAILABLE_COOLDOWN_MS 与 test/check-failure-kind.mjs），
    // 作用域只决定「网关这一单还要不要换站」，不改评分侧的冷却口径。
    const blockedUntil =
      unavailableKind && unavailableAt > successAt
        ? cooldownUntil(unavailableKind, unavailableAt, unavailableRetryMs)
        : 0
    // 比率型冷却的起点该是「最后一次失败」，但**封禁最多只能持续一个冷却时长**。
    //
    // 以前直接写 until = lastFailAt + 10min，而 lastFailAt 只有失败才更新、
    // 成功不推进它，于是：失败发生在 50 分钟前、之后一直成功，until 仍是
    // 「50 分钟前 + 10 分钟」——早就过去了却仍按 blocked 处理，界面还显示
    // 「1 分钟后自动重试」。用户看到的是「它明明在成功，却告诉我还要等」。
    const lastFailAt = tsOf(trafficRow?.lastFailAt)
    const errorRateUntil = lastFailAt > 0 ? lastFailAt + FAIL_RATE_COOLDOWN_MS : 0

    // 两条路取先到的那一条：时间型冷却优先，其次是比率型
    const blocked =
      blockedUntil > now
        ? { kind: unavailableKind, until: blockedUntil }
        : failRateBlocked && errorRateUntil > now
          ? { kind: 'error-rate', until: errorRateUntil }
          : null

    // 冷却到期不等于恢复——但只对「等它自己到点」的那几类成立：
    // 限流/模型不在分组/失败率过高，最近一次证据仍是它们，说明还没被证明能用，
    // 此时放行只会再撞一次同样的墙（典型现场：一个模型 4 条供给，3 条慢速被
    // 首字门槛挡住，剩下 1 条限流，网关就反复拿这条去试）。
    // 解除条件只有一个：之后有一次成功（探针或真实流量）把 successAt 推到失败之后。
    //
    // 余额不足 / 单次请求超限不在这里面：充值、缩小请求之后本来就该立刻能试，
    // 再来一次 403 的代价只有一次往返，不构成「白等一个来回」。
    const pendingRecovery =
      unavailableKind && unavailableAt > successAt && EVIDENCE_RECOVERY_KINDS.has(unavailableKind)
        ? { kind: unavailableKind, since: unavailableAt }
        : failRateBlocked && errorRateUntil > now
          ? { kind: 'error-rate', since: lastFailAt || now }
          : null

    // ---- 比率型：open → cooldown → half-open → recovered
    //
    // 这里原来只有「开 / 关」两个状态，于是要么死锁、要么洗白，两边都试过：
    //
    //   死锁：解除条件挂在「最近一次成功晚于最后一次失败」上，可失败率是由
    //     整个 1 小时窗口算的。窗口里 53 次失败 + 之后 300 次成功，比率仍然
    //     超标 → 一直 pendingRecovery；要解封得再攒几百次成功，而每一条都被
    //     挡住不让发，等于永久拉黑，跟文案里的「10 分钟后自动重试」完全不符。
    //
    //   洗白：于是改成「只要之后有过一次成功就解封」——又变成一次运气推翻整段
    //     高失败率，正是这条比率 guard 当初要挡的「高失败率夹杂少量成功还继续派活」。
    //
    // 四态才是这两者都成立的写法（与熔断器语义一致）：
    //
    //   recovered  窗口内不算高失败率 → 正常派活（下面兜底兜住）
    //   open       比率超标且还没到冷却点 → blocked，一条都不派
    //   half-open  比率超标但冷却时间已过 → 放行**试探**：派一条真实请求去证明，
    //              成功就刷新 lastOkAt 让比率自然回落；失败则 lastFailAt 前移，
    //              重新封一个冷却窗口。所以恢复可达（不用攒成功），又不会被一次
    //              成功洗白（成功只买来「下一轮继续观察」，不清账）。
    //
    // half-open 的「有限」由 tierOf 保证：它落在 RECOVERING 级，排在准入通过、
    // 无证据、降级之后——只有当更好的候选都不行时才会被试到，不会跟正常供给抢流量。
    const halfOpen = failRateBlocked && errorRateUntil <= now
      ? { kind: 'error-rate', since: lastFailAt || now }
      : null

    const quality =
      availability === null || integrity === null ? availability ?? integrity : availability * integrity

    // 纯账单/参数问题：一次真正的故障都没有，所有「不可用」都是额度/预算类。
    // 这种供给没有可用率分母，但它不是「没证据」——是「钱包或请求大小的问题」。
    // 准入要因此放行（否则「没证据」那条规则会把充值后的供给一直挡住，
    // 而唯一能产生证据的探针在定时探测关闭时根本不会跑）。
    const billingOnly =
      probeOutage + trafficFail === 0 &&
      probeUnavailable + trafficUnavailable > 0 &&
      [...unavailableKindsSeen].every((kind) => kind === 'quota' || kind === 'budget')

    // 只有「停在预检层」的失败，一次都没打到生成层：这不是「站点不可用」的证据，
    // 而是「网关这一侧没连上」。界面必须能分清这两种，否则用户看到的是
    // 「站点完全不可用」，实际是网络抖动或 Key 失效。
    const preflightOnly = probePreflight > 0 && probeOutage + trafficFail === 0

    const cacheRates = recent
      .filter((r) => typeof r.cacheHitRate === 'number')
      .map((r) => r.cacheHitRate)
    const cacheHitRate = cacheRates.length
      ? cacheRates.reduce((a, b) => a + b, 0) / cacheRates.length
      : null

    const lastProbeAt = recent[recent.length - 1]?.ts ?? null
    const ageMs = lastProbeAt ? now - new Date(lastProbeAt).getTime() : null

    // ---- 证据新鲜度：一个概念，两个来源
    // 判「这份评分还作不作数」看的是「最后一次有效证据」，而不是「最后一次探针」。
    // 真实调用（成功或失败）同样是证据：一个站 7 小时没被探过、但 10 分钟前刚
    // 被真实调用过，它既不过期、也不该因为「探针旧」而掩盖掉新鲜失败信号。
    // 以前这里只认探针 + 一条「有成功流量就免死」的特例，特例之外的情况都算错。
    const trafficLastAt = Math.max(
      tsOf(trafficRow?.lastOkAt),
      tsOf(trafficRow?.lastFailAt),
      unavailableAt,
    )
    const evidenceAt = Math.max(tsOf(lastProbeAt), trafficLastAt)
    const evidenceAgeMs = evidenceAt > 0 ? now - evidenceAt : null
    const stale = evidenceAgeMs !== null && evidenceAgeMs > maxAgeMs

    // 证据量决定「这个结论有多可信」：1 个样本的成功和 10 个样本的成功，
    // 都叫 healthy，但确定性完全不同。界面要能把这件事说清楚
    const totalEvidence = probeOk + probeOutage + trafficOk + trafficFail
    const confidence =
      totalEvidence >= CONFIDENCE_SAMPLES.high
        ? 'high'
        : totalEvidence >= CONFIDENCE_SAMPLES.medium
          ? 'medium'
          : 'low'

    // 最近一次探测的原始证据，供界面展开查看「为什么判它可疑」
    const last = recent[recent.length - 1] || null

    // 完整性（指纹/截断/计费）是「单次即可定性」的证据：一次指纹不符就是掉包，
    // 不需要多次确认；而可用率是统计量——样本太少时的失败只代表「还没测出来」，
    // 判 unknown 而不是 unstable（不参与路由，但不挂红、不催用户去修）
    const availabilityVerdict =
      availability !== null &&
      availability < THRESHOLDS.availability &&
      (totalSamples >= MIN_SAMPLES_FOR_VERDICT || manualOutage)

    let status = 'unknown'
    // 一次证据都没有才是 unknown。**只看探针是错的**：只走真实流量、从没探过针的
    // 供给会永远停在 unknown，而准入那边 samples 是「探针 + 流量」，非 0 就放行
    // ——于是出现「可用率 0% 却被派活、界面同时标 unstable」的自相矛盾。
    // 2026-11-03 实测：traffic ok=0/fail=3 → admissionOf.ok=true，admissionTags=['unstable']。
    if (probeSamples === 0 && trafficOk + trafficFail === 0) status = 'unknown'
    else if (stale) status = 'stale'
    else if (integrityFaults.length > 0) status = 'degraded'
    else if (availabilityVerdict) status = 'unstable'
    else if (availability !== null && availability < THRESHOLDS.availability) {
      // 样本不足的失败：明确标「证据不足」，界面不显示成可疑/不稳定
      status = 'inconclusive'
    } else if (availability === null) {
      // 只有额度/限流这类「暂时不可用」的失败：没有任何可靠性证据，不算健康
      status = 'unknown'
    } else status = 'healthy'

    scores.set(offerId, {
      offerId,
      samples: probeSamples,
      trafficSamples: trafficOk + trafficFail,
      // 参与可用率判定（也是「不稳定 / 证据不足」分界 MIN_SAMPLES_FOR_VERDICT）的**有效样本数**：
      // 探针成功 + 真故障 + 真实调用成功/失败。预检失败（没打到生成层）与限流/额度冷却不算。
      // 界面显示的 N 样本用这个数，避免「显示 3 样本却写证据不足（其实有效只有 2 个）」。
      availabilitySamples: totalSamples,
      manualFailureReason: manualFailureLast ? manualFailureReason : null,
      manualRoutable: manualFailureLast ? false : undefined,
      trafficUnavailable,
      // 真实响应的质量抽样（空回答 / 计费虚报）：样本不足时 badRate 为 null
      realQualitySamples: realSamples,
      realBadRate,
      trafficStale: Boolean(traffic?.[offerId]) && trafficRow === null,
      // 样本拆分：参与可用率的是 ok + outage；unavailable 不进分母
      outageSamples: probeOutage + trafficFail,
      unavailableSamples: probeUnavailable + trafficUnavailable,
      // 停在预检层的样本（连不上 / Key 无效 / 入口坏）：生成层根本没跑，
      // 因此**既没有可用性证据，也不是站点故障的证据**。界面要能回答
      // 「这条供给挂了 20 次，其中 20 次压根没打到生成层」。
      preflightSamples: probePreflight,
      // 冷却中的供给：不参与路由，但不是「坏」，额度/限流恢复后自动回来
      blocked,
      // 冷却已到、但还没被证明恢复（最近一次证据是限流/模型缺失）
      pendingRecovery,
      // 比率型冷却的「半开」状态：冷却时间已过、但窗口内失败率仍然超标。
      // 不是坏站，也不是正常——只在没有更好候选时放一条真实请求去试探
      // （见 tierOf 的 RECOVERING 级）。落在 pendingRecovery 之外单独一个字段，
      // 因为「等它自己到点」和「已经放你试了」对用户是完全不同的两句话。
      halfOpen,
      // 只有额度/预算类失败、没有任何真故障：不是「没证据」，是账单问题
      billingOnly,
      // 只有预检层失败、一次都没打到生成层：多半是我方链路或 Key 的问题，
      // 不是站点不可用的证据（见 probePreflight 的注释）
      preflightOnly,
      // 真实流量的失败率（窗口内 fail/(ok+fail)）：界面与诊断要能解释
      // 「为什么它突然被冷却了」，不再只能看到一个 error-rate 标签
      failRate,
      failRateSamples: rateSamples,
      // 我方缺陷计数（网关自己的 bug / 本机网络）：不进可用率，只给诊断页解释用。
      // 放在评分里下发，界面才能回答「这条供给今天失败的 53 次里有多少次其实怪我们」。
      localDefects: Number(trafficRow?.localDefects) || 0,
      availability,
      fingerprintRate,
      truncationRate,
      billingRate,
      reasoningRate,
      reasoningSamples: rsnChecks.length,
      integrity,
      // 具体是哪一项不合格（指纹不符 / 输出截断 / 用量虚报），界面直接展示
      integrityFaults,
      quality,
      cacheHitRate,
      // 探针首字（小请求口径，仅供参考）：真实首字看 realTtftMs
      ttftMs: median(recent.map((r) => r.ttftMs)),
      latencyMs: median(recent.map((r) => r.latencyMs)),
      // 真实流量首字（大上下文下的真实体感），与上面那个**不混算**。
      // 没有任何真实流量时是 null，调用方应回退到 ttftMs 并标注「探针口径」
      ...realTtftOf(offerStats, offerId, now),
      lastProbeAt,
      ageMs,
      // 证据新鲜度（探针或真实流量，取最近一次）与置信度（样本量）
      evidenceAt: evidenceAt > 0 ? new Date(evidenceAt).toISOString() : null,
      evidenceAgeMs,
      confidence,
      stale,
      lastError: [...recent].reverse().find((r) => !r.ok)?.error ?? null,
      lastProbe: last
        ? {
            ts: last.ts,
            ok: last.ok,
            error: last.error ?? null,
            fingerprintOk: last.fingerprintOk ?? null,
            fingerprintRaw: last.fingerprintRaw ?? null,
            truncated: last.truncated ?? null,
            truncationDetail: last.truncationDetail ?? null,
            billingInflated: last.billingInflated ?? null,
            promptTokens: last.promptTokens ?? null,
            cacheHitRate: last.cacheHitRate ?? null,
            cacheDetail: last.cacheDetail ?? null,
            ttftMs: last.ttftMs ?? null,
          }
        : null,
      status,
    })
  }
  return scores
}

/**
 * 能不能参与路由。样本太少、已过期、任一维度不达标都不放行。
 * inconclusive（样本不足的失败）同样不放行——宁可少用一个站，
 * 也不要把一个「可能已经坏了」的站派上流量；但它在界面上不算「可疑」。
 */
export function isRoutable(score) {
  if (!score || score.samples === 0) return false
  // 手动探测当场失败就是一条明确结论：不管它落在可用率分母（真故障）还是冷却
  // （额度/限流/模型缺失），当前这条供给都不可派。成功记录会清掉这个标记。
  if (score.manualRoutable === false) return false
  if (score.stale) return false
  if (score.status === 'inconclusive') return false
  // 冷却中（额度不足/限流/模型不在分组）：不是坏站，但此刻派过去只会失败
  if (score.blocked) return false
  // 冷却已到但还没有成功证据：同样不放行。恢复看证据不看钟（见 scoreOffers 的
  // pendingRecovery）——否则冷却一过就再撞一次限流，白等一个来回
  if (score.pendingRecovery) return false
  // 一条可靠性样本都没有（探针全是额度/限流失败，归因后不进分母）时不能放行：
  // 这种供给的质量会退化成 null（有效成本按 1 算），等于纯按价格把最没有
  // 证据的那条排到前面。以前这类失败算故障，可用率是 0 自然挡住；归因之后
  // 必须显式要求「有证据」，否则「没测过」就变成了「合格」
  //
  // 例外：纯账单问题（只有额度/预算类失败、没有任何真故障）。它同样没有分母，
  // 但「再试一次」就能证明——充值后立刻可用，不该被当成「没测过」而锁死。
  if (score.availability === null && !score.billingOnly) return false
  // 必须显式排除 null：`null < 0.8` 在 JS 里是 true（null 会变成 0），
  // 上面那条 billingOnly 放行会被这一行默默又挡住
  if (score.availability !== null && score.availability < THRESHOLDS.availability) return false
  // 完整性看「有没有确凿的不合格项」，不看平滑后的分数：
  // 平滑值低只说明证据多且都不好，具体判定由 integrityFaults 给出
  if (Array.isArray(score.integrityFaults) && score.integrityFaults.length > 0) return false
  if (score.integrity !== null && score.integrity < THRESHOLDS.integrity) return false
  return true
}

/**
 * 长期表现：用全部历史探针 + 真实流量，按时间衰减加权。
 *
 * 短期评分回答「现在能不能用」，长期评分回答「这家一贯靠不靠谱」。
 * 关键是**近期权重更高**：三个月前的一次失败不该和今天的失败等价，
 * 否则一个已经修好的站会被旧账永远拖着。
 *
 * 半衰期 14 天：14 天前的记录权重 0.5，28 天前 0.25。
 *
 * @param {Array} probes 探针记录
 * @param {Object} traffic offerId → { ok, fail, since } 最近 1 小时的真实流量
 * @returns {Map<string, {total, weightedSamples, uptime, avgQuality, avgTtft, score, firstAt, lastAt}>}
 */
export function longTermScores(
  probes,
  traffic = {},
  { halfLifeDays = 14, now = Date.now(), trafficMaxAgeMs = DEFAULT_TRAFFIC_MAX_AGE_MS } = {},
) {
  const byOffer = new Map()
  for (const record of probes) {
    if (!record.offerId) continue
    if (!byOffer.has(record.offerId)) byOffer.set(record.offerId, [])
    byOffer.get(record.offerId).push(record)
  }

  // 真实流量里出现过、但一次都没探过的 offer 也要给长期分（与 scoreOffers 同口径）：
  // 概览页的站点排名靠它，只被真实使用、没轮到探针的站不该凭空从排名里消失。
  // 此类条目没有探针记录，uptime 就是流量成功率、质量未知记 null。
  for (const offerId of Object.keys(traffic || {})) {
    if (!byOffer.has(offerId)) byOffer.set(offerId, [])
  }

  // 单次探测的完整性：指纹 0.5 + 未截断 0.3 + 计费正常 0.2
  const qualityOf = (r) => {
    const fp = r.fingerprintOk === null || r.fingerprintOk === undefined ? null : r.fingerprintOk ? 1 : 0
    const tr = r.truncated === null || r.truncated === undefined ? null : r.truncated ? 0 : 1
    const bl =
      r.billingInflated === null || r.billingInflated === undefined ? null : r.billingInflated ? 0 : 1
    const parts = [
      { v: fp, w: 0.5 },
      { v: tr, w: 0.3 },
      { v: bl, w: 0.2 },
    ].filter((p) => p.v !== null)
    if (parts.length === 0) return null
    const w = parts.reduce((s, p) => s + p.w, 0)
    return parts.reduce((s, p) => s + p.v * p.w, 0) / w
  }

  const result = new Map()
  for (const [offerId, records] of byOffer) {
    let weightSum = 0
    let okWeight = 0
    let qualityWeight = 0
    let qualitySum = 0
    let ttftWeight = 0
    let ttftSum = 0

    for (const r of records) {
      const ageDays = (now - new Date(r.ts).getTime()) / 86400000
      const weight = Number.isFinite(ageDays) && ageDays > 0 ? Math.pow(0.5, ageDays / halfLifeDays) : 1
      weightSum += weight
      if (r.ok) okWeight += weight
      const q = qualityOf(r)
      if (q !== null) {
        qualitySum += q * weight
        qualityWeight += weight
      }
      if (typeof r.ttftMs === 'number') {
        ttftSum += r.ttftMs * weight
        ttftWeight += weight
      }
    }

    // 真实流量：窗口是最近 1 小时，等同于最新数据，权重按 1 计；
    // 超出窗口的历史流量既不新、也不能当作长期表现（探针已经覆盖长期），直接不计
    const trafficRow = freshTraffic(traffic?.[offerId], now, trafficMaxAgeMs)
    const trafficOk = trafficRow?.ok || 0
    const trafficFail = trafficRow?.fail || 0
    const trafficTotal = trafficOk + trafficFail

    const totalWeight = weightSum + trafficTotal
    const uptime = totalWeight === 0 ? null : (okWeight + trafficOk) / totalWeight
    const avgQuality = qualityWeight === 0 ? null : qualitySum / qualityWeight
    const avgTtft = ttftWeight === 0 ? null : Math.round(ttftSum / ttftWeight)
    const score = Math.round((uptime ?? 0) * (avgQuality ?? 1) * 100)

    result.set(offerId, {
      offerId,
      total: records.length,
      trafficSamples: trafficTotal,
      weightedSamples: Math.round(totalWeight * 10) / 10,
      uptime,
      avgQuality,
      avgTtft,
      score,
      firstAt: records[0]?.ts ?? null,
      // 没探过针、只有流量的条目，用流量窗口起点当「最近活跃时间」
      lastAt: records[records.length - 1]?.ts ?? traffic?.[offerId]?.since ?? null,
    })
  }
  return result
}

/**
 * 有效成本 = 名义价格 ÷ 质量系数。
 * 直观含义：为「一份可信输出」实际付了多少钱。
 * 降智的站名义价再低，除下来也可能更贵。
 * 价格入参按美元/百万 token（项目声明的比较口径）；币种不影响排序，
 * 但统一美元命名是为了和 pricing.js 的「比较一律按美元」对上。
 */
export function effectiveCost(priceUsdPerMtok, quality) {
  if (priceUsdPerMtok === null || priceUsdPerMtok === undefined) return null
  // 只有没有质量数据（null/undefined）才按 1 算；quality 恰为 0（探针全失败/
  // 流量全败）是「完全坏」，走 0.05 下限把成本放大 20 倍——此前 0 被当成
  // 「没探过」按 1 算，完全坏的站反而不降权
  const q =
    quality === null || quality === undefined || !Number.isFinite(quality)
      ? 1
      : Math.max(quality, 0.05)
  return priceUsdPerMtok / q
}
