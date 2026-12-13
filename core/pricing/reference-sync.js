/**
 * 官方参考价自动同步（OpenRouter）。
 *
 * 内置表（model-prices.js）是静态快照，新模型出来后不会自己长。这里提供一个
 * 「点一下就去拉最新价」的入口：只写**当前站内出现过的模型**，而且**只补空缺**。
 * 已有条目一律不动——内置表里的国内模型是官方人民币价，OpenRouter 只有美元价，
 * 覆盖会把 CNY 9/27 改成 RUSD 0.89/1.5，币种口径直接换掉；手填与站内导入更不能碰。
 *
 * 币种：OpenRouter 报的是真实美元（不是站内 1:1 的 USD），写入时统一标
 * `RUSD`（R.Dollar），由 officialCost 按真实汇率折算。标成 USD 会少乘汇率。
 *
 * 数据源：https://openrouter.ai/api/v1/models —— 公开接口，无需密钥。
 * 单价单位是「每 token 美元」，这里 ×1e6 换成基准价表使用的「每百万 token」。
 */
import * as bench from '../probe/benchmark.js'
import { canonicalName } from './model-prices.js'

export const OPENROUTER_MODELS_URL = 'https://openrouter.ai/api/v1/models'

/** 每 token 美元 → 每百万 token，收敛浮点尾巴 */
function perMtok(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) return null
  return Math.round(n * 1e6 * 1e6) / 1e6
}

/**
 * 解析 OpenRouter 模型列表为 canonicalName → {in,out,id,name}。
 *
 * 排除：
 *   - 任何冒号变体（`:free`、`:batch`、`:extended` 等）：批次价/免费版不是标准官方价；
 *   - 「输入输出都 0」的条目：不是可参照的官方价；
 *   - 图片/视频输出模型：量纲是 /次 或 /张，塞进每百万 token 表会算错；
 *   - 只有按次价、没有 token 价的条目。
 * 同一 canonical 名有多条（不同上下文档位/聚合商）时取「入+出」最低的一条，
 * 这是保守口径：宁可把官方成本估低一点，也不拿最贵的那档吓人。
 */
export function priceMapFromOpenRouter(list) {
  const map = new Map()
  for (const model of Array.isArray(list) ? list : []) {
    if (!model || !model.id) continue
    const id = String(model.id)
    if (id.includes(':')) continue
    const pricing = model.pricing || {}
    const inPrice = perMtok(pricing.prompt)
    const outPrice = perMtok(pricing.completion)
    if (inPrice === null || outPrice === null) continue
    if (inPrice === 0 && outPrice === 0) continue
    const request = Number(pricing.request)
    if (inPrice === 0 && outPrice === 0 && Number.isFinite(request) && request > 0) continue
    const outputs = model.architecture?.output_modalities
    const modalities = Array.isArray(outputs) ? outputs : String(outputs || model.architecture?.modality || '').split(/[,+]/)
    if (modalities.some((m) => String(m).trim().toLowerCase() === 'image')) continue
    const key = canonicalName(id)
    if (!key) continue
    const entry = { in: inPrice, out: outPrice, id, name: model.name || id }
    const prev = map.get(key)
    if (!prev || entry.in + entry.out < prev.in + prev.out) map.set(key, entry)
  }
  return map
}

/**
 * 拉取并合并官方参考价。
 *
 * @param {string[]} candidateKeys 站内出现过的模型名（offer.modelKey / 已有基准价键）
 * @param {{fetchImpl?:Function, timeoutMs?:number, now?:Date}} [options]
 * @returns {Promise<{source:string, asOf:string, models:number, added:string[], skipped:string[]}>}
 */
export async function syncReferenceBenchmarks(candidateKeys, options = {}) {
  const fetchImpl = options.fetchImpl || fetch
  const timeoutMs = Number(options.timeoutMs) || 20000
  const now = options.now instanceof Date ? options.now : new Date()
  const res = await fetchImpl(OPENROUTER_MODELS_URL, {
    headers: { Accept: 'application/json', 'User-Agent': 'ManageAPI/reference-sync' },
    signal: AbortSignal.timeout(timeoutMs),
  })
  if (!res.ok) throw new Error(`OpenRouter 返回 HTTP ${res.status}`)
  let json
  try {
    json = await res.json()
  } catch {
    throw new Error('OpenRouter 返回的不是 JSON')
  }
  const prices = priceMapFromOpenRouter(json?.data)
  if (prices.size === 0) throw new Error('OpenRouter 没有返回可用的 token 价格')

  const keys = [...new Set((candidateKeys || []).map((key) => String(key || '').trim()).filter(Boolean))]
  const asOf = now.toISOString().slice(0, 10)
  const result = await bench.mutateBenchmarks((table) => {
    const added = []
    const skipped = []
    // 归一化后同一个模型只写一条：gpt-test 与 gpt-test-20260101 是同一模型的两种写法，
    // 基准价表里各写一条只会让界面重复、口径分叉
    const seen = new Set()
    for (const existingKey of Object.keys(table)) seen.add(canonicalName(existingKey))
    for (const key of keys) {
      const canon = canonicalName(key)
      const hit = prices.get(canon)
      if (!hit) {
        skipped.push(key)
        continue
      }
      // 只补空缺：已有条目（内置 CNY 官方价 / 手填 / 站内导入 / 以前同步过的）
      // 一律不动。覆盖会把国内官方人民币价换成 OpenRouter 美元价，币种口径就错了。
      if (table[key] || seen.has(canon)) {
        skipped.push(key)
        continue
      }
      table[key] = {
        display: key,
        in: hit.in,
        out: hit.out,
        // OpenRouter 没有分时段价
        offPeakIn: null,
        offPeakOut: null,
        // 真实美元：officialCost 会乘汇率；标成 USD 会被当成站内 1:1 美元
        currency: 'RUSD',
        source: `reference:openrouter · ${hit.id} · 同步于 ${asOf}`,
        updatedAt: now.toISOString(),
      }
      added.push(key)
      seen.add(canon)
    }
    return { added, skipped }
  })

  return { source: 'OpenRouter', asOf, models: prices.size, ...result }
}
