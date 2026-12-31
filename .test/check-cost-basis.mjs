// 排序口径 = 路由口径：决策页顶部那个「排序口径」按钮写的是 settings.costBasis，
// 网关选站必须读同一个值，否则又会出现「表格第 1 行最便宜，当前却在第 7 行」。
//
// 全程使用确定性虚构夹具（.test/lib/fixture.mjs），不读取、不复制本机真实数据目录。
//
// 断言：
//   1. 默认 conservative：decisions[].basis 全是 conservative，选中的是保守排序键的排头
//   2. PATCH costBasis=measured 后：basis 全变 measured，选中的变成实测排序键的排头，
//      且两种口径的排头确实不同（说明这个开关真的改了路由，不只是改了显示）
//   3. 非法值回落 conservative（不静默切到另一种定价假设）
//   4. 前端拿到的 sortValueMeasured* 足以复算出同一个排头
import { api, eq, failures, ok, startDaemon, tmpHome } from './lib/harness.mjs'
import { healthyProbes, TEST_MODEL, writeFixture } from './lib/fixture.mjs'

const MODEL = TEST_MODEL
const now = new Date().toISOString()

/** 这条供给在这个口径下的排序键（与前端复算逻辑一致） */
const keyOf = (c, basis, slot) => {
  if (basis === 'measured') {
    const off = Number.isFinite(c.sortValueMeasuredOff) ? c.sortValueMeasuredOff : null
    const peak = Number.isFinite(c.sortValueMeasured) ? c.sortValueMeasured : null
    if (slot === 'offpeak' && off !== null) return off
    if (peak !== null) return peak
  }
  if (slot === 'offpeak' && c.hasOffPeak && Number.isFinite(c.sortValueOff)) return c.sortValueOff
  return c.sortValue
}

/** 前端复算的排头：可用优先 → 排序键 → 证据量多者先 */
const expectedHead = (decision, basis) => {
  const list = decision.candidates.slice().sort((a, b) => {
    if (a.routable !== b.routable) return a.routable ? -1 : 1
    const ka = Number.isFinite(keyOf(a, basis, decision.slot)) ? keyOf(a, basis, decision.slot) : Number.POSITIVE_INFINITY
    const kb = Number.isFinite(keyOf(b, basis, decision.slot)) ? keyOf(b, basis, decision.slot) : Number.POSITIVE_INFINITY
    if (ka !== kb) return ka - kb
    return (Number(b.samples) || 0) - (Number(a.samples) || 0)
  })
  return list[0]?.offerId ?? null
}

const home = await tmpHome('mapi-cost-basis-')

// 两家虚构站卖同一个模型：
//   A 名义倍率更低（0.5），但探针缓存命中率为 0 → 实测价 = 保守价
//   B 名义倍率略高（0.55），但缓存命中率 0.95 → 实测价明显更低
// 所以保守口径选 A，实测口径选 B，两种口径的排头必然不同。
const providers = [
  { id: 'p_a', name: '虚构站A', baseUrl: 'https://a.example.invalid/v1', kind: 'sub2api', priceCurrency: 'CNY', priceCurrencySource: 'declared', note: '', createdAt: now, updatedAt: now },
  { id: 'p_b', name: '虚构站B', baseUrl: 'https://b.example.invalid/v1', kind: 'sub2api', priceCurrency: 'CNY', priceCurrencySource: 'declared', note: '', createdAt: now, updatedAt: now },
]
const credentials = [
  { id: 'c_a', providerId: 'p_a', label: '默认', secret: null, tail: '0001', group: '', createdAt: now },
  { id: 'c_b', providerId: 'p_b', label: '默认', secret: null, tail: '0002', group: '', createdAt: now },
]
const offer = (id, providerId, credentialId, ratio) => ({
  id,
  providerId,
  credentialId,
  upstreamName: MODEL,
  modelKey: MODEL,
  group: '',
  inPrice: null,
  outPrice: null,
  ratio,
  siteRatio: ratio,
  ratioSource: 'site',
  pricingMode: 'ratio',
  benchmarkKey: null,
  currency: 'CNY',
  priceUnit: 'per_mtok',
  listedAt: now,
  updatedAt: now,
})
const offers = [offer('o_a', 'p_a', 'c_a', 0.5), offer('o_b', 'p_b', 'c_b', 0.55)]
const probes = [
  ...healthyProbes(offers[0], { cacheHitRate: 0 }),
  ...healthyProbes(offers[1], { cacheHitRate: 0.95 }),
]
const benchmarks = {
  [MODEL]: { display: 'Demo Model', in: 2, out: 8, offPeakIn: null, offPeakOut: null, currency: 'CNY', source: 'reference:test', updatedAt: now },
}

await writeFixture(home, { providers, credentials, offers, probes, benchmarks })

const daemon = await startDaemon({ home, port: Number(process.env.MANAGE_API_TEST_APP_PORT) || 4500 })
try {
  const base = daemon.base
  const before = await api('GET', '/api/state', undefined, base)
  const conservativeDecision = before.decisions.find((d) => d.modelKey === MODEL)
  ok(Boolean(conservativeDecision), '虚构模型出现在决策列表里')

  console.log(`\n=== 默认口径：settings.costBasis=${before.settings?.costBasis}，slot=${conservativeDecision?.slot}`)
  eq(before.settings?.costBasis, 'conservative', '默认按保守口径（不赌缓存命中）')
  ok(
    (before.decisions || []).every((d) => d.basis === 'conservative'),
    'decisions[].basis 与设置一致',
    [...new Set((before.decisions || []).map((d) => d.basis))].join(','),
  )
  eq(conservativeDecision?.chosenOfferId, 'o_a', '保守口径下选名义价更低的 A 站')
  const conservativeMismatch = (before.decisions || []).filter((d) => d.chosenOfferId !== expectedHead(d, 'conservative'))
  ok(
    conservativeMismatch.length === 0,
    '保守口径下选中的就是保守排序键排头（第 1 行 = 当前）',
    conservativeMismatch.map((d) => d.modelKey).join(',') || '全部一致',
  )

  const patched = await api('PATCH', '/api/settings', { costBasis: 'measured' }, base)
  const measuredDecision = patched.decisions.find((d) => d.modelKey === MODEL)
  console.log(`\n=== PATCH costBasis=measured：settings.costBasis=${patched.settings?.costBasis}`)
  eq(patched.settings?.costBasis, 'measured', '设置写进去了')
  ok(
    (patched.decisions || []).every((d) => d.basis === 'measured'),
    'decisions[].basis 全部变成 measured',
    [...new Set((patched.decisions || []).map((d) => d.basis))].join(','),
  )
  eq(measuredDecision?.chosenOfferId, 'o_b', '实测口径下改选缓存命中率更高的 B 站')
  const measuredMismatch = (patched.decisions || []).filter((d) => d.chosenOfferId !== expectedHead(d, 'measured'))
  ok(
    measuredMismatch.length === 0,
    '实测口径下选中的就是实测排序键排头',
    measuredMismatch.map((d) => d.modelKey).join(',') || '全部一致',
  )
  ok(
    conservativeDecision?.chosenOfferId !== measuredDecision?.chosenOfferId,
    '两种口径的排头不同（说明这个开关真的改了路由）',
    `${conservativeDecision?.chosenOfferId} → ${measuredDecision?.chosenOfferId}`,
  )

  const rowB = measuredDecision?.candidates.find((c) => c.offerId === 'o_b')
  ok(
    Number.isFinite(rowB?.sortValueMeasured) && rowB.sortValueMeasured < rowB.sortValue,
    '页面拿得到 sortValueMeasured，且实测排序键低于保守排序键',
    `conservative=${rowB?.sortValue} measured=${rowB?.sortValueMeasured}`,
  )

  const bad = await api('PATCH', '/api/settings', { costBasis: 'whatever' }, base)
  console.log(`\n=== PATCH 非法值：settings.costBasis=${bad.settings?.costBasis}`)
  eq(bad.settings?.costBasis, 'conservative', '非法值回落保守口径，不会静默切到实测')
} finally {
  await daemon.stop()
}

if (failures() > 0) {
  console.log(`\n失败 ${failures()} 项`)
  process.exit(1)
}
console.log('\n全部通过')
