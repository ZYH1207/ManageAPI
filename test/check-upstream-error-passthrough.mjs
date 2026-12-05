/**
 * 上游原文透传自检（端到端，自带 mock 站；另有纯函数段）。
 *
 * 背景：上游 402 的原文里带着「当前余额 0.02 / 本次需预扣 0.03」这种能立刻行动的数字，
 * 网关以前只回一句分类（「余额/quota 不足，去充值」），把这些数字全丢了。
 *
 * 钉住六件事：
 *   ① 余额不足时，响应 `error.message` 里带站点原话（含「当前可用余额」）
 *   ② 结构化字段 `error.upstream = { provider, status, message }` 齐全
 *   ③ 原文超过 500 字符被截断（超长 HTML 错误页不能塞满响应）
 *   ④ 原文里的 Key（sk- / gk_ / Bearer / 长十六进制）被替换成 [REDACTED]
 *   ⑤ `error.type` 沿用原有分类（余额 → upstream_error；凭据 → upstream_auth_failed）
 *   ⑥ Anthropic 入口（/v1/messages）的 error 信封同样带 upstream
 *
 * 用法：node test/check-upstream-error-passthrough.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import http from 'node:http'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const KEY = 'sk-mapi-passthru00000000000000000000'

let failed = 0
function ok(cond, message, extra) {
  if (cond) console.log(`  ✓ ${message}`)
  else {
    failed += 1
    console.error(`  ✗ ${message}${extra ? `  ← ${extra}` : ''}`)
  }
}
const eq = (actual, expected, message) => ok(actual === expected, `${message}（实际 ${actual}）`)

const { redactUpstream, upstreamDigest, digestSuffix, UPSTREAM_DIGEST_MAX } = await load('core/fault/upstream-digest.js')

console.log('[A] 纯函数：挑一条、脱敏、截断')
{
  const long = 'x'.repeat(900)
  const d = upstreamDigest([
    { providerName: '甲', error: `HTTP 402 ${long}` },
    { providerName: '乙', error: 'HTTP 500 别的错' },
  ])
  eq(d.provider, '甲', '余额类优先于普通失败')
  eq(d.status, 402, '状态码从失败文本里取到')
  eq(d.message.length, UPSTREAM_DIGEST_MAX, `原文截断到 ${UPSTREAM_DIGEST_MAX} 字符`)
  ok(digestSuffix(d).includes('甲'), 'message 后缀带站名')

  const secret = upstreamDigest([
    { providerName: '甲', error: 'HTTP 401 invalid key sk-abcdef0123456789 and gk_live_123456789 and Bearer abc.def.ghi' },
  ])
  ok(!/sk-abcdef|gk_live|Bearer abc/.test(secret.message), 'Key 与 Bearer 都被脱敏')
  ok(secret.message.includes('[REDACTED]'), '替换成 [REDACTED]')
  eq(redactUpstream('token 0123456789abcdef0123456789abcdef'), 'token [REDACTED]', '32 位十六进制串也脱敏')

  eq(upstreamDigest([]), null, '没有失败 → null')
  const localOnly = upstreamDigest(
    [{ providerName: '网关', error: 'ECONNREFUSED 127.0.0.1:4319' }],
    { isLocal: (t) => /ECONNREFUSED/.test(t) },
  )
  ok(localOnly && localOnly.message.includes('ECONNREFUSED'), '全是我方失败时仍给原文（不当站点原话）')
}

// ---------------------------------------------------------------- mock 上游
const QUOTA_BODY = JSON.stringify({
  error: {
    message:
      '白橙et6: 余额不足，无法预扣本次请求费用。当前可用余额：＄0.034654，本次需预扣：＄0.064694。请充值或降低最大输出 Token 后重试。sk-leaked0123456789',
    type: 'billing',
    code: 'insufficient_user_quota',
  },
})
function up(status, body) {
  return http.createServer((req, res) => {
    req.resume()
    req.on('end', () => {
      res.writeHead(status, { 'Content-Type': 'application/json' })
      res.end(body)
    })
  })
}
const upQuota = up(402, QUOTA_BODY)
const upAuth = up(401, JSON.stringify({ error: { message: 'invalid api key', type: 'auth' } }))
for (const u of [upQuota, upAuth]) await new Promise((r) => u.listen(0, '127.0.0.1', r))

const home = await mkdtemp(join(tmpdir(), 'mapi-passthru-'))
const port = await new Promise((resolve) => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => resolve(p))
  })
})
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

  const st0 = await post('/api/providers', { name: '甲余额站', baseUrl: `http://127.0.0.1:${upQuota.address().port}/v1` })
  await post('/api/providers', { name: '乙鉴权站', baseUrl: `http://127.0.0.1:${upAuth.address().port}/v1` })
  const st1 = await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json())
  const pA = st1.providers.find((x) => x.name === '甲余额站')
  const pB = st1.providers.find((x) => x.name === '乙鉴权站')
  for (const p of [pA, pB]) await post('/api/credentials', { providerId: p.id, label: 'k', secret: 'test-key', group: 'g' })

  const dbPath = join(home, 'db.json')
  const db = JSON.parse(await readFile(dbPath, 'utf8'))
  const cred = (pid) => db.credentials.find((c) => c.providerId === pid)?.id || null
  const offer = (id, pid, name) => ({
    id, providerId: pid, credentialId: cred(pid), upstreamName: name, modelKey: name, group: 'g',
    priceUnit: 'per_mtok', inPrice: 1, outPrice: 2, currency: 'CNY', ratio: 1,
  })
  db.offers = [offer('o_quota', pA.id, 'model-quota'), offer('o_auth', pB.id, 'model-auth')]
  db.settings.gateway = {
    enabled: true,
    keys: [{ id: 'gk', name: 't', key: KEY, enabled: true, monthlyTokenLimit: null, note: '', createdAt: new Date(0).toISOString() }],
  }
  await writeFile(dbPath, JSON.stringify(db))
  for (let i = 0; i < 40; i++) {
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

  console.log('[1] 余额不足：人话照旧 + 站点原话附上')
  {
    const res = await chat('model-quota')
    const body = await res.json().catch(() => ({}))
    const msg = String(body?.error?.message || '')
    eq(res.status, 502, '状态码仍是 502')
    eq(body?.error?.type, 'upstream_error', 'error.type 沿用原有分类（没被改坏）')
    ok(msg.includes('当前可用余额'), 'message 里带上了「当前可用余额」这句原话')
    ok(msg.includes('0.064694'), 'message 里带上了具体金额')
    ok(msg.includes('余额/quota'), '原有的人话判断还在（是追加不是替换）')
  }

  console.log('[2] 结构化字段 error.upstream')
  {
    const body = await (await chat('model-quota')).json().catch(() => ({}))
    const up = body?.error?.upstream
    ok(Boolean(up), '有 upstream 字段')
    eq(up?.provider, '甲余额站', 'upstream.provider 是站名')
    eq(up?.status, 402, 'upstream.status 是上游状态码')
    ok(String(up?.message || '').includes('本次需预扣'), 'upstream.message 是站点原文')
  }

  console.log('[3] 脱敏')
  {
    const body = await (await chat('model-quota')).json().catch(() => ({}))
    const raw = JSON.stringify(body)
    ok(!raw.includes('sk-leaked0123456789'), '原文里的 sk- Key 没漏出去')
    ok(raw.includes('[REDACTED]'), '被替换成 [REDACTED]')
  }

  console.log('[4] 凭据类失败：type 仍是 upstream_auth_failed，同样带原文')
  {
    const res = await chat('model-auth')
    const body = await res.json().catch(() => ({}))
    eq(res.status, 502, '状态码 502')
    eq(body?.error?.type, 'upstream_auth_failed', 'error.type 保持不变')
    ok(String(body?.error?.message || '').includes('invalid api key'), 'message 里带站点原话')
    eq(body?.error?.upstream?.status, 401, 'upstream.status 是 401')
  }

  console.log('[5] Anthropic 入口同样带 upstream')
  {
    const res = await fetch(`http://127.0.0.1:${port}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': KEY, 'anthropic-version': '2023-06-01' },
      body: JSON.stringify({ model: 'model-quota', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }),
    })
    const body = await res.json().catch(() => ({}))
    eq(res.status, 502, 'Anthropic 入口 502')
    eq(body?.type, 'error', '仍是 Anthropic 错误信封')
    eq(body?.error?.upstream?.provider, '甲余额站', '信封里带 upstream.provider')
    ok(String(body?.error?.message || '').includes('当前可用余额'), '信封 message 也带原话')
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
  for (const u of [upQuota, upAuth]) {
    try {
      u.close()
    } catch {}
  }
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
process.exit(exitCode)
