/**
 * 概览图花费（纯函数，不联网）：
 *   - spendSeries 是「站点账单」口径：和「真实花费」卡同一份数据，合计必须相等；
 *   - spendEstimateSeries 是 token 估算口径：只给监控页对数，不进图表。
 * 两个口径以前混用，图上「花费合计」和卡片差 2 倍多，这里锁死。
 *
 * 用法：node .test/check-spend-by-provider.mjs
 */
import { buildMonitorView } from '../core/monitor.js'

let failed = 0
const ok = (cond, msg) => {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed += 1
    console.error(`  ✗ ${msg}`)
  }
}

const today = new Date()
const pad = (n) => String(n).padStart(2, '0')
const dayKey = `${today.getFullYear()}-${pad(today.getMonth() + 1)}-${pad(today.getDate())}`

const bill = (cost, requests = 1) => ({
  [dayKey]: { actualCost: cost, totalCost: cost * 4, requests, fetchedAt: new Date().toISOString(), truncated: false, at: new Date().toISOString() },
})

const db = {
  settings: { fx: { rates: { CNY: 7 } }, blendInputWeight: 0.25 },
  providers: [
    { id: 'pa', name: '甲站', currency: 'CNY', unitPrice: 1 },
    { id: 'pb', name: '乙站', currency: 'CNY', unitPrice: 1 },
  ],
  offers: [
    { id: 'oa', providerId: 'pa', modelKey: 'm', upstreamName: 'm', pricingMode: 'manual', inPrice: 2, outPrice: 8, priceUnit: 'per_mtok', currency: 'CNY' },
    { id: 'ob', providerId: 'pb', modelKey: 'm', upstreamName: 'm', pricingMode: 'manual', inPrice: 2, outPrice: 8, priceUnit: 'per_mtok', currency: 'CNY' },
  ],
  monitor: {
    balance: [],
    rates: [],
    announcements: [],
    alerts: [],
    runs: [],
    snapshot: {},
    siteSpend: { pa: bill(0.3, 4), pb: bill(0.7, 6) },
  },
  credentials: [],
  manualOrder: {},
}

const usageData = {
  days: {
    [dayKey]: {
      'k1|pa|m': { requests: 1, errors: 0, input: 1e6, output: 0, cached: 0, cacheCreation: 0, inputIncludesCached: 0, latencySum: 0, latencyCount: 0, ttftSum: 0, ttftCount: 0 },
      'k1|pb|m': { requests: 1, errors: 0, input: 0, output: 1e6, cached: 0, cacheCreation: 0, inputIncludesCached: 0, latencySum: 0, latencyCount: 0, ttftSum: 0, ttftCount: 0 },
    },
  },
}

const view = buildMonitorView(db, { usageData, benchmarks: {}, days: 1 })
const point = view.spendSeries[0]

console.log('[1] 图表花费 = 站点账单，且按站点拆分')
{
  ok(point.byProvider.pa === 0.3, `甲站 ¥0.3（实际 ${point.byProvider.pa}）`)
  ok(point.byProvider.pb === 0.7, `乙站 ¥0.7（实际 ${point.byProvider.pb}）`)
  ok(point.cny === 1, `合计 ¥1（实际 ${point.cny}）`)
  ok(Object.keys(point.byProvider).length === 2, '两站各自独立，不合并')
}

console.log('[2] 图表合计 == 概览卡「真实花费」今日合计')
{
  const cardToday = Object.values(view.siteSpend.byProvider).reduce((sum, row) => sum + (row.today || 0), 0)
  ok(Math.abs(cardToday - point.cny) < 1e-9, `卡片今日 ${cardToday.toFixed(4)} / 图上今日 ${point.cny}`)
}

console.log('[3] 估算口径单独放 spendEstimateSeries，不进图表')
{
  const est = view.spendEstimateSeries[0]
  ok(est && Number.isFinite(est.cny) && est.cny > 0, `估算合计有数（${est && est.cny}）`)
  ok(point.cny !== undefined && est !== point, '两个数组不是同一个对象')
  ok(est.byProvider.pa !== undefined && est.byProvider.pb !== undefined, '估算也按站点拆分')
}

console.log('[4] 没有账单的站不出现在图表里')
{
  const empty = buildMonitorView(
    { ...db, providers: [...db.providers, { id: 'pc', name: '丙站', currency: 'CNY' }] },
    { usageData, benchmarks: {}, days: 1 },
  ).spendSeries[0]
  ok(!('pc' in (empty.byProvider || {})), '丙站没有账单 → 不进 byProvider')
}

console.log('')
if (failed === 0) console.log('全部通过 ✓')
else {
  console.error(`${failed} 项失败`)
  process.exitCode = 1
}
