/**
 * 基准价口径判定自检（峰 / 谷 / 自定 / 无）。
 *
 * 中转站玩文字游戏：拿官方峰价当基准再乘倍率（峰价 2 × 0.07 = 0.14），或拿官方谷价
 * 当基准（谷价 1 × 0.14 = 0.14）。**实际同一个价，倍率看着差一半**。所以要标出
 * 「这个站的原价是按峰价标的还是按谷价标的」。
 *
 * 判据：账单（站点自己记账的 baseIn）优先 → 站上标价（inPrice/outPrice，未乘倍率）
 * 兜底 → 模型没有官方峰谷价则 `none`（不标）。容差 ±3%。
 *
 * 钉住八件事：
 *   ① inPrice ≈ 官方峰价 → peak   ② inPrice ≈ 官方谷价 → offpeak
 *   ③ 两者都不是（真实数据里 4.5 / 3.5 / 4 / 3 / 0.286 / 0.3 这些）→ custom
 *   ④ 账单 baseIn=谷价、标价=峰价 → **以账单为准**，并标记冲突
 *   ⑤ 模型没有官方峰谷价 → none（不标，不是「自定」）
 *   ⑥ 别名写法能命中官方价
 *   ⑦ offerCost / rankByModel / buildPriceBoard 输出与基线**逐字节一致**
 *   ⑧ 判定文件里没有硬编码站名 / providerId
 *
 * 用法：node test/check-peak-basis.mjs
 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href)

let failed = 0
function ok(cond, message, extra) {
  if (cond) console.log(`  ✓ ${message}`)
  else {
    failed += 1
    console.error(`  ✗ ${message}${extra ? `  ← ${extra}` : ''}`)
  }
}
const eq = (actual, expected, message) => ok(actual === expected, `${message}（实际 ${actual}）`)

const { judgeBaseBasis, officialPeakOf, baseBasisOf, ledgerBaseOf, BASE_TOLERANCE } = await load('core/pricing/peak-basis.js')

// 官方 v4.1-flash：峰 2/8、谷 1/4（CNY）——真实基准价表就是这两个数
const OFFICIAL = { key: 'deepseek-4.1-flash', in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'CNY' }
const BENCH = {
  'deepseek-4.1-flash': { display: 'deepseek-4.1-flash', in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'CNY' },
  'deepseek-v4-pro': { display: 'deepseek-v4-pro', in: 9, out: 27, offPeakIn: 4.5, offPeakOut: 13.5, currency: 'CNY' },
  'gpt-5.5': { display: 'gpt-5.5', in: 5, out: 30, currency: 'RUSD' },
}

console.log('[1] 标价 = 官方峰价 → peak')
{
  eq(judgeBaseBasis({ official: OFFICIAL, listed: { in: 2, out: 8 } }).kind, 'peak', '2/8 = 峰价')
  eq(judgeBaseBasis({ official: OFFICIAL, listed: { in: 1.98, out: 8.1 } }).kind, 'peak', '±3% 容差内仍算峰价')
  eq(BASE_TOLERANCE, 0.03, '容差是 3%')
}

console.log('[2] 标价 = 官方谷价 → offpeak')
{
  eq(judgeBaseBasis({ official: OFFICIAL, listed: { in: 1, out: 4 } }).kind, 'offpeak', '1/4 = 谷价')
  eq(judgeBaseBasis({ official: OFFICIAL, listed: { in: 1.02, out: 3.95 } }).kind, 'offpeak', '±3% 容差内仍算谷价')
}

console.log('[3] 两者都不是 → custom（真实数据里的那些边界值）')
{
  // 来自真实库：绿萝 4、rapid 4.5 / 3.5、codexpert 3、格子云 0.286、绿萝 -hc 0.3
  const cases = [
    [4, 16, '绿萝 inPrice=4'],
    [4.5, 13.5, 'rapid 一组 inPrice=4.5（正好是 v4-pro 的谷价，但在 flash 上不是峰也不是谷）'],
    [3.5, 12.5, 'rapid -1017 inPrice=3.5'],
    [3, 9, 'codexpert inPrice=3'],
    [0.286, 1.2, '格子云 inPrice=0.286'],
    [0.3, 1.2, '绿萝 -hc inPrice=0.3'],
  ]
  for (const [inPrice, outPrice, label] of cases) {
    eq(judgeBaseBasis({ official: OFFICIAL, listed: { in: inPrice, out: outPrice } }).kind, 'custom', label)
  }
}

console.log('[4] 账单优先：标价说峰、账单说谷 → 以账单为准并标冲突')
{
  const r = judgeBaseBasis({
    official: OFFICIAL,
    listed: { in: 2, out: 8 },
    ledger: { baseIn: 1, baseOut: 4, day: '2026-12-01' },
  })
  eq(r.kind, 'offpeak', '以账单为准 → 谷价')
  eq(r.source, 'ledger', '判据来源标成账单')
  eq(r.conflict, true, '标价与账单结论冲突时打标记（title 会写明以账单为准）')
  const same = judgeBaseBasis({ official: OFFICIAL, listed: { in: 2, out: 8 }, ledger: { baseIn: 2, baseOut: 8, day: '2026-12-01' } })
  eq(same.conflict, false, '两边一致就不算冲突')
}

console.log('[5] 模型没有官方峰谷价 → none（不标，不是「自定」）')
{
  eq(judgeBaseBasis({ official: null, listed: { in: 5, out: 30 } }).kind, 'none', '没有官方峰谷 → none')
  eq(officialPeakOf('gpt-5.5', BENCH, {}), null, 'GPT 系在基准价表里没有 offPeak → null')
  eq(officialPeakOf('glm-5.3', BENCH, {}), null, '不在表里 → null')
  eq(officialPeakOf('deepseek-v4.1-flash', BENCH, {}).offPeakIn, 1, 'flash 裸名能命中官方谷价')
}

console.log('[6] 别名与写法归一')
{
  eq(officialPeakOf('deepseek-v4.1-flash', BENCH, {}).key, 'deepseek-4.1-flash', 'v4.1 写法命中 4.1 条目')
  eq(officialPeakOf('DeepSeek V4.1 Flash', BENCH, {}).in, 2, '空格大写写法也能命中')
  const aliased = officialPeakOf('my-flash-alias', BENCH, { modelAliases: { 'my-flash-alias': 'deepseek-4.1-flash' } })
  ok(aliased && aliased.in === 2, '别名表指向官方模型时能命中')
  // 站点自定义后缀：按最长前缀归到同族（否则 -1017-cyber 这种永远判成未知）
  eq(officialPeakOf('deepseek-v4.1-flash-1017-cyber', BENCH, {}).in, 2, '自定义后缀按前缀归入同族')
  eq(baseBasisOf({ settings: {}, providers: [], ledger: {} }, { providerId: 'p_x', modelKey: 'deepseek-v4.1-flash', inPrice: 2, outPrice: 8 }, BENCH).kind, 'peak', '封装函数给出 peak')
}

console.log('[7] 计算三件套与基线逐字节一致')
{
  const { offerCost, rankByModel } = await load('core/pricing/pricing.js')
  const { buildPriceBoard } = await load('core/pricing/price-board.js')
  const bench = {
    'deepseek-v4-pro': { display: 'deepseek-v4-pro', in: 9, out: 27, offPeakIn: 4.5, offPeakOut: 13.5, currency: 'CNY' },
    'deepseek-v4-pro-0813': { display: 'deepseek-v4-pro-0813', in: 9, out: 27, offPeakIn: 4.5, offPeakOut: 13.5, currency: 'CNY' },
    'deepseek-4.1-flash': { display: 'deepseek-4.1-flash', in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'CNY' },
    'deepseek-v4-flash': { display: 'deepseek-v4-flash', in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'CNY' },
    'deepseek-v4.1-flash-0910': { display: 'deepseek-v4.1-flash-0910', in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'CNY' },
    'gpt-5.5': { display: 'gpt-5.5', in: 5, out: 30, currency: 'RUSD' },
    'glm-5.3': { display: 'glm-5.3', in: 8, out: 28, currency: 'CNY' },
  }
  const offers = [
    { id: 'o1', providerId: 'p1', upstreamName: 'deepseek-v4-pro', modelKey: 'deepseek-v4-pro', group: 'g', pricingMode: 'ratio', ratio: 0.5, priceUnit: 'per_mtok', currency: 'USD' },
    { id: 'o2', providerId: 'p1', upstreamName: 'deepseek-4.1-flash', modelKey: 'deepseek-4.1-flash', group: 'g', pricingMode: 'manual', inPrice: 2, outPrice: 8, priceUnit: 'per_mtok', currency: 'USD' },
    { id: 'o3', providerId: 'p2', upstreamName: 'gpt-5.5', modelKey: 'gpt-5.5', group: 'g', pricingMode: 'manual', inPrice: 5, outPrice: 30, priceUnit: 'per_mtok', currency: 'USD' },
  ]
  const settings = { blendInputWeight: 0.25, modelAliases: {} }
  const r9 = (n) => (n === null || n === undefined ? null : Math.round(n * 1e9) / 1e9)
  // 冻结到「峰段」的一个工作日中午前（周三 10:00），基线口径才是稳定的：
  // 2026-12-12 起谷时会把谷价当主价，不注入时间的话同一份夹具在白天/夜里
  // 会得到不同结果，测试就随运行时刻飘。
  const PEAK_MOMENT = new Date(2026, 11, 9, 10, 0, 0) // 2026-12-09 周三 10:00
  const cost = offers.map((o) => {
    const c = offerCost(o, settings, bench, PEAK_MOMENT)
    return { id: o.id, in: r9(c.inCnyPerMtok), out: r9(c.outCnyPerMtok), blend: r9(c.blendedCnyPerMtok), hasOffPeak: c.hasOffPeak, offBlend: r9(c.offPeakBlendedCnyPerMtok) }
  })
  const ranked = rankByModel(offers, settings, bench, () => true, PEAK_MOMENT).ranked.map((g) => ({
    modelKey: g.modelKey, display: g.display,
    rows: g.rows.map((r) => ({ offerId: r.offerId, in: r9(r.inCnyPerMtok), out: r9(r.outCnyPerMtok), blend: r9(r.blendedCnyPerMtok), offBlend: r9(r.offPeakBlendedUsdPerMtok) })),
    cheapestId: g.cheapestId ?? null, spreadPct: g.spreadPct ?? null,
  }))
  const boards = buildPriceBoard(offers, settings, bench, new Map(), {
    providers: [{ id: 'p1', name: '甲' }, { id: 'p2', name: '乙' }],
    now: PEAK_MOMENT,
  }).map((b) => ({
    modelKey: b.modelKey, display: b.display, siteCount: b.siteCount, comparable: b.comparable,
    cheapestPrice: b.cheapest?.rankPrice ?? null, leadPct: b.leadPct ?? null,
    officialCost: b.officialCost || null, discountIn: b.discountIn ?? null,
  }))
  const actual = JSON.stringify({ cost, ranked, boards })
  // 金标准：release-0.2.1 独立检出跑同一份夹具生成（连跑两遍字节一致）
  const GOLDEN =
    '{"cost":[{"id":"o1","in":4.5,"out":13.5,"blend":11.25,"hasOffPeak":true,"offBlend":5.625},{"id":"o2","in":2,"out":8,"blend":6.5,"hasOffPeak":false,"offBlend":null},{"id":"o3","in":5,"out":30,"blend":23.75,"hasOffPeak":false,"offBlend":null}],"ranked":[{"modelKey":"deepseek-4.1-flash","display":"deepseek-4.1-flash","rows":[{"offerId":"o2","in":2,"out":8,"blend":6.5,"offBlend":null}],"cheapestId":null,"spreadPct":null},{"modelKey":"deepseek-4-pro","display":"deepseek-v4-pro","rows":[{"offerId":"o1","in":4.5,"out":13.5,"blend":11.25,"offBlend":5.625}],"cheapestId":null,"spreadPct":null},{"modelKey":"gpt-5.5","display":"gpt-5.5","rows":[{"offerId":"o3","in":5,"out":30,"blend":23.75,"offBlend":null}],"cheapestId":null,"spreadPct":null}],"boards":[{"modelKey":"deepseek-4.1-flash","display":"deepseek-4.1-flash","siteCount":1,"comparable":false,"cheapestPrice":6.5,"leadPct":null,"officialCost":{"in":2,"out":8,"currency":"CNY","blendedCnyPerMtok":6.5},"discountIn":1},{"modelKey":"deepseek-4-pro","display":"deepseek-v4-pro","siteCount":1,"comparable":false,"cheapestPrice":11.25,"leadPct":null,"officialCost":null,"discountIn":null},{"modelKey":"gpt-5.5","display":"gpt-5.5","siteCount":1,"comparable":false,"cheapestPrice":23.75,"leadPct":null,"officialCost":{"in":5,"out":30,"currency":"RUSD","blendedCnyPerMtok":171},"discountIn":0.138889}]}'
  if (actual !== GOLDEN) {
    let at = 0
    while (at < actual.length && at < GOLDEN.length && actual[at] === GOLDEN[at]) at += 1
    console.error(`    第一处差异 @${at}: 实际「${actual.slice(at, at + 80)}」 vs 基线「${GOLDEN.slice(at, at + 80)}」`)
  }
  ok(actual === GOLDEN, '三件套输出与基线逐字节一致')
}

console.log('[8] 判定文件里没有硬编码站名 / providerId')
{
  const src = await readFile(join(ROOT, 'core', 'pricing', 'peak-basis.js'), 'utf8')
  const siteNames = ['秋', '绿萝', '北辰', 'codexpert', '格子云', 'rapid', '破甲']
  const hits = siteNames.filter((name) => src.includes(name))
  ok(hits.length === 0, `不含任何真实站名（命中：${hits.join(',') || '无'}）`)
  ok(!/p_[0-9a-f]{6,}/i.test(src), '不含任何 providerId 字面量')
}

console.log('[9] 前端：价格右上角角标，两个档位都有')
{
  const appSrc = await readFile(join(ROOT, 'web', 'app.js'), 'utf8')
  ok(/function baseBasisChipHtml\(basis\)/.test(appSrc), '有角标函数')
  ok(/kind !== 'peak' && basis\.kind !== 'offpeak'/.test(appSrc), '只标峰 / 谷（自定与无不标）')
  ok(/baseBasisChipHtml\(candidate\.baseBasis\)/.test(appSrc), '明细档每个候选行各自标')
  // 「结论优先」档已于 2026-12-12 删除，当前选中的那条和其余候选一样按行渲染，
  // 角标由同一处逻辑给出；峰谷两套价的候选按当前时段标。
  ok(/candidate\.hasOffPeak \? slotPairHtml\(candidate\)/.test(appSrc), '峰谷两套价的候选按当前时段标')
  ok(/<sup class="base-chip/.test(appSrc), '是 sup 角标（贴在价格右上角，不撑行高）')
  const css = await readFile(join(ROOT, 'web', 'style.css'), 'utf8')
  ok(/\.base-chip\.peak/.test(css) && /\.base-chip\.offpeak/.test(css), '峰 / 谷两种颜色可分')
}

console.log(failed === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
process.exit(failed === 0 ? 0 : 1)
