// 价目表「谷价（入/出）」两列：手填的绝对谷价必须压过一切推断。
import assert from 'node:assert/strict'
import { resolveOfferPrice, offerCost } from '../core/pricing.js'

const settings = { blendInputWeight: 0.25 }
const benchmarks = {
  'deepseek-v4.1-flash': { in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'CNY' },
}

// ① 站点按峰价挂（2/8），用户手填谷价 0.15 / 0.6 → 直接采信
const declared = {
  id: 'o1',
  providerId: 'p1',
  pricingMode: 'manual',
  modelKey: 'deepseek-v4.1-flash',
  inPrice: 0.3,
  outPrice: 1.2,
  offPeakIn: 0.15,
  offPeakOut: 0.6,
  currency: 'CNY',
}
const a = resolveOfferPrice(declared, settings, benchmarks)
assert.equal(a.inPrice, 0.3)
assert.equal(a.outPrice, 1.2)
assert.equal(a.offPeakInPrice, 0.15)
assert.equal(a.offPeakOutPrice, 0.6)
assert.equal(a.peakBasis, 'peak')
assert.equal(a.peakBasisSource, 'manual')
assert.equal(a.peakBasisEvidence, 'manual-offpeak-price')
assert.equal(a.peakFactor, 2)

const costA = offerCost(declared, settings, benchmarks, {})
assert.equal(costA.hasOffPeak, true)
assert.ok(costA.offPeakBlendedCnyPerMtok < costA.blendedCnyPerMtok, '谷价综合价应低于峰价')

// ② 同样的供给但没填谷价 → 单档（不凭空打折）
const bare = { ...declared }
delete bare.offPeakIn
delete bare.offPeakOut
const b = resolveOfferPrice(bare, settings, benchmarks)
assert.equal(b.offPeakInPrice, null)
assert.equal(offerCost(bare, settings, benchmarks, {}).hasOffPeak, false)

// ③ 只填了一半（缺输出）→ 不算数
const half = { ...declared }
delete half.offPeakOut
assert.equal(resolveOfferPrice(half, settings, benchmarks).offPeakInPrice, null)

console.log('✓ 手填谷价 3 组全通过')
