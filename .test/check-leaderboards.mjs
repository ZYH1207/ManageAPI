/**
 * 概览榜单的口径回归。
 *
 * 盯住这几件事，任何一件回退都会让榜单骗人：
 *   1. 便宜但不可用的站（凌风可用性 11.5%）不能出现在性价比榜上；
 *   2. 探针满分但真实请求 23% 报错的站（X-AI）质量分要被拉下来；
 *   3. 稳定榜把可用性与真实成功率相乘，X-AI 要掉到 秋 后面；
 *   4. 宝藏榜奖励「好但没人用」，调用占一半的站不算宝藏；
 *   5. 余额续航 = 余额 ÷ 本窗口日均实付花费，没消耗/没余额的要被排除并说明原因；
 *   6. 不可信 / 按次计费的供给不进性价比榜。
 *
 * 用法：node .test/check-leaderboards.mjs
 */
import { buildLeaderboards } from '../core/leaderboards.js'

let failed = 0
function ok(cond, message) {
  if (cond) console.log(`  ✓ ${message}`)
  else {
    failed += 1
    console.error(`  ✗ ${message}`)
  }
}
const near = (a, b, eps = 1e-6) => Math.abs(a - b) < eps

const settings = { fx: { rates: { CNY: 7.2 } } }
const benchmarks = {}

const rank = (providerId, providerName, score, uptime, avgQuality, probes) => ({
  providerId,
  providerName,
  score,
  uptime,
  avgQuality,
  avgTtft: 5000,
  modelCount: 1,
  probes,
  weightedSamples: probes,
  lastAt: '2026-11-30T00:00:00.000Z',
})

const siteRanking = [
  rank('p_fox', 'Fox', 98, 0.979, 0.998, 144),
  rank('p_xai', 'X-AI', 96, 0.96, 1.0, 254),
  rank('p_qiu', '秋', 91, 0.926, 0.988, 318),
  rank('p_ling', '凌风', 12, 0.115, 1.0, 537),
]

const offer = (id, providerId, inPrice) => ({
  id,
  providerId,
  credentialId: `c_${providerId}`,
  upstreamName: 'deepseek-v4.1-flash',
  modelKey: 'deepseek-v4.1-flash',
  group: '',
  pricingMode: 'manual',
  priceUnit: 'per_mtok',
  inPrice,
  outPrice: inPrice,
  currency: 'USD',
  currencySource: 'custom',
})

const paidOffers = [
  offer('o_ling', 'p_ling', 0.0068),
  offer('o_qiu', 'p_qiu', 0.0587),
  offer('o_xai', 'p_xai', 0.0722),
  offer('o_fox', 'p_fox', 0.0993),
  offer('o_percall', 'p_fox', 0.2),
]

const row = (offerId, providerId, extra = {}) => ({
  offerId,
  providerId,
  upstreamName: 'deepseek-v4.1-flash',
  group: '',
  pricingMode: 'manual',
  perCall: false,
  trusted: true,
  complete: true,
  cacheHitRate: 0.9,
  inCnyPerMtok: 0.4,
  outCnyPerMtok: 1.6,
  blendedCnyPerMtok: 0.5,
  ...extra,
})

const ranked = [
  {
    modelKey: 'deepseek-v4.1-flash',
    providerCount: 5,
    spreadPct: 57,
    rows: [
      row('o_ling', 'p_ling'),
      row('o_qiu', 'p_qiu'),
      row('o_xai', 'p_xai'),
      row('o_fox', 'p_fox'),
      row('o_percall', 'p_fox', { perCall: true, complete: false, pricingMode: 'per_call' }),
    ],
  },
  // 单站模型：没有可比对象，不应影响性价比榜（组内 premium 恒 0）
  {
    modelKey: 'solo-model',
    providerCount: 1,
    spreadPct: 0,
    rows: [row('o_percall', 'p_fox', { perCall: true, complete: false, pricingMode: 'per_call' })],
  },
]

const usage = {
  totals: { requests: 4052, errors: 266 },
  byProvider: {
    p_qiu: { requests: 2668, errors: 137, avgTtftMs: 8971, avgLatencyMs: 14000 },
    p_ling: { requests: 823, errors: 0, avgTtftMs: 8675, avgLatencyMs: 13000 },
    p_xai: { requests: 561, errors: 129, avgTtftMs: 7817, avgLatencyMs: 12000 },
  },
  // 续航要按「用到的模型」计价：秋 用了 1M 输入 + 0.2M 输出
  byKey: {
    'k1|p_qiu|deepseek-v4.1-flash': {
      requests: 2668,
      errors: 137,
      input: 1000000,
      output: 200000,
      cached: 0,
      cacheCreation: 0,
      latencySum: 0,
      latencyCount: 0,
      ttftSum: 0,
      ttftCount: 0,
    },
  },
}

const providers = [
  { id: 'p_qiu', name: '秋', quotaRemaining: 2.16, currency: 'USD' },
  { id: 'p_fox', name: 'Fox', quotaRemaining: 1, currency: 'USD' },
  { id: 'p_ling', name: '凌风', quotaRemaining: 2.65, currency: 'USD' },
  { id: 'p_xai', name: 'X-AI', quotaRemaining: null, currency: 'USD' },
]

const result = buildLeaderboards({
  windowSpecs: [
    { id: 'week', label: '本周', sinceDay: null, days: 7 },
    { id: 'month', label: '本月', sinceDay: null, days: 30 },
  ],
  usageByWindow: { week: usage, month: usage },
  siteRanking,
  ranked,
  paidOffers,
  providers,
  settings,
  benchmarks,
  costProfile: { inputShareMeasured: 0.9887, cacheDiscount: 0.9, cacheDiscountEnabled: true, mode: 'expected' },
})

const month = result.windows.find((w) => w.id === 'month')
const board = (id) => month.boards.find((b) => b.id === id)
const names = (id) => board(id).rows.map((r) => r.providerName)

console.log('[1] 窗口：本周 / 本月都产出完整六榜')
ok(result.windows.length === 2, '两个窗口')
ok(result.defaultWindow === 'month', '默认本月')
ok(month.boards.length === 6, '本月有 6 个榜')
ok(
  ['calls', 'value', 'quality', 'stability', 'treasure', 'runway'].every((id) => board(id)),
  '榜单齐全：调用/性价比/质量/稳定/宝藏/续航',
)
ok(result.windows.find((w) => w.id === 'week').days === 7, '本周窗口天数 7')

console.log('[2] 调用次数榜按请求数排序，占比加起来是 1')
ok(names('calls')[0] === '秋', '秋 2668 次排第一')
ok(names('calls').join(',') === '秋,凌风,X-AI', '顺序：秋 → 凌风 → X-AI')
const shareSum = board('calls').rows.reduce((sum, r) => sum + r.share, 0)
ok(near(shareSum, 1), `占比合计 ${shareSum.toFixed(3)} = 1`)

console.log('[3] 性价比榜剔除「便宜但不可用」的站')
const valueNames = names('value')
ok(!valueNames.includes('凌风'), '凌风（可用性 11.5%）不上性价比榜')
ok(board('value').rows[0].providerName === '秋', '秋 排第一（同模型最低有效成本）')
ok(near(board('value').rows[0].premiumPct, 0), '第一名 premium = 0')
ok(board('value').excluded.includes('凌风'), '凌风出现在 excluded 说明里')
ok(!board('value').rows.some((r) => r.modelKey === 'solo-model'), '按次计费不产生性价比行')

console.log('[4] 质量榜要把真实报错算进去')
const qOf = (name) => board('quality').rows.find((r) => r.providerName === name)
ok(qOf('Fox').score > qOf('秋').score, 'Fox 高于秋')
ok(qOf('X-AI').quality < 0.95, `X-AI 探针 1.0 但 23% 报错，混合质量=${qOf('X-AI').quality}`)
ok(near(qOf('X-AI').errorRate, 129 / 561, 1e-4), 'X-AI 错误率按真实流量算')

console.log('[5] 稳定榜：可用性 × 真实成功率')
const sOf = (name) => board('stability').rows.find((r) => r.providerName === name)
ok(names('stability')[0] === 'Fox', 'Fox（.979 × 无流量）排第一')
ok(sOf('X-AI').score < sOf('秋').score, `X-AI ${sOf('X-AI').score} < 秋 ${sOf('秋').score}`)
ok(sOf('凌风').score < 20, `凌风 可用性 11.5% → ${sOf('凌风').score} 分`)

console.log('[6] 宝藏榜：好但没人用')
ok(names('treasure')[0] === 'Fox', '零调用的 Fox 排第一')
ok(!names('treasure').includes('秋'), '秋 占 66% 调用，不算宝藏')
ok(board('treasure').excluded.some((e) => e.providerName === '秋'), '秋 在 excluded 里并给出原因')

console.log('[7] 余额续航：余额 ÷ 日均实付')
const rRows = board('runway').rows
ok(rRows.length === 1 && rRows[0].providerName === '秋', '只有 秋 同时有余额与消耗')
ok(near(rRows[0].quotaCny, 2.16 * 7.2, 0.02), `余额折人民币 ${rRows[0].quotaCny}`)
// 1M 输入 + 0.2M 输出，单价 0.0587 USD/Mtok × 7.2
const expectedSpend = (1 * 0.0587 + 0.2 * 0.0587) * 7.2
ok(near(rRows[0].spendCny, expectedSpend, 0.01), `实付花费 ${rRows[0].spendCny} ≈ ${expectedSpend.toFixed(3)}`)
ok(near(rRows[0].daysLeft, (2.16 * 7.2) / (expectedSpend / 30), 1), `续航 ${rRows[0].daysLeft} 天`)
const runwayExcluded = board('runway').excluded
ok(runwayExcluded.some((e) => e.providerName === 'Fox'), 'Fox 没消耗 → 排除')
ok(runwayExcluded.some((e) => e.providerName === 'X-AI' && e.reasons.includes('noQuota')), 'X-AI 没余额 → 排除')

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 条失败`)
process.exit(failed === 0 ? 0 : 1)
