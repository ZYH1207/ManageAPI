/**
 * 可观测性自检（纯计数 + 端到端）。
 *
 * 目标不是「好看的监控面板」，而是**不拖慢请求**的进程内快照。
 *
 * 钉住六件事：
 *   ① 计数准确（N 次尝试后 total = N）
 *   ② 按状态码分组准确（200 / 402 / 0=无 HTTP 响应）
 *   ③ 延迟分位数在构造数据上算对（p50/p90/p99）
 *   ④ 环形缓冲不增长（样本数封顶 = LATENCY_SAMPLES，内存估算不涨）
 *   ⑤ 并发写入不丢计数
 *   ⑥ JSON 形状稳定（字段名固定，只加不改）
 *
 * 用法：node test/check-metrics.mjs
 */
import { spawn } from 'node:child_process'
import { createServer as createNetServer } from 'node:net'
import http from 'node:http'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let failed = 0
function ok(cond, message, extra) {
  if (cond) console.log(`  ✓ ${message}`)
  else {
    failed += 1
    console.error(`  ✗ ${message}${extra ? `  ← ${extra}` : ''}`)
  }
}
const eq = (actual, expected, message) => ok(actual === expected, `${message}（实际 ${actual}）`)

const { recordAttempt, metricsSnapshot, resetMetrics, percentile, LATENCY_SAMPLES, MAX_KEYS, statusOfText } =
  await load('core/store/metrics.js')

console.log('[1] 计数与状态码分组')
{
  resetMetrics()
  recordAttempt({ providerId: 'p_a', modelKey: 'm1', ok: true, latencyMs: 100 })
  recordAttempt({ providerId: 'p_a', modelKey: 'm1', ok: false, status: 402, latencyMs: 200, error: 'HTTP 402 insufficient' })
  recordAttempt({ providerId: 'p_b', modelKey: 'm1', ok: false, error: 'ECONNREFUSED' })
  const snap = metricsSnapshot()
  eq(snap.requests.total, 3, '总请求 3')
  eq(snap.requests.ok, 1, '成功 1')
  eq(snap.requests.failed, 2, '失败 2')
  eq(snap.requests.byStatus['200'], 1, '状态码 200 计 1')
  eq(snap.requests.byStatus['402'], 1, '状态码 402 计 1')
  eq(snap.requests.byStatus['0'], 1, '没有 HTTP 响应 → 计到 0')
  eq(statusOfText('HTTP 500 崩了'), 500, '从文本里取状态码')
  const pa = snap.providers.find((x) => x.key === 'p_a')
  eq(pa?.requests, 2, '按 provider 分组的请求数')
  eq(pa?.consecutiveFailures, 1, '连续失败计数（熔断器的输入）')
  const pb = snap.providers.find((x) => x.key === 'p_b')
  eq(pb?.consecutiveFailures, 1, '另一个站独立计数')
}

console.log('[2] 连续失败在成功后归零')
{
  resetMetrics()
  recordAttempt({ providerId: 'p_a', ok: false, status: 502 })
  recordAttempt({ providerId: 'p_a', ok: false, status: 502 })
  eq(metricsSnapshot().providers[0].consecutiveFailures, 2, '连败 2')
  recordAttempt({ providerId: 'p_a', ok: true })
  eq(metricsSnapshot().providers[0].consecutiveFailures, 0, '成功后归零')
}

console.log('[3] 延迟分位数')
{
  resetMetrics()
  for (let i = 1; i <= 100; i += 1) recordAttempt({ providerId: 'p_lat', modelKey: 'm_lat', ok: true, latencyMs: i })
  const bucket = metricsSnapshot().providers.find((x) => x.key === 'p_lat')
  eq(bucket.p50, 50, 'p50 = 50ms（1..100 的中位）')
  eq(bucket.p90, 90, 'p90 = 90ms')
  ok(Math.abs(bucket.p99 - 99) <= 1, `p99 ≈ 99ms（实际 ${bucket.p99}）`)
  eq(percentile([], 0.5), null, '空样本返回 null')
  eq(percentile([5], 0.99), 5, '单样本任何分位都是它自己')
  eq(percentile([10, 20], 0), 10, 'p0 = 最小')
  eq(percentile([10, 20], 1), 20, 'p100 = 最大')
}

console.log('[4] 环形缓冲有界、内存不随请求量增长')
{
  resetMetrics()
  for (let i = 0; i < LATENCY_SAMPLES * 5; i += 1) recordAttempt({ providerId: 'p_ring', ok: true, latencyMs: 10 + i })
  const snap = metricsSnapshot()
  const bucket = snap.providers.find((x) => x.key === 'p_ring')
  eq(bucket.samples, LATENCY_SAMPLES, `样本数封顶 ${LATENCY_SAMPLES}`)
  eq(bucket.requests, LATENCY_SAMPLES * 5, '请求数仍然完整（只有样本被覆盖）')
  const before = snap.estimateBytes
  for (let i = 0; i < LATENCY_SAMPLES; i += 1) recordAttempt({ providerId: 'p_ring', ok: true, latencyMs: 5 })
  const after = metricsSnapshot().estimateBytes
  eq(after, before, '再发同样多的请求，内存估算不变')
  // 维度上限：超过 MAX_KEYS 个 provider 也不涨
  resetMetrics()
  for (let i = 0; i < MAX_KEYS + 50; i += 1) recordAttempt({ providerId: `p_${i}`, ok: true, latencyMs: 1 })
  const many = metricsSnapshot()
  eq(many.providers.length, MAX_KEYS, `provider 条目封顶 ${MAX_KEYS}`)
  ok(many.estimateBytes < 1024 * 1024, `内存估算 < 1MB（${many.estimateBytes} 字节）`)
}

console.log('[5] 并发写入不丢计数')
{
  resetMetrics()
  await Promise.all(
    Array.from({ length: 500 }, (_, i) =>
      Promise.resolve().then(() => recordAttempt({ providerId: 'p_conc', modelKey: 'm_conc', ok: i % 2 === 0, latencyMs: i })),
    ),
  )
  const snap = metricsSnapshot()
  eq(snap.requests.total, 500, '500 次并发计数一条不丢')
  eq(snap.providers.find((x) => x.key === 'p_conc')?.requests, 500, 'provider 维度也对')
}

console.log('[6] JSON 形状稳定')
{
  resetMetrics()
  recordAttempt({ providerId: 'p_x', modelKey: 'm_x', ok: true, latencyMs: 42 })
  const snap = metricsSnapshot()
  for (const field of ['since', 'uptimeSec', 'requests', 'providers', 'models', 'circuit', 'limits', 'estimateBytes', 'note']) {
    ok(field in snap, `顶层字段 ${field} 在`)
  }
  for (const field of ['total', 'ok', 'failed', 'byStatus']) ok(field in snap.requests, `requests.${field} 在`)
  const row = snap.providers[0]
  for (const field of ['key', 'requests', 'ok', 'failed', 'consecutiveFailures', 'p50', 'p90', 'p99', 'samples']) {
    ok(field in row, `provider 行字段 ${field} 在`)
  }
  eq(snap.circuit.enabled, false, '熔断器占位（第三项再填）')
  ok(snap.limits.latencySamplesPerKey === LATENCY_SAMPLES, 'limits 里写明样本上限')
}

// ---------------------------------------------------------------- 端到端
const QUOTA = JSON.stringify({ error: { message: 'insufficient balance', code: 'insufficient_balance' } })
const upOk = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } }))
  })
})
const upBad = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    res.writeHead(402, { 'Content-Type': 'application/json' })
    res.end(QUOTA)
  })
})
for (const u of [upOk, upBad]) await new Promise((r) => u.listen(0, '127.0.0.1', r))

const home = await mkdtemp(join(tmpdir(), 'mapi-metrics-'))
const port = await new Promise((resolve) => {
  const s = createNetServer()
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => resolve(p))
  })
})
const KEY = 'sk-mapi-metrics000000000000000000000'
const app = spawn(process.execPath, ['daemon/index.js', '--port', String(port)], {
  cwd: ROOT,
  env: { ...process.env, MANAGE_API_HOME: home },
  stdio: 'ignore',
})
let exitCode = 1
try {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break
    } catch {}
    await sleep(250)
  }
  const post = (p, b) =>
    fetch(`http://127.0.0.1:${port}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    }).then((r) => r.json())

  const st0 = await post('/api/providers', { name: '好站', baseUrl: `http://127.0.0.1:${upOk.address().port}/v1` })
  await post('/api/providers', { name: '余额站', baseUrl: `http://127.0.0.1:${upBad.address().port}/v1` })
  const st = await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json())
  const pOk = st.providers.find((x) => x.name === '好站')
  const pBad = st.providers.find((x) => x.name === '余额站')
  for (const p of [pOk, pBad]) await post('/api/credentials', { providerId: p.id, label: 'k', secret: 'x', group: 'g' })
  const dbPath = join(home, 'db.json')
  const db = JSON.parse(await readFile(dbPath, 'utf8'))
  const cred = (pid) => db.credentials.find((c) => c.providerId === pid)?.id || null
  db.offers = [
    { id: 'o_ok', providerId: pOk.id, credentialId: cred(pOk.id), upstreamName: 'model-ok', modelKey: 'model-ok', group: 'g', priceUnit: 'per_mtok', inPrice: 1, outPrice: 2, currency: 'CNY', ratio: 1 },
    { id: 'o_bad', providerId: pBad.id, credentialId: cred(pBad.id), upstreamName: 'model-bad', modelKey: 'model-bad', group: 'g', priceUnit: 'per_mtok', inPrice: 1, outPrice: 2, currency: 'CNY', ratio: 1 },
  ]
  db.settings.gateway = { enabled: true, keys: [{ id: 'gk', name: 't', key: KEY, enabled: true, monthlyTokenLimit: null, note: '', createdAt: new Date(0).toISOString() }] }
  await writeFile(dbPath, JSON.stringify(db))
  for (let i = 0; i < 40; i++) {
    const s = await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json()).catch(() => null)
    if ((s?.gateway?.keys || []).some((k) => k.key === KEY)) break
    await sleep(250)
  }

  console.log('[7] 端到端：真请求后的快照')
  {
    const chat = (model) =>
      fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
        body: JSON.stringify({ model, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
      })
    // 3 次成功 + 2 次余额失败
    for (let i = 0; i < 3; i += 1) await chat('model-ok')
    for (let i = 0; i < 2; i += 1) await chat('model-bad')
    await sleep(300)
    const snap = await fetch(`http://127.0.0.1:${port}/api/metrics`).then((r) => r.json())
    eq(snap.requests.total, 5, '5 次调用全都计上')
    eq(snap.requests.ok, 3, '成功 3')
    eq(snap.requests.failed, 2, '失败 2')
    ok((snap.requests.byStatus['200'] || 0) >= 3, '200 计了 3 次以上（含面板自身请求不混入）')
    ok((snap.requests.byStatus['402'] || 0) >= 2, '402 计了 2 次')
    const okRow = snap.providers.find((x) => x.key === pOk.id)
    const badRow = snap.providers.find((x) => x.key === pBad.id)
    eq(okRow?.requests, 3, '好站 3 次')
    eq(badRow?.requests, 2, '余额站 2 次')
    eq(badRow?.consecutiveFailures, 2, '余额站连败 2（熔断器输入）')
    ok(Number.isFinite(okRow?.p50), `好站有延迟分位（p50=${okRow?.p50}ms）`)
    ok(snap.models.some((x) => x.key === 'model-ok'), '模型维度也在')
    ok(/重启清零/.test(snap.note), '响应里写明「重启清零」，不会被当台账')
    console.log('\n--- /api/metrics 真实响应（脱敏，providerId 换成站名）---')
    const masked = JSON.parse(JSON.stringify(snap))
    for (const row of masked.providers) {
      if (row.key === pOk.id) row.key = '好站'
      if (row.key === pBad.id) row.key = '余额站'
    }
    console.log(JSON.stringify(masked, null, 2))
  }

  exitCode = failed === 0 ? 0 : 1
  console.log(failed === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
} catch (error) {
  console.error('✗ 测试中断：', error?.stack || error)
  exitCode = 1
} finally {
  try {
    app.kill('SIGTERM')
  } catch {}
  for (const u of [upOk, upBad]) {
    try {
      u.close()
    } catch {}
  }
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
process.exit(exitCode)
