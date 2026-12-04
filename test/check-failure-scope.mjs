/**
 * 失败作用域分流的**端到端**验证：真起 mock + 网关，看真实响应。
 *
 * 纯口径（kind→scope、skipTargetOf、执行序模拟、静态接线）在
 * test/check-failure-scope-static.mjs —— 那份不 spawn、不联网，进 release 门的
 * 纯静态回归桶。本文件要 spawn 子进程，被归入 IO 桶默认跳过，需要显式跑：
 *   node test/check-failure-scope.mjs
 *
 * 三种 mock 模式（authfail / noquota / budget）各自只改 chat 分支，
 * /models 照常返回，所以这些站仍能被正常同步、建供给、进候选。
 */
let fails = 0
function ok(cond, name, extra) {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${!cond && extra ? `  ← ${extra}` : ''}`)
  if (!cond) { fails += 1; process.exitCode = 1 }
}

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
