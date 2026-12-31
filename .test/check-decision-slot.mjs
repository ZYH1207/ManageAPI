/**
 * 决策页「按时段价排序」的数据自检（纯函数，不联网）：
 *   1. 挂谷价的站（站点原价 1/4）候选行带 hasOffPeak + sortValueOff，峰价被还原；
 *   2. 按官方峰价挂的站（2/8）不带谷价，sortValueOff 为 null——不能凭空打折；
 *   3. 谷段口径下，同一模型的排序会真的换人（否则这个开关等于没做）；
 *   4. 质量档也遵守同一套：谷段用的仍是「谷价 ÷ 质量」的有效成本。
 *
 * 用法：node .test/check-decision-slot.mjs
 */
import { selectCandidates } from '../core/router.js'

let failed = 0
function ok(cond, message) {
  if (cond) console.log(`  ✓ ${message}`)
  else {
    failed += 1
    console.error(`  ✗ ${message}`)
  }
}

const MODEL = 'deepseek-v4.1-flash'
const settings = { blendInputWeight: 0.25, fx: { base: 'USD', rates: { CNY: 7.2 } }, decisionMode: 'value' }
const benchmarks = {
  [MODEL]: { in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'CNY', source: 'reference' },
}

/** 站点把「谷价 × 倍率」当标价挂出来：原价 1/4、倍率 0.09 → 0.09/0.36 USD。 */
const offpeakOffer = {
  id: 'o_off',
  providerId: 'p_off',
  modelKey: MODEL,
  upstreamName: MODEL,
  pricingMode: 'manual',
  currency: 'USD',
  currencySource: 'custom',
  inPrice: 0.18,
  outPrice: 0.72,
  ratio: 0.09,
  siteBaseIn: 1,
  siteBaseOut: 4,
  ratioSource: 'site',
}
/** 按官方峰价卖：原价 2/8，没有谷价可言。 */
const peakOffer = {
  id: 'o_peak',
  providerId: 'p_peak',
  modelKey: MODEL,
  upstreamName: MODEL,
  pricingMode: 'manual',
  currency: 'USD',
  currencySource: 'custom',
  inPrice: 0.13,
  outPrice: 0.52,
  ratio: 1,
  siteBaseIn: 2,
  siteBaseOut: 8,
  ratioSource: 'site',
}

const providers = [
  { id: 'p_off', name: '挂谷价站' },
  { id: 'p_peak', name: '峰价站' },
]
const credentials = providers.map((p) => ({ id: `k_${p.id}`, providerId: p.id, group: '' }))
const healthy = { status: 'healthy', samples: 5, availability: 0.99, quality: 1, confidence: 'high', ttftMs: 100 }
const scores = { o_off: healthy, o_peak: healthy }

function run(decisionMode) {
  return selectCandidates({
    offers: [structuredClone(offpeakOffer), structuredClone(peakOffer)],
    providers,
    credentials,
    scores,
    benchmarks,
    settings: { ...settings, decisionMode },
    model: MODEL,
    order: [],
    profiles: {},
  })
}

const peakMode = run('value')
const offRow = peakMode.find((r) => r.offer.id === 'o_off')
const peakRow = peakMode.find((r) => r.offer.id === 'o_peak')

ok(Boolean(offRow?.hasOffPeak), '挂谷价的站：hasOffPeak = true')
ok(Number.isFinite(offRow?.sortValueOff), '挂谷价的站：sortValueOff 有值')
ok(Number.isFinite(offRow?.priceOff) && offRow.priceOff > 0, '挂谷价的站：priceOff 有值')
// peakFactor 是「倍率口径」下界面提示用的峰时倍率系数（ratioPeakFactor）；
// 手动价（pricingMode=manual）的 resolveOfferPrice 返回 peakFactor=1，谷价按
// 基准价的谷/峰比折算（见 core/pricing.js 的手动价分支），所以这里断言 1。
// 旧提示文字写的「= 2」与实现不符，已按实际口径改正。
ok(Number(offRow?.peakFactor) === 1, `挂谷价的手动价站：peakFactor = 1（实际 ${offRow?.peakFactor}）`)
ok(offRow?.sortValueOff < offRow?.sortValue, '谷段排序键比峰段更低（谷价确实更便宜）')
ok(!peakRow?.hasOffPeak, '官方峰价的站：hasOffPeak = false（不凭空造谷价）')
ok(peakRow?.sortValueOff === null, '官方峰价的站：sortValueOff = null')

// 峰段：挂谷价站按还原后的峰价排，应当比 0.13 的峰价站更贵
ok(peakRow.sortValue < offRow.sortValue, '峰段口径：峰价站排前面（挂谷价站还原后确实更贵）')
// 谷段：反过来
ok(offRow.sortValueOff < peakRow.sortValue, '谷段口径：挂谷价站排前面（0.09 vs 0.13）')

const qualityMode = run('quality')
const qOff = qualityMode.find((r) => r.offer.id === 'o_off')
ok(qOff?.sortValueOff !== null && qOff?.sortValueOff !== undefined, '质量档：谷段排序键同样可用（谷价 ÷ 质量）')
ok(typeof qOff.effectiveOff === 'number' || qOff.effectiveOff === null, '质量档：effectiveOff 字段存在')

if (failed) {
  console.error(`\n${failed} 项失败`)
  process.exit(1)
}
console.log('\n全部通过 ✓（决策页时段价数据）')
