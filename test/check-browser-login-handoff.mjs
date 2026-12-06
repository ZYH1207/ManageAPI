/**
 * 真机端到端：后台浏览器登录 → 交人验证 → 自动捡回令牌。
 *
 * 为什么必须有这个脚本：用户实测报的两个 bug 只有真实 Chrome 才验得出来，unit/stub 全抓不到。
 *
 *   1. 交接窗口时后端原本「关掉隐藏实例 → 重新起一个可见实例」，于是窗口一闪、又弹一个，
 *      重开的实例表单还没渲染就填不上，用户只能手输密码。现在改成「就地解隐藏」：
 *      CDP setWindowBounds 把窗口从屏幕外挪回屏幕内 + bringToFront，**不关实例不重开**。
 *      证据：交接前后 `ps` 里带同一个 --user-data-dir 的 Chrome 主进程 pid 必须相同。
 *   2. 成功后记录里还残留失败现场（debugShot/debugUrl/debugText 写着「请先完成人机检验」）。已改。
 *
 * 跑法（默认不在 npm test 里跑，必须显式开启）：
 *
 *   MANAGE_API_E2E_BROWSER=1 node test/check-browser-login-handoff.mjs
 *
 * 没 Chrome 或 CDP 连不上 → 打印 E2E=SKIP:<原因> 并 exit 0，绝不假装通过。
 *
 * 全程只碰临时 MANAGE_API_HOME 与临时 profile，收尾必杀进程、删目录。
 */
import { createServer } from 'node:http'
import { execFile } from 'node:child_process'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const ENABLED = process.env.MANAGE_API_E2E_BROWSER === '1'

let pass = 0
let fail = 0
const reasons = []
const okv = (label, good, detail = '') => {
  if (good) {
    pass += 1
    console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`)
  } else {
    fail += 1
    reasons.push(label)
    console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
  }
}
const say = (line) => console.log(line)

function skip(why) {
  console.log(`E2E=SKIP:${why}`)
  process.exit(0)
}

if (!ENABLED) skip('need MANAGE_API_E2E_BROWSER=1 to run the real-browser end-to-end')

const cdpMod = await import(join(root, 'core/browser/chrome-cdp.js'))
const reaper = await import(join(root, 'core/browser/chrome-reaper.js'))

const chromePath = cdpMod.findChromePath({})
if (!chromePath) skip('no Chrome/Chromium installed (set settings.chromePath)')

// ── 1. 假站：一个能走完「填表 → 验证码 → 人过验证 → 出现令牌」的登录页 ────────
const TOKEN_TAG = `e2e${Date.now().toString(36)}`
// 必须造 JWT 形状（eyJ…）：core/browser/browser-login.js 的 pickWideTokens 只在
// 「值是 JWT」或「值是一整块 JSON」时才认，随便一串字符串会被无视（第一版就栽在这）。
const ACCESS_TOKEN = `eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ${TOKEN_TAG}In0.sig${TOKEN_TAG}`
const REFRESH_TOKEN = `eyJhbGciOiJIUzI1NiJ9.eyJ0eXAiOiJyZWZyZXNoIn0.sig${TOKEN_TAG}`
const EMAIL = 'e2e@example.com'
const PASSWORD = 'e2e-password-not-a-real-secret'

const PAGE = `<!doctype html><html lang="zh"><head><meta charset="utf-8"><title>E2E 登录</title>
<style>body{font-family:sans-serif;padding:24px}input,button{display:block;margin:8px 0;font-size:14px}</style>
</head><body>
<h1>登录</h1>
<img id="cap" src="/api/captcha.png" alt="图形验证码" width="120" height="40">
<form id="f">
  <input type="email" name="email" autocomplete="off">
  <input type="password" name="password" autocomplete="off">
  <input type="hidden" name="cf-turnstile-response" value="">
  <button type="submit">登录</button>
</form>
<p id="msg"></p>
<script>
  // 交人手动的入口：把「验证码」填掉，并稍后把令牌写进 localStorage
  // （真实站点是这个流程的浏览器版；这里用脚本模拟用户过完验证后的结果）
  window.__passCaptcha = function () {
    document.querySelector('[name="cf-turnstile-response"]').value = 'e2e-verified-0000000000000000';
    setTimeout(function () {
      localStorage.setItem('auth_token', '${ACCESS_TOKEN}');
      localStorage.setItem('refresh_token', '${REFRESH_TOKEN}');
      localStorage.setItem('token_expires_at', String(Date.now() + 3600 * 1000));
    }, 1500);
    return 'passed';
  };
  window.__passCount = 0;
  document.getElementById('f').addEventListener('submit', function (event) {
    event.preventDefault();
    document.getElementById('msg').textContent = '请先完成人机检验';
  });
</script>
</body></html>`

// 1x1 透明 png
const PNG_1X1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
)

const server = createServer(async (req, res) => {
  const url = String(req.url || '/')
  const json = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  if (url === '/login' || url.startsWith('/login?')) {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
    res.end(PAGE)
    return
  }
  if (url.startsWith('/api/captcha.png')) {
    res.writeHead(200, { 'Content-Type': 'image/png', 'Cache-Control': 'no-store' })
    res.end(PNG_1X1)
    return
  }
  if (url.startsWith('/api/v1/auth/login')) {
    for await (const _ of req) { /* 读掉 body */ }
    return json(200, { code: 1, data: { access_token: ACCESS_TOKEN, refresh_token: REFRESH_TOKEN, expires_in: 3600 } })
  }
  if (url.startsWith('/api/v1/auth/refresh')) {
    for await (const _ of req) { /* 读掉 body */ }
    return json(200, { code: 1, data: { access_token: `${ACCESS_TOKEN}2`, refresh_token: `${REFRESH_TOKEN}2`, expires_in: 3600 } })
  }
  if (url.startsWith('/api/v1/user/profile')) {
    return json(200, { data: { id: 'e2e', balance: 1 } })
  }
  json(404, { message: 'not found' })
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`

// ── 2. 隔离的 store ────────────────────────────────────────────────────────
const home = mkdtempSync(join(tmpdir(), 'ma-handoff-e2e-'))
process.env.MANAGE_API_HOME = home
// 交接窗口留给人：给足时间让我们模拟「用户过验证」，但不至于挂 5 分钟
process.env.MANAGE_API_MANUAL_TIMEOUT_MS = '90000'
// 补点提交的节奏压快：真实默认 8s，测试里 400ms 足够
process.env.MANAGE_API_SUBMIT_RETRY_MS = '400'
process.env.MANAGE_API_SUBMIT_RETRIES = '5'

const store = await import(join(root, 'core/store/store.js'))
const bl = await import(join(root, 'core/browser/browser-login.js'))

const PROVIDER_ID = 'p-e2e-handoff'
const profileDir = cdpMod.profileDirOf(PROVIDER_ID, home)

await store.mutate((db) => {
  db.providers = (db.providers || []).filter((p) => p.id !== PROVIDER_ID)
  db.providers.push({
    id: PROVIDER_ID,
    name: 'E2E 假站',
    siteUrl: base,
    baseUrl: `${base}/v1`,
    apiBase: `${base}/v1`,
    kind: 'sub2api',
    kindSource: 'manual',
    adminTokenSource: 'login',
    adminToken: null,
    adminTokenTail: null,
    adminTokenExpiresAt: null,
    tokenStatus: 'unknown',
    loginCred: null,
    loginUserName: null,
    paused: false,
    createdAt: new Date().toISOString(),
  })
  db.settings = { ...(db.settings || {}), browserLoginEnabled: true, chromePath }
})

// ── 3. 采样：只认带我们这个 profile 的 Chrome 主进程（有调试端口那个） ────────
const readMainProc = async () => {
  const parsed = reaper.parseOurChrome(await reaper.readPs(), { home })
  const mains = parsed.filter((p) => p.profile === profileDir && p.port)
  return mains.length ? mains[0] : null
}

let conn = null
const ensureConn = async (port) => {
  if (!conn) conn = await cdpMod.Cdp.connect(await cdpMod.pageTarget(port), { defaultTimeoutMs: 15000 })
  return conn
}
const readBounds = async (port) => {
  const c = await ensureConn(port)
  const win = await c.send('Browser.getWindowForTarget', {}, { timeoutMs: 5000 })
  const bounds = await c.send('Browser.getWindowBounds', { windowId: win.windowId }, { timeoutMs: 5000 })
  return bounds && bounds.bounds ? bounds.bounds : null
}

const seen = { firstPid: null, minLeft: null, parkedLeft: null, handoffLeft: null, portSeen: null, pidSet: new Set() }
const watcher = { stop: false }
async function watch() {
  while (!watcher.stop) {
    try {
      const main = await readMainProc()
      if (main && main.port) {
        if (!seen.firstPid) seen.firstPid = main.pid
        seen.pidSet.add(main.pid)
        if (!seen.portSeen) seen.portSeen = main.port
        const bounds = await readBounds(main.port).catch(() => null)
        if (bounds && typeof bounds.left === 'number') {
          seen.parkedLeft = seen.parkedLeft === null ? bounds.left : seen.parkedLeft
          if (seen.minLeft === null || bounds.left < seen.minLeft) seen.minLeft = bounds.left
        }
      }
    } catch { /* Chrome 还没起好或已关：下一轮再说 */ }
    await new Promise((resolve) => setTimeout(resolve, 250))
  }
}
const watcherDone = watch()

// ── 4. 跑真实 runBrowserLogin：应走到「图片类验证 → 交人」 ─────────────────────
let result = null
let threw = null
try {
  say('· 启动后台 Chrome（真实），等待交接…')
  result = await bl.runBrowserLogin(PROVIDER_ID, {
    credential: { user: EMAIL, password: PASSWORD },
    // Turnstile 等待压短：我们这条要验的是「交接」，不是等 60 秒
    turnstileTimeoutMs: 6000,
    manualTimeoutMs: 90000,
    quickFallbackMs: 6000,
    logger: { info: () => {}, warn: () => {} },
  })
} catch (error) {
  threw = error
}

say(`· runBrowserLogin 返回：phase=${threw ? 'THREW' : (result && result.phase)} reason=${threw ? threw.message : (result && result.reason)} keepOpen=${threw ? '-' : (result && result.keepOpen)}`)

okv('runBrowserLogin 走到「交人验证」而不是直接失败',
  !threw && result && result.phase === 'needs-manual' && result.keepOpen === true,
  threw ? `抛错：${threw.message}` : `phase=${result && result.phase} reason=${result && result.reason}`)

// 交接后立刻取一次窗口位置（takeOver 里 reveal 是 await 过的）
let handoffBounds = null
try {
  if (seen.portSeen) handoffBounds = await readBounds(seen.portSeen)
} catch (error) {
  say(`· 交接后读窗口位置失败：${error.message}`)
}

// a) 全程同一个 Chrome 主进程（证明没有「关掉重开」）
const beforePid = seen.firstPid
okv('交接前能观察到 Chrome 主进程', Boolean(beforePid), beforePid ? `pid=${beforePid} port=${seen.portSeen}` : '没扫到进程')

// b) 窗口位置：静默期被推到屏幕外，交接后挪回屏幕内
okv('静默期窗口被 park 到屏幕外（left < 0）',
  typeof seen.minLeft === 'number' && seen.minLeft < 0,
  `观察到的最小 left=${seen.minLeft}`)
okv('交接后窗口被挪回屏幕内（left >= 0）',
  Boolean(handoffBounds) && handoffBounds.left >= 0,
  handoffBounds ? `left=${handoffBounds.left} top=${handoffBounds.top} w=${handoffBounds.width} h=${handoffBounds.height}` : '没读到')

// e) 交接期间再点一次 → 必须是 BROWSER_LOGIN_BUSY，不许起第二个浏览器
let busyCode = null
try {
  await bl.runBrowserLogin(PROVIDER_ID, { credential: { user: EMAIL, password: PASSWORD }, manualTimeoutMs: 90000 })
} catch (error) {
  busyCode = error && error.code ? error.code : `THROW:${error && error.message}`
}
okv('交接期间再调一次 → BROWSER_LOGIN_BUSY（不会起第二个浏览器）', busyCode === 'BROWSER_LOGIN_BUSY', `拿到 ${busyCode}`)

// c) 模拟「用户在窗口里过验证」：CDP 在**当前那个实例**里执行页面钩子
let passed = null
try {
  const c = await ensureConn(seen.portSeen)
  passed = await c.evaluate('window.__passCaptcha ? window.__passCaptcha() : "no-hook"')
  say(`· 已在窗口里模拟完成验证：${passed}`)
} catch (error) {
  say(`· 模拟验证失败：${error.message}`)
}
okv('能通过同一个 CDP 连接在交接窗口里执行页面脚本（证明实例没被换掉）', passed === 'passed', String(passed))

// d) 等后台接管循环读到令牌并写库
const deadline = Date.now() + 60000
let snapshot = null
while (Date.now() < deadline) {
  const db = await store.readDb()
  const p = (db.providers || []).find((x) => x && x.id === PROVIDER_ID)
  if (p && p.browserLogin && p.browserLogin.phase === 'captured') { snapshot = p; break }
  await new Promise((resolve) => setTimeout(resolve, 500))
}
okv('令牌被捡回并写库（browserLogin.phase=captured）',
  Boolean(snapshot), snapshot ? `到期 ${snapshot.adminTokenExpiresAt}` : '60 秒内没等到 captured')

okv('provider.adminToken 已写入', Boolean(snapshot && snapshot.adminToken), snapshot ? `tail=${snapshot.adminTokenTail}` : '无')
okv('tokenStatus 不是 invalid', Boolean(snapshot && snapshot.tokenStatus !== 'invalid'), snapshot ? String(snapshot.tokenStatus) : '无')

// bug2 的回归：成功记录里不许再挂失败现场
okv('成功记录干净：debugShot / debugUrl / debugText 全为空',
  Boolean(snapshot) && !snapshot.browserLogin.debugShot && !snapshot.browserLogin.debugUrl && !snapshot.browserLogin.debugText,
  snapshot ? JSON.stringify({
    debugShot: snapshot.browserLogin.debugShot || null,
    debugUrl: snapshot.browserLogin.debugUrl || null,
    debugText: snapshot.browserLogin.debugText || null,
  }) : '无')
okv('manualVerifyNeeded 已被清掉', Boolean(snapshot) && !snapshot.manualVerifyNeeded, snapshot ? String(snapshot.manualVerifyNeeded) : '无')

// a) 收尾前再扫一次进程：pid 必须还是交接前那个（中途没有被关掉重开）
watcher.stop = true
await watcherDone
const afterPid = (await readMainProc())?.pid || null
const pids = [...seen.pidSet]
okv('全程只出现过一个 Chrome 主进程（没有「关掉重开」）',
  pids.length === 1 && pids[0] === beforePid,
  `观察到的 pid 集合 [${pids.join(', ')}]，交接前=${beforePid}，收尾时=${afterPid ?? '已优雅关闭'}`)

// ── 5. 收尾：一律杀干净，不留进程、不留目录 ────────────────────────────────
try { if (conn) conn.close?.() } catch { /* 连接可能已断 */ }
try {
  const finalMain = await readMainProc()
  if (finalMain) await reaper.killPid(finalMain.pid)
  await reaper.reapOurChrome({ home })
} catch { /* 杀不掉也要继续删目录 */ }
try { server.close() } catch { /* 已关 */ }
try { bl.resetBrowserLoginsForTest() } catch { /* 老版本没有这个钩子 */ }
try { rmSync(home, { recursive: true, force: true }) } catch { /* 删不掉也不报错 */ }

await new Promise((resolve) => setTimeout(resolve, 300))
const leftovers = (await reaper.parseOurChrome(await reaper.readPs(), { home })).filter((p) => p.profile === profileDir)
okv('收尾后没有残留进程', leftovers.length === 0, leftovers.length ? `还有 ${leftovers.length} 个` : '0 个')

console.log('')
if (fail) {
  console.log(`E2E=FAIL:${fail} 项断言没过（${reasons.join(' / ')}）`)
  process.exit(1)
}
console.log(`E2E=PASS（${pass} 项断言全过）`)
process.exit(0)
