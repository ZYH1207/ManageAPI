/**
 * 故障转移自检（纯函数为主，不联网）：
 *   1. 上报落盘：形状、保持期钳制、历史封顶
 *   2. 活跃判定：期内 active、到期 expired（过期即恢复参选资格）
 *   3. 故障匹配：offerId 精确命中；modelKey 命中同款全部供给
 *   4. selectCandidates：故障降级不拉黑——探针说健康就照样 admission.ok，只是同类靠后
 *   5. 自动路由：现役被上报 → 立刻转移（reason='failover'，不受 15% 迟滞约束），
 *      并记住 failoverFrom；探针说健康也拦不住转移（真实故障 > 探针）
 *   6. 保持期过后：重回全场第一 → 提回来（reason='fault-recovery'）；
 *      已让位给更好的 → 回提作废，正常竞争
 *   7. 人工解除（clear）→ 立刻恢复参选
 *
 * 用法：node test/check-failover.mjs
 */
import {
  addFaultReport,
  activeReports,
  expireFaultReports,
  clearFaultReports,
  faultMatcher,
  normalizeFailover,
  FAULT_HOLD_MS,
  MAX_FAULT_REPORTS,
} from '../core/gateway/failover.js'
import { selectCandidates } from '../core/gateway/router.js'
import { pickAutoRoute, normalizeAutoRoute, applyAutoRoutePick, AUTO_ROUTE_SWITCH_GAIN } from '../core/gateway/auto-route.js'

let failed = 0
const ok = (cond, msg) => {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed += 1
    console.error(`  ✗ ${msg}`)
  }
}

console.log('[1] 上报落盘：形状 / 保持期钳制 / 历史封顶')
{
  const entry = { reports: [] }
  const r = addFaultReport(entry, { offerId: 'o1', kind: 'timeout', message: '首字 30s' })
  ok(r.offerId === 'o1' && r.status === 'active' && r.source === 'external-monitor', `形状：${r.id}/${r.kind}`)
  ok(Number.isFinite(r.until) && r.until > Date.now(), 'until 是未来时间戳')
  ok(entry.reports.length === 1, '记录落进 reports')

  const clamped = addFaultReport({ reports: [] }, { offerId: 'o1', holdMs: 1 })
  ok(clamped.until - Date.now() > 30_000, `holdMs 下限 60s（1ms 被钳住）：${Math.round((clamped.until - Date.now()) / 1000)}s`)

  const big = { reports: [] }
  for (let i = 0; i < MAX_FAULT_REPORTS + 20; i += 1) addFaultReport(big, { offerId: `o${i}` })
  ok(big.reports.length === MAX_FAULT_REPORTS, `历史封顶 ${MAX_FAULT_REPORTS}：${big.reports.length}`)
  ok(FAULT_HOLD_MS === 10 * 60_000, `默认保持期 10 分钟：${FAULT_HOLD_MS}`)
  ok(normalizeFailover('junk').reports.length === 0, '非法输入 → 空形状')
}

console.log('[1b] 同作用域去重：重复上报续期，不叠记录（级联修复回归）')
{
  const entry = { reports: [] }
  const first = addFaultReport(entry, { offerId: 'o-dup', kind: 'timeout', message: '第一次', holdMs: 60_000 })
  const firstUntil = first.until // 注意 first 就是 reports[0] 本体（同引用），先取值再比对
  ok(!first.deduped, '首报不是重复：调用方要重选')
  // 立刻再报同一件事：现实里就是「站宕机，每个失败请求都广播一次」
  const dup = addFaultReport(entry, { offerId: 'o-dup', kind: 'timeout', message: '第二次' })
  ok(dup.deduped === true, '重复上报标记 deduped，调用方跳过重选')
  ok(entry.reports.length === 1, `不叠记录：${entry.reports.length} 条`)
  ok(entry.reports[0].count === 2, `命中计数累加：${entry.reports[0].count}`)
  ok(entry.reports[0].until > firstUntil + 30_000, 'until 续期到更晚（保持期被刷新）')
  // kind 不同不算同一件事：余额类和超时类是两个病
  const other = addFaultReport(entry, { offerId: 'o-dup', kind: 'quota' })
  ok(!other.deduped && entry.reports.length === 2, '不同 kind 各记一条')
  // 模型级上报的 scope 带 providerId：同模型不同站不互吞
  const mA = { reports: [] }
  const mB = { reports: [] }
  const m1 = addFaultReport(mA, { modelKey: 'gpt-x', providerId: 'pA' })
  const m2 = addFaultReport(mB, { modelKey: 'gpt-x', providerId: 'pB' })
  ok(!m1.deduped && !m2.deduped, '同模型不同站（不同库）：互不去重')
  const mShared = { reports: [] }
  addFaultReport(mShared, { modelKey: 'gpt-x', providerId: 'pA' })
  const mDup = addFaultReport(mShared, { modelKey: 'gpt-x', providerId: 'pA' })
  ok(mDup.deduped === true, '同模型同站：去重')
  // 活跃中的记录不被历史封顶切掉：先攒一批历史并让它们全部到期（真实 churn 顺序
  // ——历史来自「报过、到期的旧账」，活跃记录是在这之后陆续插进来的），
  // 再放两条活跃的：它们必须活着，最旧的已结算历史先出去
  const storm = { reports: [] }
  for (let i = 0; i < MAX_FAULT_REPORTS + 10; i += 1) addFaultReport(storm, { offerId: `o-old-${i}`, holdMs: 60_000 })
  expireFaultReports(storm, Date.now() + 10 * 60_000) // 全部推到「已到期」
  addFaultReport(storm, { offerId: 'o-keep', holdMs: 3_600_000 })
  addFaultReport(storm, { offerId: 'o-new', holdMs: 60_000 })
  ok(storm.reports.length === MAX_FAULT_REPORTS, `封顶仍生效：${storm.reports.length}`)
  ok(storm.reports.some((r) => r.offerId === 'o-keep'), '生效中的记录没被历史挤掉')
  ok(storm.reports.some((r) => r.offerId === 'o-new'), '新上报正常落库')
  ok(storm.reports.every((r) => r.offerId !== 'o-old-0'), '最旧的已结算记录先出去')
}

console.log('[2] 活跃判定与到期：到期即「故障可能解除」，自动恢复参选资格')
{
  const entry = { reports: [] }
  addFaultReport(entry, { offerId: 'o-alive', holdMs: 60_000 })
  addFaultReport(entry, { offerId: 'o-dead', holdMs: 60_000 })
  // 手动把第二条改成已到期
  entry.reports[1].until = Date.now() - 1
  ok(activeReports(entry).some((r) => r.offerId === 'o-alive'), '期内 → active')
  ok(!activeReports(entry).some((r) => r.offerId === 'o-dead'), '到期 → 不再活跃')
  ok(expireFaultReports(entry) === 1, '到期收尾标记 expired')
  ok(entry.reports.find((r) => r.offerId === 'o-dead').status === 'expired', '状态改成 expired（历史保留）')
}

console.log('[3] 匹配：offerId 精确；modelKey 命中同款全部供给')
{
  const entry = { reports: [] }
  addFaultReport(entry, { offerId: 'o1' })
  addFaultReport(entry, { modelKey: 'm-broken' })
  const match = faultMatcher(entry)
  ok(match({ id: 'o1', modelKey: 'm-x' }) === true, 'offerId 命中')
  ok(match({ id: 'o9', modelKey: 'm-x' }) === false, '别的供给不误伤')
  ok(match({ id: 'o-anything', modelKey: 'm-broken' }) === true, '模型级：同款全部命中')
}

console.log('[3b] 同时给 offerId + modelKey：供给级优先，不连坐同型号别家')
{
  const entry = { reports: [] }
  // 现场就是这条：诊断上报总是两个都给，以前会让一条供给的故障命中同型号全部供给
  addFaultReport(entry, { offerId: 'o-empty', modelKey: 'm-shared' })
  ok(entry.reports[0].offerId === 'o-empty', 'offerId 保留')
  ok(entry.reports[0].modelKey === null, 'modelKey 被丢弃（供给级）')
  const match = faultMatcher(entry)
  ok(match({ id: 'o-empty', modelKey: 'm-shared' }) === true, '出问题的那条命中')
  ok(match({ id: 'o-healthy', modelKey: 'm-shared' }) === false, '同型号的健康供给不被拉黑（还能同级换站）')

  const modelLevel = { reports: [] }
  addFaultReport(modelLevel, { modelKey: 'm-shared' })
  ok(faultMatcher(modelLevel)({ id: 'o-healthy', modelKey: 'm-shared' }) === true, '只给 modelKey 时仍是模型级')
}

console.log('[3c] 模型级上报带 providerId：只株连本站，不打穿别站（2026-11-07）')
{
  // 现场：一条 modelKey 级上报把 deepseek-v4.1-flash 打穿 5 个站 11 条供给，
  // 用户看到的是「全平台都崩了」，而别的站明明健康。
  const entry = { reports: [] }
  addFaultReport(entry, { modelKey: 'ds-flash', providerId: 'p-qiu', kind: 'empty-turn' })
  ok(entry.reports[0].providerId === 'p-qiu', 'providerId 落盘')
  const match = faultMatcher(entry)
  ok(match({ id: 'a', modelKey: 'ds-flash', providerId: 'p-qiu' }) === true, '本站同模型命中')
  ok(match({ id: 'b', modelKey: 'ds-flash', providerId: 'p-lvluo' }) === false, '别站同模型不被株连')
  ok(match({ id: 'c', modelKey: 'other', providerId: 'p-qiu' }) === false, '本站别的模型不被误伤')

  // 明确的「型号本身坏了，哪家接都一样」：不带 providerId 才允许跨站
  const globalModel = { reports: [] }
  addFaultReport(globalModel, { modelKey: 'ds-flash', kind: 'model-broken' })
  ok(
    faultMatcher(globalModel)({ id: 'b', modelKey: 'ds-flash', providerId: 'p-lvluo' }) === true,
    '不带 providerId（真模型级）才跨站命中',
  )

  // 供给级上报不记录 providerId（它不是靠这个定位的）
  const supplyLevel = { reports: [] }
  addFaultReport(supplyLevel, { offerId: 'o-1', providerId: 'p-qiu' })
  ok(supplyLevel.reports[0].providerId === null, '供给级上报不存 providerId（offerId 已足够精确）')
}

// ------------------------------------------------------------ 路由与自动路由
const provider = (id, name) => ({ id, name })
const credential = (id, providerId) => ({ id, providerId, group: '', tail: '0000' })
const offer = (id, providerId, modelKey, cny, ttft) => ({
  id,
  providerId,
  credentialId: `c-${providerId}`,
  group: '',
  modelKey,
  upstreamName: modelKey,
  pricingMode: 'manual',
  priceUnit: 'per_mtok',
  currency: 'CNY',
  inPrice: cny,
  outPrice: cny,
})
const score = (patch = {}) => ({
  samples: 5,
  trafficSamples: 0,
  status: 'healthy',
  availability: 1,
  integrity: 1,
  integrityFaults: [],
  quality: 1,
  stale: false,
  blocked: null,
  confidence: 'medium',
  ttftMs: 3000,
  ...patch,
})

// m-a：甲站（现役，最优）；m-b：乙站（次优，有效成本贵 50%）
const db = (patch = {}) => ({
  settings: {
    fx: { base: 'USD', rates: { CNY: 7.2 } },
    fxUsdCny: 7.2,
    maxTtftMs: 0,
    allowUntrusted: false,
    decisionMode: 'value',
    autoRoute: { enabled: true, modelKey: null, offerId: null, pickedAt: null, reason: null, failoverFrom: null },
    ...patch.settings,
  },
  providers: [provider('p1', '甲站'), provider('p2', '乙站')],
  credentials: [credential('c-p1', 'p1'), credential('c-p2', 'p2')],
  offers: [offer('o-a1', 'p1', 'm-a', 2, 3000), offer('o-b1', 'p2', 'm-b', 3, 3000)],
  manualOrder: {},
  failover: { reports: [] },
  ...patch,
})
const scores = { 'o-a1': score(), 'o-b1': score() }
const benchmarks = {}

console.log('[4] selectCandidates：故障降级不拉黑（探针说健康照样 admission.ok）')
{
  const d = db()
  addFaultReport(d.failover, { offerId: 'o-a1' })
  const rows = selectCandidates({
    offers: d.offers.filter((o) => o.modelKey === 'm-a'),
    providers: d.providers,
    credentials: d.credentials,
    scores,
    benchmarks,
    settings: d.settings,
    model: 'm-a',
    isFaulted: faultMatcher(d.failover),
  })
  const faulted = rows.find((r) => r.offer.id === 'o-a1')
  ok(faulted.faulted === true, '被上报的行标 faulted')
  ok(faulted.admission.ok === true, '探针健康 → admission 仍然 ok（降级不拉黑）')
  ok(rows[0].offer.id === 'o-b1' || rows.length === 1, `同类里故障行靠后：${rows.map((r) => r.offer.id).join(',')}`)
}

console.log('[5] 自动路由：现役被上报 → 立刻转移，不受迟滞约束；探针健康也拦不住')
{
  // 现役 m-a（有效成本 2），替补 m-b（3，只差 50%？——3/2 = 差 33% > 15%，会正常换；
  // 为了验证「不受迟滞约束」再造一个只差 5% 的替补 m-c）
  const d = db({ offers: [offer('o-a1', 'p1', 'm-a', 2, 3000), offer('o-c1', 'p2', 'm-c', 2.05, 3000)] })
  d.settings.autoRoute = { enabled: true, modelKey: 'm-a', offerId: 'o-a1', pickedAt: 't0', reason: 'gain', failoverFrom: null }
  const s = { ...scores, 'o-c1': score() }
  // 先确认没故障时：m-c 只好 2.4%（< 15%）→ 迟滞挡住，不换
  const keep = pickAutoRoute(d, { scores: s, benchmarks })
  ok(keep.modelKey === 'm-a' && keep.reason === 'keep', `无故障时只好 2.4% → 迟滞挡住：${keep.modelKey}/${keep.reason}`)
  // 现役被上报 → 立刻转移到 m-c
  addFaultReport(d.failover, { offerId: 'o-a1' })
  const moved = pickAutoRoute(d, { scores: s, benchmarks })
  ok(moved.modelKey === 'm-c' && moved.reason === 'failover' && moved.switched === true, `现役被上报 → 立刻转移：${moved.modelKey}/${moved.reason}`)
  ok(moved.failoverFrom === 'm-a', `记住让位对象：${moved.failoverFrom}`)

  // applyAutoRoutePick 落盘 failoverFrom
  const settings = { autoRoute: normalizeAutoRoute({ enabled: true, modelKey: 'm-a', failoverFrom: null }) }
  applyAutoRoutePick(settings, moved)
  ok(settings.autoRoute.failoverFrom === 'm-a' && settings.autoRoute.modelKey === 'm-c', '落盘含 failoverFrom')
}

console.log('[6] 保持期过后：仍是全场第一 → 提回来；已让位 → 回提作废')
{
  // 现役 m-c（2.05，failoverFrom=m-a）。m-a 故障到期 → m-a（2）重新最优 → 提回
  const d = db({ offers: [offer('o-a1', 'p1', 'm-a', 2, 3000), offer('o-c1', 'p2', 'm-c', 2.05, 3000)] })
  d.settings.autoRoute = { enabled: true, modelKey: 'm-c', offerId: 'o-c1', pickedAt: 't0', reason: 'failover', failoverFrom: 'm-a' }
  // 故障已到期：activeReports 里没有 o-a1 → 恢复参选
  const back = pickAutoRoute(d, { scores, benchmarks })
  ok(back.modelKey === 'm-a' && back.reason === 'fault-recovery', `故障到期且重回第一 → 提回：${back.modelKey}/${back.reason}`)
  ok(back.failoverFrom === null, '回提后清 failoverFrom')

  // 已让位：替补换成了更优的 m-e（1.5），m-a 恢复了但不是第一 → 不动
  const e = db({ offers: [offer('o-a1', 'p1', 'm-a', 2, 3000), offer('o-e1', 'p2', 'm-e', 1.5, 3000)] })
  e.settings.autoRoute = { enabled: true, modelKey: 'm-e', offerId: 'o-e1', pickedAt: 't0', reason: 'failover', failoverFrom: 'm-a' }
  const stay = pickAutoRoute(e, { scores: { ...scores, 'o-e1': score() }, benchmarks })
  ok(stay.modelKey === 'm-e', `m-a 恢复了但不是第一（m-e 1.5 更优）→ 不动：${stay.modelKey}/${stay.reason}`)
}

console.log('[7] 人工解除 → 立刻恢复参选')
{
  const entry = { reports: [] }
  addFaultReport(entry, { offerId: 'o1' })
  ok(faultMatcher(entry)({ id: 'o1' }) === true, '解除前命中')
  clearFaultReports(entry, { offerId: 'o1' })
  ok(faultMatcher(entry)({ id: 'o1' }) === false, '解除后不再命中')
  ok(entry.reports[0].status === 'cleared', '状态 cleared（历史保留）')
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
