/**
 * 后台真实 Chrome 自动登录：把「Turnstile 站要你点一下」变成用户无感。
 *
 * 链路：起独立 profile 的 Chrome（headful、窗口甩到屏幕外）→ 打开登录页 →
 * 若已经在登录态就直接读令牌；否则填账号密码提交 → 等 Turnstile 自己算完
 * （轮询 `[name=cf-turnstile-response]`，上限 60s）→ 等 localStorage 出现新令牌
 * → 导入 + 跑续期链 → **无论成败都关掉 Chrome**。
 *
 * 实测前提（2026-12）：
 *   - 北辰的 Turnstile 在 headful Chrome 里 13.7 秒自动出 token（无需点、无需输入）；
 *   - `--headless=new` 里 47 秒都不出 token → 必须 headful；
 *   - rapid 的登录页在 headful 里 30–46 秒也没出 token（widget 在、iframe 没起来），
 *     所以 rapid 这类站会返回 needs-manual，让用户改走「去验证」。
 *
 * 安全：密码只在内存与页面输入框里；不进日志、不进 Chrome 命令行；profile 0700；
 * 同站并发直接拒；Chrome 进程在 finally 里必定回收。
 */

import { spawn } from 'node:child_process'
import { readDb, mutate, decryptSecret, encryptSecret } from '../store.js'
import { importProviderSession, isCaptchaError, revealAdminToken } from '../inventory.js'
import { runRenewChain } from './renew-chain.js'
import { verifyBrowserToken } from './longterm-probe.js'
import { tokenExpiresAt, jwtExpiresAt } from '../providers.js'
import { pickTokens } from './chrome-local-storage.js'
import {
  findChromePath, freePort, profileDirOf, launchChrome, waitForCdpPort, pageTarget, Cdp,
  closeChromeGracefully,
} from './chrome-cdp.js'
import { CAPTCHA_TYPE_SCRIPT, solveAltcha, altchaSubmitScript } from './altcha.js'
import { desktopNotify } from '../notify/desktop.js'

const inflight = new Set()
const nowIso = () => new Date().toISOString()

/**
 * new-api 的刷新 Cookie 会轮换：runRenewChain 在 Node 侧刷新后，把库里最新的
 * refresh token 写回 Chrome profile，避免浏览器里留着已作废的旧 Cookie。
 */
async function syncRenewedRefreshCookie(driver, providerId, previousRefreshToken) {
  if (!previousRefreshToken || typeof driver?.syncRefreshCookie !== 'function') return
  try {
    const live = await readDb()
    const row = (live.providers || []).find((x) => x && x.id === providerId)
    const latest = row?.refreshTokenEnc ? await decryptSecret(row.refreshTokenEnc).catch(() => null) : null
    if (latest && latest !== previousRefreshToken) await driver.syncRefreshCookie(latest)
  } catch { /* 写回失败不影响登录结果 */ }
}

/**
 * 自动续期触发、且马上要把浏览器弹给用户做人工验证时，先发一条桌面通知。
 * 同一轮只发一次（knownHard 提前可见 + takeOver 接管两条路径共用这个标记）。
 */
async function notifyAutoBrowserVerify(providerId, options) {
  if (!options?.autoTriggered || options.__manualNoticeShown) return
  options.__manualNoticeShown = true
  const name = options.__providerName || providerId
  const payload = {
    title: '即将进行浏览器验证',
    body: `站点「${name}」的自动续期需要你在浏览器里完成验证，即将打开浏览器窗口`,
  }
  try { options.logger?.info?.(`[后台登录] ${payload.title}：${name}`) } catch { /* ignore */ }
  try {
    const notify = typeof options.notify === 'function' ? options.notify : desktopNotify
    await notify(payload)
  } catch { /* 通知失败不能拖住浏览器流程 */ }
}

/**
 * 可中止记录：providerId → { cancelled, close }。
 *
 * 用户实测（2026-12-06）：空密码误点「后台登录」，它转起来之后**没有任何取消方式**
 * （未标注的站要等 Turnstile 最多 60 秒 + 15 秒兜底，交人接管最长 5 分钟）。
 * 这里记住每一轮的「关闭」能力：取消时置 cancelled 并立刻关掉那个 Chrome，
 * 阻塞中的 CDP 调用随之抛错，长流程在下一个检查点收尾。
 */
const aborts = new Map()

/** 取消标记：命中就抛 BROWSER_LOGIN_CANCELLED（所有等待循环每轮调一次） */
function throwIfCancelled(providerId) {
  if (aborts.get(providerId)?.cancelled) {
    const error = new Error('你点了取消')
    error.code = 'BROWSER_LOGIN_CANCELLED'
    throw error
  }
}

function cancelledError() {
  const error = new Error('你点了取消')
  error.code = 'BROWSER_LOGIN_CANCELLED'
  return error
}

function browserClosedError() {
  const error = new Error('浏览器窗口已被关闭')
  error.code = 'BROWSER_LOGIN_CLOSED'
  return error
}

function throwIfBrowserClosed(driver) {
  if (driver?.isClosed?.()) throw browserClosedError()
}

/**
 * 让一次「可能永远不返回」的驱动调用也认得取消。
 *
 * 只关浏览器不够：真实 CDP 会跟着抛错，但假驱动/卡在页面里的等待不会。
 * 所以哪个 promise 先到就算哪个——取消信号一到，立刻抛 BROWSER_LOGIN_CANCELLED。
 */
function raceCancel(providerId, promise) {
  const rec = aborts.get(providerId)
  if (!rec || !rec.signal) return promise
  return Promise.race([promise, rec.signal.then(() => { throw cancelledError() })])
}

/**
 * 取消这个站正在跑的后台登录（立刻关掉它的 Chrome）。
 * @returns {Promise<boolean>} 没有在跑 → false，路由据此回 404
 */
export async function cancelBrowserLogin(providerId) {
  const rec = aborts.get(providerId)
  if (!rec) return false
  rec.cancelled = true
  // 先放行「取消信号」：卡在等表单 / 等 Turnstile / 接管轮询里的那次 await 会立刻抛错收尾，
  // 不用等它自己超时（真实 Chrome 关掉也会抛错，两条路任一条先到都算取消）
  try { rec.release?.() } catch { /* 信号放不出去也要继续关浏览器 */ }
  // 从交接集合里摘掉：否则 finally 会把这次当成「窗口留给人」，不回收也不写 cancelled
  handoffs.delete(providerId)
  // 再关浏览器：真机上这是「窗口立刻消失」的那一下
  try { await rec.close?.() } catch { /* 关不掉也要让流程继续收尾 */ }
  return true
}

/**
 * 只能由人过的验证码。库里已标注过这类（provider.captchaKind）就别再探一遍：
 * 用户实测 2026-12-06，codexpert 明明标着 image，运行时却探测成 none，于是它去等
 * Turnstile 等了 60 秒（面板一直转），窗口还被我 park 在屏幕外——用户原话
 * 「既然标了需人工辅助，那还磨蹭啥，直接拉起来不就完了」。
 */
const HARD_CAPTCHA_KINDS = new Set(['image', 'slider', 'altcha'])
const CAPTCHA_LABEL = { image: '图片/点选验证', slider: '滑块验证', altcha: 'ALTCHA 计算' }
/** 浏览器登录各阶段的中文名：窗口意外关闭时告诉用户卡在哪一步，而不是只说「失败了」。 */
const STEP_LABEL = {
  launching: '启动浏览器',
  navigating: '打开登录页',
  'waiting-form': '等待登录表单',
  'browser-ready': '页面已打开',
  'existing-token': '读取现有登录态',
  'captcha-detect': '识别验证码',
  'fill-submit': '填写账号密码并提交',
  'wait-captcha': '等待验证码通过',
  'wait-token': '等待登录完成并读取令牌',
  adopt: '导入令牌并续期',
  'manual-handoff': '手动登录等待中',
}

/**
 * 浏览器读到的令牌和库里现存的是不是同一份（access + refresh 都比）。
 * 同一份就别重复 importProviderSession：单点会话站会因此把令牌轮换掉。
 */
async function isSameAsStoredToken(providerId, tokens) {
  const access = tokens && tokens.accessToken
  if (!access) return false
  const current = await revealAdminToken(providerId).catch(() => null)
  if (!current || current !== access) return false
  const nextRefresh = tokens.refreshToken || null
  const db = await readDb().catch(() => null)
  const provider = (db && db.providers || []).find((p) => p && p.id === providerId)
  const storedRefresh = provider && provider.refreshTokenEnc
    ? await decryptSecret(provider.refreshTokenEnc).catch(() => null)
    : null
  return String(nextRefresh || '') === String(storedRefresh || '')
}

/** 这个站已知要人过验证吗（用户标注优先，其次 daemon 自动探测写入的 captchaKind） */
export function knownHardCaptchaOf(provider) {
  const kind = String((provider && provider.captchaKind) || '').toLowerCase()
  return HARD_CAPTCHA_KINDS.has(kind) ? kind : null
}

/**
 * 关掉独立 Chrome 之后，把用户自己的浏览器还回前台。
 *
 * 用户实测：「登录完之后独立浏览器消失了，但它不会把我那个网关面板的窗口整回来，
 * 得我自己手动点」。独立实例一关，焦点就掉到别的 App 上，面板被压在后面。
 * 只在 macOS、只在本次成功时、且开关没关时才做；失败一律忽略。
 */
export function reactivateUserChrome(options = {}) {
  if (process.platform !== 'darwin') return false
  if (options.__activateOnDone === false) return false
  try {
    spawn('open', ['-a', 'Google Chrome'], { stdio: 'ignore', detached: true }).unref?.()
    return true
  } catch { return false }
}

/**
 * 探测验证码类型。SPA 站的验证码组件是异步渲染的，一次读往往是 none
 * （codexpert 实测），所以给它一点时间，默认最多 8 秒。
 */
async function detectCaptchaKind(driver, options = {}) {
  // 驱动没有这个能力（注入的测试驱动/老驱动）→ 直接当没有，别白等
  if (typeof driver.captchaType !== 'function') return { type: 'none', challenge: '' }
  const budget = Number(options.captchaDetectMs) > 0 ? Number(options.captchaDetectMs) : 8000
  const deadline = Date.now() + budget
  let last = { type: 'none', challenge: '' }
  for (;;) {
    throwIfCancelled(options.providerId)
    throwIfBrowserClosed(driver)
    last = (await driver.captchaType?.().catch(() => null)) || last
    if (last && last.type && last.type !== 'none') return last
    if (Date.now() >= deadline) return last || { type: 'none', challenge: '' }
    await new Promise((resolve) => setTimeout(resolve, Math.min(500, Math.max(50, deadline - Date.now()))))
  }
}

/**
 * 从「宽读取」的结果里挑令牌：不限键名——值是 JWT 或键名含 token/auth/session 都算候选；
 * JSON 里嵌的 access_token/refresh_token 也扒出来（有的站整块存 JSON）。
 */
export function pickWideTokens(rows) {
  const list = Array.isArray(rows) ? rows.filter((r) => r && r.value) : []
  const isJwt = (v) => /^eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+/.test(String(v)) || /^[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}\./.test(String(v))
  const fromJson = (value) => {
    const text = String(value)
    const pick = (name) => {
      const m = new RegExp(`"${name}"\\s*:\\s*"([^"]{4,})"`).exec(text)
      return m ? m[1] : null
    }
    const access = pick('access_token') || pick('accessToken') || pick('token')
    if (!access) return null
    return { accessToken: access, refreshToken: pick('refresh_token') || pick('refreshToken') || null, expiresAt: pick('token_expires_at') || pick('expires_in') || null }
  }
  const tokenish = list.filter((r) => /token|auth|jwt|session|credential/i.test(r.key) || isJwt(r.value) || /"access_?[tT]oken"\s*:/.test(r.value))
  for (const row of tokenish) {
    if (/^\{/.test(row.value.trim())) {
      const parsed = fromJson(row.value)
      if (parsed) return parsed
    }
    if (isJwt(row.value)) {
      const refresh = tokenish.find((r) => /refresh/i.test(r.key) && r.value !== row.value)
      return { accessToken: row.value, refreshToken: refresh ? refresh.value : null, expiresAt: null }
    }
  }
  // cookie 里的 JWT 也算（有的站把令牌塞 cookie）
  const cookie = list.find((r) => r.where === 'cookie' && isJwt(r.value))
  if (cookie) return { accessToken: cookie.value, refreshToken: null, expiresAt: null }
  return null
}

/** 宽读取：localStorage + sessionStorage + cookie 全扫，不限已知键名（codexpert 存法可能不同） */
const WIDE_READ = `(() => {
  const rows = [];
  const push = (where, key, value) => { if (value) rows.push({ where, key: String(key), value: String(value).slice(0, 4000) }); };
  try { for (let i = 0; i < localStorage.length; i += 1) { const k = localStorage.key(i); push('local', k, localStorage.getItem(k)); } } catch (e) {}
  try { for (let i = 0; i < sessionStorage.length; i += 1) { const k = sessionStorage.key(i); push('session', k, sessionStorage.getItem(k)); } } catch (e) {}
  try { push('cookie', 'document.cookie', document.cookie); } catch (e) {}
  return JSON.stringify({ url: location.href, rows });
})()`

const TURNSTILE_STATE = `(() => {
  // Turnstile 会把 token 写进 cf-turnstile-response；ALTCHA 会把 payload 写进 name 含 altcha 的隐藏域
  const nodes = [...document.querySelectorAll('[name="cf-turnstile-response"], textarea[name^="cf-chl-widget"], input[name*="altcha" i], textarea[name*="altcha" i]')];
  const lens = nodes.map((n) => (n.value || '').length).filter((n) => n > 0);
  return JSON.stringify({ tokenLen: lens.length ? Math.max(...lens) : 0, url: location.href });
})()`

/** 浏览器窗口标题：用户一眼认出这是我们起的 profile */
export const TITLE_PREFIX = 'ManageAPI 站点验证 · '

export function titleScript(name) {
  const target = JSON.stringify(`${TITLE_PREFIX}${name || ''}`)
  return `(() => { const t = ${target}; if (document.title !== t) document.title = t; return document.title; })()`
}

/**
 * 持续压制标题：站点的 SPA 会自己改 `document.title`，所以每 intervalMs 检查一次、不对就改回。
 * 窗口存活期间一直生效；返回 stop() 用于收尾时清掉定时器。
 */
export function startTitleGuard(cdp, name, { intervalMs = 1000 } = {}) {
  const enforce = () => { cdp.evaluate(titleScript(name)).catch(() => {}) }
  enforce()
  const timer = setInterval(enforce, intervalMs)
  timer.unref?.()
  return { stop() { clearInterval(timer) }, enforce }
}

/** 页面上有没有密码框（SPA 站要点开登录页才渲染，不能导航完就找） */
export const HAS_PASSWORD_INPUT_SCRIPT = `Boolean(document.querySelector('input[type="password"]'))`
const HAS_PASSWORD_INPUT = HAS_PASSWORD_INPUT_SCRIPT

/** 首屏没有表单时，点页面里的「登录 / Login」入口 */
export const CLICK_LOGIN_ENTRY_SCRIPT = `(() => {
  const nodes = [...document.querySelectorAll('a, button, [role="button"], .el-menu-item, li')];
  const hit = nodes.find((n) => /^(登录|登 录|登入|sign\s*in|log\s*in|login)$/i.test((n.innerText || n.textContent || '').trim()));
  if (!hit) return JSON.stringify({ ok: false });
  hit.click();
  return JSON.stringify({ ok: true, text: (hit.innerText || '').trim().slice(0, 20) });
})()`
const CLICK_LOGIN_ENTRY = CLICK_LOGIN_ENTRY_SCRIPT

/**
 * 验证码是否已通过：Turnstile 会往 [name=cf-turnstile-response] 写 token；
 * ALTCHA 会往 [name=altcha] 或 .altcha 隐藏域写 payload。只判断「有值」，不读内容。
 */
export const CAPTCHA_PASSED_SCRIPT = `(() => {
  const names = ['cf-turnstile-response', 'altcha', 'g-recaptcha-response', 'h-captcha-response'];
  for (const n of names) {
    const el = document.querySelector('[name="' + n + '"]');
    if (el && String(el.value || '').length > 20) return JSON.stringify({ ok: true, via: n });
  }
  return JSON.stringify({ ok: false });
})()`

/** 只点提交按钮，不重填账号密码（验证码通过后用，避免把用户填的东西冲掉） */
export const CLICK_SUBMIT_SCRIPT = `(() => {
  const nodes = [...document.querySelectorAll('button[type="submit"], input[type="submit"], button, [role="button"]')];
  const hit = nodes.find((n) => /^(登录|登 录|登入|sign\\s*in|log\\s*in|login|提交|submit)$/i.test((n.innerText || n.value || n.textContent || '').trim()));
  if (!hit) return JSON.stringify({ ok: false });
  hit.click();
  return JSON.stringify({ ok: true, text: (hit.innerText || hit.value || '').trim().slice(0, 20) });
})()`

/** Turnstile 控件的位置（只读 DOM 几何，不碰令牌） */
export const TURNSTILE_RECT_SCRIPT = `(() => {
  // 两种验证码都认：Cloudflare Turnstile（北辰/rapid）与 ALTCHA（codexpert）
  const sel = '[data-sitekey], .cf-turnstile, #cf-turnstile, .turnstile-wrapper, [class*="turnstile"], [id*="cf-chl"], altcha-widget, [class*="altcha"], iframe[src*="challenges.cloudflare.com"], iframe[title*="Cloudflare"], iframe[title*="challenge" i]';
  const nodes = [...document.querySelectorAll(sel)];
  const visible = nodes.filter((n) => { const r = n.getBoundingClientRect(); return r.width > 30 && r.height > 15; });
  let el = visible.sort((a, b) => b.getBoundingClientRect().width - a.getBoundingClientRect().width)[0];
  if (!el) {
    // 兜底：按可见文字找「人机检验 / 验证」那种可点区域（ALTCHA 的壳常被自定义翻译过）
    const guess = [...document.querySelectorAll('div, span, label, button, a')].find((n) => {
      const t = (n.innerText || '').trim();
      const r = n.getBoundingClientRect();
      return /人机检验|人机验证|点击验证|verify|i'?m not a robot/i.test(t) && t.length < 24 && r.width > 60 && r.height > 16 && r.width < 600;
    });
    if (!guess) return JSON.stringify({ ok: false, count: nodes.length });
    el = guess;
  }
  const r = el.getBoundingClientRect();
  return JSON.stringify({ ok: true, x: r.left, y: r.top, w: r.width, h: r.height, tag: el.tagName, cls: String(el.className || '').slice(0, 40) });
})()`

/** 点击之后是不是弹出了「需要人做」的交互挑战（图片/勾选确认） */
export const TURNSTILE_INTERACTIVE_SCRIPT = `(() => {
  const frames = [...document.querySelectorAll('iframe')].map((f) => f.src || '');
  const challengeFrame = frames.some((s) => /challenges\\.cloudflare\\.com\\/cdn-cgi\\/challenge-platform|\\/turnstile\\/v0\\/challenge/i.test(s));
  const text = (document.body ? document.body.innerText : '');
  const askHuman = /Verify you are human|确认您是真人|请完成验证|验证您是人类|I am human|Human verification/i.test(text);
  return JSON.stringify({ interactive: challengeFrame || askHuman, challengeFrame, askHuman });
})()`

/**
 * 等 Turnstile 出 token，必要时**自己点一下勾选框**（codexpert 实测：光等不会自己过）。
 *
 * 节奏：先纯等 5s（很多站自己会过）→ 没 token 就点控件左侧的勾选位置 →
 * 继续轮询，最多点 3 次（间隔 3s）→ 总上限 60s（可用 timeoutMs 覆盖）。
 * 点完若弹图片/人机确认 → 返回 turnstile-interactive，让用户去手动过一次。
 *
 * @returns {Promise<{ok:boolean, clicks:number, reason?:string, tokenLen?:number}>}
 */
export async function driveTurnstile(cdp, { timeoutMs = 60000, quietMs = 5000, maxClicks = 3, clickGapMs = 3000, widgetGraceMs = 10000, probe = null } = {}) {
  const startedAt = Date.now()
  const deadline = startedAt + timeoutMs
  const tokenLenOf = async () => {
    try {
      const raw = await cdp.evaluate(TURNSTILE_STATE)
      const state = raw ? JSON.parse(raw) : null
      return state && typeof state.tokenLen === 'number' ? state.tokenLen : 0
    } catch { return 0 }
  }
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, Math.max(0, deadline - Date.now()))))

  let clicked = 0
  // 第一段：纯等，别一上来就点
  const quietUntil = Date.now() + Math.min(quietMs, timeoutMs)
  const tokenReady = async () => {
    if (typeof probe !== 'function') return false
    try { return Boolean(await probe()) } catch { return false }
  }
  while (Date.now() < quietUntil) {
    if (cdp.closed) return { ok: false, clicks: 0, reason: 'browser-closed' }
    const len = await tokenLenOf()
    if (len > 20) return { ok: true, clicks: 0, tokenLen: len }
    if (await tokenReady()) return { ok: true, clicks: 0, tokenLen: len, via: 'session' }
    await sleep(700)
  }

  while (Date.now() < deadline) {
    if (cdp.closed) return { ok: false, clicks: clicked, reason: 'browser-closed' }
    const len = await tokenLenOf()
    if (len > 20) return { ok: true, clicks: clicked, tokenLen: len }
    if (await tokenReady()) return { ok: true, clicks: clicked, tokenLen: len, via: 'session' }
    if (clicked >= maxClicks) break
    let rect = null
    try {
      const raw = await cdp.evaluate(TURNSTILE_RECT_SCRIPT)
      rect = raw ? JSON.parse(raw) : null
    } catch { rect = null }
    if (!rect || !rect.ok) {
      // 页面上根本没有验证码控件（最常见的是「本来就没有验证码」的站：提交后令牌 ~1 秒就写好了）：
      // 给异步渲染的组件留一段宽限，还是没有就别空等到 60 秒超时——之前无验证码的站每次都要
      // 白转一分钟、再弹窗交人（实测 70.9 秒才出结果，其实 10 秒时令牌已到手）。
      // 返回 ok:true 让调用方继续走「读令牌」的后续判定（无令牌时那边还有 15 秒兜底与交人）。
      if (Date.now() - startedAt > quietMs + widgetGraceMs) {
        return { ok: true, clicks: 0, tokenLen: len, widgetAbsent: true }
      }
      await sleep(700)
      continue
    }
    // 点左边那个勾选框位置（Turnstile 的 checkbox 在控件左侧）
    const x = Math.round(rect.x + 24)
    const y = Math.round(rect.y + rect.h / 2)
    try { await cdp.click(x, y) } catch { /* 点失败就再等一轮 */ }
    clicked += 1
    await sleep(clickGapMs)
    try {
      const raw = await cdp.evaluate(TURNSTILE_INTERACTIVE_SCRIPT)
      const state = raw ? JSON.parse(raw) : null
      if (state && state.interactive) {
        const len2 = await tokenLenOf()
        if (len2 > 20) return { ok: true, clicks: clicked, tokenLen: len2 }
        return { ok: false, clicks: clicked, reason: 'turnstile-interactive' }
      }
    } catch { /* 探测失败不致命 */ }
  }

  const finalLen = await tokenLenOf()
  if (finalLen > 20) return { ok: true, clicks: clicked, tokenLen: finalLen }
  return { ok: false, clicks: clicked, reason: 'turnstile-timeout' }
}

/**
 * 确保登录表单真的渲染出来（Vue/React 单页站是 JS 渲染的，导航完立刻找必然找不到）。
 *
 * 顺序：等最多 30s → 还没有就点页面里的「登录」入口 → 再等 30s。
 * 失败原因要具体：`login-click-missing`（连登录入口都没有）/ `form-not-found-after-wait`（点了也没有）。
 *
 * @returns {Promise<{ok:boolean, clicked?:boolean, reason?:string}>}
 */
export async function ensureLoginForm(cdp, { timeoutMs = 30000, intervalMs = 500 } = {}) {
  const hasForm = async () => Boolean(await cdp.evaluate(HAS_PASSWORD_INPUT))
  try {
    await cdp.waitFor(hasForm, { timeoutMs, intervalMs, label: '登录表单渲染' })
    return { ok: true }
  } catch { /* 首屏没有表单，继续找登录入口 */ }
  let clicked = null
  try {
    const raw = await cdp.evaluate(CLICK_LOGIN_ENTRY)
    clicked = raw ? JSON.parse(raw) : null
  } catch { clicked = null }
  if (!clicked || !clicked.ok) return { ok: false, reason: 'login-click-missing' }
  try {
    await cdp.waitFor(hasForm, { timeoutMs, intervalMs, label: '登录表单渲染' })
    return { ok: true, clicked: true }
  } catch {
    return { ok: false, reason: 'form-not-found-after-wait' }
  }
}

/** 在页面里填账号密码并提交。用原生 setter + input 事件，Vue/React 的 v-model 才认。 */
/**
 * 密码框现在是不是空的（且表单存在）。
 * 交人接管时用它决定要不要补填——用户自己打进去的字绝不能覆盖。
 */
export const PASSWORD_EMPTY_SCRIPT = `(() => {
  const pass = document.querySelector('input[type="password"]');
  if (!pass) return JSON.stringify({ present: false, empty: false });
  return JSON.stringify({ present: true, empty: String(pass.value || '').length === 0 });
})()`

/**
 * 两步登录页（X-AI 实测）：第一步只有邮箱框和「继续」，密码框要点了继续才出现。
 * 自动登录时先把邮箱填好并点继续；手动登录不走这里，窗口交给用户自己操作。
 */
function emailStepScript(user) {
  const u = JSON.stringify(String(user))
  return `(() => {
    const pass = document.querySelector('input[type="password"]');
    if (pass) return JSON.stringify({ ok: false, reason: 'already-password-step' });
    const email = document.querySelector('input[type="email"], input[name="email"], input[name="username"], input[autocomplete="username"]');
    if (!email) return JSON.stringify({ ok: false, reason: 'no-email-input' });
    const setter = Object.getOwnPropertyDescriptor(email.constructor.prototype, 'value').set;
    setter.call(email, ${u});
    email.dispatchEvent(new Event('input', { bubbles: true }));
    email.dispatchEvent(new Event('change', { bubbles: true }));
    const next = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')]
      .find((b) => /^(继续|下一步|next|continue)$/i.test((b.innerText || b.value || '').trim()));
    if (!next) return JSON.stringify({ ok: false, reason: 'no-next-button' });
    if (next.disabled) return JSON.stringify({ ok: false, reason: 'next-disabled' });
    next.click();
    return JSON.stringify({ ok: true });
  })()`
}

function fillScript(user, password, { submit = true } = {}) {
  const u = JSON.stringify(String(user))
  const p = JSON.stringify(String(password))
  const wantSubmit = submit ? 'true' : 'false'
  return `(() => {
    const setValue = (el, v) => {
      const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value').set;
      setter.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const pass = document.querySelector('input[type="password"]');
    const bySelector = [
      'input[type="email"]',
      'input[name="email"]', 'input[name="username"]', 'input[name="account"]',
      'input[autocomplete="username"]', 'input[id="username"]', 'input[id="email"]',
      'input[placeholder*="邮箱"]', 'input[placeholder*="用户名"]', 'input[placeholder*="账号"]',
    ];
    let user = null;
    for (const sel of bySelector) { const el = document.querySelector(sel); if (el && el !== pass) { user = el; break; } }
    if (!user) {
      const inputs = [...document.querySelectorAll('input')];
      user = inputs.find((i) => i !== pass && i.type !== 'password' && i.type !== 'hidden');
    }
    if (!user || !pass) return JSON.stringify({ ok: false, reason: '找不到账号/密码输入框' });
    setValue(user, ${u});
    setValue(pass, ${p});
    // 接管期补填只填不点提交：验证码还没过就提交会让站点当场判失败
    if (!${wantSubmit}) return JSON.stringify({ ok: true, submitted: false });
    const submit = document.querySelector('form button[type="submit"], button[type="submit"]')
      || [...document.querySelectorAll('button, [role="button"], input[type="submit"]')]
        .find((b) => /登录|登入|sign\s*in|log\s*in/i.test((b.innerText || b.value || '').trim()));
    if (!submit) return JSON.stringify({ ok: false, reason: '找不到登录按钮' });
    submit.click();
    return JSON.stringify({ ok: true });
  })()`
}

/**
 * 真实驱动（生产路径）。测试可注入 options.driver 覆盖它。
 */
async function realDriver(context) {
  const { provider, settings, onPhase, options = {} } = context
  // 起浏览器这一段也要认取消：等端口、等页面、等表单最长能干到 60 秒
  const pid = (provider && provider.id) || null
  const chromePath = findChromePath(settings)
  if (!chromePath) throw new Error('没找到可用的 Chrome（可在 settings.chromePath 指定）')
  const profile = profileDirOf(provider.id)
  const port = await freePort()
  // 默认隐藏静默跑；只有显式 browserLoginShowWindow=true 才一开始就可见
  // 已知要人过验证的站：一开始就用可见窗口，省掉 park→reveal 这一圈（也就没有「窗口被扔到屏幕外」）
  const knownManual = Boolean(options.forceVisible === true)
  const manualMode = options.manual === true
  const showWindow = Boolean(knownManual || (options.forceHidden !== true && settings && settings.browserLoginShowWindow === true))
  // 可变：第一次解隐藏成功后置 false，之后任何 reveal 都只挪窗口，绝不再关掉重开
  let hidden = !showWindow
  let launched = null
  let cdp = null
  let lastUrl = ''
  const reportPhase = (name) => {
    options.__step = name
    onPhase?.(name)
  }
  launched = await launchChrome({ chromePath, profile, port, hidden })
  try {
    reportPhase('launching')
    // 用 launched.port 而不是上面临时挑的 port：单实例复用时返回的是旧实例的端口，
    // 等错端口会白等 15 秒然后报「Chrome 调试端口没有就绪」。
    await raceCancel(pid, waitForCdpPort(launched.port))
    cdp = await Cdp.connect(await pageTarget(launched.port))
    // 静默跑：先把窗口推到屏幕外。不用 --window-position 就完事——macOS 会把它夹回 0,0（实测），
    // 结果每次自动登录都在屏幕左上角摆一个窗口。
    if (hidden) { try { await cdp.parkWindow() } catch { /* 挪不动就留在原处 */ } }
    // 登录页在「网站域名」上，不在 API 端点上：只填了 https://api.xxx.com/v1 的站，
    // 直接拼 api.xxx.com/login 是不存在的页面（X-AI 实测：表单找不到）。
    const site = String(provider.siteUrl || provider.apiBase || provider.baseUrl || '').trim()
    const loginUrl = (() => {
      const url = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`)
      // 只在「没有显式 siteUrl」时去掉 api. 前缀，避免把用户的真实域名改坏
      const host = provider.siteUrl ? url.host : url.host.replace(/^api\./i, '')
      return `${url.protocol}//${host}/login`
    })()
    lastUrl = loginUrl
    const siteHost = new URL(loginUrl).hostname
    // ── 新版 new-api：access_token 只在前端内存里，HttpOnly Cookie `new_api_refresh`
    // 才是会话。WIDE_READ 读不到它；这里在页面上下文里用 credentials:'include' 调
    // /api/user/auth/refresh，让 Chrome 自己带 Cookie、接 Set-Cookie 轮换，再把
    // 轮换后的 Cookie 值作为 refreshToken 一并交回（用于脱离浏览器后的自动续期）。
    const cookieSession = (() => {
      const MIN_INTERVAL_MS = 1500
      const FAIL_BACKOFF_MS = 15000
      let lastAttemptAt = 0
      let backoffUntil = 0
      const hostMatches = (cookieDomain, host) => {
        const d = String(cookieDomain || '').replace(/^\./, '').toLowerCase()
        const h = String(host || '').toLowerCase()
        return Boolean(d) && (h === d || h.endsWith(`.${d}`) || d.endsWith(`.${h}`))
      }
      const readCookies = async () => {
        try {
          const result = await cdp.send('Storage.getCookies', {}, { timeoutMs: 5000 })
          if (Array.isArray(result?.cookies)) return result.cookies
        } catch { /* 退回旧接口 */ }
        try {
          const result = await cdp.send('Network.getAllCookies', {}, { timeoutMs: 5000 })
          return Array.isArray(result?.cookies) ? result.cookies : []
        } catch { return [] }
      }
      const findRefreshCookie = (cookies, host) => {
        const list = cookies.filter((c) => c && c.name === 'new_api_refresh' && hostMatches(c.domain, host))
        return list.find((c) => c.path === '/api/user/auth') || list[0] || null
      }
      const refreshScript = `(async () => {
        try {
          const res = await fetch('/api/user/auth/refresh', {
            method: 'POST',
            credentials: 'include',
            headers: { Accept: 'application/json' }
          });
          const text = await res.text();
          let body = null;
          try { body = JSON.parse(text); } catch (e) {}
          return JSON.stringify({ status: res.status, body });
        } catch (e) {
          return JSON.stringify({ status: 0, error: String(e && e.message || e) });
        }
      })()`
      const read = async () => {
        const now = Date.now()
        if (now < backoffUntil || now - lastAttemptAt < MIN_INTERVAL_MS) return null
        lastAttemptAt = now
        try {
          if (!cdp || cdp.closed) return null
          // 站点可能把登录页重定向到别的子域（code-cli.io → us.code-cli.io）：
          // 以页面当前 origin 为准，页面内用相对地址 fetch，Cookie 由 Chrome 自己带
          const pageHref = await cdp.evaluate('location.href').catch(() => '')
          let pageHost = ''
          try {
            const parsed = new URL(pageHref)
            if (parsed.protocol === 'http:' || parsed.protocol === 'https:') pageHost = parsed.hostname
          } catch { /* 页面还没就绪 */ }
          if (!pageHost) return null
          const hosts = [...new Set([pageHost, siteHost])]
          const findForHosts = (cookies) => {
            for (const host of hosts) {
              const hit = findRefreshCookie(cookies, host)
              if (hit && hit.value) return hit
            }
            return null
          }
          let cookie = findForHosts(await readCookies())
          if (!cookie || !cookie.value) return null
          const raw = await cdp.evaluate(refreshScript)
          if (!raw) return null
          const result = JSON.parse(raw)
          if (result.status === 409) return null
          if (!result.status || result.status < 200 || result.status >= 300) {
            backoffUntil = Date.now() + FAIL_BACKOFF_MS
            return null
          }
          const payload = result.body || {}
          const d = payload.data ?? payload
          if (payload.success === false || !d?.access_token) return null
          // 刷新会轮换 Cookie：重新读一次，拿最新的 new_api_refresh 存库
          try {
            const next = findForHosts(await readCookies())
            if (next && next.value) cookie = next
          } catch { /* 用旧值兜底 */ }
          return {
            tokens: {
              accessToken: String(d.access_token),
              refreshToken: cookie?.value ? String(cookie.value) : null,
              expiresAt: tokenExpiresAt(d) || jwtExpiresAt(d.access_token),
              userId: d.user?.id ?? d.user_id ?? d.id ?? null,
            },
            source: 'cookie-refresh',
            url: (await cdp.evaluate('location.href').catch(() => '')) || lastUrl || loginUrl,
          }
        } catch {
          return null
        }
      }
      // 浏览器捕获后 runRenewChain 会在 Node 侧刷新一次（Cookie 会轮换），
      // 把最新值写回 Chrome，避免 profile 里的 Cookie 过期导致下次打开掉登录态
      const sync = async (value) => {
        try {
          if (!cdp || cdp.closed || !value) return false
          const pageHref = await cdp.evaluate('location.href').catch(() => '')
          let pageHost = ''
          try { pageHost = new URL(pageHref).hostname } catch { /* ignore */ }
          const cookies = await readCookies()
          const cookie = findRefreshCookie(cookies, pageHost || siteHost) || findRefreshCookie(cookies, siteHost)
          if (!cookie) return false
          const sameSite = ['Strict', 'Lax', 'None'].includes(cookie.sameSite) ? cookie.sameSite : undefined
          const params = {
            name: 'new_api_refresh',
            value: String(value),
            domain: cookie.domain,
            path: cookie.path || '/api/user/auth',
            secure: Boolean(cookie.secure),
            httpOnly: cookie.httpOnly !== false,
            ...(sameSite ? { sameSite } : {}),
            ...(cookie.expires > 0 ? { expires: cookie.expires } : {}),
          }
          await cdp.send('Storage.setCookies', { cookies: [params] }, { timeoutMs: 5000 })
          return true
        } catch {
          return false
        }
      }
      return { read, sync }
    })()
    options.logger?.info?.('[后台登录] navigate', { site, loginUrl, at: new Date().toISOString() })
    reportPhase('navigating')
    await raceCancel(pid, cdp.navigate(loginUrl))
    lastUrl = await cdp.evaluate('location.href').catch(() => lastUrl)
    reportPhase('waiting-form')
    // 已知要人过验证的站：窗口反正是给他的，只花很少时间等表单（默认 8 秒），
    // 拿不到也照样交人——用户实测 codexpert 标着 image，却在这里等 30+30 秒，
    // 面板一直转、窗口还藏在屏幕外（原话「既然标了需人工辅助，那还磨蹭啥」）。
    const knownCaptcha = String(options.__knownCaptcha || '')
    const knownFormTimeout = (() => {
      const env = Number(process.env.MANAGE_API_KNOWN_FORM_TIMEOUT_MS)
      const wanted = Number(options.knownFormTimeoutMs) > 0
        ? Number(options.knownFormTimeoutMs)
        : (Number.isFinite(env) && env > 0 ? env : 8000)
      return wanted
    })()
    // 从启动到交人的硬上限（默认 15 秒）：表单预算永远不超过它
    const budgetLeftMs = () => {
      const budget = Number(options.preHandoffBudgetMs) > 0 ? Number(options.preHandoffBudgetMs) : 15000
      const startedAt = Number(options.__startedAt) > 0 ? Number(options.__startedAt) : Date.now()
      return Math.max(1500, budget - (Date.now() - startedAt))
    }
    // 窗口甩到屏幕外时 Chrome 会节流渲染：有些 SPA（X-AI 实测）的登录表单在
    // 屏幕外窗口里一直不渲染，等 30 秒也找不到；手动登录一开始就可见所以正常。
    // 表单迟迟不出来时先把窗口挪出来，再重试一次，而不是直接判定「没有表单」。
    const revealIfHidden = async () => {
      if (!hidden) return true
      try {
        const shown = await cdp.revealWindow({ pid: launched.pid || null })
        if (shown && shown.ok) { hidden = false; return true }
      } catch { /* 挪不动就继续用当前窗口重试 */ }
      return false
    }
    let form
    if (manualMode) {
      // 手动登录：窗口本来就是给用户自己操作的，不等表单、不代填、不代点。
      // 两步登录页（X-AI）和普通登录页都由用户自己走完，后台只负责读回令牌。
      form = { ok: true, manual: true }
    } else if (knownCaptcha) {
      const startedFormAt = Date.now()
      form = await raceCancel(pid, ensureLoginForm(cdp, { timeoutMs: Math.min(knownFormTimeout, budgetLeftMs()) }))
      if (!form.ok) {
        // 只给一次「退回站点根再找」的机会，而且必须还在总预算内
        const left = Math.min(knownFormTimeout + 2000 - (Date.now() - startedFormAt), budgetLeftMs())
        if (left > 500) {
          try { await raceCancel(pid, cdp.navigate(`${new URL(loginUrl).origin}/`)) } catch (error) { if (error && error.code === 'BROWSER_LOGIN_CANCELLED') throw error }
          form = await raceCancel(pid, ensureLoginForm(cdp, { timeoutMs: Math.min(left, 5000) }))
        }
      }
    } else {
      const formTimeout = options.formTimeoutMs || 30000
      // 屏幕外窗口先只等一小段；表单没出来就把窗口挪到屏幕内再重试，
      // 避免「被节流不渲染 → 白等 30 秒 → 误判没有表单」。
      form = await raceCancel(pid, ensureLoginForm(cdp, { timeoutMs: hidden ? Math.min(formTimeout, 6000) : Math.min(formTimeout, 8000) }))
      // 两步登录页（X-AI 实测）：第一步只有邮箱 + 「继续」，密码框要点了继续才渲染。
      // 自动登录时先把邮箱填好点继续，再等密码框；手动登录已在上面直接交人，不走这里。
      if (!form.ok && options.__loginUser) {
        try {
          const raw = await raceCancel(pid, cdp.evaluate(emailStepScript(options.__loginUser)))
          const stepped = raw ? JSON.parse(raw) : null
          if (stepped && stepped.ok) {
            options.logger?.info?.('[后台登录] 邮箱步骤已继续，等待密码框', {})
            form = await raceCancel(pid, ensureLoginForm(cdp, { timeoutMs: formTimeout }))
          }
        } catch (error) {
          if (error && error.code === 'BROWSER_LOGIN_CANCELLED') throw error
        }
      }
      if (!form.ok && hidden) {
        await revealIfHidden()
        form = await raceCancel(pid, ensureLoginForm(cdp, { timeoutMs: formTimeout }))
      }
      if (!form.ok) {
        // SPA 站可能没有 /login 路由（404/空白）：退回站点根，再点页面里的登录入口
        await raceCancel(pid, cdp.navigate(`${new URL(loginUrl).origin}/`))
        if (hidden) await revealIfHidden()
        form = await raceCancel(pid, ensureLoginForm(cdp, { timeoutMs: formTimeout }))
      }
    }
    const guard = startTitleGuard(cdp, provider.name || provider.id)
    // 已经登录的站常会重定向走 /login、或者根本不渲染密码框。此时仍要按老逻辑
    // 读一次 localStorage/sessionStorage/cookie：读到有效令牌就直接复用，
    // 绝不能因为「没有表单」就当作没有登录态、-force 一次重复登录把单点会话顶掉。
    const readWideTokens = async () => {
      try {
        const raw = await raceCancel(pid, cdp.evaluate(WIDE_READ))
        if (raw) {
          const parsed = JSON.parse(raw)
          const tokens = pickWideTokens((parsed && parsed.rows) || [])
          if (tokens) return { tokens, source: 'browser-login', url: parsed.url }
        }
      } catch (error) {
        if (error && error.code === 'BROWSER_LOGIN_CANCELLED') throw error
      }
      try {
        return await raceCancel(pid, cookieSession.read())
      } catch (error) {
        if (error && error.code === 'BROWSER_LOGIN_CANCELLED') throw error
        return null
      }
    }
    if (!form.ok && !knownCaptcha) {
      const existing = await readWideTokens()
      return {
        isClosed() { return Boolean(cdp?.closed) },
        getLastUrl() { return lastUrl || loginUrl },
        closeCause() {
          return {
            targetClosed: Boolean(cdp?.closed),
            processExited: Boolean(launched?.child && launched.child.exitCode !== null),
          }
        },
        async readTokens() { return existing },
        async fillAndSubmit() { return { ok: false, reason: form.reason } },
        async waitTurnstile() { return { ok: false, reason: '未找到登录表单，未进入验证码阶段' } },
        async formState() { return { ok: false, reason: form.reason || null } },
        async close() { try { guard.stop() } catch { /* 已停 */ } cdp?.close(); await launched.close() },
      }
    }
    // 只有显式要求「一开始就可见」才把窗口挪出来。默认静默：
    // 能自动过的站（Turnstile 等）全程不该有窗口闪一下，需要人时才由 takeOver 的 reveal 弹出。
    if (showWindow) {
      try { await cdp.revealWindow({ pid: launched.pid || null }) } catch { /* 挪不动就留在屏幕外 */ }
    }
    const readStoredTokens = async () => {
      try {
        const raw = await cdp.evaluate(WIDE_READ)
        if (raw) {
          let parsed = null
          try { parsed = JSON.parse(raw) } catch { parsed = null }
          if (parsed && parsed.url) lastUrl = parsed.url
          const rows = (parsed && parsed.rows) || []
          const tokens = pickWideTokens(rows)
          if (tokens) return { tokens, source: 'browser-login', url: parsed.url }
        }
      } catch { /* 页面导航中 evaluate 失败：继续试 Cookie 会话 */ }
      const cookie = await cookieSession.read().catch(() => null)
      if (cookie) {
        if (cookie.url) lastUrl = cookie.url
        return cookie
      }
      return null
    }
    return {
      isClosed() { return Boolean(cdp?.closed) },
      getLastUrl() { return lastUrl || loginUrl },
      closeCause() {
        return {
          targetClosed: Boolean(cdp?.closed),
          processExited: Boolean(launched?.child && launched.child.exitCode !== null),
        }
      },
      async formState() { return { ok: Boolean(form.ok), reason: form.reason || null } },
      async captchaType() {
        try {
          const raw = await cdp.evaluate(CAPTCHA_TYPE_SCRIPT)
          const state = raw ? JSON.parse(raw) : null
          return state || { type: 'none', challenge: '' }
        } catch { return { type: 'none', challenge: '' } }
      },
      async solveAltcha(challenge) {
        const solution = solveAltcha(challenge)
        if (!solution) return { ok: false, reason: 'altcha-failed' }
        try {
          const raw = await cdp.evaluate(altchaSubmitScript(solution.payload))
          const applied = raw ? JSON.parse(raw) : null
          return applied && applied.ok ? { ok: true, attempts: solution.attempts } : { ok: false, reason: 'altcha-failed' }
        } catch { return { ok: false, reason: 'altcha-failed' } }
      },
      async readTokens() { return readStoredTokens() },
      async syncRefreshCookie(value) { return cookieSession.sync(value) },
      async readUrl() {
        try {
          const raw = await cdp.evaluate(WIDE_READ)
          const url = raw ? JSON.parse(raw).url : ''
          if (url) lastUrl = url
          return url
        } catch { return '' }
      },
      async passwordEmpty() {
        try {
          const raw = await cdp.evaluate(PASSWORD_EMPTY_SCRIPT)
          const state = raw ? JSON.parse(raw) : null
          return Boolean(state && state.present && state.empty)
        } catch { return false }
      },
      async fillOnly(user, password) {
        try {
          const raw = await cdp.evaluate(fillScript(user, password, { submit: false }))
          const parsed = raw ? JSON.parse(raw) : null
          return { ok: Boolean(parsed && parsed.ok) }
        } catch { return { ok: false } }
      },
      async fillAndSubmit(user, password) {
        const raw = await cdp.evaluate(fillScript(user, password))
        const parsed = raw ? JSON.parse(raw) : null
        if (!parsed || !parsed.ok) return { ok: false, reason: (parsed && parsed.reason) || '填表失败' }
        return { ok: true }
      },
      async waitTurnstile(timeoutMs, opts = {}) {
        // 先等，等不到就自己点勾选框；点了还要人做就如实降级。
        // 同时盯着令牌：无验证码的站提交后 1~2 秒令牌就有，新令牌一到就别再等 Turnstile 了。
        const existingToken = String(opts.existingToken || '')
        return driveTurnstile(cdp, {
          timeoutMs: timeoutMs || 60000,
          probe: async () => {
            try {
              const found = await readStoredTokens()
              const access = found && found.tokens && found.tokens.accessToken
              return Boolean(access && String(access) !== existingToken)
            } catch { return false }
          },
        })
      },
      async captchaPassed() {
        try {
          const raw = await cdp.evaluate(CAPTCHA_PASSED_SCRIPT)
          const state = raw ? JSON.parse(raw) : null
          return Boolean(state && state.ok)
        } catch { return false }
      },
      async clickSubmit() {
        try {
          const raw = await cdp.evaluate(CLICK_SUBMIT_SCRIPT)
          const state = raw ? JSON.parse(raw) : null
          return Boolean(state && state.ok)
        } catch { return false }
      },
      async reveal() {
        // 1) 首选：就地解隐藏。启动时只是把窗口甩到屏幕外（--window-position=-2200,-2200），
        //    进程并没有被 -g 隐藏，所以 CDP 能直接把窗口挪回屏幕内（实测可靠，也不需要
        //    osascript 的辅助访问权限）。**不关实例、不重开**：验证码挑战、已填的表单全都留着。
        //    之前是「关掉隐藏实例 → 起一个可见实例」，用户实测结果就是窗口一闪没、又弹一个、
        //    重开的那个表单还没渲染好所以空着（只能手输密码），必须改掉。
        for (let i = 0; i < 3; i += 1) {
          const shown = await cdp.revealWindow({ pid: launched.pid || null }).catch(() => null)
          if (shown && shown.ok) {
            hidden = false
            // 不要再 `open -a "Google Chrome"`：macOS 会去激活**用户日常那个 Chrome**（面板所在），
            // 于是面板被顶到前面、过一会才被我们的窗口抢回来——用户实测「还没等我输入，
            // 它又把网关换出来了」。窗口已经在屏幕内并 Page.bringToFront 过，这就够了。
            return { ok: true, mode: 'unhide' }
          }
          await new Promise((resolve) => setTimeout(resolve, 700))
        }
        if (!hidden) return { ok: false, mode: 'already-visible' }
        // 2) 兜底：就地解隐藏失败（窗口已死/连接断了）才关掉重起一个可见实例——会丢页面状态，只在没办法时走
        try {
          const oldPid = launched.pid || null
          try { await launched.close() } catch { /* 已经退了 */ }
          if (oldPid) { try { await killPid(oldPid) } catch { /* ignore */ } }
          let lastError = null
          for (let attempt = 0; attempt < 2; attempt += 1) {
            try {
              const relaunch = await launchChrome({ chromePath: findChromePath(settings), profile, port: await freePort(), hidden: false })
              await waitForCdpPort(relaunch.port)
              const cdp2 = await Cdp.connect(await pageTarget(relaunch.port))
              await cdp2.navigate(loginUrl)
              cdp = cdp2
              launched = relaunch
              await cdp2.revealWindow({ pid: relaunch.pid || null }).catch(() => {})
              // macOS：激活 Chrome App，让刚搬出来的窗口真正到最前（窗口已在 120,120）
              if (process.platform === 'darwin') {
                try { spawn('open', ['-a', 'Google Chrome'], { stdio: 'ignore', detached: true }).unref?.() } catch { /* 激活失败不影响 */ }
              }
              // 重开成可见实例后自动把账号密码再填一次（不让用户对着空登录页自己敲）
              const cred = options.__credential || null
              let filled = false
              let fillError = null
              if (cred && cred.user && cred.password) {
                for (let i = 0; i < 2 && !filled; i += 1) {
                  if (i > 0) await new Promise((resolve) => setTimeout(resolve, 3000))
                  try {
                    if (!(await cdp2.evaluate(HAS_PASSWORD_INPUT_SCRIPT))) continue
                    const raw = await cdp2.evaluate(fillScript(cred.user, cred.password))
                    const parsed = raw ? JSON.parse(raw) : null
                    filled = Boolean(parsed && parsed.ok)
                  } catch (error) { fillError = String(error && error.message ? error.message : error) }
                }
              }
              hidden = false
              return { ok: true, mode: 'relaunch-visible', pid: relaunch.pid || null, refilled: filled, fillError }
            } catch (error) {
              lastError = error
              await new Promise((resolve) => setTimeout(resolve, 600))
            }
          }
          return { ok: false, mode: 'relaunch-failed', error: String(lastError && lastError.message ? lastError.message : lastError) }
        } catch (error) {
          return { ok: false, mode: 'failed', error: String(error && error.message ? error.message : error) }
        }
      },
      async readText() {
        try {
          return await cdp.evaluate(`(document.body ? document.body.innerText : '').replace(/\s+/g, ' ').slice(0, 200)`)
        } catch { return '' }
      },
      async close() {
        try { guard.stop() } catch { /* 已停 */ }
        // 先让 Chrome 自己退（localStorage 异步落盘），5s 不退才硬杀
        try { await closeChromeGracefully({ cdp, child: launched.child }) } catch { /* 兜底 */ }
        cdp?.close()
        await launched.close()
      },
      async debugShot(dir) {
        try {
          const shot = await cdp.send('Page.captureScreenshot', { format: 'png' }, { timeoutMs: 5000 })
          const url = (await cdp.evaluate('location.href')) || ''
          const text = (await cdp.evaluate(`(document.body?document.body.innerText:'').replace(/\s+/g,' ').slice(0,200)`)) || ''
          if (shot && shot.data) {
            const { writeFileSync } = await import('node:fs')
            const file = `${dir || profile}/last-error.png`
            writeFileSync(file, Buffer.from(shot.data, 'base64'))
            return { debugShot: file, url, text }
          }
          return { debugShot: null, url, text }
        } catch { return { debugShot: null, url: '', text: '' } }
      },
    }
  } catch (error) {
    cdp?.close()
    await launched.close()
    throw error
  }
}

/** 交给人接管中的站：finally 不关浏览器，等用户操作完再回收 */
const handoffs = new Set()

/**
 * 把这一站交给人：窗口留着（最多 manualTimeoutMs，默认 5 分钟），
 * 后台每 2 秒读一次令牌，读到就自动导入 + 续期，然后关窗口。
 */
async function takeOver({ reason, detail, captchaType, driver, providerId, options, existing }) {
  handoffs.add(providerId)
  // 记下「需要你验证一次」，通知中心据此提醒（同一到期周期只记一次）
  try { await markManualVerify(providerId, { reason: detail || '登录需要人机验证', expiresAt: options.__expiresAt || null }) } catch { /* 记不下不影响 */ }
  if (options.autoTriggered) await notifyAutoBrowserVerify(providerId, options)
  // 需要人动手时把窗口弹出来（默认是甩在屏幕外的）
  try { await driver.reveal?.() } catch { /* 弹不出来也要给人说明 */ }
  const envWait = Number(process.env.MANAGE_API_MANUAL_TIMEOUT_MS)
  const waitMs = Number(options.manualTimeoutMs) > 0
    ? Number(options.manualTimeoutMs)
    // 默认 10 分钟：用户实测在 5 分钟到点时正在填密码，窗口突然消失（原话「我正要填密码呢，结果那又消失了」）
    : (Number.isFinite(envWait) && envWait > 0 ? envWait : 600000)
  ;(async () => {
    const deadline = Date.now() + waitMs
    try { options.logger?.info?.('[后台登录] 接管开始', { waitMs }) } catch { /* ignore */ }
    const retryMs = Number(process.env.MANAGE_API_SUBMIT_RETRY_MS) > 0 ? Number(process.env.MANAGE_API_SUBMIT_RETRY_MS) : 8000
    const maxRetries = Number(process.env.MANAGE_API_SUBMIT_RETRIES) > 0 ? Number(process.env.MANAGE_API_SUBMIT_RETRIES) : 5
    let submitTries = 0
    let lastCheck = 0
    // 交人之后持续补填账号密码：站点 SPA 常把表单重渲染成空框（用户实测「怎么还让我输密码」），
    // 只要框是空的、而我们手里有凭据，就再填一次；用户自己打的字绝不覆盖。
    let fillTries = 0
    const maxFillTries = Number(process.env.MANAGE_API_REFILL_RETRIES) > 0 ? Number(process.env.MANAGE_API_REFILL_RETRIES) : 5
    // 抓到令牌后要标记：finally 里不许再写失败现场（截图/URL/文本），
    // 否则记录会变成 phase=captured 却挂着「请先完成人机检验」的旧页面文本（实测踩过）
    let captured = false
    let cancelled = false
    let closedByUser = false
    try {
      while (Date.now() < deadline) {
        // 用户点「取消」：立刻停轮询，不再写任何令牌/成功记录
        if (aborts.get(providerId)?.cancelled) { cancelled = true; break }
        throwIfCancelled(providerId)
        // 用户自己关掉了浏览器窗口：立即收尾并释放占位，否则会一直显示「正在等你验证」、无法重新登录
        if (driver.isClosed?.()) { closedByUser = true; break }
        // 密码框被站点重渲染成空 → 再填一次（只填不提交，免得验证码没过就被打回）
        if (!options.manual && fillTries < maxFillTries) {
          const cred = options.__credential || null
          try {
            if (cred && cred.user && cred.password && (await driver.passwordEmpty?.())) {
              const filled = await driver.fillOnly?.(cred.user, cred.password)
              fillTries += 1
              try { options.logger?.info?.('[后台登录] 补填账号密码', { round: fillTries, ok: Boolean(filled && filled.ok) }) } catch { /* ignore */ }
            }
          } catch { /* 补填失败不影响主循环 */ }
        }
        // 验证码通过后自动补点提交（人工只负责过验证，不必再自己点登录）
        if (!options.manual && submitTries < maxRetries && Date.now() - lastCheck >= retryMs) {
          lastCheck = Date.now()
          try {
            if (await driver.captchaPassed?.()) {
              submitTries += 1
              const ok = await driver.clickSubmit?.()
              try { options.logger?.info?.('[后台登录] 验证码已通过，补点登录', { round: submitTries, ok }) } catch { /* ignore */ }
            }
          } catch { /* 补点失败不影响主循环 */ }
        }
        let found = null
        try {
          found = await raceCancel(providerId, driver.readTokens())
        } catch (error) {
          if (error && error.code === 'BROWSER_LOGIN_CANCELLED') { cancelled = true; break }
          found = null
          if (driver.isClosed?.()) { closedByUser = true; break }
        }
        // 页面里可能还留着登录前的旧令牌：与库里相同就不算「登录成功」，继续等
        if (found && found.tokens && found.tokens.accessToken
          && existing && existing.tokens && existing.tokens.accessToken
          && String(found.tokens.accessToken) === String(existing.tokens.accessToken)) {
          found = null
        }
        if (found && found.tokens && found.tokens.accessToken) {
          try { options.logger?.info?.('[后台登录] 接管读到令牌', { source: found.source || found.key || 'unknown', tail: String(found.tokens.accessToken).slice(-6), len: String(found.tokens.accessToken).length }) } catch { /* ignore */ }
          await importProviderSession(providerId, {
            access_token: found.tokens.accessToken,
            ...(found.tokens.refreshToken ? { refresh_token: found.tokens.refreshToken } : {}),
            ...(found.tokens.userId ? { user: { id: found.tokens.userId } } : {}),
          })
          const chain = await runRenewChain(providerId, { reason: 'after-login', logger: options.logger })
          await syncRenewedRefreshCookie(driver, providerId, found.tokens.refreshToken)
          await mutate((live) => {
            const p = (live.providers || []).find((x) => x && x.id === providerId)
            if (!p) return
            p.manualVerifyNeeded = null
            // 成功就要记 captured：清掉失败现场（截图/URL/文本），别把成功写成 failed
            p.browserLogin = {
              at: nowIso(),
              phase: 'captured',
              captchaType: captchaType || null,
              closed: true,
              method: chain && chain.method ? chain.method : null,
              expiresAt: (chain && chain.expiresAt) || p.adminTokenExpiresAt || null,
            }
            // refresh 实测可用就写进探测证据：判档按「refresh 实测成功」给 auto，
            // 不因为曾经出现过验证码历史就把一个能自续的站压成 manual
            if (chain && chain.method === 'refresh') {
              p.longTermProbe = {
                phase: 'done',
                at: nowIso(),
                tier: 'auto',
                reason: '接管登录后 refresh 实测可用，可自动轮换续期',
                evidence: { browser: 'found-valid', refresh: 'ok', login: 'n/a' },
              }
            }
          })
          captured = true
          // 接管成功同样是「登录完成」：异步同步余额/分组，别让卡片停在「余额未同步」
          if (typeof options.onCaptured === 'function') {
            try {
              Promise.resolve(options.onCaptured({ providerId, reason: 'takeover' }))
                .catch((error) => options.logger?.warn?.(`[后台登录] 捕获后采集失败：${error && error.message ? error.message : error}`))
            } catch (error) {
              options.logger?.warn?.(`[后台登录] 捕获后采集失败：${error && error.message ? error.message : error}`)
            }
          }
          break
        }
        try { options.logger?.info?.('[后台登录] 接管轮询', { leftMs: deadline - Date.now() }) } catch { /* ignore */ }
        await new Promise((resolve) => setTimeout(resolve, Math.min(2000, Math.max(50, deadline - Date.now()))))
      }
    } catch (error) {
      // 取消会关掉 Chrome，正在跑的 CDP 调用随之抛错——那也是取消，不是失败
      if (aborts.get(providerId)?.cancelled || (error && error.code === 'BROWSER_LOGIN_CANCELLED')) cancelled = true
      else if (driver.isClosed?.()) closedByUser = true
      /* 后台捡不到就算了，用户还能点「去验证」 */
    } finally {
      // 取消/用户关窗：不抓失败现场，只把记录落成 cancelled（令牌一个字节没动），并立即释放占位
      if (cancelled || closedByUser) {
        try {
          await mutate((live) => {
            const p = (live.providers || []).find((x) => x && x.id === providerId)
            if (!p) return
            p.browserLogin = {
              at: nowIso(),
              phase: 'cancelled',
              reason: closedByUser ? 'browser-closed' : 'cancelled',
              detail: closedByUser
                ? `浏览器窗口或页面连接已断开（页面：${driver.getLastUrl?.() || '未知'}），已停止等待，可以重新登录`
                : '你点了取消，已停止等待（没有改动任何令牌）',
              step: 'manual-handoff',
              url: driver.getLastUrl?.() || null,
              captchaType: captchaType || null,
              closed: true,
              debugShot: null,
              debugUrl: null,
              debugText: null,
            }
          })
        } catch { /* 记不下来也不影响关窗 */ }
        try { options.logger?.info?.(closedByUser ? '[后台登录] 浏览器窗口被用户关闭，停止接管' : '[后台登录] 接管被取消', { providerId }) } catch { /* ignore */ }
        try { await driver.close?.() } catch { /* 关不掉也不拖死进程 */ }
        handoffs.delete(providerId)
        aborts.delete(providerId)
        return
      }
      // 失败才留现场（截图 + URL + 可见文本）；成功就把旧现场清掉，别让记录自相矛盾
      try {
        const dbg = captured ? null : await driver.debugShot?.()
        if (captured) {
          await mutate((live) => {
            const p = (live.providers || []).find((x) => x && x.id === providerId)
            if (!p || !p.browserLogin) return
            p.browserLogin = { ...p.browserLogin, debugShot: null, debugUrl: null, debugText: null }
          })
        }
        if (dbg) {
          await mutate((live) => {
            const p = (live.providers || []).find((x) => x && x.id === providerId)
            if (!p) return
            p.browserLogin = {
              ...(p.browserLogin || {}),
              at: nowIso(),
              phase: p.browserLogin && p.browserLogin.phase ? p.browserLogin.phase : 'timeout',
              debugShot: dbg.debugShot || null,
              debugUrl: dbg.url || null,
              debugText: dbg.text || null,
            }
          })
        }
      } catch { /* 抓不到现场也不影响关窗 */ }
      try { options.logger?.info?.('[后台登录] 接管结束，关闭窗口') } catch { /* ignore */ }
      try { await driver.close?.() } catch { /* 关不掉也不拖死进程 */ }
      // 接管成功同样是「登录完成」：把用户的浏览器还回前台（取消/超时不还，免得打扰）
      if (captured) reactivateUserChrome(options)
      handoffs.delete(providerId)
      aborts.delete(providerId)
    }
  })()
  options.__phase = 'needs-manual'
  return {
    phase: 'needs-manual',
    reason,
    captchaType: captchaType || 'unknown',
    expiresAt: null,
    chain: null,
    keepOpen: true,
    sessionId: `bl-${providerId}-${Date.now()}`,
    manualUrl: options.manualUrl || '',
    detail: `${detail}（窗口最多保留 ${Math.round(waitMs / 60000)} 分钟，你完成后令牌会自动读回）`,
  }
}

/**
 * 跑一次「后台真实 Chrome 登录」。
 *
 * @returns {Promise<{phase:'captured'|'needs-manual'|'failed', reason:string,
 *   expiresAt:string|null, chain:any, detail:string}>}
 */
export async function runBrowserLogin(providerId, options = {}) {
  // 交接（窗口留给人）期间 inflight 已经被 finally 释放了，但接管循环还在跑：
  // 只查 inflight 的话用户再点一次就会起第二个 Chrome、第二个轮询循环（实测：窗口「又弹了一个」）。
  if (inflight.has(providerId) || handoffs.has(providerId)) {
    const error = new Error(handoffs.has(providerId)
      ? '这个站正在等你完成一次验证（窗口已经弹出），完成或等它超时再来'
      : '这个站正在用浏览器登录，等它结束再试')
    error.code = 'BROWSER_LOGIN_BUSY'
    throw error
  }
  inflight.add(providerId)
  // 注册「可中止」记录要**在第一条 await 之前**：否则用户刚点完「自动登录」就点取消，
  // 这段时间还没有记录，取消会得到 404「没有在跑」，等于点了没用。
  // close 用可后绑的 driverRef（浏览器起好之后再接上）。
  let driverRef = null
  let releaseCancel = null
  const cancelSignal = new Promise((resolve) => { releaseCancel = resolve })
  aborts.set(providerId, {
    cancelled: false,
    signal: cancelSignal,
    release: releaseCancel,
    close: async () => { try { if (driverRef) await driverRef.close?.() } catch { /* 关不掉也要让流程收尾 */ } },
  })
  // 记录起点：已知需人工的站要在「启动 → 交人」之间卡一个硬上限（默认 15 秒）
  if (!(Number(options.__startedAt) > 0)) options.__startedAt = Date.now()
  let driver = null
  try {
    const db = await readDb()
    // 成功关窗后要不要把用户的 Chrome 还回前台（开关默认开；测试可显式传 false）
    if (options.__activateOnDone === undefined) {
      options.__activateOnDone = !(db.settings && db.settings.activateBrowserOnLoginDone === false)
    }
    const provider = (db.providers || []).find((p) => p && p.id === providerId)
    if (!provider) throw new Error('站点不存在')
    options.__providerName = provider.name || providerId
    const manualMode = options.manual === true
    if (manualMode) options.forceVisible = true
    // 用户可一键关掉「后台浏览器登录」（默认开）：关掉就不起任何浏览器
    if (db.settings && db.settings.browserLoginEnabled === false) {
      options.__phase = 'needs-manual'
      return {
        phase: 'needs-manual',
        reason: 'disabled-by-setting',
        expiresAt: null,
        chain: null,
        detail: '后台浏览器登录已在设置里关闭：请点「手动登录」手动登录一次，或把设置里的开关打开',
      }
    }
    const input = options.credential || {}
    const inputUser = input.user ? String(input.user).trim() : ''
    const inputPassword = input.password ? String(input.password) : ''
    // 填一次就记住：带了账号+密码就立刻加密存库（**不管这次登录成不成功**），下次不用重输
    if (inputUser && inputPassword) {
      try {
        const enc = await encryptSecret(JSON.stringify({ user: inputUser, password: inputPassword }))
        await mutate((live) => {
          const p = (live.providers || []).find((x) => x && x.id === providerId)
          if (!p) return
          p.loginCred = enc
          p.loginUserName = inputUser   // 只存用户名（明文），密码绝不外露
        })
      } catch { /* 存不下不影响本次 */ }
    }
    const supplied = inputUser || inputPassword
      ? { user: inputUser, password: inputPassword }
      : null
    // 两步登录页（X-AI）自动登录时，第一步要填邮箱；先把已知用户名交给驱动
    if (!options.__loginUser) {
      let loginUserHint = supplied?.user || ''
      if (!loginUserHint && provider.loginCred) {
        try {
          const stored = JSON.parse(await decryptSecret(provider.loginCred))
          loginUserHint = stored?.user ? String(stored.user).trim() : ''
        } catch { /* 解不开就交给人工窗口 */ }
      }
      options.__loginUser = loginUserHint
    }
    // 硬规则：没有账号密码（库里没有、本次也没带）就不启动浏览器。
    // 例外：用户明确点了「手动登录」——窗口本来就是给他手动操作的，不需要预先有凭据。
    if (!provider.loginCred && !supplied && !manualMode) {
      options.__phase = 'needs-credentials'
      return {
        phase: 'needs-credentials',
        reason: 'no-credentials',
        captchaType: null,
        expiresAt: null,
        chain: null,
        detail: '先在账号密码区填一次账号密码：没有凭据不会启动后台浏览器',
      }
    }
    // 令牌还新鲜就先别登：这类站是**单点会话**，同一账号再登一次会把刚拿到的令牌顶掉
    // （用户实测 2026-12-07：16:53 登录成功、17:04 又点了一次，第二次直接把第一枚令牌作废）
    //
    // 例外：刷新令牌已经明确失效（invalid refresh token / sessionDead）时必须真登一次——
    // 否则用户点「自动登录」只会得到一个「令牌还有效，不用登」的空结果，失败状态永远清不掉。
    {
      const renewError = String(provider.tokenRenewError || '')
      const refreshDead = Boolean(provider.sessionDead)
        || /invalid.?refresh|invalid_grant|REFRESH_TOKEN_INVALID/i.test(renewError)
      const expiresAt = provider.adminTokenExpiresAt ? Date.parse(provider.adminTokenExpiresAt) : NaN
      const freshEnough = Number.isFinite(expiresAt) && expiresAt - Date.now() > 10 * 60 * 1000
      if (!manualMode && !refreshDead && provider.tokenStatus === 'ok' && freshEnough) {
        const token = await revealAdminToken(providerId).catch(() => null)
        const check = token ? await verifyBrowserToken(provider, { accessToken: token }).catch(() => null) : null
        // verifyBrowserToken 返回的是字符串：'found-valid' | 'found-invalid' | 'unknown'
        if (check === 'found-valid') {
          options.__phase = 'captured'
          return {
            phase: 'captured',
            reason: 'already-valid',
            captchaType: provider.captchaKind || null,
            expiresAt: provider.adminTokenExpiresAt,
            chain: null,
            detail: '刚才已经登录成功，这枚令牌现在仍然有效，不用再登一次（这个站是单点会话，重复登录会把刚拿到的令牌顶掉）',
          }
        }
      }
    }
    // 已知这个站要人过验证：一开始就用可见窗口，省掉 park→reveal 那一圈
    const knownHard = knownHardCaptchaOf(provider)
    if (knownHard) {
      options.forceVisible = true
      if (options.autoTriggered) await notifyAutoBrowserVerify(providerId, options)
    }
    options.__knownCaptcha = knownHard
    driver = options.driver ? options.driver({ provider, settings: db.settings || {} }) : await realDriver({
      provider,
      settings: db.settings || {},
      onPhase: options.onPhase,
      options,
    })
    if (!driver) throw new Error('浏览器驱动不可用')
    driverRef = driver
    options.__step = options.__step || 'browser-ready'
    // 起浏览器的过程中被打过取消：接上 close 之后立刻收尾（finally 会关掉它）
    throwIfCancelled(providerId)
    throwIfBrowserClosed(driver)

    const adopt = async (tokens, reason) => {
      // 浏览器里这份就是库里同一枚有效令牌：别再写库、别再轮换 refresh。
      // 单点会话站重复导入会把自己的令牌顶掉（用户实测），只读校验通过就直接收工。
      let current = null
      const sameAsStored = await isSameAsStoredToken(providerId, tokens)
      if (sameAsStored) {
        current = { expiresAt: provider.adminTokenExpiresAt || tokens.expiresAt || null }
      } else {
        current = await importProviderSession(providerId, {
          access_token: tokens.accessToken,
          ...(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
          ...(tokens.userId ? { user: { id: tokens.userId } } : {}),
        })
      }
      const chain = await runRenewChain(providerId, { reason: 'after-login', logger: options.logger })
      await syncRenewedRefreshCookie(driver, providerId, tokens.refreshToken)
      // 导入了不等于站点认：再只读校验一次。站不认就别报「已导入成功」——
      // 用户实测那次就是这样：界面写「已自动登录并导入」，实际 tokenStatus=invalid。
      // 注意：refresh 失败但 access token 本身有效（校验通过）仍算 captured，不要误判。
      let afterVerdict = 'unknown'
      try {
        const fresh = await revealAdminToken(providerId)
        if (fresh) {
          afterVerdict = await raceCancel(providerId, Promise.resolve(verifyToken(provider, { accessToken: fresh, refreshToken: null })))
        }
      } catch { afterVerdict = 'unknown' }
      if (afterVerdict === 'found-invalid') {
        options.logger?.warn?.('[后台登录] 导入了但站点不认（401），改为交人验证', { reason })
        options.__captchaType = options.__captchaType || null
        return await takeOver({
          reason: 'captured-token-invalid',
          detail: '读到的令牌站点不认（401）：请在弹出的窗口里过一次验证，完成后会自动读回新令牌',
          captchaType: options.__captchaType || null,
          driver,
          providerId,
          options,
          existing: null,
        })
      }
      await mutate((live) => {
        const p = (live.providers || []).find((x) => x && x.id === providerId)
        if (!p) return
        p.manualVerifyNeeded = null
        p.browserSync = {
          phase: 'synced',
          at: nowIso(),
          error: null,
          source: 'browser-login',
          expiresAt: (current && current.expiresAt) || p.adminTokenExpiresAt || null,
        }
        // 后台浏览器登录实测成功：写进探测证据，档位按「账号登录实测成功」给 auto/background
        const prev = p.longTermProbe && typeof p.longTermProbe === 'object' ? p.longTermProbe : {}
        const prevEv = prev.evidence && typeof prev.evidence === 'object' ? prev.evidence : {}
        p.longTermProbe = {
          phase: 'done',
          at: nowIso(),
          tier: 'auto',
          reason: '浏览器自动登录实测成功',
          evidence: { browser: prevEv.browser || 'n/a', refresh: prevEv.refresh || 'n/a', login: 'ok' },
        }
      })
      options.__phase = 'captured'
      // 拿到新令牌就顺手同步余额/分组：用户实测「登录完之后上面显示余额未同步」——
      // 之前只有「导入会话」那条路会采集，浏览器登录成功后卡片一直挂着旧数据
      if (typeof options.onCaptured === 'function') {
        try {
          Promise.resolve(options.onCaptured({ providerId, reason }))
            .catch((error) => options.logger?.warn?.(`[后台登录] 捕获后采集失败：${error && error.message ? error.message : error}`))
        } catch (error) {
          options.logger?.warn?.(`[后台登录] 捕获后采集失败：${error && error.message ? error.message : error}`)
        }
      }
      return {
        phase: 'captured',
        reason,
        captchaType: options.__captchaType || null,
        expiresAt: (chain && chain.expiresAt) || (current && current.expiresAt) || null,
        chain: chain
          ? { ok: Boolean(chain.ok), method: chain.method || null, final: chain.final || null, steps: (chain.steps || []).map((s) => ({ name: s.name, ok: s.ok, error: s.error })) }
          : null,
        detail: reason === 'already-logged-in'
          ? (manualMode
              ? '浏览器里已经是登录状态，已直接复用现有登录态；如果要换账号，请先点「清除浏览器配置」再登录'
              : '浏览器里已经是登录状态，已直接读回令牌并续期')
          : '已自动填表登录成功，令牌已导入并续期',
      }
    }

    // 1) 已经是登录态 → 先只读校验站点认不认，再决定要不要当成「已登录」
    //
    // 用户实测（2026-12-07）：codexpert 的独立 profile 里留着一枚「没过期但已被站点 401 作废」
    // 的旧令牌（单点会话站点，新登录会顶掉旧的）。原来只看「过没过期」就直接 adopt，
    // 于是跳过登录和验证码，最后 tokenStatus=invalid——用户看到的「怎么没让我过验证码」。
    const verifyToken = typeof options.verifyToken === 'function'
      ? options.verifyToken
      : (prov, tkns) => verifyBrowserToken(prov, tkns)
    options.__step = 'existing-token'
    const existing = await driver.readTokens()
    throwIfBrowserClosed(driver)
    if (existing && existing.tokens && existing.tokens.accessToken) {
      const exp = existing.tokens.expiresAt ? Date.parse(existing.tokens.expiresAt) : NaN
      const notExpired = !Number.isFinite(exp) || exp > Date.now()
      if (notExpired) {
        let verdict = 'unknown'
        try { verdict = await raceCancel(providerId, Promise.resolve(verifyToken(provider, existing.tokens))) } catch { verdict = 'unknown' }
        throwIfBrowserClosed(driver)
        if (verdict === 'found-invalid') {
          // 站点不认这枚令牌：当它不存在，继续走真实登录（会进验证码 / 交人那条路）
          options.logger?.info?.('[后台登录] 旧令牌站点不认（401），改走真实登录', { captchaType: options.__captchaType || null })
        } else {
          // 校验通过，或这次没验成（网络/端点不在）→ 沿用原行为：没过期就当已登录
          if (verdict === 'unknown') options.logger?.info?.('[后台登录] 旧令牌没法校验，按未过期直接用', {})
          return await adopt(existing.tokens, 'already-logged-in')
        }
      }
    }

    // 手动登录：窗口已经打开并交给用户，不再代填账号密码、不代点提交，
    // 后台只每 2 秒读一次令牌；用户走完（包括两步登录）后自动导入并续期。
    if (manualMode) {
      options.__step = 'manual-handoff'
      return await takeOver({
        reason: 'manual-login',
        detail: '请在弹出的窗口里手动完成登录/验证，完成后会自动读回令牌并续期',
        captchaType: knownHard || provider.captchaKind || null,
        driver,
        providerId,
        options,
        existing,
      })
    }

    // 2) 没有账号密码（库里没有、本次也没带）→ 只能让用户手动
    if (!provider.loginCred && !supplied) {
      if (manualMode) {
        return await takeOver({
          reason: 'manual-login',
          detail: '浏览器里没有这个站的登录态：请在弹出的窗口里手动登录，完成后会自动读回令牌',
          captchaType: knownHard || null,
          driver,
          providerId,
          options,
          existing,
        })
      }
      options.__phase = 'needs-manual'
      return { phase: 'needs-manual', reason: 'no-credentials', expiresAt: null, chain: null, detail: '这个站没存账号密码，请先在面板填一次，或点「手动登录」手动登录' }
    }
    let stored = null
    if (provider.loginCred) {
      try { stored = JSON.parse(await decryptSecret(provider.loginCred)) } catch { stored = null }
    }
    let credential = null
    if (supplied && supplied.user && supplied.password) credential = { user: supplied.user, password: supplied.password }
    else if (supplied && supplied.user && stored && stored.password) credential = { user: supplied.user, password: stored.password }
    else if (stored && stored.user && stored.password) credential = { user: stored.user, password: stored.password }
    if (!credential || !credential.user || !credential.password) {
      if (manualMode) {
        return await takeOver({
          reason: 'manual-login',
          detail: '账号密码解不开：请在弹出的窗口里手动登录，完成后会自动读回令牌',
          captchaType: knownHard || null,
          driver,
          providerId,
          options,
          existing,
        })
      }
      options.__phase = 'needs-manual'
      return { phase: 'needs-manual', reason: 'no-credentials', expiresAt: null, chain: null, detail: '账号密码解不开，请重新填一次' }
    }

    options.__credential = credential

    // 3) 已知这个站要人过验证（上次探测到或用户标注）→ 不再探测、不再等验证码自己过，
    //    直接把窗口给他并填好账号密码。用户实测：标着 image 却在运行时探成 none，
    //    于是白等 60 秒 Turnstile，窗口还被我 park 在屏幕外，得他自己拖回来。
    if (knownHard && HARD_CAPTCHA_KINDS.has(knownHard)) {
      throwIfCancelled(providerId)
      const formState = (await driver.formState?.().catch(() => null)) || { ok: false, reason: null }
      // 尽力填一次：表单没渲染出来也算填过（页面可能晚一点出来、用户也能自己补），
      // 但绝不为了等表单把交人拖后——这条路径的窗口反正是给他的
      const submittedEarly = credential
        ? await driver.fillAndSubmit(credential.user, credential.password).catch(() => ({ ok: false }))
        : { ok: false }
      try {
        await mutate((live) => {
          const hit = (live.providers || []).find((x) => x && x.id === providerId)
          if (hit) hit.tokenCaptchaAt = nowIso()
        })
      } catch { /* 记不下来不影响本次登录 */ }
      options.__captchaType = knownHard
      options.logger?.info?.('[后台登录] 已知需人工验证，跳过探测直接交人', {
        captchaKind: knownHard,
        filled: Boolean(submittedEarly && submittedEarly.ok),
      })
      // 可量化：下次核对「标注了 image 还是等 60 秒」时直接看这两个数
      const elapsedMs = Date.now() - (Number(options.__startedAt) || Date.now())
      options.logger?.info?.('[后台登录] 已知需人工，交人耗时', { ms: elapsedMs, form: formState.ok ? 'ok' : 'missing' })
      return await takeOver({
        reason: `captcha-known-${knownHard}`,
        detail: `这个站上次就确认要人工过${CAPTCHA_LABEL[knownHard] || '人机验证'}，已经直接给你打开窗口，账号密码已尽力填好`,
        captchaType: knownHard,
        driver,
        providerId,
        options,
        existing,
      })
    }

    // 4) 没标注过的站才探测。SPA 的验证码组件是异步渲染的，一次读往往就是 none
    //    （codexpert 实测），给它几秒再下结论。
    //    已经人工标注过类型（none / turnstile）的站按标注走——界面写着「标一次就不再探测」，
    //    之前只有需人工类（image/slider/altcha）跳过探测，标了 none 的站还要白探 8 秒。
    options.__step = 'captcha-detect'
    const declaredKind = String((provider && provider.captchaKind) || '').trim().toLowerCase()
    const captcha = declaredKind === 'none' || declaredKind === 'turnstile'
      ? { type: declaredKind, challenge: '' }
      : await detectCaptchaKind(driver, { ...options, providerId })
    options.logger?.info?.('[后台登录] captcha-detected', { type: captcha.type })
    // 一旦发现这个站登录要人机验证，就记下来：判档时「有账号密码」不能算自动
    if (captcha.type && captcha.type !== 'none') {
      try {
        await mutate((live) => {
          const hit = (live.providers || []).find((x) => x && x.id === providerId)
          if (hit) hit.tokenCaptchaAt = nowIso()
        })
      } catch { /* 记不下来不影响本次登录 */ }
    }
    options.__captchaType = captcha.type
    const manual = (reason, detail) => takeOver({ reason, detail, captchaType: captcha.type, driver, providerId, options, existing })

    if (captcha.type === 'slider') {
      return await manual('captcha-slider', '这个站是滑块/拼图验证：请在弹出的窗口里拖一下完成，完成后会自动读取令牌')
    }
    if (captcha.type === 'image') {
      return await manual('captcha-image', '这个站是图片/点选验证：请在弹出的窗口里完成，完成后会自动读取令牌')
    }

    options.__step = 'fill-submit'
    const submitted = await raceCancel(providerId, driver.fillAndSubmit(credential.user, credential.password))
    if (!submitted || !submitted.ok) {
      const why = (submitted && submitted.reason) || 'form-not-found-after-wait'
      const known = ['form-not-found-after-wait', 'login-click-missing'].includes(why) ? why : 'form-not-found-after-wait'
      return await manual('login-form-not-found', `没找到可登录的表单（${
        known === 'login-click-missing' ? '页面上连「登录」入口都没有，站点可能改了登录页结构' : '等了 30 秒表单也没渲染出来，可能被风控挡了'
      }）：请在弹出的窗口里手动完成登录`)
    }

    if (captcha.type === 'altcha') {
      // ALTCHA 是纯计算题：程序自己算 proof-of-work，算不出来才交人
      const solved = await raceCancel(providerId, driver.solveAltcha?.(captcha.challenge))
      if (!solved || !solved.ok) return await manual('altcha-failed', 'ALTCHA 自算没成功：请在弹出的窗口里手动完成一次')
    } else if (captcha.type === 'turnstile' || captcha.type === 'none') {
      // 等 Turnstile 出 token。无验证码的站（type=none）由真实驱动边等边看 localStorage：
      // 提交后令牌 1~2 秒就写好了，拿到就提前返回——以前会为等一个不存在的 Turnstile
      // 空转到 60 秒超时再交人（实测无验证码站白转 70.9 秒，其实 10 秒时令牌已到手）。
      const existingToken = existing && existing.tokens && existing.tokens.accessToken
        ? String(existing.tokens.accessToken)
        : ''
      options.__step = 'wait-captcha'
      let turnstile = await raceCancel(providerId, driver.waitTurnstile(options.turnstileTimeoutMs || 60000, { existingToken }))
      if (turnstile.reason === 'browser-closed' || driver.isClosed?.()) throw browserClosedError()
      if (!turnstile.ok && turnstile.reason === 'turnstile-timeout') {
        // 有些站的 Turnstile 在屏幕外窗口里不出 token：把窗口挪出来再给它一次机会（仍然自动，不用人点）
        try { await driver.reveal?.() } catch { /* 挪不动就按原失败处理 */ }
        turnstile = await raceCancel(providerId, driver.waitTurnstile(Math.min(options.turnstileTimeoutMs || 30000, 30000), { existingToken }))
        if (turnstile.reason === 'browser-closed' || driver.isClosed?.()) throw browserClosedError()
      }
      if (!turnstile.ok) {
        const why = turnstile.reason === 'turnstile-interactive' ? 'turnstile-interactive' : 'turnstile-timeout'
        return await manual(why, why === 'turnstile-interactive'
          ? `点了 ${turnstile.clicks || 0} 次 Turnstile，站点仍要求人完成图片/勾选确认`
          : `等了 ${Math.round((options.turnstileTimeoutMs || 60000) / 1000)} 秒、点了 ${turnstile.clicks || 0} 次也没出 token`)
      }
    }

    // 兜底判定：提交后 15 秒还没有令牌——页面像验证码就立刻交人，否则提前结束（别干等 5 分钟）
    {
      options.__step = 'wait-token'
      const quickDeadline = Date.now() + (options.quickFallbackMs || 15000)
      let quick = null
      let mainSubmitTries = 0
      let mainLastCheck = 0
      const mainRetryMs = Number(process.env.MANAGE_API_SUBMIT_RETRY_MS) > 0 ? Number(process.env.MANAGE_API_SUBMIT_RETRY_MS) : 5000
      const mainMaxRetries = Number(process.env.MANAGE_API_SUBMIT_RETRIES) > 0 ? Number(process.env.MANAGE_API_SUBMIT_RETRIES) : 5
      while (Date.now() < quickDeadline) {
        throwIfCancelled(providerId)
        throwIfBrowserClosed(driver)
        // 验证码已通过但仍无令牌 → 自动补点提交（人工只过验证，不用再点登录）
        if (mainSubmitTries < mainMaxRetries && Date.now() - mainLastCheck >= mainRetryMs) {
          mainLastCheck = Date.now()
          try {
            if (await driver.captchaPassed?.()) {
              mainSubmitTries += 1
              const ok = await driver.clickSubmit?.()
              try { options.logger?.info?.('[后台登录] 验证码已通过，补点登录', { round: mainSubmitTries, ok }) } catch { /* ignore */ }
            }
          } catch { /* 补点失败继续等 */ }
        }
        quick = await raceCancel(providerId, driver.readTokens()).catch(() => null)
        throwIfBrowserClosed(driver)
        if (quick && quick.tokens && quick.tokens.accessToken) break
        await new Promise((resolve) => setTimeout(resolve, 1000))
      }
      if (!(quick && quick.tokens && quick.tokens.accessToken)) {
        const text = String((await driver.readText?.()) || '')
        options.logger?.warn?.('[后台登录] 15s 无令牌', { text: text.slice(0, 80) })
        if (/人机|验证码|验证|verify|captcha|滑块|拖/i.test(text)) {
          return await manual('captcha-detected', '页面停在验证环节：请在弹出的窗口里完成验证')
        }
        // 还在登录页/还有密码框 → 窗口留给人，别自己关掉（实测 rapid：转半天窗口一闪就没了）
        const url = String((await driver.readUrl?.()) || '')
        if (/\/login|signin|sign-in/i.test(url)) {
          return await manual('login-not-completed', '页面还停在登录页：请在弹出的窗口里完成验证/登录')
        }
        return await manual('login-not-completed', '提交后 15 秒没有拿到新令牌，也没有检测到验证码环节：请在弹出的窗口里检查页面提示并手动完成登录')
      }
    }

    // 有些站要求「先过验证码、登录按钮才真正生效」：验证码过了再提交一次。
    // 对第一遍就成功的站，这次重复提交无害（页面只是重新走一遍登录）。
    throwIfBrowserClosed(driver)
    try { await driver.fillAndSubmit(credential.user, credential.password) } catch { /* 重复提交失败不致命 */ }

    // 4) 等登录写回令牌（提交后站点自己调登录接口，把 token 写进 localStorage）
    options.__step = 'wait-token'
    const after = await (async () => {
      const deadline = Date.now() + (options.loginTimeoutMs || 60000)
      while (Date.now() < deadline) {
        throwIfCancelled(providerId)
        throwIfBrowserClosed(driver)
        const found = await raceCancel(providerId, driver.readTokens())
        if (found && found.tokens && found.tokens.accessToken
          && String(found.tokens.accessToken) !== String(existing && existing.tokens && existing.tokens.accessToken)) {
          return found
        }
        await new Promise((resolve) => setTimeout(resolve, 800))
      }
      return null
    })()
    if (!after) {
      let hint = ''
      try { hint = (await driver.readText?.()) || '' } catch { hint = '' }
      return await manual('login-not-completed', `页面提交了但没拿到新令牌（可能账号密码不对、验证码没被接受、或被风控）${hint ? `；页面提示：${hint}` : ''}。请在弹出的窗口里手动完成登录`)
    }
    options.__step = 'adopt'
    const done = await adopt(after.tokens, 'login-submitted')
    // 本次带上来的账号密码，成功后就存下来（下次不必再输）；明文只在内存里
    if (supplied) {
      try {
        const enc = await encryptSecret(JSON.stringify(supplied))
        await mutate((live) => {
          const p = (live.providers || []).find((x) => x && x.id === providerId)
          if (p) p.loginCred = enc
        })
      } catch { /* 存不下不影响本次登录结果 */ }
    }
    return done
  } catch (error) {
    const stepName = STEP_LABEL[options.__step] || options.__step || '未知阶段'
    const pageUrl = driver?.getLastUrl?.() || ''
    const where = `阶段：${stepName}${pageUrl ? `；页面：${pageUrl}` : ''}`
    // 取消不是失败：一个字节都不写库（令牌/到期时间保持原样），只回报 cancelled
    const closedByUser = Boolean((error && error.code === 'BROWSER_LOGIN_CLOSED') || driver?.isClosed?.())
    if (closedByUser) {
      const cause = driver?.closeCause?.() || {}
      const causeText = cause.processExited && !cause.targetClosed
        ? '浏览器进程已退出'
        : cause.targetClosed && !cause.processExited
          ? '浏览器页面连接已断开（可能是页面跳转、标签页被关闭或浏览器退出）'
          : '浏览器窗口已关闭'
      const detail = `${causeText}（${where}）。已停止等待，没有改动令牌；可点「手动登录」重试，或展开下方「粘贴令牌导入」。`
      options.__phase = 'cancelled'
      options.__reason = 'browser-closed'
      options.__detail = detail
      try { options.logger?.info?.('[后台登录] 浏览器连接已关闭', { providerId, step: options.__step, url: pageUrl, ...cause }) } catch { /* ignore */ }
      return {
        phase: 'cancelled',
        reason: 'browser-closed',
        captchaType: options.__captchaType || null,
        expiresAt: null,
        chain: null,
        step: options.__step || null,
        url: pageUrl || null,
        detail,
      }
    }
    const cancelled = Boolean((error && error.code === 'BROWSER_LOGIN_CANCELLED') || aborts.get(providerId)?.cancelled)
    if (cancelled) {
      options.__phase = 'cancelled'
      options.__reason = 'cancelled'
      options.__detail = '你点了取消，已关掉后台浏览器（没有改动任何令牌）'
      try { options.logger?.info?.('[后台登录] 已取消', { providerId }) } catch { /* ignore */ }
      return {
        phase: 'cancelled',
        reason: 'cancelled',
        captchaType: options.__captchaType || null,
        expiresAt: null,
        chain: null,
        detail: options.__detail,
      }
    }
    const message = String(error && error.message ? error.message : error)
    const captcha = isCaptchaError(message)
    options.__phase = 'failed'
    options.__detail = `浏览器自动登录失败：${message}（${where}）。可点「手动登录」重试，或展开下方「粘贴令牌导入」。`
    return {
      phase: 'failed',
      reason: captcha ? 'captcha' : 'browser-error',
      expiresAt: null,
      chain: null,
      detail: options.__detail,
    }
  } finally {
    // 交人接管（keepOpen）时窗口要留着给用户操作，由 takeOver 的后台循环负责关
    try { options.logger?.info?.('[后台登录] finally', { handingOff: handoffs.has(providerId) }) } catch { /* 日志失败不影响 */ }
    if (!handoffs.has(providerId)) {
      try { await driver?.close?.() } catch { /* 关不掉也别把整个调用拖死 */ }
      // 成功后把用户的浏览器还回前台（独立实例一关，焦点就掉了，面板被压在后面）
      if (options.__phase === 'captured') reactivateUserChrome(options)
      try {
        await mutate((live) => {
          const p = (live.providers || []).find((x) => x && x.id === providerId)
          if (!p) return
          // 只记结论：什么时候、哪一步、哪种验证码、进程是否已关；不含任何凭据
          p.browserLogin = {
            at: nowIso(),
            phase: options.__phase || 'unknown',
            reason: options.__reason || null,
            detail: options.__detail || null,
            step: options.__step || null,
            url: driver?.getLastUrl?.() || null,
            captchaType: options.__captchaType || null,
            closed: true,
          }
        })
      } catch { /* 记录失败不影响结果 */ }
    }
    // 兜底：扫一遍我们 profile 目录下的孤儿 Chrome（只认 --user-data-dir 在我们目录下的）
    // 注意：交人接管时窗口正留着给用户操作，这次绝不能扫，否则会把交接中的实例一起杀掉
    if (!handoffs.has(providerId)) {
      try {
        const { reapOurChrome } = await import('./chrome-reaper.js')
        options.__swept = (await reapOurChrome({ home: process.env.MANAGE_API_HOME, profileDir: profileDirOf(providerId) })).killed
      } catch { /* 扫不掉也不影响结果 */ }
    }
    inflight.delete(providerId)
    // 交人接管时窗口还留着，可中止记录要留到接管结束（用户那时点取消也要能关掉窗口）
    if (!handoffs.has(providerId)) aborts.delete(providerId)
  }
}

/** 这个站现在有没有在跑后台登录（含「窗口留给人」的交接期，路由用它回 409） */
export function isBrowserLoginActive(providerId) {
  return inflight.has(providerId) || handoffs.has(providerId)
}

/** 供测试与排障：清掉并发标记（含「窗口留给人」的交接标记，否则顺序登录会被判 BUSY） */
export function resetBrowserLoginsForTest() {
  inflight.clear()
  handoffs.clear()
  aborts.clear()
}
