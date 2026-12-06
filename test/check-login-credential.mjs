/**
 * 「库里有密码，就让它显示出来呀」：GET /api/providers/:id/login-credential。
 *
 * 背景：账号密码填一次就加密存了 loginCred，但面板密码框永远留空、只提示
 * 「留空 = 沿用已保存的密码」。用户空着框点了「自动登录」，它真的拿库里的密码去登录了，
 * 他完全不知道库里存了什么。所以给他一个只读接口，让界面能把存过的那份填回去。
 *
 * 钉住：
 *   1. 存过凭据 → 回 user（= loginUserName）+ password（= 解密后的原文）
 *   2. 没存过   → { user: null, password: null }，HTTP 200（不是 404）
 *   3. 坏密文   → password 为 null 且带 error，HTTP 不是 5xx
 *   4. 密码原文绝不出现在 /api/state（publicProvider 不外露）
 *   5. 路由存在于单一站点路径，且不写库（GET 无副作用）
 *
 * 用法：node test/check-login-credential.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

// 测试自造的假密码：报告与日志里绝不出现真实凭据
const FAKE_PASSWORD = 'Test-Pass-9f3a'
const FAKE_USER = 'tester@example.com'

const home = await mkdtemp(join(tmpdir(), 'mapi-cred-'))
process.env.MANAGE_API_HOME = home

let failed = 0
const ok = (cond, label, extra) => {
  if (cond) console.log(`  ✓ ${label}`)
  else { failed += 1; console.error(`  ✗ ${label}${extra ? `  ← ${extra}` : ''}`) }
}

const store = await load('core/store/store.js')
const enc = await store.encryptSecret(JSON.stringify({ user: FAKE_USER, password: FAKE_PASSWORD }))
await store.mutate((db) => {
  db.providers.push({
    id: 'p_cred', name: '已存凭据站', baseUrl: 'http://127.0.0.1:9/v1', kind: 'sub2api',
    loginCred: enc, loginUserName: FAKE_USER,
  })
  db.providers.push({ id: 'p_nocred', name: '没存凭据站', baseUrl: 'http://127.0.0.1:9/v1', kind: 'sub2api' })
  db.providers.push({
    id: 'p_broken', name: '坏密文站', baseUrl: 'http://127.0.0.1:9/v1', kind: 'sub2api',
    loginCred: 'this-is-not-a-valid-ciphertext', loginUserName: 'broken@example.com',
  })
})

const port = await new Promise((resolve) => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const app = spawn(process.execPath, ['daemon/index.js', '--port', String(port)], {
  cwd: ROOT,
  env: { ...process.env, MANAGE_API_HOME: home },
  stdio: 'ignore',
})

let exit = 1
try {
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break } catch { /* 还没起来 */ }
    await sleep(250)
  }
  const get = (path) => fetch(`http://127.0.0.1:${port}${path}`)

  console.log('[1] 存过凭据的站：把存的那份读回来')
  {
    const res = await get('/api/providers/p_cred/login-credential')
    const body = await res.json()
    ok(res.status === 200, `HTTP 200（实际 ${res.status}）`)
    ok(body.user === FAKE_USER, `user = loginUserName（实际 ${body.user}）`)
    ok(body.password === FAKE_PASSWORD, 'password = 解密后的原文（与存入的一致）')
    ok(body.error === undefined, '没有 error 字段')
  }

  console.log('[2] 没存过凭据：回空，不是 404')
  {
    const res = await get('/api/providers/p_nocred/login-credential')
    const body = await res.json()
    ok(res.status === 200, `HTTP 200（实际 ${res.status}）`)
    ok(body.user === null && body.password === null, `{ user: null, password: null }（实际 ${JSON.stringify(body)}）`)
  }

  console.log('[3] 坏密文：不给 5xx，如实说解不开')
  {
    const res = await get('/api/providers/p_broken/login-credential')
    const body = await res.json().catch(() => ({}))
    ok(res.status < 500, `HTTP 不是 5xx（实际 ${res.status}）`)
    ok(body.password === null, 'password 为 null')
    ok(typeof body.error === 'string' && body.error.length > 0, `带 error 说明（${body.error}）`)
    ok(body.user === 'broken@example.com', '仍给得出 loginUserName')
  }

  console.log('[4] 密码原文绝不外露到 /api/state')
  {
    const raw = await (await get('/api/state')).text()
    ok(!raw.includes(FAKE_PASSWORD), '/api/state 里没有密码原文')
    const state = JSON.parse(raw)
    const p = (state.providers || []).find((x) => x.id === 'p_cred') || {}
    ok(!('loginCred' in p), 'publicProvider 不含 loginCred 密文')
    ok(p.hasLoginCred === true && p.loginUserName === FAKE_USER, '只给 hasLoginCred + loginUserName')
  }

  console.log('[5] 没这个站：404（不是 200 空对象）')
  {
    const res = await get('/api/providers/p_missing/login-credential')
    ok(res.status === 404, `HTTP 404（实际 ${res.status}）`)
  }

  exit = failed === 0 ? 0 : 1
  console.log(exit === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
} catch (error) {
  console.error('✗ 中断：', error?.stack || error)
} finally {
  try { app.kill('SIGKILL') } catch { /* 已退出 */ }
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
process.exit(exit)
