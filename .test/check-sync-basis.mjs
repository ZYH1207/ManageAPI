/**
 * 同步落价路径的回归：applySitePricing 必须能拿到基准价，识别「标价是峰价还是谷价」。
 * 背景：曾经这里引用了不在作用域内的 bench，导致同步直接报 `bench is not defined`。
 */
import assert from 'node:assert/strict'
import { applySitePricing } from '../core/inventory.js'

const bench = { in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'CNY' }
const mk = () => ({ id: 'x', modelKey: 'm', priceUnit: 'per_mtok' })

// A. 站点挂谷价（INAI：原价 1/4、倍率 0.09）→ offpeak，等效倍率 ×2
{
  const offer = mk()
  const via = applySitePricing(offer, {
    exact: null, rate: 0.09, sitePrice: { inPrice: 1, outPrice: 4 },
    hasBench: true, currency: 'CNY', benchCurrency: 'CNY', bench,
  })
  assert.equal(via, 'site-base')
  assert.equal(offer.peakBasis, 'offpeak')
  assert.equal(offer.peakFactor, 2)
  // 推断出「标价是谷价」但没有站点声明的峰倍率时，会用基准价的谷/峰比补一个
  // bench-split 后缀，说明峰价是从基准价折回来的（2x 来自 bench 1/2）
  assert.equal(offer.peakBasisEvidence, 'site-offpeak+bench-split:2x')
  // 库里统一存峰价：站点挂的 0.09 是谷价，峰价按 bench 的 2x 折回来存 0.18，
  // 谷价单独留在 offPeakIn/offPeakOut（页面显示谷价时读它）
  assert.equal(offer.inPrice, 0.18)
  assert.equal(offer.outPrice, 0.72)
  assert.equal(offer.offPeakIn, 0.09)
  assert.equal(offer.offPeakOut, 0.36)
}

// B. 站点按官方峰价卖（2/8）→ peak，系数 1
{
  const offer = mk()
  applySitePricing(offer, {
    exact: null, rate: 0.5, sitePrice: { inPrice: 2, outPrice: 8 },
    hasBench: true, currency: 'CNY', benchCurrency: 'CNY', bench,
  })
  assert.equal(offer.peakBasis, 'peak')
  assert.equal(offer.peakFactor, 1)
  assert.equal(offer.peakBasisEvidence, 'site-peak')
}

// C. 没有站点原价（纯倍率模式）→ 不猜峰谷
{
  const offer = mk()
  const via = applySitePricing(offer, {
    exact: null, rate: 0.5, sitePrice: null,
    hasBench: true, currency: 'CNY', benchCurrency: 'CNY', bench,
  })
  assert.equal(via, 'ratio')
  assert.equal(offer.peakBasis, undefined)
}

// D. 调用方没传 bench 也不能炸（老调用点兼容）
{
  const offer = mk()
  const via = applySitePricing(offer, {
    exact: null, rate: 0.5, sitePrice: { inPrice: 2, outPrice: 8 },
    hasBench: true, currency: 'CNY', benchCurrency: 'CNY',
  })
  assert.equal(via, 'site-base')
  assert.equal(offer.peakBasis, 'none')
  assert.equal(offer.peakFactor, 1)
  assert.equal(offer.peakBasisEvidence, 'unknown')
}

console.log('✓ 同步落价峰谷识别 4 组全通过')
