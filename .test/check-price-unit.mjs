/**
 * 站点记账额度（billingUnitCny）参与成本计算
 *
 * 跑法：node .test/check-price-unit.mjs
 *
 * 背景：中转站写 `$0.015` 时，那 0.015 是**额度**，不是美元。
 * 「充 ¥100 得 $100 额度」的站，1 额度就是 1 块钱；按美元读会把它算贵 6~7 倍，
 * 结果永远排在比价表末尾——便宜站反而没人用。
 *
 * 反过来，没填这个字段的站必须一字不变（默认按标价币种还原成旧口径），
 * 所以下面每一条都同时钉住「改了的」和「没改的」。
 */
import assert from 'node:assert/strict'
import { offerCost } from '../core/pricing.js'

let pass = 0
const ok = (name, cond, detail) => {
  if (cond) {
    pass += 1
    console.log(`  ✓ ${name}`)
  } else {
    console.log(`  ✗ ${name}${detail === undefined ? '' : ` —— ${detail}`}`)
    process.exitCode = 1
  }
}
const near = (a, b, tol = 1e-9) => Number.isFinite(a) && Number.isFinite(b) && Math.abs(a - b) <= tol

const token = (extra) => ({
  pricingMode: 'manual',
  priceUnit: 'per_mtok',
  inPrice: 2,
  outPrice: 8,
  currency: 'CNY',
  ...extra,
})

console.log('=== 0. 先量出当前汇率（不硬编码 7.2，测试跟着 fx 模块走）')
const cny = offerCost(token(), {}, {})
const fx = cny.inUsdPerMtok === null ? null : 2 / cny.inUsdPerMtok
ok('人民币标价：展示价就是 2 元', cny.inCnyPerMtok === 2, cny.inCnyPerMtok)
ok('人民币标价：美元口径 = 2 ÷ 汇率', near(cny.inUsdPerMtok, 2 / fx), `${cny.inUsdPerMtok} vs ${2 / fx}`)

console.log('\n=== 1. 没填 unit 的站：与改动前逐字节等价')
const usdPlain = offerCost(token({ inPrice: 0.015, outPrice: 0.06, currency: 'USD' }), {}, {})
ok('美元标价：美元口径就是标价（不折汇率）', usdPlain.inUsdPerMtok === 0.015, usdPlain.inUsdPerMtok)
ok('美元标价：人民币口径 = 标价 × 汇率', near(usdPlain.inCnyPerMtok, 0.015 * fx), usdPlain.inCnyPerMtok)

const cnyUnit1 = offerCost(token({ billingUnitCny: 1 }), {}, {})
ok('人民币站显式填 1：结果不变（不会重复折算）', cnyUnit1.inCnyPerMtok === 2 && near(cnyUnit1.inUsdPerMtok, 2 / fx), `${cnyUnit1.inCnyPerMtok} / ${cnyUnit1.inUsdPerMtok}`)

console.log('\n=== 2. 填了 unit=1（充 ¥1 得 $1 额度）：成本降一个汇率，这才是真实成本')
const usdUnit1 = offerCost(token({ inPrice: 0.015, outPrice: 0.06, currency: 'USD', billingUnitCny: 1 }), {}, {})
ok('美元标价 + unit=1：人民币口径 = 0.015 元（额度 1:1 兑人民币）', near(usdUnit1.inCnyPerMtok, 0.015), usdUnit1.inCnyPerMtok)
ok('美元标价 + unit=1：美元口径 = 0.015 ÷ 汇率', near(usdUnit1.inUsdPerMtok, 0.015 / fx), usdUnit1.inUsdPerMtok)
ok('降低幅度正好是一个汇率', near(usdPlain.inUsdPerMtok / usdUnit1.inUsdPerMtok, fx), usdPlain.inUsdPerMtok / usdUnit1.inUsdPerMtok)

console.log('\n=== 3. unit 也管缓存价：不然一行里 token 价按 1 元算、缓存价按 7.2 元算')
const cachePlain = offerCost(token({ inPrice: 0.015, outPrice: 0.06, currency: 'USD', cacheReadPrice: 0.003 }), {}, {})
const cacheUnit1 = offerCost(token({ inPrice: 0.015, outPrice: 0.06, currency: 'USD', cacheReadPrice: 0.003, billingUnitCny: 1 }), {}, {})
ok('没填 unit：缓存读价 = 0.003 × 汇率', near(cachePlain.cacheReadCnyPerMtok, 0.003 * fx), cachePlain.cacheReadCnyPerMtok)
ok('填了 unit=1：缓存读价 = 0.003 元', near(cacheUnit1.cacheReadCnyPerMtok, 0.003), cacheUnit1.cacheReadCnyPerMtok)

console.log('\n=== 4. 按次计费走同一个换算（两栏不能一个按 1 元、一个按汇率）')
const callUsd = offerCost({ pricingMode: 'manual', priceUnit: 'per_call', inPrice: 0.02, outPrice: null, currency: 'USD', billingUnitCny: 1 }, {}, {})
ok('按次 + unit=1：每次 0.02 元', near(callUsd.callPriceCny, 0.02), callUsd.callPriceCny)
ok('按次 + unit=1：美元口径 = 0.02 ÷ 汇率', near(callUsd.callPriceUsd, 0.02 / fx), callUsd.callPriceUsd)

console.log('\n=== 5. 只认正数：0 / 负数 / NaN / 字符串垃圾都当没填')
for (const bad of [0, -1, NaN, '', 'abc', null]) {
  const row = offerCost(token({ inPrice: 0.015, outPrice: 0.06, currency: 'USD', billingUnitCny: bad }), {}, {})
  ok(`unit=${JSON.stringify(bad)} 退回旧口径`, row.inUsdPerMtok === 0.015, row.inUsdPerMtok)
}

console.log(`\n通过 ${pass} 项`)
