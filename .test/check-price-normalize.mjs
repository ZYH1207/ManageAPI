/**
 * 价格归一器 v2 验收用例（口径 = R1~R12）。
 *
 * fixture 全部来自真实截图（五个中转站，2026-12 抓取），每页带着它自己的口径错误：
 * 符号错、锚点用谷价、同模型时段分档、锚点自造。这里把它们钉成断言——
 * 以后谁改了 core/price-normalize.js，先在这里红一次。
 *
 * 运行：node .test/check-price-normalize.mjs
 */

import assert from 'node:assert/strict'
import { normalizePage, blendedCnyPerMtok, rankModels, explainQuote, inferBillingUnit } from '../core/price-normalize.js'

// 我方基准价：人民币 / 百万 token / 峰价（与 core/model-prices.js 一致）
const reference = {
  'deepseek-v4-pro': { in: 9, out: 27, offPeakIn: 4.5, offPeakOut: 13.5, currency: 'CNY' },
  'deepseek-v4.1-flash': { in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'CNY' },
}
const FX = 7.2

const near = (actual, expected, tolerance, label) => {
  assert.ok(
    Number.isFinite(actual) && Math.abs(actual - expected) <= tolerance,
    `${label}: 期望 ${expected}±${tolerance}，实际 ${actual}`,
  )
}
const has = (list, code) => list.some((d) => d.code === code)
const allCodes = (page) => page.rows.flatMap((r) => r.diagnostics).concat(page.diagnostics)

const results = []
function check(name, fn) {
  try {
    fn()
    results.push({ name, ok: true })
  } catch (error) {
    results.push({ name, ok: false, error: error.message })
  }
}

/* ── 页 1：秋（0.065x）——R1/R2：数字对、符号错，但 unit=1 时结果正确 ── */
check('秋：整页人民币印成美元，unit=1 读出来就是对的', () => {
  const page = normalizePage({
    reference,
    fx: FX,
    rows: [
      { modelKey: 'deepseek-v4-pro', group: '秋', siteRate: 0.065, official: { in: 9, out: 27 },
        paid: { in: 0.585, out: 1.755, cacheRead: 0.0195, cacheWrite: 0 } },
      { modelKey: 'deepseek-v4.1-flash', group: '秋', siteRate: 0.065, official: { in: 2, out: 8 },
        paid: { in: 0.13, out: 0.52, cacheRead: 0.0026, cacheWrite: 0 } },
    ],
  })
  assert.equal(page.billingUnitCny, 1)
  assert.equal(page.unitSource, 'inferred', '不传参数也能从页面推出来，不需要探针')
  assert.equal(page.unitVerified, false, '推断不算实测')
  assert.ok(has(page.diagnostics, 'unit-inferred'))
  assert.ok(!has(page.diagnostics, 'unit-unverified'), '推得出来就不该报「推不出来」')
  for (const row of page.rows) {
    near(row.ratioIn, 0.065, 1e-9, `${row.modelKey} 实测倍率`)
    assert.equal(row.basis, 'none', 'R3：站点没声明峰谷 → 单一价，不许猜')
    assert.ok(!has(row.diagnostics, 'rate-mismatch-optimistic'), '实付与自述一致，不该报警')
  }
  // R3：单一价全天适用，谷价 = 峰价，不凭空折半
  const flash = page.models.find((m) => m.modelKey === 'deepseek-v4.1-flash')
  assert.equal(flash.timeTiered, false)
  assert.equal(flash.compareInCnyPerMtok, 0.13)
  assert.equal(flash.offPeakInCnyPerMtok, 0.13)
  assert.ok(has(flash.diagnostics, 'single-price'))
})

/* ── 页 2：凌风（0.05x）——不探针也能读对：推断出 unit=7.2 ──────────── */
check('凌风：不填不探，推断出 7.2，倍率 5.4% 且可排序', () => {
  const page = normalizePage({
    reference,
    fx: FX,
    rows: [
      { modelKey: 'deepseek-v4.1-flash', group: '凌风', siteRate: 0.05,
        official: { in: 0.15, out: 0.6 },
        paid: { in: 0.015, out: 0.06, cacheRead: 0.0003 } },
    ],
  })
  const row = page.rows[0]
  assert.equal(page.billingUnitCny, 7.2, '只有按美元读才和自述 0.05 对得上')
  assert.equal(page.unitSource, 'inferred')
  near(row.inCnyPerMtok, 0.108, 1e-9, '0.015 × 7.2')
  near(row.ratioIn, 0.054, 5e-4, '与自述 0.05 差 8%，属四舍五入')
  assert.equal(row.unitImplausible, false)
  assert.equal(row.rankable, true, '读对了就该能参与排序')
})

check('凌风：人手填错成 1 时，R10 守卫拦住（不靠探针也不亏钱）', () => {
  const page = normalizePage({
    reference,
    fx: FX,
    billingUnitCny: 1, // 人填错了
    rows: [
      { modelKey: 'deepseek-v4.1-flash', group: '凌风', siteRate: 0.05,
        official: { in: 0.15, out: 0.6 },
        paid: { in: 0.015, out: 0.06, cacheRead: 0.0003 } },
    ],
  })
  const row = page.rows[0]
  near(row.ratioIn, 0.0075, 1e-9, '按 unit=1 读出来的倍率')
  assert.equal(row.unitImplausible, true, '比自述便宜一半以上 → 单位可疑（R10）')
  assert.ok(has(row.diagnostics, 'unit-implausible'))
  assert.equal(row.rankable, false, '单位可疑的行绝不参与「最便宜」（R7/R10）')
  assert.equal(row.confidence, 'low')
  // R5：官方价 0.15 vs 基准价 2 → 0.075，在 [0.05,20] 内，只提示不报警
  assert.ok(has(row.diagnostics, 'official-gap'))
})

check('凌风：手填 7.2（或探针）与推断结果一致', () => {
  const rows = [
    { modelKey: 'deepseek-v4.1-flash', group: '凌风', siteRate: 0.05,
      official: { in: 0.15, out: 0.6 },
      paid: { in: 0.015, out: 0.06, cacheRead: 0.0003 } },
  ]
  const manual = normalizePage({ reference, fx: FX, billingUnitCny: 7.2, rows })
  assert.equal(manual.unitSource, 'manual')
  assert.equal(manual.unitVerified, true)
  assert.deepEqual(manual.diagnostics.map((d) => d.code), ['single-price'], '只剩「没声明峰谷」这条事实陈述')

  const probed = normalizePage({ reference, fx: FX, probe: { billingUnitCny: 7.2 }, rows })
  assert.equal(probed.unitSource, 'probe')
  near(probed.rows[0].ratioIn, 0.054, 5e-4)

  // 探针优先于手填：手填错了也会被实测纠正
  const corrected = normalizePage({ reference, fx: FX, billingUnitCny: 1, probe: { billingUnitCny: 7.2 }, rows })
  assert.equal(corrected.unitSource, 'probe')
  assert.equal(corrected.billingUnitCny, 7.2)
  assert.equal(corrected.rows[0].unitImplausible, false)
})

check('推断器本身：同一页上两个候选的得分是能分开的', () => {
  const ling = inferBillingUnit({ reference, fx: FX, rows: [
    { modelKey: 'deepseek-v4.1-flash', siteRate: 0.05, paid: { in: 0.015, out: 0.06 } },
  ] })
  assert.equal(ling.unit, 7.2)
  assert.equal(ling.confidence, 1)
  assert.equal(ling.votes[1], 0, 'unit=1 一行都对不上')
  assert.equal(ling.votes[7.2], 1)

  const qiu = inferBillingUnit({ reference, fx: FX, rows: [
    { modelKey: 'deepseek-v4-pro', siteRate: 0.065, paid: { in: 0.585, out: 1.755 } },
  ] })
  assert.equal(qiu.unit, 1)
  assert.equal(qiu.votes[7.2], 0, 'unit=7.2 会把秋读成贵 7 倍，对不上')
})

/* ── 页 3：inai（0.06x）——R3 行级声明 + R12 合并 ─────────────────── */
check('inai：0.06 与 0.12 是同一档的谷/峰，必须合并成一档', () => {
  const page = normalizePage({
    reference,
    fx: FX,
    rows: [
      { modelKey: 'deepseek-v4.1-flash', group: 'inai', basis: 'offpeak', siteRate: 0.06,
        official: { in: 0.15, out: 0.6 },
        paid: { in: 0.06, out: 0.24, cacheRead: 0.0012, cacheWrite: 0.06 } },
      { modelKey: 'deepseek-v4.1-flash', group: 'inai', basis: 'peak', siteRate: 0.12,
        window: '工作日 09:00-12:00', official: { in: 0.15, out: 0.6 },
        paid: { in: 0.12, out: 0.48, cacheRead: 0.0024, cacheWrite: 0.12 } },
    ],
  })
  const [off, peak] = page.rows
  near(off.ratioIn, 0.06, 1e-9, '谷价行折峰后 6%')
  near(peak.ratioIn, 0.06, 1e-9, '峰价行 6%')
  assert.equal(off.peakAssumed, true, '站点没给 multiplier，换算借用基准价谷峰比（R9）')
  assert.equal(peak.peakAssumed, false, '行级 basis 已声明，无需假设')
  assert.equal(page.models.length, 1, 'R12：同模型必须合并成一档')
  const model = page.models[0]
  assert.equal(model.timeTiered, true)
  assert.equal(model.compareInCnyPerMtok, 0.12, '排序口径 = 峰价')
  assert.equal(model.offPeakInCnyPerMtok, 0.06)
  assert.ok(has(model.diagnostics, 'time-tiered'))
  // 峰价行的 cache 也跟着声明翻了倍，说明站点的缓存价同样按时段分档
  near(peak.cacheReadCnyPerMtok, 0.0024, 1e-9, '缓存读同为峰价')
  near(off.cacheReadCnyPerMtok, 0.0024, 1e-9, '谷价行折峰后与峰价行相等')
})

/* ── 页 4：XAI（0.08x）——唯一自洽的一页 ───────────────────────────── */
check('XAI：有探针 + 全自洽 → 零诊断、high', () => {
  const page = normalizePage({
    reference,
    fx: FX,
    probe: { billingUnitCny: 1, modelKey: 'deepseek-v4.1-flash' },
    rows: [
      { modelKey: 'deepseek-v4.1-flash', group: 'XAI', siteRate: 0.08, source: 'probe',
        official: { in: 2, out: 8 }, paid: { in: 0.16, out: 0.64 }, note: '节省 92%' },
    ],
  })
  const row = page.rows[0]
  near(row.ratioIn, 0.08, 1e-9)
  assert.equal(row.confidence, 'high')
  assert.deepEqual(row.diagnostics, [], '这一行不该有任何诊断')
  // 整页唯一的提示是「没声明峰谷 = 单一价」，属于事实陈述，不是问题
  assert.deepEqual(
    page.diagnostics.map((d) => d.code),
    ['single-price'],
    '除了「单一价」不该有别的东西',
  )
  assert.ok(page.diagnostics.every((d) => d.severity === 'info'))
})

/* ── 页 5：codexpert —— R4 抓自述偏差，R5 只提示 ──────────────────── */
check('codexpert：pro 对，flash 锚点自造 → 实测 15% 而非 10%', () => {
  const page = normalizePage({
    reference,
    fx: FX,
    rows: [
      { modelKey: 'deepseek-v4-pro', group: 'DeepSeek', siteRate: 0.1, official: { in: 9, out: 27 },
        paid: { in: 0.9, out: 2.7 } },
      { modelKey: 'deepseek-v4.1-flash', group: 'DeepSeek', siteRate: 0.1, official: { in: 3, out: 9 },
        paid: { in: 0.3, out: 0.9 } },
      { modelKey: 'deepseek-v4.1-flash', group: 'DS-福利', siteRate: 0.05, official: { in: 3, out: 9 },
        paid: { in: 0.15, out: 0.45 } },
    ],
  })
  const [pro, flash01, flash005] = page.rows
  near(pro.ratioIn, 0.1, 1e-9, 'pro 自洽')
  near(flash01.ratioIn, 0.15, 1e-9, 'flash 实测 0.3/2 = 15%')
  near(flash01.rateMismatch, 1.5, 1e-9, '自述少报 1.5 倍')
  assert.ok(has(flash01.diagnostics, 'rate-mismatch-optimistic'))
  near(flash005.ratioIn, 0.075, 1e-9, '0.05 组实际 7.5%')
  // R5：官方价 3 vs 基准 2 → 1.5 倍，在范围内 → 只提示
  near(flash01.officialGap, 1.5, 1e-9)
  assert.ok(has(flash01.diagnostics, 'official-gap'))
  // 注意：站点「官方价 × 倍率 = 实付」是自洽的（3×0.1=0.3），所以 R6 抓不到它，
  // 只有对基准价的 R4 才能抓。这条断言就是防回归。
  assert.ok(!has(flash01.diagnostics, 'rate-mismatch-conservative'))
})

/* ── R3 模型级 timePricing：谷价 = 实付，峰价 = 实付 × multiplier ── */
check('R3 模型级分时：用站点自己的 multiplier 换算，不借基准价', () => {
  const page = normalizePage({
    reference,
    fx: FX,
    rows: [
      { modelKey: 'deepseek-v4.1-flash', group: '分时站', siteRate: 0.1,
        paid: { in: 0.1, out: 0.4 },
        timePricing: { periods: [
          { basis: 'offpeak', multiplier: 1, label: '谷时' },
          { basis: 'peak', multiplier: 3, label: '峰时', window: '工作日 09:00-12:00' },
        ] } },
    ],
  })
  const [off, peak] = page.rows
  assert.equal(page.rows.length, 2, '一个模型按 periods 展开成两行')
  near(peak.inCnyPerMtok, 0.3, 1e-9, '0.1 × 3')
  assert.equal(off.peakAssumed, false, '站点给了 multiplier=3，不借基准价的 2')
  near(off.inCnyPerMtok, 0.3, 1e-9, '0.1 × 3（用站点自己的 3，而不是 0.1×2）')
  near(off.offPeakInCnyPerMtok, 0.1, 1e-9, '谷价保持 0.1')
  assert.equal(page.models[0].timeTiered, true)
})

/* ── R11：量纲、按次、免费 ───────────────────────────────────────── */
check('R11：per_1k 要 ×1000，按次不参与 token 比较，0 元是免费', () => {
  const page = normalizePage({
    reference,
    fx: FX,
    rows: [
      { modelKey: 'deepseek-v4.1-flash', siteRate: 0.08, unit: 'per_1k',
        paid: { in: 0.00016, out: 0.00064 } },
      { modelKey: 'deepseek-v4-pro', perCall: true, paid: { in: 0.02, out: 0.02 } },
      { modelKey: 'deepseek-v4.1-flash', paid: { in: 0, out: 0 } },
    ],
  })
  near(page.rows[0].inCnyPerMtok, 0.16, 1e-9, '0.00016/1K = 0.16/Mtok')
  near(page.rows[0].ratioIn, 0.08, 1e-9)
  assert.equal(page.rows[1].rankable, false, '按次计费不进 token 排序')
  assert.ok(has(page.rows[1].diagnostics, 'per-call'))
  assert.equal(page.rows[2].free, true)
  assert.equal(blendedCnyPerMtok(page.rows[2]), 0)
})

/* ── R6：实付缺失但有倍率 → 只用倍率，不编单价 ──────────────────── */
check('R6：无实付时按倍率派生，且标记最低可信度', () => {
  const page = normalizePage({
    reference,
    fx: FX,
    rows: [{ modelKey: 'deepseek-v4.1-flash', siteRate: 0.12, source: 'base-rate' }],
  })
  const row = page.rows[0]
  near(row.ratioIn, 0.12, 1e-9)
  assert.equal(row.inCnyPerMtok, null, '不编单价')
  assert.equal(row.priceSource, 'base-rate')
  assert.ok(has(row.diagnostics, 'base-rate-derived'))
})

/* ── R8：缺基准价只显示单价，不参与「最便宜」 ────────────────────── */
check('R8：缺基准价的模型不算倍率、不进排序', () => {
  const page = normalizePage({
    reference,
    fx: FX,
    rows: [{ modelKey: 'mystery-model', siteRate: 0.1, paid: { in: 1, out: 2 } }],
  })
  const row = page.rows[0]
  assert.equal(row.ratioIn, null)
  assert.equal(row.rankable, false)
  assert.equal(row.inCnyPerMtok, 1, '单价仍然显示')
  assert.ok(has(row.diagnostics, 'no-reference'))
  assert.equal(rankModels(page.models).length, 0)
})

/* ── R7/R12：跨站排序 —— 单位可疑与不可排序的一律垫底 ────────────── */
check('R7/R12：跨站排序只用峰价，剔除单位可疑与缺基准价', () => {
  const want = (paid, siteRate, extra = {}) => normalizePage({
    reference,
    fx: FX,
    rows: [{ modelKey: 'deepseek-v4.1-flash', siteRate, paid, ...extra }],
  }).models

  const qiu = want({ in: 0.13, out: 0.52 }, 0.065) // 0.065
  const xai = want({ in: 0.16, out: 0.64 }, 0.08) // 0.08
  // 手填错成 1 → 单位可疑 → 必须被剔除（不靠探针也不能选错站）
  const ling = normalizePage({
    reference,
    fx: FX,
    billingUnitCny: 1,
    rows: [{ modelKey: 'deepseek-v4.1-flash', siteRate: 0.05, paid: { in: 0.015, out: 0.06 } }],
  }).models
  const mystery = normalizePage({ reference, fx: FX, rows: [{ modelKey: 'nope', paid: { in: 0.01, out: 0.02 } }] }).models

  const ranked = rankModels([...xai, ...ling, ...qiu, ...mystery])
  assert.equal(ranked.length, 2, '可疑与无基准价各剔除一条')
  assert.equal(ranked[0].modelKey, 'deepseek-v4.1-flash')
  // 秋 0.065 比 XAI 0.08 便宜 → 排第一；综合成本按 25% 输入占比
  near(ranked[0].blendedCnyPerMtok, 0.4225, 1e-6, '0.13×0.25 + 0.52×0.75')
  near(ranked[1].blendedCnyPerMtok, 0.52, 1e-6)
  assert.ok(explainQuote(ranked[0].peak).includes('0.065'))
})

/* ── 综合成本：缓存命中折算 ─────────────────────────────────────── */
check('综合成本：命中部分走缓存读价，缺缓存价则退回输入价', () => {
  const page = normalizePage({
    reference,
    fx: FX,
    rows: [{ modelKey: 'deepseek-v4.1-flash', siteRate: 0.08, paid: { in: 0.16, out: 0.64, cacheRead: 0.016 } }],
  })
  const row = page.rows[0]
  near(blendedCnyPerMtok(row, { inputWeight: 0.25, cacheHitRate: 0 }), 0.52, 1e-6, '零命中')
  near(blendedCnyPerMtok(row, { inputWeight: 0.25, cacheHitRate: 0.9 }), 0.4876, 1e-6, '九成命中')

  const noCache = normalizePage({
    reference,
    fx: FX,
    rows: [{ modelKey: 'deepseek-v4.1-flash', siteRate: 0.08, paid: { in: 0.16, out: 0.64 } }],
  }).rows[0]
  near(blendedCnyPerMtok(noCache, { inputWeight: 0.25, cacheHitRate: 0.9 }), 0.52, 1e-6, '缺缓存价时不打折')
})

/* ── R11：输入/输出形状校验 ─────────────────────────────────────── */
check('R11：输出/输入比与基准价不符 → 报串行或量纲错', () => {
  const page = normalizePage({
    reference,
    fx: FX,
    rows: [{ modelKey: 'deepseek-v4.1-flash', siteRate: 0.1, paid: { in: 0.2, out: 6 } }],
  })
  assert.ok(has(page.rows[0].diagnostics, 'shape-mismatch'), '输入 0.2 / 输出 6，比例 30 而非 4')
})

/* ── 报告 ─────────────────────────────────────────────────────────── */
let failed = 0
for (const r of results) {
  if (r.ok) {
    console.log(`  ✓ ${r.name}`)
  } else {
    failed += 1
    console.log(`  ✗ ${r.name}\n      ${r.error}`)
  }
}
console.log(`\n${results.length - failed}/${results.length} passed`)
if (failed > 0) process.exit(1)
