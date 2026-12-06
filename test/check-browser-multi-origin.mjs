/**
 * 多 origin 令牌选择的自检（北辰实证 bug）。
 *
 * 实证：Chrome localStorage 里同一站有两份——`api.beichenapi.com`（baseUrl 那个子域，
 * token_expires_at=2026-11-06 已过期，校验 401）与 `beichenapi.com`（根域，12-08 仍有效，
 * 还带 refresh_token）。老实现只按 providerOrigin 取第一份 → 抓到过期那份报 401。
 *
 * 这里钉住：收集所有同站 origin；按「未过期最新 → 无到期时间 → 已过期」排序后逐个只读校验，
 * 第一个 2xx 胜出；胜出那份的 refresh 一并带走；全失败才报错且不覆盖现有令牌。
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
let pass = 0
let fail = 0
const ok = (label, extra) => { pass += 1; console.log(`  ✓ ${label}${extra ? ` — ${extra}` : ''}`) }
const bad = (label, detail) => { fail += 1; console.log(`  ✗ ${label} — ${detail}`) }

const { createServer } = await import('node:http')
const station = createServer(async (req, res) => {
  for await (const _ of req) { /* 读掉 body */ }
  const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
  if (req.url.startsWith('/api/v1/user/profile')) return json(200, { data: { id: 'u1', balance: 10 } })
  if (req.url.startsWith('/api/v1/auth/refresh')) return json(401, { message: 'invalid refresh token' })
  json(404, { message: 'not found' })
})
await new Promise((resolve) => station.listen(0, '127.0.0.1', resolve))
const stationPort = station.address().port

const home = mkdtempSync(join(tmpdir(), 'ma-multi-'))
process.env.MANAGE_API_HOME = home
process.env.MANAGE_API_BROWSER_HOME = join(home, 'no-browser')

const store = await import(join(root, 'core/store/store.js'))
const chrome = await import(join(root, 'core/browser/chrome-local-storage.js'))
const pick = await import(join(root, 'core/browser/browser-token-select.js'))
const cap = await import(join(root, 'core/browser/capture-login.js'))
const inv = await import(join(root, 'core/model/inventory.js'))

const provider = {
  id: 'bc',
  name: '北辰',
  baseUrl: 'https://api.beichenapi.com/v1',
  siteUrl: 'https://api.beichenapi.com',
  kind: 'sub2api',
}

/** 造一份「Chrome 里读到的条目」：两个 origin 各一份 */
function entries({ apiExpires, rootExpires, apiToken = 'tok-api', rootToken = 'tok-root' }) {
  return [
    { origin: 'https://api.beichenapi.com', key: 'access_token', value: apiToken },
    { origin: 'https://api.beichenapi.com', key: 'refresh_token', value: 'ref-api' },
    { origin: 'https://api.beichenapi.com', key: 'token_expires_at', value: apiExpires },
    { origin: 'https://beichenapi.com', key: 'access_token', value: rootToken },
    { origin: 'https://beichenapi.com', key: 'refresh_token', value: 'ref-root' },
    { origin: 'https://beichenapi.com', key: 'token_expires_at', value: rootExpires },
  ]
}

console.log('多 origin 令牌选择（北辰双份登录态）')

// 1. 收集：两份都拿到，且顺序是「有效那份在前」
{
  const dir = join(home, 'chrome-a')
  const map = new Map([[dir, entries({ apiExpires: '2026-11-06T00:00:00Z', rootExpires: '2026-12-08T00:00:00Z' })]])
  const all = chrome.findAllProviderTokens(provider, { dirs: [dir], entriesByDir: map })
  if (all.length === 2) ok('同一站的两个 origin 都被收集到（api 子域 + 根域）', all.map((c) => c.origin).join('、'))
  else bad('多 origin 收集', JSON.stringify(all.map((c) => c.origin)))
  const sorted = pick.sortCandidates(all, Date.parse('2026-12-06T00:00:00Z'))
  if (sorted[0].origin === 'beichenapi.com' && sorted[1].origin === 'api.beichenapi.com') {
    ok('排序：未过期且更新的根域在前，过期的 api 子域在后')
  } else bad('排序', sorted.map((s) => `${s.origin}@${s.expiresAt}`).join(' | '))
}

// 2. 逐个校验：过期那份 401、根域 200 → 选根域，且带 refresh
{
  const dir = join(home, 'chrome-b')
  const map = new Map([[dir, entries({ apiExpires: '2026-11-06T00:00:00Z', rootExpires: '2026-12-08T00:00:00Z' })]])
  const verified = []
  const picked = await pick.selectUsableSession(provider, {
    dirs: [dir],
    entriesByDir: map,
    now: Date.parse('2026-12-06T00:00:00Z'),
    verify: (p, tokens) => {
      verified.push(tokens.accessToken)
      return tokens.accessToken === 'tok-root' ? 'found-valid' : 'found-invalid'
    },
  })
  if (picked.usable && picked.origin === 'beichenapi.com' && picked.tokens.accessToken === 'tok-root') {
    ok('无效的那份被跳过，选中有 2xx 的根域令牌')
  } else bad('校验选择', JSON.stringify({ usable: picked.usable, origin: picked.origin }))
  if (picked.session && picked.session.access_token === 'tok-root' && picked.session.refresh_token === 'ref-root') {
    ok('胜出那份的 refresh_token 一起带走（链才能轮换）')
  } else bad('refresh 一并导入', JSON.stringify(picked.session))
  // 第一份就 2xx → 立刻停止（不会为了「都验一遍」去打多余请求）
  if (verified.length === 1 && verified[0] === 'tok-root') ok('校验到第一份有效就停（不打多余请求）')
  else bad('校验次数', JSON.stringify(verified))
}

// 3. 两份都有效 → 选 expires_at 更新的
{
  const dir = join(home, 'chrome-c')
  const map = new Map([[dir, entries({ apiExpires: '2026-12-07T00:00:00Z', rootExpires: '2026-12-20T00:00:00Z' })]])
  const picked = await pick.selectUsableSession(provider, {
    dirs: [dir],
    entriesByDir: map,
    now: Date.parse('2026-12-06T00:00:00Z'),
    verify: () => 'found-valid',
  })
  if (picked.usable && picked.origin === 'beichenapi.com' && picked.expiresAt === '2026-12-20T00:00:00Z') {
    ok('两份都有效 → 选到期时间更新的那份')
  } else bad('都有效时选择', JSON.stringify({ origin: picked.origin, exp: picked.expiresAt }))
}

// 4. 两份都过期/都失败 → 报错列 origin，且不覆盖现有令牌
{
  const dir = join(home, 'chrome-d')
  const map = new Map([[dir, entries({ apiExpires: '2026-11-06T00:00:00Z', rootExpires: '2026-11-20T00:00:00Z' })]])
  const picked = await pick.selectUsableSession(provider, {
    dirs: [dir],
    entriesByDir: map,
    now: Date.parse('2026-12-06T00:00:00Z'),
    verify: () => 'found-invalid',
  })
  if (!picked.usable && !picked.unverified && /找到 2 份令牌，均校验失败/.test(picked.message || '') && picked.message.includes('beichenapi.com')) {
    ok('全部失效 → 报「找到 2 份令牌均校验失败」并列出 origin（不打印令牌）')
  } else bad('全失败报错', JSON.stringify(picked))
  if (!JSON.stringify(picked).includes('tok-api') && !JSON.stringify(picked).includes('tok-root')) ok('报错信息里不含令牌原文')
  else bad('报错泄漏令牌', JSON.stringify(picked).slice(0, 200))
}

// 5. 全部超时 → 不算可用，也不当成「失效」（提示稍后重试）
{
  const dir = join(home, 'chrome-e')
  const map = new Map([[dir, entries({ apiExpires: '2026-12-08T00:00:00Z', rootExpires: '2026-12-08T00:00:00Z' })]])
  const picked = await pick.selectUsableSession(provider, {
    dirs: [dir],
    entriesByDir: map,
    now: Date.parse('2026-12-06T00:00:00Z'),
    verify: () => 'unknown',
  })
  if (!picked.usable && picked.unverified && /超时/.test(picked.message || '')) ok('全部超时 → 标 unverified、不导入（稍后重试）')
  else bad('全部超时', JSON.stringify(picked))
}

// 6. 端到端：capture-login 用多 origin 选择，把根域那份（含 refresh）导进来
{
  const expires = new Date(Date.now() + 2 * 3600_000).toISOString()
  await store.mutate((db) => {
    db.providers = [{
      id: 'bc2', name: '北辰', baseUrl: `http://localhost:${stationPort}/v1`, siteUrl: `http://localhost:${stationPort}`,
      kind: 'sub2api', kindSource: 'manual', adminTokenSource: 'session',
      adminToken: null, adminTokenTail: 'stale', adminTokenExpiresAt: expires, tokenStatus: 'ok',
      createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
    }]
  })
  const dir = join(home, 'chrome-f')
  // 根域（localhost:port）有效、api 子域（api.localhost）过期——与北辰同构
  const map = new Map([[dir, [
    { origin: 'http://api.localhost', key: 'access_token', value: 'tok-api' },
    { origin: 'http://api.localhost', key: 'refresh_token', value: 'ref-api' },
    { origin: 'http://api.localhost', key: 'token_expires_at', value: '2026-11-06T00:00:00Z' },
    { origin: `http://localhost:${stationPort}`, key: 'access_token', value: 'tok-root' },
    { origin: `http://localhost:${stationPort}`, key: 'refresh_token', value: 'ref-root' },
    { origin: `http://localhost:${stationPort}`, key: 'token_expires_at', value: new Date(Date.now() + 2 * 86400_000).toISOString() },
  ]]])
  // 用注入 verify 避开真实网络；导入后的校验由 mock 端点兜住（这里只验选择与导入）
  const result = await cap.captureLogin('bc2', {
    open: false, intervalMs: 5, timeoutMs: 300,
    entriesByDir: map,
    verify: () => 'found-valid',
    sameToken: async () => false,
  })
  const p = await store.readDb().then((db) => db.providers.find((x) => x.id === 'bc2'))
  const access = await inv.revealAdminToken('bc2')
  if (result.phase === 'captured' && access === 'tok-root') ok('capture-login 也认多 origin：导进来的是根域那份', String(result.phase))
  else bad('capture 多 origin', JSON.stringify({ phase: result.phase, access }))
  if (p && p.adminTokenTail === 'k-root') ok('库里写入的是根域令牌（api 子域那份没被选中）')
  else bad('落库令牌', String(p && p.adminTokenTail))
}

station.close()
rmSync(home, { recursive: true, force: true })
console.log('')
if (fail) {
  console.log(`${fail} 项失败`)
  process.exit(1)
}
console.log(`✓ 全部通过（${pass} 项）`)