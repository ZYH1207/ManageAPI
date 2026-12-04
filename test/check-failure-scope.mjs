/**
 * 失败作用域分流的口径验证（core/fault/failure.js + core/gateway/failover.js）。
 *
 * 要钉住的不是「能不能跳过」，而是「**该跳过谁**」：
 *   · 一把 Key 被拒 → 换同凭证的其它供给也是白撞，跳过它们；
 *   · 这家没有这个模型 → 跳过这家，别在同一家上反复耗超时；
 *   · 这一单本身太大 → 换哪家都一样，回 400，既不跳站（冷却口径仍按原有 kind 表）；
 *   · 429 限流 → 退避即可，跳站会把好站冤枉掉。
 *
 * 前四节是纯函数（快、确定），最后一节核对网关/评分里确实接上了这两处口径。
 */
import { readFileSync } from 'node:fs'
import {
  classifyFailure,
  failureScope,
  FAILURE_SCOPE,
} from '../core/fault/failure.js'
import { skipTargetOf } from '../core/gateway/failover.js'

let fails = 0
function ok(cond, name, extra) {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${!cond && extra ? `  ← ${extra}` : ''}`)
  if (!cond) { fails += 1; process.exitCode = 1 }
}

console.log('\n[A] kind → scope 映射')
{
  const table = [
    ['budget', 'request'],
    ['credential', 'credential'],
    ['quota', 'credential'],
    ['model-missing', 'provider'],
    ['protocol-unsupported', 'model'],
    ['rate-limit', 'transient'],
    [null, 'provider'],
    ['没见过的kind', 'provider'],
  ]
  for (const [kind, want] of table) {
    ok(failureScope(kind) === want, `${String(kind)} → ${want}`, `实得 ${failureScope(kind)}`)
  }
  ok(FAILURE_SCOPE.REQUEST === 'request' && FAILURE_SCOPE.CREDENTIAL === 'credential', '常量值稳定')
}

console.log('\n[B] 真实文案 → kind / scope（顺序陷阱：403 余额不足不能被当成鉴权失败）')
{
  const cases = [
    ['HTTP 401 invalid api key', 'credential', 'credential'],
    ['{"error":{"message":"Incorrect API key provided"}}', 'credential', 'credential'],
    ['HTTP 403 insufficient balance', 'quota', 'credential'],
    ['request_budget_exceeded: 本次预计需要 200000 tokens', 'budget', 'request'],
    ['HTTP 404 model_not_found: 无可用渠道', 'model-missing', 'provider'],
    ['HTTP 429 rate limit exceeded', 'rate-limit', 'transient'],
    // 注意：127.0.0.1 的连接失败在本仓库口径里是「本地缺陷」（isLocalDefect），
    // 只有非环回的连接失败才按站点故障算，所以这里故意用公网地址
    ['connect ECONNREFUSED 10.20.30.40:443', null, 'provider'],
    ['预检未过（auth）：Key 无效或已禁用', 'credential', 'credential'],
    ['预检未过（tls）：证书校验失败', null, 'provider'],
  ]
  for (const [text, wantKind, wantScope] of cases) {
    const got = classifyFailure(text)
    ok(got.kind === wantKind && got.scope === wantScope,
      `${text.slice(0, 40)} → ${wantKind}/${wantScope}`,
      `实得 ${got.kind}/${got.scope}`)
  }
}

console.log('\n[C] skipTargetOf：作用域 → 跳过目标')
{
  const cand = { provider: { id: 'p1' }, offer: { credentialId: 'c1' } }
  ok(skipTargetOf('request', cand)?.request === true, 'request → 不换站，交回客户端')
  ok(skipTargetOf('credential', cand)?.credentialId === 'c1', 'credential → 跳过同一把凭证')
  ok(skipTargetOf('provider', cand)?.providerId === 'p1', 'provider → 跳过整家')
  ok(skipTargetOf('model', cand) === null, 'model → 不跳过（只往前走一条）')
  ok(skipTargetOf('transient', cand) === null, 'transient → 不跳过（退避即可）')
  const noCred = { provider: { id: 'p2' }, offer: {} }
  ok(skipTargetOf('credential', noCred)?.providerId === 'p2', '没有凭证信息时退化为整站')
  ok(skipTargetOf('provider', {}) === null, '拿不到 provider id 时安全返回 null')
}

console.log('\n[D] 模拟网关执行序：一串失败真的只撞该撞的地方')
{
  // 三家站、五条供给：p1 两把不同凭证，p2 一条，p3 两条（与 p1 共用 c1 的那条不该再试）
  const candidates = [
    { id: 'o1', provider: { id: 'p1' }, offer: { credentialId: 'c1' } },
    { id: 'o2', provider: { id: 'p1' }, offer: { credentialId: 'c1' } },
    { id: 'o3', provider: { id: 'p1' }, offer: { credentialId: 'c9' } },
    { id: 'o4', provider: { id: 'p2' }, offer: { credentialId: 'c2' } },
    { id: 'o5', provider: { id: 'p3' }, offer: { credentialId: 'c3' } },
  ]
  const run = (failures) => {
    const skippedProviders = new Set()
    const skippedCredentials = new Set()
    let requestScoped = null
    const tried = []
    for (const c of candidates) {
      if (requestScoped) break
      if (skippedProviders.has(c.provider.id)) continue
      if (c.offer.credentialId && skippedCredentials.has(c.offer.credentialId)) continue
      tried.push(c.id)
      const err = failures[c.id]
      if (!err) break                                   // 这条成功，整单结束
      const target = skipTargetOf(classifyFailure(err).scope, c)
      if (!target) continue
      if (target.request) { requestScoped = err; break }
      if (target.credentialId) skippedCredentials.add(target.credentialId)
      else if (target.providerId) skippedProviders.add(target.providerId)
    }
    return { tried, requestScoped }
  }

  // 每一节都让「该试的那几条都失败」，才能看出到底还会去撞哪几家
  const allFail = (err, skip = []) =>
    Object.fromEntries(candidates.filter((c) => !skip.includes(c.id)).map((c) => [c.id, err]))

  const a = run(allFail('HTTP 401 invalid api key'))
  ok(a.tried.join(',') === 'o1,o3,o4,o5', '凭证级：o1 挂 → 跳过同凭证的 o2，其余照试', a.tried.join(','))

  const b = run(allFail('HTTP 404 model_not_found'))
  ok(b.tried.join(',') === 'o1,o4,o5', '站点级：o1 挂 → p1 整家跳过，直接到 o4/o5', b.tried.join(','))

  const c = run(allFail('request_budget_exceeded: 本次预计需要 200000 tokens'))
  ok(c.tried.join(',') === 'o1' && c.requestScoped, '请求级：立刻停手，不再换站', c.tried.join(','))

  const d = run(allFail('HTTP 429 rate limit exceeded'))
  ok(d.tried.join(',') === 'o1,o2,o3,o4,o5', '限流：五条都照试（各自退避，不跳站）', d.tried.join(','))

  const e = run(allFail('connect ECONNREFUSED 10.20.30.40:443'))
  ok(e.tried.join(',') === 'o1,o4,o5', '传输级：每次换到「还没跳过的那一家」，不回头', e.tried.join(','))

  // 救回来就停：o1 挂、o3 成功 → 不该再去试 o4/o5
  const f = run({ o1: 'HTTP 401 invalid api key', o3: 'HTTP 401 invalid api key' })
  ok(f.tried.join(',') === 'o1,o3,o4', '中间某条成功即收手：o1/o3 挂后 o4 成功，不再试 o5', f.tried.join(','))
}

console.log('\n[E] 接线上确实用到了这两处口径（静态）')
{
  const server = readFileSync(new URL('../daemon/server.js', import.meta.url), 'utf8')
  ok(server.includes('skipTargetOf(classifyFailure(message).scope, candidate)'), '网关按作用域算跳过目标')
  ok(/skippedProviders\.has\(candidate\.provider\.id\)/.test(server), '循环里真的跳过被点名的站点')
  ok(/skippedCredentials\.has\(candidate\.offer\.credentialId\)/.test(server), '循环里真的跳过被点名的凭证')
  ok(/请求本身不成立：/.test(server) && /'invalid_request_error'/.test(server), '请求级失败回 400 invalid_request_error')
  ok(/'upstream_auth_failed'/.test(server), '全凭证失败有可判定的错误类型')

  // 评分侧的冷却口径**不跟着作用域变**：本仓库既有契约是 budget 也吃一个短窗口
  // （test/check-failure-kind.mjs 锁着），作用域只决定「这一单还换不换站」。
  const score = readFileSync(new URL('../core/model/score.js', import.meta.url), 'utf8')
  ok(!/failureScope\(unavailableKind\)/.test(score), '评分侧冷却未被作用域改变（保持既有契约）')
}

// ── [F] 真上游：起 mock + 网关，按作用域断言真实响应 ──────────────────────
//
// 前面几节验的是「判据」，这一节验的是「判据接上真网关之后的行为」：
// mock 的 authfail / noquota / budget 三个模式各自只改 chat 分支，
// /models 照常返回，所以这些站仍能被正常同步、建供给、进候选。
const REAL = process.env.SKIP_REAL !== '1'
if (REAL) {
  const { spawn } = await import('node:child_process')
  const { mkdtempSync, rmSync } = await import('node:fs')
  const { tmpdir } = await import('node:os')
  const { join } = await import('node:path')

  const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
  const alive = []

  const startProc = (args, env) => {
    const child = spawn(process.execPath, args, {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'ignore', 'ignore'],
    })
    alive.push(child)
    return child
  }
  const stopAll = () => {
    for (const c of alive) { try { c.kill('SIGKILL') } catch {} }
    alive.length = 0
  }

  const waitFor = async (url, tries = 60) => {
    for (let i = 0; i < tries; i += 1) {
      try { const r = await fetch(url); if (r.ok) return true } catch {}
      await sleep(200)
    }
    return false
  }

  /** 一个模式 = 一个 mock + 一个独立数据目录的网关实例 */
  const scenario = async ({ mode, mockPort, apiPort }) => {
    const home = mkdtempSync(join(tmpdir(), `mapi-fscope-${mode}-`))
    startProc(['test/mock-upstream.mjs'], { MODE: mode, PORT: String(mockPort) })
    startProc(['daemon/index.js', '--port', String(apiPort)], { MANAGE_API_HOME: home })
    const base = `http://127.0.0.1:${apiPort}`
    const up = await waitFor(`${base}/api/health`)
    if (!up) throw new Error(`${mode}: 网关没起来（端口 ${apiPort}）`)

    const api = async (method, path, body) => {
      const res = await fetch(base + path, {
        method,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        body: body ? JSON.stringify(body) : undefined,
      })
      return res.json()
    }
    let state = await api('GET', '/api/state')
    const key = state.gateway?.keys?.find((k) => k.enabled)?.key
    state = await api('POST', '/api/providers', { name: `mock-${mode}`, baseUrl: `http://127.0.0.1:${mockPort}/v1` })
    const provider = state.providers.find((p) => p.name === `mock-${mode}`)
    await api('POST', '/api/credentials', { providerId: provider.id, label: '默认', secret: `sk-${mode}` })
    await api('POST', `/api/providers/${provider.id}/sync`, {})

    // 上游视角的计数基线：同步/探针可能已经打过上游，只比较「这一单」的增量
    const statsOf = async () =>
      (await fetch(`http://127.0.0.1:${mockPort}/__stats`).then((r) => r.json())).chatCalls
    const before = await statsOf()

    const call = await fetch(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'test-model-a', messages: [{ role: 'user', content: 'hi' }] }),
    })
    let body = null
    try { body = await call.clone().json() } catch { body = { raw: await call.text() } }
    const chatCalls = (await statsOf()) - before
    const out = { status: call.status, type: body?.error?.type || null, message: body?.error?.message || '', chatCalls }

    stopAll()
    try { rmSync(home, { recursive: true, force: true }) } catch {}
    return out
  }

  try {
    const auth = await scenario({ mode: 'authfail', mockPort: 5111, apiPort: 4391 })
    ok(auth.status === 502 && auth.type === 'upstream_auth_failed',
      '401 场景：全凭证失败回 502 upstream_auth_failed', JSON.stringify(auth))
    ok(auth.chatCalls === 1,
      '401 场景：同凭证的第二条供给被跳过（上游只收到 1 次 chat，不是 2 次）', `chatCalls=${auth.chatCalls}`)

    const quota = await scenario({ mode: 'noquota', mockPort: 5112, apiPort: 4392 })
    ok(quota.type === 'upstream_error',
      '403 insufficient balance 归到额度，不算鉴权失败（不回 upstream_auth_failed）', JSON.stringify(quota))
    ok(quota.chatCalls === 1,
      '余额场景同样是凭证级：第二条供给被跳过（上游只收到 1 次 chat）', `chatCalls=${quota.chatCalls}`)

    const budget = await scenario({ mode: 'budget', mockPort: 5113, apiPort: 4393 })
    ok(budget.status === 400 && budget.type === 'invalid_request_error',
      '请求级失败：回 400 invalid_request_error，不是 502', JSON.stringify(budget))
    ok(budget.chatCalls === 1,
      '请求级失败：立刻停手，不再换站（上游只收到 1 次 chat）', `chatCalls=${budget.chatCalls}`)
  } finally {
    stopAll()
  }
}

console.log(`\n${fails === 0 ? '全部通过 ✓' : `失败 ${fails} 项 ✗`}`)
