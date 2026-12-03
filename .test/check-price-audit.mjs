/**
 * 落价后的只读体检（core/price-normalize.js 的 auditOfferPricing）自测。
 *
 * 这一层跑在 core/inventory.js 的 applySitePricing 里，规矩只有一条：
 * **它绝不改价**。所有断言都在验「诊断对不对」，没有一个断言在验「价格变了」。
 *
 * 跑：node .test/check-price-audit.mjs
 */
import assert from 'node:assert/strict'
import { auditOfferPricing } from '../core/price-normalize.js'
import { applySitePricing } from '../core/inventory.js'

const FX = 7.2
const bench = { in: 2, out: 8, currency: 'CNY', offPeakIn: 1, offPeakOut: 4 } // flash 官方峰/谷
const cases = []
const test = (name, fn) => cases.push({ name, fn })
const near = (actual, expected, tol, label) => {
  assert.ok(Number.isFinite(actual), `${label} 应为数字，实际 ${actual}`)
  assert.ok(
    Math.abs(actual - expected) <= tol,
    `${label} 期望 ≈${expected}（容差 ${tol}），实际 ${actual}`,
  )
}

// ---------------------------------------------------------------- 1. 秋
test('秋：数字是人民币、声明 CNY → 倍率 0.065，无币种告警', () => {
  const audit = auditOfferPricing({
    modelKey: 'deepseek-v4.1-flash',
    pageIn: 0.13,
    pageOut: 0.52,
    officialIn: 9,
    officialOut: 27,
    siteRate: 0.065,
    bench,
    declaredCurrency: 'CNY',
    fx: FX,
  })
  near(audit.ratio, 0.065, 0.004, 'ratio')
  assert.equal(audit.suggestedUnit, 1)
  assert.ok(!audit.codes.includes('currency-suspect'), `不该报币种可疑：${audit.codes}`)
})

// ---------------------------------------------------------------- 2. 凌风
test('凌风：数字是美元、声明 USD → 按汇率折完是 5.4%', () => {
  const audit = auditOfferPricing({
    modelKey: 'deepseek-v4.1-flash',
    pageIn: 0.015,
    pageOut: 0.06,
    officialIn: 0.15,
    officialOut: 0.6,
    siteRate: 0.05,
    bench,
    declaredCurrency: 'USD',
    fx: FX,
  })
  near(audit.ratio, 0.054, 0.004, 'ratio')
  assert.equal(audit.suggestedUnit, 7.2, '推断出的购汇成本应是汇率')
  assert.ok(!audit.codes.includes('currency-suspect'), `声明与数字一致，不该报警：${audit.codes}`)
})

// ------------------------------------------------------- 3. 币种声明错了
test('秋那页若声明成 USD → currency-suspect（这正是会亏钱的那种错）', () => {
  const audit = auditOfferPricing({
    modelKey: 'deepseek-v4.1-flash',
    pageIn: 0.13,
    pageOut: 0.52,
    siteRate: 0.065,
    bench,
    declaredCurrency: 'USD',
    fx: FX,
  })
  assert.ok(
    audit.codes.includes('currency-suspect'),
    `应报 currency-suspect，实际 ${JSON.stringify(audit.codes)}`,
  )
})

// ------------------------------------------- 4. 接进 applySitePricing 之后
test('applySitePricing 落完价会带上 priceAudit，且价格与不带体检时一致', () => {
  const make = () => ({
    id: 'off_test',
    providerId: 'prov_test',
    credentialId: 'cred_test',
    modelKey: 'deepseek-v4.1-flash',
    upstreamName: 'deepseek-v4.1-flash',
  })
  // 站点原价 = 官方价 2/8，分组倍率 0.065 → 页面成交价 0.13/0.52（秋那页）
  const sitePrice = {
    inPrice: 2,
    outPrice: 8,
    cacheReadPrice: 0.04,
    officialIn: 9,
    officialOut: 27,
  }
  const offer = make()
  const via = applySitePricing(offer, {
    exact: null,
    rate: 0.065,
    sitePrice,
    hasBench: true,
    currency: 'CNY',
    benchCurrency: 'CNY',
    bench,
    fx: FX,
    sitePublishesGroups: true,
  })
  assert.equal(via, 'site-base')
  assert.ok(offer.priceAudit, '应挂上只读体检结果')
  near(offer.priceAudit.ratio, 0.065, 0.004, 'audit.ratio')
  // 价格本身：0.13 是页面数字，就是该分组的成交价（元/Mtok）
  near(offer.inPrice, 0.13, 1e-9, 'inPrice')
  near(offer.outPrice, 0.52, 1e-9, 'outPrice')
})

let pass = 0
for (const c of cases) {
  try {
    c.fn()
    pass += 1
    console.log(`  ✓ ${c.name}`)
  } catch (err) {
    console.log(`  ✗ ${c.name}`)
    console.log(`    ${err.message}`)
  }
}
console.log(`\n${pass}/${cases.length} passed`)
process.exit(pass === cases.length ? 0 : 1)
