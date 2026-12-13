/**
 * 令牌续期探测（refresh-only）与「长期验证」状态字段验证。
 *
 * 背景：真实站点的账号登录常被人机验证/ALTCHA 拦住（rapid/codexpert 实测 400），
 * 所以健康检查必须**只测 refresh**，绝不顺带触发登录。本用例钉：
 *   1. 没有 refresh_token → 直接 no-refresh-token，一个请求都不发
 *   2. refresh 成功 → 新令牌对落库、状态 ok、method=refresh
 *   3. refresh 失败 → **不覆盖**现有令牌，只记 tokenRenewError
 *   4. publicProvider 只出布尔/时间/文案，绝不出密文；session 无 refresh → 警告
 */
import http from 'node:http'
import { createServer } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const home = await mkdtemp(join(tmpdir(), 'mapi-token-'))
process.env.MANAGE_API_HOME = home

let failed = 0
const ok = (cond, label, extra) => {
  if (cond) console.log(`  ✓ ${label}`)
  else {
    failed += 1
    console.error(`  ✗ ${label}${extra ? `  ← ${extra}` : ''}`)
  }
}
const freePort = () => new Promise((res) => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) })
})

const hits = { refresh: 0, login: 0 }
const makeSite = ({ refreshOk = true } = {}) => http.createServer((req, res) => {
  let raw = ''
  req.on('data', (c) => (raw += c))
  req.on('end', () => {
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
    if (req.url.startsWith('/api/v1/auth/refresh')) {
      hits.refresh += 1
      if (!refreshOk) return send(400, { success: false, message: 'refresh token expired' })
      return send(200, { success: true, data: {
        access_token: 'new-access-token', refresh_token: 'new-refresh-token',
        expires_in: 3600,
      } })
    }
    if (req.url.startsWith('/api/v1/auth/login')) {
      hits.login += 1
      return send(400, { success: false, message: '此站需要在官网完成人机验证' })
    }
    return send(404, { error: 'not found' })
  })
})

const port = await freePort()
let site = makeSite({ refreshOk: true })
await new Promise((r) => site.listen(port, '127.0.0.1', r))

let exit = 1
try {
  const store = await import('../core/store/store.js')
  const inv = await import('../core/model/inventory.js')

  const refreshEnc = await store.encryptSecret('old-refresh-token')
  const tokenEnc = await store.encryptSecret('old-access-token')
  const loginEnc = await store.encryptSecret(JSON.stringify({ user: 'u', password: 'p' }))
  await store.mutate((db) => {
    db.providers.push({
      id: 'p_sub', name: '刷新站', baseUrl: `http://127.0.0.1:${port}/v1`, apiBase: `http://127.0.0.1:${port}/v1`,
      siteUrl: `http://127.0.0.1:${port}`, kind: 'sub2api', adminTokenSource: 'login',
      adminToken: tokenEnc, refreshTokenEnc: refreshEnc,
      adminTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(),
      tokenStatus: 'ok', loginCred: loginEnc,
    })
    // 没有 refresh_token 的 session 导入（北辰那种）
    db.providers.push({
      id: 'p_session', name: '会话站', baseUrl: `http://127.0.0.1:${port}/v1`, kind: 'sub2api',
      adminTokenSource: 'session', adminToken: tokenEnc, refreshTokenEnc: null,
      adminTokenExpiresAt: new Date(Date.now() + 3600_000).toISOString(), tokenStatus: 'ok',
    })
    // new-api：不该进健康检查
    db.providers.push({ id: 'p_new', name: '新站', baseUrl: `http://127.0.0.1:${port}/v1`, kind: 'new-api', adminToken: tokenEnc })
  })

  console.log('[1] 没有 refresh_token：直接返回，不发任何请求')
  {
    const before = { ...hits }
    const r = await inv.testTokenRenewal('p_session')
    ok(r.ok === false && r.reason === 'no-refresh-token', `reason=no-refresh-token（实际 ${JSON.stringify(r)}）`)
    ok(hits.refresh === before.refresh && hits.login === before.login, '一个 HTTP 请求都没发（更不碰登录）')
  }

  console.log('[2] refresh 成功：新令牌对落库，不触发登录')
  {
    const before = { ...hits }
    const r = await inv.testTokenRenewal('p_sub')
    ok(r.ok === true && r.method === 'refresh', `ok/method=refresh（实际 ${JSON.stringify(r)}）`)
    ok(typeof r.expiresAt === 'string' && r.expiresAt.length > 0, '返回新的 expiresAt')
    ok(hits.login === before.login, '登录接口零请求（只测 refresh）')
    const db = await store.readDb()
    const p = db.providers.find((x) => x.id === 'p_sub')
    ok((await store.decryptSecret(p.adminToken)) === 'new-access-token', 'adminToken 换成新的')
    ok((await store.decryptSecret(p.refreshTokenEnc)) === 'new-refresh-token', 'refreshToken 一起轮换')
    ok(p.tokenStatus === 'ok' && !p.tokenRenewError && p.tokenRenewMethod === 'refresh', '状态：ok / 无错误 / method=refresh')
  }

  console.log('[3] refresh 失败：不覆盖现有令牌，只记原因')
  {
    site.close()
    const port2 = await freePort()
    const badSite = makeSite({ refreshOk: false })
    await new Promise((r2) => badSite.listen(port2, '127.0.0.1', r2))
    await store.mutate((db) => {
      const p = db.providers.find((x) => x.id === 'p_sub')
      p.baseUrl = `http://127.0.0.1:${port2}/v1`
      p.apiBase = p.baseUrl
      p.tokenRenewError = null
    })
    const db0 = await store.readDb()
    const beforeToken = db0.providers.find((x) => x.id === 'p_sub').adminToken
    const r = await inv.testTokenRenewal('p_sub')
    ok(r.ok === false && /expired/.test(String(r.error || '')), `返回底层原文（实际 ${JSON.stringify(r)}）`)
    const db = await store.readDb()
    const p = db.providers.find((x) => x.id === 'p_sub')
    ok(JSON.stringify(p.adminToken) === JSON.stringify(beforeToken), '现有令牌没被覆盖')
    ok(/expired/.test(String(p.tokenRenewError || '')), 'tokenRenewError 记下原文')
    badSite.close()
  }

  console.log('[4] 长期验证状态字段：只给布尔/时间/文案，不含密文')
  {
    const fake = {
      id: 'p_x', name: 'X', kind: 'sub2api', adminTokenSource: 'session',
      adminToken: { data: 'secret' }, loginCred: null, refreshTokenEnc: null,
      adminTokenExpiresAt: '2026-12-08T07:43:00+08:00', tokenStatus: 'ok', tokenRenewError: 'x',
    }
    const view = inv.publicProvider(fake)
    ok(!('adminToken' in view) && !('loginCred' in view) && !('refreshTokenEnc' in view), '密文三个字段全部剔除')
    ok(view.hasRefreshToken === false && view.hasLoginCred === false, 'hasRefreshToken/hasLoginCred 是布尔')
    ok(view.sessionRenewWarning === true, 'session 且无 refresh → 只撑到过期的警告')
    ok(view.tokenRenewal === null, 'tokenRenewal=null（不能自动）')
    const refreshable = inv.publicProvider({ ...fake, refreshTokenEnc: { data: 'r' } })
    ok(refreshable.tokenRenewal === 'refresh' && refreshable.sessionRenewWarning === false, '有 refresh → tokenRenewal=refresh')
  }

  console.log('[5] 定时健康检查只覆盖「有 refresh_token 的 sub2api」')
  {
    const results = await inv.checkTokenRenewalHealth({ logger: { warn() {}, info() {} } })
    const ids = results.map((r) => r.providerId)
    ok(ids.includes('p_sub'), 'p_sub 在探测列表里')
    ok(!ids.includes('p_session'), '无 refresh 的 session 站不在列表里（不碰登录）')
    ok(!ids.includes('p_new'), 'new-api 不在列表里')
  }

  const schedulerSrc = await (await import('node:fs/promises')).readFile(new URL('../daemon/scheduler.js', import.meta.url), 'utf8')
  ok(/tokenHealthIntervalMinutes/.test(schedulerSrc), '调度器读 tokenHealthIntervalMinutes')
  ok(/tokenHealthCheckedAt/.test(schedulerSrc), '调度器写独立节流时间戳（不受 relogin 冷却影响）')
  ok(/checkTokenRenewalHealth/.test(schedulerSrc), '调度器调 checkTokenRenewalHealth')

  console.log('[6] 端点端到端：POST /api/providers/:id/test-renew')
  {
    const goodPort = await freePort()
    const goodSite = makeSite({ refreshOk: true })
    await new Promise((r2) => goodSite.listen(goodPort, '127.0.0.1', r2))
    await store.mutate((db) => {
      const p = db.providers.find((x) => x.id === 'p_sub')
      p.baseUrl = `http://127.0.0.1:${goodPort}/v1`
      p.apiBase = p.baseUrl
      p.refreshTokenEnc = refreshEnc
    })
    const appPort = await freePort()
    const { spawn } = await import('node:child_process')
    const app = spawn(process.execPath, ['daemon/index.js', '--port', String(appPort)], {
      cwd: dirname(dirname(fileURLToPath(import.meta.url))),
      env: { ...process.env, MANAGE_API_HOME: home },
      stdio: 'ignore',
    })
    try {
      let up = false
      for (let i = 0; i < 60; i++) {
        try { if ((await fetch(`http://127.0.0.1:${appPort}/api/health`)).ok) { up = true; break } } catch {}
        await new Promise((r2) => setTimeout(r2, 250))
      }
      ok(up, '临时 daemon 起来了')
      if (up) {
        const res = await fetch(`http://127.0.0.1:${appPort}/api/providers/p_sub/test-renew`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' })
        const body = await res.json()
        ok(res.status === 200 && body.ok === true && body.method === 'refresh', `端点返回 ok/method（实际 ${res.status} ${JSON.stringify(body)}）`)
        const state = await (await fetch(`http://127.0.0.1:${appPort}/api/state`)).json()
        const view = (state.providers || []).find((x) => x.id === 'p_session')
        ok(view && view.sessionRenewWarning === true, 'state 里 session 站带 sessionRenewWarning')
        const raw = JSON.stringify(state)
        ok(!raw.includes('old-refresh-token') && !raw.includes('new-refresh-token'), 'state 里不含 refresh_token 原文')
      }
    } finally {
      app.kill('SIGTERM')
      goodSite.close()
    }
  }

  // ── 到期语义：能自动续 vs 必须重登 ──────────────────────────────
  {
    const inv = await import('../core/model/inventory.js')
    const now = Date.parse('2026-12-06T04:00:00Z')
    const iso = (h) => new Date(now + h * 3600_000).toISOString()
    const cases = [
      ['可自动续·3天', { adminTokenExpiresAt: iso(72) }, 'refresh', { autoRenewable: true, mustReloginBy: null, level: 'warn' }],
      ['可自动续·12h', { adminTokenExpiresAt: iso(12) }, 'refresh', { autoRenewable: true, mustReloginBy: null, level: 'warn' }],
      ['仅手动·20h', { adminTokenExpiresAt: iso(20) }, null, { autoRenewable: false, mustReloginBy: iso(20), level: 'urgent' }],
      ['仅手动·5天', { adminTokenExpiresAt: iso(120) }, null, { autoRenewable: false, mustReloginBy: iso(120), level: 'ok' }],
      ['refresh失效·20h', { adminTokenExpiresAt: iso(20), tokenRenewError: 'invalid refresh token' }, 'refresh', { autoRenewable: false, mustReloginBy: iso(20), level: 'urgent' }],
    ]
    for (const [name, provider, renewal, want] of cases) {
      const got = inv.tokenDeadlineOf(provider, renewal, now)
      const same = got.autoRenewable === want.autoRenewable
        && got.mustReloginBy === want.mustReloginBy
        && got.level === want.level
      if (same) console.log(`  ✓ ${name} → ${JSON.stringify({ autoRenewable: got.autoRenewable, level: got.level, daysLeft: got.daysLeft })}`)
      else { failed += 1; console.log(`  ✗ ${name} — ${JSON.stringify(got)} ≠ ${JSON.stringify(want)}`) }
    }
    const noExpiry = inv.tokenDeadlineOf({}, 'refresh', now)
    if (noExpiry.level === 'unknown' && noExpiry.mustReloginBy === null) console.log('  ✓ 没有到期时间 → unknown，不编日期')
    else { failed += 1; console.log(`  ✗ 没有到期时间 — ${JSON.stringify(noExpiry)}`) }

    // publicProvider 必须把 tokenDeadline 带出去（web 与插件都靠它，禁止各算一套）
    const view = inv.publicProvider({
      id: 'p1', name: '甲站', kind: 'sub2api', adminTokenSource: 'login', loginCred: 'x',
      adminToken: 'secret', adminTokenExpiresAt: iso(20), tokenRenewError: null,
    })
    if (view.tokenDeadline && view.tokenDeadline.level === 'warn' && view.tokenDeadline.autoRenewable === true) {
      console.log('  ✓ publicProvider 带出 tokenDeadline（自动续期口径）')
    } else { failed += 1; console.log(`  ✗ publicProvider tokenDeadline — ${JSON.stringify(view.tokenDeadline)}`) }
    if (!JSON.stringify(view).includes('secret')) console.log('  ✓ tokenDeadline 不泄漏令牌原文')
    else { failed += 1; console.log('  ✗ tokenDeadline 泄漏令牌') }
  }

  // ── 临期主动续期：谁能自续、验证码怎么认 ──────────────────────
  {
    const inv = await import('../core/model/inventory.js')
    const now = Date.parse('2026-12-06T04:00:00Z')
    const iso = (h) => new Date(now + h * 3600_000).toISOString()
    if (inv.isCaptchaError('ALTCHA_VERIFICATION_FAILED')) console.log('  ✓ 认得出 ALTCHA 验证码拦截')
    else { failed += 1; console.log('  ✗ 认不出 ALTCHA') }
    if (!inv.isCaptchaError('invalid refresh token')) console.log('  ✓ 普通续期失败不误判成验证码')
    else { failed += 1; console.log('  ✗ 误判验证码') }

    const db = {
      providers: [
        { id: 'a', name: '有账号临期', kind: 'sub2api', adminTokenSource: 'login', loginCred: 'x', adminTokenExpiresAt: iso(10) },
        { id: 'b', name: '只有刷新临期', kind: 'sub2api', adminTokenSource: 'session', refreshTokenEnc: 'y', adminTokenExpiresAt: iso(10) },
        { id: 'c', name: '三天后', kind: 'sub2api', adminTokenSource: 'login', loginCred: 'x', adminTokenExpiresAt: iso(100) },
        // d 只有会话令牌、没有账号/refresh：以前被排除，现在必须进候选——
        // 续期链的最后一次机会就是「过期前重读一次 Chrome」，把它排除等于放弃
        { id: 'd', name: '只有浏览器会话', kind: 'sub2api', adminTokenSource: 'session', adminTokenExpiresAt: iso(10) },
      ],
    }
    const ids = inv.proactiveLoginCandidates(db, now).map((c) => c.id)
    if (ids.join(',') === 'a,b,d') console.log('  ✓ 临期候选：有账号/有 refresh/只有浏览器会话 都要试，跳过三天后（a,b,d）')
    else { failed += 1; console.log(`  ✗ 候选站不对：${ids.join(',')}`) }

    const login = inv.publicProvider({ id: 'p', kind: 'sub2api', adminTokenSource: 'login', loginCred: 'x', adminTokenExpiresAt: iso(10) })
    if (login.autoLogin && login.autoLogin.canAutoLogin === true && login.autoLogin.hasLoginCred === true && login.autoLogin.captchaBlocked === false) {
      console.log('  ✓ 有账号 → autoLogin.canAutoLogin=true')
    } else { failed += 1; console.log(`  ✗ autoLogin(账号) — ${JSON.stringify(login.autoLogin)}`) }

    const blocked = inv.publicProvider({ id: 'p2', kind: 'sub2api', adminTokenSource: 'login', loginCred: 'x', tokenRenewError: '此站需要在官网完成人机验证' })
    if (blocked.autoLogin.captchaBlocked === true) console.log('  ✓ 人机验证失败 → captchaBlocked=true（卡片改说「只能浏览器同步」）')
    else { failed += 1; console.log(`  ✗ captchaBlocked — ${JSON.stringify(blocked.autoLogin)}`) }

    const none = inv.publicProvider({ id: 'p3', kind: 'sub2api', adminTokenSource: 'session' })
    if (none.autoLogin.canAutoLogin === false) console.log('  ✓ 无账号无刷新 → canAutoLogin=false（要用户填账号）')
    else { failed += 1; console.log(`  ✗ autoLogin(无凭据) — ${JSON.stringify(none.autoLogin)}`) }
  }

  // ── 长期验证三档 ────────────────────────────────────────────────
  {
    const inv = await import('../core/model/inventory.js')
    const base = { kind: 'sub2api', adminTokenSource: 'login', loginCred: 'x' }
    const futureIso = (h) => new Date(Date.now() + h * 3600_000).toISOString()
    // 新口径：「手动登录一次之后能不能永久自动续下去」。
    // auto 只给「能自我续期的凭据」（账号密码，且不吃验证码）；浏览器登录态与短期 refresh
    // 都只是「现在还能撑」→ 半自动；验证码历史 / 什么都没有 → 需手动。
    const cases = [
      ['有账号密码', { ...base }, 'auto', '有账号密码'],
      ['只有 refresh_token', { kind: 'sub2api', adminTokenSource: 'session', refreshTokenEnc: 'y' }, 'conditional', '只有短期 refresh'],
      ['无凭据', { kind: 'sub2api', adminTokenSource: 'session' }, 'manual', '没有任何免人工凭据'],
      ['验证码拦截', { ...base, tokenRenewError: 'ALTCHA_VERIFICATION_FAILED' }, 'manual', '人机验证'],
      // 只有浏览器登录态不再算 auto：会话过期就得重登，属于半自动
      ['Chrome 已同步（无账号）', { kind: 'sub2api', adminTokenSource: 'session', adminTokenExpiresAt: futureIso(6), browserSync: { phase: 'synced' } }, 'conditional', '只有浏览器登录态'],
      // 验证码历史压过一切：即使浏览器里有登录态，也不能承诺「永久自动」
      ['验证码但 Chrome 已同步', { kind: 'sub2api', adminTokenSource: 'session', adminTokenExpiresAt: futureIso(6), tokenRenewError: '人机验证', browserSync: { phase: 'synced' } }, 'manual', '人机验证'],
      // 验证码历史持久化：当前错误是别的（refresh invalid），也不能判 auto
      ['验证码历史 + 当前是 refresh invalid', { kind: 'sub2api', adminTokenSource: 'login', loginCred: 'x', tokenRenewError: 'invalid refresh token', tokenCaptchaAt: '2026-12-01T00:00:00Z' }, 'manual', '人机验证'],
    ]
    for (const [name, provider, tier, reasonPart] of cases) {
      const lt = inv.publicProvider(provider).longTerm
      if (lt.tier === tier && lt.reason.includes(reasonPart)) console.log(`  ✓ ${name} → ${lt.tier}（${lt.reason}）`)
      else { failed += 1; console.log(`  ✗ ${name} — ${JSON.stringify(lt)}，期望 ${tier}/${reasonPart}`) }
    }
    // browserSync 曾 synced 但令牌已过期：不能算长期自动
    {
      const at = Date.parse('2026-12-06T05:00:00Z')
      const iso = (h) => new Date(at + h * 3600_000).toISOString()
      const mk = (extra) => ({ kind: 'sub2api', adminTokenSource: 'session', ...extra })
      const noneAuto = { canAutoLogin: false, hasLoginCred: false, captchaBlocked: false }
      const fresh = inv.longTermTier(mk({ browserSync: { phase: 'synced', expiresAt: iso(4) } }), noneAuto, at)
      if (fresh.tier === 'conditional' && fresh.reason.includes('只有浏览器登录态')) console.log('  ✓ 同步且未过期（无账号）→ conditional（只是现在还能撑，不是永久）')
      else { failed += 1; console.log(`  ✗ 同步未过期 — ${JSON.stringify(fresh)}`) }
      const stale = inv.longTermTier(mk({ browserSync: { phase: 'synced', expiresAt: iso(-2) } }), noneAuto, at)
      if (stale.tier === 'manual' && stale.reason.includes('没有任何免人工凭据')) console.log('  ✓ 同步已过期 + 无凭据 → manual')
      else { failed += 1; console.log(`  ✗ 同步已过期(无凭据) — ${JSON.stringify(stale)}`) }
      const staleRefresh = inv.longTermTier(mk({ browserSync: { phase: 'synced', expiresAt: iso(-2) }, refreshTokenEnc: 'y' }), { canAutoLogin: true, hasLoginCred: false, captchaBlocked: false }, at)
      if (staleRefresh.tier === 'conditional' && staleRefresh.reason.includes('短期 refresh')) console.log('  ✓ 同步已过期 + 有 refresh → conditional（只剩短期 refresh）')
      else { failed += 1; console.log(`  ✗ 同步已过期(有refresh) — ${JSON.stringify(staleRefresh)}`) }
    }

    if (!JSON.stringify(inv.publicProvider({ ...base, adminToken: 'secret' })).includes('secret')) {
      console.log('  ✓ longTerm 不泄漏令牌原文')
    } else { failed += 1; console.log('  ✗ longTerm 泄漏令牌') }
  }

  // ── 长期能力自动探测（证据 → 档位）──────────────────────────────
  {
    const { grade } = await import('../core/browser/longterm-probe.js')
    const inv = await import('../core/model/inventory.js')
    const cases = [
      // auto：只有「能自我续期且实测可用」才给绿
      ['账号登录实测成功', { browser: 'not-found', refresh: 'n/a', login: 'ok' }, true, false, 'auto'],
      ['refresh 实测成功（无账号）', { browser: 'not-found', refresh: 'ok', login: 'n/a' }, false, true, 'auto'],
      ['refresh 实测成功（有账号）', { browser: 'not-found', refresh: 'ok', login: 'untested' }, true, true, 'auto'],
      ['有账号密码（未实测）', { browser: 'not-found', refresh: 'n/a', login: 'untested' }, true, false, 'auto'],
      ['浏览器失效但有账号', { browser: 'found-invalid', refresh: 'n/a', login: 'untested' }, true, false, 'auto'],
      // conditional：能撑但撑不到永久
      ['只有浏览器登录态', { browser: 'found-valid', refresh: 'n/a', login: 'n/a' }, false, false, 'conditional'],
      ['只有短期 refresh（探测失败）', { browser: 'not-found', refresh: 'fail', login: 'n/a' }, false, true, 'conditional'],
      ['校验超时/限流', { browser: 'unknown', refresh: 'n/a', login: 'n/a' }, false, false, 'conditional'],
      ['登录态有效 + refresh 失败', { browser: 'found-valid', refresh: 'fail', login: 'n/a' }, false, true, 'conditional'],
      // manual
      ['验证码拦', { browser: 'not-found', refresh: 'fail', login: 'captcha' }, true, true, 'manual'],
      ['什么都没有', { browser: 'not-found', refresh: 'n/a', login: 'n/a' }, false, false, 'manual'],
      ['浏览器登录态已失效(无凭据)', { browser: 'found-invalid', refresh: 'n/a', login: 'n/a' }, false, false, 'manual'],
    ]
    for (const [name, evidence, hasLogin, hasRefresh, tier] of cases) {
      const got = grade({}, evidence, hasLogin, hasRefresh)
      if (got.tier === tier) console.log(`  ✓ ${name} → ${got.tier}`)
      else { failed += 1; console.log(`  ✗ ${name} — ${JSON.stringify(got)}，期望 ${tier}`) }
    }
    // probe 结果优先于推导
    const withProbe = inv.publicProvider({ id: 'x', kind: 'sub2api', adminTokenSource: 'login', loginCred: 'c', longTermProbe: { phase: 'done', tier: 'manual', reason: '验证码拦截，请在 Chrome 登录该站', evidence: { browser: 'not-found', refresh: 'fail', login: 'captcha' } } })
    if (withProbe.longTerm.tier === 'manual' && withProbe.longTermProbe && withProbe.longTermProbe.evidence.login === 'captcha') {
      console.log('  ✓ 探测结果优先于推导，并带出证据')
    } else { failed += 1; console.log(`  ✗ probe 优先级 — ${JSON.stringify(withProbe.longTerm)}`) }
    // B（只测 refresh）与 C（autoRelogin）必须共用同一把锁，否则并发会抢掉单次 refresh_token
    {
      const src = await readFile(new URL('../core/model/inventory.js', import.meta.url), 'utf8')
      const probeLock = /tokenProbes\.has\(providerId\)/.test(src)
      const reloginLock = /tokenProbes\?\.has\(providerId\)/.test(src)
      if (probeLock && reloginLock) console.log('  ✓ 续期探测与自动重登共用 tokenProbes 锁（不会并发抢 refresh_token）')
      else { failed += 1; console.log('  ✗ 锁未共用') }
    }
    if (!JSON.stringify(withProbe).includes('secret')) console.log('  ✓ probe 不泄漏令牌')
    else { failed += 1; console.log('  ✗ probe 泄漏令牌') }

    // ── 根因：为什么这一站做不到全自动（链条第一个断点，不是复述现象）──
    {
      const rc = inv.longTermRootCause
      const cases = [
        ['验证码拦', { kind: 'sub2api', loginCred: 'x', tokenRenewError: 'ALTCHA_VERIFICATION_FAILED' },
          { canAutoLogin: true, hasLoginCred: true, captchaBlocked: true }, 'manual', null, 'captcha-login'],
        ['Chrome 令牌失效+无凭据', { kind: 'sub2api', adminTokenSource: 'session' },
          { canAutoLogin: false, hasLoginCred: false, captchaBlocked: false }, 'manual',
          { evidence: { browser: 'found-invalid', refresh: 'n/a', login: 'n/a' } }, 'no-credentials'],
        ['只有短期 refresh', { kind: 'sub2api', adminTokenSource: 'session', refreshTokenEnc: 'y' },
          { canAutoLogin: true, hasLoginCred: false, captchaBlocked: false }, 'conditional', null, 'short-refresh'],
        ['只有浏览器登录态', { kind: 'sub2api', adminTokenSource: 'session' },
          { canAutoLogin: false, hasLoginCred: false, captchaBlocked: false }, 'conditional',
          { evidence: { browser: 'found-valid', refresh: 'n/a', login: 'n/a' } }, 'browser-session-only'],
        ['什么都没', { kind: 'sub2api', adminTokenSource: 'session' },
          { canAutoLogin: false, hasLoginCred: false, captchaBlocked: false }, 'manual', null, 'no-credentials'],
        ['refresh 实测死亡', { kind: 'sub2api', adminTokenSource: 'session' },
          { canAutoLogin: false, hasLoginCred: false, captchaBlocked: false }, 'manual',
          { evidence: { browser: 'not-found', refresh: 'fail', login: 'n/a' } }, 'refresh-dead'],
        ['有账号但登录换不到令牌', { kind: 'sub2api', loginCred: 'x' },
          { canAutoLogin: true, hasLoginCred: true, captchaBlocked: false }, 'manual',
          { evidence: { browser: 'not-found', refresh: 'fail', login: 'fail' } }, 'login-failed'],
      ]
      for (const [name, provider, autoLogin, tier, probe, code] of cases) {
        const got = rc(provider, autoLogin, tier, probe)
        if (got && got.code === code && got.text.length >= 20) console.log(`  ✓ 根因(${name}) → ${code}`)
        else { failed += 1; console.log(`  ✗ 根因(${name}) — ${JSON.stringify(got)}，期望 ${code}`) }
      }
      // 老数据（没 probe 过）靠 browserSync 判：同步过但令牌已过期
      const legacyManual = rc({ kind: 'sub2api', adminTokenSource: 'session', browserSync: { phase: 'synced' } },
        { canAutoLogin: false, hasLoginCred: false, captchaBlocked: false }, 'manual', null)
      const legacyCond = rc({ kind: 'sub2api', adminTokenSource: 'session', refreshTokenEnc: 'y', browserSync: { phase: 'synced' } },
        { canAutoLogin: true, hasLoginCred: false, captchaBlocked: false }, 'conditional', null)
      if (legacyManual && legacyManual.code === 'no-credentials' && legacyCond && legacyCond.code === 'browser-session-only') {
        console.log('  ✓ 老数据（无 probe）也能判根因：过期无凭据→manual / 只剩浏览器态→conditional')
      } else { failed += 1; console.log(`  ✗ 老数据根因 — ${JSON.stringify([legacyManual, legacyCond])}`) }
      // 长期自动不该有根因；根因文案不能说成「失败了」这种复述
      const autoP = inv.publicProvider({ id: 'a', kind: 'sub2api', loginCred: 'x' })
      if (autoP.longTerm.rootCause === null) console.log('  ✓ 长期自动没有根因（能自动就不拿理由烦用户）')
      else { failed += 1; console.log(`  ✗ auto 不该有根因 — ${JSON.stringify(autoP.longTerm.rootCause)}`) }
      const texts = cases.map(([n, pr, al, t, pb]) => rc(pr, al, t, pb)).map((r) => r.text)
      const allExplain = texts.every((t) => t.length >= 20 && !/^(失败|出错了)/.test(t) && /[，：]|且|只能|无法|没有/.test(t))
      if (allExplain) console.log('  ✓ 根因文案都写「为什么」，不是复述「失败了」')
      else { failed += 1; console.log(`  ✗ 根因文案不合格 — ${JSON.stringify(texts)}`) }
      // 半自动/需手动在 publicProvider 里必须带 rootCause，且不含令牌
      const manualP = inv.publicProvider({ id: 'm', kind: 'sub2api', adminTokenSource: 'session' })
      if (manualP.longTerm.tier === 'manual' && manualP.longTerm.rootCause && manualP.longTerm.rootCause.code === 'no-credentials') {
        console.log('  ✓ publicProvider 给半自动/需手动带 rootCause')
      } else { failed += 1; console.log(`  ✗ publicProvider rootCause — ${JSON.stringify(manualP.longTerm)}`) }
      // 只读校验超时/限流：不降档，但要如实标「未验证」
      const unknownP = inv.publicProvider({ id: 'u', kind: 'sub2api', adminTokenSource: 'session', adminTokenExpiresAt: new Date(Date.now() + 6 * 3600_000).toISOString(), browserSync: { phase: 'synced' }, longTermProbe: { phase: 'done', tier: 'auto', reason: 'Chrome 有登录态（校验超时/限流，未验证）', evidence: { browser: 'unknown', refresh: 'n/a', login: 'n/a' } } })
      if (unknownP.longTerm.tier === 'conditional' && /未验证/.test(unknownP.longTerm.note || '')) {
        console.log('  ✓ 校验超时/限流 → 判半自动（不敢承诺永久），并标注「未验证」')
      } else { failed += 1; console.log(`  ✗ unknown 处理 — ${JSON.stringify(unknownP.longTerm)}`) }
      // 有可用 refresh 的站，即使历史上出现过验证码，也必须判 auto（能自续，不需要人）
      {
        const withCaptcha = inv.publicProvider({
          id: 'cap-refresh', kind: 'sub2api', adminTokenSource: 'session', tokenCaptchaAt: '2026-12-01T00:00:00Z',
          longTermProbe: { phase: 'done', tier: 'auto', reason: '', evidence: { browser: 'found-valid', refresh: 'ok', login: 'n/a' } },
        })
        if (withCaptcha.longTerm.tier === 'auto') console.log('  ✓ refresh 实测可用 + 验证码历史 → 仍是 auto（能自续就不该压成 manual）')
        else { failed += 1; console.log(`  ✗ captcha+refresh — ${JSON.stringify(withCaptcha.longTerm)}`) }
        const deadRefresh = inv.publicProvider({
          id: 'cap-dead', kind: 'sub2api', adminTokenSource: 'session', tokenCaptchaAt: '2026-12-01T00:00:00Z',
          longTermProbe: { phase: 'done', tier: 'manual', reason: '', evidence: { browser: 'found-valid', refresh: 'fail', login: 'n/a' } },
        })
        if (deadRefresh.longTerm.tier === 'manual') console.log('  ✓ refresh 失效 + 验证码历史 → manual（必须人工重登）')
        else { failed += 1; console.log(`  ✗ captcha+dead — ${JSON.stringify(deadRefresh.longTerm)}`) }
      }

      if (inv.longTermRootCause({ kind: 'sub2api' }, {}, 'auto', null) === null) console.log('  ✓ auto 档不产出根因')
      else { failed += 1; console.log('  ✗ auto 档产出了根因') }

      // 「怎么变绿」：黄/橙必须给可执行的一次性动作，绿不给
      {
        const acts = {
          conditional: inv.longTermAction('conditional', { code: 'browser-session-only' }, {}),
          shortRefresh: inv.longTermAction('conditional', { code: 'short-refresh' }, {}),
          captcha: inv.longTermAction('manual', { code: 'captcha-login' }, {}),
          noCred: inv.longTermAction('manual', { code: 'no-credentials' }, { hasLoginCred: false }),
          expired: inv.longTermAction('manual', { code: 'session-expired' }, {}),
          auto: inv.longTermAction('auto', null, { hasLoginCred: true }),
        }
        const good = acts.conditional.includes('在 Chrome 里登录一次')
          && acts.shortRefresh.includes('账号密码')
          && acts.captcha.includes('人机验证')
          && acts.noCred.includes('账号密码')
          && acts.expired.includes('重新登录')
          && acts.auto === null
        if (good) console.log('  ✓ 「怎么变绿」每档都给可执行动作，永久自动不给')
        else { failed += 1; console.log(`  ✗ 怎么变绿 — ${JSON.stringify(acts)}`) }
        // publicProvider 必须把它带出来（两端同口径）
        const v = inv.publicProvider({ id: 'act', kind: 'sub2api', adminTokenSource: 'session' })
        if (v.longTerm.action && v.longTerm.action.length >= 10) console.log('  ✓ state 里带 longTerm.action（两端直接渲染）')
        else { failed += 1; console.log(`  ✗ state action — ${JSON.stringify(v.longTerm)}`) }
      }

      // 临期主动续期要覆盖「只有浏览器登录态」的站（否则它就失去了最后一次读 Chrome 的机会）
      {
        const soon = new Date(Date.now() + 3 * 3600_000).toISOString()
        const cands = inv.proactiveLoginCandidates({
          providers: [
            { id: 'browser-only', name: '浏览器站', kind: 'sub2api', adminTokenSource: 'session', adminTokenExpiresAt: soon },
            { id: 'far', name: '还早', kind: 'sub2api', adminTokenSource: 'session', adminTokenExpiresAt: new Date(Date.now() + 30 * 86400_000).toISOString() },
            { id: 'none', name: '无凭据', kind: 'sub2api', adminTokenSource: 'manual', adminTokenExpiresAt: soon },
          ],
        })
        const ids = cands.map((c) => c.id)
        if (ids.includes('browser-only') && !ids.includes('far') && !ids.includes('none')) {
          console.log('  ✓ 临期候选包含「只有浏览器登录态」的站（过期前还能重读一次 Chrome）', ids.join(','))
        } else { failed += 1; console.log(`  ✗ 临期候选 — ${JSON.stringify(ids)}`) }
      }

      // 会话已经过期（过期前试过刷新与重读浏览器都没成）→ manual，且根因指名「会话已过期」
      {
        const past = new Date(Date.now() - 3600_000).toISOString()
        const expired = inv.publicProvider({
          id: 'expired', kind: 'sub2api', adminTokenSource: 'session', adminTokenExpiresAt: past,
          browserSync: { phase: 'synced', expiresAt: past },
          longTermProbe: { phase: 'done', tier: 'conditional', reason: '旧结论', evidence: { browser: 'found-invalid', refresh: 'n/a', login: 'n/a' } },
        })
        if (expired.longTerm.tier === 'manual' && expired.longTerm.rootCause && expired.longTerm.rootCause.code === 'session-expired') {
          console.log('  ✓ 会话过期 → manual，根因 session-expired（说明过期前已试过刷新与重读浏览器）')
        } else { failed += 1; console.log(`  ✗ 过期判档 — ${JSON.stringify(expired.longTerm)}`) }
      }

      // ── stale probe：库里的旧 tier 不能直接用，必须按证据实时重算 ──
      {
        const future = new Date(Date.now() + 6 * 3600_000).toISOString()
        // 旧代码把它算成 auto（当时 Chrome 登录态就等于绿），新口径应为 conditional
        const stale = inv.publicProvider({
          id: 'stale', kind: 'sub2api', adminTokenSource: 'session', adminTokenExpiresAt: future,
          browserSync: { phase: 'synced' },
          longTermProbe: { phase: 'done', tier: 'auto', reason: '旧代码的结论', evidence: { browser: 'found-valid', refresh: 'n/a', login: 'n/a' } },
        })
        if (stale.longTerm.tier === 'conditional' && stale.longTerm.rootCause && stale.longTerm.rootCause.code === 'browser-session-only') {
          console.log('  ✓ 库里旧的 probe.tier=auto 不沿用：按证据重算 → conditional')
        } else { failed += 1; console.log(`  ✗ stale probe — ${JSON.stringify(stale.longTerm)}`) }
        // 反过来：旧结论是 manual，但证据说账号登录实测成功 → 必须重算成 auto
        const fresh = inv.publicProvider({
          id: 'fresh', kind: 'sub2api', adminTokenSource: 'login', loginCred: 'c', adminTokenExpiresAt: future,
          longTermProbe: { phase: 'done', tier: 'manual', reason: '旧代码的结论', evidence: { browser: 'not-found', refresh: 'n/a', login: 'ok' } },
        })
        if (fresh.longTerm.tier === 'auto' && !fresh.longTerm.rootCause) {
          console.log('  ✓ 旧结论 manual 但证据显示登录实测成功 → 重算为 auto')
        } else { failed += 1; console.log(`  ✗ 证据翻案 — ${JSON.stringify(fresh.longTerm)}`) }
      }
      // 我们自己写的「去站点重新登录」引导里带「人机验证」四个字 —— 那不是站点拦了程序。
      // 判成验证码就会把根因从「refresh 被拒」错说成「验证码拦」（实测踩过）。
      {
        const ownText = '网站刷新会话已失效或被拒绝，请在站点重新登录、完成人机验证后导入新的登录响应'
        const siteText = '此站需要在官网完成人机验证'
        if (!inv.isCaptchaError(ownText) && inv.isCaptchaError(siteText) && inv.isCaptchaError('ALTCHA_VERIFICATION_FAILED')) {
          console.log('  ✓ 引导话术里的「人机验证」不算验证码拦截，站点真实提示才算')
        } else {
          failed += 1
          console.log(`  ✗ 验证码识别 — own=${inv.isCaptchaError(ownText)} site=${inv.isCaptchaError(siteText)}`)
        }
        // 带这句引导的站，根因不能是 captcha-login
        const p2 = { kind: 'sub2api', adminTokenSource: 'session', tokenRenewError: ownText }
        const auto2 = { canAutoLogin: false, hasLoginCred: false, captchaBlocked: inv.isCaptchaError(ownText) }
        const rc2 = inv.longTermRootCause(p2, auto2, 'manual', { evidence: { browser: 'found-invalid', refresh: 'fail', login: 'n/a' } })
        if (rc2 && rc2.code === 'refresh-dead') console.log('  ✓ refresh 被拒的站，根因归到 refresh-dead，不误报验证码')
        else { failed += 1; console.log(`  ✗ 根因误报 — ${JSON.stringify(rc2)}`) }
      }
    }
  }

  exit = failed === 0 ? 0 : 1
  // 四档判档 tier4：纯函数 tier4Of 的四个出口都要钉住（双字段过渡，旧 tier 不变）
  {
    const invSrc = await readFile(new URL('../core/model/inventory.js', import.meta.url), 'utf8')
    const m = /export function tier4Of\([\s\S]*?\n\}/.exec(invSrc)
    if (!m) { failed += 1; console.log('  ✗ 没找到 tier4Of') }
    else {
      let pass4 = 0
      const t = (label, provider, evidence, legacy, expect) => {
        // 用 vm 跑纯函数，避免引入整个 inventory 依赖链
        const fn = new Function('provider', 'autoLogin', 'evidence', 'legacyTier', m[0].replace(/^export /, '') + '; return tier4Of(provider, autoLogin, evidence, legacyTier)')
        const got = fn(provider, {}, evidence, legacy)
        if (got.tier4 === expect) pass4 += 1
        else { failed += 1; console.log(`  ✗ tier4 ${label}: 期望 ${expect} 得到 ${got.tier4}`) }
      }
      t('silent(refresh ok)', { kind: 'sub2api', refreshTokenEnc: 'x' }, { refresh: 'ok' }, 'auto', 'silent')
      t('background(turnstile)', { kind: 'sub2api', loginCred: 'x', refreshTokenEnc: 'x', browserLogin: { captchaType: 'turnstile' } }, { refresh: 'ok' }, 'manual', 'background')
      t('assisted(image)', { kind: 'sub2api', refreshTokenEnc: 'x', browserLogin: { captchaType: 'image' } }, { refresh: 'ok' }, 'manual', 'assisted')
      t('manual(无凭据)', {}, {}, 'manual', 'manual')
      // 用户手动标注 captchaKind 优先于自动探测的 browserLogin.captchaType
      t('captchaKind 声明 turnstile 优先(rapid)', { kind: 'sub2api', refreshTokenEnc: 'x', captchaKind: 'turnstile', browserLogin: { captchaType: 'none' } }, { refresh: 'ok' }, 'auto', 'background')
      t('captchaKind 声明 image 优先(codexpert)', { kind: 'sub2api', refreshTokenEnc: 'x', captchaKind: 'image', browserLogin: { captchaType: 'none' } }, { refresh: 'ok' }, 'auto', 'assisted')
      console.log(`  ✓ tier4 四档各一例（${pass4}/4）`)
    }
  }

  console.log(exit === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
} catch (error) {
  console.error('✗ 中断：', error?.stack || error)
} finally {
  try { site.close() } catch {}
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
process.exit(exit)