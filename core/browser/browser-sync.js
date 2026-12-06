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

import { findProviderTokens, toImportSession, browserStorageDirs } from './chrome-local-storage.js'
import { importProviderSession } from '../model/inventory.js'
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

  const storage = findProviderTokens(provider, {
    homeDir: browserHome(),
    dirs: browserStorageDirs(browserHome(), extraDirs(db.settings)).map((item) => item.dir),
  })
  if (!storage.found) {
    await mutate((live) => {
      const p = (live.providers || []).find((x) => x && x.id === providerId)
      if (!p) return
      p.browserSync = { phase: 'not-found', at: new Date().toISOString(), error: null, source: '' }
    })
    return { ok: true, found: false, source: '', expiresAt: null, error: null }
  }

  const session = toImportSession(storage.tokens)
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
        source: storage.browser,
        expiresAt: expiresAt || p.adminTokenExpiresAt || null,
      }
    })
    return { ok: true, found: true, source: storage.browser, expiresAt, error: null }
  } catch (error) {
    const message = String(error && error.message ? error.message : error)
    await mutate((live) => {
      const p = (live.providers || []).find((x) => x && x.id === providerId)
      if (!p) return
      p.browserSync = { phase: 'failed', at: new Date().toISOString(), error: message, source: storage.browser }
    })
    return { ok: false, found: true, source: storage.browser, expiresAt: null, error: message }
  }
}

/** 只读探测：找到没有、哪个浏览器、有没有 refresh（不含 token 值）。 */
export async function probeBrowserSession(providerId) {
  const db = await readDb()
  const provider = (db.providers || []).find((p) => p && p.id === providerId)
  if (!provider) return { found: false, browser: '', hasRefresh: false, origin: '' }
  const storage = findProviderTokens(provider, {
    homeDir: browserHome(),
    dirs: browserStorageDirs(browserHome(), extraDirs(db.settings)).map((item) => item.dir),
  })
  return {
    found: storage.found,
    browser: storage.browser,
    hasRefresh: Boolean(storage.tokens && storage.tokens.refreshToken),
    origin: storage.origin,
  }
}

/** 所有 provider 的探测结果（给调度器判断要不要同步）。 */
export async function probeAllProviders() {
  const db = await readDb()
  const out = []
  for (const provider of db.providers || []) {
    if (!provider || !provider.id) continue
    const storage = findProviderTokens(provider, {
      homeDir: browserHome(),
      dirs: browserStorageDirs(browserHome(), extraDirs(db.settings)).map((item) => item.dir),
    })
    out.push({ id: provider.id, found: storage.found, browser: storage.browser })
  }
  return out
}
