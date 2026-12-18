/**
 * 登录合并 + 登录后余额立刻刷新 + 续期格样式分层 的自检。
 *
 * 1. 后端：POST /api/providers/:id/login 返回的 state 里余额已经是新值（登录成功顺手读余额并等它写库）。
 * 2. 弹窗只有一个主按钮「登录并续期」：直连失败自动降级到后台浏览器，旧的「自动登录」「用浏览器手动登录」已合并。
 * 3. 站点卡「自动续期」格：功能名 / 到期时间 / 续期按钮三层样式分开（标题加粗、到期胶囊、按钮有边框和主色）。
 *
 * 用法：node test/check-login-unified.mjs
 */
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href)

let failed = 0
const ok = (cond, label, extra) => {
  if (cond) console.log(`  ✓ ${label}`)
  else { failed += 1; console.error(`  ✗ ${label}${extra ? `  ← ${extra}` : ''}`) }
}

console.log('[1] 静态：登录弹窗只剩一个主按钮 + 续期格样式分层')
{
  const html = await readFile(join(ROOT, 'web/index.html'), 'utf8')
  const app = await readFile(join(ROOT, 'web/app.js'), 'utf8')
  const css = await readFile(join(ROOT, 'web/style.css'), 'utf8')
  const block = html.slice(html.indexOf('id="form-login"'), html.indexOf('id="token-advanced"'))
  ok(block.includes('登录并续期'), '主按钮文案是「登录并续期」')
  ok(!block.includes('data-act="browser-login"'), '不再有独立的「自动登录」按钮')
  ok(!block.includes('data-act="capture-login"'), '不再有「用浏览器手动登录」按钮')
  ok(block.includes('data-act="cancel-browser-login"'), '取消后台登录按钮保留（运行中才显示）')
  ok(block.includes('粘贴令牌导入'), '粘贴令牌导入入口保留')
  ok(app.includes('async function runUnifiedLogin('), '统一入口 runUnifiedLogin 存在')
  const fn = app.slice(app.indexOf('async function runUnifiedLogin('), app.indexOf('async function runUnifiedLogin(') + 5200)
  ok(fn.includes("api('POST', `/api/providers/${providerId}/login`"), '先走账号密码直连')
  ok(fn.includes('await runBrowserLogin(providerId, button, { fallbackNote })'), '直连失败自动改用后台浏览器')
  ok(app.includes('function renewalTile('), '站点卡续期格仍在')
  const tile = app.slice(app.indexOf('function renewalTile('), app.indexOf('function renewalTile(') + 2600)
  ok(tile.includes('renewal-title') && tile.includes('renewal-when') && tile.includes('renewal-btn'), '续期格三层各有 class')
  ok(!tile.includes('renewal-actions') && !tile.includes('renewal-line'), '续期按钮不再单开一排（和状态同一行）')
  const mainRow = tile.slice(tile.indexOf('const refreshDead'))
  ok(mainRow.indexOf('renewal-when') > 0 && mainRow.indexOf('renewal-when') < mainRow.indexOf('renewal-btn'), '「续期」按钮排在到期时间之后')
  ok(/\.prov-tiles > \.renewal-tile \{[^}]*flex-direction: row/.test(css), '续期格改成单行横向布局（选择器压过 .prov-tiles > div）')
  ok(/\.renewal-btn \{[^}]*margin-left: auto/.test(css), '「续期」按钮靠右对齐')
  ok(/\.renewal-btn \{[^}]*color: var\(--accent\)/.test(css), '「续期」按钮用主色文字（一眼看出能点）')
  const btnRule = (css.match(/\.renewal-btn \{[^}]*\}/) || [''])[0]
  ok(/border: 0/.test(btnRule) && !/999px/.test(btnRule), '「续期」按钮是文字按钮，不再是胶囊也不是边框按钮')
  ok(tile.includes('renewal-btn-arrow'), '「续期」按钮带 › 箭头，看起来像入口')
  ok(app.includes("title: '自动续期（可能要验证码）'"), '能自续但重登要过验证码的站不再写「不能持久续期」')
  ok(app.includes('自动续期·需验证码'), '站点卡同口径显示「自动续期·需验证码」')
  ok(!app.includes('title: \'不能持久续期\''), '旧的「不能持久续期」误导文案已移除')
}

console.log('[1b] 刷新令牌已失效但访问令牌仍有效：续期弹窗与站点卡都要明确标注')
{
  const app = await readFile(join(ROOT, 'web/app.js'), 'utf8')
  const css = await readFile(join(ROOT, 'web/style.css'), 'utf8')
  const grab = (name) => {
    const m = new RegExp('function ' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\}').exec(app)
    return m ? m[0] : ''
  }
  const parts = ['fmtDateTime', 'tokenExpiryInfo', 'timeLeftText', 'longTermTier', 'renewalGuide'].map(grab)
  ok(parts.every(Boolean), '续期判定相关函数都取得到')
  const vm = await import('node:vm')
  const sandbox = {
    fmtDateTime: (v) => { const d = new Date(v); const p = (n) => String(n).padStart(2, '0'); return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}` },
    t: (s) => s,
  }
  vm.createContext(sandbox)
  vm.runInContext(parts.filter(Boolean).join('\n'), sandbox)
  const inTwoHours = new Date(Date.now() + 2 * 3600_000).toISOString()
  const p = {
    hasAdminToken: true, hasRefreshToken: true, hasLoginCred: true, tokenStatus: 'ok',
    adminTokenExpiresAt: inTwoHours, tokenRenewError: 'Key 无效或无权限（HTTP 401）：invalid refresh token',
    captchaKind: 'image', longTerm: { tier4: 'assisted' }, longTermProbe: { evidence: { refresh: 'ok' } },
    adminTokenSource: 'session', tokenRenewMethod: 'refresh', tokenRenewedAt: new Date().toISOString(),
  }
  const guide = sandbox.renewalGuide(p)
  ok(guide.title === '刷新令牌已失效', `访问令牌仍有效时标题是「刷新令牌已失效」（实际 ${guide.title}）`)
  ok(guide.tone === 'warn', `黄色警告而不是红色失败（实际 ${guide.tone}）`)
  ok(guide.why.includes('刷新令牌已被站点拒绝') && guide.why.includes('访问令牌还能用到'), '说明写清刷新令牌被拒 + 访问令牌还能用到何时')
  ok(guide.primary && guide.primary.act === 'open-login' && guide.primary.label === '登录并续期', '主操作是重新登录')
  const expired = sandbox.renewalGuide({ ...p, adminTokenExpiresAt: new Date(Date.now() - 3600_000).toISOString() })
  ok(expired.title === '续期已失败' && expired.tone === 'bad', '访问令牌也过期后回到红色「续期已失败」')
  ok(app.includes("guide.title === '刷新令牌已失效' ? t('刷新已失效')"), '站点卡同口径显示「刷新已失效」')
  ok(app.includes("refreshDead ? ' is-dead' : ''"), '站点卡到期胶囊在刷新失效时标红')
  ok(/\.renewal-tile \.renewal-when\.is-dead \{[^}]*var\(--danger\)/.test(css), '到期胶囊 is-dead 用红色')
  ok(app.includes('function refreshTokenStateText('), '续期弹窗有刷新令牌状态一行')
  ok(app.includes('<span class="lt-k">刷新令牌</span>'), '弹窗事实区新增「刷新令牌」')
  ok(app.includes("return '已失效（站点拒绝）'"), '刷新被拒时如实写「已失效（站点拒绝）」')
  ok(app.includes('有效 · 上次刷新'), '有效时只写上次刷新时间（不编造到期时间）')
}

console.log('[2] 后端：登录成功返回的 state 直接带新余额')
const home = await mkdtemp(join(tmpdir(), 'mapi-login-unified-'))
const checked = await realpath(home)
process.env.MANAGE_API_HOME = home
const inv = await load('core/model/inventory.js')
const { createAppServer } = await load('daemon/server.js')

const station = createServer((req, res) => {
  const json = (status, body) => { res.writeHead(status, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(body)) }
  if (req.url.startsWith('/api/v1/auth/login')) {
    return json(200, { data: { access_token: 'unified-token-xyz', refresh_token: 'unified-refresh-xyz', expires_in: 3600, user: { id: 7 } } })
  }
  if (req.url.startsWith('/api/v1/user/profile')) {
    return json(200, { data: { id: 7, username: 'tester', balance: 42.5, currency: 'USD' } })
  }
  if (req.url.startsWith('/api/v1/auth/refresh')) return json(401, { message: 'invalid refresh token' })
  return json(404, { message: 'not found' })
})
const app = createAppServer()
let exit = 1
try {
  await new Promise((r) => station.listen(0, '127.0.0.1', r))
  await new Promise((r) => app.listen(0, '127.0.0.1', r))
  const origin = `http://127.0.0.1:${station.address().port}`
  const provider = await inv.createProvider({
    name: '登录余额站', kind: 'sub2api', baseUrl: `${origin}/v1`, siteUrl: origin,
  })
  await inv.updateProvider(provider.id, { quotaRemaining: 1.5, adminToken: 'old-token', adminTokenExpiresAt: null })
  const apiBase = `http://127.0.0.1:${app.address().port}`
  const res = await fetch(`${apiBase}/api/providers/${provider.id}/login`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ user: 'tester@example.com', password: 'Fake-Pass-123' }),
  })
  const body = await res.json()
  ok(res.status === 200, `POST /login 返回 200（实际 ${res.status}）`, JSON.stringify(body).slice(0, 160))
  const saved = (body.providers || []).find((p) => p.id === provider.id) || {}
  ok(saved.quotaRemaining === 42.5, `返回的 state 里余额已是新值 42.5（实际 ${saved.quotaRemaining}）`)
  ok(typeof saved.quotaUpdatedAt === 'string' && saved.quotaUpdatedAt.length > 0, 'quotaUpdatedAt 已刷新')
  ok(saved.tokenStatus === 'ok', `tokenStatus = ok（实际 ${saved.tokenStatus}）`)
  ok(!('loginCred' in saved) && saved.hasLoginCred === true, '密码密文不外露，只给 hasLoginCred')
  // 落盘也已经是新余额：刷新页面读 /api/state 拿到的是同一份
  const state = await (await fetch(`${apiBase}/api/state`)).json()
  const fromState = (state.providers || []).find((p) => p.id === provider.id) || {}
  ok(fromState.quotaRemaining === 42.5, '随后 /api/state 的余额同样是 42.5（已写库）')
  exit = failed === 0 ? 0 : 1
  console.log(exit === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
} catch (error) {
  console.error('✗ 中断：', error?.stack || error)
} finally {
  app.closeAllConnections?.()
  station.closeAllConnections?.()
  await Promise.all([new Promise((r) => app.close(r)), new Promise((r) => station.close(r))])
  if (await realpath(home) !== checked || !checked.startsWith(await realpath(tmpdir()) + '/mapi-login-unified-')) throw new Error('unexpected cleanup path')
  // 登录后还有后台采集在写库：等它收尾再删，避免 ENOTEMPTY
  await new Promise((r) => setTimeout(r, 600))
  await rm(home, { recursive: true, maxRetries: 5, retryDelay: 200 })
}
process.exit(exit)
