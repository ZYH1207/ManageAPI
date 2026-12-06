/**
 * 上游不认 reasoning_effort 时的剥字段重试（端到端，自带 mock 上游 + 临时数据目录）。
 *
 * 用户口径：「我们不用管上游有没有，只要保证把下游的请求正确转发出去」——
 * 插件侧现在无条件声明 low/medium/high/max，下游选了就会带 reasoning_effort，
 * 而不少中转站根本没过这个字段，直接 400 把请求打死。
 *
 * 钉住：
 *   1. 400 + 报错提到 reasoning/effort → 剥掉该字段、**同站**重试一次，客户端拿到 200
 *   2. 400 但错误与推理无关（余额不足之类）→ **不重试**，原样把错误给客户端
 *   3. 只重试一次（计数）
 *   4. 开关 settings.reasoningPassthroughFallback=false → 不重试
 *   5. 重试的上游 URL/host 与第一次一致（绝不因重试换站）
 *
 * 用法：node test/check-reasoning-fallback.mjs
 */
import { createServer } from 'node:net'
import { createServer as createHttpServer } from 'node:http'
import { spawn, spawnSync } from 'node:child_process'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let failed = 0
const ok = (cond, msg, extra) => {
  if (cond) console.log(`  ✓ ${msg}`)
  else { failed += 1; console.error(`  ✗ ${msg}${extra ? `  ← ${extra}` : ''}`) }
}

function freePort() {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.once('error', reject)
    srv.listen(0, '127.0.0.1', () => { const { port } = srv.address(); srv.close(() => resolve(port)) })
  })
}
function killTree(pid) {
  if (!pid) return
  try { process.kill(pid, 'SIGTERM') } catch { /* 已退出 */ }
  spawnSync('kill', ['-KILL', String(pid)], { stdio: 'ignore' })
}
async function api(base, method, path, body) {
  const res = await fetch(base + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${method} ${path}: ${data.error || res.status}`)
  return data
}

// ------------------------------------------------------------------ mock 上游
const mock = { mode: 'ok', calls: 0, bodies: [], hosts: [] }
const mockServer = createHttpServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  let body = {}
  try { body = JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') } catch { body = {} }
  const json = (status, obj) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }

  if (req.url.includes('/models')) {
    return json(200, { data: [{ id: 'reason-model' }] })
  }
  if (req.url.includes('/__state')) return json(200, mock)
  if (!req.url.includes('/chat/completions')) return json(404, { error: { message: 'not found' } })

  mock.calls += 1
  mock.bodies.push(body)
  mock.hosts.push(String(req.headers.host || ''))

  if (mock.mode === 'reject-reasoning' && body.reasoning_effort !== undefined) {
    return json(400, { error: { message: 'unknown parameter: reasoning_effort', type: 'invalid_request_error' } })
  }
  if (mock.mode === 'reject-other') {
    return json(400, { error: { message: 'insufficient balance', type: 'invalid_request_error' } })
  }
  return json(200, {
    id: 'chatcmpl-mock',
    object: 'chat.completion',
    model: 'reason-model',
    choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 2, total_tokens: 12 },
  })
})

const mockPort = await freePort()
await new Promise((r) => mockServer.listen(mockPort, '127.0.0.1', r))

const home = await mkdtemp(join(tmpdir(), 'mapi-reasonfb-'))
const daemonPort = await freePort()
const base = `http://127.0.0.1:${daemonPort}`
const daemon = spawn(process.execPath, [join(ROOT, 'daemon/index.js'), '--port', String(daemonPort)], {
  cwd: ROOT,
  env: { ...process.env, MANAGE_API_HOME: home, MANAGE_API_BACKUP_DIR: join(home, 'backups') },
  stdio: 'ignore',
})

let exit = 1
try {
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`${base}/api/health`)).ok) break } catch { /* 还没起来 */ }
    await sleep(250)
  }
  console.log(`\n实例 ${base}（mock ${mockPort}）`)
  await api(base, 'PATCH', '/api/settings', { probeIntervalMinutes: 0, monitorIntervalMinutes: 0 })

  await api(base, 'POST', '/api/providers', { name: '推理站', baseUrl: `http://127.0.0.1:${mockPort}/v1` })
  let state = await api(base, 'GET', '/api/state')
  const provider = state.providers.find((p) => p.name === '推理站')
  await api(base, 'POST', '/api/credentials', { providerId: provider.id, label: '主Key', secret: 'sk-test' })
  await api(base, 'POST', `/api/providers/${provider.id}/sync`, {})
  state = await api(base, 'GET', '/api/state')
  const offer = state.offers.find((o) => o.modelKey === 'reason-model')
  await api(base, 'PATCH', `/api/offers/${offer.id}`, {
    inPrice: 1, outPrice: 4, currency: 'CNY', ratio: null, pricingMode: 'manual',
  })
  const key = state.gateway.keys[0].key

  const chat = (body) => fetch(`${base}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify(body),
  })
  const reset = () => { mock.calls = 0; mock.bodies = []; mock.hosts = [] }

  console.log('\n[1] 上游 400「unknown parameter: reasoning_effort」→ 剥掉重试一次，客户端拿 200')
  {
    reset()
    mock.mode = 'reject-reasoning'
    const res = await chat({ model: 'reason-model', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' })
    const body = await res.json().catch(() => ({}))
    ok(res.status === 200, `客户端拿到 200（实际 ${res.status}）`)
    ok(body?.choices?.[0]?.message?.content === 'ok', '响应体是正常的 chat 补全')
    ok(mock.calls === 2, `上游被请求 2 次（实际 ${mock.calls}）`)
    ok(mock.bodies[0] && mock.bodies[0].reasoning_effort === 'high', '第一次确实带了 reasoning_effort')
    ok(mock.bodies[1] && mock.bodies[1].reasoning_effort === undefined, '重试请求体里没有 reasoning_effort')
    ok(mock.bodies[1] && mock.bodies[1].model === 'reason-model', '重试没改模型')
    ok(mock.hosts[0] === mock.hosts[1], `两次打的是同一个上游 host（${mock.hosts[0]}）`)
    ok(mock.calls === 2, '只重试一次，不循环')
  }

  console.log('\n[2] 上游 400 但与推理无关（余额不足）→ 不重试，原样报错')
  {
    reset()
    mock.mode = 'reject-other'
    const res = await chat({ model: 'reason-model', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' })
    const text = await res.text()
    ok(res.status >= 400, `客户端拿到错误（实际 ${res.status}）`)
    ok(/insufficient balance/i.test(text), '错误原文被如实透出')
    ok(mock.calls === 1, `上游只被请求 1 次（实际 ${mock.calls}）`)
  }

  console.log('\n[3] 开关关闭时不重试')
  {
    reset()
    await api(base, 'PATCH', '/api/settings', { reasoningPassthroughFallback: false })
    mock.mode = 'reject-reasoning'
    const res = await chat({ model: 'reason-model', messages: [{ role: 'user', content: 'hi' }], reasoning_effort: 'high' })
    ok(res.status >= 400, `开关关了 → 客户端拿到错误（实际 ${res.status}）`)
    ok(mock.calls === 1, `上游只被请求 1 次（实际 ${mock.calls}）`)
    await api(base, 'PATCH', '/api/settings', { reasoningPassthroughFallback: true })
  }

  console.log('\n[4] 没带推理字段时不额外重试（不白打一次）')
  {
    reset()
    mock.mode = 'reject-reasoning'
    const res = await chat({ model: 'reason-model', messages: [{ role: 'user', content: 'hi' }] })
    ok(res.status === 200, `本来就能成功（实际 ${res.status}）`)
    ok(mock.calls === 1, `上游只被请求 1 次（实际 ${mock.calls}）`)
  }

  exit = failed === 0 ? 0 : 1
  console.log(exit === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
} catch (error) {
  console.error('✗ 中断：', error?.stack || error)
} finally {
  killTree(daemon.pid)
  try { mockServer.close() } catch { /* 已关 */ }
  await sleep(100)
}
process.exit(exit)
