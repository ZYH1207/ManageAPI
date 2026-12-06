/**
 * 续期链（core/browser/renew-chain.js）的自检。
 *
 * 用一台本地 mock 站覆盖五条路，钉住「用尽一切办法自动续」这条口径：
 *   1. 账号登录成功 → 顺延
 *   2. refresh 成功 → 顺延
 *   3. 重读浏览器登录态拿到更新的令牌 → 导入顺延
 *   4. one-api/new-api 生成长期令牌 → 顺延
 *   5. 全失败（验证码）→ 记 captcha 历史 + 根因，且不覆盖现有令牌
 *
 * 另外钉住：失败不覆盖令牌、不泄漏令牌、每步都留结果。
 */
import assert from 'node:assert/strict'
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

// ── mock 站点：行为由 scenario 控制
const scenario = { captcha: false, refreshFail: false, loginFail: false }
let seq = 0

function json(res, status, body, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json', ...headers })
  res.end(JSON.stringify(body))
}

const server = createServer(async (req, res) => {
  let body = ''
  for await (const chunk of req) body += chunk
  const url = new URL(req.url, 'http://127.0.0.1')
  const path = url.pathname
  const token = (req.headers.authorization || '').replace(/^Bearer\s+/i, '')

  // sub2api
  if (path === '/api/v1/auth/login' && req.method === 'POST') {
    if (scenario.captcha) return json(res, 400, { code: 400, message: 'ALTCHA_VERIFICATION_FAILED：请完成人机验证' })
    if (scenario.loginFail) return json(res, 401, { code: 401, message: '账号或密码错误' })
    seq += 1
    return json(res, 200, { data: { access_token: `tok-login-${seq}`, refresh_token: `ref-login-${seq}`, expires_in: 3600, user: { id: 'u1' } } })
  }
  if (path === '/api/v1/auth/refresh' && req.method === 'POST') {
    if (scenario.refreshFail) return json(res, 401, { message: 'invalid refresh token' })
    seq += 1
    return json(res, 200, { data: { access_token: `tok-refresh-${seq}`, refresh_token: `ref-refresh-${seq}`, expires_in: 3600 } })
  }
  if (path === '/api/v1/user/profile') {
    if (!token.startsWith('tok-') && !token.startsWith('browser-')) return json(res, 401, { message: 'unauthorized' })
    // 会话校验要求 data.id 与数值 balance（provider-session.js 的口径）
    return json(res, 200, { data: { id: 'u1', username: 'tester', balance: 123.45 } })
  }
  // one-api / new-api
  if (path === '/api/user/login' && req.method === 'POST') {
    seq += 1
    return json(res, 200, { success: true, data: { token: `tok-one-${seq}`, id: '1' } })
  }
  if (path === '/api/user/token') {
    return json(res, 200, { success: true, data: 'long-lived-token-ok' })
  }
  if (path === '/api/user/self') {
    if (!token) return json(res, 401, { success: false, message: 'unauthorized' })
    return json(res, 200, { success: true, data: { id: '1', username: 'tester' } })
  }
  json(res, 404, { message: 'not found' })
})

await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const port = server.address().port
const baseUrl = `http://127.0.0.1:${port}/v1`

// ── 隔离的库目录（绝不碰 ~/.manage-api）
const home = mkdtempSync(join(tmpdir(), 'ma-chain-'))
process.env.MANAGE_API_HOME = home
process.env.MANAGE_API_BROWSER_HOME = join(home, 'no-browser') // 默认读不到浏览器

const store = await import(join(root, 'core/store/store.js'))
const { runRenewChain } = await import(join(root, 'core/browser/renew-chain.js'))
const inv = await import(join(root, 'core/model/inventory.js'))

async function seed(extra) {
  const encrypted = {
    adminToken: extra.adminToken === undefined ? null : await store.encryptSecret(extra.adminToken),
    loginCred: extra.loginCred === undefined ? null : await store.encryptSecret(JSON.stringify(extra.loginCred)),
    refreshTokenEnc: extra.refreshToken === undefined ? null : await store.encryptSecret(extra.refreshToken),
  }
  const provider = {
    id: extra.id,
    name: extra.name || extra.id,
    baseUrl,
    siteUrl: `http://127.0.0.1:${port}`,
    kind: extra.kind || 'sub2api',
    kindSource: 'manual',
    adminTokenSource: extra.adminTokenSource || 'login',
    adminToken: encrypted.adminToken,
    adminTokenTail: extra.adminToken ? String(extra.adminToken).slice(-6) : null,
    adminTokenExpiresAt: extra.expiresAt || null,
    adminUserId: extra.adminUserId || 'u1',
    loginCred: encrypted.loginCred,
    refreshTokenEnc: encrypted.refreshTokenEnc,
    tokenStatus: 'ok',
    tokenRenewError: extra.tokenRenewError || null,
    tokenCaptchaAt: extra.tokenCaptchaAt || null,
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  }
  await store.mutate((db) => {
    db.providers = (db.providers || []).filter((p) => p.id !== provider.id)
    db.providers.push(provider)
  })
  return provider
}

const view = async (id) => inv.publicProvider((await store.readDb()).providers.find((p) => p.id === id))
const raw = async (id) => (await store.readDb()).providers.find((p) => p.id === id)

console.log('续期链（用尽一切办法自动续）')

// ── 1. 账号登录成功
{
  scenario.captcha = false
  scenario.refreshFail = true
  await seed({ id: 'p-login', name: '登录站', loginCred: { user: 'a', password: 'b' }, adminToken: 'old-token', expiresAt: new Date(Date.now() + 3600_000).toISOString() })
  const result = await runRenewChain('p-login', { reason: 'test' })
  if (result.ok && result.method === 'login') ok('账号登录成功 → 顺延（method=login）', JSON.stringify(result.steps))
  else bad('账号登录', JSON.stringify(result))
  const p = await raw('p-login')
  if (p.tokenRenewError === null && p.renewChain && p.renewChain.final === 'renewed') ok('成功后清空 tokenRenewError 并落 renewChain')
  else bad('成功落库', JSON.stringify({ err: p.tokenRenewError, chain: p.renewChain }))
}

// ── 2. refresh 成功
{
  scenario.refreshFail = false
  await seed({ id: 'p-refresh', name: '刷新站', adminTokenSource: 'session', refreshToken: 'ref-ok', adminToken: 'old-token', expiresAt: new Date(Date.now() + 3600_000).toISOString() })
  const result = await runRenewChain('p-refresh', { reason: 'test' })
  if (result.ok && result.method === 'refresh') ok('refresh 成功 → 顺延（method=refresh）', JSON.stringify(result.steps))
  else bad('refresh', JSON.stringify(result))
}

// ── 3. 重读浏览器登录态（注入假 Chrome：读到更新的令牌）
{
  scenario.refreshFail = true
  await seed({ id: 'p-browser', name: '浏览器站', adminTokenSource: 'session', adminToken: 'stale-token', expiresAt: new Date(Date.now() + 600_000).toISOString() })
  const result = await runRenewChain('p-browser', {
    reason: 'test',
    browserSession: () => ({ found: true, source: 'Chrome', tokens: { accessToken: `browser-new-${port}`, refreshToken: 'browser-ref' } }),
  })
  if (result.ok && result.method === 'browser') ok('Chrome 读到更新的令牌 → 导入顺延（method=browser）', JSON.stringify(result.steps))
  else bad('浏览器更新', JSON.stringify(result))
  // 读到的是同一份：不算更新，不能覆盖
  await seed({ id: 'p-browser-same', name: '同令牌站', adminTokenSource: 'session', adminToken: `browser-same-${port}`, expiresAt: new Date(Date.now() + 600_000).toISOString() })
  const same = await runRenewChain('p-browser-same', {
    reason: 'test',
    browserSession: () => ({ found: true, source: 'Chrome', tokens: { accessToken: `browser-same-${port}` } }),
  })
  const stillOld = await raw('p-browser-same')
  if (!same.ok && stillOld.adminTokenExpiresAt) ok('浏览器里还是同一份 → 不导入、不覆盖（nothing-new）')
  else bad('同令牌不覆盖', JSON.stringify({ ok: same.ok, exp: stillOld.adminTokenExpiresAt }))
}

// ── 3.5 临期（pre-expiry）：preExpiry 四态必须由链自己写准
{
  // a) refresh 成功 → refreshed
  scenario.refreshFail = false
  await seed({ id: 'p-pre-refresh', name: '临期刷新站', adminTokenSource: 'session', refreshToken: 'ref-ok', adminToken: 'old', expiresAt: new Date(Date.now() + 3 * 3600_000).toISOString() })
  const r1 = await runRenewChain('p-pre-refresh', { reason: 'pre-expiry' })
  const p1 = await raw('p-pre-refresh')
  if (r1.ok && p1.preExpiry && p1.preExpiry.phase === 'refreshed') ok('临期 + refresh 成功 → preExpiry=refreshed（到期顺延）')
  else bad('preExpiry refreshed', JSON.stringify({ ok: r1.ok, pre: p1.preExpiry }))

  // b) 只读得到同一份 → nothing-new，且绝不覆盖现有令牌
  scenario.refreshFail = true
  await seed({ id: 'p-pre-same', name: '临期同令牌站', adminTokenSource: 'session', adminToken: `same-${port}`, expiresAt: new Date(Date.now() + 2 * 3600_000).toISOString() })
  const beforeSame = await raw('p-pre-same')
  const r2 = await runRenewChain('p-pre-same', { reason: 'pre-expiry', browserSession: () => ({ found: true, source: 'Chrome', tokens: { accessToken: `same-${port}` } }) })
  const afterSame = await raw('p-pre-same')
  if (!r2.ok && afterSame.preExpiry && afterSame.preExpiry.phase === 'nothing-new') ok('临期 + 浏览器里还是同一份 → preExpiry=nothing-new')
  else bad('preExpiry nothing-new', JSON.stringify({ ok: r2.ok, pre: afterSame.preExpiry }))
  if (JSON.stringify(beforeSame.adminToken) === JSON.stringify(afterSame.adminToken) && beforeSame.adminTokenExpiresAt === afterSame.adminTokenExpiresAt) {
    ok('nothing-new 时不覆盖令牌与到期时间')
  } else bad('nothing-new 覆盖', '令牌/到期被改写')

  // c) 浏览器里读到更新的 → browser-updated
  const r3 = await runRenewChain('p-pre-same', { reason: 'pre-expiry', browserSession: () => ({ found: true, source: 'Chrome', tokens: { accessToken: `browser-fresh-${port}` } }) })
  const afterUpd = await raw('p-pre-same')
  if (r3.ok && r3.method === 'browser' && afterUpd.preExpiry && afterUpd.preExpiry.phase === 'browser-updated') {
    ok('临期 + 浏览器读到更新 → 导入并 preExpiry=browser-updated', JSON.stringify(r3.browser))
  } else bad('preExpiry browser-updated', JSON.stringify({ method: r3.method, pre: afterUpd.preExpiry }))
}

// ── 4. one-api/new-api 生成长期令牌
{
  await seed({ id: 'p-long', name: '长期令牌站', kind: 'new-api', adminTokenSource: 'login', adminToken: 'one-api-token', adminUserId: '1', expiresAt: new Date(Date.now() + 3600_000).toISOString() })
  const result = await runRenewChain('p-long', { reason: 'test' })
  if (result.ok && result.method === 'long-lived') ok('one-api/new-api 生成长期令牌 → 顺延（method=long-lived）', JSON.stringify(result.steps))
  else bad('长期令牌', JSON.stringify(result))
  const p = await raw('p-long')
  if (p.adminTokenSource === 'long-lived') ok('长期令牌写入 adminTokenSource=long-lived')
  else bad('长期令牌落库', String(p.adminTokenSource))
}

// ── 5. 全链失败（验证码）→ manual + 验证码历史
{
  scenario.captcha = true
  scenario.refreshFail = true
  await seed({
    id: 'p-captcha', name: '验证码站', loginCred: { user: 'a', password: 'b' },
    adminToken: 'keep-me', expiresAt: new Date(Date.now() + 7200_000).toISOString(),
  })
  const before = await raw('p-captcha')
  const result = await runRenewChain('p-captcha', { reason: 'test' })
  const after = await raw('p-captcha')
  if (!result.ok && result.final === 'failed') ok('全链失败 → final=failed，每步都留结果', JSON.stringify(result.steps.map((s) => `${s.name}:${s.ok}`)))
  else bad('全链失败', JSON.stringify(result))
  if (JSON.stringify(before.adminToken) === JSON.stringify(after.adminToken) && before.adminTokenExpiresAt === after.adminTokenExpiresAt) {
    ok('全链失败不覆盖现有令牌（到期时间也没动）')
  } else bad('失败覆盖令牌', '令牌/到期被改写')
  if (after.tokenCaptchaAt) ok('验证码历史落库（tokenCaptchaAt）')
  else bad('验证码历史', '没记 tokenCaptchaAt')
  const v = await view('p-captcha')
  if (v.longTerm.tier === 'manual' && v.longTerm.rootCause && v.longTerm.rootCause.code === 'captcha-login') {
    ok('判档 → 需手动 + 根因 captcha-login', v.longTerm.rootCause.text)
  } else bad('验证码站判档', JSON.stringify(v.longTerm))
  if (!JSON.stringify(v).includes('keep-me')) ok('publicProvider 不泄漏令牌原文')
  else bad('泄漏令牌', 'publicProvider 里出现了令牌')
  if (v.renewChain && Array.isArray(v.renewChain.steps) && v.renewChain.steps.length >= 2) {
    ok('state 暴露 renewChain 每步结果（面板据此显示 ✓/✗）')
  } else bad('renewChain 暴露', JSON.stringify(v.renewChain))
}

// ── 锁：链、只测 refresh、自动重登必须看得见彼此（旋转令牌只能消费一次）
{
  const { readFile } = await import('node:fs/promises')
  const invSrc = await readFile(join(root, 'core/model/inventory.js'), 'utf8')
  const chainSrc = await readFile(join(root, 'core/browser/renew-chain.js'), 'utf8')
  if (/export function isRenewBusy/.test(invSrc) && /renewals\.has\(providerId\) \|\| tokenProbes\.has\(providerId\)/.test(invSrc)) {
    ok('isRenewBusy 同时看 renewals 与 tokenProbes（共用一组锁）')
  } else bad('锁查询', 'isRenewBusy 没有同时看两把锁')
  if (/isRenewBusy\(providerId\)/.test(chainSrc) && /final: 'busy'/.test(chainSrc)) {
    ok('续期链开跑前检查锁，忙则让路（不抢 refresh_token）')
  } else bad('链让路', '没有检查 isRenewBusy')
}

// ── 收尾
server.close()
rmSync(home, { recursive: true, force: true })

console.log('')
if (fail) {
  console.log(`${fail} 项失败`)
  process.exit(1)
}
console.log(`✓ 全部通过（${pass} 项）`)
