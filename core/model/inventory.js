/**
 * 台账层：站点、凭据、模型供给的增删改查。
 * 所有写操作走 mutate()，保证读-改-写原子性。
 */
import { randomUUID, randomBytes } from 'node:crypto'
import { diffOffer, recordPriceChanges } from '../pricing/price-drift.js'
import {
  readDb,
  mutate,
  encryptSecret,
  decryptSecret,
  normalizeGroup,
  remapManualOrderKeys,
} from '../store/store.js'
// quota.js 只依赖内置类型，不回头 import 本文件，不会形成循环
import { normalizeQuota, resetIfDue, consumeQuota } from '../pricing/quota.js'
// 登录态编排：凭据解密后调 providers 的登录协议（providers 不回头 import 本文件，无循环）
import * as providers from './providers.js'
// 站点短码：与 store.js 的迁移共用同一份实现（独立文件避免 import 成环）
import { slugifyProviderName, providerSlugOf, ensureProviderSlugs, SLUG_RE } from './provider-slug.js'
export { slugifyProviderName, providerSlugOf, ensureProviderSlugs } from './provider-slug.js'
// 验证码类型只读探测（建站/导入/同步后异步调用，实现在出站请求层）
export { probeCaptchaKind } from './providers.js'
import { parseProviderSession, validateProviderSession } from './provider-session.js'
import {
  ensureEmptyEvents,
  recordEmptyEvent,
  clearEmptyEvents,
  recordDetour,
  resolveDetour,
  noteDetourCheck,
} from '../gateway/empty-guard.js'
import {
  ensureFaultSignals,
  recordFaultSignal,
  buildFaultSignal,
  clearFaultSignals,
  activeFaultSignals,
  combineWithDetours,
  summarizeFaultSignals,
} from '../fault/fault-signal.js'
// 模型名归一：存储键 / 身份键两套口径都在 model-name.js（零依赖，不会再成环）
import {
  modelBaseKey,
  identityKey,
  SPLIT_PREFIX,
  mergeOverview as modelNamesOverview,
} from './model-name.js'
// 诊断地基：决策日志顺路更新的两份聚合（错误账本 + 供给表现时序）
import { fingerprintError, applyErrorToBook, pruneErrorbook } from '../fault/error-fingerprint.js'
import { applyRoutingToStats, pruneOfferStats } from '../ledger/offer-stats.js'
// kinds 的两种历史形状（老库裸数字 / 新格式对象）在这里统一，见该函数注释
import { kindEntryOf } from '../fault/failure.js'

export function newId(prefix) {
  return `${prefix}_${randomUUID().slice(0, 8)}`
}

export function nowIso() {
  return new Date().toISOString()
}

/**
 * 归一化模型名，用于跨站比对同一个模型（**存储键**口径）。
 * 处理：大小写、空白、`provider/` 前缀、`:free` / `-free` 后缀。
 *
 * 实现搬到 core/model/model-name.js 的 modelBaseKey：两套口径（存储键 / 身份键）
 * 必须放在一起看才不会各写一遍——这个项目的头号 bug 类型就是「同一个概念
 * 在两处各归一一次，然后漂移」。这里只做转发。
 */
export function normalizeModelKey(name) {
  return modelBaseKey(name)
}

/**
 * 身份键：判断「两个名字是不是同一个模型」。
 * 在存储键之上再抹平 4-5 ↔ 4.5、v4.1 ↔ 4.1、日期尾巴，以及用户手动的合并/拆开。
 * 只给「比价分组、网关模型清单、占比价用的忽略判定」使用——**不写回 offer.modelKey**，
 * 因为写给上游的模型名必须保持站点原样。
 */
export function modelIdentityKey(name, aliases) {
  return identityKey(name, aliases)
}


/**
 * 归一化分组名。实现放在 store.js（零依赖），这里只做转发，保证：
 * 写入、去重键、匹配、迁移清理**共用同一个口径**。
 * 之前两边各写一份 trim，就是「每轮同步多插一整套重复行」的根源。
 */
export { normalizeGroup }

/**
 * 网站地址（给人看/点开用）：保留用户填的路径（后台常在 /dashboard），
 * 只去尾部斜杠、补协议。**不加 /v1**——那是 API 端点的活。
 */
export function normalizeSiteUrl(input) {
  let url = String(input ?? '').trim()
  if (!url) return ''
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`
  return url.replace(/\/+$/, '')
}

/** 请求真正用的 API 端点：新字段优先，老数据回落 baseUrl（读时兼容，不改写） */
export function apiBaseOf(provider) {
  const apiBase = String(provider?.apiBase || '').trim()
  if (apiBase) return apiBase
  return String(provider?.baseUrl || '').trim()
}

/** 展示用的网站地址：没存过就按 baseUrl 推一个 origin，推不出返回空串（界面显示「地址待填」） */
export function siteUrlOf(provider) {
  const site = String(provider?.siteUrl || '').trim()
  if (site) return site
  const m = String(provider?.baseUrl || '').match(/^(https?:\/\/[^/]+)/i)
  return m ? m[1].toLowerCase() : ''
}

/** 规范化 baseUrl：去掉尾部斜杠；没写 /v1 时补上（多数中转站都挂在 /v1 下）。 */
export function normalizeBaseUrl(input) {
  let url = String(input ?? '').trim()
  if (!url) throw new Error('baseUrl 不能为空')
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`
  url = url.replace(/\/+$/, '')
  if (!/\/v\d+$/i.test(url)) url = `${url}/v1`
  return url
}

export async function createProvider({ name, baseUrl, siteUrl, apiBase, kind = 'unknown', note = '' }) {
  if (!name || !String(name).trim()) throw new Error('站点名称不能为空')
  // 新界面只让填「网站地址」；API 端点由密钥面板单独存，没给就按网站地址推
  const site = normalizeSiteUrl(siteUrl || '') || normalizeSiteUrl(baseUrl || '')
  // 只给了「网站地址」时，API 端点按 origin + /v1 推。网站地址里常带
  // /dashboard 这类后台路径，直接拼上去会打到后台页面（返回 HTML），必须剥掉。
  // 旧客户端只给 baseUrl 时保持老语义（原样归一化），不动既有行为。
  const apiFromSite = (() => {
    const raw = String(siteUrl || baseUrl || '').trim()
    const m = raw.match(/^(https?:\/\/[^/]+)/i)
    return m ? `${m[1]}/v1` : raw
  })()
  const normalized = normalizeBaseUrl(apiBase || baseUrl || apiFromSite)
  return mutate((db) => {
    // 查重按 API 端点：同一站换一个网站地址不等于新站
    if (db.providers.some((p) => apiBaseOf(p) === normalized)) {
      throw new Error(`该地址已存在：${normalized}`)
    }
    const provider = {
      id: newId('p'),
      name: String(name).trim(),
      // 站点短码：「模型 × 站点」条目 id 用它做后缀，必须唯一、可读
      slug: (() => {
        const base = slugifyProviderName(String(name).trim()) || 'site'
        const used = new Set(db.providers.map((p) => String(p.slug || '').trim()).filter(Boolean))
        let candidate = base
        let n = 2
        while (used.has(candidate)) candidate = `${base}-${n++}`
        return SLUG_RE.test(candidate) ? candidate : `site-${String(newId('s')).slice(-6)}`
      })(),
      // baseUrl 继续写：还没改到 apiBase 的调用方读它依然正确（读时兼容）
      baseUrl: normalized,
      apiBase: normalized,
      siteUrl: site,
      kind,
      note,
      // 排序号：站点卡的顺序（小的在前），新建的排到最后
      sortOrder: db.providers.reduce((max, p) => Math.max(max, Number(p.sortOrder) || 0), 0) + 1,
      createdAt: nowIso(),
      updatedAt: nowIso(),
    }
    db.providers.push(provider)
    return provider
  })
}

export async function updateProvider(id, patch) {
  // 令牌加密必须在 mutate 外面做——mutate 的回调是同步的
  const encryptedAdmin =
    patch.adminToken === undefined
      ? undefined
      : patch.adminToken
        ? await encryptSecret(String(patch.adminToken).trim())
        : null

  return mutate((db) => {
    const provider = db.providers.find((p) => p.id === id)
    if (!provider) throw new Error(`站点不存在：${id}`)
    if (patch.name !== undefined) provider.name = String(patch.name).trim()
    // 三个地址字段的写入关系：apiBase 是权威请求地址，baseUrl 同步镜像（兼容），
    // siteUrl 只影响展示与「打开站点」，不参与任何请求
    if (patch.baseUrl !== undefined) {
      provider.baseUrl = normalizeBaseUrl(patch.baseUrl)
      if (!String(provider.apiBase || '').trim()) provider.apiBase = provider.baseUrl
    }
    if (patch.apiBase !== undefined) {
      provider.apiBase = normalizeBaseUrl(patch.apiBase)
      provider.baseUrl = provider.apiBase
    }
    if (patch.siteUrl !== undefined) provider.siteUrl = normalizeSiteUrl(patch.siteUrl)
    if (patch.kind !== undefined) {
      // 系别白名单：vendor（厂商直连）/ relay（通用中转）/ unknown，
      // 以及自动识别出的三系——识别来源见 kindSource
      const KINDS = ['vendor', 'relay', 'unknown', 'one-api', 'new-api', 'sub2api']
      if (!KINDS.includes(patch.kind)) throw new Error(`未知的站点类型：${patch.kind}`)
      provider.kind = patch.kind
    }
    // kindSource 记录系别来源：auto（探测）/ manual（用户手选）。手填过的不被自动覆盖
    if (patch.kindSource !== undefined) {
      provider.kindSource = patch.kindSource === 'manual' ? 'manual' : 'auto'
    }
    if (patch.note !== undefined) provider.note = patch.note
    // 验证码类型（用户可手动标注）：none / turnstile / image / slider / altcha。
    // 用于四档判档：turnstile 算后台静默，image/slider/altcha 算需人工辅助。
    if (patch.captchaKind !== undefined) {
      const CAPTCHA_KINDS = ['none', 'turnstile', 'image', 'slider', 'altcha']
      if (patch.captchaKind !== null && !CAPTCHA_KINDS.includes(String(patch.captchaKind))) {
        throw new Error(`未知的验证码类型：${patch.captchaKind}`)
      }
      provider.captchaKind = patch.captchaKind === null ? null : String(patch.captchaKind)
    }
    // 暂停：站点留在网关里，但不接新请求、不探针、不进比价和决策
    if (patch.paused !== undefined) provider.paused = Boolean(patch.paused)
    // 令牌与余额是站点级的：一个后台账号一套，跟下面挂几个 Key 无关
    if (encryptedAdmin !== undefined) {
      provider.adminToken = encryptedAdmin
      provider.adminTokenTail = encryptedAdmin ? String(patch.adminToken).trim().slice(-6) : null
      // 来源要记：手动填的令牌（'manual'）不被自动续期覆盖；清空时一并清掉
      provider.adminTokenSource = encryptedAdmin ? 'manual' : null
      provider.adminTokenExpiresAt = null
      provider.tokenRenewedAt = null
      provider.tokenRenewMethod = null
      provider.refreshTokenEnc = null
      // 账号密码与令牌是两回事：换令牌/导入会话/清空令牌都不许连带清掉它。
      // 用户实测：输一次密码 → 后台登录成功（内部走 importProviderSession）→ 密码被清 →
      // 下次又问他。要清必须显式说 clearLoginCred，见下面的出口。
      // 同账号换令牌时保留已知用户 ID；导入其他账号可显式传 adminUserId 覆盖。
      // 换令牌（包括清空）都把上一次的失效结论清掉，重新判
      provider.tokenStatus = null
      provider.tokenStatusAt = null
    }
    if (patch.adminUserId !== undefined) {
      const uid = String(patch.adminUserId ?? '').trim()
      if (uid && !/^\d+$/.test(uid)) throw new Error('后台账号 ID 必须是数字')
      provider.adminUserId = uid || null
    }
    // 清掉已保存的账号密码的唯一出口：只有用户主动要求时才清（换账号、不想留凭据）。
    // 单纯换令牌 / 清令牌 / 导入会话都不走这里。
    if (patch.clearLoginCred === true) {
      provider.loginCred = null
      provider.loginUserName = null
    }
    // 站点单价：1 个站点货币单位值多少人民币。只用于「实际消费」展示，
    // 不参与比价/路由/有效成本——内部金钱逻辑保持站点口径不动
    if (patch.unitPrice !== undefined) {
      if (patch.unitPrice === null || patch.unitPrice === '') {
        provider.unitPrice = null
        provider.unitPriceSource = null
      } else {
        const value = Number(patch.unitPrice)
        if (!Number.isFinite(value) || value <= 0) throw new Error('实际花费折算必须是正数')
        provider.unitPrice = value
        // 手填的就不能再被登录时读到的站点值覆盖（与分组来源同一套规则）
        provider.unitPriceSource = 'manual'
      }
    }
    if (patch.quotaRemaining !== undefined) {
      provider.quotaRemaining = patch.quotaRemaining === null ? null : Number(patch.quotaRemaining)
      provider.quotaUpdatedAt = nowIso()
      provider.balanceSyncError = null
    }
    if (patch.currency !== undefined) provider.currency = patch.currency
    if (patch.sortOrder !== undefined) {
      const n = Number(patch.sortOrder)
      if (!Number.isFinite(n)) throw new Error('排序号必须是数字')
      provider.sortOrder = n
    }
    provider.updatedAt = nowIso()
    return provider
  })
}

/**
 * 把一次余额读取的结果写回站点（调用方在 mutate 里传 provider 对象）。
 *
 * 余额和赠金都是账号级的：挂在 Key 上会出现「加第二个 Key 余额显示 0」。
 * 手动读余额、定时采集、令牌失效重登后重试三处共用这一份——
 * remaining / giftBalance / giftExpiry 的口径只在这里定义一次。
 */
export function applyBalanceResult(provider, result, at = nowIso()) {
  if (!provider || !result) return false
  provider.balanceCheckedAt = at
  if (!result.ok || !Number.isFinite(Number(result.remaining))) {
    provider.balanceSyncError = result.reason || '余额接口未返回有效数值'
    return false
  }
  const remaining = Number(result.remaining)
  provider.balanceSyncError = null
  provider.quotaRemaining = remaining
  if (result.currency) provider.currency = result.currency
  provider.quotaUpdatedAt = at
  // 赠金读不到就清掉：否则上次的赠金会一直挂着，过期后界面还写着「其中赠金 $2」
  const gift = result.giftBalance === null || result.giftBalance === undefined ? NaN : Number(result.giftBalance)
  provider.giftBalance = Number.isFinite(gift) ? gift : null
  provider.giftExpiry = result.giftExpiry || null
  return true
}

/**
 * 按给定的 id 顺序重排站点卡片（拖拽用）。
 * 只调整传进来的这些；没提到的保持原相对位置排在后面。
 */
export async function reorderProviders(ids = []) {
  if (!Array.isArray(ids) || ids.length === 0) return { reordered: 0 }
  return mutate((db) => {
    const rank = new Map(ids.map((id, index) => [String(id), index]))
    const rest = db.providers
      .filter((p) => !rank.has(p.id))
      .sort((a, b) => (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0))
    let next = rank.size
    for (const provider of db.providers) {
      if (rank.has(provider.id)) provider.sortOrder = rank.get(provider.id) + 1
      else provider.sortOrder = ++next
    }
    return { reordered: ids.length, total: db.providers.length, rest: rest.length }
  })
}

/**
 * 记下「站点令牌还能不能用」的结论，卡片上直接标红。
 *
 * ok=true 只在真的拿令牌打通了接口时记；401/403 记 invalid；
 * 网络超时之类不算令牌的错，传 null 表示「这次没结论」，保留上一次的。
 */
export async function setTokenStatus(id, { ok, message = null, status = null } = {}) {
  return mutate((db) => {
    const provider = db.providers.find((p) => p.id === id)
    if (!provider) return null
    if (ok === true) {
      provider.tokenStatus = 'ok'
      provider.tokenStatusAt = nowIso()
      provider.tokenStatusMessage = null
    } else if (ok === false) {
      provider.tokenStatus = 'invalid'
      provider.tokenStatusAt = nowIso()
      provider.tokenStatusMessage = message || (status ? `HTTP ${status}` : '令牌不可用')
    }
    return { tokenStatus: provider.tokenStatus }
  })
}

/** 删掉按 offerId 记的孤儿数据：流量计数与手动排序。routing 是带名字快照的历史日志，刻意保留。 */
function pruneOfferRefs(db, deadOfferIds) {
  if (!deadOfferIds.size) return
  if (db.traffic && typeof db.traffic === 'object') {
    for (const offerId of Object.keys(db.traffic)) {
      if (deadOfferIds.has(offerId)) delete db.traffic[offerId]
    }
  }
  if (db.manualOrder && typeof db.manualOrder === 'object') {
    for (const key of Object.keys(db.manualOrder)) {
      const order = Array.isArray(db.manualOrder[key]) ? db.manualOrder[key] : []
      const left = order.filter((oid) => !deadOfferIds.has(String(oid)))
      if (left.length === 0) delete db.manualOrder[key]
      else if (left.length !== order.length) db.manualOrder[key] = left
    }
  }
}

export async function deleteProvider(id) {
  return mutate((db) => {
    const before = db.providers.length
    db.providers = db.providers.filter((p) => p.id !== id)
    if (db.providers.length === before) throw new Error(`站点不存在：${id}`)
    const deadOfferIds = new Set(
      db.offers.filter((o) => o.providerId === id).map((o) => o.id),
    )
    db.credentials = db.credentials.filter((c) => c.providerId !== id)
    db.offers = db.offers.filter((o) => o.providerId !== id)
    db.probes = db.probes.filter((r) => r.providerId !== id)
    pruneOfferRefs(db, deadOfferIds)
    return { deleted: id }
  })
}

// -------------------------------------------------------------- credentials

export async function createCredential({ providerId, label, secret, group = '', expiresAt = null, groupSource }) {
  if (!secret || !String(secret).trim()) throw new Error('API Key 不能为空')
  const encrypted = await encryptSecret(String(secret).trim())
  return mutate((db) => {
    if (!db.providers.some((p) => p.id === providerId)) throw new Error(`站点不存在：${providerId}`)
    const credential = {
      id: newId('c'),
      providerId,
      label: label || '默认',
      secret: encrypted,
      // 只留尾部四位做识别，避免任何界面回显完整 key
      tail: String(secret).trim().slice(-4),
      // 这把 Key 属于站点的哪个分组——同步模型、探针、路由都按它走
      group: normalizeGroup(group),
      groupSource: groupSource === 'auto' ? 'auto' : undefined,
      expiresAt,
      createdAt: nowIso(),
    }
    db.credentials.push(credential)
    return credential
  })
}

/**
 * 把站点后台令牌列表里的密钥一键导入为本站 Key（幂等）。
 *
 * 去重口径与 matchTokenBySecret 一致：两边都剥掉 sk- 前缀再比完整 key，
 * 撞不上的才建。站点返回的 key 保持原样存——它就是站点要校验的原文，
 * 自作主张补 sk- 反而可能发出站点不认的 Authorization。
 *
 * 分组记 groupSource:'auto'（令牌列表只是线索），用户之后手选分组不会被覆盖。
 *
 * @returns {{imported:number, skipped:number, total:number, labels:string[]}}
 */
export async function importProviderKeys(providerId, items) {
  const list = (Array.isArray(items) ? items : [])
    .map((t) => ({
      name: String(t?.name || '').trim(),
      key: String(t?.key || '').trim(),
      group: normalizeGroup(typeof t?.group === 'string' ? t.group : String(t?.group?.name || '')),
    }))
    .filter((t) => {
      // 掩码值（含星号）和过短残值导进来也同步不了模型，宁可跳过
      return t.key && !t.key.includes('*') && t.key.replace(/^sk-/i, '').length >= 8
    })
  const db = await readDb()
  if (!db.providers.some((p) => p.id === providerId)) throw new Error(`站点不存在：${providerId}`)
  const existing = new Set()
  for (const credential of db.credentials || []) {
    if (credential.providerId !== providerId) continue
    const secret = await decryptSecret(credential.secret)
    existing.add(String(secret).replace(/^sk-/i, '').trim())
  }
  const fresh = list.filter((t) => !existing.has(t.key.replace(/^sk-/i, '').trim()))
  const skipped = list.length - fresh.length
  if (fresh.length === 0) return { imported: 0, skipped, total: list.length, labels: [] }
  // encryptSecret 是异步的，先全部加密完再进同步 mutate，别在回调里 await
  const encrypted = await Promise.all(fresh.map((t) => encryptSecret(t.key)))
  const labels = await mutate((db) => {
    const created = []
    for (let i = 0; i < fresh.length; i += 1) {
      const t = fresh[i]
      db.credentials.push({
        id: newId('c'),
        providerId,
        label: t.name || `站点密钥 ${t.key.slice(-4)}`,
        secret: encrypted[i],
        // 只留尾部四位做识别，避免任何界面回显完整 key
        tail: t.key.slice(-4),
        group: t.group,
        groupSource: 'auto',
        expiresAt: null,
        createdAt: nowIso(),
      })
      created.push(t.name || `站点密钥 ${t.key.slice(-4)}`)
    }
    return created
  })
  return { imported: labels.length, skipped, total: list.length, labels }
}

export async function updateCredential(id, patch) {
  return mutate((db) => {
    const credential = db.credentials.find((c) => c.id === id)
    if (!credential) throw new Error(`凭据不存在：${id}`)
    if (patch.label !== undefined) credential.label = patch.label
    if (patch.group !== undefined) {
      const next = normalizeGroup(patch.group)
      // 归属来源：手选（用户明确指定）优先于自动识别——后台令牌列表识别的
      // 分组只是线索，用户买了哪一档才是商务事实。auto 写入不覆盖 manual。
      const source = patch.groupSource === 'auto' ? 'auto' : 'manual'
      if (source === 'auto' && credential.groupSource === 'manual' && next !== credential.group) {
        // 跳过：保留用户手选
      } else {
        credential.group = next
        credential.groupSource = source
      }
    } else if (patch.groupSource !== undefined) {
      credential.groupSource = patch.groupSource === 'auto' ? 'auto' : 'manual'
    }
    if (patch.expiresAt !== undefined) credential.expiresAt = patch.expiresAt
    return credential
  })
}

/**
 * 取出站点后台令牌（明文）。没有就返回 null。
 *
 * 传 providerId 是正常用法；也接受 credentialId，兼容旧调用与未迁移的数据。
 */
export async function revealAdminToken(providerIdOrCredentialId) {
  const db = await readDb()
  const provider = db.providers.find((p) => p.id === providerIdOrCredentialId)
  if (provider?.adminToken) return decryptSecret(provider.adminToken)
  const credential = db.credentials.find((c) => c.id === providerIdOrCredentialId)
  if (credential?.adminToken) return decryptSecret(credential.adminToken)
  return null
}

export async function deleteCredential(id) {
  return mutate((db) => {
    const before = db.credentials.length
    db.credentials = db.credentials.filter((c) => c.id !== id)
    if (db.credentials.length === before) throw new Error(`凭据不存在：${id}`)
    const dead = new Set(db.offers.filter((o) => o.credentialId === id).map((o) => o.id))
    db.offers = db.offers.filter((o) => !dead.has(o.id))
    // 与 deleteProvider / deleteGroup 保持一致：删供给时把按 offerId 记的引用一起清掉，
    // 否则 traffic / manualOrder 里留下永远命中不到供给的孤儿键
    pruneOfferRefs(db, dead)
    return { deleted: id }
  })
}

/**
 * 把本地台账与站点后台令牌列表对账，清掉后台已经不存在的 Key 及其供给。
 *
 * 只在**成功读到**令牌列表时调用。空列表是合法权威结果：用户可以把站上 Key 全删光，
 * 一键同步就该跟着清空本地 Key / 供给 / 分组。读取失败不调用本函数，避免误删。
 * 保留两类 Key：明文精确匹配到的，以及掩码下按尾号认出的。另有一类用户明确手选过
 * 分组（groupSource=manual）的 Key：它们可能是后台列表看不到的外部授权，属于商务事实，
 * 自动对账不删，只在返回结果里点名，让用户自己决定。
 *
 * 删除供给时沿用 deleteCredential 的规则，把 traffic / manualOrder 引用一起清掉；
 * 返回被删 Key 的分组，供调用方向用户报告「旧分组已清掉」。
 *
 * @param {string} providerId
 * @param {Array<{id?:string, key?:string, name?:string}>} siteTokens fetchTokenList 的 items
 * @returns {Promise<{deletedCredentials:string[], deletedOffers:number, groups:string[], keptManual:string[]}>}
 */
export async function reconcileCredentials(providerId, siteTokens) {
  const tokens = Array.isArray(siteTokens) ? siteTokens : []
  const db = await readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new Error(`站点不存在：${providerId}`)

  const credentials = db.credentials.filter((c) => c.providerId === providerId)
  const protectedIds = []
  const stale = []
  for (const credential of credentials) {
    const secret = await decryptSecret(credential.secret).catch(() => '')
    const hit = (secret && providers.matchTokenBySecret(tokens, secret)) ||
      (credential.tail && providers.matchTokenByTail(tokens, credential.tail))
    if (hit) continue
    if (credential.groupSource === 'manual') protectedIds.push(credential)
    else stale.push(credential)
  }
  if (stale.length === 0) {
    return { deletedCredentials: [], deletedOffers: 0, groups: [], keptManual: protectedIds.map((c) => c.label) }
  }
  return mutate((db) => {
    const staleIds = new Set(stale.map((c) => c.id))
    db.credentials = db.credentials.filter((c) => !staleIds.has(c.id))
    const dead = new Set(db.offers.filter((o) => staleIds.has(o.credentialId)).map((o) => o.id))
    db.offers = db.offers.filter((o) => !dead.has(o.id))
    pruneOfferRefs(db, dead)
    const groups = [...new Set(stale.map((c) => normalizeGroup(c.group)).filter(Boolean))]
    return {
      deletedCredentials: stale.map((c) => c.id),
      deletedOffers: dead.size,
      groups,
      keptManual: protectedIds.map((c) => c.label),
    }
  })
}

/** 取出明文 key，仅用于出站请求，绝不返回给前端。 */
export async function revealSecret(credentialId) {
  const db = await readDb()
  const credential = db.credentials.find((c) => c.id === credentialId)
  if (!credential) throw new Error(`凭据不存在：${credentialId}`)
  return decryptSecret(credential.secret)
}

// ------------------------------------------------------------------- offers

/**
 * 被忽略模型的归一化集合。
 *
 * 归一化口径只有这一份：routeableOffers 用它过滤供给，「站点卡分组里的模型」用它打
 * 「已忽略」标记——两边各写一遍 trim/大小写，迟早一边认得出、另一边认不出。
 */
/**
 * 忽略名单的判定集合。
 *
 * 键是**身份键**：同一个模型的不同写法（deepseek-v4.1-flash / deepseek-4.1-flash）
 * 是一个模型，忽略一次必须整组消失，否则用户会看到「忽略了但还在比价里」。
 * 调用方拿模型名来比对时也要走同一个归一（见 modelIdentityKey），
 * 两边口径不一致就会一半生效一半不生效。
 *
 * 注意：身份键也把日期尾巴的变体（deepseek-v4-pro / deepseek-v4-pro-0813）
 * 归成同一个模型——整类忽略时它们会一起消失。要「这一行就是这一行」的
 * 单独开关，用 modelOverrides（见 ignoreChecker），别在这里另写一份。
 */
export function ignoredModelSet(db) {
  const aliases = db.settings?.modelAliases || {}
  return new Set(
    (db.settings?.ignoredModels || []).map((name) => identityKey(String(name), aliases)),
  )
}

/**
/**
 * 余额探底线（站内额度单位）：余额 ≤ 0.01 视为「没钱了」，不是「快没钱了」。
 *
 * 为什么是主动离场而不是等 403：站点卡读余额就能知道没钱，让路由再拿真实请求
 * 去撞一次 403 是白撞——billingOnly 放行机制（冷却 60 秒后按价格排第一）在
 * 「用户一直不充值」的场景里会让每一单都先吃一个来回的失败。到线把整站供给
 * 拒之门外，充值后（采集 / 手动刷新余额 / 手填）余额回上线，下一轮读取
 * 自动恢复，没有任何要清理的状态。
 *
 * 待遇与「慢速」同款：供给留在候选表里挂红标（准入拒、排序沉底），不是从
 * 数据口删掉——离场是「不派活」，不是「看不见」；「只显示准入通过」一开就隐藏。
 *
 * 余额含赠金（applyBalanceResult 的 remaining 已把赠金算进去），
 * 「本金 0 + 赠金 2」不会被误伤；余额从未读到（null）也不算探底。
 */
export const BALANCE_DEPLETED_BELOW = 0.01

export function balanceDepleted(provider) {
  // null/undefined 是「没读到过」，不是 0：Number(null) === 0 会把从未读余额的站误杀
  const remaining = provider?.quotaRemaining
  if (remaining === null || remaining === undefined) return false
  const n = Number(remaining)
  return Number.isFinite(n) && n <= BALANCE_DEPLETED_BELOW
}

/**
 * 单个供给的显式开关（settings.modelOverrides）：存储键 → 'shown' | 'ignored'。
 *
 * 为什么要有它：身份键把变体归成一类，但用户要的是弹窗里**这一行**单独开关——
 * 包括「整类被忽略时，把其中一个捞回来」。两层各管各的：
 *   ignoredModels（身份键）＝ 整类忽略，「忽略模型」管理面板在用（跨站跨分组全局）；
 *   modelOverrides（作用域 + 精确名）＝ 单行例外，分组/Key 弹窗的开关徽章在用。
 * 判定优先级：作用域例外 > 全局例外（旧数据）> 整类名单。判定唯一实现在 ignoreChecker。
 *
 * 存储键分两种写法：
 *   `providerId::group::模型名`  这一行的开关（分组/Key 弹窗写入）——只影响这一条供给
 *   `模型名`                     旧写法，全局（对所有站所有分组生效）——只为兼容老数据
 * 以前只有第二种，于是「点这一行」实际把**所有站、所有分组里的同名模型**一起改了：
 * 同一个 deepseek-v4.1-flash 在 5 个站 8 个分组里都是同一条命令，用户点的是
 * 「这一行」，变的是「这一类」。作用域键就是补上这一刀。
 */

/** 作用域键：站 + 分组 + 模型精确名。分组为空串也合法（默认分组）。 */
export function overrideKey(name, { providerId, group } = {}) {
  const exact = normalizeModelKey(name)
  if (!exact) return ''
  if (!providerId) return exact
  return `${providerId}::${group || ''}::${exact}`
}

/** 拆作用域键；没有 providerId 前缀的是「全局」旧键（scope 为 null） */
export function parseOverrideKey(key) {
  const raw = String(key || '')
  if (!raw) return { scope: null, model: '' }
  // 只在最后一个 :: 处切：分组名里万一带冒号也不会把模型名切坏
  const at = raw.lastIndexOf('::')
  if (at < 0) return { scope: null, model: raw }
  return { scope: raw.slice(0, at), model: raw.slice(at + 2) }
}
/**
 * 写「整类忽略」名单（身份键）。
 *
 * **不清「单行显示」例外**（2026-11-12 按用户口径改）：
 *
 *   用户的诉求是「哪怕我忽略了整个 Opus，我手动放出来的那个站也应该能用」。
 *   所以这里只写名单，一行 overrides 都不动 —— 判定器（ignoreChecker）的
 *   优先级本来就把作用域例外排在整类名单之前，写库时把它删掉等于把用户的
 *   意图从存储层吃掉，界面上再也找不回来。
 *
 *   以前的实现会在「这类是新加进名单的」时清掉对应 shown，理由是「整组忽略
 *   之后还单蹦一行，界面上看起来不一致」。但那恰恰是用户想要的：整类忽略是
 *   「默认都不要」，手动显示是「就这一个我要」。两者不冲突，是叠加。
 *
 *   一致性由界面负责说明（忽略面板会标出「其中 N 个被单独显示」），
 *   而不是靠偷偷删掉用户的设置。
 *
 * @param {object} db 会被就地修改
 * @param {string[]} list 身份键名单（调用方已归一过）
 */
export function applyIgnoredModels(db, list, { enforce = [] } = {}) {
  const aliases = db.settings?.modelAliases || {}
  // 名单里存的必须是身份键（同一模型的不同写法归一个），传进来的可能是任一写法
  const toId = (name) => identityKey(String(name), aliases)
  const next = [...new Set((Array.isArray(list) ? list : []).map(toId).filter(Boolean))]
  // enforce 保留在签名里：调用方仍在传，语义已变为「不额外做事」。
  // 保留参数是为了不改所有调用点，也为了将来真要「强制清例外」时有明确的入口。
  void enforce
  if (db.settings) db.settings.ignoredModels = next
  return next
}

/**
 * 忽略判定器。`fn(name, scope?)` → 是否忽略。
 *
 * scope 传供给自己的位置 `{ providerId, group }`：传了就先看这一行有没有专属例外，
 * 再看全局例外（旧数据），最后才落到整类名单。**不传 scope 就等于只问全局**——
 * 调用方拿得到 offer 就必须传，否则「只开这一行」会被读成「整类都开」。
 */
export function ignoreChecker(db) {
  const aliases = db.settings?.modelAliases || {}
  const identities = ignoredModelSet(db)
  const overrides = db.settings?.modelOverrides || {}
  const decide = (mode) => (mode === 'shown' ? false : mode === 'ignored' ? true : null)
  /**
   * 在同一条供给上找「作用域例外」，允许模型名写法不一致。
   *
   * 为什么必须容错（2026-11-12 实测）：
   *   同一个 Claude 模型在站上可能写作 claude-opus-5 / -5-5 / 5.5 三种；
   *   用户点「显示」时存的是**站点那个写法**的精确键，而判定时拿到的是
   *   **请求里那个写法**。overrideKey 只做 normalizeModelKey（裁空白），
   *   不把 5-5 和 5.5 归一 —— 于是「我明明放出来了，它就是不出现在决策里」。
   *
   * 兜底顺序：精确键 → 同 providerId+group 下身份键相同的任意键。
   * 只在精确键没命中时才扫，正常路径零额外开销。
   */
  const scopedOverride = (exact, scope) => {
    if (!scope?.providerId) return null
    const direct = decide(overrides[overrideKey(exact, scope)])
    if (direct !== null) return direct
    const wantId = identityKey(exact, aliases)
    if (!wantId) return null
    const prefix = `${scope.providerId}::${scope.group || ''}::`
    for (const [key, mode] of Object.entries(overrides)) {
      if (!key.startsWith(prefix)) continue
      const { model } = parseOverrideKey(key)
      if (identityKey(model, aliases) !== wantId) continue
      const hit = decide(mode)
      if (hit !== null) return hit
    }
    return null
  }
  return (name, scope) => {
    const exact = normalizeModelKey(name)
    if (exact) {
      const scoped = scopedOverride(exact, scope)
      if (scoped !== null) return scoped
      const global = decide(overrides[exact])
      if (global !== null) return global
    }
    const id = identityKey(String(name), aliases)
    return Boolean(id) && identities.has(id)
  }
}

/** 单个模型名现在的忽略状态（每次调用重建判定器；循环里请用 ignoreChecker） */
export function modelIgnored(db, name, scope) {
  return ignoreChecker(db)(name, scope)
}

/**
 * 真正「在役」的供给：没下线（delistedAt）、站点没暂停（paused）、模型没被忽略（ignoredModels）。
 * 这是三条过滤规则的唯一实现——比价 / 概览 / 智能决策 / 网关 / 免费池 / 探针目标都从这里取，
 * 任何一侧自己再写一遍迟早漂移（曾出过「暂停站点仍被派流量」「下线模型仍被探测白烧额度」）。
 * 注意：余额探底不在这里过滤——那是准入门禁的事（要挂标、要能被「只显示准入」隐藏），
 * 见 core/gateway/router.js#admissionOf；探针/复检的「不撞墙」各自显式跳过。
 * 纯函数：只读 db，不改；调用方拿到的是 db.offers 里的原对象，不要原地修改。
 *
 * ## 人工勾选压过「忽略模型」（2026-11-12，用户原话）
 *
 *   「我单独放出来的站点，应该不受到模型忽略影响。我手动勾选把它开启了，
 *     然后这个时候忽略模型不应该能挡掉它们的流量。也就是它应该是生效的。」
 *
 * 语义：忽略名单管的是**自动选择**（比价、自动路由、探针该不该烧钱）；
 * 人手勾的那一条是「我就要它」，忽略名单挡不住它。所以被勾选的那条供给
 * 即使整类被忽略，也照样算在役——否则勾选只是页面上好看，流量永远走不到它
 * （实测：勾了 o_pin，在役供给直接变成空数组，网关报「没有可用供给」）。
 *
 * 站点暂停 / 已下线仍然压过勾选：那是「这个站现在不该收流量」和
 * 「上游已经没这个模型了」，与「用户想不想要它」无关。
 */
export function routeableOffers(db) {
  const pausedIds = new Set(db.providers.filter((p) => p.paused).map((p) => p.id))
  // 忽略判定（整类名单 + 单行例外）唯一实现在 ignoreChecker，别在这里再拼一份
  const isIgnored = ignoreChecker(db)
  // 勾选的那条：忽略名单挡不住它（口径见上面那段）。用 identityKey 反查，
  // 与 pinnedOfferIdOf 同一套写法——两处各拼一份键，迟早一处认得出、一处认不出。
  const pinnedIds = pinnedOfferIdSet(db)
  return db.offers.filter((offer) => {
    if (offer.delistedAt) return false
    if (pausedIds.has(offer.providerId)) return false
    if (pinnedIds.has(offer.id)) return true
    // 作用域必须传：否则「只开这一行」会被读成「整类都开」
    if (isIgnored(offer.modelKey || offer.upstreamName || '', { providerId: offer.providerId, group: offer.group })) {
      return false
    }
    return true
  })
}

/**
 * 所有被人工勾选中的供给 id 集合。
 *
 * 为什么单独一支：routeableOffers 需要「这一条是不是被勾选的」这个判断，
 * 而 pinnedOffer 是「模型 → 供给 id」的表，要反过来查。写在这里而不是
 * 每个调用方自己遍历，是因为**忽略判定与勾选的关系只该有一处定义**。
 */
export function pinnedOfferIdSet(db) {
  const pins = db?.pinnedOffer
  if (!pins || typeof pins !== 'object') return new Set()
  const out = new Set()
  for (const value of Object.values(pins)) {
    if (!value) continue
    out.add(String(value))
  }
  return out
}

/**
 * 按身份键从一张「模型名 → 任意值」的表里取值（pinnedOffer / manualOrder 共用）。
 *
 * 为什么要有它：这两张表的键都是「用户点选/拖拽那一刻界面上的名字」，写法可能
 * 是任意一种（deepseek-v4.1-flash / DeepSeek-V4.1-Flash / 带日期尾巴 / 合并别名）。
 * 而读的地方有三个：页面、网关、自动路由。以前各拼一份查法——
 *   页面 `table[model]`、网关 `table[identityKey(model)] || table[baseKey(model)]`、
 *   自动路由 `table[identityKey(model)]`
 * 三者只在「写进去的键恰好等于自己那份归一结果」时才一致。2026-11-12 实测：
 * 同一个库里 `manualOrder` 的键是 deepseek-4-pro，页面第一跳（裸键
 * deepseek-v4-pro）查不到、靠第二跳才命中；`pinnedOffer` 则是页面命中网关不命中。
 *
 * 查法固定为：身份键 → 存储键 → 原样键 → 按身份键反查整张表。
 * 反查那一步是根治：任何写法只要归一到同一个身份键就认得出，不依赖写入时的拼法。
 *
 * @param {object|null|undefined} table
 * @param {string} modelKey
 * @param {object} aliases db.settings.modelAliases
 * @returns {any|null} 命中返回原值（空数组/空串也算未命中），否则 null
 */
function lookupByIdentity(table, modelKey, aliases) {
  if (!table || typeof table !== 'object') return null
  const raw = String(modelKey || '').trim()
  if (!raw) return null
  const aliasTable = aliases && typeof aliases === 'object' ? aliases : {}
  const filled = (value) => {
    if (value === null || value === undefined) return null
    if (Array.isArray(value)) return value.length > 0 ? value : null
    if (typeof value === 'string') return value.trim() ? value : null
    return value
  }
  for (const key of [identityKey(raw, aliasTable), modelBaseKey(raw), raw]) {
    if (!key) continue
    const hit = filled(table[key])
    if (hit !== null) return hit
  }
  const want = identityKey(raw, aliasTable)
  if (!want) return null
  for (const [key, value] of Object.entries(table)) {
    if (identityKey(key, aliasTable) !== want) continue
    const hit = filled(value)
    if (hit !== null) return hit
  }
  return null
}

/**
 * 人工勾选（决策页点选）的那条供给 id。
 *
 * 为什么必须收成一份实现：页面侧（buildState 的 decisions）和网关侧
 * （handleChatCompletions）各自查过一次 db.pinnedOffer，而且查法不一样——
 * 页面用**裸键** `pinnedOffer[model]`，网关用**身份键** + 旧键兜底。同一个
 * 概念两套查法，迟早出现「页面认得出、网关认不出」（2026-11-12 实测：
 * 页面显示当前选 A，网关派 B）。这里只留一份，两边都调它。
 *
 * @param {object} db
 * @param {string} modelKey 请求里的模型名或分组身份键
 * @returns {string|null}
 */
export function pinnedOfferIdOf(db, modelKey) {
  const hit = lookupByIdentity(db?.pinnedOffer, modelKey, db?.settings?.modelAliases || {})
  return hit === null ? null : String(hit)
}

/**
 * 手动拖拽顺序（模型 → offerId 数组）。
 *
 * 与 pinnedOfferIdOf 同一个理由收成一份：以前页面、网关、自动路由各查一遍，
 * 只是靠「多兜一层」碰巧对上。没拖过返回 null（调用方据此跳过重排）。
 *
 * @param {object} db
 * @param {string} modelKey
 * @returns {string[]|null}
 */
export function manualOrderOf(db, modelKey) {
  const hit = lookupByIdentity(db?.manualOrder, modelKey, db?.settings?.modelAliases || {})
  return Array.isArray(hit) ? hit.map(String) : null
}

/**
 * 勾选那条现在到底能不能派——给人看的一句话结论。
 *
 * 为什么要有：勾选的供给可能因为「站点暂停 / 已下线 / 已被删掉 / 指向别的模型」
 * 从候选里消失，此时网关会静默回退到自动第一名。旧代码在页面上照样把它写成
 * 「当前选」，用户只能靠对用量才看得出两边不一致。
 *
 * 注意「忽略模型」**不**在这个列表里：勾选压过忽略（2026-11-12 用户定的语义，
 * 见 routeableOffers 的注释）。勾了它，它就是在役的。
 *
 * @returns {null | {
 *   offerId: string,
 *   state: 'ok' | 'missing' | 'delisted' | 'paused' | 'not-in-model',
 *   text: string,
 *   offer: object|null,
 * }}
 *   没勾选返回 null。state='ok' 表示它确实在候选里；其余都说明「勾了但派不到」，
 *   text 是给人看的原因。
 */
export function pinnedOfferStateOf(db, modelKey) {
  const offerId = pinnedOfferIdOf(db, modelKey)
  if (!offerId) return null
  const offer = (db?.offers || []).find((o) => o.id === offerId) || null
  if (!offer) {
    return { offerId, state: 'missing', offer: null, text: '勾选的供给已被删除，网关按自动顺序派活' }
  }
  if (offer.delistedAt) {
    return { offerId, state: 'delisted', offer, text: '勾选的供给已下线，网关按自动顺序派活' }
  }
  const provider = (db?.providers || []).find((p) => p.id === offer.providerId) || null
  if (provider?.paused) {
    return {
      offerId,
      state: 'paused',
      offer,
      text: `勾选的供给所在站点「${provider.name || offer.providerId}」已暂停，网关按自动顺序派活`,
    }
  }
  // 「忽略模型」不再是失效原因：勾选压过忽略（2026-11-12 用户定的语义）。
  // routeableOffers 会放它进来，这里就不能再报「被忽略挡掉了」——否则页面挂红标
  // 说失效、实际流量走得好好的，又成了两套口径。
  // 只有「站点暂停 / 已下线 / 已被删 / 指向别的模型」这四种才是真的派不到。
  // 勾选的供给属于别的模型（模型被拆开/改名后老勾选会指向另一档）
  const aliases = db.settings?.modelAliases || {}
  const want = identityKey(modelKey, aliases)
  const got = identityKey(offer.modelKey || offer.upstreamName || '', aliases)
  if (want && got && want !== got) {
    return {
      offerId,
      state: 'not-in-model',
      offer,
      text: `勾选的供给属于另一个模型（${offer.modelKey || offer.upstreamName}），网关按自动顺序派活`,
    }
  }
  return { offerId, state: 'ok', offer, text: '' }
}

/**
 * 把一次拉取到的模型列表合并进台账。
 * 已存在的 upstreamName 保留用户手填的价格与分组，只更新"还在不在"。
 * 分组需要手动维护——大多数站的 /v1/models 不返回分组信息。
 */
export async function syncOffers(providerId, credentialId, models, group = '') {
  return mutate((db) => {
    if (!db.providers.some((p) => p.id === providerId)) throw new Error(`站点不存在：${providerId}`)
    const g = normalizeGroup(group)
    // 按「分组 + 模型名」去重：同一个站的不同分组可以有同名模型。
    // 新旧两边都过 normalizeGroup，历史数据里带空白的行顺手就地收敛
    // （不然它们永远匹配不上新键，每轮同步都再插一份）
    const existing = new Map()
    for (const o of db.offers) {
      if (o.providerId !== providerId) continue
      const name = normalizeGroup(o.group)
      if (name !== (o.group || '')) o.group = name
      const key = `${name}::${o.upstreamName}`
      if (!existing.has(key)) existing.set(key, o)
    }
    let added = 0
    let revived = 0
    for (const upstreamName of models) {
      const dedupeKey = `${g}::${upstreamName}`
      if (existing.has(dedupeKey)) {
        const row = existing.get(dedupeKey)
        row.listedAt = nowIso()
        // 模型回来了就当场摘掉下线标记——「在不在」本来就是本函数的职责，
        // 不能依赖调用方随后再跑一次 markDelisted 才复活（单用其一会出现
        // 「模型明明回来了还显示下线」）
        if (row.delistedAt) {
          delete row.delistedAt
          revived += 1
        }
        continue
      }
      db.offers.push({
        id: newId('o'),
        providerId,
        credentialId: credentialId || null,
        upstreamName,
        modelKey: normalizeModelKey(upstreamName),
        group: g,
        // 没有 supply 字段：付费/免费不落库、每次按「解析后实际价 === 0」现算
        // （free.js 的 isFreeOffer），倍率一改判定立刻跟着变
        inPrice: null,
        outPrice: null,
        ratio: null,
        // siteRatio 是站点公布的原始倍率，导入时写入、只由导入改；
        // ratio 是当前生效值，ratioSource 说明它跟不跟站点一致（site / custom）。
        siteRatio: null,
        ratioSource: null,
        pricingMode: 'manual',
        benchmarkKey: null,
        currency: 'USD',
        priceUnit: 'per_mtok',
        listedAt: nowIso(),
        updatedAt: nowIso(),
      })
      added += 1
    }
    return { added, revived, total: models.length }
  })
}

/**
 * 把站点 `/v1/models` 抽出的能力事实落到 `provider.modelMeta`（幂等）。
 *
 * 形状：`provider.modelMeta = { [upstreamModelId]: { contextWindow?, maxTokens?, inputModalities?, updatedAt } }`
 *
 * 为什么放在 provider 上而不是 offer 上：能力是「模型 + 站」的事实（同一个模型在
 * 不同站可能报不同窗口），而 offer 是「分组」维度，一个站多个分组会重复存同一份事实。
 * 按 providerId + 上游模型名存，聚合时再按 canonical modelKey 归并。
 *
 * 该字段可缺省：老库没有就当空；**不改变 DB_VERSION**——纯新增可选字段，读时缺省、
 * 写时幂等，没有任何旧数据需要变换，不必为此触发整库备份/版本迁移。
 *
 * @param {string} providerId
 * @param {Array<{id:string,contextWindow?:number,maxTokens?:number,inputModalities?:string[]}>} entries
 * @returns {Promise<{updated:number}>}
 */
export async function recordModelMeta(providerId, entries) {
  if (!providerId || !Array.isArray(entries) || entries.length === 0) return { updated: 0 }
  return mutate((db) => {
    const provider = db.providers.find((p) => p.id === providerId)
    if (!provider) return { updated: 0 }
    const meta = provider.modelMeta && typeof provider.modelMeta === 'object' ? { ...provider.modelMeta } : {}
    let updated = 0
    for (const entry of entries) {
      const id = entry && String(entry.id || '').trim()
      if (!id) continue
      const fact = {}
      if (Number.isInteger(entry.contextWindow) && entry.contextWindow > 0) fact.contextWindow = entry.contextWindow
      if (Number.isInteger(entry.maxTokens) && entry.maxTokens > 0) fact.maxTokens = entry.maxTokens
      if (Array.isArray(entry.inputModalities) && entry.inputModalities.length > 0) {
        fact.inputModalities = entry.inputModalities.slice()
      }
      if (Object.keys(fact).length === 0) {
        // 站点这次什么事实都没给 → 删掉旧记录，避免拿过期元数据冒充「事实」
        if (meta[id]) {
          delete meta[id]
          updated += 1
        }
        continue
      }
      fact.updatedAt = nowIso()
      meta[id] = fact
      updated += 1
    }
    provider.modelMeta = meta
    return { updated }
  })
}

/**
 * 某把 Key 名下一条供给都没有时，用这把 Key 自己拉一次 /v1/models 把行建出来。
 *
 * 为什么需要：分组是「识别」出来的，模型是「同步」出来的，两件事各管一半。
 * 新加一把 Key、或者站方新开一个分组（旧分组被删了）时，分组名已经记在 Key 上，
 * 但它名下 0 行供给——界面上就是一个「3 个模型也读不到、写着你还没同步」的空分组。
 * 用户看到的是「网关里存了 GM1，但 GM1 里的 Deepseek 读不出来」，而其实一把 Key
 * 就能列出来。所以「选分组」和「识别分组」都要在发现 0 行时补这一次。
 *
 * 有行就不拉：正常换分组只是给现成的行改倍率，不该每次点一下都多走一次网络。
 * 拉模型失败也不算致命——分组先存下来，之后点「一键同步」还能补。
 *
 * @returns {Promise<{imported:number, skipped:boolean, error:string|null}>}
 */
export async function importCredentialModels(provider, credential, group, { timeoutMs = 15000 } = {}) {
  const name = normalizeGroup(group)
  if (!provider?.id || !credential?.id || !name) return { imported: 0, skipped: true, error: null }

  const db = await readDb()
  const ownsOffers = db.offers.some(
    (o) => o.providerId === provider.id && o.credentialId === credential.id,
  )
  if (ownsOffers) return { imported: 0, skipped: true, error: null }

  try {
    const apiKey = await revealSecret(credential.id)
    if (!apiKey) throw new Error('Key 解密失败，可能是 master.key 被替换过')
    const listed = await providers.listModels({ baseUrl: provider.baseUrl, apiKey, timeoutMs })
    // 顺手把站点自报的能力事实落库（拿不到就什么都不写，不影响导入）
    await recordModelMeta(provider.id, listed.entries)
    const saved = await syncOffers(provider.id, credential.id, listed.models, name)
    return { imported: saved.added, skipped: false, error: null }
  } catch (error) {
    return { imported: 0, skipped: false, error: error.message || String(error) }
  }
}

/**
 * 同一个模型在不同分组下的价格和降智程度可能完全不同
 * （特价池 / Pro 号池 / 企业通道），所以支持复制一条出来单独填。
 */
export async function duplicateOffer(id, { group }) {
  return mutate((db) => {
    const source = db.offers.find((o) => o.id === id)
    if (!source) throw new Error(`模型记录不存在：${id}`)
    const name = normalizeGroup(group)
    if (!name) throw new Error('分组名不能为空')
    const exists = db.offers.some(
      (o) =>
        o.providerId === source.providerId &&
        normalizeGroup(o.group) === name &&
        o.upstreamName === source.upstreamName,
    )
    if (exists) throw new Error(`该站「${name}」分组下已经有同名模型了`)
    // 分组是 Key 的属性：复制到新分组时改挂该组的 Key（没有就留空，
    // 路由会按「同分组 Key」回落到该站的任意 Key）——不能让新行继续
    // 挂着别的分组的 Key，否则分组归属和实际鉴权就脱节了
    const groupCred = db.credentials.find(
      (c) => c.providerId === source.providerId && normalizeGroup(c.group) === name,
    )
    const copy = {
      ...source,
      id: newId('o'),
      group: name,
      credentialId: groupCred?.id ?? null,
      listedAt: nowIso(),
      updatedAt: nowIso(),
    }
    db.offers.push(copy)
    return copy
  })
}

export async function updateOfferPrice(
  id,
  { inPrice, outPrice, currency, priceUnit, ratio, benchmarkKey, pricingMode, group, source = 'manual' },
) {
  return mutate((db) => {
    const offer = db.offers.find((o) => o.id === id)
    if (!offer) throw new Error(`模型记录不存在：${id}`)
    const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v))
    // 改价前留一份快照：改完与它比，变了才记一条（值没变不留噪音）
    const before = { inPrice: offer.inPrice, outPrice: offer.outPrice, ratio: offer.ratio }
    // 单价手改要留标记：同步时「站点给了原价」就覆盖，会把这笔手输抹掉。
    // 只有真的改了值才算表态（点一下输入框又填回原值不该把行冻住）。
    if (inPrice !== undefined && num(inPrice) !== offer.inPrice) offer.priceSource = 'custom'
    if (outPrice !== undefined && num(outPrice) !== offer.outPrice) offer.priceSource = 'custom'
    if (inPrice !== undefined) offer.inPrice = num(inPrice)
    if (outPrice !== undefined) offer.outPrice = num(outPrice)
    if (ratio !== undefined) offer.ratio = num(ratio)
    if (benchmarkKey !== undefined) offer.benchmarkKey = benchmarkKey || null
    if (pricingMode !== undefined) offer.pricingMode = pricingMode === 'ratio' ? 'ratio' : 'manual'
    // 只有「真的改了」才算用户手选：值没变不算表态。
    // R.Dollar（RUSD）也允许手选：真遇到按真实美元计价的站用它
    if (currency && currency !== offer.currency) {
      const c = String(currency).toUpperCase()
      offer.currency = c === 'USD' || c === 'CNY' || c === 'RUSD' ? c : 'USD'
      offer.currencySource = 'custom'
    }
    if (priceUnit) offer.priceUnit = priceUnit
    if (group !== undefined) {
      const name = normalizeGroup(group)
      const clash = db.offers.some(
        (o) =>
          o.id !== id &&
          o.providerId === offer.providerId &&
          normalizeGroup(o.group) === name &&
          o.upstreamName === offer.upstreamName,
      )
      if (clash) throw new Error(`该站「${name || '默认'}」分组下已经有同名模型了`)
      offer.group = name
    }
    offer.updatedAt = nowIso()
    // 标价变更检测：只有真的变了才记（值没变返回空数组，不写库）
    const changes = diffOffer(before, {
      inPrice: offer.inPrice,
      outPrice: offer.outPrice,
      ratio: offer.ratio,
    })
    if (changes.length > 0) {
      const provider = db.providers.find((p) => p.id === offer.providerId)
      recordPriceChanges(db, {
        providerId: offer.providerId,
        providerName: provider ? provider.name : '',
        offer,
        changes,
        source,
        at: offer.updatedAt,
      })
    }
    return offer
  })
}

export async function deleteOffer(id) {
  return mutate((db) => {
    const before = db.offers.length
    db.offers = db.offers.filter((o) => o.id !== id)
    if (db.offers.length === before) throw new Error(`模型记录不存在：${id}`)
    pruneOfferRefs(db, new Set([id]))
    return { deleted: id }
  })
}

/**
 * 标记「这次同步没再返回」的模型为已下线，而不是直接删。
 *
 * 硬删会把用户手填的价格一起抹掉——万一站点只是暂时抽风，或者你换了分组
 * 又换回来，价格就白填了。所以只打 `delistedAt` 标记，读的时候过滤掉；
 * 下次它再出现，标记清掉、价格还在。
 *
 * 只按 credentialId 处理，不碰别的 Key 的行。分组也参与判断：同一把 Key 换过
 * 分组之后，同名模型可能同时挂在两个分组下，只按 upstreamName 会把
 * 「A 分组还在用、B 分组已下线」的两边一起标记/复活。
 */
export async function markDelisted(providerId, credentialId, keepNames, group = '') {
  const keep = new Set(keepNames)
  // 不传 group 时保持旧行为（按 credentialId 全覆盖），兼容其它调用点
  const wantGroup = group ? normalizeGroup(group) : null
  return mutate((db) => {
    let delisted = 0
    let revived = 0
    for (const offer of db.offers) {
      if (offer.providerId !== providerId) continue
      if (credentialId && offer.credentialId !== credentialId) continue
      if (wantGroup !== null && normalizeGroup(offer.group) !== wantGroup) continue
      const alive = keep.has(offer.upstreamName)
      if (!alive && !offer.delistedAt) {
        offer.delistedAt = nowIso()
        delisted += 1
      } else if (alive && offer.delistedAt) {
        offer.delistedAt = null
        revived += 1
      }
    }
    return { delisted, revived }
  })
}

// --------------------------------------------------------------- 网关凭据

function newGatewayKeyRecord(name) {
  return {
    id: newId('gk'),
    name: String(name || '未命名').trim() || '未命名',
    key: `sk-mapi-${randomBytes(16).toString('hex')}`,
    enabled: true,
    monthlyTokenLimit: null,
    note: '',
    createdAt: nowIso(),
  }
}

/** 确保 keys 结构存在；把老版本的单 key 迁移成数组。 */
export async function ensureGatewayKeys() {
  return mutate((db) => {
    const gateway = db.settings.gateway || {}
    if (!Array.isArray(gateway.keys)) {
      gateway.keys = []
      if (gateway.key) {
        gateway.keys.push({ ...newGatewayKeyRecord('默认 Key'), key: gateway.key })
      }
      delete gateway.key
      delete gateway.createdAt
    }
    if (gateway.keys.length === 0) gateway.keys.push(newGatewayKeyRecord('默认 Key'))
    if (gateway.enabled === undefined) gateway.enabled = true
    db.settings.gateway = gateway
    return gateway
  })
}

/**
 * 月度 token 上限必须是正整数。
 * 之前 Number() 直通，填 -1 会变成「已用 0 >= -1」→ 这把 Key 立刻 429，而且界面上看不出来。
 */
function normalizeTokenLimit(value) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n) || n < 0) throw new Error('月度 token 上限必须是非负数')
  return Math.floor(n)
}

/**
 * 一把 Key 的模型输出模式。
 *
 * manual：只放行人工勾选的站点 + 分组 + 模型；没有勾选时保持旧行为（全部模型）。
 * smart：走智能决策的当前结果，不在 Key 上保存任何模型名单。
 * null：旧数据，等价 smart，但不覆盖用户可能已有的 modelAccess。
 */
export function normalizeGatewayKeyModelMode(value) {
  if (value === null || value === undefined || value === '') return null
  const mode = String(value).trim().toLowerCase()
  if (mode === 'manual' || mode === 'smart' || mode === 'optionalsmart') {
    return mode === 'optionalsmart' ? 'optionalSmart' : mode
  }
  throw new Error('模型模式只能是 manual、smart 或 optionalSmart')
}

/**
 * 一把 Key 当前实际生效的输出模式。所有地方都从这里读，别再各自看 modelAccess.enabled：
 * 切到 smart 时会保留用户之前勾过的名单（方便切回来），但那份名单此时不能生效。
 * 旧数据没有 modelAccessMode，才回退到 enabled 判断。
 */
export function gatewayKeyModelMode(record) {
  if (record?.modelAccessMode === 'manual' || record?.modelAccessMode === 'smart' || record?.modelAccessMode === 'optionalSmart') {
    return record.modelAccessMode
  }
  return record?.modelAccess?.enabled ? 'manual' : 'smart'
}

/** 手动模式是否真的勾了模型（空名单不算生效，按钮上不显示绿色计数）。 */
export function gatewayKeyManualActive(record) {
  return gatewayKeyModelMode(record) === 'manual' && Boolean(record?.modelAccess?.enabled)
}

/**
 * 可选智能：名单为空时按智能决策放全部模型；一旦勾了模型，就只输出勾选的模型。
 * 选中模型内部的排序、准入、切站全部沿用智能决策，不另写一套路由。
 */
export function gatewayKeyOptionalSmartActive(record) {
  if (gatewayKeyModelMode(record) !== 'optionalSmart' || !record?.modelAccess?.enabled) return false
  // 空名单 = 智能决策全量。否则一个都不选时 /v1/models 会变成空列表，
  // 和「不勾就是全量」的承诺相反。
  return (record.modelAccess.models || []).length > 0 || (record.modelAccess.scopes || []).length > 0
}

export function gatewayOffersForSmartKey(offers, record, decisionModelIds, aliases = null) {
  if (gatewayKeyOptionalSmartActive(record)) {
    return gatewayOffersForKey(offers, record.modelAccess, decisionModelIds, aliases)
  }
  return offers || []
}

export async function createGatewayKey({ name, monthlyTokenLimit = null, note = '' }) {
  return mutate((db) => {
    const gateway = db.settings.gateway
    if (!gateway?.keys) throw new Error('网关尚未初始化')
    const record = newGatewayKeyRecord(name)
    record.monthlyTokenLimit = normalizeTokenLimit(monthlyTokenLimit)
    record.note = note
    gateway.keys.push(record)
    return record
  })
}

export async function updateGatewayKey(id, patch) {
  return mutate((db) => {
    const record = db.settings.gateway?.keys?.find((k) => k.id === id)
    if (!record) throw new Error(`Key 不存在：${id}`)
    if (patch.name !== undefined) record.name = String(patch.name).trim() || record.name
    if (patch.enabled !== undefined) record.enabled = Boolean(patch.enabled)
    if (patch.note !== undefined) record.note = patch.note
    if (patch.monthlyTokenLimit !== undefined) {
      record.monthlyTokenLimit = normalizeTokenLimit(patch.monthlyTokenLimit)
    }
    if (patch.modelAccessMode !== undefined) {
      record.modelAccessMode = normalizeGatewayKeyModelMode(patch.modelAccessMode) || 'smart'
    }
    if (patch.modelAccess !== undefined) {
      record.modelAccess = normalizeGatewayModelAccess(patch.modelAccess)
    }
    return record
  })
}

/** null 表示兼容旧行为；启用后只开放明确保存的模型身份键。 */
export function normalizeGatewayModelAccess(value) {
  if (value === null) return null
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('模型范围格式无效')
  }
  const strings = (input, label) => {
    if (!Array.isArray(input)) throw new Error(`${label}必须是数组`)
    if (input.length > 2000) throw new Error(`${label}最多选择 2000 项`)
    return [...new Set(input.map((item) => String(item).trim()).filter(Boolean))]
  }
  // scopes：行级范围（站点 + 分组 + 模型）。同一模型名在不同分组下是两个独立入口，
  // 只按名字存会让「勾这个分组的 gpt-x」把别的分组的同名模型一起放行——用户实测踩到。
  const scopes = Array.isArray(value.scopes)
    ? value.scopes
        .map((item) => ({
          providerId: String(item?.providerId || '').trim(),
          group: String(item?.group ?? '').trim(),
          model: String(item?.model || '').trim(),
        }))
        .filter((item) => item.providerId && item.model)
    : []
  return {
    enabled: value.enabled === true,
    models: strings(value.models || [], '模型'),
    scopes: scopes.slice(0, 2000),
  }
}

/**
 * 单把网关 Key 的供给范围。modelIds 是智能决策中的模型身份键集合；
 * routeableOffers 已先排除全局忽略、暂停站和下线供给。
 */
export function gatewayOffersForKey(offers, access, modelIds, aliases = null) {
  // access 是 modelAccess 子对象（没有模式字段）；模式统一的调用方负责先判 gatewayKeyManualActive。
  if (!access?.enabled) return offers || []
  const eligible = new Set(modelIds || [])
  const offerModelId = (offer) => modelIdentityKey(offer.modelKey || offer.upstreamName, aliases)
  const decisionOffers = (offers || []).filter((offer) => eligible.has(offerModelId(offer)))
  const models = new Set(access.models || [])
  // 行级范围：站点 + 分组 + 模型。命中任意一条即放行——
  // 这样「只勾某个分组的 gpt-x」不会连累同名模型在别的分组里一起放行。
  const scopes = Array.isArray(access.scopes) ? access.scopes : []
  const hitScope = (offer) =>
    scopes.some(
      (scope) =>
        scope.providerId === offer.providerId &&
        String(scope.group || '') === String(offer.group || '') &&
        scope.model === offerModelId(offer),
    )
  return decisionOffers.filter((offer) => models.has(offerModelId(offer)) || hitScope(offer))
}

export async function deleteGatewayKey(id) {
  return mutate((db) => {
    const gateway = db.settings.gateway
    if (!Array.isArray(gateway?.keys)) throw new Error('网关尚未初始化')
    const before = gateway.keys.length
    gateway.keys = gateway.keys.filter((k) => k.id !== id)
    if (gateway.keys.length === before) throw new Error(`Key 不存在：${id}`)
    return { deleted: id }
  })
}

export async function rotateGatewayKey(id) {
  return mutate((db) => {
    const record = db.settings.gateway?.keys?.find((k) => k.id === id)
    if (!record) throw new Error(`Key 不存在：${id}`)
    record.key = `sk-mapi-${randomBytes(16).toString('hex')}`
    record.createdAt = nowIso()
    return record
  })
}

export async function setGatewayEnabled(enabled) {
  return mutate((db) => {
    if (!db.settings.gateway) throw new Error('网关还没初始化')
    db.settings.gateway.enabled = Boolean(enabled)
    return db.settings.gateway
  })
}

/**
 * 「对外输出」范围：全局一份，**只影响 `/v1/models` 展示**，不改路由/鉴权/计费/上游。
 *
 * 规则四种，**并集**语义：
 *   {type:'site',  providerId}             整站
 *   {type:'group', providerId, group}      整分组
 *   {type:'model', modelKey}               单模型（跨站全部变体）
 *   {type:'key',   keyId}                  整把 Key（该 Key 自己 modelAccess 允许的模型并集）
 *
 * mode 缺省 = 'all'（现状）。归一化只保留合法规则、去重、丢弃非法类型，不抛——
 * 面板勾选可能带着空节点传上来，报错只会让人没法保存。
 */
const EXPOSE_RULE_TYPES = new Set(['site', 'group', 'model', 'key'])

export function normalizeGatewayExpose(value) {
  const raw = value && typeof value === 'object' && !Array.isArray(value) ? value : {}
  const mode = raw.mode === 'custom' ? 'custom' : 'all'
  const rules = []
  const seen = new Set()
  for (const rule of Array.isArray(raw.rules) ? raw.rules.slice(0, 500) : []) {
    if (!rule || typeof rule !== 'object') continue
    const type = String(rule.type || '').trim()
    if (!EXPOSE_RULE_TYPES.has(type)) continue
    const providerId = String(rule.providerId || '').trim()
    const group = String(rule.group ?? '').trim()
    const modelKey = String(rule.modelKey || '').trim()
    const keyId = String(rule.keyId || '').trim()
    let normalized = null
    if (type === 'site' && providerId) normalized = { type, providerId }
    else if (type === 'group' && providerId && group) normalized = { type, providerId, group }
    else if (type === 'model' && modelKey) normalized = { type, modelKey }
    else if (type === 'key' && keyId) normalized = { type, keyId }
    if (!normalized) continue
    const dedupe = JSON.stringify(normalized)
    if (seen.has(dedupe)) continue
    seen.add(dedupe)
    rules.push(normalized)
  }
  return { mode, rules: mode === 'all' ? [] : rules }
}

export async function setGatewayExpose(value) {
  return mutate((db) => {
    if (!db.settings.gateway) throw new Error('网关还没初始化')
    db.settings.gateway.expose = normalizeGatewayExpose(value)
    return db.settings.gateway.expose
  })
}

/**
 * 按 expose 规则过滤供给（并集）。mode:'all' 原样返回。
 *
 * key 规则的语义：**那把自己 modelAccess 允许的模型**并入（null/未启用 = 全部），
 * 所以某把 Key 是「全输出」时，勾它等于把全部模型都纳入——这是用户明确要的自由度。
 *
 * @param {Array} offers 已可路由的供给
 * @param {any} expose
 * @param {{aliases?:any, gatewayKeys?:Array}} [context]
 */
export function filterOffersByExpose(offers, expose, {
  aliases = null,
  gatewayKeys = [],
  knownProviderIds = null,
  knownGroups = null,
  knownModelKeys = null,
} = {}) {
  const normalized = normalizeGatewayExpose(expose)
  if (normalized.mode !== 'custom' || normalized.rules.length === 0) return offers || []
  const identity = (name) => modelIdentityKey(name, aliases)
  const sites = new Set()
  const groups = new Set()
  const models = new Set()
  // 「有效」= 归一化后还能在当前数据里解析到（站还在 / 分组还在 / 模型还在）。
  // 传 null 表示调用方不做存在性校验（纯函数测试/老调用兼容）。
  const knownSites = knownProviderIds ? new Set(knownProviderIds.map(String)) : null
  const knownGroupSet = knownGroups ? new Set(knownGroups.map(String)) : null
  const knownModelSet = knownModelKeys ? new Set(knownModelKeys.map(String)) : null
  let validMatcher = false
  let keyAll = false
  const keyModels = new Set()
  const keyById = new Map((Array.isArray(gatewayKeys) ? gatewayKeys : []).map((k) => [k && k.id, k]))
  for (const rule of normalized.rules) {
    if (rule.type === 'site') {
      sites.add(rule.providerId)
      if (!knownSites || knownSites.has(rule.providerId)) validMatcher = true
    } else if (rule.type === 'group') {
      const key = `${rule.providerId}::${rule.group}`
      groups.add(key)
      if (!knownGroupSet || knownGroupSet.has(key)) validMatcher = true
    } else if (rule.type === 'model') {
      const key = identity(rule.modelKey)
      models.add(key)
      if (!knownModelSet || knownModelSet.has(key)) validMatcher = true
    }
    else if (rule.type === 'key') {
      const key = keyById.get(rule.keyId)
      if (!key) continue
      const access = key.modelAccess
      if (!access || access.enabled !== true) { keyAll = true; validMatcher = true }
      else {
        for (const model of Array.isArray(access.models) ? access.models : []) keyModels.add(identity(model))
        // 行级范围同样并进「这把 Key 允许的模型」集合（只用于 /v1/models 展示）
        for (const scope of Array.isArray(access.scopes) ? access.scopes : []) {
          if (scope?.model) keyModels.add(identity(scope.model))
        }
      }
      if (keyModels.size > 0) validMatcher = true
    }
  }
  // 一条有效匹配项都解析不出来（例如规则里只勾了已删掉的 Key / 已失效站组）：
  // 按「空规则=全部」处理，绝不返回空列表——否则用户只是删了一把 Key，
  // 模型商列表会整个消失，看起来像插件坏了。
  if (!validMatcher) return offers || []
  return (offers || []).filter((offer) => {
    if (!offer) return false
    if (keyAll) return true
    const pid = String(offer.providerId || '')
    if (sites.has(pid)) return true
    if (groups.has(`${pid}::${String(offer.group ?? '')}`)) return true
    const id = identity(offer.modelKey || offer.upstreamName)
    if (models.has(id) || keyModels.has(id)) return true
    return false
  })
}

// ------------------------------------------------------------------- probes

/** 探针记录的保留窗口：长期评分用 14 天半衰期，留 30 天足够，再老的数据只是占体积 */
const PROBE_KEEP_DAYS = 30
const PROBE_KEEP_MAX = 5000

/**
 * 探针结果落库，并顺手把「这家现在有问题」翻译成故障信号。
 *
 * 为什么在这里而不是在探针模块里：探针只负责测，测完的结论怎么往上报告是
 * 台账层的事。而且只有台账层知道供给的 providerId / offerId 全貌。
 *
 * 只对**确定的坏证据**发信号（指纹不符 / 输出截断 / 用量虚报 / 明确失败），
 * 「过期」「没证据」不发——那不是站坏了，是我们还没测，报出去会误导路由。
 */
export async function recordProbe(record) {
  return mutate((db) => {
    const entry = {
      id: newId('r'),
      ts: nowIso(),
      ...record,
    }
    db.probes.push(entry)
    // 先按条数截断，再按时间淘汰——只按条数的话，闲时一个月也涨不到 5000，
    // 老记录会一直躺着把 db.json 撑大。
    if (db.probes.length > PROBE_KEEP_MAX) db.probes = db.probes.slice(-PROBE_KEEP_MAX)
    const cutoff = Date.now() - PROBE_KEEP_DAYS * 86400000
    const kept = db.probes.filter((p) => {
      const ts = new Date(p.ts).getTime()
      return !Number.isFinite(ts) || ts >= cutoff
    })
    if (kept.length !== db.probes.length) db.probes = kept

    // 探针结论 → 故障信号（口径见函数头）。只报「确定坏」，不报「还没测」
    const faults = []
    if (record.fingerprintOk === false) faults.push('指纹不符（疑似掉包）')
    if (record.truncated === true) faults.push('输出被截断（疑似砍额度）')
    if (record.billingInflated === true) faults.push('用量虚报')
    if (faults.length > 0) {
      const offer = db.offers.find((o) => o.id === record.offerId)
      const provider = db.providers.find((p) => p.id === record.providerId)
      recordFaultSignal(
        db,
        buildFaultSignal({
          kind: 'integrity',
          level: 'faulty',
          scope: {
            providerId: record.providerId,
            providerName: provider?.name || '',
            offerId: record.offerId,
            modelKey: record.modelKey || offer?.modelKey || null,
            model: offer?.upstreamName || '',
          },
          reason: `探针判定：${faults.join(' · ')}`,
          suggested: 'avoid',
          detail: { probeId: entry.id, faults },
        }),
      )
    } else if (record.ok === true) {
      // 探针这次正常 → 把这条供给之前的完整性故障解掉，
      // 否则一次历史污点会让它永远被避开（探针是定期跑的，它自己会证明恢复）
      clearFaultSignals(db, { offerId: record.offerId })
    }
    return entry
  })
}
/**
 * 给某个站的一个分组统一设置倍率。
 *
 * 中转站的倍率是「按分组」定的，不是按模型——所以填一次就该覆盖该分组下所有模型。
 * 单条记录仍可单独改（改完这里会显示「混合」）。
 */
/**
 * 手动改某个分组的倍率。
 *
 * 和「导入倍率」的区别只在于标记：这里写的是 ratioSource = 'custom'，
 * 站点原始值仍然留在 siteRatio 里，随时可以「恢复」。
 */
/**
 * 按站点给的分组价格信息给一条供给落价。apply-group（用户选分组）与
 * detect-groups（后台识别分组）共用——此前两处各写一遍三分支，已经漂移过一次。
 *
 * 三分支（顺序固定）：
 *  1. 站点把模型标成 0 价 → 免费（manual + 双零价）。「免费模型」分组往往倍率
 *     写 1，真正免费体现在原价上，必须先判这条，否则会被「基准价 × 倍率」算回原价。
 *     只认本分组精确命中（exact）——全站同名回落拿到的是别的分组的价格，判免费会误伤。
 *  2. 倍率已知 → 倍率模式：站点原价写进输入框，倍率另存，算钱时再乘。
 *     不依赖广场的绝对价，也不依赖用户先配好基准价。
 *  3. 只有渠道/广场的模型原价、且倍率未知 → 原价 × 1 直接填绝对价（manual）。
 *
 * 重要的口径：**倍率模式下输入框存的是「原价」**，不是最终价。
 * 最终价由 pricing.js 的 resolveOfferPrice 统一算（原价 × 倍率），只有一处。
 * 基准价表的作用是「第一次把输入框填上」，和手输平级，不能反过来盖掉手输值。
 *
 * 只改价格字段，不碰 offer.group——分组归属是调用方的语义（一边按用户选择、
 * 一边按后台识别）。返回落价方式：'free' | 'percall' | 'ratio' | 'manual' | 'skip'
 * （skip = 信息不足，调用方只记分组、价格留给用户填）。
 *
 * groupKnown：调用方保存的分组名在站点分组表里能不能对上。站方改过分组名之后
 * 必然对不上——这时倍率不是「站点没公布」，而是「我们手里的名字过期了」，
 * 必须按 skip 处理（见下面第 4 步）。
 */
/**
 * 这一行的价格该标什么币种——落价的唯一口径，别在别处再判一次。
 *
 * 规则只有两条：
 *   1. 用户手选过（currencySource === 'custom'）→ 听用户的，同步不许改；
 *   2. 没选过 → 美元。
 *
 * 为什么默认美元而不是人民币：实测这些中转站的报价就是美元——绿萝的广场接口
 * 报 gpt-4o 2.5/10、gpt-4o-mini 0.15/0.6、gemini-2.5-flash 0.3/2.5，正好是官方
 * 美元价；站点余额也是美元（provider.currency = USD）。而广场/渠道接口都
 * **不带币种字段**，所以「按站方声明」这条路根本不存在。
 *
 * 以前这里无条件写 'CNY'，等于把美元价当人民币，offerCost 再除以汇率——
 * 比价里便宜 6.68 倍、花费估算也少算 6.68 倍，页面照常渲染不报错。
 * 真遇到按人民币报价的站，用户把币种改成 CNY 就冻住了（规则 1）。
 */
function currencyOf(offer) {
  if (offer.currencySource === 'custom') {
    const c = String(offer.currency || '').toUpperCase()
    // 用户手选过的就保留（含 RUSD）；站点声明永远不会是 RUSD
    if (c === 'CNY' || c === 'RUSD') return c
    return 'USD'
  }
  return 'USD'
}

export function applySitePricing(offer, { exact, rate, sitePrice, hasBench, groupKnown = true }) {
  const siteRatio = typeof rate === 'number' ? rate : null

  // 缓存读价跟着同一次落价一起写：命中缓存的部分按它计费（通常只有输入价的 1/10），
  // 不写的话花费只能按输入全价算，缓存占比高的用户会被高估好几倍
  const scaleTo = (value) =>
    value === null || value === undefined || !Number.isFinite(Number(value))
      ? null
      : Math.round(Number(value) * (siteRatio ?? 1) * 1000) / 1000
  if (sitePrice) {
    // 站点明确没给某一项时清掉旧值，避免沿用一个已经不成立的价
    offer.cacheReadPrice = scaleTo(sitePrice.cacheReadPrice)
    offer.cacheWritePrice = scaleTo(sitePrice.cacheWritePrice)

    // ── 缓存价来源标记（2026-11-12）────────────────────────────
    // 「没有缓存价」有两种完全不同的含义，混在一起会让用户误判：
    //
    //   'explicit-zero'  站点明确报 0 → 真·免费缓存，比价里该按 0 算
    //   'site-reported'  站点报了非 0 值 → 正常
    //   'site-silent'    站点接口通了，但这条记录没这个字段 → 站点没公布
    //   'no-source'      站点压根没有价格接口（rapid/秋 的 /api/pricing 全 404）
    //                    → 只能靠账单校准或手填，不能当成「无缓存优惠」
    //
    // 关键区别在最后两个：'site-silent'/'no-source' 不能推定为「没有缓存折扣」，
    // 那会让该供给在含缓存口径下被系统性高估。界面必须能把它们区分开。
    const raw = sitePrice.cacheReadPrice
    if (raw === null || raw === undefined || !Number.isFinite(Number(raw))) {
      offer.cacheReadSource = 'site-silent'
    } else if (Number(raw) === 0) {
      offer.cacheReadSource = 'explicit-zero'
    } else {
      offer.cacheReadSource = 'site-reported'
    }
  } else if (!offer.cacheReadSource) {
    // 没有 sitePrice（站点无价格接口）：保持既有值，但打上来源标记
    // 已有值 → 说明是之前导入/手填的；没有值 → 'no-source'
    offer.cacheReadSource = offer.cacheReadPrice === null || offer.cacheReadPrice === undefined
      ? 'no-source'
      : offer.cacheReadSource || 'site-reported'
  }

  // ---- 按次计费：站点在模型广场里声明了 billing_mode=per_request / image。
  // 这类供给的单价是「每次多少钱」，和 token 口径量纲不同——塞进 per_mtok 会让
  // 比价页把 ¥1/次 当成 ¥1/百万 token 来比，结论完全错。倍率已在 model-plaza
  // 里按站点的算法（含生图独立倍率）折算过，这里直接用
  if (sitePrice && sitePrice.billingMode && sitePrice.billingMode !== 'token') {
    const call = Number(sitePrice.callPrice)
    if (sitePrice.callPrice === null || sitePrice.callPrice === undefined || !Number.isFinite(call)) {
      return 'skip'
    }
    offer.priceUnit = 'per_call'
    offer.inPrice = Math.round(call * 1000) / 1000
    offer.outPrice = null
    offer.currency = currencyOf(offer)
    offer.pricingMode = 'manual'
    offer.ratio = null
    offer.siteRatio = siteRatio
    offer.ratioSource = 'site'
    return 'percall'
  }

  // 从按次切回按量：不清掉单位的话，per_call 会带着 token 价格一起留着
  const wasPerCall = offer.priceUnit === 'per_call'
  if (wasPerCall) offer.priceUnit = 'per_mtok'

  if (exact && exact.inPrice === 0 && exact.outPrice === 0) {
    offer.pricingMode = 'manual'
    offer.ratio = null
    offer.inPrice = 0
    offer.outPrice = 0
    offer.currency = currencyOf(offer)
    offer.siteRatio = siteRatio
    offer.ratioSource = 'site'
    return 'free'
  }

  // 站点确实有分组价，但调用方没解析出倍率（分组名对不上、或站点没公布倍率）：
  // 这时不能把「未乘倍率」的原价当成手填价写下去——那会把价格放大约 10 倍。
  // 返回 skip，让调用方保留原值和分组名，等下次分组识别成功再落价。
  //
  // exact 查不到也要拦：站方改过分组名之后，行上存的旧名字在 byGroup 里也不存在，
  // 光靠 exact !== null 挡不住——这种时候原价 × 1 和「按原价买」没区别，
  // 用户看到的数字不会报错，只会安静地贵十倍。所以再加一条 groupKnown。
  if (sitePrice && siteRatio === null && (exact !== null || !groupKnown)) {
    return 'skip'
  }

  // 倍率已知 → 倍率模式。原价写进输入框（只补空，不覆盖手输），倍率另存，
  // 算钱时由 resolveOfferPrice 统一乘——这里不要预先乘好，否则改倍率得重算\n  // 每一行，而且会和「基准价 × 倍率」两套口径打架。
  if (siteRatio !== null) {
    // 价格模式存的是最终价：在旧倍率尚未被新值覆盖前还原，不能拿折后价再乘新倍率。
    if (offer.pricingMode !== 'ratio' && !wasPerCall) {
      priceToRatioMode(offer, siteRatio, sitePrice)
    }
    offer.ratio = siteRatio
    offer.siteRatio = siteRatio
    offer.ratioSource = 'site'
    offer.pricingMode = 'ratio'
    // 原价：站点给了就补空位；用户手输过的不动（基准价只是默认值，没有高优先级）
    const fill = (value) =>
      value === null || value === undefined || !Number.isFinite(Number(value))
        ? null
        : Math.round(Number(value) * 1000) / 1000
    if (sitePrice) {
      // 从按次切过来时，旧的 inPrice 是「每次多少钱」，量纲不同，不能当原价——直接覆盖
      if (wasPerCall || offer.inPrice === null || offer.inPrice === undefined) {
        offer.inPrice = fill(sitePrice.inPrice)
      }
      if (wasPerCall || offer.outPrice === null || offer.outPrice === undefined) {
        offer.outPrice = fill(sitePrice.outPrice)
      }
      // 自愈：倍率模式下输入框存的必须是「原价」。
      //
      // 历史上有两条路把折后价写进了这里：channels 接口对部分模型直接返回
      // 「原价 × 分组倍率」，以及更早的版本在落价时预先把倍率乘进去。
      // 结果算钱时又乘一次倍率——实测 kimi-k3 真实价 2，被算成 0.0295。
      //
      // 判定只看两件事：
      //   A. priceSource === 'custom' → 用户手改过，一个字都不动（商务事实）。
      //   B. 没手改标记，且现值**严格小于**站点原价 → 判为折后价残留，纠正回原价。
      //
      // 为什么不用「原价 × 倍率ⁿ」去精确匹配：折后价是用**当时的倍率**算出来的，
      // 而倍率会变（实测秋的「华强北专线」分组从 0.09 调成了 0.07，库里还留着
      // 按 0.09 折的 0.45）。拿今天的倍率去套昨天的折后价，永远对不上。
      // 而「小于原价」这个特征不依赖倍率：原价是站点公布值，比它小就一定是折过。
      //
      // 方向性安全：B 档只会把价格**抬高**到站点原价，绝不会调低。最坏情况是
      // 「少算一次折扣」，不会低估成本、不会让比价偏向该站。反过来漏改的代价
      // 是价格被静默低估几十倍，那才是真正危险的。
      const userPriced = offer.priceSource === 'custom'
      const healTo = (current, published) => {
        if (userPriced) return null
        const cur = Number(current)
        const pub = Number(published)
        if (!Number.isFinite(cur) || !Number.isFinite(pub) || pub <= 0) return null
        // 已经是原价、或比原价还大（用户自己抬过价）：不动
        if (cur >= pub - 1e-9) return null
        // 严格小于原价 → 折后价残留
        return pub
      }
      if (sitePrice.inPrice !== null && sitePrice.inPrice !== undefined) {
        const healed = healTo(offer.inPrice, sitePrice.inPrice)
        if (healed !== null) offer.inPrice = fill(healed)
      }
      if (sitePrice.outPrice !== null && sitePrice.outPrice !== undefined) {
        const healed = healTo(offer.outPrice, sitePrice.outPrice)
        if (healed !== null) offer.outPrice = fill(healed)
      }
      // 站点价格单位是元（渠道/广场都是），原价跟着标 CNY
      // 站点价格单位实测是美元（广场报价就是官方美元价），币种按行上的选择落
      if (offer.inPrice !== null || offer.outPrice !== null) {
        offer.currency = currencyOf(offer)
      }
    }
    return 'ratio'
  }

  if (sitePrice) {
    const mult = siteRatio ?? 1
    if (sitePrice.inPrice !== null && sitePrice.inPrice !== undefined) {
      offer.inPrice = Math.round(sitePrice.inPrice * mult * 1000) / 1000
    }
    if (sitePrice.outPrice !== null && sitePrice.outPrice !== undefined) {
      offer.outPrice = Math.round(sitePrice.outPrice * mult * 1000) / 1000
    }
    offer.currency = currencyOf(offer)
    offer.pricingMode = 'manual'
    offer.ratio = null
    offer.siteRatio = siteRatio
    offer.ratioSource = 'site'
    return 'manual'
  }

  return 'skip'
}

/**
 * 把一条供给从「价格模式」切到「倍率模式」时，把输入框里的数字还原成原价。
 *
 * 两个口径：价格模式的输入框是**最终价**，倍率模式的输入框是**原价**。
 * 直接切模式会把最终价当成原价再乘一遍，价格静默缩水一个倍率——必须换算。
 *
 * 先用价格模式保留的旧 ratio，再回落到旧 siteRatio；不能用本次新倍率当除数。
 * 旧倍率未知或为零时，若站点本次明确提供了原价，就直接采用，避免折后价再打折。
 * 没有可还原的倍率、也没有站点原价时保留现值，不凭空猜折扣。
 */
export function priceToRatioMode(offer, nextRatio, sitePrice = null) {
  if (!(Number.isFinite(nextRatio) && nextRatio >= 0)) return false
  const number = (v) => v === null || v === undefined || v === '' ? null : Number(v)
  // 显式切到价格模式时保留的 ratio 是这份最终价真正使用的倍率；优先于站点默认值。
  const previousRatio = number(offer.ratio)
  const previousSiteRatio = number(offer.siteRatio)
  const divisor = Number.isFinite(previousRatio) && previousRatio > 0 ? previousRatio
    : Number.isFinite(previousSiteRatio) && previousSiteRatio > 0 ? previousSiteRatio : null
  let converted = false
  for (const field of ['inPrice', 'outPrice']) {
    const value = number(offer[field])
    const published = number(sitePrice?.[field])
    if (divisor !== null && Number.isFinite(value)) {
      offer[field] = Math.round(value / divisor * 1e9) / 1e9
      converted = true
    } else if (Number.isFinite(published)) {
      // 旧折扣缺失或为零，无法从最终价反推，使用站点明确给出的未折扣原价。
      offer[field] = published
      converted = true
    }
  }
  return converted
}

/**
 * 删掉一个分组。
 *
 * 分组不是独立实体，只是 offer.group / credential.group 上的一串名字——所以
 * 「删分组」只有两件事可做：删掉这个分组下的供给行，把 Key 从分组里摘出来。
 *
 * 两种来源分开处理：
 *  - 比价页「＋」复制出来的分组：行是手写的副本，没有 Key 兜底，跟着一起删；
 *  - Key 自带的分组：Key 保留，只清掉分组归属；供给行删掉——之后在那把 Key 上
 *    重新「选分组」，apply-group 会按这把 Key 重新拉模型建行，所以删了能加回来。
 *
 * 「未指定分组」不是真分组（它只是「这把 Key 没选分组」），不接受删除。
 *
 * @returns {Promise<{group:string, removedOffers:number, keys:string[]}>}
 */
export async function deleteGroup(providerId, group) {
  return mutate((db) => {
    if (!db.providers.some((p) => p.id === providerId)) throw new Error(`站点不存在：${providerId}`)
    const name = normalizeGroup(group)
    if (!name) throw new Error('「未指定分组」不是真正的分组，不能删除')
    const rows = db.offers.filter(
      (o) => o.providerId === providerId && normalizeGroup(o.group) === name,
    )
    const keys = db.credentials.filter(
      (c) => c.providerId === providerId && normalizeGroup(c.group) === name,
    )
    if (rows.length === 0 && keys.length === 0) throw new Error(`该站没有「${name}」分组`)

    if (rows.length > 0) {
      const dead = new Set(rows.map((o) => o.id))
      db.offers = db.offers.filter((o) => !dead.has(o.id))
      // 流量计数与手动排序都按 offerId 记，删行必须一起清，否则留下孤儿键
      pruneOfferRefs(db, dead)
    }
    for (const credential of keys) {
      credential.group = ''
      // 分组都不在了，手选标记一起清掉：留着 manual 会让后台自动识别再也写不进来
      delete credential.groupSource
    }
    return { group: name, removedOffers: rows.length, keys: keys.map((c) => c.label) }
  })
}

export async function setGroupRatio(providerId, group, ratio) {
  return mutate((db) => {
    if (!db.providers.some((p) => p.id === providerId)) throw new Error(`站点不存在：${providerId}`)
    const name = normalizeGroup(group)
    const value = ratio === null || ratio === undefined || ratio === '' ? null : Number(ratio)
    if (value !== null && (!Number.isFinite(value) || value < 0)) throw new Error('倍率需要是 0 或正数')

    let updated = 0
    const siteValues = new Set()
    for (const offer of db.offers) {
      if (offer.providerId !== providerId) continue
      if (normalizeGroup(offer.group) !== name) continue
      // 手填模式 → 倍率模式：输入框里的最终价先还原成原价，否则会被再乘一遍
      if (value !== null && offer.pricingMode !== 'ratio' && offer.priceUnit !== 'per_call') {
        priceToRatioMode(offer, value)
      }
      offer.ratio = value
      offer.ratioSource = value === null ? null : value === offer.siteRatio ? 'site' : 'custom'
      // 清空倍率要同步回手填模式：pricingMode 是定价的权威开关（pricing.js 的约定），
      // 留着 'ratio' + ratio=null + 无手填价会变成自相矛盾的「未定价」行
      offer.pricingMode = value === null ? 'manual' : 'ratio'
      offer.updatedAt = nowIso()
      siteValues.add(offer.siteRatio ?? null)
      updated += 1
    }
    if (updated === 0) throw new Error(`该站没有「${name || '默认'}」分组下的模型`)
    // siteRatio 让前端能提示「站点值是多少、能不能恢复」
    const siteRatio = siteValues.size === 1 ? [...siteValues][0] : null
    return { group: name, ratio: value, updated, siteRatio }
  })
}

/**
 * 监控采集发现分组倍率变化后，把站内价格同步到站点最新倍率。
 *
 * 只动「跟随站点」的倍率模式供给（ratioSource === 'site'）：
 *   - 用户手动改过的倍率（ratioSource === 'custom'）不覆盖；
 *   - 手选分组（credential.groupSource === 'manual'）的 Key 名下供给不覆盖——
 *     那一档是用户买套餐时的商务事实，后台识别都不改，自动同步也不改；
 *   - 按次计费 / 手填价格模式没有可乘的倍率，跳过。
 *
 * 缓存读/写价在库里的口径是「站点原价 × 倍率」（applySitePricing 的 scaleTo），
 * 所以倍率变了要按新旧倍率等比缩放，不能只改 ratio 让缓存价停在旧折扣上。
 * 变了的供给走 recordPriceChanges 记一条（source: 'monitor'），和同步改价同一份审计。
 *
 * @param {object} db 会被就地修改
 * @param {string} providerId
 * @param {{at?:string}} options
 * @returns {{updated:number, skippedCustom:number, skippedPinned:number, offers:string[], byGroup:Object<string,number>}}
 */
export function syncSiteRatiosFromSnapshot(db, providerId, { at = nowIso() } = {}) {
  const provider = (db.providers || []).find((p) => p.id === providerId)
  const snapGroups = db.monitor?.snapshot?.[providerId]?.groups || {}
  const rateByGroup = new Map()
  for (const group of Object.values(snapGroups)) {
    const name = normalizeGroup(group?.name)
    if (!name || typeof group?.rate !== 'number' || !Number.isFinite(group.rate) || group.rate < 0) continue
    rateByGroup.set(name, group.rate)
  }
  // byGroup：分组名 → 本次同步了几条供给，给「最近倍率变动」标「已同步 N 条价格」用
  const result = { updated: 0, skippedCustom: 0, skippedPinned: 0, offers: [], byGroup: {} }
  if (rateByGroup.size === 0) return result

  const pinnedCredentialIds = new Set(
    (db.credentials || [])
      .filter((c) => c.providerId === providerId && c.groupSource === 'manual')
      .map((c) => c.id),
  )
  const round3 = (v) => Math.round(v * 1000) / 1000

  for (const offer of db.offers || []) {
    if (offer.providerId !== providerId) continue
    if (offer.ratioSource === 'custom') {
      result.skippedCustom += 1
      continue
    }
    if (offer.ratioSource !== 'site') continue
    if (offer.pricingMode !== 'ratio' || offer.priceUnit === 'per_call') continue
    if (offer.credentialId && pinnedCredentialIds.has(offer.credentialId)) {
      result.skippedPinned += 1
      continue
    }
    const newRate = rateByGroup.get(normalizeGroup(offer.group))
    if (newRate === undefined) continue

    const oldRatio = Number(offer.ratio)
    const ratioChanged = !(Number.isFinite(oldRatio) && oldRatio === newRate)
    const siteRatioChanged = offer.siteRatio !== newRate
    if (!ratioChanged && !siteRatioChanged) continue

    const before = { inPrice: offer.inPrice, outPrice: offer.outPrice, ratio: offer.ratio }
    // 缓存价跟着倍率等比缩放（库内口径 = 站点原价 × 倍率）
    if (ratioChanged && Number.isFinite(oldRatio) && oldRatio > 0) {
      for (const field of ['cacheReadPrice', 'cacheWritePrice']) {
        const value = Number(offer[field])
        if (offer[field] === null || offer[field] === undefined || !Number.isFinite(value)) continue
        offer[field] = round3((value * newRate) / oldRatio)
      }
    }
    offer.ratio = newRate
    offer.siteRatio = newRate
    offer.ratioSource = 'site'
    offer.updatedAt = at

    const priceChanges = diffOffer(before, {
      inPrice: offer.inPrice,
      outPrice: offer.outPrice,
      ratio: offer.ratio,
    })
    if (priceChanges.length > 0) {
      recordPriceChanges(db, {
        providerId: offer.providerId,
        providerName: provider ? provider.name : '',
        offer,
        changes: priceChanges,
        source: 'monitor',
        at,
      })
    }
    result.updated += 1
    result.offers.push(offer.id)
    const groupName = normalizeGroup(offer.group)
    result.byGroup[groupName] = (result.byGroup[groupName] || 0) + 1
  }
  return result
}

/**
 * 把自定义倍率恢复成站点公布的值。
 * @param {string} [group] 只恢复某个分组；不传则恢复该站全部
 * @returns {Promise<{restored:number, noSiteValue:string[]}>}
 */
export async function restoreSiteRatio(providerId, group) {
  return mutate((db) => {
    if (!db.providers.some((p) => p.id === providerId)) throw new Error(`站点不存在：${providerId}`)
    const name = group === undefined || group === null ? null : normalizeGroup(group)
    let restored = 0
    const noSiteValue = []
    for (const offer of db.offers) {
      if (offer.providerId !== providerId) continue
      if (name !== null && normalizeGroup(offer.group) !== name) continue
      if (offer.ratioSource !== 'custom') continue
      if (offer.siteRatio === null || offer.siteRatio === undefined) {
        noSiteValue.push(offer.upstreamName)
        continue
      }
      if (offer.pricingMode !== 'ratio' && offer.priceUnit !== 'per_call') {
        priceToRatioMode(offer, offer.siteRatio)
      }
      offer.ratio = offer.siteRatio
      offer.ratioSource = 'site'
      offer.pricingMode = 'ratio'
      offer.updatedAt = nowIso()
      restored += 1
    }
    if (restored === 0 && noSiteValue.length === 0) {
      throw new Error(`该站没有自定义过倍率，无需恢复`)
    }
    return { restored, noSiteValue }
  })
}

// --------------------------------------------------------------- 免费配额

/**
 * 给一条免费供给设置额度上限。
 *
 * 传 null 表示「没有配额」（不限量），和「额度为 0」是两件事：
 * 前者在界面上显示「—」，后者是「已用尽」。
 *
 * 归一化放在 mutate 外面——mutate 的回调是同步的，校验失败时不该已经落盘。
 */
export async function setFreeQuota(offerId, rawQuota) {
  const clearing = rawQuota === null || rawQuota === undefined
  const quota = clearing ? null : normalizeQuota(rawQuota)
  if (!clearing && quota === null) throw new Error('配额需要包含一个不小于 0 的上限')

  return mutate((db) => {
    const offer = db.offers.find((o) => o.id === offerId)
    if (!offer) throw new Error(`模型记录不存在：${offerId}`)
    offer.freeQuota = quota
    offer.updatedAt = nowIso()
    return offer
  })
}

/**
 * 真实调用后扣减免费额度。
 *
 * 单位口径沿用 quota.js：request 记次数，token / credit 记 token 数。
 * 跨窗口的先归零再记（resetIfDue），否则昨天的 used 会算进今天。
 * 没有配额的供给直接跳过——「不限量」不该被写成 0 上限。
 */
export async function consumeFreeQuota(offerId, { tokens = 0, requests = 1 } = {}) {
  if (!offerId) return null
  return mutate((db) => {
    const offer = db.offers.find((o) => o.id === offerId)
    if (!offer?.freeQuota) return null
    const current = resetIfDue(normalizeQuota(offer.freeQuota), Date.now())
    if (!current) return null
    offer.freeQuota = consumeQuota(current, { tokens, requests })
    offer.updatedAt = nowIso()
    return offer.freeQuota
  })
}

// ------------------------------------------------------------ 模型名合并

/**
 * 手动合并一批模型名：把 `names` 全部指给 `target`（别名表只做一层指向）。
 *
 * 为什么是别名而不是改 offer.modelKey：modelKey 是「写给上游的名字」的克隆，
 * 一旦改掉，请求就会带着另一个站的名字出去，直接 404。身份层单独加一层，
 * 上游永远拿原样名字，显示/比价/路由用合并后的身份。
 *
 * @param {string[]} names 要被归并的名字
 * @param {string} target 归到哪个名字（可以不在 names 里）
 */
export async function mergeModelNames(names, target) {
  return mutate((db) => {
    const wanted = (Array.isArray(names) ? names : [names]).map((n) => modelBaseKey(n)).filter(Boolean)
    const to = String(target ?? '').trim().toLowerCase()
    if (!to) throw new Error('缺少合并目标')
    if (!db.settings) db.settings = {}
    const before = db.settings.modelAliases || {}
    const table = { ...before }
    let changed = 0
    for (const name of wanted) {
      if (name === to) delete table[name]
      else table[name] = to
      changed += 1
    }
    db.settings.modelAliases = table
    // 身份键变了，手动排序的键必须跟着换，否则用户拖过的顺序会静默失效
    db.manualOrder = remapManualOrderKeys(db.manualOrder, db.offers, table, before)
    return { changed, target: to, aliases: table }
  })
}

/**
 * 拆开一个合并：让这条名字自成一档，不再参与规则归一。
 * 比如 claude-opus-4-5 确实不是 claude-opus-4.5 时，拆开就不会再被合回去。
 */
export async function splitModelName(name) {
  const base = modelBaseKey(name)
  if (!base) throw new Error('缺少模型名')
  return mutate((db) => {
    if (!db.settings) db.settings = {}
    const before = db.settings.modelAliases || {}
    const table = { ...before }
    // 指到 SPLIT_PREFIX 命名空间里的自己：不能写 base 本身，
    // 否则另一个写法的归一键正好等于它，两者又撞回一组
    table[base] = `${SPLIT_PREFIX}${base}`
    db.settings.modelAliases = table
    db.manualOrder = remapManualOrderKeys(db.manualOrder, db.offers, table, before)
    return { split: base, aliases: table }
  })
}

/** 取消一条别名（回到自动规则归一）。 */
export async function unaliasModelName(name) {
  const base = modelBaseKey(name)
  if (!base) throw new Error('缺少模型名')
  return mutate((db) => {
    if (!db.settings) db.settings = {}
    const before = db.settings.modelAliases || {}
    const table = { ...before }
    delete table[base]
    db.settings.modelAliases = table
    db.manualOrder = remapManualOrderKeys(db.manualOrder, db.offers, table, before)
    return { reset: base, aliases: table }
  })
}

/** 清空所有手动别名，全部回到自动归一。 */
export async function resetModelAliases() {
  return mutate((db) => {
    if (!db.settings) db.settings = {}
    const before = db.settings.modelAliases || {}
    const count = Object.keys(before).length
    db.settings.modelAliases = {}
    db.manualOrder = remapManualOrderKeys(db.manualOrder, db.offers, {}, before)
    return { cleared: count }
  })
}

/**
 * 合并总览（供界面展示）：现在哪些名字已经归在一起、哪些疑似该合并但还没合。
 * 只读不写：规则归一是自动的，别名表是用户决定的，这两者分开说清楚。
 */
export function modelMergeView(db, official = null) {
  const aliases = db.settings?.modelAliases || {}
  const names = db.offers.filter((o) => !o.delistedAt).map((o) => o.modelKey || o.upstreamName || '')
  const overview = modelNamesOverview(names, aliases, official)
  // 把每个分组映射回实际供给，界面上才能显示「这条合并动了几个站的几个模型」
  const byIdentity = new Map()
  for (const offer of db.offers) {
    if (offer.delistedAt) continue
    const id = identityKey(offer.modelKey || offer.upstreamName || '', aliases)
    if (!byIdentity.has(id)) byIdentity.set(id, [])
    byIdentity.get(id).push({
      offerId: offer.id,
      providerId: offer.providerId,
      upstreamName: offer.upstreamName,
      group: offer.group || '',
      paused: Boolean(db.providers.find((p) => p.id === offer.providerId)?.paused),
    })
  }
  return {
    ...overview,
    groups: overview.groups.map((g) => ({ ...g, offers: byIdentity.get(g.id) || [] })),
    aliasCount: Object.keys(aliases).length,
    aliases,
  }
}

// ------------------------------------------------------ 插件 provider 用哪把 Key

/**
 * 规范化「插件自动注册的那条 provider 用哪些 Key」。
 *
 * 存的是 Key 的 **id**（不是明文）：一把 Key 能当普通 OpenAI 兼容 provider 用，
 * 每把 Key 自己又有模型范围（modelAccess），所以「选哪几把」同时决定了
 * 插件那条 provider 会输出哪些模型。多选时每把各写一条 provider。
 *
 * 兼容旧单值字段 `nativeProviderKeyId`（读时并入数组）。
 */
export function normalizeNativeProviderKeyIds(raw, legacySingle) {
  const list = []
  const push = (value) => {
    const id = value === null || value === undefined ? '' : String(value).trim()
    if (!id) return
    if (!list.includes(id)) list.push(id)   // 去重保序
  }
  if (Array.isArray(raw)) for (const item of raw) push(item)
  else push(raw)
  push(legacySingle)
  return list
}

/**
 * 实际生效的 Key id 列表。
 * 设置里的 id 若已被删/禁用就跳过；一个都不剩 → 自动挑第一把可用 Key（与旧行为一致）。
 */
export function resolveNativeProviderKeyIds(settings) {
  const keys = Array.isArray(settings?.gateway?.keys) ? settings.gateway.keys : []
  const wanted = normalizeNativeProviderKeyIds(settings?.nativeProviderKeyIds, settings?.nativeProviderKeyId)
  const picked = []
  for (const id of wanted) {
    const hit = keys.find((k) => k && String(k.id) === id && k.enabled !== false)
    if (hit) picked.push(String(hit.id))
  }
  if (picked.length) return picked
  const first = keys.find((k) => k && k.enabled !== false)
  return first ? [String(first.id)] : []
}

/**
 * 原生 provider 的两种模式：
 *   per-key  每把 Key 各写一条 provider（模型范围天然按各自权限隔离）
 *   merged   多把 Key 合并成一条：模型清单取**并集**，但发请求只用「主 Key」
 *
 * 硬约束（写在这里免得以后有人以为能绕过）：DSH 一条 provider 只有一个 apiKey，
 * 所以 merged 也只能是「并集 + 主 Key 发请求」——并集里超出主 Key 权限的模型，
 * 请求会被网关拒（403/404）。UI 必须把这一点说清。
 */
export const NATIVE_PROVIDER_MODES = Object.freeze(['per-key', 'merged'])

export function normalizeNativeProviderMode(value) {
  const mode = value === null || value === undefined ? '' : String(value).trim()
  return NATIVE_PROVIDER_MODES.includes(mode) ? mode : 'per-key'
}

/** merged 模式下真正用来发请求的那把主 Key；未指定/已禁用 → 自动第一把可用。 */
export function resolveMergedPrimaryKeyId(settings) {
  const keys = Array.isArray(settings?.gateway?.keys) ? settings.gateway.keys : []
  const wanted = settings?.nativeProviderMergedKeyId ? String(settings.nativeProviderMergedKeyId) : ''
  if (wanted) {
    const hit = keys.find((k) => k && String(k.id) === wanted && k.enabled !== false)
    if (hit) return String(hit.id)
  }
  const first = keys.find((k) => k && k.enabled !== false)
  return first ? String(first.id) : null
}

// ------------------------------------------------ 原生 provider 的名字（键名 / 显示名）

/** profile 里 provider 的键名（`llm-pi-ai.providers[<id>]`），默认 manage-api */
export const NATIVE_PROVIDER_ID_DEFAULT = 'manage-api'
/** DSH 里看到的名字 */
export const NATIVE_PROVIDER_NAME_DEFAULT = 'ManageAPI'
/** 键名只允许小写字母/数字/连字符，1~40 字符（宿主那边按字符串键用） */
export const NATIVE_PROVIDER_ID_RE = /^[a-z0-9][a-z0-9-]{0,39}$/
export const NATIVE_PROVIDER_NAME_MAX = 40

/** 生效的键名：没设置就用默认（永远回生效值，不回 null） */
export function resolveNativeProviderId(settings) {
  const value = settings?.nativeProviderId ? String(settings.nativeProviderId).trim() : ''
  return NATIVE_PROVIDER_ID_RE.test(value) ? value : NATIVE_PROVIDER_ID_DEFAULT
}

/** 生效的显示名 */
export function resolveNativeProviderName(settings) {
  const value = settings?.nativeProviderName ? String(settings.nativeProviderName).trim() : ''
  return value && value.length <= NATIVE_PROVIDER_NAME_MAX ? value : NATIVE_PROVIDER_NAME_DEFAULT
}

// ---------------------------------------------------------- 分组本地别名

/**
 * 分组别名的键：`<providerId>::<原始分组名>`。
 *
 * 为什么按 provider 分开：不同站可能都有叫「默认」的分组，但用户想给它们
 * 起不同的名字；按站分开才不会串味。
 */
export function groupAliasKey(providerId, group) {
  return `${String(providerId || '')}::${normalizeGroup(String(group || ''))}`
}

/**
 * 取一个分组的本地别名（没有就返回 null）。
 *
 * **只用于展示**。判档、决策打分、版本判定、Key 分组选择、expose 的 group 规则
 * 一律继续用原始 `group` —— 别名是文案，不是键。谁拿它去做 key 迟早出问题。
 */
export function resolveGroupAlias(settings, providerId, group) {
  const map = (settings && settings.groupAliases) || null
  if (!map || !providerId || !group) return null
  const hit = map[groupAliasKey(providerId, group)]
  return hit ? String(hit) : null
}

/** 设置（alias 非空）或清除（空/null）一个分组的别名；不存在的站/分组直接报错，不写库。 */
export async function setGroupAlias(providerId, group, alias) {
  const name = normalizeGroup(String(group || ''))
  if (!providerId) throw new Error('缺少站点')
  if (!name) throw new Error('缺少分组名')
  const db0 = await readDb()
  const provider = (db0.providers || []).find((p) => p && p.id === providerId)
  if (!provider) throw new Error('站点不存在')
  // 分组必须该站真的出现过，否则别名永远显示不出来（也会让人以为设置没生效）
  const exists = (db0.offers || []).some((o) => o && o.providerId === providerId && normalizeGroup(o.group || '') === name)
    || (db0.credentials || []).some((c) => c && c.providerId === providerId && normalizeGroup(c.group || '') === name)
  if (!exists) throw new Error(`这个站点没有分组「${name}」`)
  const key = groupAliasKey(providerId, name)
  const clean = alias === null || alias === undefined ? '' : String(alias).trim()
  let updated = 0
  await mutate((db) => {
    const map = { ...(db.settings.groupAliases || {}) }
    if (!clean) delete map[key]
    else map[key] = clean.slice(0, 60)
    db.settings.groupAliases = map
    updated = 1
  })
  return { ok: true, providerId, group: name, alias: clean ? clean.slice(0, 60) : null }
}

/** 整体替换别名表（PATCH /api/settings 用）：非对象、非法值一律丢弃，不整单拒绝。 */
export function sanitizeGroupAliases(input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return {}
  const out = {}
  for (const [key, value] of Object.entries(input)) {
    if (typeof key !== 'string' || !key.includes('::')) continue
    const alias = value === null || value === undefined ? '' : String(value).trim()
    if (!alias) continue
    out[key.slice(0, 200)] = alias.slice(0, 60)
  }
  return out
}

// --------------------------------------------------------------- 手动排序

/**
 * 保存某个模型的手动候选顺序；传空数组即恢复自动。
 * 只影响「可用的那几条」的相对次序，不会把不可信的站提到前面。
 *
 * 键统一成**身份键**：界面上看到的「一个模型」可能由两个站名合并而成，
 * 存成身份键才能在名字写法变动后仍然命中。读的时候也按身份键查。
 */
export async function setManualOrder(modelKey, order) {
  return mutate((db) => {
    if (!db.manualOrder || typeof db.manualOrder !== 'object') db.manualOrder = {}
    const key = identityKey(String(modelKey || '').trim(), db.settings?.modelAliases || {})
    if (!key) throw new Error('缺少模型名')
    if (!Array.isArray(order) || order.length === 0) {
      delete db.manualOrder[key]
      // 「恢复自动」= 顺序和勾选一并清掉，回到全自动
      if (db.pinnedOffer) delete db.pinnedOffer[key]
      return null
    }
    db.manualOrder[key] = order.map(String)
    return db.manualOrder[key]
  })
}

/**
 * 勾选某个模型的供给为「当前使用」：与手动顺序相互独立——勾了哪条哪条就是
 * 当前选，页面顺序不动；传空 = 取消勾选，回到按顺序自动选。
 * 键与手动顺序同口径（身份键），读的时候也按身份键查。
 */
export async function setPinnedOffer(modelKey, offerId) {
  return mutate((db) => {
    const key = identityKey(String(modelKey || '').trim(), db.settings?.modelAliases || {})
    if (!key) throw new Error('缺少模型名')
    if (!offerId) {
      if (db.pinnedOffer) delete db.pinnedOffer[key]
      return null
    }
    if (!db.pinnedOffer || typeof db.pinnedOffer !== 'object') db.pinnedOffer = {}
    db.pinnedOffer[key] = String(offerId)
    return db.pinnedOffer[key]
  })
}
// ----------------------------------------------------------- 真实流量计数

// 导出给 core/fault/evidence-reset.js 用（预览清单要说清「这份计数还在不在窗口内」）。
// 两处各写一个数字迟早漂移，漂移后的症状是「预览说要清、清完评分没变」。
export const TRAFFIC_WINDOW_MS = 3600 * 1000

/**
 * 计费核对样本：每 N 次成功请求抽一条，记「本地估算 token vs 上游上报 prompt_tokens」。
 *
 * 这是唯一**不依赖站点自报数字**的独立证据：站点虚报 prompt_tokens 时，
 * 我们的 usage 记录会跟着虚报，拿它和站点账单比永远一致——只有本地按请求体
 * 重新数一遍 token，才能看出上报值是否离谱。
 */
const BILLING_SAMPLE_EVERY = 20
const BILLING_SAMPLE_KEEP = 200
let billingSampleCounter = 0

export async function recordBillingSample(offerId, entry) {
  billingSampleCounter += 1
  if (billingSampleCounter % BILLING_SAMPLE_EVERY !== 0) return null
  if (!offerId) return null
  return mutate((db) => {
    if (!Array.isArray(db.billingSamples)) db.billingSamples = []
    const row = {
      id: `bs_${Date.now().toString(36)}`,
      ts: nowIso(),
      offerId,
      providerId: entry.providerId || null,
      modelKey: entry.modelKey || null,
      localTokens: Number(entry.localTokens) || 0,
      reportedPrompt: Number(entry.reportedPrompt) || 0,
      reportedCached: Number(entry.reportedCached) || 0,
    }
    // 离谱的样本单独标出来：上报值超过本地估算 2 倍（且绝对量不小）就值得报警
    row.suspicious = row.localTokens >= 200 && row.reportedPrompt > row.localTokens * 2
    db.billingSamples.push(row)
    if (db.billingSamples.length > BILLING_SAMPLE_KEEP) {
      db.billingSamples = db.billingSamples.slice(-BILLING_SAMPLE_KEEP)
    }
    return row
  })
}

/** 某站最近的计费样本（用量核对用） */
export async function listBillingSamples(providerId, limit = 30) {
  const db = await readDb()
  return (db.billingSamples || [])
    .filter((r) => r.providerId === providerId)
    .slice(-limit)
    .reverse()
}

/**
 * 累加真实请求的成败。窗口超过 1 小时就重置——
 * 一个站上午挂了下午恢复了，不该被上午的失败一直拖累。
 *
 * fail 只记「站点故障」（5xx、超时、连接失败）；额度不足 / 限流 / 模型不在分组
 * 记在 kinds 里，不参与可用率，只用来给供给侧设冷却（见 core/fault/failure.js）。
 */
export async function addTraffic(entries, windowMs = TRAFFIC_WINDOW_MS) {
  if (!entries || entries.length === 0) return null
  return mutate((db) => {
    if (!db.traffic || typeof db.traffic !== 'object') db.traffic = {}
    const now = Date.now()
    const nowIso = new Date(now).toISOString()
    for (const [offerId, delta] of entries) {
      const row = db.traffic[offerId] || { ok: 0, fail: 0, since: nowIso, kinds: {}, quality: { samples: 0, bad: 0 } }
      if (now - new Date(row.since).getTime() > windowMs) {
        row.ok = 0
        row.fail = 0
        row.since = nowIso
        row.kinds = {}
        row.lastOkAt = null
        row.lastFailAt = null
        row.quality = { samples: 0, bad: 0 }
      }
      row.ok += delta.ok || 0
      row.fail += delta.fail || 0
      if (delta.ok) row.lastOkAt = nowIso
      if (delta.fail) row.lastFailAt = nowIso
      // 我方缺陷（网关自己的 bug / 本机网络不可达）持久化一笔计数。
      //
      // 为什么必须落盘而不是只留在 buffer 里：buffer 5 秒一清，清完就没了，
      // 诊断页因此永远看不到「今天有多少失败其实怪我们自己」。这个数字不参与
      // 可用率（fail 已经把它们排除在外），纯粹是排查用的账：一次假失败风暴
      // 之后，靠它能一眼认出「站点没坏，是我这边 507 次 ReferenceError」。
      if (delta.localDefects) row.localDefects = (row.localDefects || 0) + delta.localDefects
      // 真实响应的质量信号（空回答 / 计费虚报）：探针之外的第二类完整性证据
      if (delta.quality) {
        if (!row.quality || typeof row.quality !== 'object') row.quality = { samples: 0, bad: 0 }
        row.quality.samples += delta.quality.samples || 0
        row.quality.bad += delta.quality.bad || 0
      }
      if (delta.kinds) {
        if (!row.kinds || typeof row.kinds !== 'object') row.kinds = {}
        for (const [kind, count] of Object.entries(delta.kinds)) {
          if (!count) continue
          // 老库里的 kinds 是裸数字（{quota: 3}），新格式是 {n, lastAt}。
          // 必须原地兼容：直接写 current.n += count 会在老数据上抛
          // 「Cannot create property 'n' on number 3」，整次 addTraffic 失败，
          // 连带这一批所有供给的流量都不落盘（不只是这一条）。真实踩到过。
          // 升成对象时把原来的数字当次数保留——那是真的发生过 n 次，不是脏数据。
          //
          // 同口径也出现在 core/store/store.js 的合并逻辑里（去重时把两条供给的计数
          // 相加），那边用同一份 normalize 思路，改一处必须改两处。
          const current = kindEntryOf(row.kinds[kind])
          current.n += count
          current.lastAt = nowIso
          row.kinds[kind] = current
        }
      }
      db.traffic[offerId] = row
    }
    return db.traffic
  })
}

/**
 * 批量写空回合记录（异常诊断页）。
 *
 * 和决策日志同一个理由：每个请求都 mutate 一次等于整份重写 db.json。异常事件
 * 很少，但一旦发生往往连着几条，照样攒批写。
 */
export async function recordEmptyBatch(events = []) {
  if (!events.length) return []
  return mutate((db) => events.map((event) => recordEmptyEvent(db, event)))
}

/** 手动清空空回合记录（诊断页的「清空」按钮） */
export async function clearEmptyEventsLog() {
  return mutate((db) => clearEmptyEvents(db))
}

/**
 * 手动解除某条供给的「失败率过高」封禁。
 *
 * 为什么必须有这条路：失败率是**统计量**，而统计量会冤枉人。真实踩过的两次——
 * 一是网关自己的 bug 制造了 507 次假失败；二是低频使用（个人站一小时的订单
 * 只有几十个）时 5 次失败就够触发阈值。此时唯一的恢复手段是「等」，而界面
 * 说的「10 分钟」因为取 lastFailAt 作起点，实测可能要等更久；「放行可疑供给」
 * 开关又明确不影响这一类。等于用户被判了刑却没有申诉入口。
 *
 * 只清「真实流量计数」，不动探针证据：探针是可复现的独立证据，
 * 用户点一下按钮不该把站点真实的掉包/截断记录也一并洗掉。
 *
 * @param {string} offerId
 * @returns {Promise<{ok:boolean, before?:object|null}>}
 */
export async function clearTrafficBlock(offerId) {
  return mutate((db) => {
    if (!db.traffic || typeof db.traffic !== 'object') return { ok: false, before: null }
    const row = db.traffic[offerId]
    if (!row) return { ok: false, before: null }
    const before = {
      ok: row.ok || 0,
      fail: row.fail || 0,
      since: row.since || null,
      kinds: Object.keys(row.kinds || {}),
    }
    // 只清「失败率」这一笔，不删整行。
    //
    // 以前的实现是 delete db.traffic[offerId]，把整条统计一起丢掉——成功次数、
    // 响应质量样本（quality）、各类不可用的时间全部归零。那是「重新开一个干净
    // 统计窗口」的语义，比用户按下这个按钮时想表达的「别再按失败率封它了」多得多：
    //   · 成功次数清零会让可用率失去分母，供给退回「没有可信样本」边缘
    //   · quality 清零等于把站点真实的空回答/虚报证据一并洗掉（那是探针之外
    //     唯一还能抓到这类问题的来源）
    // 用户点的是「解除封禁」，不是「证明这个站从来没出过错」。
    //
    // 现在：只把失败计数与最后一笔失败时间归零，成功计数与质量证据原样保留。
    // 窗口起点（since）也不动——它决定「这一小时的统计」怎么算，与封禁无关。
    row.fail = 0
    row.lastFailAt = null
    // 失败率封禁只由 ok/fail 决定，kinds 里的是额度/限流类，本来就不参与这个
    // 判定（它们进冷却走时间窗口，不是比率）。所以 kinds 不动——那是「站点
    // 上游现在在排队」的真实记录，清掉会让用户误以为限流也一并解决了。
    db.traffic[offerId] = row
    return { ok: true, before }
  })
}

/** 建一条临时改道账：原站出问题，流量先走别家，20 分钟后复检 */
export async function recordEmptyDetour(entry) {
  return mutate((db) => recordDetour(db, entry))
}

/** 解除改道（复检连续正常 / 用户手动） */
export async function resolveEmptyDetour(offerId, options = {}) {
  return mutate((db) => resolveDetour(db, offerId, options))
}

/** 清掉某个供给上的故障信号（恢复时调） */
export async function clearFaults({ offerId = null, providerId = null } = {}) {
  return mutate((db) => clearFaultSignals(db, { offerId, providerId }))
}

/** 记一次改道复检的结果（连续正常到阈值就自动解除改道） */
export async function noteEmptyDetourCheck(offerId, { ok } = {}) {
  return mutate((db) => noteDetourCheck(db, offerId, { ok }))
}

/**
 * 批量写决策日志。
 *
 * 每个网关请求都单独 mutate 一次的话，等于每请求把 1MB 的 db.json 读一遍再整份重写，
 * 高峰期写放大非常吓人。调用方（server.js）攒几秒再一起写，语义不变。
 *
 * 顺路更新两份诊断聚合（与决策日志同源，不额外发任何请求）：
 *   - db.errorbook  错误指纹账本：failures[] 与断流原因归一化后沉淀，不受 500 条滚动窗口影响
 *   - db.offerStats 供给表现时间序列：按供给×小时聚合成功/失败/TTFT/TPS/估算费用等，
 *     这是将来「站点综合评判（速度/稳定性/置信度）」直接消费的数据
 */
export async function recordRoutingBatch(entries = []) {
  if (!entries.length) return []
  return mutate((db) => {
    if (!Array.isArray(db.routing)) db.routing = []
    if (!db.errorbook || typeof db.errorbook !== 'object') db.errorbook = {}
    if (!db.offerStats || typeof db.offerStats !== 'object') db.offerStats = {}
    // 入队时已经盖过请求完成时刻，落盘只补没盖过的时间（老调用方）
    const records = entries.map((entry) => ({ id: newId('g'), ...entry, ts: entry.ts || nowIso() }))
    db.routing.push(...records)
    if (db.routing.length > 500) db.routing = db.routing.slice(-500)

    // ---- 诊断聚合：只在有供给的批次才去碰价格表（offerCost 不便宜）
    //
    // 「有供给」不只是 chosenOfferId：整单失败时一个都没选中（chosenOfferId 为
    // null），但 failures[] 里每一条都是某条供给真的被试过、真的失败了。
    // 只按 chosenOfferId 判会把这批失败整批丢掉——供给表现里看不到，
    // 诊断规则也就永远解释不了「这个站今天试了 20 次一次没成」。
    const needStats = records.some(
      (r) => r.chosenOfferId || (r.failures || []).some((f) => f && f.offerId),
    )
    let offerById = null
    if (needStats) {
      offerById = new Map((db.offers || []).map((o) => [o.id, o]))
    }
    for (const record of records) {
      // 错误账本：被试供给的失败原文 + 断流原因，都要沉淀
      for (const f of record.failures || []) {
        const fp = fingerprintError(f.error)
        if (fp) applyErrorToBook(db.errorbook, fp, { providerName: f.providerName, offerId: f.offerId, at: record.ts })
      }
      if (record.outcome === 'stream-broken' && record.streamError) {
        const fp = fingerprintError(record.streamError)
        if (fp) applyErrorToBook(db.errorbook, fp, { providerName: record.chosenProviderName, offerId: record.chosenOfferId, at: record.ts })
      }
      // 供给表现时间序列
      if (needStats) {
        applyRoutingToStats(db.offerStats, record, {
          offerById,
          settings: db.settings || {},
          benchmarks: db.benchmarks || {},
        })
      }
    }
    // 瘦身按天做一次就够：批次里随便挑一条的时间戳当「今天」
    const today = records[records.length - 1].ts
    if (!db._diagPrunedAt || today.slice(0, 10) !== String(db._diagPrunedAt).slice(0, 10)) {
      pruneErrorbook(db.errorbook, Date.parse(today) || Date.now())
      pruneOfferStats(db.offerStats, Date.parse(today) || Date.now())
      db._diagPrunedAt = today
    }
    return records
  })
}

export async function listRouting(limit = 50) {
  const db = await readDb()
  return (db.routing || []).slice(-limit).reverse()
}

// --------------------------------------------------------------- public view

/** 给前端的视图：去掉密文，只留可识别信息。 */
export async function publicState() {
  const db = await readDb()
  return {
    settings: db.settings,
    providers: db.providers.map(publicProvider),
    credentials: db.credentials.map((c) => ({
      id: c.id,
      providerId: c.providerId,
      label: c.label,
      tail: c.tail,
      quotaRemaining: c.quotaRemaining,
      currency: c.currency,
      quotaUpdatedAt: c.quotaUpdatedAt,
      expiresAt: c.expiresAt,
      createdAt: c.createdAt,
    })),
    offers: db.offers,
    probeCount: db.probes.length,
  }
}

// ------------------------------------------------------------------ 登录态

/** 自动重登的冷却：同一站 10 分钟内不重复自动登录（防止反复触发站点风控） */
const RELOGIN_COOLDOWN_MS = 10 * 60 * 1000
const reloginAt = new Map()

export function reloginAllowed(providerId, now = Date.now()) {
  const last = reloginAt.get(providerId) || 0
  return now - last >= RELOGIN_COOLDOWN_MS
}

/** 记录一次自动重登尝试（无论成败），进入冷却 */
export function markRelogin(providerId, now = Date.now()) {
  reloginAt.set(providerId, now)
}

/** 手动登录成功后清掉冷却，让自动续期立刻可用 */
export function clearReloginCooldown(providerId) {
  reloginAt.delete(providerId)
}

/**
 * 账号密码登录并把凭据写回站点。产物（access token）写入现有
 * adminToken 字段——下游余额/公告/用量核对/分组识别零改动复用；
 * Sub2API 的 refresh token 单独加密存（旋转式，续期时更新）。
 *
 * **登录前先只读识别系别**（零风险）：系别确定就走确定性端点；识别不出
 * 才退化为双端点试探——那会向站点发一次「错误协议」的失败登录，部分站
 * 对失败登录有风控计数，所以必须由用户显式确认（confirmUnknown）。
 *
 * 登录成功同时把 kind 修正为登录实际使用的系别（unknown 站的双端点
 * 试探结果是免费可靠的系别证据）。
 */
/**
 * 程序化登录/刷新要不要带浏览器化请求头（settings.loginBrowserHeaders，默认开）。
 *
 * 关掉是为了留一条退路：某个站若因为我们「太像脚本」而报错，可以关了这个开关再试。
 */
/** 登录 / 刷新 / 会话校验用的站点地址：API 端点没填时退回站点地址（有些站只填了网站地址）。 */
function authBaseOf(p) {
  return (p && (p.baseUrl || p.apiBase || p.siteUrl)) || ''
}

function loginBrowserHeadersOf(db) {
  return !(db && db.settings && db.settings.loginBrowserHeaders === false)
}

export function loginWithCredentials(providerId, options) {
  if (renewals.has(providerId)) throw new Error('此站正在更新令牌，请稍后再试')
  const pending = loginAndSave(providerId, options).finally(() => renewals.delete(providerId))
  renewals.set(providerId, pending)
  return pending
}

async function loginAndSave(providerId, { user, password, confirmUnknown = false }) {
  const db = await readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new Error(`站点不存在：${providerId}`)

  const AUTH_KINDS = ['sub2api', 'one-api', 'new-api']
  let kind = AUTH_KINDS.includes(provider.kind) ? provider.kind : null
  let detected = null
  if (!kind) {
    // 只读探测：/api/status、/api/v1/settings/public 等，不产生任何写操作
    detected = await providers
      .detectProviderKind({ baseUrl: authBaseOf(provider), timeoutMs: 5000 })
      .catch(() => ({ kind: 'unknown', evidence: '探测失败' }))
    if (AUTH_KINDS.includes(detected.kind)) kind = detected.kind
  }
  if (!kind) {
    // 系别识别不出：双端点试探会向站点发错误协议的登录请求（可能失败）
    if (!confirmUnknown) {
      const error = new Error(
        `无法识别站点系别（${detected?.evidence || '探测无结果'}）。将依次尝试 Sub2API 与 OneAPI/NewAPI 两种登录协议，` +
          '其中一次是「错误协议」的失败登录（部分站会据此计风控），确认继续？',
      )
      error.needConfirm = true
      error.evidence = detected?.evidence || null
      throw error
    }
    kind = undefined // 用户确认后才双试
  }

  const result = await providers.loginProvider({
    baseUrl: authBaseOf(provider),
    kind,
    user,
    password,
    browserHeaders: loginBrowserHeadersOf(db),
  })

  const encrypted = await encryptSecret(JSON.stringify({ user, password }))
  const tokenEnc = await encryptSecret(result.token)
  const refreshEnc = result.refreshToken ? await encryptSecret(result.refreshToken) : null

  await mutate((db) => {
    const p = db.providers.find((x) => x.id === providerId)
    if (!p) return
    p.adminToken = tokenEnc
    p.adminTokenTail = String(result.token).slice(-6)
    p.adminTokenSource = 'login'
    p.loginCred = encrypted
    p.refreshTokenEnc = refreshEnc
    p.adminTokenExpiresAt = result.expiresAt || null
    p.tokenRenewedAt = nowIso()
    p.tokenRenewMethod = 'login'
    p.tokenRenewError = null
    p.tokenRenewAttemptAt = nowIso()
    p.sessionDead = false
    p.loginUserName = String(user || '').trim() || p.loginUserName || null
    p.adminUserId = result.userId || p.adminUserId || null
    // 双端点试探的结果就是系别证据（unknown 站也能借此归位）
    if (result.kind) {
      p.kind = result.kind
      p.kindSource = 'auto'
    }
    p.tokenStatus = 'ok'
    p.tokenStatusAt = nowIso()
    p.tokenStatusMessage = null
    p.updatedAt = nowIso()
  })
  clearReloginCooldown(providerId)

  // 充值汇率（站点单价）：登录成功后顺手读一次 /api/status
  await refreshSiteUnitPrice(providerId).catch(() => null)

  return { ok: true, token: result.token, kind: result.kind, via: result.refreshToken ? 'sub2api' : 'one-api' }
}

/** User explicitly imports a website login response after completing its human check. */
export function importProviderSession(providerId, input) {
  if (renewals.has(providerId)) throw new Error('此站正在更新令牌，请稍后再试')
  const pending = importAndSaveSession(providerId, input).finally(() => renewals.delete(providerId))
  renewals.set(providerId, pending)
  return pending
}

async function importAndSaveSession(providerId, input) {
  const provider = (await readDb()).providers.find((p) => p.id === providerId)
  if (!provider) throw new Error('站点不存在')
  const session = parseProviderSession(input)
  const verified = await validateProviderSession({ baseUrl: authBaseOf(provider), kind: provider.kind, session, knownUserId: provider.adminUserId })
  const tokenEnc = await encryptSecret(session.token)
  const refreshEnc = session.refreshToken ? await encryptSecret(session.refreshToken) : null
  await mutate((db) => {
    const p = db.providers.find((item) => item.id === providerId)
    const same = p && ['baseUrl', 'kind', 'adminToken', 'adminTokenSource', 'refreshTokenEnc', 'loginCred', 'adminUserId']
      .every((key) => JSON.stringify(p[key]) === JSON.stringify(provider[key]))
    if (!same) throw new Error('校验期间站点地址或凭据已改变，本次导入未覆盖，请重新导入')
    p.adminToken = tokenEnc
    p.adminTokenTail = session.token.slice(-6)
    p.adminTokenSource = 'session'
    p.refreshTokenEnc = refreshEnc
    if (p.loginCred === undefined) p.loginCred = null
    // 这里**绝不能**清 loginCred：每次后台自动登录成功都会走这条导入，
    // 清了就等于「填一次就记住」永远失效（用户实测：每次都被要求重新输密码）。
    p.adminTokenExpiresAt = session.expiresAt
    p.adminUserId = verified.userId
    p.kind = verified.kind
    p.kindSource = 'auto'
    p.tokenRenewedAt = nowIso()
    p.tokenRenewMethod = 'session-import'
    p.tokenRenewError = null
    p.tokenRenewAttemptAt = nowIso()
    p.sessionDead = false
    p.tokenStatus = 'ok'
    p.tokenStatusAt = nowIso()
    p.tokenStatusMessage = null
    p.updatedAt = nowIso()
  })
  clearReloginCooldown(providerId)
  return { ok: true, kind: verified.kind, renewable: Boolean(refreshEnc), expiresAt: session.expiresAt, userId: verified.userId }
}

/**
 * 校准站点充值汇率（1 个站内额度单位 = 多少人民币）。
 *
 * 为什么必须自动做：中转站按「额度单位」记账，绝大多数 1 单位 = ¥1，但有一批按
 * 官方美元价收 ¥7 / ¥7.3（格子API 实测：充 ¥7 到账 quota 500000 = 1 单位）。
 * 这类站不填汇率，余额会把 ¥7 显示成 $1、实际消费少算 7 倍、阈值判断整反。
 *
 * 数据来源只有一个：站点 /api/status 的 `price`（充值价格 元/美元）。
 * 用户手填过（unitPriceSource='manual'）绝不覆盖——他填的才是商务事实。
 *
 * @returns {Promise<number|null>} 读到并写入的汇率；读不到/被手填挡住返回 null
 */
export async function refreshSiteUnitPrice(providerId) {
  const db = await readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) return null
  const unitPrice = await providers
    .fetchSiteUnitPrice({ baseUrl: authBaseOf(provider), timeoutMs: 5000 })
    .catch(() => null)
  if (!unitPrice) return null
  await mutate((db2) => {
    const p = db2.providers.find((x) => x.id === providerId)
    if (!p) return
    if (p.unitPriceSource === 'manual' && Number(p.unitPrice) > 0) return
    p.unitPrice = unitPrice
    p.unitPriceSource = 'auto'
    p.updatedAt = nowIso()
  })
  return unitPrice
}

/** 旋转刷新令牌只能消费一次：同站所有调用共享同一个续期。 */
const renewals = new Map()
export function autoRelogin(providerId, options = {}) {
  if (renewals.has(providerId)) return renewals.get(providerId)
  // refresh_token 单次可用：探测在跑时不要再拿同一个去刷
  if (tokenProbes?.has(providerId)) return Promise.resolve({ ok: false, reason: '此站正在做续期探测，请稍后再试' })
  const pending = renewProviderSession(providerId, options).finally(() => renewals.delete(providerId))
  renewals.set(providerId, pending)
  return pending
}

/** 这个站的令牌能不能自动续、靠什么续（界面、续期、调度共用这一口径）。 */
export function renewModeOf(p) {
  if (!p) return null
  if (!['login', 'session'].includes(p.adminTokenSource)) return null
  if (p.refreshTokenEnc) return 'refresh'
  if (p.adminTokenSource === 'login' && p.loginCred) return 'login'
  return null
}

/** 到期前主动续期的提前量：令牌寿命的一半（短寿令牌最多提前一半寿命）。 */
const RENEW_LEAD_MIN_MS = 10 * 60 * 1000
const RENEW_LEAD_RATIO = 0.5
/** 被判死的会话多久强制重试一次：403/404 可能是临时风控或发版，不永久焊死。 */
const DEAD_RETRY_MS = 6 * 60 * 60 * 1000

async function renewProviderSession(providerId, { force = false, ignoreCooldown = false } = {}) {
  const db = await readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) return { ok: false, reason: '站点不存在' }
  const imported = provider.adminTokenSource === 'session'
  if (provider.adminTokenSource === 'manual') return { ok: false, reason: '手动令牌不做自动覆盖' }
  if (!['login', 'session'].includes(provider.adminTokenSource)) return { ok: false, reason: '当前令牌不做自动覆盖，请账号登录启用续期' }
  if (provider.sessionDead && !force) {
    return { ok: false, reason: provider.tokenRenewError || '站点的刷新会话已失效，请重新登录后导入登录响应' }
  }
  if (imported && !provider.refreshTokenEnc) return { ok: false, reason: '此网站会话没有可用的刷新令牌，请在站点重新登录并导入登录响应' }
  if (!provider.loginCred && !provider.refreshTokenEnc) return { ok: false, reason: '没有登录凭据，请重新登录' }
  if (!ignoreCooldown && !reloginAllowed(providerId)) return { ok: false, reason: '自动续期冷却中（10 分钟内已尝试过）' }
  markRelogin(providerId)
  let deadSession = false
  try {
    let result
    let method = 'login'
    if (provider.refreshTokenEnc) {
      try {
        result = await providers.refreshProviderToken({
          baseUrl: authBaseOf(provider),
          refreshToken: await decryptSecret(provider.refreshTokenEnc),
          browserHeaders: loginBrowserHeadersOf(db),
        })
        method = 'refresh'
      } catch (error) {
        // 仅在上游明确不支持或刷新凭据失效时重登；超时/限流/故障不追加登录请求。
        const denied = [400, 401, 403, 404, 405].includes(error.status)
        if (!denied) {
          throw new Error(imported
            ? '网站会话暂时无法刷新，请稍后重试；持续失败时请在站点重新登录并导入登录响应'
            : error.message || String(error))
        }
        // 刷新被站点拒绝：只要存了账号密码就退回账号登录。session 导入的站
        // 也可能另存了账号密码（秋实测 refresh 已失效、账号登录却可用）。
        if (!provider.loginCred) {
          deadSession = true
          throw new Error(imported
            ? (error.status === 401
                ? '站点的刷新会话已失效（登录会话到期或被撤销，刷新令牌救不回来），请在站点重新登录后导入新的登录响应'
                : `站点拒绝了刷新请求（HTTP ${error.status}，可能是临时风控或接口异常），已暂停自动续期并会在稍后重试；若持续失败请重新登录后导入登录响应`)
            : (error.message || String(error)))
        }
      }
    }
    if (!result) {
      if (!provider.loginCred) {
        throw new Error(imported ? '网站会话无法刷新，请在站点重新登录并导入登录响应' : '没有登录凭据，请重新登录')
      }
      const plain = JSON.parse(await decryptSecret(provider.loginCred))
      result = await providers.loginProvider({
        baseUrl: authBaseOf(provider), kind: provider.kind === 'relay' ? undefined : provider.kind,
        user: plain.user, password: plain.password,
        browserHeaders: loginBrowserHeadersOf(db),
      })
    }
    const tokenEnc = await encryptSecret(result.token)
    const refreshEnc = result.refreshToken ? await encryptSecret(result.refreshToken) : null
    const saved = await mutate((db) => {
      const p = db.providers.find((x) => x.id === providerId)
      // 网络请求期间用户换了令牌或账号，不覆盖他的新选择。
      if (!p || ['baseUrl', 'kind', 'adminToken', 'adminTokenSource', 'refreshTokenEnc', 'loginCred']
        .some((key) => JSON.stringify(p[key]) !== JSON.stringify(provider[key]))) return false
      p.adminToken = tokenEnc
      p.adminTokenTail = String(result.token).slice(-6)
      if (refreshEnc) p.refreshTokenEnc = refreshEnc
      p.adminTokenExpiresAt = result.expiresAt || null
      p.tokenRenewedAt = nowIso()
      p.tokenRenewAttemptAt = nowIso()
      p.tokenRenewMethod = method
      if (method === 'login') p.adminUserId = result.userId || p.adminUserId || null
      p.tokenRenewError = null
      p.sessionDead = false
      p.tokenStatus = 'ok'
      p.tokenStatusAt = nowIso()
      p.tokenStatusMessage = null
      p.updatedAt = nowIso()
      return true
    })
    if (!saved) return { ok: false, reason: '令牌已被更换，本次续期未覆盖' }
    // 短 TTL 不能被十分钟冷却锁死；成功后的保护窗口至多为新令牌剩余寿命的一半。
    const remaining = Date.parse(result.expiresAt) - Date.now()
    if (Number.isFinite(remaining) && remaining > 0) {
      reloginAt.set(providerId, Date.now() - RELOGIN_COOLDOWN_MS + Math.min(RELOGIN_COOLDOWN_MS, remaining / 2))
    }
    return { ok: true, token: result.token, method }
  } catch (error) {
    const message = error.message || String(error)
    // 网络故障/限流只记原因，不给仍在有效期内的访问令牌判失效。
    await mutate((db) => {
      const p = db.providers.find((x) => x.id === providerId)
      if (!p || JSON.stringify(p.adminToken) !== JSON.stringify(provider.adminToken)) return
      p.tokenRenewError = message
      p.tokenRenewAttemptAt = nowIso()
      if (deadSession) {
        p.sessionDead = true
        p.tokenStatus = 'invalid'
        p.tokenStatusAt = nowIso()
        p.tokenStatusMessage = message
      }
      // 验证码历史要留住：这次是验证码，下次哪怕错误是别的，也不能判成「能自动重登」
      if (isCaptchaError(message)) p.tokenCaptchaAt = nowIso()
      p.updatedAt = nowIso()
    })
    return { ok: false, reason: message }
  }
}

/** 已知有效期在五分钟内到期时预刷新；未知有效期继续走鉴权失败后续期。 */
export async function ensureAdminToken(providerId) {
  const db = await readDb()
  const p = db.providers.find((x) => x.id === providerId)
  const expires = Date.parse(p?.adminTokenExpiresAt)
  if (['login', 'session'].includes(p?.adminTokenSource) && Number.isFinite(expires) && expires <= Date.now() + 5 * 60 * 1000) {
    const result = await autoRelogin(providerId)
    if (result.ok) return result.token
  }
  return revealAdminToken(providerId)
}

/** 显式获取旧版官方长期管理令牌；不自动调用会撤销旧令牌的接口。 */
export async function obtainLongLivedToken(providerId) {
  const db = await readDb()
  const p = db.providers.find((x) => x.id === providerId)
  if (!p) throw new Error('站点不存在')
  if (!['one-api', 'new-api'].includes(p.kind)) throw new Error('此站请使用账号登录自动续期，或导入站点后台生成的长期令牌')
  if (renewals.has(providerId)) throw new Error('此站正在续期，请稍后再试')
  const pending = (async () => {
    const result = await providers.generateLongLivedToken({ baseUrl: authBaseOf(p),
      adminToken: await revealAdminToken(providerId), userId: p.adminUserId })
    const encrypted = await encryptSecret(result.token)
    await mutate((db) => {
      const target = db.providers.find((x) => x.id === providerId)
      if (!target || JSON.stringify(target.adminToken) !== JSON.stringify(p.adminToken)) throw new Error('站点凭据已改变，请重新导入长期令牌')
      target.adminToken = encrypted
      target.adminTokenTail = result.token.slice(-6)
      target.adminTokenSource = 'long-lived'
      target.adminTokenExpiresAt = null
      target.refreshTokenEnc = null
      // 换长期令牌不动账号密码（它跟令牌是两套东西）
      target.tokenRenewedAt = nowIso()
      target.tokenRenewMethod = 'official'
      target.tokenStatus = 'ok'
      target.tokenStatusMessage = null
      target.tokenRenewError = null
      target.updatedAt = nowIso()
    })
    return { ok: true, token: result.token }
  })().finally(() => renewals.delete(providerId))
  renewals.set(providerId, pending)
  return pending
}

/**
 * 续期探测锁：和 autoRelogin 互斥。
 *
 * refresh_token 是**旋转式、只能消费一次**的。健康检查与自动续期同时拿同一个
 * refresh_token 去刷，后到的必然失败，还会把 tokenStatus 打成红的假故障。
 */
const tokenProbes = new Map()

/**
 * 这个站现在是否有续期动作在跑（账号重登 or 只测 refresh）。
 *
 * 旋转式 refresh_token 只能消费一次，所以「链、探测、自动重登」必须看得见彼此：
 * 续期链在开跑前用它挡一次，避免和探测并发抢同一个 refresh_token。
 */
export function isRenewBusy(providerId) {
  return renewals.has(providerId) || tokenProbes.has(providerId)
}

/**
 * 只测 refresh 的续期探测（**绝不触发账号登录**，避免人机验证/冷却污染）。
 *
 * 三种结果：
 *   - 站不是 sub2api / 没有 refresh_token → `{ok:false, reason:'no-refresh-token'}`，不尝试任何登录
 *   - 刷新成功 → 写回新令牌对、expiresAt、tokenRenewedAt，tokenStatus=ok，返回 `{ok:true, method:'refresh', expiresAt}`
 *   - 刷新失败 → **不覆盖现有令牌**，只记 tokenRenewError 原文，返回 `{ok:false, error}`
 *
 * @param {string} providerId
 * @returns {Promise<{ok:boolean, method?:string, expiresAt?:string|null, reason?:string, error?:string}>}
 */
export async function testTokenRenewal(providerId) {
  if (tokenProbes.has(providerId)) return { ok: false, reason: '此站正在做续期探测，请稍后再试' }
  if (renewals.has(providerId)) return { ok: false, reason: '此站正在自动续期，请稍后再试' }
  const pending = probeRefreshOnly(providerId).finally(() => tokenProbes.delete(providerId))
  tokenProbes.set(providerId, pending)
  return pending
}

async function probeRefreshOnly(providerId) {
  const db = await readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) return { ok: false, reason: '站点不存在' }
  if (!provider.refreshTokenEnc) {
    // 北辰那种「只贴了 access_token」的会话就走这里：只说明原因，不去撞登录/验证码
    return { ok: false, reason: 'no-refresh-token' }
  }
  let refreshToken = ''
  try {
    refreshToken = await decryptSecret(provider.refreshTokenEnc)
  } catch {
    refreshToken = ''
  }
  if (!refreshToken) return { ok: false, reason: 'no-refresh-token' }
  try {
    const result = await providers.refreshProviderToken({
      baseUrl: authBaseOf(provider), refreshToken,
      browserHeaders: loginBrowserHeadersOf(db),
    })
    const tokenEnc = await encryptSecret(result.token)
    const refreshEnc = result.refreshToken ? await encryptSecret(result.refreshToken) : provider.refreshTokenEnc
    const saved = await mutate((db2) => {
      const p = db2.providers.find((x) => x.id === providerId)
      // 网络期间用户换了令牌/地址/系别 → 不覆盖他的新选择
      if (!p || ['baseUrl', 'kind', 'adminToken', 'adminTokenSource', 'refreshTokenEnc']
        .some((key) => JSON.stringify(p[key]) !== JSON.stringify(provider[key]))) return false
      p.adminToken = tokenEnc
      p.adminTokenTail = String(result.token).slice(-6)
      p.refreshTokenEnc = refreshEnc
      p.adminTokenExpiresAt = result.expiresAt || null
      p.tokenRenewedAt = nowIso()
      p.tokenRenewMethod = 'refresh'
      p.tokenRenewError = null
      p.tokenStatus = 'ok'
      p.tokenStatusAt = nowIso()
      p.tokenStatusMessage = null
      p.updatedAt = nowIso()
      return true
    })
    if (!saved) return { ok: false, reason: '令牌已被更换，本次探测未覆盖' }
    clearReloginCooldown(providerId)
    return { ok: true, method: 'refresh', expiresAt: result.expiresAt || null }
  } catch (error) {
    const message = error && error.message ? error.message : String(error)
    // 只记原因，绝不覆盖仍在有效期内的令牌
    await mutate((db2) => {
      const p = db2.providers.find((x) => x.id === providerId)
      if (!p || JSON.stringify(p.refreshTokenEnc) !== JSON.stringify(provider.refreshTokenEnc)) return
      p.tokenRenewError = message
      if (isCaptchaError(message)) p.tokenCaptchaAt = nowIso()
      p.tokenStatusAt = nowIso()
      p.updatedAt = nowIso()
    })
    return { ok: false, error: message }
  }
}

/**
 * 定时「续期健康检查」：对所有「有 refresh_token 的 sub2api 站」做一次 refresh-only 探测。
 * 到期判断由调度器负责（settings.tokenHealthIntervalMinutes），这里只逐站探测。
 */
const HEALTH_PROBE_WINDOW_MS = 7 * 24 * 3600 * 1000

export async function checkTokenRenewalHealth({ logger = console, now = Date.now() } = {}) {
  const db = await readDb()
  const results = []
  for (const provider of db.providers) {
    if (!provider || !provider.refreshTokenEnc || provider.paused) continue
    // 离到期还早的站不主动消耗旋转式 refresh_token；只在 7 天内到期或到期时间未知时探测。
    const expiresAt = Date.parse(provider.adminTokenExpiresAt || '')
    if (Number.isFinite(expiresAt) && expiresAt - now > HEALTH_PROBE_WINDOW_MS) {
      results.push({ providerId: provider.id, providerName: provider.name, ok: false, skipped: 'not-near-expiry' })
      continue
    }
    // 正在自动续期/用户手动操作时让路，别把「忙」记成刷新失败。
    if (isRenewBusy(provider.id)) {
      results.push({ providerId: provider.id, providerName: provider.name, ok: false, skipped: 'busy' })
      continue
    }
    const r = await testTokenRenewal(provider.id).catch((error) => ({ ok: false, error: String(error?.message || error) }))
    results.push({ providerId: provider.id, providerName: provider.name, ...r })
    if (!r.ok && !r.skipped) logger.warn?.(`[令牌健康] ${provider.name} 刷新失败：${r.error || r.reason || '未知原因'}`)
  }
  return results
}

/**
 * 「续期错误」里哪些代表 **refresh 真的没救了**。
 *
 * 这几个词是各站 sub2api / one-api 刷新接口的固定失败文案；命中就说明
 * 「不是这次网络抖了，是这枚 refresh_token 已作废」——这时候到期日才变成
 * 「必须在该日前重新登录」的硬截止。其它错误（超时、5xx、验证码拦）只算
 * 「这次没续上」，下次还会再试，不据此报警。
 */
const FATAL_RENEW_ERROR = /invalid.?refresh|refresh.?token.?invalid|invalid_grant|登录已失效|请重新登录/i

/**
 * 到期语义：把「访问令牌到期」翻译成前端能直接渲染的两种情况。
 *
 * - `autoRenewable`：到期会被自动续（refresh/login 且有凭据、且最近没有致命错误）；
 * - `mustReloginBy`：**只有**不能自动续时才有值，是「必须在该时间前到浏览器重新登录」的硬截止；
 * - `level`：不可自动续且 ≤24h → urgent；≤72h → warn；其余 ok。
 *
 * 关键区分（用户确认过的口径）：能自动续的站即使 12 小时后到期也只是 warn，
 * 不该按硬截止报警——那会天天吓人。
 *
 * @param {any} provider 原始 provider 记录（含密文字段也没关系，只读布尔与时间）
 * @param {string|null} renewal publicProvider 算出来的续期方式
 * @param {number} [now]
 */
export function tokenDeadlineOf(provider, renewal, now = Date.now()) {
  const expiresAt = provider && provider.adminTokenExpiresAt ? String(provider.adminTokenExpiresAt) : null
  const at = expiresAt ? new Date(expiresAt).getTime() : NaN
  if (!expiresAt || !Number.isFinite(at)) {
    return { expiresAt: null, autoRenewable: false, mustReloginBy: null, daysLeft: null, level: 'unknown' }
  }
  const hoursLeft = (at - now) / 3600_000
  const daysLeft = Math.round((hoursLeft / 24) * 10) / 10
  const fatal = FATAL_RENEW_ERROR.test(String(provider.tokenRenewError || ''))
  const autoRenewable = (renewal === 'refresh' || renewal === 'login') && !fatal
  const mustReloginBy = autoRenewable ? null : expiresAt
  const level = hoursLeft <= 24 && !autoRenewable ? 'urgent' : hoursLeft <= 72 ? 'warn' : 'ok'
  return { expiresAt, autoRenewable, mustReloginBy, daysLeft, level }
}

/**
 * 是否是被验证码/人机验证拦住的登录失败。
 *
 * 这类失败不是「账号密码错了」，重试也没用——必须让用户去浏览器登录，
 * 由 Local Storage 静默同步兜底。文案要分开，否则用户会一直改密码。
 */
// 我们**自己**写的引导话术里带了「人机验证」四个字，那不是站点拦了程序。
// 用它判验证码会把「refresh 被拒」误判成「站点要验证码」，进而把根因说错——
// 实测踩过（秋/rapid 的 tokenRenewError 就是这段话）。
const OWN_RELOGIN_GUIDANCE = /请在站点重新登录、完成人机验证后导入新的登录响应|请在站点重新登录并导入登录响应/
const CAPTCHA_SIGNATURE = /ALTCHA|captcha|turnstile|verification|人机验证/i

/**
 * 这条错误是不是「站点登录强制人机验证」。
 *
 * 注意区分两件事：① 站点真的在拦验证码（有 ALTCHA / captcha / turnstile 等签名）；
 * ② 我们自己写的「去站点重新登录后导入」的引导（里面顺带提了一句人机验证）。
 * ②必须返回 false，否则根因会从「refresh 被拒」错说成「验证码拦」。
 */
export function isCaptchaError(message) {
  const text = String(message || '')
  if (!text) return false
  if (OWN_RELOGIN_GUIDANCE.test(text)) return CAPTCHA_SIGNATURE.test(text.replace(OWN_RELOGIN_GUIDANCE, ''))
  return CAPTCHA_SIGNATURE.test(text)
}

/**
 * 到期前就该主动续期的站（warn/urgent 且有自动续期凭据）。
 *
 * 为什么不让调度器自己判：这条口径和卡片、通知必须完全一致——都在
 * tokenDeadlineOf 上算，否则会出现「卡片红了但调度器不动作」这种分裂。
 *
 * @param {any} db
 * @param {number} [now]
 */
export function proactiveLoginCandidates(db, now = Date.now()) {
  const out = []
  for (const p of (db && db.providers) || []) {
    if (p.paused) continue
    // 临期主动续期的范围要包括「只有浏览器登录态」的站：它们没有账号也没有 refresh，
    // 但续期链会重读一次 Chrome——用户这期间在浏览器里刷新过，就能读到新令牌顺延。
    if (!['login', 'session', 'long-lived'].includes(p.adminTokenSource) && !p.browserSync) continue
    if (p.sessionDead || p.tokenStatus === 'invalid') {
      const lastTry = Date.parse(p.tokenRenewAttemptAt || '')
      if (Number.isFinite(lastTry) && now - lastTry < DEAD_RETRY_MS) continue
      if (renewModeOf(p) || p.browserSync) {
        out.push({ id: p.id, name: p.name, level: 'urgent', expiresAt: p.adminTokenExpiresAt || null, force: true })
      }
      continue
    }
    const expiresRaw = p.adminTokenExpiresAt || (p.browserSync && p.browserSync.expiresAt) || null
    const expiresAt = Date.parse(expiresRaw || '')
    if (!Number.isFinite(expiresAt)) continue
    const issuedAt = Date.parse(p.tokenRenewedAt || '')
    const lifetime = Number.isFinite(issuedAt) && expiresAt > issuedAt ? expiresAt - issuedAt : 0
    // 有签发时间：提前量按寿命一半算（不超过寿命一半）；老数据没有签发时间：退回 72h 临期线。
    const base = Math.max(RENEW_LEAD_MIN_MS, lifetime * RENEW_LEAD_RATIO)
    const lead = lifetime > 0 ? Math.min(base, lifetime / 2) : 72 * 3600 * 1000
    if (expiresAt - now > lead) continue
    out.push({
      id: p.id,
      name: p.name,
      level: expiresAt - now <= 24 * 3600 * 1000 ? 'urgent' : 'warn',
      expiresAt: expiresRaw,
      force: false,
    })
  }
  return out
}

/**
 * 兼容旧调用：按到期时间/熔断重试挑出该续期的站，直接跑 autoRelogin。
 * 调度器现在走 runRenewChain；这个入口保留给脚本与单测。
 */
export async function renewExpiringSessions({ db: knownDb = null, logger = console, now = Date.now() } = {}) {
  const db = knownDb || (await readDb())
  const due = []
  for (const p of db.providers) {
    if (p.paused || !p.adminToken) continue
    if (!renewModeOf(p)) continue
    if (p.sessionDead || p.tokenStatus === 'invalid') {
      const lastTry = Date.parse(p.tokenRenewAttemptAt || '')
      if (Number.isFinite(lastTry) && now - lastTry < DEAD_RETRY_MS) continue
      due.push({ provider: p, force: true })
      continue
    }
    const expiresAt = Date.parse(p.adminTokenExpiresAt || '')
    if (!Number.isFinite(expiresAt)) continue
    const issuedAt = Date.parse(p.tokenRenewedAt || '')
    const lifetime = Number.isFinite(issuedAt) && expiresAt > issuedAt ? expiresAt - issuedAt : 0
    const base = Math.max(RENEW_LEAD_MIN_MS, lifetime * RENEW_LEAD_RATIO)
    const lead = lifetime > 0 ? Math.min(base, lifetime / 2) : 72 * 3600 * 1000
    if (expiresAt - now > lead) continue
    due.push({ provider: p, force: false })
  }
  const results = []
  for (const { provider: p, force } of due) {
    const result = await autoRelogin(p.id, { force }).catch((error) => ({ ok: false, reason: error.message }))
    results.push({ providerId: p.id, name: p.name, ...result })
    if (result.ok) {
      logger.info?.(`[续期] ${p.name}：${force ? '失效会话重试' : '到期前主动续期'}成功（${result.method === 'refresh' ? '刷新令牌' : '账号密码'}）`)
    } else if (!force) {
      logger.warn?.(`[续期] ${p.name}：到期前续期失败——${result.reason}`)
    }
  }
  return results
}

/**
 * 长期验证分档：这一站到底是「真正无人值守」还是「还得手动」。
 *
 * 用户要的不是「能续/不能续」，而是三档：
 *   auto        真正长期：有账号密码能自动重登，或 Chrome 登录态能静默同步；
 *   conditional 半自动：只存了 refresh_token——平时自动刷新，但 refresh 一失效就得手动；
 *   manual      需手动：没任何凭据，或验证码拦截且浏览器也没有可用登录态。
 *
 * 判定只用已有事实（tokenRenewal / loginCred / captcha / browserSync），不另造探测。
 * 口径写在 publicProvider 里，原版 web 与插件都读同一个字段，避免两边各判一套。
 *
 * @param {any} p 原始 provider
 * @param {{canAutoLogin:boolean, hasLoginCred:boolean, captchaBlocked:boolean}} autoLogin
 * @returns {{tier:'auto'|'conditional'|'manual', reason:string}}
 */
export function longTermTier(p, autoLogin, now = Date.now()) {
  const auto = autoLogin || {}
  // 官方长期令牌没有固定到期日，不需要 refresh/重登，直接判「自动」。
  if (p && p.adminTokenSource === 'long-lived' && p.tokenStatus !== 'invalid') {
    return { tier: 'auto', reason: '官方长期令牌，无固定到期日' }
  }
  const sync = p && p.browserSync ? p.browserSync : null
  const renewal = ['login', 'session'].includes(p && p.adminTokenSource)
    ? (p.refreshTokenEnc ? 'refresh' : p.adminTokenSource === 'login' && p.loginCred ? 'login' : null)
    : null

  // 「同步过」不等于「现在还能用」：浏览器那份令牌有自己的到期时间。
  // 过期之后 Chrome 登录态已经救不了这一站，必须按实际可用性降档，
  // 否则会出现「绿的但实际已经 401」这种最误导人的标注。
  const syncExpiry = sync && sync.expiresAt ? Date.parse(sync.expiresAt) : NaN
  const tokenExpiry = p && p.adminTokenExpiresAt ? Date.parse(p.adminTokenExpiresAt) : NaN
  const expiresAt = Number.isFinite(syncExpiry) ? syncExpiry : tokenExpiry
  const syncFresh = Number.isFinite(expiresAt) ? expiresAt > now : p && p.tokenStatus === 'ok'
  const browserSynced = Boolean(sync && sync.phase === 'synced' && syncFresh)

  // 口径（用户定）：「手动登录一次之后，能不能永久自动续下去」。
  // auto 只给「能自我续期的凭据」：有账号密码且不吃验证码 —— 到期能自己重登。
  // 浏览器登录态 / 短期 refresh 都只是「现在还能撑」，撑不到永久 → 半自动。
  const captchaKind = String((p && p.captchaKind) || '').toLowerCase()
  const softCaptcha = captchaKind === 'turnstile'
  // Turnstile 可以交给后台浏览器自动通过，不算「无法程序化重登」。
  if (auto.captchaBlocked === true && !(softCaptcha && auto.hasLoginCred === true)) {
    return { tier: 'manual', reason: '登录强制人机验证，无法程序化重登' }
  }
  if (auto.hasLoginCred === true) {
    return { tier: 'auto', reason: softCaptcha ? '有账号密码，可用浏览器自动登录过 Turnstile' : '有账号密码，可自动重登，之后不用人工' }
  }
  if (browserSynced) {
    return { tier: 'conditional', reason: '只有浏览器登录态，会话过期要重新登录' }
  }
  if (renewal === 'refresh' || (p && p.refreshTokenEnc)) {
    return { tier: 'conditional', reason: '只有短期 refresh_token，不能证明能一直轮换' }
  }
  if (auto.canAutoLogin === true) {
    return { tier: 'conditional', reason: '只有短期续期凭据，不能证明能一直轮换' }
  }
  return { tier: 'manual', reason: '没有任何免人工凭据，需重新登录' }
}

/**
 * 按**探测证据**判档：有证据时比「推导」可信，也是唯一能说清「实测能用」的口径。
 *
 * auto 只给实测过的自我续期通道：① 账号登录实测成功；② refresh 实测成功（能一轮轮换）；
 * ③ 有账号密码且没被验证码拦（到期能自己重登）。
 * 只有浏览器登录态 / 只有短期 refresh → 半自动（会话一过期还得人工）。
 * 验证码历史一旦留下（tokenCaptchaAt），这站以后永远不判 auto。
 */
export function gradeLongTerm(provider, evidence, hasLogin, hasRefresh) {
  const ev = evidence || {}
  if (provider && provider.adminTokenSource === 'long-lived' && provider.tokenStatus !== 'invalid') {
    return { tier: 'auto', reason: '官方长期令牌，无固定到期日' }
  }
  const seenCaptcha = provider && provider.browserLogin && provider.browserLogin.captchaType && provider.browserLogin.captchaType !== 'none'
  const captchaKind = String((provider && provider.captchaKind) || '').toLowerCase()
  const detectedKind = String((provider && provider.browserLogin && provider.browserLogin.captchaType) || '').toLowerCase()
  const softCaptcha = captchaKind === 'turnstile' || detectedKind === 'turnstile'
  const captcha = ev.login === 'captcha' || Boolean(provider && provider.tokenCaptchaAt) || Boolean(seenCaptcha)
  const hardCaptcha = captcha && !(softCaptcha && hasLogin)
  // 令牌当前已被站点作废（401/invalid）时，probe 里「refresh 曾实测 ok」是旧证据，不算数。
  // 「冷却中」这种节流不算失败——那种情况 tokenStatus 仍是 ok。
  const tokenDead = Boolean(provider && provider.tokenStatus === 'invalid')
  // 后台浏览器自动登录实测成功（browserLogin.phase === 'captured'）同样算「登录实测成功」
  const browserLoginOk = Boolean(provider && provider.loginCred && provider.browserLogin
    && provider.browserLogin.phase === 'captured' && !tokenDead)
  if ((ev.login === 'ok' || browserLoginOk) && !tokenDead) {
    return { tier: 'auto', reason: browserLoginOk ? '浏览器自动登录实测成功，可自动重登' : '账号登录实测成功，可自动重登' }
  }
  if (ev.refresh === 'ok' && !tokenDead) return { tier: 'auto', reason: 'refresh 实测可用，可自动轮换续期' }
  if (tokenDead && hardCaptcha) return { tier: 'manual', reason: '令牌已失效，且登录要人机验证，需你手动重登一次' }
  if (tokenDead) return { tier: 'conditional', reason: '令牌已失效，需重新登录或同步浏览器登录态' }
  if (hardCaptcha) return { tier: 'manual', reason: '登录强制人机验证，无法程序化重登' }
  if (hasLogin) return { tier: 'auto', reason: softCaptcha ? '有账号密码，可用浏览器自动登录过 Turnstile（未实测）' : '有账号密码，可自动重登（未实测）' }
  if (ev.browser === 'found-valid' || ev.browser === 'unknown') {
    return { tier: 'conditional', reason: '只有浏览器登录态，会话过期要重新登录' }
  }
  if (hasRefresh) return { tier: 'conditional', reason: '只有短期 refresh_token，不能证明能一直轮换' }
  return { tier: 'manual', reason: '没有任何免人工凭据，需重新登录' }
}

/**
 * 「这一站为什么还不能全自动」的**根因**——不是复述现象，而是链条里第一个断了、
 * 且没有任何替代路的那一环。用户要的就是这句：到底是哪一步把自动化卡死了。
 *
 * 链条（顺序即判定顺序）：
 *   1. 有可用 access token → 2. 过期能 refresh → 3. refresh 死了能账号密码重登
 *   → 4. 重登要不要人机验证 → 5. 浏览器里有有效登录态可静默同步
 *
 * 只有 conditional / manual 有根因；auto 返回 null（能自动就别拿理由烦用户）。
 *
 * @param {any} p 原始 provider
 * @param {any} autoLogin publicProvider 里那三态
 * @param {'auto'|'conditional'|'manual'} tier
 * @param {any} probe provider.longTermProbe（可为空，老数据没探过）
 * @returns {{code:string, text:string}|null}
 */
export function longTermRootCause(p, autoLogin, tier, probe, now = Date.now()) {
  if (tier !== 'conditional' && tier !== 'manual') return null
  const auto = autoLogin || {}
  const ev = (probe && probe.evidence) || null
  const hasRefresh = Boolean(p && p.refreshTokenEnc)
  // 验证码历史一旦留下就永远算被拦：这张站以后不判 auto
  const captcha = auto.captchaBlocked === true || (ev && ev.login === 'captcha') || Boolean(p && p.tokenCaptchaAt)

  // 验证码：最根本无法绕过的一环（站点侧安全设计）
  if (captcha) {
    return {
      code: 'captcha-login',
      text: '站点登录强制人机验证（ALTCHA），程序无法通过——每次重登都得人工过一次，客户端绕不过',
    }
  }
  // 半自动（黄）：能撑，但撑不到「永久」——只有浏览器登录态，或只有短期 refresh
  if (tier === 'conditional') {
    if ((ev && (ev.browser === 'found-valid' || ev.browser === 'unknown'))
      || (p && p.browserSync && p.browserSync.phase === 'synced')) {
      return {
        code: 'browser-session-only',
        text: '只有浏览器里的登录态：能静默同步续一段时间，但会话本身会过期，过期后还得人工去浏览器重新登录一次',
      }
    }
    return {
      code: 'short-refresh',
      text: '只有短期 refresh_token：站点没给可自动重登的账号密码，而 refresh 本身会失效、不能证明能一直轮换',
    }
  }
  // 登录会话已经过期：过期前系统试过刷新与重读浏览器都没拿到新令牌，只剩人工重登
  const expiresRaw = (p && p.adminTokenExpiresAt) || (p && p.browserSync && p.browserSync.expiresAt) || null
  const expiresAt = expiresRaw ? Date.parse(expiresRaw) : NaN
  const expired = Number.isFinite(expiresAt) && expiresAt <= now
  if (expired && auto.hasLoginCred !== true) {
    return {
      code: 'session-expired',
      text: '登录会话已过期：过期前系统试过刷新令牌、也重读过浏览器登录态，都没有拿到新令牌，只能人工重新登录一次',
    }
  }
  // 需手动（橙）：有账号却登不进去 / refresh 死了且没有账号可重登 / 什么都没有
  if (auto.hasLoginCred === true) {
    return {
      code: 'login-failed',
      text: '有账号密码，但登录换不到新令牌（账号失效或被站点拒绝），需要人工确认一次',
    }
  }
  if (ev && ev.refresh === 'fail' && auto.hasLoginCred !== true) {
    return {
      code: 'refresh-dead',
      text: 'refresh_token 已失效，且没有账号密码可以自动重登——刷新的路已经断了，只能人工登录一次',
    }
  }
  return {
    code: 'no-credentials',
    text: '没有任何免人工凭据（账号密码 / 还活着的 refresh / 浏览器登录态），只能人工登录一次',
  }
}

/**
 * 「做哪一次动作就能变绿」——黄/橙站必须给一句可执行的下一步，不能只说不行。
 *
 * 一次动作可以是：填一次账号密码、在 Chrome 登录一次、导入一次会话。
 * 永久自动的站不给动作（它已经不用你碰了）。
 *
 * @returns {string|null}
 */
export function longTermAction(tier, rootCause, autoLogin) {
  if (tier === 'auto') return null
  const code = rootCause && rootCause.code
  const auto = autoLogin || {}
  if (code === 'captcha-login' || (auto.captchaBlocked === true && !auto.hasLoginCred)) {
    return '此站登录强制人机验证：在 Chrome 里正常登录一次，若站点给了可续期的 refresh_token 就能变绿；否则只能维持半自动'
  }
  if (code === 'browser-session-only') {
    return '在 Chrome 里登录一次该站：站点若能给出 refresh_token，就升级为永久自动；拿不到也能继续静默同步撑到期'
  }
  if (code === 'short-refresh') {
    return '填一次账号密码（登录不需要验证码的站）→ 之后到期能自己重登，永久自动'
  }
  if (code === 'session-expired') {
    return '手动重新登录一次（或在 Chrome 登录后点「重新尝试全链」），拿到可续期凭据即变绿'
  }
  if (code === 'refresh-dead') {
    return '填一次账号密码 → 之后靠账号自动重登；或导入一次完整登录响应（含 refresh_token）'
  }
  if (code === 'login-failed') {
    return '核对一次账号密码是否还有效（在站点能正常登录），再点「重新尝试全链」'
  }
  if (auto.hasLoginCred !== true) {
    return '填一次账号密码，或导入一次完整登录响应（含 refresh_token）→ 拿到可续期凭据即变绿'
  }
  return '点「重新尝试全链」再试一次；仍失败就手动登录一次后重新导入'
}

/**
 * 「到期需要你验证一次」的结构化通知：两端通知中心直接渲染，不用各算一套。
 *
 * 同一站同一到期周期只会有一条（id 带 cycle）；用户点一下去验证、链续上之后
 * manualVerifyNeeded 被清掉，这条通知自己就消失——不需要「已读」状态。
 *
 * @returns {Array<{id:string, level:'warn', action:'capture-login', providerId:string, title:string, desc:string}>}
 */
export function verifyNoticesOf(providers, now = Date.now()) {
  const out = []
  for (const p of providers || []) {
    if (!p || !p.manualVerifyNeeded) continue
    const mv = p.manualVerifyNeeded
    const expiresAt = mv.expiresAt ? Date.parse(mv.expiresAt) : NaN
    const days = Number.isFinite(expiresAt) ? Math.max(0, Math.ceil((expiresAt - now) / 86400000)) : null
    out.push({
      id: `verify:${p.id}:${mv.cycle || ''}`,
      level: 'warn',
      action: 'capture-login',
      providerId: p.id,
      title: `${p.name || p.id} 到期需要你验证一次`,
      desc: [
        Number.isFinite(expiresAt) ? `${new Date(expiresAt).toISOString().slice(0, 16).replace('T', ' ')} 到期` : '令牌临期',
        days !== null ? `只剩 ${days} 天` : '',
        '点一下会在浏览器打开该站，你正常登录（人机验证顺手过）后自动抓回令牌并续期',
        mv.reason ? `上次失败：${mv.reason}` : '',
      ].filter(Boolean).join(' · '),
    })
  }
  return out
}

/**
 * 撞上人机验证时给用户留个标记：卡片上出现「去验证」，通知中心也能看到。
 * 同一到期周期只记一次（cycle = 到期时间），避免每个调度周期都轰炸一遍。
 *
 * @returns {Promise<boolean>} 这次是不是新记的（false = 同周期已记过，别重复发通知）
 */
export async function markManualVerify(providerId, { reason, expiresAt } = {}) {
  const cycle = String(expiresAt || '')
  let changed = false
  await mutate((db) => {
    const p = (db.providers || []).find((x) => x && x.id === providerId)
    if (!p) return
    const prev = p.manualVerifyNeeded
    if (prev && prev.cycle && prev.cycle === cycle) return
    p.manualVerifyNeeded = {
      at: nowIso(),
      cycle,
      reason: String(reason || '站点要求人机验证，程序登录过不去').slice(0, 200),
      expiresAt: expiresAt || null,
    }
    changed = true
  })
  return changed
}

/**
 * 一次性幂等回填：老凭据只有 loginCred（密文），没有单独的 loginUserName，
 * 面板账号框就空着。这里解密取出 user 写进 loginUserName（只存用户名，密码仍加密）。
 * 已回填过的跳过；解不开就跳过并 warn，不影响启动。
 */
/**
 * 已知站点的验证码类型回填（只填空的，不覆盖用户手动标注）。
 * 依据实测：北辰/rapid settings/public 里 turnstile_enabled=true；codexpert 需图片/滑块。
 * 站名匹配是兜底；用户可通过 PATCH captchaKind 覆盖。
 */
export async function backfillCaptchaKind({ logger } = {}) {
  const KNOWN = [
    { re: /北辰|beichen/i, kind: 'turnstile' },
    { re: /rapid/i, kind: 'turnstile' },
    { re: /codexpert/i, kind: 'image' },
  ]
  const db = await readDb()
  let updated = 0
  for (const p of db.providers || []) {
    if (!p || p.captchaKind) continue
    const name = String(p.name || '') + ' ' + String(p.siteUrl || p.baseUrl || '')
    const hit = KNOWN.find((k) => k.re.test(name))
    if (!hit) continue
    await mutate((live) => {
      const target = (live.providers || []).find((x) => x && x.id === p.id)
      if (!target || target.captchaKind) return
      target.captchaKind = hit.kind
    })
    updated += 1
  }
  if (updated) logger?.info?.(`[验证码类型] 回填 ${updated} 个已知站`)
  return { updated }
}

/**
 * 新站自动识别验证码类型：只读 GET 站点配置，异步跑、不阻塞建站/导入/同步。
 * 只填 captchaKind 为空的站——用户手动标注永远优先，绝不覆盖。
 * 探测不到（404 / 超时 / 非 JSON）就留空，等用户自己标，不猜。
 */
export async function probeAndFillCaptchaKind(providerId, { logger, timeoutMs } = {}) {
  const db = await readDb()
  const p = (db.providers || []).find((x) => x && x.id === providerId)
  if (!p) return { updated: 0, skipped: 'not-found' }
  if (p.captchaKind) return { updated: 0, skipped: 'already-set', kind: p.captchaKind }
  const kind = await providers.probeCaptchaKind({
    baseUrl: p.baseUrl || p.apiBase || p.siteUrl,
    apiBase: p.apiBase,
    siteUrl: p.siteUrl,
    timeoutMs,
  })
  if (!kind) return { updated: 0, skipped: 'undetected' }
  let updated = 0
  await mutate((live) => {
    const target = (live.providers || []).find((x) => x && x.id === providerId)
    if (!target || target.captchaKind) return
    target.captchaKind = kind
    updated = 1
  })
  if (updated) logger?.info?.(`[验证码类型] ${p.name || providerId} 自动识别为 ${kind}`)
  return { updated, kind }
}

/** 后台异步版：用于建站 / 导入会话 / 浏览器同步成功后，失败只记日志不抛给用户。 */
export function probeCaptchaKindInBackground(providerId, logger = console) {
  return probeAndFillCaptchaKind(providerId)
    .then((r) => r.updated ? logger.info?.(`[验证码类型] ${providerId} → ${r.kind}`) : null)
    .catch((error) => logger.warn?.(`[验证码类型] ${providerId} 探测失败：${error && error.message ? error.message : error}`))
}

/** daemon 启动时对 captchaKind 为空的站跑一遍（按站名回填保留作兜底）。并发跑、短超时。 */
export async function probeAllCaptchaKinds({ logger, timeoutMs = 2500 } = {}) {
  const db = await readDb()
  const targets = (db.providers || []).filter((p) => p && !p.captchaKind)
  const results = await Promise.allSettled(targets.map((p) => probeAndFillCaptchaKind(p.id, { logger, timeoutMs })))
  const updated = results.filter((r) => r.status === 'fulfilled' && r.value && r.value.updated).length
  for (const r of results) {
    if (r.status === 'rejected') logger?.warn?.(`[验证码类型] 启动探测失败：${r.reason && r.reason.message ? r.reason.message : r.reason}`)
  }
  return { updated, scanned: targets.length }
}

export async function backfillLoginUserNames({ logger } = {}) {
  const db = await readDb()
  const targets = (db.providers || []).filter((p) => p && p.loginCred && !p.loginUserName)
  let updated = 0
  for (const provider of targets) {
    let user = ''
    try {
      const cred = JSON.parse(await decryptSecret(provider.loginCred))
      user = String((cred && cred.user) || '').trim()
    } catch (error) {
      logger?.warn?.(`[凭据迁移] ${provider.name || provider.id}：用户名解不出（${error && error.message ? error.message : error}），跳过`)
      continue
    }
    if (!user) continue
    await mutate((live) => {
      const p = (live.providers || []).find((x) => x && x.id === provider.id)
      if (!p || p.loginUserName) return
      p.loginUserName = user
      updated += 1
    })
  }
  return { updated, scanned: targets.length }
}

/**
 * 临期要不要自动跑「后台浏览器登录」。
 *
 * 只看三个条件：有账号密码、档位不是 auto（能自续的站不需要登录）、开关没关；
 * 再加频率限制：**同一到期周期只跑一次**，失败后 6 小时内不再试（避免反复开浏览器）。
 */
export function shouldAutoBrowserLogin(provider, longTerm, settings, now = Date.now()) {
  if (!provider || !provider.loginCred) return false
  const kind = String(provider.captchaKind || '').toLowerCase()
  // Turnstile 站点默认允许「续期链失败后自动开后台浏览器过验证」；其它验证码默认关闭，需显式开启。
  const soft = kind === 'turnstile'
  if (settings && settings.browserLoginOnExpiry === false) return false
  if (settings && settings.browserLoginOnExpiry !== true && !soft) return false
  if (longTerm && longTerm.tier === 'auto' && !soft) return false
  const cycle = String(provider.adminTokenExpiresAt || '')
  const last = provider.browserLoginAuto || null
  if (last && String(last.cycle || '') === cycle && cycle) return false
  if (last && last.failedAt) {
    const failedAt = Date.parse(last.failedAt)
    if (Number.isFinite(failedAt) && now - failedAt < 6 * 3600_000) return false
  }
  return true
}

/**
 * 四档判档（tier4），与旧的三值 tier 并存（双字段过渡）。
 *
 * 用户要的是把「自动」拆细：
 *   silent     完全自动（绿）：refresh 实测可用 / 账号登录成功且不吃验证码
 *   background 后台静默登录（蓝）：没有可用 refresh，但登录只需等/点一下验证码就能自己过（turnstile/none）
 *   assisted   需人工辅助验证（黄）：现在靠 refresh 能续，但登录必须人做（image/slider/altcha）
 *   manual     需手动（橙）：既没可用 refresh，也没有能自动完成的登录路径
 */
export function tier4Of(provider, autoLogin, evidence, legacyTier) {
  const ev = evidence || {}
  const bl = (provider && provider.browserLogin) || {}
  const hardCaptchaTypes = ['image', 'slider', 'altcha']
  // 注意：none = 没有验证码，它不该把 refresh 可用的站从「完全自动」拉下来
  const softCaptchaTypes = ['turnstile']
  // 用户手动标注（captchaKind）优先，其次自动登录时记录的 captchaType，最后历史验证码标记。
  const declared = provider && provider.captchaKind ? String(provider.captchaKind) : ''
  const detected = bl.captchaType ? String(bl.captchaType) : ''
  const kind = declared || detected
  const hardCaptcha = hardCaptchaTypes.includes(kind)
    || (Boolean(provider && provider.tokenCaptchaAt) && !softCaptchaTypes.includes(kind))
  const softCaptcha = softCaptchaTypes.includes(kind)
  // 令牌过期 / 被站点作废后，旧 probe 里的「refresh 曾 ok」不再算数：
  // 完全自动的口径是「现在这条链就能自己跑」，不是「以前跑通过一次」。
  const expiresRaw = provider && provider.adminTokenExpiresAt
  const expiresAt = expiresRaw ? Date.parse(expiresRaw) : NaN
  const expired = Number.isFinite(expiresAt) && expiresAt <= Date.now()
  const tokenDead = Boolean(provider && provider.tokenStatus === 'invalid') || expired
  // 最近一次续期链的结果是「全链验证」的直接证据；链刚失败就不能再标完全自动，
  // 哪怕旧 probe 记过 refresh ok（格子云就是拿旧证据盖住了过期与登录失败）。
  const chain = provider && provider.renewChain
  // 冷却中/稍后再试不是真正的失败，不能因此把站降档
  const chainCooldown = Boolean(chain && /冷却中/.test(String(chain.error || '')))
  const chainFailed = Boolean(chain && chain.final === 'failed' && !chainCooldown)
  const chainOk = Boolean(chain && chain.final === 'renewed')
  const rawRenewError = String((provider && provider.tokenRenewError) || '').trim()
  const renewError = /冷却中/.test(rawRenewError) ? '' : rawRenewError
  const refreshOk = !tokenDead && !renewError && ev.refresh === 'ok'
  const browserLoginOk = Boolean(provider && provider.loginCred && provider.browserLogin
    && provider.browserLogin.phase === 'captured' && !tokenDead)
  const loginOk = !tokenDead && !renewError && (ev.login === 'ok' || browserLoginOk)
  const verified = !chainFailed && (refreshOk || loginOk || (chainOk && !tokenDead))
  const noCreds = !(provider && (provider.loginCred || provider.refreshTokenEnc))
  // 已经过期/失效：以前验证得多好都不叫完全自动，先让用户确认一次
  if (tokenDead) {
    return { tier4: 'manual', reason4: '令牌已过期或失效，续期链还没接上，需要你确认一次' }
  }
  if (provider && provider.adminTokenSource === 'long-lived') {
    return { tier4: 'silent', reason4: '官方长期令牌，不会过期，不需要续期' }
  }
  if (chainFailed) {
    const loginCred = Boolean(provider && provider.loginCred)
    if (softCaptcha && loginCred) {
      return { tier4: 'assisted', reason4: '续期失败，但可用浏览器自动登录过一次验证' }
    }
    return { tier4: 'manual', reason4: '最近一次续期失败，需要你重新登录一次' }
  }
  if (noCreds && !verified) return { tier4: 'manual', reason4: '没有任何自动入口，过期只能人工重登' }
  // 有凭据 ≠ 跑通：没实测过的账号密码不能标完全自动
  if (!verified) return { tier4: 'assisted', reason4: '有凭据但还没实测跑通，先跑一次续期链验证' }
  if (hardCaptcha) return { tier4: 'assisted', reason4: '现在能自续；refresh 失效那天需要你过一次验证码' }
  if (softCaptcha || declared === 'turnstile' || declared === 'none' || detected === 'none') {
    return { tier4: 'background', reason4: '到期后台自己重登一次，你无感' }
  }
  return { tier4: 'silent', reason4: '凭据实测可用，到期会自己续，不需要你' }
}

/** 前端只拿状态，不拿令牌、刷新凭据或账号密码密文。 */
export function publicProvider(p) {
  const { adminToken, loginCred, refreshTokenEnc, ...view } = p
  const tokenRenewal = renewModeOf(p)
  const autoLogin = {
    canAutoLogin: Boolean(loginCred) || Boolean(refreshTokenEnc),
    hasLoginCred: Boolean(loginCred),
    // 验证码历史一旦留下就永远算「被拦」：这次错误是别的（比如 refresh invalid）也不翻案
    captchaBlocked: isCaptchaError(p.tokenRenewError) || Boolean(p.tokenCaptchaAt),
    lastError: p.tokenRenewError || null,
  }
  return {
    ...view,
    hasAdminToken: Boolean(adminToken),
    sessionDead: Boolean(p.sessionDead),
    renewable: renewModeOf(p),
    // 只给布尔/时间/文案，密文一律不出这个函数
    // 只回账号名（便于界面回填），密码绝不外露
    loginUserName: p.loginUserName || null,
    hasRefreshToken: Boolean(refreshTokenEnc),
    hasLoginCred: Boolean(loginCred),
    // 验证码类型（用户可标注，决定后台静默/需人工辅助分档）
    captchaKind: p.captchaKind || null,
    // session 导入且没有 refresh_token：只能撑到过期，面板要红字提示
    sessionRenewWarning: p.adminTokenSource === 'session' && !refreshTokenEnc,
    tokenRenewal,
    // 到期语义（可自动续 vs 必须重登）+ 预警等级：web 与插件共用这一个口径
    tokenDeadline: tokenDeadlineOf(p, tokenRenewal),
    // 自动登录的三态：能自续（账号/刷新）/ 没凭据要用户填 / 被验证码拦（只能浏览器同步）
    autoLogin,
    // 长期验证分档：探测结果优先（有证据就用证据），否则按存量字段推导
    longTerm: (() => {
      // 按证据**实时重算**，不沿用库里存的 probe.tier：判档口径改过几次，
      // 旧 probe 存的是旧代码的结论（秋/rapid 就因此卡在错的档上）。
      const base = (p.longTermProbe && p.longTermProbe.evidence)
        ? gradeLongTerm(p, p.longTermProbe.evidence, Boolean(loginCred), Boolean(refreshTokenEnc))
        : longTermTier(p, autoLogin)
      const ev = (p.longTermProbe && p.longTermProbe.evidence) || null
      const rootCause = longTermRootCause(p, autoLogin, base.tier, p.longTermProbe)
      const four = tier4Of(p, autoLogin, ev, base.tier)
      return {
        tier: base.tier,
        reason: base.reason,
        // 四档（双字段过渡）：两端先读 tier4，读不到回落 tier
        tier4: four.tier4,
        reason4: four.reason4,
        // 为什么还不能永久自动：取链条里第一个断了且无替代路的那一环
        rootCause,
        // 做哪一次动作就能变绿（黄/橙必给，绿不给）
        action: longTermAction(base.tier, rootCause, autoLogin),
        // 只读校验没做成（超时/限流）：不降档，但如实标「未验证」，别让人误以为已经验过
        note: ev && ev.browser === 'unknown'
          ? '校验未完成（超时/限流），未验证——按不降级处理'
          : null,
      }
    })(),
    // 「到期需要你点一下去过验证」：链自己续不动、卡在人机验证时由后端写，
    // 卡片据此显示「去验证」按钮，通知中心据此提醒（同一到期周期只发一次）
    manualVerifyNeeded: p.manualVerifyNeeded && typeof p.manualVerifyNeeded === 'object'
      ? {
          at: p.manualVerifyNeeded.at || null,
          reason: p.manualVerifyNeeded.reason || '',
          expiresAt: p.manualVerifyNeeded.expiresAt || null,
          cycle: p.manualVerifyNeeded.cycle || '',
        }
      : null,
    // 最近一次「续期链」结果：每步 ✓/✗ 与失败原文（只含文案，不含令牌）
    renewChain: p.renewChain && typeof p.renewChain === 'object'
      ? {
          at: p.renewChain.at || null,
          reason: p.renewChain.reason || '',
          final: p.renewChain.final || 'failed',
          method: p.renewChain.method || null,
          expiresAt: p.renewChain.expiresAt || null,
          error: p.renewChain.error || null,
          steps: Array.isArray(p.renewChain.steps)
            ? p.renewChain.steps.map((s) => ({ name: s && s.name ? s.name : '', ok: s ? s.ok : null, error: s && s.error ? s.error : null }))
            : [],
        }
      : null,
    // 最近一次自动探测的依据（只含结论与证据标签，不含令牌）
    longTermProbe: p.longTermProbe && typeof p.longTermProbe === 'object'
      ? {
          phase: p.longTermProbe.phase || 'done',
          at: p.longTermProbe.at || null,
          tier: p.longTermProbe.tier || null,
          reason: p.longTermProbe.reason || '',
          evidence: p.longTermProbe.evidence || null,
        }
      : null,
  }
}

