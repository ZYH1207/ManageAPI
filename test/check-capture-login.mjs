/**
 * 「打开站点 → 用户过验证 → 自动捡回令牌」的自检。
 *
 * 现实背景：北辰登录走 Cloudflare Turnstile（settings/public 里 turnstile_enabled=true，
 * site key 0x4AAA...），程序登录过不去；但用户在浏览器登录没问题。
 * 所以这里钉住的是：点一下 → 读 Chrome 新令牌 → 自动导入 → 自动跑续期链；
 * 读不到/还是同一份就超时，**绝不覆盖现有令牌**；同站不并发；撞验证码会留「去验证」标记。
 */
import { createServer } from 'node:http'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
let pass = 0
let fail = 0
const ok = (label, extra) => { pass += 1; console.log(`  ✓ ${label}${extra ? ` — ${extra}` : ''}`) }
const bad = (label, detail) => { fail += 1; console.log(`  ✗ ${label} — ${detail}`) }

// ── mock 站点：profile 校验（导入会话要用）+ refresh
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  for await (const _ of req) { /* 读掉 body */ }
  const token = String(req.headers.authorization || '').replace(/^Bearer\s+/i, '')
  const json = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  if (url.pathname === '/api/v1/user/profile') {
    if (!token) return json(401, { message: 'unauthorized' })
    return json(200, { data: { id: 'u1', balance: 12.5 } })
  }
  if (url.pathname === '/api/v1/auth/refresh') {
    return json(401, { message: 'invalid refresh token' })
  }
  json(404, { message: 'not found' })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

const home = mkdtempSync(join(tmpdir(), 'ma-capture-'))
process.env.MANAGE_API_HOME = home
process.env.MANAGE_API_BROWSER_HOME = join(home, 'no-browser')

const store = await import(join(root, 'core/store/store.js'))
const cap = await import(join(root, 'core/browser/capture-login.js'))
const inv = await import(join(root, 'core/model/inventory.js'))

async function seed(extra = {}) {
  const provider = {
    id: extra.id || 'p1',
    name: extra.name || '北辰',
    baseUrl: `${base}/v1`,
    siteUrl: `http://127.0.0.1:${server.address().port}`,
    kind: 'sub2api',
    kindSource: 'manual',
    adminTokenSource: 'session',
    adminToken: await store.encryptSecret(extra.token || 'old-token'),
    adminTokenTail: String(extra.token || 'old-token').slice(-6),
    adminTokenExpiresAt: extra.expiresAt || new Date(Date.now() + 2 * 3600_000).toISOString(),
    tokenStatus: 'ok',
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  await store.mutate((db) => {
    db.providers = (db.providers || []).filter((p) => p.id !== provider.id)
    db.providers.push(provider)
  })
  return provider
}
const raw = async (id) => (await store.readDb()).providers.find((p) => p && p.id === id)

console.log('打开站点 → 过验证 → 自动捡回令牌')

// 1. openInBrowser：macOS 用 open 打开，URL 不合法要拒
{
  const calls = []
  await cap.openInBrowser(`${base}/login`, { platform: 'darwin', spawnImpl: (cmd, args) => { calls.push([cmd, ...args]); return { on() {}, unref() {} } } })
  if (calls[0] && calls[0][0] === 'open' && calls[0][1] === `${base}/login`) ok('macOS 用系统 open 打开登录页')
  else bad('open 调用', JSON.stringify(calls))
  let rejected = false
  try { await cap.openInBrowser('file:///etc/passwd', { platform: 'darwin', spawnImpl: () => ({ on() {}, unref() {} }) }) } catch { rejected = true }
  if (rejected) ok('只允许 http(s)，其它协议直接拒')
  else bad('协议校验', 'file:// 也放过了')
}

// 2. 读到新令牌 → 导入 + 跑链（链里 refresh 失败、没有账号 → 仍以导入成功为准）
{
  await seed({ id: 'p-new', token: 'old-token' })
  const opened = []
  const result = await cap.captureLogin('p-new', {
    opener: (url) => { opened.push(url); return Promise.resolve() },
    intervalMs: 5,
    timeoutMs: 300,
    readTokens: () => ({ source: 'Chrome', tokens: { accessToken: `browser-new-${base.length}` } }),
    sameToken: async () => false,
    logger: null,
  })
  const p = await raw('p-new')
  if (result.phase === 'captured' && result.captured) ok('读到新令牌 → phase=captured')
  else bad('捕获成功', JSON.stringify(result))
  if (opened[0] && opened[0].endsWith('/login')) ok('先在浏览器打开的是该站登录页', opened[0])
  else bad('打开登录页', JSON.stringify(opened))
  const current = await inv.revealAdminToken('p-new')
  if (current && current !== 'old-token') ok('新令牌真的导入了（库里的变了）')
  else bad('导入落库', String(current))
  if (result.chain && Array.isArray(result.chain.steps)) ok('导入后自动跑了续期链，并带回每步结果')
  else bad('自动跑链', JSON.stringify(result.chain))
  if (!JSON.stringify(result).includes('browser-new-') && !JSON.stringify(result).includes('old-token')) ok('返回值里没有任何令牌原文')
  else bad('泄漏令牌', 'capture 结果里出现了令牌')
}

// 3. 浏览器里还是同一份 → 超时，不写库
{
  await seed({ id: 'p-same', token: 'same-token' })
  const before = await raw('p-same')
  const result = await cap.captureLogin('p-same', {
    open: false,
    intervalMs: 5,
    timeoutMs: 60,
    readTokens: () => ({ source: 'Chrome', tokens: { accessToken: 'same-token' } }),
    sameToken: async () => true,
  })
  const after = await raw('p-same')
  if (result.phase === 'timeout' && !result.captured) ok('读到同一份 → timeout')
  else bad('同令牌超时', JSON.stringify(result))
  if (JSON.stringify(before.adminToken) === JSON.stringify(after.adminToken) && before.adminTokenExpiresAt === after.adminTokenExpiresAt) {
    ok('超时绝不覆盖现有令牌与到期时间')
  } else bad('超时覆盖', '令牌/到期被改写')
}

// 4. 根本没有登录态（读不到）→ 超时
{
  await seed({ id: 'p-none', token: 'keep-me' })
  const result = await cap.captureLogin('p-none', { open: false, intervalMs: 5, timeoutMs: 40, readTokens: () => null, sameToken: async () => false })
  const p = await raw('p-none')
  if (result.phase === 'timeout' && p.adminTokenTail === 'eep-me') ok('读不到登录态 → timeout，不动令牌')
  else bad('空读取', JSON.stringify({ phase: result.phase, tail: p.adminTokenTail }))
}

// 5. 并发：同一站已有等待中的捕获 → 直接拒
{
  await seed({ id: 'p-busy', token: 'x' })
  cap.startCaptureLogin('p-busy', { open: false, intervalMs: 10, timeoutMs: 5000, readTokens: () => null })
  let rejected = false
  try { cap.startCaptureLogin('p-busy', { open: false }) } catch (error) { rejected = error.code === 'CAPTURE_BUSY' }
  if (rejected) ok('同站并发 → CAPTURE_BUSY（不会两个一起轮询）')
  else bad('并发拒绝', '第二次没被拒')
  const status = cap.captureStatus('p-busy')
  if (status.phase === 'waiting') ok('status 能查到 waiting（前端据此显示「等你在浏览器完成验证」）')
  else bad('status waiting', JSON.stringify(status))
}

// 6. 撞验证码的「去验证」标记：同到期周期只记一次，capture 成功后清掉
{
  await seed({ id: 'p-verify', token: 'y', expiresAt: '2026-12-08T07:43:00.000Z' })
  const first = await inv.markManualVerify('p-verify', { reason: '站点返回 400：此站需要在官网完成人机验证', expiresAt: '2026-12-08T07:43:00.000Z' })
  const second = await inv.markManualVerify('p-verify', { reason: '又失败了一次', expiresAt: '2026-12-08T07:43:00.000Z' })
  const view = inv.publicProvider(await raw('p-verify'))
  if (first === true && second === false && view.manualVerifyNeeded && view.manualVerifyNeeded.reason.includes('人机验证')) {
    ok('撞验证码 → 写 manualVerifyNeeded；同一到期周期只记一次（不重复轰炸）')
  } else bad('去验证标记', JSON.stringify({ first, second, mv: view.manualVerifyNeeded }))
  if (view.manualVerifyNeeded && !JSON.stringify(view.manualVerifyNeeded).includes('old-token')) ok('该字段不含任何令牌')
  else bad('字段泄漏', JSON.stringify(view.manualVerifyNeeded))
  // capture 成功 → 清掉标记
  await cap.captureLogin('p-verify', {
    open: false, intervalMs: 5, timeoutMs: 300,
    readTokens: () => ({ source: 'Chrome', tokens: { accessToken: `after-verify-${base.length}` } }),
    sameToken: async () => false,
  })
  const cleared = inv.publicProvider(await raw('p-verify'))
  if (cleared.manualVerifyNeeded === null) ok('捕获成功 → 清掉「去验证」标记')
  else bad('清标记', JSON.stringify(cleared.manualVerifyNeeded))
}

// 6.5 结构化通知：两端通知中心直接渲染 verifyNotices，同周期只有一条，续上后消失
{
  await seed({ id: 'p-notice', token: 'z', expiresAt: '2026-12-08T07:43:00.000Z' })
  await inv.markManualVerify('p-notice', { reason: '站点返回 400：此站需要在官网完成人机验证', expiresAt: '2026-12-08T07:43:00.000Z' })
  await inv.markManualVerify('p-notice', { reason: '又来一次', expiresAt: '2026-12-08T07:43:00.000Z' })
  const providers = (await store.readDb()).providers
  const notices = inv.verifyNoticesOf(providers, Date.parse('2026-12-06T00:00:00Z'))
  const mine = notices.filter((n) => n.providerId === 'p-notice')
  if (mine.length === 1) ok('通知中心条目：同站同到期周期只出一条（不重复轰炸）')
  else bad('通知去重', JSON.stringify(notices))
  const n = mine[0] || {}
  if (n.title && n.title.includes('北辰') && n.title.includes('验证一次') && n.action === 'capture-login' && n.providerId === 'p-notice') {
    ok('通知带标题与 action=capture-login（点一下直达捕获）', n.title)
  } else bad('通知字段', JSON.stringify(n))
  if (String(n.desc || '').includes('到期') && String(n.desc || '').includes('只剩')) ok('通知正文含到期时间与剩余天数')
  else bad('通知正文', String(n.desc))
  if (!String(n.desc || '').includes('old-token') && !String(n.desc || '').includes('z')) ok('通知正文不含令牌')
  else bad('通知泄漏', String(n.desc))
  // 续上之后（capture 成功清标记）→ 通知自己消失
  await cap.captureLogin('p-notice', {
    open: false, intervalMs: 5, timeoutMs: 300,
    readTokens: () => ({ source: 'Chrome', tokens: { accessToken: `notice-after-${base.length}` } }),
    sameToken: async () => false,
  })
  const after = inv.verifyNoticesOf((await store.readDb()).providers)
  if (!after.some((x) => x.providerId === 'p-notice')) ok('捕获成功后「去验证」通知自动消失（不需要已读）')
  else bad('通知未消失', JSON.stringify(after))
}

// 6.8 「本来就在登录态」：precheck 直接算成功，不干等 180 秒（rapid 实测 bug）
{
  const chainOptions = { browserSession: () => null }  // 别去读真机 Chrome
  // a) 同一份 + 有效 → already-valid，不写库、不进 waiting
  await seed({ id: 'p-already', token: 'same-valid' })
  const before = await raw('p-already')
  const dir = join(home, 'pre-a')
  const entries = [
    { origin: `${base}`, key: 'access_token', value: `same-valid` },
    { origin: `${base}`, key: 'token_expires_at', value: new Date(Date.now() + 86400_000).toISOString() },
  ]
  const r1 = await cap.captureLoginAuto('p-already', {
    entriesByDir: new Map([[dir, entries]]),
    verify: () => 'found-valid',
    chainOptions,
  })
  const after = await raw('p-already')
  if (r1.phase === 'captured' && r1.captured && r1.reason === 'already-valid') ok('本来就在登录态 → 直接 captured（reason=already-valid），不等待', r1.detail)
  else bad('already-valid', JSON.stringify(r1))
  if (JSON.stringify(before.adminToken) === JSON.stringify(after.adminToken)) ok('同一份令牌不重复写库（不会无谓轮换 refresh）')
  else bad('无谓写库', '同一份令牌被重写了')
  if (r1.chain && r1.chain.final) ok('precheck 后仍跑了一次续期链，并带回结果')
  else bad('precheck 跑链', JSON.stringify(r1.chain))
  if (cap.captureStatus('p-already').phase === 'captured') ok('status 立刻显示 captured（前端不用轮询等）')
  else bad('captured 状态', JSON.stringify(cap.captureStatus('p-already')))

  // b) 不同令牌 + 有效 → new-token，并真的导入
  await seed({ id: 'p-newer', token: 'old-one' })
  const r2 = await cap.captureLoginAuto('p-newer', {
    entriesByDir: new Map([[join(home, 'pre-b'), [
      { origin: `${base}`, key: 'access_token', value: `brand-new-${base.length}` },
      { origin: `${base}`, key: 'token_expires_at', value: new Date(Date.now() + 86400_000).toISOString() },
    ]]]),
    verify: () => 'found-valid',
    chainOptions,
  })
  const imported = await inv.revealAdminToken('p-newer')
  if (r2.reason === 'new-token' && imported === `brand-new-${base.length}`) ok('读到不同令牌 → reason=new-token 并导入')
  else bad('new-token', JSON.stringify({ reason: r2.reason, imported: Boolean(imported) }))

  // c) 浏览器里没有有效令牌 → 才进入 waiting 并打开浏览器
  await seed({ id: 'p-wait', token: 'keep' })
  const opened = []
  const r3 = await cap.captureLoginAuto('p-wait', {
    entriesByDir: new Map([[join(home, 'pre-c'), []]]),
    verify: () => 'found-invalid',
    opener: (url) => { opened.push(url); return Promise.resolve() },
    intervalMs: 5,
    timeoutMs: 40,
    chainOptions,
  })
  await new Promise((resolve) => setTimeout(resolve, 30)) // 打开浏览器是后台起的，等一拍
  if (r3.phase === 'waiting' && r3.captured === false && opened.length === 1) ok('没有可用令牌 → 才打开浏览器进入 waiting（reason=waiting）', opened[0])
  else bad('waiting 分支', JSON.stringify({ phase: r3.phase, opened }))

  // d) 令牌有效但 refresh 已失效（rapid 那种）→ 仍算 captured，链失败如实带回，不当成「验证失败」
  await seed({ id: 'p-noref', token: 'valid-but-stale-refresh' })
  const r4 = await cap.captureLoginAuto('p-noref', {
    entriesByDir: new Map([[join(home, 'pre-d'), [
      { origin: `${base}`, key: 'access_token', value: 'valid-but-stale-refresh' },
      { origin: `${base}`, key: 'token_expires_at', value: new Date(Date.now() + 3600_000).toISOString() },
    ]]]),
    verify: () => 'found-valid',
    chainOptions,
  })
  if (r4.phase === 'captured' && r4.captured && r4.chain && r4.chain.final === 'failed') {
    ok('令牌有效但 refresh 失效 → 仍 captured，链失败如实带回（不伪装成验证失败）')
  } else bad('valid+dead-refresh', JSON.stringify(r4))
}

// 7. 非验证码失败不发「去验证」（走普通失败），isCaptchaError 判定不回归
{
  if (!inv.isCaptchaError('站点返回 400：此站需要在官网完成人机验证') && !inv.isCaptchaError('ALTCHA_VERIFICATION_FAILED')) bad('验证码识别', '真实验证码没认出来')
  else ok('真实验证码仍能被认出来（去验证只在验证码时触发）')
  if (!inv.isCaptchaError('请求超时（12000ms）')) ok('普通超时/网络失败不算验证码')
  else bad('误判验证码', '超时被当成验证码')
}

server.close()
rmSync(home, { recursive: true, force: true })
console.log('')
if (fail) {
  console.log(`${fail} 项失败`)
  process.exit(1)
}
console.log(`✓ 全部通过（${pass} 项）`)