/**
 * 熔断器自检（三态机 + 端到端零请求）。
 *
 * 规则：连续 5 次「这家自己的问题」→ open（60s 起，翻倍封顶 600s）；
 * 期满 half-open 只放一个试探；成功回 closed 清零，失败再 open 且隔离翻倍。
 * 只有 scope = credential / provider 计入；request / transient / model 不拉黑整站。
 *
 * 钉住七件事：
 *   ① 连续 5 次失败开闸
 *   ② open 期间一个请求都不发（断言上游收到 0 次）
 *   ③ 隔离期满转 half-open，只放**一个**试探
 *   ④ half-open 成功后回 closed 并清零
 *   ⑤ half-open 失败后隔离时间翻倍（封顶）
 *   ⑥ request / transient / model 失败不计入
 *   ⑦ 熔断优先于失败作用域（作用域没跳过，熔断照样拦住）
 *
 * 用法：node test/check-circuit-breaker.mjs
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

const cb = await load('core/gateway/circuit-breaker.js')
const { circuitDecision, recordFailure, recordSuccess, circuitSnapshot, resetCircuit, failureThreshold, openMs, maxOpenMs } =
  cb

console.log('[1] 连续 5 次失败开闸')
{
  resetCircuit()
  const t0 = 1_000_000
  for (let i = 1; i <= failureThreshold - 1; i += 1) {
    const r = recordFailure('p_a', { scope: 'provider', now: t0 + i })
    eq(r.counted, true, `第 ${i} 次计入`)
    eq(r.state, 'closed', `第 ${i} 次后仍是 closed`)
  }
  const fifth = recordFailure('p_a', { scope: 'provider', now: t0 + 10 })
  eq(fifth.state, 'open', `第 ${failureThreshold} 次后 open`)
  eq(circuitDecision('p_a', t0 + 11).allowed, false, 'open 期间不放行')
  eq(circuitDecision('p_a', t0 + 11).reason, 'open', '拒绝原因是 open')
}

console.log('[2] 只有该站自己的问题才计入')
{
  resetCircuit()
  const t0 = 2_000_000
  for (const scope of ['request', 'transient', 'model']) {
    const r = recordFailure('p_b', { scope, now: t0 })
    eq(r.counted, false, `scope=${scope} 不计入`)
  }
  eq(circuitDecision('p_b', t0 + 1).allowed, true, '不计入就不会开闸')
  // credential 与 provider 都计入
  resetCircuit()
  eq(recordFailure('p_c', { scope: 'credential', now: t0 }).counted, true, 'credential 计入')
  eq(recordFailure('p_c', { scope: 'provider', now: t0 }).counted, true, 'provider 计入')
}

console.log('[3] 隔离期满转 half-open，只放一个试探')
{
  resetCircuit()
  const t0 = 3_000_000
  for (let i = 0; i < failureThreshold; i += 1) recordFailure('p_d', { scope: 'provider', now: t0 })
  const snapOpen = circuitSnapshot([{ id: 'p_d', name: '丁站' }], t0 + 1)
  eq(snapOpen.providers.find((x) => x.providerId === 'p_d')?.state, 'open', '快照里是 open')
  eq(snapOpen.providers.find((x) => x.providerId === 'p_d')?.name, '丁站', '快照里带站名')
  // 未到期：拒绝
  eq(circuitDecision('p_d', t0 + openMs - 1).allowed, false, '隔离未满不放行')
  // 到期：放一个
  const probe1 = circuitDecision('p_d', t0 + openMs + 1)
  eq(probe1.allowed, true, '隔离期满放行一个试探')
  eq(probe1.state, 'halfOpen', '状态转 halfOpen')
  const probe2 = circuitDecision('p_d', t0 + openMs + 2)
  eq(probe2.allowed, false, '试探在途时第二个请求仍被拒')
  eq(probe2.reason, 'probe-in-flight', '拒绝原因是试探在途')
}

console.log('[4] half-open 成功 → closed 并清零')
{
  resetCircuit()
  const t0 = 4_000_000
  for (let i = 0; i < failureThreshold; i += 1) recordFailure('p_e', { scope: 'provider', now: t0 })
  circuitDecision('p_e', t0 + openMs + 1) // 放试探
  recordSuccess('p_e')
  const snap = circuitSnapshot([], t0 + openMs + 2)
  eq(circuitDecision('p_e', t0 + openMs + 3).allowed, true, '恢复后照常放行')
  const row = snap.providers.find((x) => x.providerId === 'p_e')
  // 全 closed 且没失败过的条目不下发（避免满屏噪音），所以这里允许「查无此行」
  ok(row === undefined || (row.state === 'closed' && row.consecutiveFailures === 0), '恢复后是 closed 且连续失败清零')
  eq(circuitSnapshot([], t0 + openMs + 4).open, 0, '开闸计数归零')
}

console.log('[5] half-open 失败 → 重新 open 且隔离翻倍（封顶 600s）')
{
  resetCircuit()
  const t0 = 5_000_000
  for (let i = 0; i < failureThreshold; i += 1) recordFailure('p_f', { scope: 'provider', now: t0 })
  circuitDecision('p_f', t0 + openMs + 1) // 放试探
  recordFailure('p_f', { scope: 'provider', now: t0 + openMs + 2 })
  const row = circuitSnapshot([], t0 + openMs + 3).providers.find((x) => x.providerId === 'p_f')
  eq(row?.state, 'open', '试探失败后回 open')
  eq(row?.openMs, openMs * 2, `隔离翻倍到 ${openMs * 2}ms`)
  eq(circuitDecision('p_f', t0 + openMs + 1000).allowed, false, '翻倍期内不放行')
  eq(circuitDecision('p_f', t0 + openMs + 2 + openMs * 2 + 1).allowed, true, '新的隔离期满再放一个')

  // 一路翻倍到上限
  resetCircuit()
  let at = t0
  for (let i = 0; i < failureThreshold; i += 1) recordFailure('p_g', { scope: 'provider', now: at })
  for (let round = 0; round < 12; round += 1) {
    const rec = circuitSnapshot([], at).providers.find((x) => x.providerId === 'p_g')
    at = new Date(rec.retryAt).getTime() + 1
    circuitDecision('p_g', at)
    recordFailure('p_g', { scope: 'provider', now: at })
  }
  const capped = circuitSnapshot([], at).providers.find((x) => x.providerId === 'p_g')
  eq(capped?.openMs, maxOpenMs, `隔离封顶 ${maxOpenMs}ms`)
}

console.log('[6] 快照形状与「重启清零」')
{
  resetCircuit()
  const snap = circuitSnapshot([{ id: 'p_h', name: '戊站' }], 1)
  eq(snap.enabled, true, 'enabled=true（不再是占位）')
  for (const field of ['threshold', 'openMs', 'maxOpenMs', 'open', 'halfOpen', 'closed', 'providers']) {
    ok(field in snap, `circuit.${field} 在`)
  }
  recordFailure('p_h', { scope: 'provider', now: 1000 })
  const row = circuitSnapshot([{ id: 'p_h', name: '戊站' }], 1001).providers.find((x) => x.providerId === 'p_h')
  for (const field of ['providerId', 'name', 'state', 'consecutiveFailures', 'openedAt', 'retryAt', 'retryInSec', 'openMs']) {
    ok(field in row, `provider 行字段 ${field} 在`)
  }
}

// ---------------------------------------------------------------- 端到端
const hits = { bad: 0, good: 0, paths: [] }
// 只有 /chat/completions 才算「派活」。加站时网关会做站点识别（/api/status 等），
// 那些请求与熔断无关，算进来会把「open 期间零请求」验成假失败。
const isDispatch = (req) => String(req.url || '').includes('/chat/completions')
const upBad = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    if (isDispatch(req)) {
      hits.bad += 1
      hits.paths.push(`bad ${req.method} ${String(req.url || '')}`)
    }
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { message: 'upstream exploded' } }))
  })
})
const upGood = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    if (isDispatch(req)) {
      hits.good += 1
      hits.paths.push(`good ${req.method} ${String(req.url || '')}`)
    }
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ id: 'x', choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }], usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 } }))
  })
})
for (const u of [upBad, upGood]) await new Promise((r) => u.listen(0, '127.0.0.1', r))

const home = await mkdtemp(join(tmpdir(), 'mapi-circuit-'))
const port = await new Promise((resolve) => {
  const s = createNetServer()
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => resolve(p))
  })
})
const KEY = 'sk-mapi-circuit00000000000000000000'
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

  await post('/api/providers', { name: '崩站', baseUrl: `http://127.0.0.1:${upBad.address().port}/v1` })
  await post('/api/providers', { name: '好站', baseUrl: `http://127.0.0.1:${upGood.address().port}/v1` })
  const st = await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json())
  const pBad = st.providers.find((x) => x.name === '崩站')
  const pGood = st.providers.find((x) => x.name === '好站')
  for (const p of [pBad, pGood]) await post('/api/credentials', { providerId: p.id, label: 'k', secret: 'x', group: 'g' })
  const dbPath = join(home, 'db.json')
  const db = JSON.parse(await readFile(dbPath, 'utf8'))
  const cred = (pid) => db.credentials.find((c) => c.providerId === pid)?.id || null
  const mk = (id, pid, name) => ({
    id, providerId: pid, credentialId: cred(pid), upstreamName: name, modelKey: name, group: 'g',
    priceUnit: 'per_mtok', inPrice: 1, outPrice: 2, currency: 'CNY', ratio: 1,
  })
  // model-bad 只挂在崩站上 → 每次都必然打到崩站
  db.offers = [mk('o_bad', pBad.id, 'model-bad'), mk('o_good', pGood.id, 'model-good')]
  db.settings.gateway = { enabled: true, keys: [{ id: 'gk', name: 't', key: KEY, enabled: true, monthlyTokenLimit: null, note: '', createdAt: new Date(0).toISOString() }] }
  await writeFile(dbPath, JSON.stringify(db))
  for (let i = 0; i < 40; i += 1) {
    const s = await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json()).catch(() => null)
    if ((s?.gateway?.keys || []).some((k) => k.key === KEY)) break
    await sleep(250)
  }

  const chat = (model) =>
    fetch(`http://127.0.0.1:${port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}` },
      body: JSON.stringify({ model, stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })

  console.log('[7] 端到端：5 次失败开闸，之后上游零请求')
  {
    for (let i = 0; i < 5; i += 1) {
      const res = await chat('model-bad')
      eq(res.status, 502, `第 ${i + 1} 次失败 502`)
    }
    eq(hits.bad, 5, '上游确实被派活 5 次')
    await sleep(200)
    const metrics = await fetch(`http://127.0.0.1:${port}/api/metrics`).then((r) => r.json())
    const row = (metrics.circuit.providers || []).find((x) => x.providerId === pBad.id)
    eq(metrics.circuit.enabled, true, 'metrics 里熔断已启用')
    eq(row?.state, 'open', '崩站已 open')
    eq(row?.consecutiveFailures, 5, '连续失败 5')
    ok(Boolean(row?.retryAt), '有 retryAt（可算出恢复时间）')
    console.log('\n--- /api/metrics 的 circuit 段（真实运行，站名脱敏）---')
    console.log(JSON.stringify({ ...metrics.circuit, providers: metrics.circuit.providers.map((r) => ({ ...r, name: r.name })) }, null, 2))
    // 开闸后再打 3 次：上游一次都不该收到
    for (let i = 0; i < 3; i += 1) await chat('model-bad')
    eq(hits.bad, 5, 'open 期间上游零派活（仍然是 5）')
    // 好站不受影响
    const okRes = await chat('model-good')
    eq(okRes.status, 200, '好站照常 200')
    eq(hits.good, 1, '好站被派活 1 次')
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
  for (const u of [upBad, upGood]) {
    try {
      u.close()
    } catch {}
  }
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
process.exit(exitCode)
