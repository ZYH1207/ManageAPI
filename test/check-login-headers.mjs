/**
 * 程序化登录/刷新要带「浏览器化请求头」的自检。
 *
 * 背景（用户实测）：在浏览器里登录北辰没有验证码，程序登录却被要求人机验证。
 * 很多站的机器人防护只看 UA / Origin / Referer / Accept —— 缺这些就当脚本拦下。
 *
 * 钉住：登录与刷新都带 Chrome UA + Accept + Accept-Language + Origin/Referer；
 * 关掉开关（settings.loginBrowserHeaders=false）时不带这些头；且**绝不伪造 cookie**。
 */
import { createServer } from 'node:http'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
let pass = 0
let fail = 0
const ok = (label, extra) => { pass += 1; console.log(`  ✓ ${label}${extra ? ` — ${extra}` : ''}`) }
const bad = (label, detail) => { fail += 1; console.log(`  ✗ ${label} — ${detail}`) }

const seen = []
const server = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  for await (const _ of req) { /* 读掉 body */ }
  seen.push({ path: url.pathname, headers: { ...req.headers } })
  const send = (body) => {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  if (url.pathname === '/api/v1/auth/login') {
    return send({ data: { access_token: 'tok-login', refresh_token: 'ref-login', expires_in: 3600 } })
  }
  if (url.pathname === '/api/v1/auth/refresh') {
    return send({ data: { access_token: 'tok-refresh', refresh_token: 'ref-refresh', expires_in: 3600 } })
  }
  if (url.pathname === '/api/user/login') {
    return send({ success: true, data: { token: 'tok-one', id: '1' } })
  }
  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end('{"message":"not found"}')
})
await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}`
const expectOrigin = base

const { loginProvider, refreshProviderToken } = await import(`${root}core/model/providers.js`)

function checkHeaders(label, entry, expect = true) {
  if (!entry) { bad(label, '没收到请求'); return }
  const h = entry.headers
  const hasUa = /Chrome\//.test(h['user-agent'] || '')
  const hasAccept = String(h.accept || '').includes('application/json')
  const hasLang = String(h['accept-language'] || '').includes('zh-CN')
  const hasOrigin = h.origin === expectOrigin
  const hasReferer = String(h.referer || '') === `${expectOrigin}/`
  const noCookie = !h.cookie
  if (expect) {
    if (hasUa && hasAccept && hasLang && hasOrigin && hasReferer && noCookie) {
      ok(`${label}：带 Chrome UA / Accept / Accept-Language / Origin / Referer，且无 cookie`)
    } else {
      bad(label, JSON.stringify({ hasUa, hasAccept, hasLang, hasOrigin, hasReferer, noCookie }))
    }
  } else if (!hasUa && !hasOrigin && !hasReferer && noCookie) {
    ok(`${label}：关掉开关后不带浏览器化请求头`)
  } else {
    bad(`${label}(关闭)`, JSON.stringify({ hasUa, hasOrigin, hasReferer }))
  }
}

console.log('程序化登录/刷新 的浏览器化请求头')

// 1. sub2api 登录
seen.length = 0
await loginProvider({ baseUrl: `${base}/v1`, kind: 'sub2api', user: 'a@b.c', password: 'pw' })
checkHeaders('sub2api 登录', seen.find((s) => s.path === '/api/v1/auth/login'))

// 2. one-api/new-api 登录
seen.length = 0
await loginProvider({ baseUrl: `${base}/v1`, kind: 'new-api', user: 'a', password: 'pw' })
checkHeaders('one-api/new-api 登录', seen.find((s) => s.path === '/api/user/login'))

// 3. refresh
seen.length = 0
await refreshProviderToken({ baseUrl: `${base}/v1`, refreshToken: 'ref' })
checkHeaders('refresh 刷新', seen.find((s) => s.path === '/api/v1/auth/refresh'))

// 4. 开关关掉
seen.length = 0
await loginProvider({ baseUrl: `${base}/v1`, kind: 'sub2api', user: 'a', password: 'pw', browserHeaders: false })
checkHeaders('sub2api 登录（开关关闭）', seen.find((s) => s.path === '/api/v1/auth/login'), false)

// 5. 源码层面：真强制验证码时不能被这些头「骗」成成功
{
  const { readFile } = await import('node:fs/promises')
  const src = await readFile(`${root}core/model/providers.js`, 'utf8')
  if (/LOGIN_HINTS/.test(src) && /BROWSER_LOGIN_REQUIRED/.test(src)) {
    ok('验证码仍是硬边界：站点真要求人机验证时照旧报 BROWSER_LOGIN_REQUIRED')
  } else bad('验证码硬边界', '没找到 LOGIN_HINTS / BROWSER_LOGIN_REQUIRED')
  if (!/cookie/i.test(src.slice(src.indexOf('browserLikeHeaders'), src.indexOf('browserLikeHeaders') + 900))) {
    ok('浏览器化请求头不伪造 cookie')
  } else bad('伪造 cookie', 'browserLikeHeaders 里出现了 cookie')
}

server.close()
console.log('')
if (fail) {
  console.log(`${fail} 项失败`)
  process.exit(1)
}
console.log(`✓ 全部通过（${pass} 项）`)
