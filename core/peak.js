/**
 * 峰谷时段（DeepSeek 官方口径，全站通用）。
 *
 * 站点这边的事实是：**峰谷只体现在「模型基价」上**——一个模型要么只有一个价
 * （不分峰谷），要么有峰/谷两套基价；分组倍率对两套价同样相乘，不额外抠时段。
 * 所以这里只回答一个问题：**此刻算峰还是算谷**。
 *
 * 官方说法（core/model-prices.js 里也抄了一句）：
 *   空闲时段 = 工作日 12:00-14:00、18:00-次日 09:00，以及整个周末，价格减半。
 * 反过来就是峰段：工作日 09:00-12:00、14:00-18:00。
 *
 * 时区固定按北京时（官方口径），不跟机器时区走——换个时区的机器上算出
 * 不同结论会让同一份数据自相矛盾。这里用 UTC+8 的固定偏移换算。
 */

/** 北京时间相对 UTC 的偏移（小时）。官方只按北京时间定义，不做夏令时。 */
const BEIJING_OFFSET_HOURS = 8

/** 峰段窗口：工作日（周一=1 … 周五=5）的 09:00-12:00 与 14:00-18:00。 */
export const PEAK_WINDOWS = [
  { days: [1, 2, 3, 4, 5], from: '09:00', to: '12:00' },
  { days: [1, 2, 3, 4, 5], from: '14:00', to: '18:00' },
]

/** 人话版时段说明，界面直接用（英文由 i18n 翻）。 */
export const PEAK_SCHEDULE_NOTE = '峰段：工作日 09-12、14-18；其余时段与周末按谷价'

/** 把 "HH:MM" 拆成分。 */
function minutesOf(hhmm) {
  const [h, m] = String(hhmm).split(':')
  return Number(h) * 60 + Number(m)
}

/**
 * 把任意时刻换算成「北京时间」的星期与分钟数。
 * @param {Date} at
 * @returns {{day:number, minutes:number}} day: 0=周日 … 6=周六
 */
export function beijingClock(at = new Date()) {
  const shifted = new Date(at.getTime() + BEIJING_OFFSET_HOURS * 3600 * 1000)
  return { day: shifted.getUTCDay(), minutes: shifted.getUTCHours() * 60 + shifted.getUTCMinutes() }
}

/**
 * 此刻是否落在峰段。
 * @param {Date} at
 * @param {Array<{days:number[],from:string,to:string}>} windows
 */
export function isPeakAt(at = new Date(), windows = PEAK_WINDOWS) {
  const { day, minutes } = beijingClock(at)
  return windows.some((w) => {
    if (!Array.isArray(w.days) || !w.days.includes(day)) return false
    const from = minutesOf(w.from)
    const to = minutesOf(w.to)
    // 跨零点窗口（如 22:00-06:00）拆成两段判断
    if (to <= from) return minutes >= from || minutes < to
    return minutes >= from && minutes < to
  })
}

/**
 * 'peak' | 'offpeak'：给界面和路由用的两态结论。
 */
export function peakStateAt(at = new Date(), windows = PEAK_WINDOWS) {
  return isPeakAt(at, windows) ? 'peak' : 'offpeak'
}

/**
 * 北京时间的 "HH:MM"，给界面写「当前 16:30 处于峰段」用。
 * 不跟机器时区走，和上面几处判断保持一致。
 */
export function peakClockLabel(at = new Date()) {
  const { minutes } = beijingClock(at)
  const h = Math.floor(minutes / 60)
  const m = minutes % 60
  return `${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}`
}

/**
 * 一个基准价条目的谷/峰比（谷价 ÷ 峰价）。
 * 没有谷价（不分峰谷的模型）返回 null——调用方据此判断「这个模型要不要区分时段」。
 *
 * @param {{in?:number|null,out?:number|null,offPeakIn?:number|null,offPeakOut?:number|null}} entry
 * @returns {number|null} 0<r<=1
 */
/** 供给侧峰谷口径的合法值（存 offer.peakBasis）。
 *  auto  = 交给 peakBasisOf 按证据判断（默认）
 *  none  = 该站根本不分峰谷，标价就是唯一价
 *  peak  = 标价是峰段价，谷段要乘「谷/峰比」
 *  offpeak = 标价本身就是谷段价（站点挂的是便宜价），峰段要除回去
 */
export const PEAK_BASES = ['auto', 'none', 'peak', 'offpeak']

/** 站点报价常四舍五入，比值差 3% 以内算命中 */
const BASIS_EPS = 0.03

function nearRatio(a, b) {
  const x = Number(a)
  const y = Number(b)
  if (!Number.isFinite(x) || !Number.isFinite(y) || y <= 0) return false
  return Math.abs(x / y - 1) <= BASIS_EPS
}

/**
 * 判断一条供给的标价到底是峰价、谷价，还是不分峰谷。
 *
 * 为什么不能只看「基准价有没有谷价」：那是**模型**的属性，不是**供给**的属性。
 * 有的站把便宜价（= 官方谷价）直接当标价挂出来，有的站只挂峰价并且压根不做
 * 峰谷计费；同一模型在不同站可以是三种口径。以前一律按基准价折算是错的。
 *
 * 证据只有两条，够用且可解释：
 *   1. 手动填过 peakBasis → 以人为准（同步不会覆盖）；
 *   2. 站点的原始基价（siteBaseIn/Out）恰好等于官方谷价对 → 标价是谷价；
 *      恰好等于官方峰价对 → 只是「按官方价卖」，不能据此认定它分峰谷，判 none。
 * 判断不出来就 none：宁可少显示一行，也不要编一个谷价出来。
 *
 * @param {{peakBasis?:string, siteBaseIn?:number, siteBaseOut?:number, priceUnit?:string}} offer
 * @param {{in?:number,out?:number,offPeakIn?:number,offPeakOut?:number}} base 基准价条目
 * @returns {{basis:'none'|'peak'|'offpeak', source:'manual'|'auto'}}
 */
export function peakBasisOf(offer = {}, base = null) {
  const declared = String(offer.peakBasis || 'auto')
  // 只有「用户亲手按过」才算人工断言（peakBasisSource='manual'）。
  // 同步自己算出来又写回 offer.peakBasis 的值（source='auto'，或早期没有 source 的
  // 旧数据）必须每轮重算：以前这里见到 none/peak/offpeak 就当人工断言直接返回，
  // 于是第一次同步写完就永久锁死，站点改价/改峰谷时段/改分组都再也带不动它，
  // 库里的 34 条 none + 5 条 peak 全是这么冻上的。
  const asserted = offer.peakBasisSource === 'manual'
  if (asserted && (declared === 'none' || declared === 'peak' || declared === 'offpeak')) {
    return { basis: declared, source: 'manual', evidence: 'manual' }
  }
  // 注意：不能信站点的 peak_rate_enabled 声明。Fox 的 /api/v1/channels/available
  // 对全部分组都返回 peak_rate_enabled=false，但它的价格页明写「官方高峰时段
  // 09:00-12:00、14:00-18:00，价格 ×2，此处为空闲时段价格」——元数据和页面互相矛盾，
  // 页面（= 真实扣费）才是准的，所以这里只按原价与官方两档价比对，不看声明。
  // 按次计费的供给没有峰谷概念
  if (offer.priceUnit === 'per_call') return { basis: 'none', source: 'auto', evidence: 'per-call' }
  const siteIn = Number(offer.siteBaseIn)
  const siteOut = Number(offer.siteBaseOut)
  const offIn = Number(base?.offPeakIn)
  const offOut = Number(base?.offPeakOut)
  const peakIn = Number(base?.in)
  const peakOut = Number(base?.out)
  const hasOff = Number.isFinite(offIn) && offIn > 0 && Number.isFinite(offOut) && offOut > 0
  // 连基准价条目都没拿到（参考库缺这一条、或老调用点没传）：这是「判不了」，
  // 不能报成「这个模型不分峰谷」——后者会让界面把它当成单档价算进比较。
  if (!Number.isFinite(peakIn) || peakIn <= 0) {
    return { basis: 'none', source: 'auto', evidence: 'unknown' }
  }
  // 有基准价、但官方没有谷价 → 这个模型本来就不分峰谷，单档就是对的，不是「判不了」
  if (!hasOff) return { basis: 'none', source: 'auto', evidence: 'no-offpeak' }
  if (!Number.isFinite(siteIn) || !Number.isFinite(siteOut)) {
    return { basis: 'none', source: 'auto', evidence: 'unknown' }
  }
  // 站点常把「原价」也乘过倍率再贴出来：两种口径都比一遍，
  // 否则会把「原价×倍率」误判成自定义基价，峰价还原就失效了。
  const ratio = Number(offer.siteRatio ?? offer.ratio)
  const ratioOk = Number.isFinite(ratio) && ratio > 0 && ratio !== 1
  const matches = (a, b) => nearRatio(a, b)
  if (matches(siteIn, offIn) && matches(siteOut, offOut)) {
    return { basis: 'offpeak', source: 'auto', evidence: 'site-offpeak' }
  }
  if (
    ratioOk &&
    matches(siteIn / ratio, offIn) &&
    matches(siteOut / ratio, offOut)
  ) {
    return { basis: 'offpeak', source: 'auto', evidence: 'site-offpeak-scaled' }
  }
  if (Number.isFinite(peakIn) && peakIn > 0 && matches(siteIn, peakIn) && matches(siteOut, peakOut)) {
    return { basis: 'peak', source: 'auto', evidence: 'site-peak' }
  }
  return { basis: 'none', source: 'auto', evidence: 'custom-base' }
}

/**
 * 折算系数：站点标价是谷价时，等价倍率 = 站点倍率 × 2（准确说是 ÷ 谷/峰比）。
 * 库里**不改** `siteRatio`（那是站点账面值），只在算价时乘这个系数，
 * 这样站点改回峰价基价时，下次同步重算就自动回到 1。
 *
 * @returns {number} >=1
 */
export function peakFactorOf(offer = {}, base = null, basisInfo = null) {
  const info = basisInfo || peakBasisOf(offer, base)
  if (info.basis !== 'offpeak') return 1
  const r = offPeakRatioOf(base)
  if (!r || !Number.isFinite(r) || r <= 0 || r >= 1) return 1
  // 保留三位，别把 0.18 折成 0.17999999999999997 这种
  return Math.round((1 / r) * 1000) / 1000
}

export function offPeakRatioOf(entry) {
  if (!entry) return null
  const peakIn = Number(entry.in)
  const offIn = Number(entry.offPeakIn)
  if (Number.isFinite(peakIn) && peakIn > 0 && Number.isFinite(offIn) && offIn > 0) {
    return offIn / peakIn
  }
  const peakOut = Number(entry.out)
  const offOut = Number(entry.offPeakOut)
  if (Number.isFinite(peakOut) && peakOut > 0 && Number.isFinite(offOut) && offOut > 0) {
    return offOut / peakOut
  }
  return null
}
