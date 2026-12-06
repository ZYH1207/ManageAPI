/**
 * 「后台真实 Chrome 自动登录」的自检（不启真 Chrome：注入了假驱动）。
 *
 * 真实浏览器可行性已在 PoC 里验过：
 *   - 北辰 Turnstile 在 headful Chrome 里 13.7 秒自动出 token（无输入、无点击）；
 *   - `--headless=new` 里 47 秒都不出 token → 必须 headful；
 *   - rapid 登录页 headful 30–46 秒也没出 token → 这类站返回 needs-manual。
 *
 * 这里钉住编排逻辑：已登录直接读、填表登录成功、Turnstile 超时降级、驱动崩溃、
 * 同站并发拒绝、没账号密码降级，以及「密码不进返回值/日志」「Chrome 一定关掉」。
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
let pass = 0
let fail = 0
const ok = (label, extra) => { pass += 1; console.log(`  ✓ ${label}${extra ? ` — ${extra}` : ''}`) }
const bad = (label, detail) => { fail += 1; console.log(`  ✗ ${label} — ${detail}`) }

const station = createServer(async (req, res) => {
  for await (const _ of req) { /* 读掉 body */ }
  const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
  if (req.url.startsWith('/api/v1/user/profile')) return json(200, { data: { id: 'u1', balance: 9.9 } })
  if (req.url.startsWith('/api/v1/auth/refresh')) return json(401, { message: 'invalid refresh token' })
  json(404, { message: 'not found' })
})
await new Promise((resolve) => station.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${station.address().port}`

const home = mkdtempSync(join(tmpdir(), 'ma-blogin-'))
process.env.MANAGE_API_HOME = home
process.env.MANAGE_API_BROWSER_HOME = join(home, 'no-browser')

const store = await import(join(root, 'core/store/store.js'))
const bl = await import(join(root, 'core/browser/browser-login.js'))
const cdp = await import(join(root, 'core/browser/chrome-cdp.js'))
const inv = await import(join(root, 'core/model/inventory.js'))

const PASSWORD = 'super-secret-pw-123'

async function seed({ id = 'p1', withCred = true, token = 'old-token' } = {}) {
  await store.mutate((db) => {
    db.providers = (db.providers || []).filter((p) => p.id !== id)
    db.providers.push({
      id,
      name: id,
      baseUrl: `${base}/v1`,
      siteUrl: base,
      kind: 'sub2api',
      kindSource: 'manual',
      adminTokenSource: 'login',
      adminToken: null,
      adminTokenTail: String(token).slice(-6),
      adminTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      loginCred: withCred ? null : undefined,
      tokenStatus: 'ok',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    })
  })
  if (withCred) {
    const { encryptSecret } = store
    const enc = await encryptSecret(JSON.stringify({ user: 'tester@example.com', password: PASSWORD }))
    await store.mutate((db) => {
      const p = db.providers.find((x) => x.id === id)
      if (p) p.loginCred = enc
    })
  }
}

const futureIso = () => new Date(Date.now() + 2 * 86400_000).toISOString()

/** 造一个假驱动；steps 决定行为；记录 close 与收到的密码 */
function fakeDriver(plan) {
  const seen = { closed: 0, passwords: [], fills: 0 }
  let reads = 0
  return {
    seen,
    driver: {
      async readTokens() {
        reads += 1
        return plan.readTokens(reads)
      },
      async fillAndSubmit(user, password) {
        seen.fills += 1
        seen.passwords.push(password)
        return plan.fillAndSubmit ? plan.fillAndSubmit(user, password) : { ok: true }
      },
      async waitTurnstile(ms) {
        return plan.waitTurnstile ? plan.waitTurnstile(ms) : { ok: true }
      },
      async close() { seen.closed += 1 },
    },
  }
}

console.log('后台真实 Chrome 自动登录（假驱动自检）')

// 1. 已经是登录态 → 直接读
{
  await seed({ id: 'p-already' })
  const { driver, seen } = fakeDriver({
    readTokens: () => ({ tokens: { accessToken: 'already-token', refreshToken: null, expiresAt: futureIso() } }),
  })
  const result = await bl.runBrowserLogin('p-already', { driver: () => driver })
  if (result.phase === 'captured' && result.reason === 'already-logged-in') ok('已登录 → 直接 captured（不填表）', result.detail)
  else bad('已登录', JSON.stringify(result))
  if (seen.fills === 0) ok('已登录时不碰登录表单')
  else bad('多余填表', String(seen.fills))
  if (seen.closed === 1) ok('Chrome 用一次就关（finally 回收）')
  else bad('关闭次数', String(seen.closed))
  const current = await inv.revealAdminToken('p-already')
  if (current === 'already-token') ok('读到的令牌已入库')
  else bad('入库', String(Boolean(current)))
}

// 2. 填表 + Turnstile 通过 → 抓到新令牌
{
  await seed({ id: 'p-fill' })
  const { driver, seen } = fakeDriver({
    readTokens: (n) => (n === 1 ? null : { tokens: { accessToken: 'after-login-token', refreshToken: 'ref-after', expiresAt: futureIso() } }),
    fillAndSubmit: () => ({ ok: true }),
    waitTurnstile: () => ({ ok: true }),
  })
  const result = await bl.runBrowserLogin('p-fill', { driver: () => driver })
  if (result.phase === 'captured' && result.reason === 'login-submitted') ok('填表 + Turnstile 通过 → captured（login-submitted）')
  else bad('填表登录', JSON.stringify(result))
  if (seen.passwords.length === 1 && seen.passwords[0] === PASSWORD) ok('驱动确实拿到了账号密码（只在内存里）')
  else bad('密码传递', String(seen.passwords.length))
  if (!JSON.stringify(result).includes(PASSWORD)) ok('返回值里不含密码')
  else bad('密码泄漏', '结果里出现密码')
}

// 3. Turnstile 超时（rapid 那种）→ needs-manual，不假装成功
{
  await seed({ id: 'p-ts' })
  const { driver, seen } = fakeDriver({
    readTokens: () => null,
    waitTurnstile: () => ({ ok: false, reason: 'Turnstile 出 token 超时（60 秒）' }),
  })
  const result = await bl.runBrowserLogin('p-ts', { driver: () => driver })
  if (result.phase === 'needs-manual' && result.reason === 'turnstile-timeout') ok('Turnstile 超时 → needs-manual（前端改走「去验证」）')
  else bad('Turnstile 超时', JSON.stringify(result))
  if (seen.closed === 1) ok('超时也一样关掉 Chrome')
  else bad('超时未关闭', String(seen.closed))
}

// 4. 驱动崩溃（Chrome 起不来/CDP 断）→ failed，且进程回收
{
  await seed({ id: 'p-crash' })
  const { driver, seen } = fakeDriver({
    readTokens: () => { throw new Error('Chrome 连接已断开') },
  })
  const result = await bl.runBrowserLogin('p-crash', { driver: () => driver })
  if (result.phase === 'failed' && result.reason === 'browser-error') ok('驱动崩溃 → failed（如实带回原因）', result.detail)
  else bad('崩溃处理', JSON.stringify(result))
  if (seen.closed === 1) ok('崩溃路径同样回收 Chrome')
  else bad('崩溃未回收', String(seen.closed))
  if (!JSON.stringify(result).includes(PASSWORD)) ok('崩溃信息里不含密码')
  else bad('崩溃泄漏密码', '结果里出现密码')
}

// 5. 没账号密码 → needs-manual（不启浏览器也不硬试）
{
  await seed({ id: 'p-nocred', withCred: false })
  const { driver, seen } = fakeDriver({ readTokens: () => null })
  const result = await bl.runBrowserLogin('p-nocred', { driver: () => driver })
  if (result.phase === 'needs-manual' && result.reason === 'no-credentials') ok('没存账号密码 → needs-manual（提示先填一次）')
  else bad('无凭据', JSON.stringify(result))
  if (seen.fills === 0) ok('没凭据时不尝试填表')
  else bad('不该填表', String(seen.fills))
}

// 6. 同站并发 → 直接拒（防止两个 Chrome 抢同一 profile）
{
  await seed({ id: 'p-busy' })
  const slow = {
    async readTokens() { await new Promise((r) => setTimeout(r, 300)); return { tokens: { accessToken: 'slow-token', refreshToken: null, expiresAt: futureIso() } } },
    async fillAndSubmit() { return { ok: true } },
    async waitTurnstile() { return { ok: true } },
    async close() {},
  }
  const first = bl.runBrowserLogin('p-busy', { driver: () => slow })
  let busyCode = ''
  try { await bl.runBrowserLogin('p-busy', { driver: () => slow }) } catch (error) { busyCode = error.code || '' }
  const result = await first
  if (busyCode === 'BROWSER_LOGIN_BUSY' && result.phase === 'captured') ok('同站并发 → BROWSER_LOGIN_BUSY（不会两个 Chrome 抢一个 profile）')
  else bad('并发', JSON.stringify({ busyCode, phase: result.phase }))
}

// 7. 基础件：profile 目录 0700 + Chrome 路径可配置
{
  const dir = cdp.profileDirOf('x', home)
  const mode = statSync(dir).mode & 0o777
  if (mode === 0o700) ok('浏览器 profile 目录是 0700', String(mode.toString(8)))
  else bad('profile 权限', String(mode.toString(8)))
  const fakePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  if (cdp.findChromePath({ chromePath: fakePath }) === fakePath) ok('settings.chromePath 可指定 Chrome 路径')
  else bad('chromePath', cdp.findChromePath({ chromePath: fakePath }))
  if (cdp.findChromePath({ chromePath: '/nope/chrome' }) === '') ok('指定了不存在的路径就老实报空（不瞎跑）')
  else bad('chromePath 校验', '不存在的路径也被接受')
}

bl.resetBrowserLoginsForTest()
station.close()
rmSync(home, { recursive: true, force: true })
console.log('')
if (fail) {
  console.log(`${fail} 项失败`)
  process.exit(1)
}
console.log(`✓ 全部通过（${pass} 项）`)