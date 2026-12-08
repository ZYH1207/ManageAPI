/**
 * 峰谷「口径识别」回归测试。
 *
 * 口径来源（2026-11-30 与用户对齐）：
 *   站点的 group 里虽然带 peak_rate_enabled，但线上 20 个站**全为 false**，
 *   所以只能靠「站点原始基价 vs 基准价的两档价」来推断：
 *     原价 == 峰价（2/8）      → 按峰价挂，flat，只一个价
 *     原价 == 谷价（1/4）      → 按谷价挂，真实倍率 = 站点倍率 × 2
 *     都不是                   → 自定义基价，不臆测峰谷
 *
 * 库里**不改** siteRatio，派生 peakFactor 参与算价。
 */
import { peakBasisOf, peakFactorOf, offPeakRatioOf } from '../core/peak.js'
import { resolveOfferPrice } from '../core/pricing.js'

let pass = 0
const fails = []
function ok(name, cond, extra = '') {
  if (cond) pass += 1
  else fails.push(name + (extra ? `  — ${extra}` : ''))
}

const bench = { 'deepseek-v4.1-flash': { in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'CNY' } }
const base = bench['deepseek-v4.1-flash']

ok('谷/峰比 = 0.5', Math.abs(offPeakRatioOf(base) - 0.5) < 1e-9, String(offPeakRatioOf(base)))

// 1. 按谷价挂（INAI：站点原价 1/4，倍率 0.09）
const inai = { siteBaseIn: 1, siteBaseOut: 4, siteRatio: 0.09 }
const inaiInfo = peakBasisOf(inai, base)
ok('INAI 识别为按谷价挂', inaiInfo.basis === 'offpeak', JSON.stringify(inaiInfo))
ok('证据为 site-offpeak', inaiInfo.evidence === 'site-offpeak', inaiInfo.evidence)
ok('INAI 折算系数 2', peakFactorOf(inai, base, inaiInfo) === 2, String(peakFactorOf(inai, base, inaiInfo)))

// 2. 站点把原价也乘过倍率（0.09×1=0.09）：两种口径都比，仍要认出来
const inaiScaled = { siteBaseIn: 0.09, siteBaseOut: 0.36, siteRatio: 0.09 }
const scaledInfo = peakBasisOf(inaiScaled, base)
ok('原价乘过倍率的也算按谷价挂', scaledInfo.basis === 'offpeak', JSON.stringify(scaledInfo))
ok('证据标 scaled', scaledInfo.evidence === 'site-offpeak-scaled', scaledInfo.evidence)

// 3. 按官方峰价挂（秋 2/8）：只有一个价，不能凭空造谷价
const qiu = { siteBaseIn: 2, siteBaseOut: 8, siteRatio: 0.065 }
const qiuInfo = peakBasisOf(qiu, base)
ok('秋 识别为按峰价挂', qiuInfo.basis === 'peak', JSON.stringify(qiuInfo))
ok('按峰价挂系数 1', peakFactorOf(qiu, base, qiuInfo) === 1, String(peakFactorOf(qiu, base, qiuInfo)))

// 4. 自定义基价（凌风 0.3/1.2）：不臆测
const lingfeng = { siteBaseIn: 0.3, siteBaseOut: 1.2, siteRatio: 0.05 }
const lingfengInfo = peakBasisOf(lingfeng, base)
ok('凌风 视为自定义基价', lingfengInfo.basis === 'none', JSON.stringify(lingfengInfo))
ok('自定义基价证据', lingfengInfo.evidence === 'custom-base', lingfengInfo.evidence)

// 5. 没有站点原价（纯倍率行）：unknown
const ratioOnly = { siteRatio: 0.1 }
ok('无原价 → unknown', peakBasisOf(ratioOnly, base).evidence === 'unknown')

// 6. 按次计费没有峰谷
ok('按次计费 → none', peakBasisOf({ priceUnit: 'per_call', siteBaseIn: 1, siteBaseOut: 4 }, base).basis === 'none')

// 7. 人工断言优先于自动识别（只认 peakBasisSource='manual' 的断言）
ok(
  '人工声明 none 优先',
  peakBasisOf({ ...inai, peakBasis: 'none', peakBasisSource: 'manual' }, base).basis === 'none',
)
ok(
  '人工声明 peak 优先',
  peakBasisOf({ ...inai, peakBasis: 'peak', peakBasisSource: 'manual' }, base).basis === 'peak',
)
// 同步自己写回的结论（source=auto / 旧数据没有 source）必须每轮重算，
// 否则第一次同步写完后站点改价再也带不动它（库里 34 条 none 曾这样冻死）
ok(
  '自动写回的 peakBasis 不被当成人工断言',
  peakBasisOf({ ...inai, peakBasis: 'none', peakBasisSource: 'auto' }, base).basis === 'offpeak',
)

// 8. 落价：库里存峰价，谷价按基准价的谷/峰比自动算
const resolved = resolveOfferPrice(
  { pricingMode: 'manual', inPrice: 0.18, outPrice: 0.72, ratio: 0.09, siteRatio: 0.09, siteBaseIn: 1, siteBaseOut: 4, currency: 'CNY', benchmarkKey: 'deepseek-v4.1-flash' },
  bench,
)
ok('峰价原样保留 0.18/0.72', Math.abs(resolved.inPrice - 0.18) < 1e-9 && Math.abs(resolved.outPrice - 0.72) < 1e-9, JSON.stringify(resolved))
ok('谷价自动折半 0.09/0.36', Math.abs(resolved.offPeakInPrice - 0.09) < 1e-9 && Math.abs(resolved.offPeakOutPrice - 0.36) < 1e-9, JSON.stringify(resolved))
ok('口径统一标记 peak', resolved.peakBasis === 'peak', resolved.peakBasis)

// 9. 手填绝对谷价：以手填为准，不再按比例算
const explicit = resolveOfferPrice(
  { pricingMode: 'manual', inPrice: 0.18, outPrice: 0.72, offPeakIn: 0.12, offPeakOut: 0.5, ratio: 0.09, siteRatio: 0.09, siteBaseIn: 2, siteBaseOut: 8, currency: 'CNY', benchmarkKey: 'deepseek-v4.1-flash' },
  bench,
)
ok('手填谷价优先 0.12/0.5', Math.abs(explicit.offPeakInPrice - 0.12) < 1e-9 && Math.abs(explicit.offPeakOutPrice - 0.5) < 1e-9, JSON.stringify(explicit))

// 10. 基准价没有谷价：一律单档
const noOffBench = { 'x': { in: 2, out: 8, currency: 'CNY' } }
const nothing = resolveOfferPrice(
  { pricingMode: 'manual', inPrice: 1, outPrice: 4, siteBaseIn: 1, siteBaseOut: 4, currency: 'CNY', benchmarkKey: 'x' },
  noOffBench,
)
ok('无谷价基准不编谷价', nothing.offPeakInPrice === null && (nothing.peakFactor || 1) === 1, JSON.stringify(nothing))

if (fails.length) {
  console.log(`✗ ${fails.length} 项失败 / 共 ${pass + fails.length} 项`)
  for (const f of fails) console.log('  - ' + f)
  process.exit(1)
}
console.log(`✓ 峰谷口径全部通过（${pass} 项）`)
