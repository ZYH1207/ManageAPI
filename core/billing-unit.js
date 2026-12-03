/**
 * 标价单位实测（探针）：一次最小请求，用「余额差 ÷ 页面数字推算的成本」求出
 * 「价目表上 1 个数字，实际扣我多少钱」这个倍数。
 *
 * 为什么必须有这个东西：
 *   中转站的价格页有的写 ¥、有的写 $，但**符号并不可信**——
 *   · INAI 写 `$0.06`，实测 137×0.12 + 2×0.48 = 0.00001740 与余额差完全相等（即 $1 = ¥1）；
 *   · 鑫旺写 `$0.11`，实测 31×0.11 + 47×0.44 = 0.00002409 也完全相等；
 *   · 而真按美元结算的站，余额差会是页面数字的 fx 倍。
 *   唯一不依赖站点自述的判据就是「发一次请求，看余额掉了多少」。
 *
 * 成本：一次请求 ≈ 几十 token，约 ¥0.00002，可忽略。
 */
import { chatOnce } from './probe.js'
import { tryBalance } from './providers.js'

const PROBE_PROMPT = 'hi'
const MAX_MODELS = 3

const round = (v, digits = 3) => {
  if (!Number.isFinite(v)) return null
  const base = 10 ** digits
  return Math.round(v * base) / base
}

/**
 * 从一次请求的用量与页面单价推算「按 1:1 读数」时应扣多少钱（元）。
 * @param {{promptTokens:number, completionTokens:number, inPrice:number, outPrice:number}} input
 * @returns {number} 元
 */
export function costAtUnitOne({ promptTokens, completionTokens, inPrice, outPrice }) {
  const p = Number(promptTokens) || 0
  const c = Number(completionTokens) || 0
  const i = Number(inPrice) || 0
  const o = Number(outPrice) || 0
  // 价格单位是 元/Mtok → 先乘 token 数再除以 1e6
  return (p * i + c * o) / 1e6
}

/**
 * 把「实测倍数」归到一档能用的值上。
 * 只有落进 {1, fx} 的邻域才给高置信度；其它数值原样返回并标 low，
 * 让上层决定是写库还是只提示——不要偷偷把 3.7 当成 1 或 fx。
 */
export function classifyUnit(raw, fx) {
  if (!Number.isFinite(raw) || raw <= 0) return { unit: null, confidence: 'none', reason: '实测倍数为空或非正' }
  const near = (target) => Math.abs(raw - target) / target <= 0.2
  if (near(1)) return { unit: 1, confidence: 'high', reason: `实测倍数 ${round(raw, 3)} ≈ 1（页面数字就是元）` }
  if (Number.isFinite(fx) && fx > 0 && near(fx)) {
    return { unit: round(fx, 3), confidence: 'high', reason: `实测倍数 ${round(raw, 3)} ≈ 汇率 ${round(fx, 3)}（真按美元结算）` }
  }
  if (raw >= 0.2 && raw <= 20) {
    return { unit: round(raw, 3), confidence: 'low', reason: `实测倍数 ${round(raw, 3)}，既不像 1 也不像汇率 ${round(fx, 3)}` }
  }
  return { unit: null, confidence: 'none', reason: `实测倍数 ${round(raw, 3)} 超出合理范围` }
}

/**
 * 对本站实测一次标价单位。
 *
 * @param {object} input
 * @param {string} input.baseUrl           站点 API 根（到 /v1）
 * @param {string} input.apiKey            一把能用的 Key
 * @param {string} [input.adminToken]      有 admin token 时用管理端读余额（更准）
 * @param {string} [input.kind]
 * @param {Array<{model:string,inPrice:number,outPrice:number,offPeakIn?:number|null,offPeakOut?:number|null,isPeak?:boolean}>} input.candidates
 * @param {number} [input.fx]              CNY per USD
 * @param {number} [input.timeoutMs]
 * @returns {Promise<{ok:boolean, unit:number|null, raw:number|null, confidence:string, reason:string,
 *   model:string|null, usage:object|null, delta:number|null, expected:number|null, tried:Array<object>}>}
 */
export async function measureBillingUnit({
  baseUrl,
  apiKey,
  adminToken = null,
  kind = null,
  candidates = [],
  fx = null,
  timeoutMs = 30000,
} = {}) {
  const tried = []
  const list = (Array.isArray(candidates) ? candidates : [])
    .filter((c) => c && c.model && Number.isFinite(Number(c.inPrice)) && Number(c.inPrice) > 0)
    .slice(0, MAX_MODELS)

  if (!list.length) {
    return { ok: false, unit: null, raw: null, confidence: 'none', reason: '没有可用的候选模型（都没有落价）', model: null, usage: null, delta: null, expected: null, tried }
  }

  const readBalance = async () => {
    const r = await tryBalance({ baseUrl, apiKey, adminToken, kind }).catch((e) => ({ ok: false, reason: e?.message || String(e) }))
    const value = Number(r?.remaining ?? r?.quota ?? r?.balance)
    return { ok: Boolean(r?.ok) && Number.isFinite(value), value, raw: r }
  }

  for (const cand of list) {
    const before = await readBalance()
    if (!before.ok) {
      return { ok: false, unit: null, raw: null, confidence: 'none', reason: '读不到余额（站点没给余额接口，或 Key 无权查看），无法实测', model: cand.model, usage: null, delta: null, expected: null, tried }
    }

    let chat = null
    try {
      chat = await chatOnce({ baseUrl, apiKey, model: cand.model, prompt: PROBE_PROMPT, maxTokens: 1, timeoutMs })
    } catch (error) {
      tried.push({ model: cand.model, error: error?.message || String(error) })
      continue
    }

    const after = await readBalance()
    if (!after.ok) {
      tried.push({ model: cand.model, error: '发完请求后读不到余额' })
      continue
    }

    const delta = Number((before.value - after.value).toFixed(8))
    const usage = chat?.usage || null
    const promptTokens = Number(usage?.prompt_tokens)
    const completionTokens = Number(usage?.completion_tokens)
    if (!Number.isFinite(promptTokens) || !Number.isFinite(completionTokens)) {
      tried.push({ model: cand.model, error: '上游没返回 usage，无法核算' })
      continue
    }
    if (!(delta > 0)) {
      tried.push({ model: cand.model, delta, error: '余额没变（免费站或延迟扣费）' })
      continue
    }

    // 峰段：站点按峰值价扣；用哪个价算，取「更接近 1 或 fx」的那个作为读数假设，
    // 两个假设都记下来，避免用错价格把倍数算成 2 倍或一半。
    const peakIn = Number.isFinite(Number(cand.offPeakIn)) && Number(cand.offPeakIn) > 0 ? Number(cand.offPeakIn) : null
    const peakOut = Number.isFinite(Number(cand.offPeakOut)) && Number(cand.offPeakOut) > 0 ? Number(cand.offPeakOut) : null
    const hypotheses = []
    const baseCost = costAtUnitOne({ promptTokens, completionTokens, inPrice: cand.inPrice, outPrice: cand.outPrice })
    if (baseCost > 0) hypotheses.push({ priceKind: 'in', cost: baseCost })
    if (peakIn && peakOut && (peakIn !== cand.inPrice || peakOut !== cand.outPrice)) {
      const peakCost = costAtUnitOne({ promptTokens, completionTokens, inPrice: peakIn * 2, outPrice: peakOut * 2 })
      if (peakCost > 0) hypotheses.push({ priceKind: 'peak-x2', cost: peakCost })
    }

    let best = null
    for (const h of hypotheses) {
      const raw = delta / h.cost
      const cls = classifyUnit(raw, fx)
      const score = cls.confidence === 'high' ? 0 : cls.confidence === 'low' ? 1 : 2
      if (!best || score < best.score) best = { ...cls, raw: round(raw, 4), cost: round(h.cost, 8), priceKind: h.priceKind, score }
    }

    tried.push({ model: cand.model, delta, usage: { promptTokens, completionTokens }, ...best })

    if (best && best.confidence !== 'none') {
      return {
        ok: true,
        unit: best.unit,
        raw: best.raw,
        confidence: best.confidence,
        reason: best.reason,
        model: cand.model,
        usage: { promptTokens, completionTokens },
        delta,
        expected: best.cost,
        priceKind: best.priceKind,
        tried,
      }
    }
  }

  return {
    ok: false,
    unit: null,
    raw: null,
    confidence: 'none',
    reason: tried.length ? `试了 ${tried.length} 个模型都没测出来：${tried.map((t) => t.error || `倍数 ${t.raw}`).join('；')}` : '没有可用模型',
    model: tried[0]?.model || null,
    usage: null,
    delta: null,
    expected: null,
    tried,
  }
}
