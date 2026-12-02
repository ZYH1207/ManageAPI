/**
 * 免费池的共用工具：判定、拆分、模型名前缀。
 *
 * 三条硬边界（见 docs/free-api-plan.md）：
 *   1. 免费供给在**数据入口**被切断，不靠渲染层过滤
 *   2. 免费池耗尽就报错，回落付费必须显式开开关
 *   3. 免费模型的可信门槛不低于付费模型
 *
 * 这里只做「判定与切分」，不含排序与配额——那是 rank-free.js 的事。
 */
import { resolveOfferPrice } from './pricing.js'

/** 网关里表示「走免费池」的模型名前缀 */
export const FREE_PREFIX = 'free/'

/** 免费池的专用入口前缀（`/free/v1/...`） */
export const FREE_BASE_PATH = '/free'

/**
 * 判断一条供给是不是免费的。
 *
 * 判据是**解析后的实际价 === 0**，不是原价 0：
 *   - 实际价 = 原价 × 分组倍率，倍率为 0 时原价不为 0 但实际免费
 *   - 反过来有些站把原价写成 0.000001，那不是免费，不能设容差放进来
 */
export function isFreeOffer(offer, benchmarks = {}) {
  if (!offer) return false

  // 按次计费（priceUnit='per_call'）：inPrice 即每次请求的价格，倍率与基准价
  // 都不参与换算——每次 0 元就是免费
  if (offer.priceUnit === 'per_call') {
    return Number(offer.inPrice) === 0
  }

  // 倍率为 0：pricing.js 的 resolveOfferPrice 要求 ratio > 0 才走倍率换算，
  // 0 会回落到手填价，所以这里单独识别一次。
  //
  // 注意：不能直接 Number(offer.ratio)——null 会被转成 0，把「没设倍率」误判成「倍率 0」，
  // 结果所有手填价的供给都被算成免费。
  const rawRatio = offer.ratio
  const hasRatio = rawRatio !== null && rawRatio !== undefined && rawRatio !== ''
  const ratio = hasRatio ? Number(rawRatio) : NaN
  const key = offer.benchmarkKey || offer.modelKey || offer.upstreamName
  if (Number.isFinite(ratio) && ratio === 0 && benchmarks[key]) return true

  const price = resolveOfferPrice(offer, benchmarks)
  return price.inPrice === 0 && price.outPrice === 0
}

/**
 * 把供给按付费/免费拆开。比价与决策只用 paid，免费池只用 free。
 * @returns {{paid:Array, free:Array}}
 */
export function splitOffers(offers, benchmarks = {}) {
  const paid = []
  const free = []
  for (const offer of offers || []) {
    if (isFreeOffer(offer, benchmarks)) free.push(offer)
    else paid.push(offer)
  }
  return { paid, free }
}

/**
 * 价目表里的一条模型，是不是「真零元」。
 *
 * 只认站点自己报的原价为 0：原价 0 乘任何倍率还是 0，所以这种模型在该分组里
 * 无论怎么调价都免费。**不能**用解析后价格去反推——那需要倍率与基准价，
 * 而同步阶段拿到的只有原价；也不设容差，0.000001 那种「看着像免费」的不算。
 */
export function isZeroPriceEntry(entry) {
  if (!entry) return false
  const mode = entry.billingMode || 'token'
  const zero = (value) => value !== null && value !== undefined && Number(value) === 0
  if (mode === 'per_call') return zero(entry.callPrice)
  if (mode !== 'token') return false
  return zero(entry.inPrice) && zero(entry.outPrice)
}

/**
 * 从「分组 × 模型」的价目表里挑出所有真零元的模型，按分组归拢。
 *
 * 用来在同步时把免费模型补进台账：很多中转站的 `/v1/models` 对免费分组返回空
 * （或干脆只列付费模型），价目表是唯一能看到「这组里到底有哪些免费模型」的地方。
 *
 * @param {Array<{name:string, group:string, inPrice:number|null, outPrice:number|null, callPrice?:number|null, billingMode?:string}>} byGroup
 * @returns {Map<string, Array<{name:string, billingMode:string, callPrice:number|null}>>}
 */
export function zeroPriceModelsByGroup(byGroup = []) {
  const out = new Map()
  for (const entry of byGroup || []) {
    const group = entry?.group ? String(entry.group) : ''
    const name = entry?.name ? String(entry.name).trim() : ''
    if (!group || !name) continue
    if (!isZeroPriceEntry(entry)) continue
    if (!out.has(group)) out.set(group, [])
    const list = out.get(group)
    // 同一分组里同名模型出现两遍（站点自己的价目表列重了）：留一条就够
    if (list.some((m) => m.name === name)) continue
    list.push({ name, billingMode: entry.billingMode || 'token', callPrice: entry.callPrice ?? null })
  }
  return out
}

/**
 * 解析客户端传来的模型名。
 *   'free/deepseek-v4.1-flash' → { isFree: true,  model: 'deepseek-v4.1-flash' }
 *   'deepseek-v4.1-flash'      → { isFree: false, model: 'deepseek-v4.1-flash' }
 */
export function parseFreeModel(name) {
  const raw = String(name ?? '').trim()
  if (raw.toLowerCase().startsWith(FREE_PREFIX)) {
    return { isFree: true, model: raw.slice(FREE_PREFIX.length).trim() }
  }
  return { isFree: false, model: raw }
}

/**
 * 一个请求最终走哪个池。
 *
 *   isFree = 模型名带 free/ 前缀 || 入口路径是 /free/v1
 *
 * 前缀只能把请求「升级」到免费池，不能降级回付费——所以不存在歧义。
 */
export function resolvePool({ pathname = '', model = '' } = {}) {
  const byPath = String(pathname).startsWith(`${FREE_BASE_PATH}/`)
  const parsed = parseFreeModel(model)
  return { isFree: byPath || parsed.isFree, model: parsed.model }
}
