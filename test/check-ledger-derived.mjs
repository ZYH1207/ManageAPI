/**
 * 站点账单反推价自检（纯函数，Node 直接跑，不需要 daemon / 浏览器）。
 *
 * 要钉住的几件事：
 *   A. 跨天合并没有变成「简单平均」：实付单价按 token 加权，原价/倍率取最新那天；
 *   B. 样本太少的行必须标 low（1 条 431 token 的样本推不出任何单价，不许当结论）；
 *   C. 「采集状态」以站点自己报的记录为准：没有记录是 unknown、失败是 failed，
 *      **绝不拿 ledgerSyncedAt 冒充成功**（全站 401 时它照样每 10 分钟刷新）；
 *   D. 凭证过期要说清「距今几天没数据」；
 *   E. 与台账比对只在同站同模型、且两边都有数时才出结论，缺数返回 null 不猜。
 *
 * 用法：node test/check-ledger-derived.mjs
 */
import { readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const mod = await import(join(root, 'core', 'pricing', 'ledger-derived.js'))
const ledger = await import(join(root, 'core', 'ledger', 'site-ledger.js'))

let pass = 0
let fail = 0
const ok = (label, detail) => {
  pass += 1
  console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`)
}
const bad = (label, detail) => {
  fail += 1
  console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
}
const eq = (label, got, want) => {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  if (a === b) ok(label, a)
  else bad(label, `期望 ${b}，实际 ${a}`)
}

const NOW = new Date('2026-12-08T12:00:00Z')

function row(over) {
  return {
    model: 'deepseek-v4.1-flash',
    groupId: 7,
    group: '默认',
    groupLabel: '默认',
    billUnit: 'token',
    rate: 0.8,
    rateSet: [0.8],
    requests: 10,
    inputTokens: 1000000,
    outputTokens: 200000,
    cacheReadTokens: 500000,
    cacheCreationTokens: 0,
    totalTokens: 1700000,
    actualCost: 0.5,
    baseIn: 2,
    baseOut: 8,
    ...(over || {}),
  }
}

function db(over) {
  return {
    providers: [
      { id: 'p1', name: '秋', ledgerStatus: { at: '2026-12-08T10:00:00Z', ok: true, error: '', httpStatus: null } },
      { id: 'p2', name: '北辰', ledgerStatus: { at: '2026-12-08T10:00:00Z', ok: false, error: 'Key 无效或无权限（HTTP 401）：TOKEN_EXPIRED', httpStatus: 401 } },
      { id: 'p3', name: '格子云' },
    ],
    ledger: {
      p1: {
        '2026-12-07': { day: '2026-12-07', at: '2026-12-07T15:00:00Z', rows: [row({ requests: 10, actualCost: 0.5, totalTokens: 1700000 })] },
        '2026-12-08': { day: '2026-12-08', at: '2026-12-08T10:00:00Z', rows: [row({ requests: 30, actualCost: 1.5, totalTokens: 1700000, baseIn: 2.5, rate: 0.5, rateSet: [0.5] })] },
        '2026-11-20': { day: '2026-11-20', at: '2026-11-20T10:00:00Z', rows: [row({ requests: 99 })] },
      },
      p2: {
        '2026-11-30': { day: '2026-11-30', at: '2026-11-30T10:00:00Z', rows: [row({ requests: 5 })] },
      },
      ...(over || {}),
    },
  }
}

// ── 窗口 ────────────────────────────────────────────────────────────
{
  const w = mod.windowDays(3, NOW)
  eq('窗口：含今天的 3 天、新的在前', w, ['2026-12-08', '2026-12-07', '2026-12-06'])
  eq('距今天数', [mod.ageDays('2026-12-08', NOW), mod.ageDays('2026-12-05', NOW)], [0, 3])
}

// ── 跨天合并 ────────────────────────────────────────────────────────
{
  const out = mod.deriveLedgerPricing(db(), { days: 7, now: NOW })
  const r = out.rows.find((x) => x.providerId === 'p1')
  eq('同站同组同模型跨天合成一行', out.rows.filter((x) => x.providerId === 'p1').length, 1)
  eq('样本（请求数）累加', r.samples, 40)
  // 实付单价 = 总实付 ÷ 总 token = (0.5+1.5) / (1.7e6*2) * 1e6 = 0.588235…
  const paid = Math.round((2.0 / 3400000) * 1e6 * 1e6) / 1e6
  eq('实付单价按 token 加权（不是两天单价简单平均）', r.paidPerMtok, paid)
  eq('原价/倍率取最新那天（12-08 的 2.5 / 0.5）', [r.baseIn, r.rate], [2.5, 0.5])
  eq('倍率变化被记录（rateSet 出多个值 → rateChanged）', [r.rateChanged, r.rateSet], [true, [0.5, 0.8]])
  eq('缓存命中率 = cache_read ÷ (input + cache_read)（input 不含缓存）', r.cacheHitRate, 0.3333)
  eq('窗口覆盖范围', r.window, { from: '2026-12-07', to: '2026-12-08', days: 2 })
  eq('窗口外的旧账不参与（11-20 的 99 条没被算进来）', r.samples < 99, true)
  eq('样本够 → confidence ok', r.confidence, 'ok')
}

// ── 样本不足降级 ────────────────────────────────────────────────────
{
  const out = mod.deriveLedgerPricing(db({ p1: { '2026-12-08': { day: '2026-12-08', at: '2026-12-08T10:00:00Z', rows: [row({ requests: 1, totalTokens: 431, actualCost: 0.0001 })] } } }), { days: 7, now: NOW })
  const r = out.rows.find((x) => x.providerId === 'p1')
  eq('只有 1 条样本 → confidence low（不许拿 1 条下结论）', r.confidence, 'low')
}

// ── 采集状态：不许拿「跑过」冒充「拉到了」 ──────────────────────────
{
  const out = mod.deriveLedgerPricing(db(), { days: 7, now: NOW })
  const good = out.collection.find((c) => c.providerId === 'p1')
  const broken = out.collection.find((c) => c.providerId === 'p2')
  const unknown = out.collection.find((c) => c.providerId === 'p3')
  eq('采集成功 → status ok', good.status, 'ok')
  eq('采集失败 → status failed，并带 HTTP 401 与错误原文', [broken.status, broken.httpStatus], ['failed', 401])
  if (broken.lastError.includes('TOKEN_EXPIRED')) ok('失败原因原样保留（TOKEN_EXPIRED 可读）')
  else bad('失败原因', broken.lastError)
  eq('没有采集记录 → unknown（不是 ok）', unknown.status, 'unknown')
  eq('北辰最后有数据是 11-30 → staleDays 8 天、已过期', [broken.lastDayWithRows, broken.staleDays, broken.stale], ['2026-11-30', 8, true])
  eq('秋最新有数据是今天 → 不 stale', [good.lastDayWithRows, good.stale], ['2026-12-08', false])
}

// ── 空库不崩 ────────────────────────────────────────────────────────
{
  const out = mod.deriveLedgerPricing({ providers: [], ledger: {} }, { days: 7, now: NOW })
  eq('空库：rows/collection 都是空数组，窗口照给', [out.rows.length, out.collection.length, out.window.days], [0, 0, 7])
}

// ── 与台账比对 ──────────────────────────────────────────────────────
{
  const out = mod.deriveLedgerPricing(db(), { days: 7, now: NOW })
  const r = out.rows.find((x) => x.providerId === 'p1')
  const same = mod.compareWithOffer(r, { inPrice: 2.5, outPrice: 8 })
  eq('原价与台账一致 → 偏差 0、不超容差', [same.diffs.length, Math.round(same.worstPct), same.over], [2, 0, false])
  const off = mod.compareWithOffer(r, { inPrice: 1.25, outPrice: 8 })
  eq('台账只有一半 → 标出偏差（100%）且 over', [Math.round(off.worstPct), off.over], [100, true])
  eq('台账没填价 → 返回 null（不猜）', mod.compareWithOffer(r, { inPrice: null, outPrice: null }), null)
  eq('生图（按张计费）不参与比对', mod.compareWithOffer({ ...r, billUnit: 'image' }, { inPrice: 2.5, outPrice: 8 }), null)
}

// ── 空壳天不许钉死（秋/rapid 停在 12-06 的直接原因）────────────────────
{
  const db2 = { ledger: {}, providers: [] }
  const empty = ledger.applyLedgerDay(db2, 'p1', '2026-12-07', [])
  const shellRows = db2.ledger.p1['2026-12-07'].rows.length
  // 第二次带真实行、**不带 force**：必须覆盖，否则夜里采空一次就永久为空
  const filled = ledger.applyLedgerDay(db2, 'p1', '2026-12-07', [{ model: 'm', requests: 3 }])
  eq('空壳天写进去时 rows 为空', shellRows, 0)
  eq('空壳天后续不带 force 也能被真实数据覆盖', [empty.written, filled.written, db2.ledger.p1['2026-12-07'].rows.length], [true, true, 1])
  // 已有数据的照样跳过（不白刷历史）
  const again = ledger.applyLedgerDay(db2, 'p1', '2026-12-07', [{ model: 'm', requests: 9 }])
  eq('已有数据的历史天仍然跳过（reason=exists）', [again.written, again.reason], [false, 'exists'])
}

// ── 站点自报首字/耗时（first_token_ms / duration_ms）──────────────────────
{
  const rows = ledger.aggregateLedgerItems([
    { model: 'm1', requests: 1, input_tokens: 100, output_tokens: 10, first_token_ms: 3717, duration_ms: 10446 },
    { model: 'm1', requests: 1, input_tokens: 200, output_tokens: 20, first_token_ms: 2000, duration_ms: 6000 },
    { model: 'm2', requests: 1, input_tokens: 10, output_tokens: 1 },
  ], new Map())
  const m1 = rows.find((r) => r.model === 'm1')
  const m2 = rows.find((r) => r.model === 'm2')
  eq('站点账单首字按样本取均值', m1.avgFirstTokenMs, 2859)
  eq('站点账单总耗时取均值', m1.avgDurationMs, 8223)
  eq('没有耗时的行给 null（不拿网关探测值冒充）', [m2.avgFirstTokenMs, m2.avgDurationMs, m2.timingSamples], [null, null, 0])
}

// ── 分组名缓存：换个名字但标出「来自缓存」────────────────────────────────
{
  const names = new Map([[105, { id: 105, name: '国模-007 p哥 dsv4.1', rate: 0.07 }]])
  const fresh = ledger.aggregateLedgerItems([{ model: 'm1', group_id: 105, input_tokens: 10 }], names)
  const cached = ledger.aggregateLedgerItems([{ model: 'm1', group_id: 105, input_tokens: 10 }], names, { groupFromCache: true })
  const unknown = ledger.aggregateLedgerItems([{ model: 'm1', group_id: 999, input_tokens: 10 }], names, { groupFromCache: true })
  eq('读到新分组表 → groupFromCache=false，名字正确', [fresh[0].group, fresh[0].groupFromCache], ['国模-007 p哥 dsv4.1', false])
  eq('用缓存换名 → 名字一致但标记 groupFromCache=true', [cached[0].group, cached[0].groupFromCache], ['国模-007 p哥 dsv4.1', true])
  eq('缓存里也没有的 group_id → 名字为空、不慌标（groupLabel 走「分组#999」）', [unknown[0].group, unknown[0].groupFromCache, unknown[0].groupLabel], [null, false, '分组#999'])
}

// ── 管理令牌状态 / 分组缓存接线（源码级，行为侧需要真站点才能跑）──────────
{
  const runnerSrc = await readFile(join(root, 'daemon', 'ledger-runner.js'), 'utf8')
  if (/live\.adminTokenStatus = \{[\s\S]{0,200}ok: false/.test(runnerSrc)) ok('管理令牌失败单独落库（adminTokenStatus.ok=false，不被 API Key 的 tokenStatus 掩盖）')
  else bad('管理令牌状态落库', 'missing')
  if (/live\.groupIndex = Object\.fromEntries/.test(runnerSrc)) ok('分组名映射成功时持久化到 provider.groupIndex')
  else bad('分组缓存写入', 'missing')
  if (/cachedGroups[\s\S]{0,300}groupFromCache = true/.test(runnerSrc)) ok('读分组表失败时回退缓存并标记 groupFromCache（失败不清空）')
  else bad('分组缓存回退', 'missing')
  if (/!groupIndexOk && adminError \?/.test(runnerSrc) && /分组表为空（令牌可用/.test(runnerSrc)) ok('令牌可用但分组表为空 ≠ 令牌失效（两种情况分开报）')
  if (/tokenListError[\s\S]{0,400}adminTokenStatus/.test(runnerSrc) || /primaryError = [\s\S]{0,80}tokenListError/.test(runnerSrc)) ok('令牌列表失败也计入管理令牌状态（两条调用合并判断）')
  else bad('空分组表区分', 'missing')
}

console.log(`\n${fail === 0 ? '✓ 全部通过' : '✗ 有失败'}（${pass} 项${fail ? `，${fail} 项失败` : ''}）`)
process.exit(fail === 0 ? 0 : 1)
