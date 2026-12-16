import assert from 'node:assert/strict'
import {
  parseGroupNameRatio,
  inferRatioFromOfficialPrices,
  guessGroupRate,
  withGroupRateFallbacks,
} from '../core/pricing/group-ratio.js'

// 显式倍率标记：× / x / 倍 / 倍率
assert.equal(parseGroupNameRatio('Claude特惠×0.5'), 0.5, '× 前缀')
assert.equal(parseGroupNameRatio('Claude-ccmax 0.5x'), 0.5, 'x 后缀')
assert.equal(parseGroupNameRatio('特价分组 1.5倍'), 1.5, '倍 后缀')
assert.equal(parseGroupNameRatio('倍率:0.07'), 0.07, '倍率前缀')

// 裸小数：只在独立出现、且像倍率时接受
assert.equal(parseGroupNameRatio('国模分组 0.08'), 0.08, '独立小数')
assert.equal(parseGroupNameRatio('分组（0.15）'), 0.15, '括号内小数')
assert.equal(parseGroupNameRatio('分组 1.5'), 1.5, '独立 1.5')

// 模型版本号 / 百分数 / 普通名字不能误判成倍率
assert.equal(parseGroupNameRatio('GLM5.3-016高稳'), null)
assert.equal(parseGroupNameRatio('GPTimage2.6'), null)
assert.equal(parseGroupNameRatio('GPT-4.5 专线'), null)
assert.equal(parseGroupNameRatio('Claude 3.5 专用'), null)
assert.equal(parseGroupNameRatio('GPT满血分组【不降智 · 95%高缓】'), null)
assert.equal(parseGroupNameRatio('【推荐】CCMAX有注入、可外接、不可蒸馏分组'), null)
assert.equal(parseGroupNameRatio('Claude-ccmax分组（微注入）'), null)

const benchmarks = {
  'gpt-4o': { in: 2.5, out: 10 },
  'claude-3-5-sonnet': { in: 3, out: 15 },
  'deepseek-chat': { in: 0.27, out: 1.1 },
}

// 输入、输出都同比例放大 → 反推倍率
const priceModels = [
  { name: 'gpt-4o', billingMode: 'token', inPrice: 3.75, outPrice: 15 },
  { name: 'claude-3-5-sonnet', billingMode: 'token', inPrice: 4.5, outPrice: 22.5 },
]
assert.equal(inferRatioFromOfficialPrices(priceModels, benchmarks), 1.5, '按官方价反推 1.5')

// 离群模型不影响中位数
const noisy = [
  ...priceModels,
  { name: 'deepseek-chat', billingMode: 'token', inPrice: 0.135, outPrice: 0.55 },
  { name: 'unknown-model', billingMode: 'token', inPrice: 1, outPrice: 1 },
]
assert.equal(inferRatioFromOfficialPrices(noisy, benchmarks), 1.5, '中位数')

// in / out 比例打架的单条丢弃
assert.equal(
  inferRatioFromOfficialPrices(
    [{ name: 'gpt-4o', billingMode: 'token', inPrice: 5, outPrice: 12 }],
    benchmarks,
  ),
  null,
  'in / out 比例冲突',
)

// 无基准价 → null，不给错数
assert.equal(inferRatioFromOfficialPrices([{ name: 'x', inPrice: 1, outPrice: 2 }], benchmarks), null)

// 名称优先于官方价
assert.deepEqual(
  guessGroupRate('特惠 0.35', priceModels, benchmarks),
  { rate: 0.35, rateSource: 'name' },
)
assert.deepEqual(
  guessGroupRate('未标倍率的分组', priceModels, benchmarks),
  { rate: 1.5, rateSource: 'price' },
)

// 统一补全：站点值不动，空值走兜底；byGroup 行也补；不修改入参
const pricing = {
  groups: [
    { name: '站点分组', rate: 0.5 },
    { name: '名称分组 0.35', rate: null },
    { name: '官方价分组', rate: null },
  ],
  byGroup: [
    { name: 'gpt-4o', group: '站点分组', inPrice: 2.5, outPrice: 10, rate: 0.5 },
    { name: 'gpt-4o', group: '名称分组 0.35', inPrice: 2.5, outPrice: 10, rate: null },
    { name: 'gpt-4o', group: '官方价分组', inPrice: 3.75, outPrice: 15, rate: null },
  ],
}
const out = withGroupRateFallbacks(pricing, benchmarks)
assert.equal(out.groups[0].rate, 0.5)
assert.equal(out.groups[0].rateSource, 'site')
assert.equal(out.groups[1].rate, 0.35)
assert.equal(out.groups[1].rateSource, 'name')
assert.equal(out.groups[2].rate, 1.5)
assert.equal(out.groups[2].rateSource, 'price')
assert.equal(out.byGroup[1].rate, 0.35)
assert.equal(out.byGroup[1].rateSource, 'name')
assert.equal(out.byGroup[2].rate, 1.5)
assert.equal(out.byGroup[2].rateSource, 'price')
assert.equal(pricing.groups[1].rate, null, '不修改入参 groups')
assert.equal(pricing.byGroup[2].rate, null, '不修改入参 byGroup')

console.log('check-group-ratio PASS')
