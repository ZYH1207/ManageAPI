/**
 * ingest 去重 + 缓存异常截断（2026-12-09 实测踩过）。
 *
 * 两件真事（数据都来自真实审计日志，不是推测）：
 *   1. 同一笔账被报两次：12-08 重复 639/2606（24.5%）、12-09 重复 239/860（27.8%），
 *      当日 token 合计虚高约 28%——面板「今日 5.6 亿 token」里就有这部分影子账。
 *   2. cached 荒谬：存在单条 inputTokens=3506 / cachedTokens=369152（105 倍），
 *      当天 cached 占总 token 的 97.8%，命中率会算出 10537% 这种数字。
 *
 * 这里钉住：同签名第二次必须 deduped、不同 ts 不许误杀、无 ts 不参与去重、
 * 缓存读按净值截断且计数、命中率恒 ≤ 100%。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failed = 0
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed += 1
    console.log(`  ✗ ${msg}${extra ? ` — ${extra}` : ''}`)
  }
}

// 先指到临时目录再 import（静态 import 会先跑完模块初始化，store 会缓存真实 ~/.manage-api）
const home = await mkdtemp(join(tmpdir(), 'ingest-dedupe-'))
process.env.MANAGE_API_HOME = home

const {
  ingestSignature,
  createIngestDeduper,
  resolveDedupeHours,
  DEFAULT_INGEST_DEDUPE_HOURS,
} = await import('../daemon/ingest-dedupe.js')
const { sanitizeCachedTokens, cacheHitRateOf } = await import('../core/ledger/cache-sanity.js')
const { recordUsage, usageSummary } = await import('../core/ledger/usage.js')

console.log('\n— 1. 去重指纹 —')
{
  const base = {
    providerId: 'dsh:magpie',
    model: 'swc/deepseek-v4.1-flash',
    ts: '2026-12-09T00:00:13.614Z',
    inputTokens: 3506,
    outputTokens: 120,
    cachedTokens: 0,
  }
  const sig = ingestSignature(base)
  ok(typeof sig === 'string' && sig.length > 0, '有 ts 时能算出指纹', String(sig))
  ok(ingestSignature({ ...base }) === sig, '同一条重复上报 → 指纹完全相同（这是判重的根据）')
  ok(
    ingestSignature({ ...base, ts: '2026-12-09T00:00:14.000Z' }) !== sig,
    'ts 不同 → 指纹不同（真实并发请求不会被误杀）',
  )
  ok(
    ingestSignature({ ...base, inputTokens: 3507 }) !== sig,
    'token 数不同 → 指纹不同',
  )
  ok(ingestSignature({ ...base, ts: undefined }) === null, '没有 ts → 不参与去重（拿不出证据就不吞数据）')
}

console.log('\n— 2. 去重窗口 —')
{
  let clock = Date.parse('2026-12-09T00:00:00Z')
  const deduper = createIngestDeduper({ windowHours: 24, now: () => clock })
  const sig = ingestSignature({ model: 'm', ts: '2026-12-09T00:00:00Z', inputTokens: 1 })
  ok(deduper.seen(sig) === false, '第一次 → 不是重复（正常落库）')
  ok(deduper.seen(sig) === true, '第二次同签名（几毫秒后）→ 判重，不落库')
  clock += 25 * 3600 * 1000
  ok(deduper.seen(sig) === false, '过了 25 小时（窗口 24h）→ 指纹已过期，重新算一笔')
  const stats = deduper.stats()
  ok(stats.deduped === 1 && stats.windowHours === 24, '统计：deduped=1 / 窗口 24h', JSON.stringify(stats))
  ok(deduper.seen(null) === false && deduper.seen(null) === false, '无 ts 的时不判重（两次都落库）')
  ok(resolveDedupeHours(undefined) === DEFAULT_INGEST_DEDUPE_HOURS, '窗口默认 24 小时')
  ok(resolveDedupeHours(2) === 2, '窗口可配：2 小时就按 2 小时')
  ok(resolveDedupeHours(0) === DEFAULT_INGEST_DEDUPE_HOURS, '窗口写 0（坏配置）→ 退回默认，不当成「关掉去重」')
}

console.log('\n— 3. 缓存读截断（实测那条 3506 / 369152）—')
{
  const s = sanitizeCachedTokens(3506, 369152)
  ok(s.suspicious === true, 'cached（369152）> 净值输入（3506）→ 标可疑')
  ok(s.cached === 3506, '进聚合的 cached 按净值截断成 3506', String(s.cached))
  ok(s.reported === 369152, '上游原值仍保留在 reported 里（事后能查是哪条）')
  ok(s.cached / s.input === 1, '缓存 ÷ 净值 = 100%（不再是 10537%）')
  // 计费输入口径下的命中率：3506 ÷（3506 + 3506）= 50%，恒 ≤ 100%
  const rate = cacheHitRateOf({ input: 3506, cached: s.cached, cacheCreation: 0 })
  ok(rate === 0.5, '命中率（缓存读 ÷ 计费输入）= 50%', String(rate))
  ok(rate <= 1, '命中率恒 ≤ 100%')

  const normal = sanitizeCachedTokens(1000, 300)
  ok(normal.cached === 300 && normal.suspicious === false, '正常值原样通过（1000 / 300）')
  const neg = sanitizeCachedTokens(1000, -5)
  ok(neg.cached === 0 && neg.suspicious === true, '负数缓存 → 按 0 记并计数（脏数据不当命中）')
  ok(sanitizeCachedTokens(0, 500).suspicious === true, '净值输入为 0 却报缓存读 → 也算可疑')
  ok(cacheHitRateOf({ input: 0, cached: 0, cacheCreation: 0 }) === null, '分母为 0 → null（界面写「—」而不是 0%）')
  ok(cacheHitRateOf({ input: 1, cached: 100, cacheCreation: 0 }) <= 1, '老库残留的异常值读出来也 ≤ 100%')
}

console.log('\n— 4. 聚合落库：调用方判定的可疑样本要计数 —')
{
  // ingest 入口把「prompt 原值 3506 / cached 369152」截断成 3506，并带 cachedSuspicious:true
  await recordUsage({
    keyId: '-',
    providerId: 'dsh:magpie',
    group: 'dsh',
    model: 'swc/deepseek-v4.1-flash',
    inputTokens: 3506,
    outputTokens: 120,
    cachedTokens: 3506,
    cachedSuspicious: true,
    ts: '2026-12-09T01:00:00.000Z',
  })
  // 网关路径的合法命中：prompt 1000 → 净值 200 / 缓存读 600 / 缓存写 0。
  // 这一条是**回归防线**：截断规则绝不能放进 recordUsage，否则 60% 命中的正常请求会被砍成 200。
  await recordUsage({
    keyId: '-',
    providerId: 'p_rapid',
    group: '高价',
    model: 'gpt-6.1-sol',
    inputTokens: 200,
    outputTokens: 200,
    cachedTokens: 600,
    ts: '2026-12-09T01:00:01.000Z',
  })
  const summary = await usageSummary({ days: 7 })
  const totals = summary.totals
  ok(totals.requests === 2, '两笔都记进来了', String(totals.requests))
  ok(totals.cached === 3506 + 600, '缓存读：可疑样本按截断值、合法样本原样保留（4106）', String(totals.cached))
  ok(totals.cachedSuspiciousSamples === 1, '不可信样本计数 = 1', String(totals.cachedSuspiciousSamples))
  ok(totals.cacheHitRate !== null && totals.cacheHitRate <= 1, `命中率 ≤ 100%（${totals.cacheHitRate?.toFixed(3)}）`)
  // 4106 ÷ (净值 3706 + 缓存读 4106 + 缓存写 0) = 0.5256
  ok(
    Math.abs(totals.cacheHitRate - 4106 / (3706 + 4106)) < 1e-9,
    '命中率 = 缓存读 ÷ 计费输入（净值 + 缓存读 + 缓存写）',
    String(totals.cacheHitRate),
  )
  // 逐模型切面也要带上：合法的 600 不能被砍
  ok(summary.byModel['gpt-6.1-sol'].cached === 600, '合法命中在 byModel 切面里仍是 600（没被误截）')
  ok(summary.byModel['swc/deepseek-v4.1-flash'].cached === 3506, '可疑样本在 byModel 切面里是截断后的 3506')
}

await rm(home, { recursive: true, force: true })
console.log(failed === 0 ? '\nEXIT=0' : `\nEXIT=1（失败 ${failed} 项）`)
process.exit(failed === 0 ? 0 : 1)
