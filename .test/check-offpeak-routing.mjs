// 谷段按谷价选站：网关（后台决策预览）与页面必须同口径。
//
// 全程使用确定性虚构夹具（.test/lib/fixture.mjs），不读取、不复制本机真实数据目录。
// 时段相关断言拆成两部分：
//   1. 纯函数部分（不依赖系统时间）：指定 slot='offpeak' / 'peak'，验证谷价确实改变排头；
//      复用 check-decision-slot.mjs 的同一份样例口径。
//   2. daemon 部分：验证老参数 settings.offPeakRouting 已不存在、PATCH 它也不会生效，
//      以及 decisions[].slot 与当前时段判定一致。
import { selectCandidates } from '../core/router.js'
import { peakStateAt } from '../core/peak.js'
import { api, eq, failures, ok, startDaemon, tmpHome } from './lib/harness.mjs'
import { healthyProbes, TEST_MODEL, writeFixture } from './lib/fixture.mjs'

const MODEL = TEST_MODEL
const now = new Date().toISOString()

// ── 1. 纯函数：指定时段下谷价确实改变排头 ────────────────────────────────
// 挂谷价的站：原价 1/4、倍率 0.09 → 标价 0.18/0.72，峰价还原为 0.18（谷价 0.09）
// 按官方峰价卖的站：标价 0.13/0.52，没有谷价
const offpeakOffer = {
  id: 'o_off',
  providerId: 'p_off',
  credentialId: 'c_off',
  modelKey: MODEL,
  upstreamName: MODEL,
  pricingMode: 'manual',
  priceUnit: 'per_mtok',
  currency: 'USD',
  currencySource: 'custom',
  inPrice: 0.18,
  outPrice: 0.72,
  ratio: 0.09,
  siteBaseIn: 1,
  siteBaseOut: 4,
  ratioSource: 'site',
}
const peakOffer = {
  id: 'o_peak',
  providerId: 'p_peak',
  credentialId: 'c_peak',
  modelKey: MODEL,
  upstreamName: MODEL,
  pricingMode: 'manual',
  priceUnit: 'per_mtok',
  currency: 'USD',
  currencySource: 'custom',
  inPrice: 0.13,
  outPrice: 0.52,
  ratio: 1,
  siteBaseIn: 2,
  siteBaseOut: 8,
  ratioSource: 'site',
}
const pureProviders = [
  { id: 'p_off', name: '挂谷价站' },
  { id: 'p_peak', name: '峰价站' },
]
const pureCredentials = [
  { id: 'c_off', providerId: 'p_off', group: '' },
  { id: 'c_peak', providerId: 'p_peak', group: '' },
]
const healthy = { status: 'healthy', samples: 5, availability: 0.99, quality: 1, confidence: 'high', ttftMs: 100 }
const pureScores = { o_off: healthy, o_peak: healthy }
const pureBenchmarks = {
  [MODEL]: { in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'USD', source: 'reference:test' },
}
const pureSettings = {
  blendInputWeight: 0.25,
  fx: { base: 'USD', rates: { USD: 1, CNY: 7.2 } },
  decisionMode: 'value',
  costBasis: 'conservative',
  costProfile: { mode: 'legacy', inputShare: 'auto', cacheDiscount: 0.9, cacheDiscountEnabled: true },
}

const headFor = (slot) => {
  const rows = selectCandidates({
    offers: [structuredClone(offpeakOffer), structuredClone(peakOffer)],
    providers: pureProviders,
    credentials: pureCredentials,
    scores: pureScores,
    benchmarks: pureBenchmarks,
    settings: pureSettings,
    model: MODEL,
    order: [],
    profiles: {},
    slot,
  })
  return {
    head: rows[0]?.offer.id ?? null,
    rows,
  }
}

const peakRun = headFor('peak')
const offRun = headFor('offpeak')
eq(peakRun.head, 'o_peak', '峰段口径：按峰价卖的站排头')
eq(offRun.head, 'o_off', '谷段口径：挂谷价的站排头（谷价确实改变名次）')
ok(
  offRun.head !== peakRun.head,
  '峰/谷两个口径排头不同（说明时段口径真的在起作用）',
)
const offRow = offRun.rows.find((r) => r.offer.id === 'o_off')
ok(offRow?.hasOffPeak === true, '挂谷价的站带 hasOffPeak')
ok(Number.isFinite(offRow?.sortValueOff), '挂谷价的站带 sortValueOff，前端能自己复算排头')
ok(offRow?.sortValueOff < offRow?.sortValue, '谷段排序键低于峰段排序键')
const peakRow = peakRun.rows.find((r) => r.offer.id === 'o_peak')
ok(peakRow?.hasOffPeak === false && peakRow?.sortValueOff === null, '按峰价卖的站不凭空造谷价')

// ── 2. daemon：老开关已移除、PATCH 不生效、slot 与时段一致 ────────────────
const home = await tmpHome('mapi-offpeak-')
const providers = [
  { id: 'p_off', name: '挂谷价站', baseUrl: 'https://off.example.invalid/v1', kind: 'sub2api', priceCurrency: 'USD', priceCurrencySource: 'declared', note: '', createdAt: now, updatedAt: now },
  { id: 'p_peak', name: '峰价站', baseUrl: 'https://peak.example.invalid/v1', kind: 'sub2api', priceCurrency: 'USD', priceCurrencySource: 'declared', note: '', createdAt: now, updatedAt: now },
]
const credentials = [
  { id: 'c_off', providerId: 'p_off', label: '默认', secret: null, tail: '1001', group: '', createdAt: now },
  { id: 'c_peak', providerId: 'p_peak', label: '默认', secret: null, tail: '1002', group: '', createdAt: now },
]
const offers = [offpeakOffer, peakOffer].map((o) => ({
  ...o,
  benchmarkKey: null,
  listedAt: now,
  updatedAt: now,
}))
const probes = [
  ...healthyProbes(offers[0], { cacheHitRate: 0 }),
  ...healthyProbes(offers[1], { cacheHitRate: 0 }),
]
const benchmarks = {
  [MODEL]: { display: 'Demo Model', in: 2, out: 8, offPeakIn: 1, offPeakOut: 4, currency: 'USD', source: 'reference:test', updatedAt: now },
}
await writeFixture(home, { providers, credentials, offers, probes, benchmarks })

const daemon = await startDaemon({ home, port: Number(process.env.MANAGE_API_TEST_APP_PORT) || 4500 })
try {
  const base = daemon.base
  const on = await api('GET', '/api/state', undefined, base)
  console.log(`\n=== 口径：peak.state=${on.peak?.state}，settings.offPeakRouting=${on.settings?.offPeakRouting}`)
  eq(on.settings?.offPeakRouting, undefined, '没有「谷段按谷价选站」开关了（settings 里不再有这个键）')
  const expectedSlot = peakStateAt(new Date()) === 'offpeak' ? 'offpeak' : 'peak'
  const slotsOn = (on.decisions || []).map((d) => d.slot)
  ok(
    slotsOn.length > 0 && slotsOn.every((s) => s === expectedSlot),
    'decisions[].slot 与当前峰值判定一致',
    `期望 ${expectedSlot}，实际 ${[...new Set(slotsOn)].join(',')}`,
  )

  // 当前若正好是谷段，顺带核对 daemon 的选站与纯函数一致
  if (expectedSlot === 'offpeak') {
    const d = on.decisions.find((x) => x.modelKey === MODEL)
    eq(d?.chosenOfferId, 'o_off', '谷段时 daemon 选中的就是谷价排头')
  }

  // 老前端/老脚本可能还在 PATCH 这个键：服务端应该当无事发生，口径不能被人为改回峰价
  const patched = await api('PATCH', '/api/settings', { offPeakRouting: false }, base)
  console.log(`\n=== 发一个老的 offPeakRouting=false：settings.offPeakRouting=${patched.settings?.offPeakRouting}`)
  eq(patched.settings?.offPeakRouting, undefined, '这个键不会被写进 settings')
  const slotsAfter = (patched.decisions || []).map((d) => d.slot)
  ok(
    slotsAfter.length > 0 && slotsAfter.every((s) => s === expectedSlot),
    '口径仍跟着当前时段走，不受老参数影响',
    [...new Set(slotsAfter)].join(','),
  )
} finally {
  await daemon.stop()
}

if (failures() > 0) {
  console.log(`\n失败 ${failures()} 项`)
  process.exit(1)
}
console.log('\n全部通过')
