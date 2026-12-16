/**
 * 续期链：用尽一切办法把令牌续下去，只有全部失败才降档。
 *
 * 用户的心智模型是「一次性配置，以后别找我」，所以不能只试一条路就放弃。
 * 链按顺序跑，**任一步拿到可用令牌就顺延并停止**，每一步的结果都如实记下来：
 *
 *   1. 账号密码登录（有 loginCred）——被验证码拦也照记，继续走下一步
 *   2. refresh_token 刷新（有 refreshTokenEnc）
 *   3. 重读 Chrome 登录态——读到与库里不同/更新就导入并顺延
 *   4. one-api/new-api 生成长期令牌（站点支持且当前权限允许）
 *   5. 用拿到的令牌做一次**只读校验**（sub2api /api/v1/user/profile、one-api /api/user/self）
 *
 * 安全边界：
 *   - 与 testTokenRenewal / autoRelogin 共用同一把锁（renewals / tokenProbes），
 *     旋转式 refresh_token 只消费一次，绝不并发抢；
 *   - 失败不覆盖现有有效令牌，只记原因；
 *   - 不打印、不落任何令牌原文，只写布尔与文案。
 *
 * 结论落成 `provider.renewChain = { at, steps:[{name,ok,error}], final, method, expiresAt }`，
 * 面板据此显示「每步 ✓/✗ + 失败原文 + 已续期到 X」。
 */

import { readDb, mutate } from '../store/store.js'
import {
  autoRelogin, testTokenRenewal, obtainLongLivedToken, importProviderSession,
  revealAdminToken, isCaptchaError, isRenewBusy, tokenDeadlineOf, markManualVerify,
} from '../model/inventory.js'
import { findProviderTokens, browserStorageDirs, toImportSession } from './chrome-local-storage.js'
import { verifyBrowserToken } from './longterm-probe.js'

const nowIso = () => new Date().toISOString()

/** 同站同一时间只跑一条链（map 里存 Promise，重复调用直接复用）。 */
const chains = new Map()

const step = (name, ok, error = null) => ({ name, ok, error: error ? String(error).slice(0, 300) : null })

/** Chrome 的家目录：允许测试用 MANAGE_API_BROWSER_HOME 指到临时目录。 */
function browserHome(db) {
  return process.env.MANAGE_API_BROWSER_HOME || process.env.HOME || ''
}

/**
 * 读浏览器登录态。优先用调用方注入的读取器（测试用假 Chrome），
 * 否则真读本机 Chrome 的 Local Storage（只读）。
 */
function readSessionWith(provider, db, options) {
  if (typeof options.browserSession === 'function') {
    const injected = options.browserSession(provider)
    return injected && injected.found !== false && injected.tokens ? injected : null
  }
  return readBrowserSession(provider, db)
}

/** 重读 Chrome 里这个站的登录态；读到就返回 {tokens, source}，没有就 null。 */
function readBrowserSession(provider, db) {
  const home = browserHome(db)
  const found = findProviderTokens(provider, {
    homeDir: home,
    dirs: browserStorageDirs(home, (db.settings && db.settings.browserStorageDirs) || []).map((item) => item.dir),
  })
  if (!found.found) return null
  return { tokens: found.tokens, source: found.browser || '' }
}

/**
 * 跑一次续期链。
 *
 * @param {string} providerId
 * @param {{reason?:string, logger?:any}} [options]
 * @returns {Promise<{ok:boolean, method:string|null, expiresAt:string|null, steps:Array, final:string, error:string|null}>}
 */
export function runRenewChain(providerId, options = {}) {
  if (chains.has(providerId)) return chains.get(providerId)
  const pending = runChain(providerId, options).finally(() => chains.delete(providerId))
  chains.set(providerId, pending)
  return pending
}

async function runChain(providerId, options) {
  const logger = options.logger || null
  // 链、只测 refresh、自动重登共用同一组锁：旋转式 refresh_token 只能消费一次，
  // 别的动作在跑就先让路，别把唯一那枚令牌抢没。
  if (isRenewBusy(providerId)) {
    return { ok: false, method: null, expiresAt: null, steps: [], final: 'busy', browser: { outcome: 'skipped', detail: null }, error: '此站正在做续期动作，请稍后再试' }
  }
  const db = await readDb()
  const provider = (db.providers || []).find((p) => p && p.id === providerId)
  if (!provider) return { ok: false, method: null, expiresAt: null, steps: [], final: 'failed', error: '站点不存在' }

  const steps = []
  let method = null
  let expiresAt = null
  let lastError = null

  const done = (name, error = null) => steps.push(step(name, false, error))

  // ── 1. 账号密码登录（autoRelogin 内部先试 refresh 再登录；method 告诉我们哪条路成了）
  if (provider.loginCred || provider.refreshTokenEnc) {
    try {
      const force = options.force === true || options.reason === 'manual'
      const result = await autoRelogin(providerId, { force, ignoreCooldown: force })
      if (result && result.ok) {
        method = result.method === 'refresh' ? 'refresh' : 'login'
        steps.push(step(method === 'refresh' ? 'refresh 刷新' : '账号密码登录', true))
        if (method === 'refresh') done('账号密码登录', '未执行（refresh 已成功）')
      } else {
        const why = (result && (result.reason || result.error)) || '未成功'
        if (isCaptchaError(why)) {
          done('账号密码登录', `被验证码拦：${why}`)
          // 验证码是终点之一：记历史，避免下次又被判成「能自动重登」
          await mutate((live) => {
            const p = (live.providers || []).find((x) => x && x.id === providerId)
            if (p && !p.tokenCaptchaAt) p.tokenCaptchaAt = nowIso()
          })
        } else {
          done(provider.loginCred ? '账号密码登录' : 'refresh 刷新', why)
        }
        lastError = why
      }
    } catch (error) {
      const why = String(error && error.message ? error.message : error)
      done(provider.loginCred ? '账号密码登录' : 'refresh 刷新', why)
      lastError = why
    }
  } else {
    steps.push(step('账号密码登录', null, '没有账号密码，跳过'))
  }

  // ── 2. 没有账号时单独试 refresh（有账号的那步已经覆盖过了）
  if (!method && !provider.loginCred && provider.kind === 'sub2api' && provider.refreshTokenEnc) {
    try {
      const result = await testTokenRenewal(providerId)
      if (result && result.ok) {
        method = 'refresh'
        steps.push(step('refresh 刷新', true))
      } else done('refresh 刷新', (result && (result.reason || result.error)) || '未成功')
    } catch (error) {
      done('refresh 刷新', error && error.message)
    }
  }

  // ── 3. 重读 Chrome 登录态：读到与库里不同就导入顺延
  // 临期（pre-expiry）时**无论前面成没成都读一次**：万一浏览器里那份更新，就是白捡的顺延。
  const readBrowser = !method || options.reason === 'pre-expiry'
  let browser = { outcome: 'skipped', detail: null }
  if (readBrowser) {
    try {
      const session = readSessionWith(provider, db, options)
      if (!session) {
        browser = { outcome: 'absent', detail: '浏览器里没有这个站的登录态' }
        done('重读浏览器登录态', browser.detail)
      } else {
        const imported = toImportSession(session.tokens)
        const current = await revealAdminToken(providerId).catch(() => null)
        // import-session 吃的是 `access_token`（toImportSession 的输出形状）
        const nextToken = imported && (imported.access_token || imported.token)
        if (!nextToken || nextToken === current) {
          browser = { outcome: 'same', detail: '浏览器里没有更新，会话将到期' }
          done('重读浏览器登录态', browser.detail)
        } else if (method) {
          // 前面已经续上了：浏览器这份不覆盖刚拿到的新令牌，只如实说「浏览器里也有一份更新的」
          browser = { outcome: 'newer-ignored', detail: '浏览器里也有更新的令牌，但本次已续期，未覆盖' }
          steps.push(step('重读浏览器登录态', null, browser.detail))
        } else {
          await importProviderSession(providerId, imported)
          method = 'browser'
          browser = { outcome: 'updated', detail: '浏览器里读到更新的令牌，已导入并顺延' }
          steps.push(step('重读浏览器登录态', true))
        }
      }
    } catch (error) {
      browser = { outcome: 'error', detail: String(error && error.message ? error.message : error) }
      done('重读浏览器登录态', browser.detail)
    }
  }

  // ── 4. one-api/new-api 生成长期令牌（只有这两系支持）
  if (!method && ['one-api', 'new-api'].includes(provider.kind)) {
    try {
      const result = await obtainLongLivedToken(providerId)
      if (result && result.ok !== false) {
        method = 'long-lived'
        steps.push(step('生成长期令牌', true))
      } else done('生成长期令牌', (result && result.reason) || '站点不支持或权限不足')
    } catch (error) {
      done('生成长期令牌', error && error.message)
    }
  }

  // ── 5. 只读校验：2xx 才算「可用」
  if (method) {
    try {
      const fresh = (await readDb()).providers.find((p) => p && p.id === providerId)
      const token = await revealAdminToken(providerId).catch(() => null)
      const verdict = token ? await verifyBrowserToken(fresh, { accessToken: token }) : 'unknown'
      if (verdict === 'found-invalid') {
        done('只读校验', '拿到的令牌立刻被站点拒绝（401），按失败处理')
        method = null
      } else {
        const verified = verdict === 'found-valid'
        steps.push(step('只读校验', verified ? true : null, verified ? null : '校验超时/限流，未验证'))
        expiresAt = fresh && fresh.adminTokenExpiresAt ? fresh.adminTokenExpiresAt : null
      }
    } catch (error) {
      done('只读校验', error && error.message)
    }
  }

  const final = method ? 'renewed' : 'failed'

  // 卡在人机验证：临期时主动「喊用户点一下去验证」，不要静默失败。
  // 只认真的被验证码拦（isCaptchaError / BROWSER_LOGIN_REQUIRED），普通网络失败不打扰用户。
  if (!method && lastError && (isCaptchaError(lastError) || /BROWSER_LOGIN_REQUIRED|人机验证/.test(String(lastError)))) {
    const renewal = ['login', 'session'].includes(provider.adminTokenSource)
      ? (provider.kind === 'sub2api' && provider.refreshTokenEnc ? 'refresh' : provider.loginCred ? 'login' : 'browser')
      : 'browser'
    const deadline = tokenDeadlineOf(provider, renewal)
    const urgent = options.reason === 'pre-expiry' || ['warn', 'urgent'].includes(deadline && deadline.level)
    if (urgent) {
      await markManualVerify(providerId, { reason: lastError, expiresAt: deadline && deadline.expiresAt })
    }
  }
  const record = {
    at: nowIso(),
    reason: options.reason || 'manual',
    steps,
    final,
    method,
    expiresAt,
    error: method ? null : lastError,
    // 浏览器那一步单独记：调度器据此把临期结果分成 refreshed / browser-updated /
    // nothing-new（读到同一份）/ failed，面板也能说清「浏览器里到底有没有更新」
    browser,
  }

  await mutate((live) => {
    const p = (live.providers || []).find((x) => x && x.id === providerId)
    if (!p) return
    p.renewChain = record
    // 临期主动续期的结果单独存一份（phase 四态见 scheduler）
    if (options.reason === 'pre-expiry') {
      p.preExpiry = {
        phase: method
          ? (method === 'browser' ? 'browser-updated' : 'refreshed')
          : (browser.outcome === 'same' || browser.outcome === 'absent' ? 'nothing-new' : 'failed'),
        at: record.at,
        detail: method ? `已续期（${method}）` : (browser.detail || lastError || '全链没有拿到新令牌'),
      }
    }
    if (method) {
      p.tokenRenewError = null
      if (method === 'browser') p.tokenRenewMethod = 'browser-sync'
      else if (method === 'long-lived') p.tokenRenewMethod = 'official'
      else p.tokenRenewMethod = method
    } else if (lastError) {
      p.tokenRenewError = lastError
    }
    p.updatedAt = nowIso()
  })

  logger?.info?.(`[续期链] ${provider.name || providerId}：${final === 'renewed' ? `已续期（${method}）` : `失败（${lastError || '见步骤'}）`}`)
  return { ok: Boolean(method), method, expiresAt, steps, final, browser, error: method ? null : lastError }
}

/** 每一步的中文名，前端只用于渲染（后端已有，这里给老 daemon 兜底） */
export const RENEW_CHAIN_STEPS = ['账号密码登录', 'refresh 刷新', '重读浏览器登录态', '生成长期令牌', '只读校验']
