/**
 * 后台登录改成「异步启动 + 轮询进度」。
 *
 * 用户实测：「点完之后过了 10 多秒才建好，建好之后又加载了半天，10 多秒才自动弹出浏览器」——
 * 因为 POST /browser-login 原来同步阻塞，前端只能干等。现在默认立刻返回 starting，
 * 进度走 GET /browser-login/status；`?sync=1` 仍走原来的同步行为（兼容脚本）。
 *
 * 另外钉两件用户当场报的：
 *   - 登录成功要顺手同步余额/分组（「登录完显示余额未同步」）
 *   - 成功关掉独立浏览器后要把用户的 Chrome 还回前台（开关可关）
 *
 * 用法：node test/check-login-async.mjs
 */
import { spawn } from 'node:child_process'
import http from 'node:http'
import { createServer } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const home = await mkdtemp(join(tmpdir(), 'mapi-login-async-'))
process.env.MANAGE_API_HOME = home

let failed = 0
const ok = (cond, label, extra) => {
  if (cond) console.log(`  ✓ ${label}`)
  else { failed += 1; console.error(`  ✗ ${label}${extra ? `  ← ${extra}` : ''}`) }
}

// 假站点：importProviderSession 会真的发一次只读校验，打不通就会把整次登录判成 failed
const sitePort = await new Promise((resolve) => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const site = http.createServer((req, res) => {
  res.writeHead(200, { 'Content-Type': 'application/json' })
  // profile 校验要求 data.id 是 string/number 且 balance 是数值，否则整次登录判 failed
  res.end(JSON.stringify({ success: true, data: { id: 'u1', username: 'async@example.com', balance: 12.5 } }))
})
await new Promise((r) => site.listen(sitePort, '127.0.0.1', r))
const BASE = `http://127.0.0.1:${sitePort}/v1`

const store = await load('core/store/store.js')
const bl = await load('core/browser/browser-login.js')
const inv = await load('core/model/inventory.js')
const enc = await store.encryptSecret(JSON.stringify({ user: 'async@example.com', password: 'FakePass-abc' }))
const futureIso = () => new Date(Date.now() + 2 * 86400_000).toISOString()

await store.mutate((db) => {
  // 有凭据的站：给假驱动用
  db.providers.push({
    id: 'p_async', name: '异步站', baseUrl: BASE, apiBase: BASE, siteUrl: `http://127.0.0.1:${sitePort}`, kind: 'sub2api',
    loginCred: enc, loginUserName: 'async@example.com',
    adminTokenSource: 'session', adminTokenExpiresAt: futureIso(), tokenStatus: 'ok',
  })
  // 没凭据的站：用来验「HTTP 默认异步 vs ?sync=1 同步」
  db.providers.push({ id: 'p_nocred', name: '无凭据站', baseUrl: BASE, apiBase: BASE, kind: 'sub2api' })
})

/** 永远不返回的假驱动：模拟「浏览器起不来 / 卡在等 Turnstile」 */
function stuckDriver() {
  const seen = { closed: 0 }
  return {
    seen,
    driver: {
      async readTokens() { return null },
      async fillAndSubmit() { return { ok: true } },
      async waitTurnstile() { return new Promise(() => {}) },
      async reveal() { return true },
      async close() { seen.closed += 1 },
    },
  }
}

let exit = 1
try {
  const srv = await load('daemon/server.js')

  console.log('[1] 默认异步：POST 不等浏览器起来就返回 starting')
  {
    bl.resetBrowserLoginsForTest()
    const { driver } = stuckDriver()
    const t0 = Date.now()
    const job = srv.startBrowserLoginJob('p_async', {
      driver: () => driver,
      onCaptured: () => {},
    })
    const ms = Date.now() - t0
    ok(ms < 300, `立刻返回（${ms}ms）`)
    ok(job.phase === 'running' && Boolean(job.startedAt), `登记表里是 running（${job.phase}）`)
    const st = srv.browserLoginStatusOf('p_async')
    ok(st.phase === 'running' && st.running === true, `status 读到 running（${st.phase}）`)
    ok(typeof st.elapsedMs === 'number' && st.elapsedMs >= 0, `status 给出 elapsedMs（${st.elapsedMs}）`)

    console.log('[2] 取消后 status 立刻读到 cancelled')
    const cancelled = await bl.cancelBrowserLogin('p_async')
    ok(cancelled === true, '取消返回 true')
    // 后台 promise 收尾需要一拍
    for (let i = 0; i < 40 && srv.browserLoginStatusOf('p_async').phase === 'running'; i += 1) await sleep(50)
    const after = srv.browserLoginStatusOf('p_async')
    ok(after.phase === 'cancelled', `status → cancelled（实际 ${after.phase}）`)
    ok(after.result && after.result.phase === 'cancelled', 'result.phase 也是 cancelled')
    ok(!('credential' in (after.result || {})) && !('user' in (after.result || {})), 'status 不回任何凭据字段')
  }

  console.log('[3] 成功路径：状态转 captured，并触发余额采集钩子')
  {
    bl.resetBrowserLoginsForTest()
    let capturedCalls = 0
    const { driver } = stuckDriver()
    driver.waitTurnstile = async () => ({ ok: true })
    driver.fillAndSubmit = async () => ({ ok: true })
    driver.readTokens = async () => ({ tokens: { accessToken: 'async-new-token', refreshToken: null, expiresAt: futureIso() } })
    // 首次读也会命中「已登录」；直接按 already-logged-in 走，等价于成功捕获
    srv.startBrowserLoginJob('p_async', { driver: () => driver, onCaptured: () => { capturedCalls += 1 } })
    for (let i = 0; i < 60 && srv.browserLoginStatusOf('p_async').phase === 'running'; i += 1) await sleep(50)
    const st = srv.browserLoginStatusOf('p_async')
    ok(st.phase === 'captured', `status → captured（实际 ${st.phase}：${JSON.stringify(st.result).slice(0, 200)}）`)
    await sleep(150)
    ok(capturedCalls >= 1, `捕获后调了余额/分组采集钩子（${capturedCalls} 次）`)
  }

  console.log('[4] 关窗后把用户浏览器还回前台：开关为 false 时不做')
  {
    const off = bl.reactivateUserChrome({ __activateOnDone: false })
    ok(off === false, '开关关闭时返回 false（不 spawn）')
    const src = await readFile(join(ROOT, 'core/browser/browser-login.js'), 'utf8')
    ok(/settings\.activateBrowserOnLoginDone === false/.test(src), '开关从 settings.activateBrowserOnLoginDone 读')
    ok(/if \(options\.__phase === 'captured'\) reactivateUserChrome\(options\)/.test(src), '主流程成功关窗后调用')
    ok(/if \(captured\) reactivateUserChrome\(options\)/.test(src), '接管成功关窗后调用')
    // 上一次「激活前台」其实从没生效：spawn 没 import，ReferenceError 被空 catch 吞掉
    ok(/import \{ spawn \} from 'node:child_process'/.test(src), 'browser-login.js 真的 import 了 spawn（之前漏了）')
  }

  console.log('[5] 空凭据站：默认异步、?sync=1 仍同步返回最终 phase（HTTP 实测）')
  {
    const port = await new Promise((resolve) => {
      const s = createServer()
      s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
    })
    const app = spawn(process.execPath, ['daemon/index.js', '--port', String(port)], {
      cwd: ROOT, env: { ...process.env, MANAGE_API_HOME: home }, stdio: 'ignore',
    })
    try {
      for (let i = 0; i < 80; i += 1) {
        try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break } catch { /* 还没起来 */ }
        await sleep(250)
      }
      const post = (path) => fetch(`http://127.0.0.1:${port}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
      })
      const t0 = Date.now()
      const started = await (await post('/api/providers/p_nocred/browser-login')).json()
      const ms = Date.now() - t0
      ok(started.phase === 'starting' && started.started === true, `默认异步回 starting（${started.phase}，${ms}ms）`)
      ok(ms < 1500, `HTTP 立刻返回（${ms}ms）`)

      // status 最终应落到 needs-credentials（这个站没有账号密码）
      let st = null
      for (let i = 0; i < 60; i += 1) {
        st = await (await fetch(`http://127.0.0.1:${port}/api/providers/p_nocred/browser-login/status`)).json()
        if (st.phase !== 'running') break
        await sleep(100)
      }
      ok(st.phase === 'needs-credentials', `status 落到 needs-credentials（实际 ${st.phase}）`)

      const syncBody = await (await post('/api/providers/p_nocred/browser-login?sync=1')).json()
      ok(syncBody.phase === 'needs-credentials', `?sync=1 同步返回最终 phase（${syncBody.phase}）`)

      const idle = await (await fetch(`http://127.0.0.1:${port}/api/providers/p_never/browser-login/status`)).json()
      ok(idle.phase === 'idle', `没跑过的站 status 是 idle（${idle.phase}）`)
    } finally {
      try { app.kill('SIGKILL') } catch { /* 已退出 */ }
    }
  }

  exit = failed === 0 ? 0 : 1
  console.log(exit === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
} catch (error) {
  console.error('✗ 中断：', error?.stack || error)
} finally {
  try { site.close() } catch { /* 已关 */ }
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
process.exit(exit)
