/**
 * 一条供给的「报价」：单价是事实，倍率是它的投影。
 *
 * 以前的顺序是反的——站点给一个分组倍率（`rate_multiplier`），本地先把它抄下来
 * 当配置，再乘原价算钱；站点一改分组名或改倍率，本地就整站失真（实测：INAI 的
 * Key 还挂在旧名「DS 0.09x 特惠」上，倍率取不到，价格直接退回原价；凌风更是
 * 按 0.03 的分组卖 0.05 的价）。现在的口径更稳：
 *
 *     倍率 = 站点该分组该模型的实际单价 ÷ 网关基准价页的同档价
 *
 * 单价只有站点能决定，倍率只是「这个价相对基准打了多少折」。这样分组名怎么改、
 * 站点怎么拆 base/rate 都不影响结果，而且「倍率」这个数天然可跨站比较。
 *
 * 三件事必须一起处理，否则算出来的倍率是错的：
 *   1. 币种：站点报 CNY、基准价可能是 USD，先按 fx 换成同一币种再除（以前直接除）。
 *   2. 峰谷：站点用 `time_pricing` 声明「某些时段 ×N」，标价是谷价；基准价也有
 *      峰/谷两档。必须同档相除（峰÷峰、谷÷谷），拿谷价去除峰价会凭空多出一倍。
 *   3. 缺基准：基准价页没有这个模型时不算倍率，标 `ratioIn=null`，别拿 1 顶替。
 */

// 直接取 fx.js 的字面量默认值，别 import pricing.js 的常量：
// pricing → inventory → quote 会成环（pricing.js:33 解释过同一件事）
import { ensureFx, FX_DEFAULT_CNY } from './fx.js'

function num(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n : null
}

function round(value, digits = 4) {
  if (!Number.isFinite(value)) return null
  const factor = 10 ** digits
  return Math.round(value * factor) / factor
}

/** 汇率：CNY per USD（fx 模块是唯一真源，settings.fxUsdCny 只是兼容镜像）。 */
export function fxOf(settings = {}) {
  return Number(ensureFx(settings).rates.CNY) || FX_DEFAULT_CNY
}

/** 把某币种的单价折成 USD，用于跨币种比较。 */
export function toUsd(value, currency, fx) {
  const n = num(value)
  if (n === null) return null
  const rate = num(fx) ?? FX_DEFAULT_CNY
  return String(currency || 'CNY').toUpperCase() === 'CNY' ? n / rate : n
}

/**
 * 从「站点实际单价 + 基准价」推出落库价格与倍率。
 *
 * @param {object} input
 * @param {number|null} input.siteIn    站点该分组该模型的实际输入单价（已含站点分组倍率）
 * @param {number|null} input.siteOut   实际输出单价
 * @param {string} [input.siteCurrency] 站点报价币种（CNY/USD）
 * @param {object|null} input.bench     基准价页的那一条 `{in,out,offPeakIn,offPeakOut,currency}`
 * @param {number|null} [input.peakMultiplier] 站点声明的高峰倍率（time_pricing 的 maxMultiplier）
 * @param {number|null} [input.fx]      CNY per USD
 */
export function deriveQuote({
  siteIn = null,
  siteOut = null,
  siteCurrency = 'CNY',
  bench = null,
  peakMultiplier = null,
  fx = null,
} = {}) {
  const peakMult = num(peakMultiplier)
  const hasPeak = peakMult !== null && peakMult > 1
  const currency = String(siteCurrency || 'CNY').toUpperCase()
  const rate = num(fx) ?? FX_DEFAULT_CNY

  const offIn = num(siteIn)
  const offOut = num(siteOut)
  const peakIn = offIn === null ? null : round(offIn * (hasPeak ? peakMult : 1), 4)
  const peakOut = offOut === null ? null : round(offOut * (hasPeak ? peakMult : 1), 4)

  const benchIn = num(bench?.in)
  const benchOut = num(bench?.out)
  const benchCurrency = bench?.currency ? String(bench.currency).toUpperCase() : null

  // 同档相除：inPrice 是峰价，就配基准价的峰价。峰谷两档的比值本来就一致，
  // 所以倍率不会因为「现在是几点」而漂移。
  const usdIn = toUsd(peakIn, currency, rate)
  const usdOut = toUsd(peakOut, currency, rate)
  const benchUsdIn = toUsd(benchIn, benchCurrency ?? currency, rate)
  const benchUsdOut = toUsd(benchOut, benchCurrency ?? currency, rate)
  const ratioIn = usdIn !== null && benchUsdIn !== null ? round(usdIn / benchUsdIn) : null
  const ratioOut = usdOut !== null && benchUsdOut !== null ? round(usdOut / benchUsdOut) : null

  return {
    // 落库的成交价：inPrice 一律按峰价存，谷价单列（resolveOfferPrice 一直这么读）
    inPrice: peakIn,
    outPrice: peakOut,
    offPeakIn: hasPeak ? round(offIn, 4) : null,
    offPeakOut: hasPeak ? round(offOut, 4) : null,
    peakBasis: hasPeak ? 'offpeak' : null,
    peakBasisSource: hasPeak ? 'site-time' : null,
    peakFactor: hasPeak ? round(peakMult) : 1,
    ratioIn,
    ratioOut,
    ratio: ratioIn,
    benchIn,
    benchOut,
    benchCurrency,
    currency,
    peakMultiplier: hasPeak ? round(peakMult) : null,
  }
}

/**
 * 从「已落价的供给 + 基准价」反推倍率，给没有 ratioIn 的老数据兜底用。
 *
 * 只读 offer 上已有的字段，不改库：单价在 offer 里（inPrice/outPrice），
 * 基准价在 benchmarks 里。老数据是「站点单价」已经落好的，缺的只是这个派生字段，
 * 所以重算一次就能让界面统一，不必逼用户把所有站重新同步一遍。
 *
 * 口径必须和 deriveQuote 一模一样：**峰档对峰档**（offer.inPrice 按约定存的就是峰价）。
 * 拿谷价去比基准峰价会算出两倍的倍率，同一个站就会在面板和站点卡上显示两个数。
 */
export function ratioFromOffer(offer, bench, fx) {
  if (!offer || !bench) return null
  const currency = offer.currency || 'CNY'
  const benchCurrency = bench.currency || 'CNY'
  const usdIn = toUsd(Number(offer.inPrice), currency, fx)
  const usdOut = toUsd(Number(offer.outPrice), currency, fx)
  const benchUsdIn = toUsd(Number(bench.in), benchCurrency, fx)
  const benchUsdOut = toUsd(Number(bench.out), benchCurrency, fx)
  if (!(usdIn > 0) || !(benchUsdIn > 0)) return null
  const ratioIn = Math.round((usdIn / benchUsdIn) * 1e6) / 1e6
  const ratioOut = usdOut > 0 && benchUsdOut > 0 ? Math.round((usdOut / benchUsdOut) * 1e6) / 1e6 : null
  return ratioIn > 0 ? { ratioIn, ratioOut } : null
}

/**
 * 一组倍率取中位数。分组里各模型的倍率常常不是同一个数（站点自己就标不一致），
 * 用中位数代表「这一档大概是几折」，比平均数抗离群值。
 * 必须在两处共用同一份：分组列表（/groups）和价目表（/price-list），
 * 否则同一个分组会在两个地方显示两个不同的「算出倍率」。
 */
export function median(values) {
  const nums = (values || []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  if (!nums.length) return null
  const mid = Math.floor(nums.length / 2)
  const value = nums.length % 2 ? nums[mid] : (nums[mid - 1] + nums[mid]) / 2
  return Math.round(value * 10000) / 10000
}

/** 面板用：倍率是怎么来的，一句话说清（少一个数字就少一堆猜）。 */
export function describeQuote(quote) {
  if (!quote) return ''
  if (quote.ratioIn === null || quote.ratioIn === undefined) return '缺基准价，不算倍率'
  const parts = [`单价 ÷ 基准价 = ×${quote.ratioIn}`]
  if (quote.peakMultiplier) parts.push(`峰时 ×${quote.peakMultiplier}`)
  if (quote.benchCurrency && quote.currency && quote.benchCurrency !== quote.currency) {
    parts.push(`${quote.currency}→${quote.benchCurrency} 已折汇`)
  }
  return parts.join(' · ')
}
