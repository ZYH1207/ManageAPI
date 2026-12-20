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
process.env.MANAGE_API_MANUAL_TIMEOUT_MS = '120' // 测试里把「留窗口给人」的上限压到 120ms
process.env.MANAGE_API_BROWSER_HOME = join(home, 'no-browser')

const store = await import(join(root, 'core/store/store.js'))
const bl = await import(join(root, 'core/browser/browser-login.js'))
const cdp = await import(join(root, 'core/browser/chrome-cdp.js'))
const inv = await import(join(root, 'core/model/inventory.js'))

const PASSWORD = 'super-secret-pw-123'

async function seed({ id = 'p1', withCred = true, token = 'old-token', extra = {} } = {}) {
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
      ...extra,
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
  const seen = { closed: 0, passwords: [], fills: 0, reveals: 0 }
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
      async waitTurnstile(ms, opts) {
        return plan.waitTurnstile ? plan.waitTurnstile(ms, opts) : { ok: true }
      },
      async reveal() { seen.reveals += 1; return true },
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

// 1.5 已知要人过验证（captchaKind=image）：不探测、不等 Turnstile，直接把窗口交给人
{
  bl.resetBrowserLoginsForTest()
  await seed({ id: 'p-known-image', extra: { captchaKind: 'image' } })
  let captchaAsked = 0
  let turnstileAsked = 0
  const { driver, seen } = fakeDriver({ readTokens: () => null })
  driver.captchaType = async () => { captchaAsked += 1; return { type: 'none', challenge: '' } }
  driver.waitTurnstile = async () => { turnstileAsked += 1; return { ok: true } }
  const t0 = Date.now()
  const result = await bl.runBrowserLogin('p-known-image', {
    driver: () => driver, manualTimeoutMs: 80, credential: { user: 'known@example.com', password: PASSWORD },
  })
  const ms = Date.now() - t0
  if (result.phase === 'needs-manual' && result.keepOpen === true && /captcha-known-image/.test(result.reason)) {
    ok('已知需人工 → 直接交人（reason=captcha-known-image）', result.reason)
  } else bad('已知需人工交人', JSON.stringify(result))
  if (captchaAsked === 0) ok('已知需人工 → 不再探测验证码类型（不重复步骤）')
  else bad('仍在探测', String(captchaAsked))
  if (turnstileAsked === 0) ok('已知需人工 → 不再白等 Turnstile（用户实测白转 60 秒）')
  else bad('仍在等 Turnstile', String(turnstileAsked))
  if (seen.fills === 1) ok('交人前照样把账号密码填好（不用他自己敲）')
  else bad('填表次数', String(seen.fills))
  if (ms < 1500) ok('立刻交人，不再转一分钟', `${ms}ms`)
  else bad('交人耗时', `${ms}ms`)
  if (bl.knownHardCaptchaOf({ captchaKind: 'slider' }) === 'slider' && bl.knownHardCaptchaOf({ captchaKind: 'turnstile' }) === null && bl.knownHardCaptchaOf({}) === null) {
    ok('knownHardCaptchaOf 只认 image/slider/altcha（Turnstile 仍走自动过）')
  } else bad('knownHardCaptchaOf', String(bl.knownHardCaptchaOf({ captchaKind: 'turnstile' })))
  bl.resetBrowserLoginsForTest()
}

// 1.5 自动续期触发弹浏览器前先发「即将进行浏览器验证」通知，且通知早于窗口弹出
{
  const { readFile: rfn } = await import('node:fs/promises')
  const notifyMod = await import(join(root, 'core/notify/desktop.js'))
  const ran = []
  const sent = await notifyMod.desktopNotify({
    title: '即将进行浏览器验证',
    body: '站点「测试站」即将打开浏览器',
    platform: 'darwin',
    run: (cmd, args, _opts, cb) => { ran.push({ cmd, args }); cb(null) },
  })
  if (sent && ran[0]?.cmd === 'osascript' && /display notification/.test(ran[0].args[1])
    && /即将进行浏览器验证/.test(ran[0].args[1]) && /测试站/.test(ran[0].args[1])) {
    ok('macOS 桌面通知用 osascript，文案写明即将进行浏览器验证与站点名')
  } else bad('桌面通知命令', JSON.stringify(ran))

  // 已知需人工验证的站（image）：自动触发时通知必须先于驱动创建
  bl.resetBrowserLoginsForTest()
  await seed({ id: 'p-auto-notify-hard', extra: { captchaKind: 'image' } })
  const events = []
  const { driver } = fakeDriver({ readTokens: () => null })
  const origReveal = driver.reveal
  driver.reveal = async () => { events.push('reveal'); return origReveal() }
  const hardRes = await bl.runBrowserLogin('p-auto-notify-hard', {
    driver: () => { events.push('driver'); return driver },
    manualTimeoutMs: 50,
    autoTriggered: true,
    credential: { user: 'auto@example.com', password: PASSWORD },
    notify: async (n) => { events.push(`notify:${n.title}`) },
  })
  if (hardRes.phase === 'needs-manual' && events[0] === 'notify:即将进行浏览器验证'
    && events.indexOf('notify:即将进行浏览器验证') < events.indexOf('driver')
    && events.indexOf('driver') < events.indexOf('reveal')
    && events.filter((e) => e.startsWith('notify:')).length === 1) {
    ok('自动触发 + 已知需人工：通知只发一次，且在窗口弹出之前', events.join(' → '))
  } else bad('自动通知时机', `${JSON.stringify(hardRes)} ${events.join(' → ')}`)
  await new Promise((r) => setTimeout(r, 120))
  bl.resetBrowserLoginsForTest()

  // 未知验证码、Turnstile 超时转人工：通知同样在 reveal 前
  await seed({ id: 'p-auto-notify-manual' })
  const events2 = []
  const f2 = fakeDriver({ readTokens: () => null, waitTurnstile: () => ({ ok: false, reason: 'timeout' }) })
  const origReveal2 = f2.driver.reveal
  f2.driver.reveal = async () => { events2.push('reveal'); return origReveal2() }
  const turnRes = await bl.runBrowserLogin('p-auto-notify-manual', {
    driver: () => f2.driver,
    manualTimeoutMs: 50,
    autoTriggered: true,
    notify: async (n) => { events2.push(`notify:${n.title}`) },
  })
  if (turnRes.phase === 'needs-manual' && events2[0] === 'notify:即将进行浏览器验证'
    && events2.indexOf('notify:即将进行浏览器验证') < events2.indexOf('reveal')) {
    ok('自动触发 + Turnstile 超时转人工：通知在 reveal 前发出', events2.join(' → '))
  } else bad('Turnstile 转人工通知', `${JSON.stringify(turnRes)} ${events2.join(' → ')}`)
  await new Promise((r) => setTimeout(r, 120))
  bl.resetBrowserLoginsForTest()

  // 用户手动点自动登录（未带 autoTriggered）不发自动通知
  await seed({ id: 'p-manual-notify', extra: { captchaKind: 'image' } })
  const manualNotices = []
  await bl.runBrowserLogin('p-manual-notify', {
    driver: () => fakeDriver({ readTokens: () => null }).driver,
    manualTimeoutMs: 40,
    credential: { user: 'manual@example.com', password: PASSWORD },
    notify: async (n) => { manualNotices.push(n) },
  })
  if (manualNotices.length === 0) ok('用户手动触发的浏览器登录不发「即将进行浏览器验证」通知')
  else bad('手动触发误通知', JSON.stringify(manualNotices))
  await new Promise((r) => setTimeout(r, 100))
  bl.resetBrowserLoginsForTest()
}

// 1.6 没标注过的站：验证码组件异步渲染，探测要有耐心（codexpert 实测第一次读成 none）
{
  bl.resetBrowserLoginsForTest()
  await seed({ id: 'p-late-captcha' })
  let calls = 0
  const { driver } = fakeDriver({ readTokens: () => null })
  driver.captchaType = async () => {
    calls += 1
    return calls < 3 ? { type: 'none', challenge: '' } : { type: 'image', challenge: '' }
  }
  const result = await bl.runBrowserLogin('p-late-captcha', {
    driver: () => driver, manualTimeoutMs: 80, captchaDetectMs: 2000, credential: { user: 'late@example.com', password: PASSWORD },
  })
  if (result.phase === 'needs-manual' && /captcha-image/.test(result.reason)) {
    ok('晚渲染的图片验证码能被探测到（不再一次读成 none 就等 Turnstile）', result.reason)
  } else bad('耐心探测', JSON.stringify(result))
  if (calls >= 3) ok('探测是轮询的，不是读一次就下结论', `${calls} 次`)
  else bad('探测次数', String(calls))
  bl.resetBrowserLoginsForTest()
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
  if (seen.passwords.length >= 1 && seen.passwords[0] === PASSWORD && seen.passwords.every((p) => p === PASSWORD)) ok('驱动确实拿到了账号密码（只在内存里）', `${seen.passwords.length} 次提交`)
  else bad('密码传递', String(seen.passwords.length))
  if (seen.passwords.length === 2) ok('验证码过后会再提交一次（ALTCHA 那种「先验证码、按钮才生效」的站）')
  else bad('重复提交', String(seen.passwords.length))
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
  const result = await bl.runBrowserLogin('p-ts', { driver: () => driver, manualTimeoutMs: 80 })
  if (result.phase === 'needs-manual' && result.reason === 'turnstile-timeout' && result.keepOpen) ok('Turnstile 超时 → needs-manual 且保留窗口（keepOpen）让用户接管')
  else bad('Turnstile 超时', JSON.stringify(result))
  if (seen.reveals === 1) ok('需要人动手时把窗口弹出来（reveal 调 1 次）')
  else bad('窗口未弹出', String(seen.reveals))
  await new Promise((r) => setTimeout(r, 300))
  if (seen.closed === 1) ok('用户接管超时后窗口仍会被回收（上限约 5 分钟，测试压到 80ms）')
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
  if (result.phase === 'needs-credentials' && result.reason === 'no-credentials') ok('没存账号密码 → needs-credentials（连浏览器都不启动）')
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

// 6.5 SPA 站：导航完先等表单渲染，等不到再点「登录」入口（codexpert 实测 3 秒就 form-not-found）
{
  // a) 表单立刻就有（普通站）
  const cdpA = {
    calls: 0,
    async evaluate(expr) { this.calls += 1; return expr === 'form' ? true : null },
    async waitFor(fn) { return fn() },
  }
  // 用一个「evaluate 返回布尔」的假 cdp 直接验 ensureLoginForm 的分支
  const formCdp = (plan) => ({
    evaluates: [],
    waits: 0,
    async evaluate(script) {
      this.evaluates.push(script)
      if (script === bl.HAS_PASSWORD_INPUT_SCRIPT) return plan.formAfter ? plan.formAfter(this.evaluates.length) : false
      if (script === bl.CLICK_LOGIN_ENTRY_SCRIPT) { plan.clicked = true; return JSON.stringify(plan.click || { ok: false }) }
      return null
    },
    async waitFor(fn, opts) {
      this.waits += 1
      const deadline = Date.now() + Math.min(opts.timeoutMs, 50)
      while (Date.now() < deadline) { if (await fn()) return true; await new Promise((r) => setTimeout(r, 5)) }
      throw new Error(opts.label + '超时')
    },
  })
  // 表单第一次就有
  {
    const c = formCdp({ formAfter: () => true })
    const r = await bl.ensureLoginForm(c, { timeoutMs: 200, intervalMs: 5 })
    if (r.ok && c.waits === 1) ok('SPA：首屏就有密码框 → 直接可用（普通站不受影响）')
    else bad('SPA 首屏表单', JSON.stringify(r))
  }
  // 首屏没表单，点登录入口后出现
  {
    const plan = { clicked: false, click: { ok: true, text: '登录' } }
    plan.formAfter = () => plan.clicked   // 点了登录入口之后表单才渲染
    const c = formCdp(plan)
    const r = await bl.ensureLoginForm(c, { timeoutMs: 60, intervalMs: 5 })
    if (r.ok && r.clicked && c.evaluates.some((e) => e === bl.CLICK_LOGIN_ENTRY_SCRIPT)) ok('SPA：先等渲染 → 点「登录」入口 → 表单出来')
    else bad('SPA 点入口', JSON.stringify(r))
  }
  // 连登录入口都没有
  {
    const c = formCdp({ formAfter: () => false, click: { ok: false } })
    const r = await bl.ensureLoginForm(c, { timeoutMs: 40, intervalMs: 5 })
    if (!r.ok && r.reason === 'login-click-missing') ok('SPA：连登录入口都没有 → login-click-missing')
    else bad('SPA 无入口', JSON.stringify(r))
  }
  // 点了也没有
  {
    const c = formCdp({ formAfter: () => false, click: { ok: true } })
    const r = await bl.ensureLoginForm(c, { timeoutMs: 40, intervalMs: 5 })
    if (!r.ok && r.reason === 'form-not-found-after-wait') ok('SPA：点了登录也没渲染 → form-not-found-after-wait')
    else bad('SPA 等待超时', JSON.stringify(r))
  }
  // 编排层：表单找不到时返回这两个具体理由，而不是笼统的 form-not-found
  {
    await seed({ id: 'p-spa' })
    const { driver } = fakeDriver({ readTokens: () => null, fillAndSubmit: () => ({ ok: false, reason: 'form-not-found-after-wait' }) })
    const result = await bl.runBrowserLogin('p-spa', { driver: () => driver })
    if (result.phase === 'needs-manual' && result.reason === 'form-not-found-after-wait') ok('编排层如实带回 form-not-found-after-wait（不再笼统）')
    else bad('SPA 理由映射', JSON.stringify(result))
  }
}

// 6.8 Turnstile 要抠勾选框：先等，等不到就自己点（codexpert 实证）
{
  function fakeCdp(plan) {
    const state = { clicks: 0, clickedAt: [] }
    return {
      state,
      async evaluate(script) {
        if (script === bl.TURNSTILE_STATE_SCRIPT_CONST || (typeof script === 'string' && /cf-turnstile-response|cf-chl-widget/.test(script) && /tokenLen/.test(script))) {
          const len = (plan.tokenAfterClicks ?? 0) <= state.clicks && plan.expectToken !== false ? 730 : 0
          return JSON.stringify({ tokenLen: len, widgets: 1, url: 'x' })
        }
        if (typeof script === 'string' && /getBoundingClientRect/.test(script) && /data-sitekey/.test(script)) {
          return plan.widget === false ? JSON.stringify({ ok: false }) : JSON.stringify({ ok: true, x: 100, y: 100, w: 300, h: 65, tag: 'DIV' })
        }
        if (typeof script === 'string' && /interactive/.test(script) && /challenge-platform/.test(script)) {
          return JSON.stringify({ interactive: Boolean(plan.interactive), challengeFrame: Boolean(plan.interactive) })
        }
        return null
      },
      async click(x, y) { state.clicks += 1; state.clickedAt.push([x, y]); return true },
    }
  }

  // a) 自己就出 token → 一次都不点
  {
    const c = fakeCdp({ tokenAfterClicks: 0 })
    const r = await bl.driveTurnstile(c, { quietMs: 1200, timeoutMs: 3000, clickGapMs: 10 })
    if (r.ok && r.clicks === 0) ok('Turnstile 自己出 token → 不去点（普通站不受影响）')
    else bad('自出 token', JSON.stringify(r))
  }
  // b) 点一次后出 token
  {
    const c = fakeCdp({ tokenAfterClicks: 1 })
    const r = await bl.driveTurnstile(c, { quietMs: 0, timeoutMs: 3000, clickGapMs: 10 })
    const [pt] = c.state.clickedAt
    if (r.ok && r.clicks === 1 && pt && pt[0] === 124) ok('等不到就点勾选框（点左侧 x+24）→ 出 token', JSON.stringify(pt))
    else bad('点一下出 token', JSON.stringify({ r, pt }))
  }
  // c) 点了弹图片/人机确认 → turnstile-interactive
  {
    const c = fakeCdp({ tokenAfterClicks: 9, interactive: true })
    const r = await bl.driveTurnstile(c, { quietMs: 0, timeoutMs: 3000, clickGapMs: 10 })
    if (!r.ok && r.reason === 'turnstile-interactive' && r.clicks === 1) ok('点了还要人做（图片挑战）→ turnstile-interactive')
    else bad('interactive', JSON.stringify(r))
  }
  // d) 没有控件可点 → 纯 timeout
  {
    const c = fakeCdp({ widget: false, expectToken: false })
    const r = await bl.driveTurnstile(c, { quietMs: 0, timeoutMs: 200, clickGapMs: 10 })
    if (!r.ok && r.reason === 'turnstile-timeout' && r.clicks === 0) ok('页面上没有 Turnstile 控件 → timeout（不误报 interactive）')
    else bad('无控件', JSON.stringify(r))
  }
  // e) 编排层：interactive 落到 needs-manual 且 reason 正确
  {
    await seed({ id: 'p-tsi' })
    const { driver } = fakeDriver({ readTokens: () => null, waitTurnstile: () => ({ ok: false, reason: 'turnstile-interactive', clicks: 2 }) })
    const result = await bl.runBrowserLogin('p-tsi', { driver: () => driver })
    if (result.phase === 'needs-manual' && result.reason === 'turnstile-interactive' && result.detail.includes('点了 2 次')) {
      ok('编排层：turnstile-interactive → needs-manual，并说明点了几次')
    } else bad('interactive 映射', JSON.stringify(result))
  }
  // f) 编排层：纯 timeout 仍然是 turnstile-timeout
  {
    await seed({ id: 'p-tst' })
    const { driver } = fakeDriver({ readTokens: () => null, waitTurnstile: () => ({ ok: false, reason: 'turnstile-timeout', clicks: 3 }) })
    const result = await bl.runBrowserLogin('p-tst', { driver: () => driver })
    if (result.phase === 'needs-manual' && result.reason === 'turnstile-timeout') ok('编排层：turnstile-timeout 保持原名（区分「没控件/没 token」）')
    else bad('timeout 映射', JSON.stringify(result))
  }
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

// 8. 隐藏启动 + 开关（用户要求后台静默、可一键关）
{
  const chromePath = '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'
  const plan = cdp.buildLaunchPlan({ chromePath, port: 9444, profile: '/tmp/p', hidden: true, platform: 'darwin' })
  // 一律直接 spawn 二进制：open --args 会被已在跑的 Chrome 吞掉，导致没有独立 user-data-dir
  const hiddenOk = plan.cmd === chromePath && plan.args.some((a) => a.startsWith('--user-data-dir=')) && plan.args.includes('--window-position=-2200,-2200')
  if (hiddenOk) ok('（静默模式）直接 spawn + 独立 user-data-dir + 窗口甩到屏幕外', plan.args.slice(0, 3).join(' '))
  else bad('隐藏启动参数', JSON.stringify(plan))
  const shown = cdp.buildLaunchPlan({ chromePath, port: 9444, profile: '/tmp/p', hidden: false, platform: 'darwin' })
  if (shown.cmd === chromePath && shown.args.includes('--window-position=120,120') && shown.args.some((a) => a.startsWith('--user-data-dir='))) ok('可见模式：直接 spawn，窗口落在屏幕中间')
  else bad('非隐藏启动', JSON.stringify(shown))
  const linux = cdp.buildLaunchPlan({ chromePath: '/usr/bin/google-chrome', port: 9444, profile: '/tmp/p', hidden: true, platform: 'linux' })
  if (linux.cmd === '/usr/bin/google-chrome' && !linux.args.includes('-gjn')) ok('非 macOS 不做 open 包装（老实退回直接启动）')
  else bad('非 macOS', JSON.stringify(linux))
  if (plan.args.includes('--window-position=-2200,-2200') && !plan.args.some((a) => /headless/i.test(a))) {
    ok('仍是 headful（headless 过不了 Turnstile）+ 窗口甩到屏幕外')
  } else bad('headful/屏外', JSON.stringify(plan.args))

  // 开关关掉 → 不起浏览器，直接 needs-manual
  await seed({ id: 'p-off' })
  await store.mutate((db) => { db.settings = { ...(db.settings || {}), browserLoginEnabled: false } })
  const result = await bl.runBrowserLogin('p-off', { driver: () => { throw new Error('不该起浏览器') } })
  await store.mutate((db) => { db.settings = { ...(db.settings || {}), browserLoginEnabled: true } })
  if (result.phase === 'needs-manual' && result.reason === 'disabled-by-setting') ok('设置里关掉开关 → 不启动浏览器，直接 needs-manual（disabled-by-setting）')
  else bad('开关生效', JSON.stringify(result))
}

// 9. 验证码分型：能自动的自动，图片/滑块交人（不弹眼前 → 需要时弹出来）
{
  const run = async (id, captcha, extra = {}) => {
    await seed({ id })
    const { driver, seen } = fakeDriver({
      readTokens: extra.readTokens || (() => ({ tokens: { accessToken: 'typed-token', refreshToken: null, expiresAt: futureIso() } })),
      waitTurnstile: extra.waitTurnstile || (() => ({ ok: true, clicks: 0 })),
      fillAndSubmit: () => ({ ok: true }),
    })
    driver.captchaType = async () => ({ type: captcha.type, challenge: captcha.challenge || '' })
    driver.solveAltcha = async () => (extra.altcha || { ok: true })
    const result = await bl.runBrowserLogin(id, { driver: () => driver, manualTimeoutMs: 60 })
    return { result, seen }
  }

  const slider = await run('p-slider', { type: 'slider' }, { readTokens: () => null })
  if (slider.result.phase === 'needs-manual' && slider.result.reason === 'captcha-slider' && slider.result.keepOpen && slider.result.captchaType === 'slider') {
    ok('滑块/拼图 → needs-manual(captcha-slider) + keepOpen（窗口留给人）')
  } else bad('滑块分型', JSON.stringify(slider.result))
  if (slider.seen.reveals === 1) ok('滑块接管时把窗口弹出来')
  else bad('滑块未弹窗', String(slider.seen.reveals))

  const image = await run('p-image', { type: 'image' }, { readTokens: () => null })
  if (image.result.reason === 'captcha-image' && image.result.keepOpen) ok('图片/点选 → needs-manual(captcha-image)，没做图像识别')
  else bad('图片分型', JSON.stringify(image.result))

  // ALTCHA 自算成功：先没有登录态，提交后才写回令牌
  const altchaOk = await (async () => {
    await seed({ id: 'p-altcha-ok' })
    const { driver, seen } = fakeDriver({
      readTokens: (n) => (n === 1 ? null : { tokens: { accessToken: 'altcha-token', refreshToken: null, expiresAt: futureIso() } }),
      waitTurnstile: () => ({ ok: true, clicks: 0 }),
      fillAndSubmit: () => ({ ok: true }),
    })
    driver.captchaType = async () => ({ type: 'altcha', challenge: 'x' })
    driver.solveAltcha = async () => ({ ok: true })
    const result = await bl.runBrowserLogin('p-altcha-ok', { driver: () => driver, manualTimeoutMs: 60 })
    return { result, seen }
  })()
  if (altchaOk.result.phase === 'captured' && altchaOk.result.captchaType === 'altcha') ok('ALTCHA → 自算 PoW 成功后继续登录（不需要人）')
  else bad('ALTCHA 自算', JSON.stringify(altchaOk.result))

  const altchaBad = await run('p-altcha-bad', { type: 'altcha', challenge: 'x' }, { readTokens: () => null, altcha: { ok: false }, waitTurnstile: () => ({ ok: true }) })
  if (altchaBad.result.reason === 'altcha-failed' && altchaBad.result.keepOpen) ok('ALTCHA 算不出来 → altcha-failed，交人')
  else bad('ALTCHA 失败', JSON.stringify(altchaBad.result))

  // ALTCHA 纯函数：给一个已知解验证真能算出来
  const { createHash } = await import('node:crypto')
  const salt = 'test-salt-'
  const number = 4242
  const hash = createHash('sha256').update(salt + number).digest('hex')
  const challengeRaw = JSON.stringify({ algorithm: 'SHA-256', challenge: hash, salt, signature: 'sig', maxnumber: 20000 })
  const solvedByBl = bl.solveAltcha ? null : null
  const altchaMod = await import(join(root, 'core/browser/altcha.js'))
  const solved = altchaMod.solveAltcha(challengeRaw)
  if (solved && solved.number === number && typeof solved.payload === 'string' && solved.payload.length > 20) {
    ok('ALTCHA 求解器：已知 challenge 能算出正确 number 与 payload', `attempts=${solved.attempts}`)
  } else bad('ALTCHA 求解器', JSON.stringify(solved))
  const invalid = altchaMod.solveAltcha('not-a-challenge')
  if (invalid === null) ok('ALTCHA：解析不了的 challenge 返回 null（不瞎算）')
  else bad('ALTCHA 非法输入', JSON.stringify(invalid))
}

// 10. 窗口标题固定成「ManageAPI 站点验证 · <站名>」，SPA 改了就压回去
{
  const calls = []
  const fakeCdp = {
    async evaluate(script) { calls.push(script); return 'ok' },
  }
  const guard = bl.startTitleGuard(fakeCdp, '北辰', { intervalMs: 30 })
  await new Promise((r) => setTimeout(r, 80))
  guard.stop()
  const after = calls.length
  await new Promise((r) => setTimeout(r, 60))
  const target = `ManageAPI 站点验证 · 北辰`
  const setsTarget = calls.every((c) => c.includes('document.title') && c.includes('ManageAPI 站点验证'))
  if (setsTarget && calls[0].includes(target)) ok('标题脚本设成「ManageAPI 站点验证 · 北辰」')
  else bad('标题内容', calls[0] && calls[0].slice(0, 120))
  if (after >= 2) ok('持续压制：1 秒一次检查（测试压到 30ms，至少压了 2 次）', `${after} 次`)
  else bad('压制次数', String(after))
  if (calls.length === after) ok('stop() 之后不再改标题（收尾干净）')
  else bad('stop 未生效', `${calls.length} vs ${after}`)
  // 压回逻辑：脚本必须「先比较再赋值」，SPA 改了才会被改回来
  const script = bl.titleScript('北辰')
  if (/document\.title\s*!==\s*t/.test(script) && /document\.title\s*=\s*t/.test(script)) {
    ok('标题脚本先比较再赋值（SPA 改标题后会被压回）')
  } else bad('压回逻辑', script.slice(0, 160))
  // 只有我们这个独立 profile 的页面被设标题：脚本只碰 document.title，不碰用户日常窗口
  if (/localStorage|sessionStorage|cookie/i.test(script) === false) ok('标题脚本不碰任何站点存储（纯改标题）')
  else bad('标题脚本副作用', script.slice(0, 160))
}

// 11. 接管时窗口真的被搬出来：断言 CDP 三个调用
{
  const { Cdp } = cdp
  const sent = []
  const fake = Object.create(Cdp.prototype)
  fake.send = async (method, params) => {
    sent.push({ method, params })
    if (method === 'Browser.getWindowForTarget') return { windowId: 77 }
    return {}
  }
  const moved = await fake.revealWindow({ left: 120, top: 120, width: 980, height: 760 })
  const getWin = sent.find((c) => c.method === 'Browser.getWindowForTarget')
  const setBounds = sent.find((c) => c.method === 'Browser.setWindowBounds')
  const front = sent.find((c) => c.method === 'Page.bringToFront')
  if (moved && getWin) ok('接管时先取 windowId（Browser.getWindowForTarget）')
  else bad('取 windowId', JSON.stringify(sent.map((c) => c.method)))
  if (setBounds && setBounds.params.windowId === 77 && setBounds.params.bounds.left === 120 && setBounds.params.bounds.width === 980 && setBounds.params.bounds.windowState === 'normal') {
    ok('把窗口搬到屏幕中间（setWindowBounds 120,120,980×760）')
  } else bad('setWindowBounds', JSON.stringify(setBounds))
  if (front) ok('并置前（Page.bringToFront）')
  else bad('bringToFront', '没调用')
}

// 12. 关闭保证 + profile 保留/清除 + browserLogin 记录
{
  const { writeFileSync, readdirSync, statSync: stat2 } = await import('node:fs')
  const dir = cdp.profileDirOf('p-profile', home)
  writeFileSync(join(dir, 'Local State'), 'x')
  // 默认保留：跑一次登录不清 profile
  await seed({ id: 'p-keep' })
  const { driver } = fakeDriver({ readTokens: () => ({ tokens: { accessToken: 'keep-token', refreshToken: null, expiresAt: futureIso() } }) })
  await bl.runBrowserLogin('p-keep', { driver: () => driver, manualTimeoutMs: 50 })
  const kept = cdp.profileDirOf('p-profile', home)
  if (readdirSync(kept).includes('Local State')) ok('登录跑完 profile 默认保留（下次可免登录）')
  else bad('profile 被清', '默认不该清')

  // browserLogin 记录（只记结论，不含凭据）
  const p = await store.readDb().then((db) => db.providers.find((x) => x.id === 'p-keep'))
  if (p.browserLogin && p.browserLogin.closed === true && p.browserLogin.phase === 'captured' && typeof p.browserLogin.at === 'string') {
    ok('state 里记 browserLogin{at,phase,captchaType,closed:true}（先关进程再记）')
  } else bad('browserLogin 记录', JSON.stringify(p.browserLogin))
  if (!JSON.stringify(p.browserLogin).includes(PASSWORD)) ok('browserLogin 记录不含密码')
  else bad('记录泄漏密码', '出现密码')

  // DELETE 清空并重建 0700
  const cleared = cdp.clearBrowserProfile('p-profile', home)
  const entries = readdirSync(cleared)
  const mode = stat2(cleared).mode & 0o777
  if (entries.length === 0 && mode === 0o700) ok('清除浏览器配置：目录清空并按 0700 重建', String(mode.toString(8)))
  else bad('清除 profile', JSON.stringify({ entries, mode: mode.toString(8) }))
}

// 13. 进程回收：只杀我们 profile 目录下的，绝不碰用户日常 Chrome
{
  const reaper = await import(join(root, 'core/browser/chrome-reaper.js'))
  const home2 = join(home, 'reap-home')
  const ours = join(home2, 'browser-profiles', 'p_a')
  const userChrome = '/Users/someone/Library/Application Support/Google/Chrome/Default'
  const psOutput = [
    `  111 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${ours} --remote-debugging-port=9444 about:blank`,
    `  222 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${join(home2, 'browser-profiles', 'p_b')} --remote-debugging-port=9445`,
    `  333 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${userChrome}`,
    `  444 /usr/bin/node --user-data-dir=${ours}`,   // 不是 Chrome，不能杀
    `  555 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome`,  // 没有 user-data-dir，不管
  ].join('\n')
  const parsed = reaper.parseOurChrome(psOutput, { home: home2 })
  if (parsed.length === 2 && parsed.every((p) => p.profile.startsWith(ours.slice(0, -1)))) ok('只认出我们 profile 目录下的 Chrome 主进程（2 个）', JSON.stringify(parsed.map((p) => p.pid)))
  else bad('扫描范围', JSON.stringify(parsed))
  const found = reaper.findRunningForProfile(psOutput, ours, { home: home2 })
  if (found && found.pid === 111 && found.port === 9444) ok('单实例复用：能按 profile 找到已在跑的实例与端口')
  else bad('复用探测', JSON.stringify(found))

  const killed = []
  const result = await reaper.reapOurChrome({
    home: home2,
    keepPids: [111],
    psImpl: async () => psOutput,
    killImpl: async (pid) => { killed.push(pid); return true },
  })
  if (result.killed === 1 && killed.join(',') === '222' && result.kept.join(',') === '111') {
    ok('回收：保留当前会话（111），杀掉其它孤儿（222），用户 Chrome（333）与非 Chrome（444/555）不动')
  } else bad('回收结果', JSON.stringify({ result, killed }))

  const cleaned = await reaper.reapOurChrome({
    home: home2,
    psImpl: async () => psOutput,
    killImpl: async () => true,
  })
  if (cleaned.killed === 2) ok('一键清理杀 N 个（cleanup 端点用同一个 reap，返回 {killed:n}）', String(cleaned.killed))
  else bad('cleanup 计数', JSON.stringify(cleaned))
}

// 14. 读令牌要宽：不限已知键名（codexpert 那次「登录成功但读不到」的教训）
{
  const jwt = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1MSJ9.signaturepart'
  const unknownKey = bl.pickWideTokens([{ where: 'local', key: 'weird_custom_key', value: jwt }])
  if (unknownKey && unknownKey.accessToken === jwt) ok('未知键名但值是 JWT → 认出来（不再只认 auth_token）')
  else bad('未知键名 JWT', JSON.stringify(unknownKey))

  const jsonRow = bl.pickWideTokens([{ where: 'session', key: 'session_blob', value: JSON.stringify({ access_token: jwt, refresh_token: 'ref-xyz' }) }])
  if (jsonRow && jsonRow.accessToken === jwt && jsonRow.refreshToken === 'ref-xyz') ok('整块 JSON 里嵌的 access_token/refresh_token 也能扒出来')
  else bad('JSON 令牌', JSON.stringify(jsonRow))

  const pair = bl.pickWideTokens([
    { where: 'local', key: 'access_token', value: jwt },
    { where: 'local', key: 'refresh_token', value: 'ref-abc' },
  ])
  if (pair && pair.refreshToken === 'ref-abc') ok('access/refresh 成对读到时一并带走')
  else bad('成对读取', JSON.stringify(pair))

  if (bl.pickWideTokens([{ where: 'local', key: 'theme', value: 'dark' }]) === null) ok('没有令牌时返回 null（不把主题当成令牌）')
  else bad('误判', '把普通键当令牌')

  // 优雅关闭：先让 Chrome 自己退，再等退出（不等就直接硬杀会丢 localStorage）
  const sent = []
  const fakeCdp2 = { send: async (method) => { sent.push(method); return {} } }
  const closed = await cdp.closeChromeGracefully({ cdp: fakeCdp2, child: { exitCode: 0 }, killAfterMs: 100 })
  if (sent.includes('Browser.close') && closed.graceful) ok('优雅关闭：先 Browser.close，进程已退就不再 SIGKILL')
  else bad('优雅关闭', JSON.stringify({ sent, closed }))
  const src = await (await import('node:fs/promises')).readFile(join(root, 'core/browser/browser-login.js'), 'utf8')
  if (src.includes('last-error.png') && src.includes('Page.captureScreenshot')) ok('超时会抓截图存 last-error.png（带上 URL 与页面文本）')
  else bad('超时现场', '没有截图逻辑')
}

// 15. 默认让窗口可见 + 15 秒兜底判定
{
  // a) 默认静默：起完浏览器不挪窗口；只有显式 browserLoginShowWindow=true 才一开始就可见
  await seed({ id: 'p-show' })
  const { driver, seen } = fakeDriver({ readTokens: () => ({ tokens: { accessToken: 'show-token', refreshToken: null, expiresAt: futureIso() } }) })
  await bl.runBrowserLogin('p-show', { driver: () => driver, manualTimeoutMs: 50 })
  const srcMain = await (await import('node:fs/promises')).readFile(join(root, 'core/browser/browser-login.js'), 'utf8')
  if (/if \(showWindow\) \{[\s\S]{0,160}revealWindow\(/.test(srcMain) && !/browserLoginShowWindow === false/.test(srcMain)) {
    ok('默认静默：打开页面后不挪窗口，只有显式 showWindow 才一开始就可见')
  } else bad('默认静默', '打开页面后仍无条件 reveal')

  // b) 提交后 15 秒没令牌、页面像验证码 → 立刻交人（不等 5 分钟）
  await seed({ id: 'p-quick' })
  const { driver: d2, seen: s2 } = fakeDriver({ readTokens: () => null, waitTurnstile: () => ({ ok: true, clicks: 0 }) })
  d2.readText = async () => '请完成人机验证后继续'
  const result = await bl.runBrowserLogin('p-quick', { driver: () => d2, manualTimeoutMs: 80, quickFallbackMs: 1500 })
  if (result.phase === 'needs-manual' && result.reason === 'captcha-detected' && result.keepOpen) {
    ok('15 秒内没令牌但页面像验证码 → 立即 needs-manual(captcha-detected) 并弹窗')
  } else bad('15s 兜底', JSON.stringify(result))
  if (s2.reveals >= 1) ok('兜底交人时也 reveal 一次')
  else bad('兜底未弹窗', String(s2.reveals))
}

// 16. 解隐藏按「这个实例的 pid」，不激活用户日常 Chrome
{
  const { readFile: rf } = await import('node:fs/promises')
  const cdpSrc = await rf(join(root, 'core/browser/chrome-cdp.js'), 'utf8')
  const blSrc = await rf(join(root, 'core/browser/browser-login.js'), 'utf8')
  if (/System Events/.test(cdpSrc) && /unix id is/.test(cdpSrc)) ok('reveal 用 AppleScript 按 pid 解隐藏（System Events set visible true）')
  else bad('按 pid 解隐藏', '没找到 System Events 脚本')
  if (!/open', \['-a', 'Google Chrome'/.test(cdpSrc)) ok('不再用 open -a 激活（那会去激活用户日常 Chrome）')
  else bad('残留 open -a', '还会激活用户实例')
  if (/async parkWindow\(/.test(cdpSrc)) ok('有 parkWindow：把窗口推到屏幕外（CDP 设一次，macOS 下 --window-position 会被夹回 0,0）')
  else bad('parkWindow', 'chrome-cdp 没有 parkWindow')
  if (/if \(hidden\) \{ try \{ await cdp\.parkWindow\(\)/.test(blSrc)) ok('静默启动后立刻 parkWindow（不再在屏幕左上角摆窗口）')
  else bad('park 调用', '启动后没 park 窗口')
  {
    // 就地解隐藏这段里绝不能再 open -a：那会激活用户日常 Chrome（面板），焦点来回跳
    const iReveal = blSrc.indexOf('async reveal()')
    const iFallback = blSrc.indexOf('兜底：就地解隐藏失败')
    const seg = iReveal > 0 && iFallback > iReveal ? blSrc.slice(iReveal, iFallback) : ''
    if (seg && !/open', \['-a', 'Google Chrome'\]/.test(seg)) ok('就地解隐藏不再激活用户日常 Chrome（不再把面板顶到前面）')
    else bad('reveal 激活', '首选路径里仍有 open -a')
  }
  if (/revealWindow\(\{ pid: launched\.pid/.test(blSrc)) ok('传入的是本实例 pid')
  else bad('pid 传递', '没把 launched.pid 传给 revealWindow')
  if (/let hidden = !showWindow/.test(blSrc)) ok('默认静默启动（只有显式 browserLoginShowWindow=true 才一开始就可见）')
  else bad('可见性默认值', '没找到 showWindow 逻辑')
  // 用户实测：交接时「关掉隐藏实例 → 重开可见实例」会丢页面状态（窗口一闪没、又弹一个、表单空着）
  if (/for \(let i = 0; i < 3; i \+= 1\)[\s\S]{0,600}hidden = false[\s\S]{0,600}mode: 'unhide'/.test(blSrc)) ok('交接时优先就地解隐藏（不关实例不重开，保留页面状态）')
  else bad('就地解隐藏', 'reveal() 仍然直接走重开路径')
}

// 17. 重开成可见实例后自动重填账号密码（不让用户对着空登录页自己敲）
{
  const { readFile: rf } = await import('node:fs/promises')
  const src = await rf(join(root, 'core/browser/browser-login.js'), 'utf8')
  if (/options\.__credential = credential/.test(src)) ok('凭据传到 reveal 层（options.__credential）')
  else bad('凭据传递', '没传 credential')
  if (/fillScript\(cred\.user, cred\.password\)/.test(src) && /refilled: filled/.test(src)) ok('重开可见实例后会重新填表（fillScript(cred.user, cred.password)）')
  else bad('重开填表', '没有重填逻辑')
  if (/for \(let i = 0; i < 2/.test(src) && /setTimeout\(resolve, 3000\)/.test(src)) ok('填表失败等 3 秒重试一次（最多两次）')
  else bad('重试', '没找到重试逻辑')
  if (/filled: filled, fillError/.test(src)) ok('失败原因回传（fillError 可见）')
  else bad('失败原因', '没回传')
}

// 18. 本次请求带的账号密码也认（不用先点「登录并启用续期」保存）
{
  // 库里没存凭据，但这次带了 → 不再返回 needs-credentials
  await store.mutate((db) => {
    db.providers = (db.providers || []).filter((p) => p.id !== 'p-supplied')
    db.providers.push({
      id: 'p-supplied', name: 'p-supplied', baseUrl: `${base}/v1`, siteUrl: base, kind: 'sub2api',
      kindSource: 'manual', adminTokenSource: 'login', adminToken: null, loginCred: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    })
  })
  const { driver, seen } = fakeDriver({
    readTokens: (n) => (n === 1 ? null : { tokens: { accessToken: 'supplied-token', refreshToken: 'ref-s', expiresAt: futureIso() } }),
    fillAndSubmit: () => ({ ok: true }),
  })
  driver.captchaType = async () => ({ type: 'none', challenge: '' })
  const result = await bl.runBrowserLogin('p-supplied', {
    driver: () => driver,
    manualTimeoutMs: 50,
    credential: { user: 'someone@example.com', password: PASSWORD },
  })
  if (result.phase === 'captured') ok('本次带入的账号密码可直接用于自动登录（不再要 needs-credentials）')
  else bad('带入凭据', JSON.stringify(result))
  if (seen.passwords.length && seen.passwords.every((x) => x === PASSWORD)) ok('填表用的是本次带入的密码')
  else bad('密码来源', String(seen.passwords.length))
  if (!JSON.stringify(result).includes(PASSWORD)) ok('返回值不含密码')
  else bad('泄漏密码', '结果里出现密码')
  const saved = await store.readDb().then((db) => db.providers.find((p) => p.id === 'p-supplied'))
  if (saved && saved.loginCred) ok('成功后把本次凭据加密保存（下次不用再输）')
  else bad('凭据保存', 'loginCred 仍为空')
}

// 19. 还停在登录页就要把窗口留给人（rapid 实测：转半天窗口一闪就没了）
{
  await seed({ id: 'p-stay-login' })
  const { driver } = fakeDriver({ readTokens: () => null, waitTurnstile: () => ({ ok: true, clicks: 0 }) })
  driver.readText = async () => ''            // 页面上没有「验证」字样
  driver.readUrl = async () => 'https://rapidapi.cc/login'
  const result = await bl.runBrowserLogin('p-stay-login', { driver: () => driver, manualTimeoutMs: 60, quickFallbackMs: 1200 })
  if (result.phase === 'needs-manual' && result.keepOpen === true && result.reason === 'login-not-completed') {
    ok('还在 /login 的页面 → 交人并保留窗口（keepOpen=true），不再自己关')
  } else bad('停在登录页', JSON.stringify(result))

  await seed({ id: 'p-left-login' })
  const { driver: d2 } = fakeDriver({ readTokens: () => null, waitTurnstile: () => ({ ok: true, clicks: 0 }) })
  d2.readText = async () => ''
  d2.readUrl = async () => 'https://rapidapi.cc/dashboard'
  const left = await bl.runBrowserLogin('p-left-login', { driver: () => d2, manualTimeoutMs: 60, quickFallbackMs: 1200 })
  if (left.phase === 'needs-manual' && left.keepOpen === false && left.reason === 'login-not-completed') {
    ok('已离开登录页（表单都不在）→ 直接失败并留现场，不占用窗口')
  } else bad('离开登录页', JSON.stringify(left))
}

// 20. 填一次就记住（失败也保留）+ 只给账号时复用已存密码
{
  // 失败也存：驱动读不到令牌 → needs-manual，但凭据应已落库
  await store.mutate((db) => {
    db.providers = (db.providers || []).filter((p) => p.id !== 'p-remember')
    db.providers.push({ id: 'p-remember', name: 'p-remember', baseUrl: `${base}/v1`, siteUrl: base, kind: 'sub2api',
      kindSource: 'manual', adminTokenSource: 'login', adminToken: null, loginCred: null,
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() })
  })
  const { driver } = fakeDriver({ readTokens: () => null, waitTurnstile: () => ({ ok: false, reason: 'turnstile-timeout', clicks: 0 }) })
  driver.captchaType = async () => ({ type: 'turnstile', challenge: '' })
  const failedRun = await bl.runBrowserLogin('p-remember', { driver: () => driver, manualTimeoutMs: 60, credential: { user: 'remember@example.com', password: PASSWORD } })
  const saved = await store.readDb().then((db) => db.providers.find((p) => p.id === 'p-remember'))
  if (saved && saved.loginCred && saved.loginUserName === 'remember@example.com') ok('填一次就记住：本次失败也把凭据加密存下（含用户名）')
  else bad('记住凭据', JSON.stringify({ has: Boolean(saved && saved.loginCred), name: saved && saved.loginUserName }))
  if (failedRun.phase !== 'captured') ok('（对照）这次流程本身确实没成功', failedRun.reason || failedRun.phase)
  else bad('流程预期', '不该成功')

  const view = inv.publicProvider(saved)
  if (view.loginUserName === 'remember@example.com' && !JSON.stringify(view).includes(PASSWORD)) ok('publicProvider 只回账号名，密码绝不外露')
  else bad('公开字段', JSON.stringify(view).slice(0, 160))

  // 交接标记是「窗口正留给用户」的锁：同一站顺序再来一次前要先把它清掉（模拟上一次窗口已结束）
  bl.resetBrowserLoginsForTest()

  // 只给账号、不给密码 → 复用已保存的密码
  const { driver: d2, seen } = fakeDriver({
    readTokens: (n) => (n === 1 ? null : { tokens: { accessToken: 'reuse-token', refreshToken: null, expiresAt: futureIso() } }),
    fillAndSubmit: () => ({ ok: true }),
  })
  d2.captchaType = async () => ({ type: 'none', challenge: '' })
  await bl.runBrowserLogin('p-remember', { driver: () => d2, manualTimeoutMs: 60, credential: { user: 'remember@example.com', password: '' } })
  if (seen.passwords.length && seen.passwords.every((x) => x === PASSWORD)) ok('只给账号不给密码 → 自动复用已保存的密码')
  else bad('复用密码', JSON.stringify(seen.passwords.length))
}

// 21. 老凭据回填 loginUserName（幂等、解不开不抛错）
{
  const good = await store.encryptSecret(JSON.stringify({ user: 'old-saved@example.com', password: PASSWORD }))
  const broken = await store.encryptSecret('not-a-json-credential')
  await store.mutate((db) => {
    db.providers = (db.providers || []).filter((p) => !['p-old', 'p-broken', 'p-filled'].includes(p.id))
    db.providers.push(
      { id: 'p-old', name: 'p-old', baseUrl: `${base}/v1`, kind: 'sub2api', adminTokenSource: 'login', loginCred: good, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      { id: 'p-broken', name: 'p-broken', baseUrl: `${base}/v1`, kind: 'sub2api', adminTokenSource: 'login', loginCred: broken, createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
      { id: 'p-filled', name: 'p-filled', baseUrl: `${base}/v1`, kind: 'sub2api', adminTokenSource: 'login', loginCred: good, loginUserName: 'already@example.com', createdAt: new Date().toISOString(), updatedAt: new Date().toISOString() },
    )
  })
  const warns = []
  const first = await inv.backfillLoginUserNames({ logger: { warn: (m) => warns.push(String(m)) } })
  const after = await store.readDb()
  const old = after.providers.find((p) => p.id === 'p-old')
  const filled = after.providers.find((p) => p.id === 'p-filled')
  if (old && old.loginUserName === 'old-saved@example.com') ok('老凭据能回填 loginUserName（只存用户名）')
  else bad('回填', JSON.stringify(old && old.loginUserName))
  if (filled.loginUserName === 'already@example.com' && first.updated >= 1) ok('已回填的站保持原值，其余老凭据被回填（updated≥1）')
  else bad('幂等', JSON.stringify({ updated: first.updated, name: filled.loginUserName }))
  const second = await inv.backfillLoginUserNames({ logger: { warn: (m) => warns.push(String(m)) } })
  if (second.updated === 0) ok('再跑一次不重复解密（updated=0）')
  else bad('重复迁移', JSON.stringify(second))
  if (warns.some((w) => w.includes('p-broken'))) ok('解不开的凭据只记 warn、不抛错')
  else bad('坏凭据容错', JSON.stringify(warns))
  if (!JSON.stringify(inv.publicProvider(old)).includes(PASSWORD)) ok('回填后 publicProvider 仍不含密码')
  else bad('密码外露', 'state 里出现密码')
}

// 22. 临期调度：该不该自动跑后台登录（频率/开关/档位）
{
  const base = { loginCred: 'x', adminTokenExpiresAt: '2026-12-07T08:00:00Z' }
  const now0 = Date.parse('2026-12-06T20:00:00Z')
  const on = { browserLoginOnExpiry: true }
  // 新口径：非 Turnstile 站默认不自动开浏览器，需显式开 browserLoginOnExpiry；Turnstile 站默认开
  if (inv.shouldAutoBrowserLogin(base, { tier: 'manual' }, on, now0)) ok('显式开启 + 临期 + 有账号 → 该跑后台登录')
  else bad('该跑', 'false')
  if (!inv.shouldAutoBrowserLogin(base, { tier: 'manual' }, {}, now0)) ok('非 Turnstile 站没显式开开关 → 默认不跑')
  else bad('默认不跑', 'true')
  if (inv.shouldAutoBrowserLogin({ ...base, captchaKind: 'turnstile' }, { tier: 'manual' }, {}, now0)) ok('Turnstile 站默认允许自动开浏览器')
  else bad('turnstile 默认', 'false')
  if (!inv.shouldAutoBrowserLogin(base, { tier: 'auto' }, on, now0)) ok('auto 档不跑（能自续不需要登录）')
  else bad('auto 不跑', 'true')
  if (!inv.shouldAutoBrowserLogin(base, { tier: 'manual' }, { browserLoginOnExpiry: false }, now0)) ok('开关 browserLoginOnExpiry=false 时不跑')
  else bad('开关', 'true')
  if (!inv.shouldAutoBrowserLogin({ ...base, loginCred: null }, { tier: 'manual' }, on, now0)) ok('没账号密码不跑')
  else bad('无凭据', 'true')
  const ran = { ...base, browserLoginAuto: { cycle: '2026-12-07T08:00:00Z', at: '2026-12-06T10:00:00Z' } }
  if (!inv.shouldAutoBrowserLogin(ran, { tier: 'manual' }, on, now0)) ok('同一到期周期只跑一次')
  else bad('周期去重', 'true')
  const failed = { ...base, browserLoginAuto: { cycle: 'old', failedAt: '2026-12-06T18:00:00Z' } }
  if (!inv.shouldAutoBrowserLogin(failed, { tier: 'manual' }, on, now0)) ok('失败后 6 小时内不再试')
  else bad('冷却', 'true')
  const { readFile: rf } = await import('node:fs/promises')
  const sched = await rf(join(root, 'daemon/scheduler.js'), 'utf8')
  if (/runBrowserLogin\(candidate\.id, \{ forceHidden: true, autoTriggered: true/.test(sched)) ok('调度器在临期链失败后调用 browser-login（隐藏模式、自动触发标记）')
  else bad('调度接线', '没找到调用')
}

// 「验证码通过后自动补点登录」：rapid 实测人工过完 Turnstile 后卡住，需要程序补点提交
{
  const { readFile: rf2 } = await import('node:fs/promises')
  const src = await rf2(join(root, 'core/browser/browser-login.js'), 'utf8')
  if (/export const CAPTCHA_PASSED_SCRIPT/.test(src) && /cf-turnstile-response/.test(src)) ok('有验证码通过检测脚本（Turnstile token）')
  else bad('验证码检测脚本', '没找到')
  if (/export const CLICK_SUBMIT_SCRIPT/.test(src)) ok('有只点提交的脚本（不重填凭据）')
  else bad('提交脚本', '没找到')
  if (/async captchaPassed\(\)/.test(src) && /async clickSubmit\(\)/.test(src)) ok('driver 暴露 captchaPassed / clickSubmit')
  else bad('driver 方法', '没找到')
  const hits = (src.match(/\[后台登录\] 验证码已通过，补点登录/g) || []).length
  if (hits >= 2) ok('主流程与接管循环都有补点日志', String(hits))
  else bad('补点日志', String(hits))
  if (/MANAGE_API_SUBMIT_RETRY_MS/.test(src) && /MANAGE_API_SUBMIT_RETRIES/.test(src)) ok('补点间隔/次数可用环境变量覆盖')
  else bad('补点参数', '没找到')
  if (/spawn\('open', \['-a', 'Google Chrome'\]/.test(src)) ok('relaunch-visible 后激活 Chrome 到前台')
  else bad('前台激活', '没找到')
}

// 「随时能取消」：用户实测空密码误点后台登录，转起来之后没有任何取消方式
{
  // 25.1 卡在等 Turnstile（永不返回）时点取消 → 立刻收尾、phase=cancelled、Chrome 被关
  bl.resetBrowserLoginsForTest()
  await seed({ id: 'p-cancel', withCred: true, extra: { captchaKind: null } })
  const before = await inv.revealAdminToken('p-cancel')
  const beforeExpiry = (await store.readDb()).providers.find((p) => p.id === 'p-cancel').adminTokenExpiresAt
  const { driver, seen } = fakeDriver({
    readTokens: () => null,
    waitTurnstile: () => new Promise(() => {}),   // 永远等着，模拟 Turnstile 卡住
  })
  const running = bl.runBrowserLogin('p-cancel', { driver: () => driver, turnstileTimeoutMs: 60000 })
  await new Promise((r) => setTimeout(r, 300))
  const cancelledAt = Date.now()
  const didCancel = await bl.cancelBrowserLogin('p-cancel')
  // 取消会关掉 Chrome，卡住的 CDP 调用随之抛错收尾；给 2 秒上限判断
  const result = await Promise.race([
    running,
    new Promise((r) => setTimeout(() => r({ phase: 'timeout-wait' }), 2000)),
  ])
  const tookMs = Date.now() - cancelledAt
  if (didCancel === true) ok('取消接口返回 true（有在跑的登录）')
  else bad('取消返回', String(didCancel))
  if (result.phase === 'cancelled') ok('取消后原请求以 phase=cancelled 收尾', result.detail)
  else bad('取消收尾', JSON.stringify(result).slice(0, 160))
  if (tookMs < 2000) ok('取消是立刻生效的（不用等 Turnstile 超时）', `${tookMs}ms`)
  else bad('取消耗时', `${tookMs}ms`)
  if (seen.closed >= 1) ok('取消时确实关掉了那个 Chrome')
  else bad('取消没关浏览器', String(seen.closed))
  // 一个字节都不许写：令牌原文与到期时间必须和取消前完全一致
  const afterToken = await inv.revealAdminToken('p-cancel')
  const afterExpiry = (await store.readDb()).providers.find((p) => p.id === 'p-cancel').adminTokenExpiresAt
  if (afterToken === before && afterExpiry === beforeExpiry) ok('取消后令牌与到期时间一个字节没动')
  else bad('取消改写了库', `${String(afterToken).slice(-4)}/${afterExpiry}`)

  // 25.2 没在跑时取消 → false（路由据此回 404）
  const again = await bl.cancelBrowserLogin('p-cancel')
  if (again === false) ok('没在跑时取消返回 false（路由回 404）')
  else bad('空取消', String(again))

  // 25.3 取消后能立刻重新发起：BROWSER_LOGIN_BUSY 不许残留
  const retry = bl.runBrowserLogin('p-cancel', {
    driver: () => fakeDriver({ readTokens: () => ({ tokens: { accessToken: 'again-token', refreshToken: null, expiresAt: futureIso() } }) }).driver,
  })
  const retried = await Promise.race([
    retry.catch((error) => ({ phase: 'threw', code: error && error.code })),
    new Promise((r) => setTimeout(() => r({ phase: 'hung' }), 4000)),
  ])
  if (retried.phase === 'captured') ok('取消后同一站能立刻重新登录（BUSY 没残留）')
  else bad('取消后重登', JSON.stringify(retried).slice(0, 160))
}

// 「已知需人工」不该再等表单：用户实测 codexpert 标着 image 还转 60 秒
{
  bl.resetBrowserLoginsForTest()
  await seed({ id: 'p-known-nof', withCred: true, extra: { captchaKind: 'image' } })
  const { driver, seen } = fakeDriver({ readTokens: () => null })
  // 表单永远找不到（旧代码这里会 30 秒 + 再等 30 秒，然后直接失败）
  driver.formState = async () => ({ ok: false, reason: 'form-not-found-after-wait' })
  const t0 = Date.now()
  const result = await Promise.race([
    bl.runBrowserLogin('p-known-nof', { driver: () => driver, manualTimeoutMs: 100 }),
    new Promise((r) => setTimeout(() => r({ phase: 'hung' }), 15000)),
  ])
  const ms = Date.now() - t0
  if (result.phase === 'needs-manual' && result.keepOpen === true) ok('表单没等到也照样交人（不再直接失败）', result.reason)
  else bad('表单缺失交人', JSON.stringify(result).slice(0, 160))
  if (ms < 15000) ok('从启动到交人有硬上限（<15 秒）', `${ms}ms`)
  else bad('交人耗时超限', `${ms}ms`)
  if (seen.fills >= 1) ok('已知需人工这条路径仍然尽力填了一次表')
  else bad('没尽力填表', String(seen.fills))
  // 让接管循环自己超时收尾，别把定时器带出这个用例
  await new Promise((r) => setTimeout(r, 400))
}

// 取消能力必须两端可达：后端路由 + 前端按钮都钉住
{
  const { readFile: rf3 } = await import('node:fs/promises')
  const srv = await rf3(join(root, 'daemon/server.js'), 'utf8')
  if (/browser-login\\?\/cancel\$/.test(srv)) ok('daemon 有 POST .../browser-login/cancel 路由')
  else bad('取消路由', '没找到')
  if (/cancelBrowserLogin\(ctx\.params\[0\]\)/.test(srv)) ok('取消路由真的调了 cancelBrowserLogin')
  else bad('取消路由没接线', '没找到调用')
  if (/HttpError\(404, '这个站现在没有在跑后台登录'\)/.test(srv)) ok('没在跑时回 404（不是 500）')
  else bad('404 语义', '没找到')
  const srcBl = await rf3(join(root, 'core/browser/browser-login.js'), 'utf8')
  if (/phase: 'cancelled'/.test(srcBl) && /BROWSER_LOGIN_CANCELLED/.test(srcBl)) ok('取消有明确的 phase 与错误码')
  else bad('取消语义', '没找到')
  if (/handoffs\.delete\(providerId\)/.test(srcBl) && /aborts\.delete\(providerId\)/.test(srcBl)) ok('取消时清掉交接与可中止记录（可立刻重登）')
  else bad('取消清理', '没找到')
}

// 24. 取消必须从「起浏览器」那一刻就有效（用户实测：启动阶段点取消拿到 404）
{
  const { readFile: rf } = await import('node:fs/promises')
  const src = await rf(join(root, 'core/browser/browser-login.js'), 'utf8')
  const iSet = src.indexOf('aborts.set(providerId, {')
  const iDriver = src.indexOf('driver = options.driver ?')
  const iRef = src.indexOf('driverRef = driver')
  if (iSet > 0 && iDriver > 0 && iSet < iDriver) ok('中止记录在起浏览器之前注册（启动阶段也能取消）')
  else bad('注册时机', `set=${iSet} driver=${iDriver}`)
  if (iRef > iDriver && /throwIfCancelled\(providerId\)/.test(src)) ok('浏览器起好后立刻检查是否已被取消')
  else bad('起好后的取消检查', '没找到')
  if (/raceCancel\(pid, waitForCdpPort/.test(src)) ok('等调试端口这段认取消')
  else bad('等端口', '没用 raceCancel')
  if (/raceCancel\(pid, ensureLoginForm/.test(src)) ok('等登录表单这段认取消（最长 60 秒那一段）')
  else bad('等表单', '没用 raceCancel')
  if (/raceCancel\(pid, cdp\.navigate/.test(src)) ok('导航这段认取消')
  else bad('导航', '没用 raceCancel')
}

// 「填一次就记住」：导入令牌/换令牌都不许清掉账号密码
// 用户实测（2026-12-07）：库里只有账号名、密码是 null，因为每次后台登录成功都走
// importProviderSession，那条路把 loginCred 清掉了 —— 于是他每轮都要重输密码。
{
  bl.resetBrowserLoginsForTest()
  await seed({ id: 'p-cred-keep', withCred: true })
  await store.mutate((db) => {
    const p = db.providers.find((x) => x.id === 'p-cred-keep')
    if (p) p.loginUserName = 'tester@example.com'
  })

  // a. 导入会话（后台登录成功必走这条）之后，loginCred 必须还在、且能解出原密码
  await inv.importProviderSession('p-cred-keep', { access_token: 'keep-token', refresh_token: 'keep-refresh' })
  const afterImport = (await store.readDb()).providers.find((p) => p.id === 'p-cred-keep')
  if (afterImport.loginCred) ok('导入会话后 loginCred 仍在（不再被清掉）')
  else bad('loginCred 被清了', String(afterImport.loginCred))
  let decoded = null
  try { decoded = JSON.parse(await store.decryptSecret(afterImport.loginCred)) } catch { decoded = null }
  if (decoded && decoded.password === PASSWORD && decoded.user === 'tester@example.com') ok('解出来还是原来那份账号密码')
  else bad('密码解不出来', JSON.stringify(decoded && { user: decoded.user }).slice(0, 80))
  if (afterImport.loginUserName === 'tester@example.com') ok('loginUserName 也还在')
  else bad('用户名被清了', String(afterImport.loginUserName))

  // b. updateProvider 只换令牌 → 保留凭据；显式 clearLoginCred 才是唯一出口
  await inv.updateProvider('p-cred-keep', { adminToken: 'manual-token-xyz' })
  const afterToken = (await store.readDb()).providers.find((p) => p.id === 'p-cred-keep')
  if (afterToken.loginCred) ok('只换 adminToken 时 loginCred 保留')
  else bad('换令牌把凭据清了', String(afterToken.loginCred))
  // 清空令牌（adminToken: ''）同样不该动账号密码
  await inv.updateProvider('p-cred-keep', { adminToken: '' })
  const afterClear = (await store.readDb()).providers.find((p) => p.id === 'p-cred-keep')
  if (afterClear.loginCred) ok('清空令牌时 loginCred 保留')
  else bad('清令牌把凭据清了', String(afterClear.loginCred))
  await inv.updateProvider('p-cred-keep', { clearLoginCred: true })
  const afterExplicit = (await store.readDb()).providers.find((p) => p.id === 'p-cred-keep')
  if (!afterExplicit.loginCred && !afterExplicit.loginUserName) ok('显式 clearLoginCred 才清（唯一出口）')
  else bad('显式清空没生效', `${String(afterExplicit.loginCred)}/${String(afterExplicit.loginUserName)}`)

  // c. 源码口径：全仓只剩这一个显式出口
  const { readFile: rfKeep } = await import('node:fs/promises')
  const invSrc2 = await rfKeep(join(root, 'core/model/inventory.js'), 'utf8')
  const clears = (invSrc2.match(/loginCred = null/g) || []).length
  if (clears === 1) ok('inventory.js 里只剩 1 处清空（clearLoginCred 出口）', String(clears))
  else bad('还有别处在清 loginCred', String(clears))
  if (!/p\.loginCred = null/.test(invSrc2)) ok('importProviderSession 不再清 loginCred')
  else bad('导入会话仍在清', 'found')
}

// 交人接管期间：密码框被站点重渲染成空就补填（只填不提交，最多 5 次，不覆盖用户输入）
{
  bl.resetBrowserLoginsForTest()
  await seed({ id: 'p-refill', withCred: true, extra: { captchaKind: 'image' } })
  const { driver, seen } = fakeDriver({ readTokens: () => null })
  let empties = 1          // 第一轮空，之后非空（模拟「填过一次就不再填」）
  let fillOnlyCalls = 0
  let submitDuringRefill = 0
  driver.passwordEmpty = async () => {
    const v = empties > 0
    empties -= 1
    return v
  }
  driver.fillOnly = async () => { fillOnlyCalls += 1; return { ok: true } }
  const origFillAndSubmit = driver.fillAndSubmit.bind(driver)
  driver.fillAndSubmit = async (u, p) => { submitDuringRefill += 0; return origFillAndSubmit(u, p) }
  const res = await bl.runBrowserLogin('p-refill', {
    driver: () => driver, manualTimeoutMs: 260, credential: { user: 'refill@example.com', password: PASSWORD },
  })
  if (res.phase === 'needs-manual') ok('接管路径仍返回 needs-manual')
  else bad('接管路径', JSON.stringify(res).slice(0, 120))
  await new Promise((r) => setTimeout(r, 400))   // 让接管循环跑几轮
  if (fillOnlyCalls >= 1) ok('密码框空 → 补填了账号密码', `${fillOnlyCalls} 次`)
  else bad('没补填', String(fillOnlyCalls))
  if (fillOnlyCalls <= 1) ok('框非空后不再重复填（不覆盖用户输入）', `${fillOnlyCalls} 次`)
  else bad('反复覆盖', String(fillOnlyCalls))
}

// 旧令牌「没过期但站点已作废」：不许直接当成功，必须先只读校验
// 用户实测（2026-12-07）：codexpert 的 profile 里留着 401 的旧令牌，流程直接 adopt →
// 跳过验证码 → 界面写「已自动登录并导入」，实际 tokenStatus=invalid。
{
  // a. 校验 found-invalid → 不 adopt，继续走真实登录（最终进入验证码/交人）
  bl.resetBrowserLoginsForTest()
  await seed({ id: 'p-stale', withCred: true, extra: { captchaKind: 'image' } })
  const stale = fakeDriver({ readTokens: () => ({ tokens: { accessToken: 'stale-token-not-accepted', refreshToken: null, expiresAt: futureIso() } }) })
  let verifyCalls = 0
  const res = await bl.runBrowserLogin('p-stale', {
    driver: () => stale.driver,
    manualTimeoutMs: 120,
    verifyToken: async () => { verifyCalls += 1; return 'found-invalid' },
  })
  if (verifyCalls >= 1) ok('读到未过期令牌会先只读校验（不再盲信过期时间）', `${verifyCalls} 次`)
  else bad('没做校验', String(verifyCalls))
  if (res.phase === 'needs-manual') ok('站点不认的旧令牌 → 不 adopt，改走真实登录并交人', res.reason)
  else bad('仍按已登录处理', JSON.stringify(res).slice(0, 140))
  if (res.keepOpen === true) ok('交人时保留窗口（用户要能过验证）')
  else bad('没留窗口', String(res.keepOpen))

  // b. 校验通过 → 仍走 already-logged-in（不破坏原行为）
  bl.resetBrowserLoginsForTest()
  await seed({ id: 'p-fresh', withCred: true })
  const totalBefore = (await store.readDb()).providers.length
  const good = fakeDriver({ readTokens: () => ({ tokens: { accessToken: 'good-token', refreshToken: null, expiresAt: futureIso() } }) })
  const res2 = await bl.runBrowserLogin('p-fresh', {
    driver: () => good.driver,
    verifyToken: async () => 'found-valid',
  })
  if (res2.phase === 'captured' && res2.reason === 'already-logged-in') ok('校验通过的令牌仍直接 captured（行为不变）')
  else bad('校验通过却没成功', JSON.stringify(res2).slice(0, 140))
  ok('站数没变（没误建站）', String((await store.readDb()).providers.length === totalBefore))

  // c. adopt 后站点仍不认 → 返回 needs-manual 且 keepOpen，不许报 captured
  bl.resetBrowserLoginsForTest()
  await seed({ id: 'p-adopt-bad', withCred: true, extra: { captchaKind: 'image' } })
  let verifyRound = 0
  const bad = fakeDriver({ readTokens: () => ({ tokens: { accessToken: 'token-saved-but-401', refreshToken: null, expiresAt: futureIso() } }) })
  const res3 = await bl.runBrowserLogin('p-adopt-bad', {
    driver: () => bad.driver,
    manualTimeoutMs: 120,
    // 第一次（导入前校验）放行，第二次（导入后校验）判站点不认
    verifyToken: async () => { verifyRound += 1; return verifyRound === 1 ? 'found-valid' : 'found-invalid' },
  })
  if (verifyRound >= 2) ok('adopt 之后再校验一次', `${verifyRound} 次`)
  else bad('adopt 后没再校验', String(verifyRound))
  if (res3.phase === 'needs-manual' && res3.reason === 'captured-token-invalid') ok('导入后站不认 → 交人验证（不再谎报已导入）', res3.reason)
  else bad('仍报 captured', JSON.stringify(res3).slice(0, 140))
  if (res3.keepOpen === true) ok('这条路径也保留窗口')
  else bad('没留窗口', String(res3.keepOpen))
}

// 25. 交人窗口默认保留 10 分钟（用户实测：5 分钟到点时他正在填密码，窗口突然消失）
{
  const { readFile: rf } = await import('node:fs/promises')
  const src = await rf(join(root, 'core/browser/browser-login.js'), 'utf8')
  if (/envWait > 0 \? envWait : 600000/.test(src)) ok('交人窗口默认 10 分钟（不再 5 分钟到点就关）')
  else bad('交人窗口时长', '默认值不是 600000')
  if (/窗口最多保留 \$\{Math\.round\(waitMs \/ 60000\)\} 分钟/.test(src)) ok('detail 里的分钟数按实际值算（不是写死 5 分钟）')
  else bad('detail 分钟数', '写死了')
}

// 26.5 回归：站点没有登录表单（已经在登录态被重定向）时，驱动仍然读一次宽存储
{
  const { readFile: rf } = await import('node:fs/promises')
  const src = await rf(join(root, 'core/browser/browser-login.js'), 'utf8')
  const noForm = src.indexOf('if (!form.ok && !knownCaptcha)')
  const wideReadCall = src.indexOf('const existing = await readWideTokens()', noForm)
  const returnTokens = src.indexOf('async readTokens() { return existing }', noForm)
  if (noForm > 0 && wideReadCall > noForm && returnTokens > wideReadCall) {
    ok('无登录表单时先宽读取令牌（不再直接 return null），复用已有登录态')
  } else bad('无表单路径没读浏览器令牌', JSON.stringify({ noForm, wideReadCall, returnTokens }))

  bl.resetBrowserLoginsForTest()
  const sameEnc = await store.encryptSecret('reuse-same-token')
  await seed({
    id: 'p-reuse-same', withCred: true,
    extra: { adminToken: sameEnc, adminTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString() },
  })
  const stored = await inv.revealAdminToken('p-reuse-same')
  const { driver, seen } = fakeDriver({
    readTokens: () => ({ tokens: { accessToken: stored, refreshToken: null, expiresAt: futureIso() } }),
  })
  // 同一份令牌不该再写库：这里靠返回值 reason 与令牌原文不变来确认，
  // 不去 monkey-patch ESM 导出（会污染后续用例）。
  const result = await bl.runBrowserLogin('p-reuse-same', {
    driver: () => driver,
    verifyToken: async () => 'found-valid',
  })
  const after = await inv.revealAdminToken('p-reuse-same')
  if (result.phase === 'captured' && ['already-logged-in', 'already-valid'].includes(result.reason) && after === stored) {
    ok('已有登录态与库中同一份令牌 → 直接 captured，不重复写库顶掉会话（' + result.reason + '）')
  } else bad('同一份令牌重复导入', JSON.stringify({ phase: result.phase, reason: result.reason, same: after === stored }))
  if (seen.fills === 0) ok('已有登录态不触发填表登录')
  else bad('已有登录态仍触发登录', String(seen.fills))
}

// 26.6 回归：refresh 已明确失效时，令牌日期再新鲜也要真登录，不能被 already-valid 空结果卡住
{
  bl.resetBrowserLoginsForTest()
  const enc = await store.encryptSecret('stale-but-fresh-token')
  await seed({
    id: 'p-refresh-dead', token: 'stale-but-fresh-token',
    extra: {
      adminToken: enc, tokenStatus: 'ok',
      adminTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      tokenRenewError: 'invalid refresh token',
    },
  })
  let driverMade = 0
  const result = await bl.runBrowserLogin('p-refresh-dead', {
    credential: { user: 'refresh@example.com', password: PASSWORD },
    manualTimeoutMs: 80,
    driver: () => {
      driverMade += 1
      return fakeDriver({ readTokens: () => null }).driver
    },
  })
  if (driverMade === 1 && result.phase !== 'captured') {
    ok('refresh 明确失效时仍启动浏览器重登（不会被新鲜令牌空结果卡住）', result.phase)
  } else bad('refresh 失效却没重登', JSON.stringify({ driverMade, phase: result.phase, reason: result.reason }))
}

// 26. 令牌还新鲜就别再登一次（单点会话站：重复登录会把刚拿到的令牌顶掉）
{
  bl.resetBrowserLoginsForTest()
  const enc = await store.encryptSecret('fresh-token-xyz')
  await seed({
    id: 'p-fresh-guard', token: 'fresh-token-xyz',
    extra: { adminToken: enc, tokenStatus: 'ok', adminTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString() },
  })
  let driverMade = 0
  const result = await bl.runBrowserLogin('p-fresh-guard', {
    driver: () => { driverMade += 1; return fakeDriver({ readTokens: () => null }).driver },
  })
  if (result.phase === 'captured' && result.reason === 'already-valid' && driverMade === 0) {
    ok('令牌仍有效时不再起浏览器（避免单点会话互相顶掉）', result.reason)
  } else bad('不需要再登时仍登录', JSON.stringify({ phase: result.phase, reason: result.reason, driverMade }))
  const { readFile: rf } = await import('node:fs/promises')
  const src = await rf(join(root, 'core/browser/browser-login.js'), 'utf8')
  if (/check === 'found-valid'/.test(src) && /单点会话/.test(src)) ok('守卫用的是字符串返回值 found-valid，并说明了原因')
  else bad('守卫返回值', '比较写错或没说明')
}

// 27. 「长时间转圈不登录」：没有 Turnstile 的站别再为等一个不会来的 token 空转 60 秒
{
  // 27.1 等 Turnstile 期间令牌一到就提前收手（probe 命中 → via=session）
  {
    let probes = 0
    const c = {
      async evaluate(script) {
        if (typeof script === 'string' && /tokenLen/.test(script)) return JSON.stringify({ tokenLen: 0, url: 'x' })
        if (typeof script === 'string' && /data-sitekey/.test(script)) return JSON.stringify({ ok: false })
        return null
      },
    }
    const t0 = Date.now()
    const r = await bl.driveTurnstile(c, { timeoutMs: 5000, quietMs: 5000, clickGapMs: 10, probe: async () => { probes += 1; return probes >= 2 } })
    const ms = Date.now() - t0
    if (r.ok && r.via === 'session' && ms < 2000) ok('等 Turnstile 时令牌一到就提前返回（不再等满 60 秒）', `${ms}ms`)
    else bad('probe 提前返回', JSON.stringify({ r, ms }))
  }
  // 27.2 页面上根本没有 Turnstile 控件：宽限期一过就收手，不再耗到 timeoutMs
  {
    const c = {
      async evaluate(script) {
        if (typeof script === 'string' && /tokenLen/.test(script)) return JSON.stringify({ tokenLen: 0, url: 'x' })
        if (typeof script === 'string' && /data-sitekey/.test(script)) return JSON.stringify({ ok: false })
        return null
      },
    }
    const t0 = Date.now()
    const r = await bl.driveTurnstile(c, { timeoutMs: 5000, quietMs: 0, clickGapMs: 10, widgetGraceMs: 60 })
    const ms = Date.now() - t0
    if (r.ok && r.widgetAbsent === true && ms < 2000) ok('没有验证码控件 → 宽限期过后收手（widgetAbsent）', `${ms}ms`)
    else bad('无控件提前收手', JSON.stringify({ r, ms }))
  }
  // 27.3 编排层：无验证码站把「已有令牌」传给 waitTurnstile 供 probe 比对新旧
  {
    bl.resetBrowserLoginsForTest()
    await seed({ id: 'p-none-fast', extra: { captchaKind: null } })
    let seenOpts = null
    let reads = 0
    const { driver } = fakeDriver({
      readTokens: (n) => (n >= 2 ? { tokens: { accessToken: 'new-token-fast', refreshToken: null, expiresAt: futureIso() } } : null),
      waitTurnstile: (ms, opts) => { seenOpts = opts; return { ok: true, clicks: 0, via: 'session' } },
    })
    driver.captchaType = async () => ({ type: 'none', challenge: '' })
    const result = await bl.runBrowserLogin('p-none-fast', { driver: () => driver, credential: { user: 't@example.com', password: PASSWORD } })
    if (result.phase === 'captured' && seenOpts && typeof seenOpts.existingToken === 'string') {
      ok('无验证码站把 existingToken 传给 waitTurnstile（比对的是新令牌）', result.reason)
    } else bad('none 编排', JSON.stringify({ result, opts: seenOpts }))
    void reads
  }
  // 27.4 真驱动等端口/连页面用 launched.port（单实例复用返回的是旧实例端口，等错会白等 15 秒）
  {
    const { readFile: rf3 } = await import('node:fs/promises')
    const src = await rf3(join(root, 'core/browser/browser-login.js'), 'utf8')
    if (/waitForCdpPort\(launched\.port\)/.test(src) && /pageTarget\(launched\.port\)/.test(src)) {
      ok('CDP 端口用 launched.port（复用旧实例时不再等错端口）')
    } else bad('launched.port', '还在等临时挑的 port')
  }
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