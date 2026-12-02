/**
 * 峰谷时段 + 折算的回归测试（重写于 2026-11-30，UTF-8）。
 *
 * 口径（与官方一致，全站统一）：
 *   峰段 = 工作日 09:00-12:00、14:00-18:00（北京时间）
 *   其余时间（12-14、18-次日 09、整个周末）都按谷价
 *
 * 时区不跟机器走：判定必须用 UTC+8 固定偏移。
 *
 * 折算口径（2026-11-30 与用户对齐）：
 *   只有「站点确实按谷价挂」时才出第二档谷价（basis='offpeak'）；
 *   按峰价挂（basis='peak'）= 一个价，不再凭空折一个谷价出来。
 */
import {
  PEAK_WINDOWS,
  PEAK_SCHEDULE_NOTE,
  beijingClock,
  isPeakAt,
  peakStateAt,
  peakClockLabel,
  offPeakRatioOf,
} from '../core/peak.js'
import { resolveOfferPrice } from '../core/pricing.js'

let pass = 0
const fails = []
function ok(name, cond, extra = '') {
  if (cond) pass += 1
  else fails.push(name + (extra ? `  — ${extra}` : ''))
}

/** 找一个「北京时间的星期一」做基准日 */
function mondayAt(beijingHour, beijingMinute = 0) {
  const probe = new Date(Date.UTC(2026, 11, 1, 0, 0))
  for (let i = 0; i < 7; i += 1) {
    if (beijingClock(probe).day === 1) {
      const [y, m, d] = probe.toISOString().slice(0, 10).split('-').map(Number)
      return new Date(Date.UTC(y, m - 1, d, beijingHour - 8, beijingMinute))
    }
    probe.setUTCDate(probe.getUTCDate() + 1)
  }
  throw new Error('找不到星期一')
}

// ---- 1. 峰段边界
const bounds = [
  ['08:59', false],
  ['09:00', true],
  ['11:59', true],
  ['12:00', false],
  ['13:59', false],
  ['14:00', true],
  ['17:59', true],
  ['18:00', false],
]
for (const [hhmm, expected] of bounds) {
  const [h, m] = hhmm.split(':').map(Number)
  ok(`工作日 ${hhmm} → ${expected ? '峰' : '谷'}`, isPeakAt(mondayAt(h, m)) === expected)
}

// ---- 2. 周末全谷
const saturday = new Date(mondayAt(10).getTime() + 5 * 86400000)
const sunday = new Date(mondayAt(10).getTime() + 6 * 86400000)
ok('周六 10:00 是谷段', peakStateAt(saturday) === 'offpeak', peakStateAt(saturday))
ok('周日 15:00 是谷段', peakStateAt(new Date(sunday.getTime() + 5 * 3600000)) === 'offpeak')

// ---- 3. 北京时间 = UTC+8，与机器时区无关
ok('UTC 01:00 = 北京 09:00 峰段', isPeakAt(new Date(Date.UTC(2026, 11, 7, 1, 0))) === true)
ok('beijingClock 的分钟数正确', beijingClock(new Date(Date.UTC(2026, 11, 7, 1, 0))).minutes === 9 * 60)
ok('peakClockLabel 补零', /^\d{2}:\d{2}$/.test(peakClockLabel(new Date(Date.UTC(2026, 11, 7, 1, 5)))))

// ---- 4. 跨零点窗口
const overnight = [{ days: [1, 2, 3, 4, 5, 6, 0], from: '22:00', to: '02:00' }]
ok('跨零点窗口 23:00 命中', isPeakAt(mondayAt(23, 0), overnight) === true)
ok('跨零点窗口 01:00 命中', isPeakAt(mondayAt(1, 0), overnight) === true)
ok('跨零点窗口 12:00 不命中', isPeakAt(mondayAt(12, 0), overnight) === false)

// ---- 5. 谷/峰比
const bench = { m1: { in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'CNY' } }
ok('谷/峰比 0.5', Math.abs(offPeakRatioOf(bench.m1) - 0.5) < 1e-9)
ok('无谷价 → null', offPeakRatioOf({ in: 2, out: 8 }) === null)

// ---- 6. 手填价一律按峰价存：谷价 = 峰价 × 基准价谷/峰比（官方 0.5）
const off = resolveOfferPrice(
  {
    pricingMode: 'manual',
    inPrice: 0.09,
    outPrice: 0.36,
    ratio: 0.09,
    siteRatio: 0.09,
    siteBaseIn: 1,
    siteBaseOut: 4,
    currency: 'CNY',
    benchmarkKey: 'm1',
  },
  bench,
)
ok('谷价挂：峰价原样保留 0.09', Math.abs(off.inPrice - 0.09) < 1e-9, JSON.stringify(off))
ok('谷价挂：谷价自动折半 0.045', Math.abs(off.offPeakInPrice - 0.045) < 1e-9)
ok('谷价挂：系数恒为 1（不再翻倍）', off.peakFactor === 1, String(off.peakFactor))

// ---- 7. 按峰价挂（peak）：只一个价
const peak = resolveOfferPrice(
  {
    pricingMode: 'manual',
    inPrice: 0.18,
    outPrice: 0.72,
    ratio: 0.09,
    siteRatio: 0.09,
    siteBaseIn: 2,
    siteBaseOut: 8,
    currency: 'CNY',
    benchmarkKey: 'm1',
  },
  bench,
)
ok('峰价挂：不出谷价（站点按单档卖）', peak.offPeakInPrice === null, JSON.stringify(peak))
ok('峰价挂：系数 1', (peak.peakFactor || 1) === 1)

// ---- 8. 纯倍率行（没有站点原价）：不臆测峰谷
const ratioRow = resolveOfferPrice({ pricingMode: 'ratio', ratio: 0.5, benchmarkKey: 'm1' }, bench)
ok('纯倍率行：单档', ratioRow.offPeakInPrice === null, JSON.stringify(ratioRow))
ok('纯倍率行：basis none', ratioRow.peakBasis === 'none', ratioRow.peakBasis)

// ---- 9. 显式声明 peak 且站点真的给了谷价：以显式为准
const explicit = resolveOfferPrice(
  {
    pricingMode: 'manual',
    inPrice: 2,
    outPrice: 8,
    offPeakIn: 0.3,
    offPeakOut: 0.9,
    currency: 'CNY',
    benchmarkKey: 'm1',
  },
  bench,
)
ok('显式谷价优先', explicit.offPeakInPrice === 0.3 && explicit.offPeakOutPrice === 0.9, JSON.stringify(explicit))

// ---- 10. 基准价没有谷价：不编
const noOff = resolveOfferPrice(
  { pricingMode: 'manual', inPrice: 2, outPrice: 8, currency: 'CNY', benchmarkKey: 'm2' },
  { m2: { in: 2, out: 8, currency: 'CNY' } },
)
ok('无谷价基准：单档', noOff.offPeakInPrice === null && (noOff.peakFactor || 1) === 1)

// ---- 11. 文案与窗口
ok('说明文案含工作日与周末', PEAK_SCHEDULE_NOTE.includes('工作日') && PEAK_SCHEDULE_NOTE.includes('周末'), PEAK_SCHEDULE_NOTE)
ok('两个峰段窗口', PEAK_WINDOWS.length === 2, String(PEAK_WINDOWS.length))
ok(
  '窗口覆盖 09-12 与 14-18',
  PEAK_WINDOWS[0].from === '09:00' && PEAK_WINDOWS[0].to === '12:00' && PEAK_WINDOWS[1].from === '14:00' && PEAK_WINDOWS[1].to === '18:00',
)

if (fails.length) {
  console.log(`✗ ${fails.length} 项失败 / 共 ${pass + fails.length} 项`)
  for (const f of fails) console.log('  - ' + f)
  process.exit(1)
}
console.log(`✓ 峰谷全部通过（${pass} 项）`)
