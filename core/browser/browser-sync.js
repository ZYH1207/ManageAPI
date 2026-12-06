/**
 * 浏览器登录态 → 网关令牌的静默同步。
 *
 * 用户在浏览器里正常登录过某站，Chrome 的 Local Storage 里就留着它的 access/refresh
 * 令牌。这里负责把「找到的那份登录态」交给既有的 `importProviderSession` 路径：
 * 校验（打站点 /api/v1/user/profile）、加密、写库、刷新余额，全走原路，
 * 不新增第二套凭据写入口。
 *
 * 规矩：
 * - 找不到登录态 → `found:false`，**绝不覆盖**现有令牌；
 * - 找到了但校验失败 → 只记 `browserSyncError`，token 不落地；
 * - 任何返回值都不含 token 原文（只有来源、到期、错误原因）。
 */

import { findAllProviderTokens, browserStorageDirs } from './chrome-local-storage.js'
import { importProviderSession } from '../model/inventory.js'
import { selectUsableSession, sortCandidates } from './browser-token-select.js'
import { readDb, mutate } from '../store/store.js'

/** 允许测试/开发用别的 home（不影响真实用户目录）。 */
function browserHome() {
  return process.env.MANAGE_API_BROWSER_HOME || process.env.HOME || ''
}

/** 可在设置里显式指定要扫的 Local Storage 目录（开发/自定义浏览器）。 */
function extraDirs(settings) {
  const list = settings?.browserTokenDirs
  return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x.trim()) : []
}

/**
 * 静默同步一个 provider 的浏览器登录态。
 *
 * @param {string} providerId
 * @returns {Promise<{ok:boolean, found:boolean, source:string, expiresAt:string|null, error:string|null}>}
 */
export async function syncProviderFromBrowser(providerId) {
  const db = await readDb()
  const provider = (db.providers || []).find((p) => p && p.id === providerId)
  if (!provider) return { ok: false, found: false, source: '', expiresAt: null, error: '站点不存在' }

  // 同站可能有**多份**登录态（北辰：api 子域那份已过期、根域那份还有效），
  // 所以收集所有匹配 origin，按「未过期最新 → 无到期时间 → 已过期」逐个只读校验，
  // 第一个 2xx 的胜出。只取第一个匹配就会抓到过期那份、报 401（实测踩过）。
  const picked = await selectUsableSession(provider, {
    homeDir: browserHome(),
    dirs: browserStorageDirs(browserHome(), extraDirs(db.settings)).map((item) => item.dir),
  })
  if (!picked.found) {
    await mutate((live) => {
      const p = (live.providers || []).find((x) => x && x.id === providerId)
      if (!p) return
      p.browserSync = { phase: 'not-found', at: new Date().toISOString(), error: null, source: '' }
    })
    return { ok: true, found: false, source: '', expiresAt: null, error: null }
  }
  if (!picked.usable) {
    // 全部校验失败（或全部超时）：不覆盖现有令牌，只如实记原因
    const message = picked.message || '浏览器里的登录态都不可用'
    await mutate((live) => {
      const p = (live.providers || []).find((x) => x && x.id === providerId)
      if (!p) return
      p.browserSync = {
        phase: 'failed',
        at: new Date().toISOString(),
        error: message,
        source: (picked.tried || []).map((t) => t.origin).join('、'),
      }
    })
    return { ok: false, found: true, source: '', expiresAt: null, error: message }
  }

  const storage = picked
  const session = picked.session
  if (!session) {
    return { ok: true, found: false, source: '', expiresAt: null, error: null }
  }

  try {
    const result = await importProviderSession(providerId, session)
    const expiresAt = (result && result.adminTokenExpiresAt) || (result && result.expiresAt) || null
    await mutate((live) => {
      const p = (live.providers || []).find((x) => x && x.id === providerId)
      if (!p) return
      p.browserSync = {
        phase: 'synced',
        at: new Date().toISOString(),
        error: null,
        source: storage.source || picked.source || "",
        expiresAt: expiresAt || p.adminTokenExpiresAt || null,
      }
    })
    return { ok: true, found: true, source: storage.source || picked.source || "", expiresAt, error: null }
  } catch (error) {
    const message = String(error && error.message ? error.message : error)
    await mutate((live) => {
      const p = (live.providers || []).find((x) => x && x.id === providerId)
      if (!p) return
      p.browserSync = { phase: 'failed', at: new Date().toISOString(), error: message, source: storage.source || picked.source || "" }
    })
    return { ok: false, found: true, source: storage.source || picked.source || "", expiresAt: null, error: message }
  }
}

/** 只读探测：找到没有、哪个浏览器、有没有 refresh（不含 token 值）。 */
export async function probeBrowserSession(providerId) {
  const db = await readDb()
  const provider = (db.providers || []).find((p) => p && p.id === providerId)
  if (!provider) return { found: false, browser: '', hasRefresh: false, origin: '' }
  // 同站可能有多份：按「未过期最新 → 无到期时间 → 已过期」给出最该用的那份（只读，不校验不导入）
  const candidates = sortCandidates(findAllProviderTokens(provider, {
    homeDir: browserHome(),
    dirs: browserStorageDirs(browserHome(), extraDirs(db.settings)).map((item) => item.dir),
  }))
  const best = candidates[0] || null
  return {
    found: Boolean(best),
    browser: best ? best.browser : '',
    hasRefresh: Boolean(best && best.tokens && best.tokens.refreshToken),
    origin: best ? best.origin : '',
    candidates: candidates.map((c) => ({ origin: c.origin, expiresAt: c.expiresAt, hasRefresh: Boolean(c.tokens && c.tokens.refreshToken) })),
  }
}

/** 所有 provider 的探测结果（给调度器判断要不要同步）。 */
export async function probeAllProviders() {
  const db = await readDb()
  const out = []
  for (const provider of db.providers || []) {
    if (!provider || !provider.id) continue
    const candidates = findAllProviderTokens(provider, {
      homeDir: browserHome(),
      dirs: browserStorageDirs(browserHome(), extraDirs(db.settings)).map((item) => item.dir),
    })
    out.push({ id: provider.id, found: candidates.length > 0, browser: candidates[0] ? candidates[0].browser : '' })
  }
  return out
}
