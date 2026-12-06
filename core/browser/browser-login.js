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

import { readDb, mutate, decryptSecret } from '../store/store.js'
import { importProviderSession, isCaptchaError } from '../model/inventory.js'
import { runRenewChain } from './renew-chain.js'
import { pickTokens } from './chrome-local-storage.js'
import {
  findChromePath, freePort, profileDirOf, launchChrome, waitForCdpPort, pageTarget, Cdp,
} from './chrome-cdp.js'

const inflight = new Set()
const nowIso = () => new Date().toISOString()

/** 读页面 localStorage 里的令牌（键名各站不同，复用 pickTokens 归一化） */
const READ_STORAGE = `(() => {
  const out = [];
  try {
    for (let i = 0; i < localStorage.length; i += 1) {
      const key = localStorage.key(i);
      out.push({ key, value: localStorage.getItem(key) || '' });
    }
  } catch (e) { return JSON.stringify({ error: String(e && e.message || e) }); }
  return JSON.stringify({ entries: out });
})()`

const TURNSTILE_STATE = `(() => {
  const nodes = [...document.querySelectorAll('[name="cf-turnstile-response"], textarea[name^="cf-chl-widget"]')];
  const lens = nodes.map((n) => (n.value || '').length).filter((n) => n > 0);
  return JSON.stringify({ tokenLen: lens.length ? Math.max(...lens) : 0, widgets: document.querySelectorAll('.cf-turnstile, .turnstile-wrapper, [data-sitekey]').length, url: location.href });
})()`

/** 在页面里填账号密码并提交。用原生 setter + input 事件，Vue/React 的 v-model 才认。 */
function fillScript(user, password) {
  const u = JSON.stringify(String(user))
  const p = JSON.stringify(String(password))
  return `(() => {
    const setValue = (el, v) => {
      const setter = Object.getOwnPropertyDescriptor(el.constructor.prototype, 'value').set;
      setter.call(el, v);
      el.dispatchEvent(new Event('input', { bubbles: true }));
      el.dispatchEvent(new Event('change', { bubbles: true }));
    };
    const inputs = [...document.querySelectorAll('input')];
    const pass = inputs.find((i) => i.type === 'password');
    const nameRe = /(email|account|username|login|user)/i;
    const user = inputs.find((i) => i !== pass && i.type !== 'password' && (nameRe.test(i.name || '') || nameRe.test(i.id || '') || nameRe.test(i.placeholder || '') || i.type === 'email'))
      || inputs.find((i) => i !== pass && i.type !== 'password' && i.type !== 'hidden');
    if (!user || !pass) return JSON.stringify({ ok: false, reason: '找不到账号/密码输入框' });
    setValue(user, ${u});
    setValue(pass, ${p});
    const candidates = [...document.querySelectorAll('button, [role="button"], input[type="submit"]')];
    const submit = candidates.find((b) => /登录|登入|sign in|log in|login/i.test((b.innerText || b.value || '').trim()))
      || document.querySelector('form button[type="submit"], button[type="submit"]');
    if (!submit) return JSON.stringify({ ok: false, reason: '找不到登录按钮' });
    submit.click();
    return JSON.stringify({ ok: true });
  })()`
}

/**
 * 真实驱动（生产路径）。测试可注入 options.driver 覆盖它。
 */
async function realDriver(context) {
  const { provider, settings, onPhase } = context
  const chromePath = findChromePath(settings)
  if (!chromePath) throw new Error('没找到可用的 Chrome（可在 settings.chromePath 指定）')
  const profile = profileDirOf(provider.id)
  const port = await freePort()
  const launched = await launchChrome({ chromePath, profile, port })
  let cdp = null
  try {
    onPhase?.('launching')
    await waitForCdpPort(port)
    cdp = await Cdp.connect(await pageTarget(port))
    const site = String(provider.siteUrl || provider.baseUrl || '').trim()
    const loginUrl = (() => {
      const url = new URL(/^https?:\/\//i.test(site) ? site : `https://${site}`)
      return `${url.origin}/login`
    })()
    onPhase?.('navigating')
    await cdp.navigate(loginUrl)
    return {
      async readTokens() {
        const raw = await cdp.evaluate(READ_STORAGE)
        if (!raw) return null
        const parsed = JSON.parse(raw)
        if (!parsed || parsed.error) return null
        const tokens = pickTokens(parsed.entries || [])
        return tokens ? { tokens, source: 'browser-login' } : null
      },
      async fillAndSubmit(user, password) {
        const raw = await cdp.evaluate(fillScript(user, password))
        const parsed = raw ? JSON.parse(raw) : null
        if (!parsed || !parsed.ok) return { ok: false, reason: (parsed && parsed.reason) || '填表失败' }
        return { ok: true }
      },
      async waitTurnstile(timeoutMs) {
        try {
          await cdp.waitFor(async () => {
            const raw = await cdp.evaluate(TURNSTILE_STATE)
            if (!raw) return false
            const state = JSON.parse(raw)
            return state && state.tokenLen > 20
          }, { timeoutMs, intervalMs: 700, label: 'Turnstile 出 token' })
          return { ok: true }
        } catch (error) {
          return { ok: false, reason: error.message }
        }
      },
      async close() {
        cdp?.close()
        await launched.close()
      },
    }
  } catch (error) {
    cdp?.close()
    await launched.close()
    throw error
  }
}

/**
 * 跑一次「后台真实 Chrome 登录」。
 *
 * @returns {Promise<{phase:'captured'|'needs-manual'|'failed', reason:string,
 *   expiresAt:string|null, chain:any, detail:string}>}
 */
export async function runBrowserLogin(providerId, options = {}) {
  if (inflight.has(providerId)) {
    const error = new Error('这个站正在用浏览器登录，等它结束再试')
    error.code = 'BROWSER_LOGIN_BUSY'
    throw error
  }
  inflight.add(providerId)
  let driver = null
  try {
    const db = await readDb()
    const provider = (db.providers || []).find((p) => p && p.id === providerId)
    if (!provider) throw new Error('站点不存在')
    driver = options.driver ? options.driver({ provider, settings: db.settings || {} }) : await realDriver({
      provider,
      settings: db.settings || {},
      onPhase: options.onPhase,
    })
    if (!driver) throw new Error('浏览器驱动不可用')

    const adopt = async (tokens, reason) => {
      const current = await importProviderSession(providerId, {
        access_token: tokens.accessToken,
        ...(tokens.refreshToken ? { refresh_token: tokens.refreshToken } : {}),
      })
      const chain = await runRenewChain(providerId, { reason: 'after-login', logger: options.logger })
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
      })
      return {
        phase: 'captured',
        reason,
        expiresAt: (chain && chain.expiresAt) || (current && current.expiresAt) || null,
        chain: chain
          ? { ok: Boolean(chain.ok), method: chain.method || null, final: chain.final || null, steps: (chain.steps || []).map((s) => ({ name: s.name, ok: s.ok, error: s.error })) }
          : null,
        detail: reason === 'already-logged-in'
          ? '浏览器里已经是登录状态，已直接读回令牌并续期'
          : '已自动填表登录成功，令牌已导入并续期',
      }
    }

    // 1) 已经是登录态 → 直接读
    const existing = await driver.readTokens()
    if (existing && existing.tokens && existing.tokens.accessToken) {
      const exp = existing.tokens.expiresAt ? Date.parse(existing.tokens.expiresAt) : NaN
      if (!Number.isFinite(exp) || exp > Date.now()) return await adopt(existing.tokens, 'already-logged-in')
    }

    // 2) 没有账号密码 → 只能让用户手动
    if (!provider.loginCred) {
      return { phase: 'needs-manual', reason: 'no-credentials', expiresAt: null, chain: null, detail: '这个站没存账号密码，请先在面板填一次，或点「去验证」手动登录' }
    }
    let credential = null
    try { credential = JSON.parse(await decryptSecret(provider.loginCred)) } catch { credential = null }
    if (!credential || !credential.user || !credential.password) {
      return { phase: 'needs-manual', reason: 'no-credentials', expiresAt: null, chain: null, detail: '账号密码解不开，请重新填一次' }
    }

    // 3) 填表提交 + 等 Turnstile
    const submitted = await driver.fillAndSubmit(credential.user, credential.password)
    if (!submitted || !submitted.ok) {
      return { phase: 'needs-manual', reason: 'form-not-found', expiresAt: null, chain: null, detail: `自动填表失败：${(submitted && submitted.reason) || '找不到登录表单'}` }
    }
    const turnstile = await driver.waitTurnstile(options.turnstileTimeoutMs || 60000)
    if (!turnstile.ok) {
      return { phase: 'needs-manual', reason: 'turnstile-timeout', expiresAt: null, chain: null, detail: `${turnstile.reason}：这个站的验证码在自动化浏览器里也过不去，请点「去验证」手动登录一次` }
    }

    // 4) 等登录写回令牌（提交后站点自己调登录接口，把 token 写进 localStorage）
    const after = await (async () => {
      const deadline = Date.now() + (options.loginTimeoutMs || 60000)
      while (Date.now() < deadline) {
        const found = await driver.readTokens()
        if (found && found.tokens && found.tokens.accessToken
          && String(found.tokens.accessToken) !== String(existing && existing.tokens && existing.tokens.accessToken)) {
          return found
        }
        await new Promise((resolve) => setTimeout(resolve, 800))
      }
      return null
    })()
    if (!after) {
      return { phase: 'needs-manual', reason: 'login-not-completed', expiresAt: null, chain: null, detail: '页面提交了但没拿到新令牌（可能账号密码不对或被风控），请点「去验证」手动登录' }
    }
    return await adopt(after.tokens, 'login-submitted')
  } catch (error) {
    const message = String(error && error.message ? error.message : error)
    const captcha = isCaptchaError(message)
    return {
      phase: 'failed',
      reason: captcha ? 'captcha' : 'browser-error',
      expiresAt: null,
      chain: null,
      detail: `浏览器自动登录失败：${message}`,
    }
  } finally {
    try { await driver?.close?.() } catch { /* 关不掉也别把整个调用拖死 */ }
    inflight.delete(providerId)
  }
}

/** 供测试与排障：清掉并发标记 */
export function resetBrowserLoginsForTest() {
  inflight.clear()
}
