/**
 * 价格归一 v2 —— 按 R1~R12 的唯一口径实现。
 *
 * R1  只认实付：行内有实付就以实付为准；官方价、base×rate 不参与算价，只做旁证。
 * R2  一个分组一个购汇成本 billingUnitCny（默认 1）：元/Mtok = 实付数字 × billingUnitCny。
 *     注意它是「你为页面上 1 单位数字实际付出多少人民币」，不是汇率。
 * R3  峰谷只从站点声明来：行级 basis 标签 / 模型级 timePricing.periods；都没有 = 单一价。
 *     绝不用基准价反推峰谷（判定层面）。
 * R4  倍率是派生量：ratio = 元/Mtok ÷ 基准价(同档)。站点 siteRate 只做对照。
 * R5  官方价只当旁证：官方价 ÷ 基准价落在 [0.05, 20] 才提示，超出直接忽略、不报警。
 * R6  自洽校验只标黄不改价；实付=0 免费；实付缺失但有 rate → 只用倍率，不编单价。
 * R7  可信度：探针实测 > 广场实付 > 手填 > base×rate。同格多价取最高可信度。
 * R8  比较口径固定：元/Mtok，峰对峰、谷对谷；缺基准价只显示单价、不参与「最便宜」。
 *
 * 三条补丁（下面标 R9~R12，都有实测反例支撑，详见 docs/price-normalization-spec.md）：
 *
 * R9  R3 管判定，不管换算。谷价行要参与峰对峰比较，仍需一个换算因子：
 *     站点自己声明了 multiplier 就用它的；没声明才借基准价的谷峰比，并标 peakAssumed。
 *     这样既不放任「用基准价反推峰谷」，也不至于让谷价行无法比较。
 *
 * R10 单位要双向守。R2 默认 1 会把「真美元站」读成便宜 7.2 倍（凌风页：
 *     实付 0.015、自述 0.05x，若按 1 读则实得 0.75%，比自述便宜 6.7 倍）。
 *     真实世界不存在按 1/7 价格卖的站，所以：ratio < siteRate/2 → unit-implausible
 *     （error 级），该行禁止参与排序。这是唯一会让「选站选错」的漏洞。
 *
 * R11 量纲与第三维必须同口径：per_1k→per_1M 的 ×1000 与 billingUnitCny 是两件事，
 *     不能合并成一个标量；缓存读写价必须与 in/out 用同一个 unit 和 basis 折算，
 *     否则缓存型负载会选出完全相反的站。按次计费行不参与 token 比较。
 *
 * R12 同模型必须合并成一档再排序（inai 那页 0.06/0.12 是同一档的谷/峰）：
 *     不合并的话 0.06 那行永远排第一，而峰段实扣 0.12——按单行挑站是纯亏。
 *     合并后默认按峰价排序（core/pricing.js 既有决定：避免选站结果随时段跳变）。
 */

const DEFAULT_FX = 7.2
const DEFAULT_BILLING_UNIT = 1
const OFFICIAL_RANGE = [0.05, 20]
const RATE_TOL = 0.2
const SHAPE_TOL = 0.03
const DEFAULT_OFF_RATIO = 0.5

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) ? n : null
}

function positive(value) {
  const n = num(value)
  return n !== null && n > 0 ? n : null
}

function lnd(a, b) {
  if (!(a > 0) || !(b > 0)) return null
  return Math.abs(Math.log(a / b))
}

function round(value, digits = 6) {
  if (!Number.isFinite(value)) return null
  const f = 10 ** digits
  return Math.round(value * f) / f
}

function refCny(entry, fx) {
  if (!entry) return null
  const scale = String(entry.currency || 'CNY').toUpperCase() === 'USD' ? fx : 1
  const inPrice = positive(entry.in)
  if (inPrice === null) return null
  const out = positive(entry.out)
  const offIn = positive(entry.offPeakIn)
  const offOut = positive(entry.offPeakOut)
  return {
    in: inPrice * scale,
    out: out === null ? null : out * scale,
    offIn: offIn === null ? null : offIn * scale,
    offOut: offOut === null ? null : offOut * scale,
  }
}

/** 模型名 → 基准价条目：精确优先，其次前缀（长 key 优先，避免 v4.1 抢掉 v4.1-flash）。 */
export function resolveReference(modelKey, reference = {}) {
  const key = String(modelKey || '').toLowerCase().trim()
  if (!key) return null
  if (reference[key]) return reference[key]
  const keys = Object.keys(reference).sort((a, b) => b.length - a.length)
  for (const known of keys) {
    if (key.startsWith(`${known}-`) || key.startsWith(`${known}_`)) return reference[known]
  }
  return null
}

/** 基准价的谷峰比，仅用于「换算」，不用于「判定」（R9）。 */
function baseOffRatio(ref) {
  if (ref && ref.offIn && ref.in && ref.offIn < ref.in) return ref.offIn / ref.in
  return DEFAULT_OFF_RATIO
}

/**
 * R3：把模型级 timePricing.periods 展开成一行一档。
 * 谷价 = 实付；峰价 = 实付 × multiplier。
 */
function expandPeriods(row) {
  const periods = Array.isArray(row.timePricing?.periods) ? row.timePricing.periods : null
  if (!periods || periods.length === 0) return [{ ...row, basis: row.basis || null, basisSource: row.basis ? 'declared' : null }]
  const peakMultiplier = positive(
    (periods.find((p) => p.basis === 'peak') || {}).multiplier,
  )
  return periods.map((period) => {
    const multiplier = positive(period.multiplier) ?? 1
    const scale = (v) => (num(v) === null ? null : num(v) * multiplier)
    return {
      ...row,
      basis: period.basis === 'peak' ? 'peak' : 'offpeak',
      basisSource: 'timepricing',
      window: period.window ?? period.label ?? null,
      paid: row.paid
        ? {
            in: scale(row.paid.in),
            out: scale(row.paid.out),
            cacheRead: scale(row.paid.cacheRead),
            cacheWrite: scale(row.paid.cacheWrite),
          }
        : null,
      // 站点自己声明了峰谷倍数，换算就用它的（R9 第一种情况），不借基准价
      peakMultiplier: peakMultiplier ?? (period.basis === 'peak' ? multiplier : null),
    }
  })
}

function prepareRow(row, reference, fx, billingUnitCny, index) {  const scale = row.unit === 'per_1k' ? 1000 : 1 // R11：量纲与购汇成本正交
  const read = (v) => {
    const n = num(v)
    return n === null ? null : n * scale
  }
  const paid = row.paid
    ? { in: read(row.paid.in), out: read(row.paid.out), cacheRead: read(row.paid.cacheRead), cacheWrite: read(row.paid.cacheWrite) }
    : null
  const official = row.official ? { in: read(row.official.in), out: read(row.official.out) } : null

  return {
    index,
    id: row.id ?? null,
    modelKey: row.modelKey ?? null,
    group: row.group ?? null,
    perCall: Boolean(row.perCall),
    free: paid !== null && paid.in === 0,
    paid,
    official,
    siteRate: positive(row.siteRate),
    basis: row.basis === 'peak' || row.basis === 'offpeak' ? row.basis : null,
    basisSource: row.basisSource ?? null,
    window: row.window ?? null,
    peakMultiplier: positive(row.peakMultiplier),
    source: row.source ?? 'plaza',
    fetchedAt: num(row.fetchedAt),
    ref: refCny(resolveReference(row.modelKey, reference), fx),
    note: row.note ?? null,
  }
}

function projectQuote(p, ctx) {
  const diagnostics = []
  const { billingUnitCny, unitVerified } = ctx
  const ref = p.ref

  if (p.perCall) {
    diagnostics.push({ code: 'per-call', severity: 'info', detail: '按次计费，不参与 token 口径比价（R11）' })
  }

  // R3：单一价 = 不分峰谷，不许猜
  let basis = p.basis || 'none'
  if (basis === 'none' && (p.peakMultiplier !== null || p.basisSource === 'timepricing')) basis = 'peak'

  // R9：换算因子 —— 站点声明优先，其次基准价谷峰比（仅换算）
  const baseRatio = ref ? baseOffRatio(ref) : DEFAULT_OFF_RATIO
  const peakAssumed = basis === 'offpeak' && p.peakMultiplier === null
  const offRatio = p.peakMultiplier ? 1 / p.peakMultiplier : baseRatio
  const toPeak = basis === 'offpeak' ? 1 / offRatio : 1

  // R1 + R2：实付 → 元/Mtok
  const cny = (v) => (v === null ? null : v * billingUnitCny)
  const inCny = cny(p.paid?.in ?? null)
  const outCny = cny(p.paid?.out ?? null)
  const inPeak = inCny === null ? null : inCny * toPeak
  const outPeak = outCny === null ? null : outCny * toPeak

  // R4：倍率 = 实付 ÷ 基准价（同档、人民币）
  let ratioIn = inPeak !== null && ref?.in ? inPeak / ref.in : null
  let ratioOut = outPeak !== null && ref?.out ? outPeak / ref.out : null
  let priceSource = 'plaza'

  // R6：实付缺失但有 rate → ratio 模式，只用倍率，不编单价
  let derived = false
  if (p.paid === null && p.siteRate !== null) {
    priceSource = 'base-rate'
    derived = true
    ratioIn = p.siteRate
    ratioOut = p.siteRate
    diagnostics.push({ code: 'base-rate-derived', severity: 'info', detail: '无实付，按站点倍率派生（最低可信度，R6）' })
  }

  if (p.free) diagnostics.push({ code: 'free', severity: 'info', detail: '实付为 0（R6）' })

  if (p.paid === null && p.siteRate === null) {
    diagnostics.push({ code: 'no-price', severity: 'warn', detail: '既无实付也无倍率，无法定价' })
  }

  // R4 对照：站点自述 vs 实测
  let rateMismatch = null
  if (p.siteRate !== null && ratioIn !== null && !derived) {
    rateMismatch = ratioIn / p.siteRate
    if (lnd(rateMismatch, 1) > RATE_TOL) {
      // 2^k 的偏差多半是「拿谷价当锚点」，不是撒谎 —— 单独归因，不给红黄
      const powerOfTwo = Math.abs(rateMismatch - 2) < 0.1 || Math.abs(rateMismatch - 0.5) < 0.1
      diagnostics.push({
        code: rateMismatch > 1 ? 'rate-mismatch-optimistic' : 'rate-mismatch-conservative',
        severity: powerOfTwo ? 'info' : 'warn',
        detail: `实测 ${round(ratioIn, 4)} vs 自述 ${round(p.siteRate, 4)}（${round(rateMismatch, 2)}×${powerOfTwo ? '，恰为 2 的幂，多半是锚点用了另一档' : ''}）`,
      })
    }
  }

  // R10：单位双向守卫 —— 比自述便宜一半以上，几乎必然是购汇成本读错
  let unitImplausible = false
  if (p.siteRate !== null && ratioIn !== null && ratioIn < p.siteRate / 2) {
    unitImplausible = true
    diagnostics.push({
      code: 'unit-implausible',
      severity: 'error',
      detail: `实测 ${round(ratioIn, 4)} 比自述 ${round(p.siteRate, 4)} 还便宜 ${round(p.siteRate / ratioIn, 2)} 倍，` +
        `几乎必然是 billingUnitCny 读错（R10）；按倍数反推应为 ${round(billingUnitCny * (p.siteRate / ratioIn), 3)}`,
    })
  }

  // R5：官方价只当旁证
  let officialGap = null
  if (p.official?.in && ref?.in) {
    officialGap = (p.official.in * billingUnitCny) / ref.in
    if (officialGap >= OFFICIAL_RANGE[0] && officialGap <= OFFICIAL_RANGE[1] && lnd(officialGap, 1) > 0.1) {
      diagnostics.push({
        code: 'official-gap',
        severity: 'info',
        detail: `站点官方价是基准价的 ${round(officialGap, 3)} 倍（R5，仅旁证）`,
      })
    }
    // 超出范围：按 R5 直接忽略，不报警
  }

  // R6：自洽校验（只标黄）—— 但先排除「峰谷错位」这一种合理解释
  let selfCheck = null
  if (p.siteRate !== null && p.paid?.in && ref?.in) {
    const expected = ref.in * p.siteRate
    selfCheck = Math.abs(p.paid.in * billingUnitCny - expected) / (p.paid.in * billingUnitCny)
    const explained = rateMismatch !== null && (Math.abs(rateMismatch - 2) < 0.1 || Math.abs(rateMismatch - 0.5) < 0.1)
    if (selfCheck > 0.05 && !explained) {
      diagnostics.push({ code: 'self-inconsistent', severity: 'info', detail: `实付与 base×rate 差 ${round(selfCheck * 100, 1)}%（R6，只标黄）` })
    }
  }

  // R11：输入/输出形状一致性 —— 抓量纲错位与串行，不依赖任何站点自述
  if (p.paid?.in && p.paid?.out && ref?.in && ref?.out) {
    const siteShape = p.paid.out / p.paid.in
    const baseShape = ref.out / ref.in
    if (lnd(siteShape, baseShape) > SHAPE_TOL) {
      diagnostics.push({
        code: 'shape-mismatch',
        severity: 'warn',
        detail: `输出/输入比 ${round(siteShape, 2)} 与基准价 ${round(baseShape, 2)} 不符，可能有量纲或串行错误（R11）`,
      })
    }
  }

  if (!ref) diagnostics.push({ code: 'no-reference', severity: 'warn', detail: '基准价表缺这个模型：只显示单价，不算倍率（R8）' })
  if (!unitVerified) diagnostics.push({ code: 'unit-unverified', severity: 'info', detail: '购汇成本未经探针证实，按默认 1 计（R2/R7）' })

  const severityRank = { error: 3, warn: 2, info: 1 }
  const worst = diagnostics.reduce((acc, d) => Math.max(acc, severityRank[d.severity] || 0), 0)
  const confidence = unitImplausible || !ref ? 'low' : worst >= 2 ? 'medium' : p.source === 'probe' ? 'high' : 'medium'

  return {
    id: p.id,
    modelKey: p.modelKey,
    group: p.group,
    perCall: p.perCall,
    free: p.free,
    basis,
    basisSource: p.basisSource,
    window: p.window,
    peakAssumed,
    // 元 / 百万 token
    inCnyPerMtok: round(inPeak),
    outCnyPerMtok: round(outPeak),
    // R3：单一价全天适用，谷价 = 峰价，不凭空折半
    offPeakInCnyPerMtok: round(basis === 'none' ? inCny : basis === 'offpeak' ? inCny : inCny === null ? null : inCny * baseRatio),
    offPeakOutCnyPerMtok: round(basis === 'none' ? outCny : basis === 'offpeak' ? outCny : outCny === null ? null : outCny * baseRatio),
    cacheReadCnyPerMtok: round(p.paid?.cacheRead === null || p.paid?.cacheRead === undefined ? null : p.paid.cacheRead * billingUnitCny * toPeak),
    cacheWriteCnyPerMtok: round(p.paid?.cacheWrite === null || p.paid?.cacheWrite === undefined ? null : p.paid.cacheWrite * billingUnitCny * toPeak),
    ratioIn: round(ratioIn, 4),
    ratioOut: round(ratioOut, 4),
    siteRate: p.siteRate,
    rateMismatch: rateMismatch === null ? null : round(rateMismatch, 3),
    officialGap: officialGap === null ? null : round(officialGap, 3),
    selfCheck: selfCheck === null ? null : round(selfCheck, 4),
    priceSource,
    // R7：探针实测 > 广场实付 > 手填 > base×rate
    sourceRank: { probe: 0, plaza: 1, manual: 2, 'base-rate': 3 }[priceSource === 'base-rate' ? 'base-rate' : p.source] ?? 1,
    unitImplausible,
    // R8：缺基准价不算倍率、不参与最便宜
    rankable: Boolean(ref) && !unitImplausible && !p.perCall && ratioIn !== null,
    confidence,
    diagnostics,
  }
}

/** R12：同模型合并成一档（峰/谷各一条），冲突时取可信度高、再取新的。 */
function mergeModels(quotes) {
  const models = new Map()
  for (const q of quotes) {
    if (!q.modelKey) continue
    if (!models.has(q.modelKey)) models.set(q.modelKey, { modelKey: q.modelKey, rows: [] })
    models.get(q.modelKey).rows.push(q)
  }

  const out = []
  for (const [modelKey, { rows }] of models) {
    const diagnostics = []
    const pick = (basis) => {
      const candidates = rows.filter((r) => r.basis === basis)
      if (candidates.length === 0) return null
      const sorted = [...candidates].sort((a, b) => a.sourceRank - b.sourceRank)
      if (sorted.length > 1 && sorted[0].inCnyPerMtok !== sorted[1].inCnyPerMtok) {
        diagnostics.push({
          code: 'source-conflict',
          severity: 'warn',
          detail: `同档出现 ${sorted.length} 个价（${sorted.map((r) => r.inCnyPerMtok).join(' / ')}），按可信度取第一个（R7）`,
        })
      }
      return sorted[0]
    }

    const peak = pick('peak') || pick('none')
    const offPeak = pick('offpeak')
    const primary = peak || offPeak
    const timeTiered = Boolean(peak && offPeak)

    if (timeTiered) {
      diagnostics.push({
        code: 'time-tiered',
        severity: 'info',
        detail: `按时段分档：峰 ${peak.inCnyPerMtok} / 谷 ${offPeak.inCnyPerMtok} 元每百万；` +
          '已合并为一档，禁止按单行挑站（峰段会被扣双倍）',
      })
    }
    if (!timeTiered && primary && primary.basis === 'none') {
      diagnostics.push({ code: 'single-price', severity: 'info', detail: '站点未声明峰谷：单一价，全天适用（R3）' })
    }

    out.push({
      modelKey,
      basis: primary?.basis || 'none',
      timeTiered,
      peak,
      offPeak,
      // 比较用峰价（R8/R12）；只有谷价时用谷价并标 peakMissing，避免把谷价当峰价混比
      compareInCnyPerMtok: peak?.inCnyPerMtok ?? null,
      compareOutCnyPerMtok: peak?.outCnyPerMtok ?? null,
      // 谷价取「这一行自己的谷价」，不是折峰后的价
      offPeakInCnyPerMtok: offPeak?.offPeakInCnyPerMtok ?? peak?.inCnyPerMtok ?? null,
      offPeakOutCnyPerMtok: offPeak?.offPeakOutCnyPerMtok ?? peak?.outCnyPerMtok ?? null,
      peakMissing: !peak,
      ratioIn: peak?.ratioIn ?? offPeak?.ratioIn ?? null,
      ratioOff: offPeak?.ratioIn ?? null,
      rankable: Boolean(peak?.rankable || offPeak?.rankable),
      diagnostics,
    })
  }
  return out
}

function pageDiagnostics(quotes, models) {
  const out = []
  const seen = new Set()
  for (const m of models) {
    if (m.diagnostics.length === 0) continue
    for (const d of m.diagnostics) {
      const key = `${m.modelKey}:${d.code}`
      if (seen.has(key)) continue
      seen.add(key)
      out.push({ ...d, modelKey: m.modelKey })
    }
  }
  for (const q of quotes) {
    for (const d of q.diagnostics) {
      if (d.severity === 'error') {
        const key = `${q.modelKey}:${d.code}`
        if (seen.has(key)) continue
        seen.add(key)
        out.push({ ...d, modelKey: q.modelKey })
      }
    }
  }
  return out
}

/**
 * 不用探针，从页面自身的一致性反推购汇成本（R2 的「大概」版）。
 *
 * 原理：站点徽标上的 siteRate 是「相对它自己那列官方价」的倍率，所以必然有
 *     paid × unit ≈ 基准价(峰) × siteRate        —— 倍率乘在峰价上
 *     paid × unit ≈ 基准价(谷) × siteRate        —— 站点拿谷价当锚点，此时 paid 正好是一半
 * 把 unit 当未知数，问「哪个候选能让更多行同时落在这个等式上」。
 * 候选只有两个：1（页面数字是人民币）与 fx（页面数字是美元）。
 *
 * 实测（五页）：秋 1 ✓、凌风 **7.2** ✓、inai 1 ✓、XAI 1 ✓、codexpert 推断失败 → 退回默认。
 * 边界要说清：这是在用「站点徽标不至于离谱」这个先验消歧。先验失效（真·亏本甩卖）时会读错，
 * 所以推断结果只标 `inferred`，绝不冒充 `manual`；人能看充值页时，手填永远优先。
 */
export function inferBillingUnit({ rows = [], reference = {}, fx = DEFAULT_FX } = {}) {
  const rate = positive(fx) ?? DEFAULT_FX
  const candidates = [DEFAULT_BILLING_UNIT, rate]
  const prepared = rows
    .flatMap((row) => expandPeriods(row))
    .map((row, i) => prepareRow(row, reference, rate, DEFAULT_BILLING_UNIT, i))
  const usable = prepared.filter((p) => p.paid?.in && p.siteRate && p.ref?.in)

  if (usable.length === 0) {
    return { unit: DEFAULT_BILLING_UNIT, confidence: 0, scores: {}, votes: {}, usable: 0, tied: true, candidates }
  }

  const scores = {}
  const votes = {}
  for (const candidate of candidates) {
    let hits = 0
    for (const p of usable) {
      const target = p.ref.in * p.siteRate
      const observed = p.paid.in * candidate
      // 第二个分支允许「谷价当锚点」：paid 恰好是应扣的一半
      const residual = Math.min(
        Math.abs(Math.log(observed / target)),
        Math.abs(Math.log((2 * observed) / target)),
      )
      if (residual <= 0.15) hits += 1
    }
    votes[candidate] = hits
    scores[candidate] = round(hits / usable.length, 3)
  }

  const best = candidates.reduce((a, b) => (scores[b] > scores[a] ? b : a), candidates[0])
  const tied = candidates.filter((c) => scores[c] === scores[best]).length > 1
  return {
    unit: tied ? DEFAULT_BILLING_UNIT : best,
    confidence: scores[best],
    scores,
    votes,
    usable: usable.length,
    tied,
    candidates,
  }
}

/**
 * 归一入口。购汇成本（R2）的四级来源，优先级从高到低：
 *   probe（探针实测） > manual（人填/充值页读到） > inferred（页面推断） > default（1）
 * 不传 `billingUnitCny` 就会自动走推断——探针只是可选项，不是必需品。
 *
 * @param {object} input
 * @param {object[]} input.rows 同一站点（同一分组、同一快照）的行
 * @param {Record<string, object>} input.reference 基准价表（core/model-prices.js 形状）
 * @param {number|null} [input.billingUnitCny] 手填：页面上 1 单位数字 = 多少人民币
 * @param {'manual'|'recharge'} [input.unitSource] 手填的来源，仅用于展示与审计
 * @param {number} [input.fx] 仅用于把 USD 计价的基准价条目折成人民币
 * @param {object|null} [input.probe] 可选：探针实测 { billingUnitCny, at, modelKey }
 */
export function normalizePage({
  rows = [],
  reference = {},
  billingUnitCny = null,
  unitSource = null,
  fx = DEFAULT_FX,
  probe = null,
} = {}) {
  const rate = positive(fx) ?? DEFAULT_FX
  const probed = positive(probe?.billingUnitCny)
  const given = positive(billingUnitCny)

  let unit = DEFAULT_BILLING_UNIT
  let source = 'default'
  let inference = null

  if (probed !== null) {
    unit = probed
    source = 'probe'
  } else if (given !== null) {
    unit = given
    source = unitSource ?? 'manual'
  } else {
    inference = inferBillingUnit({ rows, reference, fx: rate })
    if (inference.confidence >= 0.5) {
      unit = inference.unit
      source = 'inferred'
    }
  }

  const unitVerified = source === 'probe' || source === 'manual' || source === 'recharge'
  const expanded = rows.flatMap((row) => expandPeriods(row))
  const prepared = expanded.map((row, i) => prepareRow(row, reference, rate, unit, i))
  const quotes = prepared.map((p) => projectQuote(p, { billingUnitCny: unit, unitVerified }))
  const models = mergeModels(quotes)

  const diagnostics = pageDiagnostics(quotes, models)
  if (source === 'inferred') {
    diagnostics.unshift({
      code: 'unit-inferred',
      severity: 'info',
      detail: `购汇成本推断为 ${unit}（${inference.votes[unit]}/${inference.usable} 行落在自述倍率上）。` +
        '去充值页看「充 ¥X 得 $Y」确认一下，填了就再也不用推',
    })
  } else if (!unitVerified) {
    diagnostics.unshift({
      code: 'unit-unverified',
      severity: 'warn',
      detail: '页面推不出购汇成本，暂按 1 计（人民币计价）：请在分组设置里填「充 ¥X 得 $Y」，' +
        '或让它带着 unit-unverified 标记、只显示价格不进排序（R7）',
    })
  }

  return {
    billingUnitCny: unit,
    unitSource: source,
    unitVerified,
    unitConfidence: source === 'inferred' ? inference.confidence : unitVerified ? 1 : 0,
    inference,
    probe: probe ?? null,
    rows: quotes,
    models,
    diagnostics,
  }
}

/**
 * 综合成本（元 / 百万 token / 峰价）。
 * 输入侧按「真实输入占比 × 缓存命中」折算；站点没公布缓存价就退回输入价（R11）。
 */
export function blendedCnyPerMtok(quote, { inputWeight = 0.25, cacheHitRate = 0 } = {}) {
  if (!quote || quote.perCall) return null
  const w = Math.min(Math.max(num(inputWeight) ?? 0, 0), 1)
  const hit = Math.min(Math.max(num(cacheHitRate) ?? 0, 0), 1)
  const inPrice = quote.inCnyPerMtok ?? quote.compareInCnyPerMtok
  const outPrice = quote.outCnyPerMtok ?? quote.compareOutCnyPerMtok
  if (inPrice === null || inPrice === undefined) return outPrice ?? null
  if (outPrice === null || outPrice === undefined) return inPrice
  const cacheRead = quote.cacheReadCnyPerMtok ?? inPrice
  const effectiveIn = inPrice * (1 - hit) + cacheRead * hit
  return round(effectiveIn * w + outPrice * (1 - w), 6)
}

/**
 * R8/R12 的排序：只看峰价、只用可排序的行、缺基准价与单位可疑的一律垫底剔除。
 * @param {object[]} models normalizePage().models 或跨站拼起来的数组
 */
export function rankModels(models, { inputWeight = 0.25, cacheHitRate = 0, basis = 'peak' } = {}) {
  return models
    .filter((m) => m.rankable)
    .map((m) => {
      const car = basis === 'offpeak' && m.offPeak ? m.offPeak : m.peak
      return {
        ...m,
        blendedCnyPerMtok: blendedCnyPerMtok(car, { inputWeight, cacheHitRate }),
        sortBasis: basis === 'offpeak' && m.offPeak ? 'offpeak' : 'peak',
      }
    })
    .filter((m) => m.blendedCnyPerMtok !== null)
    .sort((a, b) => a.blendedCnyPerMtok - b.blendedCnyPerMtok)
}

/**
 * 单个 offer 的只读体检——给「已经落过价的行」用，**绝不参与定价**。
 *
 * 为什么需要它：价格、倍率、币种是三条独立的判定链（`core/quote.js`、
 * `core/currency.js`、`core/peak.js`），每条单独看都能自圆其说；三条互相
 * 矛盾时没有任何一层会报警。这一层只做一件事：把「页面数字 / 站点自述倍率 /
 * 我方基准价 / 声明的币种」一起塞进归一器，看它们能不能同时成立，不成立就
 * 把诊断码挂到 offer 上。
 *
 * 调用点：`core/inventory.js` 的 `applySitePricing`（落完价之后，try/catch 包住）。
 * 体检本身失败只返回 null，绝不影响落价。
 *
 * @returns {null|{unit:number, unitSource:string, unitVerified:boolean,
 *   suggestedUnit:number|null, declaredCurrency:string|null, ratio:number|null,
 *   ratioOut:number|null, rateMismatch:number|null, basis:string|null,
 *   codes:string[], at:string}}
 */
export function auditOfferPricing({
  modelKey = null,
  pageIn = null,
  pageOut = null,
  officialIn = null,
  officialOut = null,
  siteRate = null,
  bench = null,
  timePricing = null,
  perCall = null,
  declaredCurrency = null,
  fx = DEFAULT_FX,
  billingUnitCny = null,
} = {}) {
  const benchIn = num(bench?.in)
  const reference = {}
  if (modelKey && benchIn !== null) {
    reference[modelKey] = {
      in: benchIn,
      out: num(bench?.out),
      currency: bench?.currency ?? 'CNY',
      offPeakIn: num(bench?.offPeakIn),
      offPeakOut: num(bench?.offPeakOut),
    }
  }

  // 按次价必须用 positive：num(null) 会得到 0，被当成「按次、每次 0 元」
  const callPrice = positive(perCall)
  const row = {
    modelKey,
    siteRate: positive(siteRate),
    // 按次计费的量纲和 token 不同，只能验「倍率/币种」，不能比单价
    paid: callPrice === null ? { in: num(pageIn), out: num(pageOut) } : null,
    official:
      num(officialIn) !== null || num(officialOut) !== null
        ? { in: num(officialIn), out: num(officialOut) }
        : null,
    timePricing: timePricing && Array.isArray(timePricing.periods) ? timePricing : null,
    perCall: callPrice,
  }

  let page
  try {
    page = normalizePage({ rows: [row], reference, fx, billingUnitCny })
  } catch {
    return null
  }

  const quote = page.models[0] ?? null
  const inferred = page.inference?.usable ? page.inference.unit : null
  const codes = page.diagnostics.map((d) => d.code)

  // 声明的币种和数字对不上：这是「同一份价目表被当成两种币种」的唯一可靠信号。
  // 只报警不改价——改币种是人的决定（core/currency.js 的 priceCurrency）
  if (declaredCurrency && inferred !== null) {
    const rate = positive(fx) ?? DEFAULT_FX
    const looksForeign = inferred / rate > 0.5
    const expectForeign = declaredCurrency !== 'CNY'
    if (looksForeign !== expectForeign) codes.push('currency-suspect')
  }

  return {
    unit: page.billingUnitCny,
    unitSource: page.unitSource,
    unitVerified: page.unitVerified,
    suggestedUnit: inferred,
    declaredCurrency: declaredCurrency ?? null,
    ratio: quote?.ratioIn ?? null,
    ratioOut: quote?.ratioOut ?? null,
    rateMismatch: quote?.rateMismatch ?? null,
    basis: quote?.basis ?? null,
    codes: [...new Set(codes)],
    at: new Date().toISOString(),
  }
}

/** 一句人话，给界面/日志用。 */
export function explainQuote(row) {
  if (!row) return ''
  if (row.perCall) return '按次计费'
  if (row.free) return '免费'
  if (row.ratioIn === null) return `¥${row.inCnyPerMtok ?? '?'}/Mtok（缺基准价，不算倍率）`
  const parts = [
    `¥${row.inCnyPerMtok}/¥${row.outCnyPerMtok} per Mtok`,
    `${row.basis === 'offpeak' ? '谷价已折峰' : row.basis === 'none' ? '单一价' : '峰价'}`,
    `归一 ×${row.ratioIn}`,
  ]
  if (row.siteRate && row.rateMismatch && Math.abs(row.rateMismatch - 1) > 0.2) {
    parts.push(`自述 ×${row.siteRate}（偏 ${row.rateMismatch}×）`)
  }
  return parts.join(' · ')
}
