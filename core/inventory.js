/**
 * 台账层：站点、凭据、模型供给的增删改查。
 * 所有写操作走 mutate()，保证读-改-写原子性。
 */
import { randomUUID, randomBytes } from 'node:crypto'
import { readDb, mutate, encryptSecret, decryptSecret } from './store.js'
// quota.js 只依赖内置类型，不回头 import 本文件，不会形成循环
import { normalizeQuota, resetIfDue, consumeQuota } from './quota.js'
// 登录态编排：凭据解密后调 providers 的登录协议（providers 不回头 import 本文件，无循环）
import * as providers from './providers.js'
export { probeCaptchaKind } from './providers.js'
import { parseProviderSession, validateProviderSession } from './provider-session.js'
export { parseProviderSession, validateProviderSession }
// 币种口径的唯一真源（currency.js 零 import，不会成环）
import { declaredPriceCurrency, normalizeCurrency } from './currency.js'
// 速度样本的保留条数与分档口径集中在 speed-profile.js，避免两处各写一个常数
import { SPEED_SAMPLE_KEEP } from './speed-profile.js'
import { peakBasisOf, peakFactorOf } from './peak.js'
// 单价 → 倍率的推导只有 quote.js 一处（倍率 = 单价 ÷ 基准价同档价，同币种）
import { deriveQuote } from './quote.js'
// 落价之后的只读体检（R1–R12 归一规则，见 docs/price-normalization-spec.md）。
// 整个模块零依赖、纯函数，不会成环；它只读不写，改了它不会改任何价格
import { auditOfferPricing } from './price-normalize.js'

// 站点价目表的币种：落价时由调用方透传，读的时候也从这里取，写读同一个函数
export { declaredPriceCurrency, currencyOf, inferSiteCurrency } from './currency.js'

export function newId(prefix) {
  return `${prefix}_${randomUUID().slice(0, 8)}`
}

export function nowIso() {
  return new Date().toISOString()
}

/**
 * 规范化分组名：去首尾空白 + 内部连续空白收敛成一个空格。
 *
 * **所有写入/比较 offer.group 的地方都必须走这个函数。** 站点在令牌列表里
 * 返回的分组名常带尾随空格（实测「国模-0045 p哥 」比 Key 里存的多个空格），
 * 各处各写一套 trim 就会出现「同步时按 trim 后的键去重、识别分组时又写回
 * 带空格的值」——下一轮同步就匹配不上，每同步一次多插一整套行。
 */
export function normalizeGroup(name) {
  return String(name ?? '').trim().replace(/\s+/g, ' ')
}

/**
 * 归一化模型名，用于跨站比对同一个模型。
 * 处理：大小写、空白、`provider/` 前缀、`:free` / `-free` 后缀。
 */
export function normalizeModelKey(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, '-')
    .replace(/^[a-z0-9_.-]+\//, '')
    .replace(/[-:]free$/, '')
    .trim()
}

/**
 * 规范化 API 端点（baseUrl）：去掉尾部斜杠；没写版本号时补 /v1。
 *
 * 这个字段只存 **API 端点**，不存网站地址——网站地址是另一个字段 siteUrl，
 * 给卡片上的「打开站点」链接用。两者分开是因为它们经常不同：
 * 后台在 https://x.com/dashboard，API 在 https://x.com/v1。
 */
/**
 * 规范化 API 端点（baseUrl）：去掉尾部斜杠；没写版本号时补 /v1。
 *
 * 这个字段只存 **API 端点**，不存网站地址——网站地址是另一个字段 siteUrl，
 * 给卡片上的「打开站点」链接用。两者分开是因为它们经常不同：
 * 后台在 https://x.com/dashboard，API 在 https://x.com/v1。
 *
 * 允许为空：新建站点时只要求填网站地址，API 端点在添加 Key 时才填
 * （很多人是先有站、后有 Key，或者一个站有多个端点）。
 */
export function normalizeBaseUrl(input) {
  let url = String(input ?? '').trim()
  if (!url) return ''
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`
  url = url.replace(/\/+$/, '')
  if (!/\/v\d+$/i.test(url)) url = `${url}/v1`
  return url
}

/**
 * 规范化网站地址（siteUrl）：只要求是个 http(s) 地址，不加 /v1、不改路径。
 * 卡片上的「打开站点」直接跳它，所以用户填什么后台地址就该是什么。
 */
export function normalizeSiteUrl(input) {
  let url = String(input ?? '').trim()
  if (!url) return ''
  if (!/^https?:\/\//i.test(url)) url = `https://${url}`
  return url.replace(/\/+$/, '')
}

/**
 * 实际请求用的 API 端点。
 *
 * baseUrl 可以为空（新建站点时只要求填网站地址，端点在加 Key 时才填），
 * 但识别系别、登录、探测、采集这些都要发请求。为空时回落到 siteUrl 的源站：
 *   https://foxapi.xin/dashboard → https://foxapi.xin/v1
 * 否则会拼出 `/api/v1/auth/login` 这种没有主机的地址，报 ERR_INVALID_URL。
 *
 * 注意只回落到「源站 + /v1」：siteUrl 可能带 /dashboard 这类后台路径，
 * 不能直接拿来拼接口。
 */
export function apiBaseOf(provider) {
  const explicit = String(provider?.baseUrl || '').trim()
  if (explicit) return explicit
  const site = String(provider?.siteUrl || '').trim()
  const m = site.match(/^(https?):\/\/([^/]+)/i)
  if (!m) return ''
  return `${m[1].toLowerCase()}://${m[2]}/v1`
}

// ---------------------------------------------------------------- providers

export async function createProvider({ name, baseUrl = '', siteUrl = '', kind = 'unknown', note = '' }) {
  if (!name || !String(name).trim()) throw new Error('站点名称不能为空')
  const normalized = normalizeBaseUrl(baseUrl)
  const site = normalizeSiteUrl(siteUrl)
  // 两个地址至少给一个：否则既不知道去哪请求、也没有可打开的页面
  if (!normalized && !site) throw new Error('网站地址和 API 端点至少要填一个')
  return mutate((db) => {
    if (normalized && db.providers.some((p) => p.baseUrl === normalized)) {
      throw new Error(`该 API 端点已存在：${normalized}`)
    }
    const provider = {
      id: newId('p'),
      name: String(name).trim(),
      // 可以为空：API 端点在添加 Key 时填
      baseUrl: normalized || null,
      // 网站地址：只给卡片上的「打开站点」用，和 API 端点分开
      // （后台常在 /dashboard，API 在 /v1，两者不是一回事）
      siteUrl: site || null,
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
    // API 端点：空串表示清空（还没填 Key 时它就是空的）
    if (patch.baseUrl !== undefined) provider.baseUrl = normalizeBaseUrl(patch.baseUrl) || null
    // 网站地址：空串表示清空（卡片上就不显示「打开站点」了）
    if (patch.siteUrl !== undefined) provider.siteUrl = normalizeSiteUrl(patch.siteUrl) || null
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
      // 要清必须显式说 clearLoginCred，见下面的出口。
      // 同账号换令牌时保留已知用户 ID；导入其他账号可显式传 adminUserId 覆盖。
      // 换令牌（包括清空）都把上一次的失效结论清掉，重新判
      provider.tokenStatus = null
      provider.tokenStatusAt = null
      provider.accessTokenCheck = null
    }
    if (patch.accessTokenCheck !== undefined) {
      provider.accessTokenCheck = patch.accessTokenCheck || null
    }
    if (patch.adminUserId !== undefined) {
      const uid = String(patch.adminUserId ?? '').trim()
      if (uid && !/^\d+$/.test(uid)) throw new Error('后台账号 ID 必须是数字')
      provider.adminUserId = uid || null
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
        provider.unitPriceSource = 'manual'
      }
    }
    if (patch.clearLoginCred === true) {
      provider.loginCred = null
      provider.loginUserName = null
    }
    if (patch.quotaRemaining !== undefined) {
      provider.quotaRemaining = patch.quotaRemaining === null ? null : Number(patch.quotaRemaining)
      provider.quotaUpdatedAt = nowIso()
    }
    // 登录态簿记：new-api 的管理接口要 New-Api-User，令牌有寿命时要能展示/判断续期
    if (patch.adminTokenExpiresAt !== undefined) {
      provider.adminTokenExpiresAt = patch.adminTokenExpiresAt || null
    }
    if (patch.tokenRenewedAt !== undefined) provider.tokenRenewedAt = patch.tokenRenewedAt || null
    if (patch.tokenRenewMethod !== undefined) provider.tokenRenewMethod = patch.tokenRenewMethod || null
    if (patch.tokenRenewError !== undefined) provider.tokenRenewError = patch.tokenRenewError || null
    if (patch.currency !== undefined) provider.currency = patch.currency
    // 站点价目表的币种：和「钱包币种」是两件事（见 core/currency.js）。
    // 改它不会动已有供给的价格，只决定之后自动落价写什么币种
    if (patch.priceCurrency !== undefined) {
      const empty = patch.priceCurrency === null || patch.priceCurrency === ''
      provider.priceCurrency = empty ? null : normalizeCurrency(patch.priceCurrency)
      // 用户显式设过 = 他比数据更清楚，自动推断不再覆盖（见 core/currency-reconcile.js）
      // 页面读到的（'page'）也算显式：那是站点自己印在价目表上的符号，比任何推断都硬。
      const explicit = String(patch.priceCurrencySource || '').trim()
      provider.priceCurrencySource = empty ? null : explicit || 'custom'
      if (!empty && explicit === 'page') {
        provider.priceCurrencyEvidence = patch.priceCurrencyEvidence || null
      }
    }
    // 站点价目表上印的货币符号（页面读到的）。**只用于显示**：站点写 $ 但充值
    // 是「1 元 = 1 美元额度」时，价格数字就是人民币，所以 priceCurrency 记 CNY，
    // 这里单独记标签，界面才能照站点原样显示 $ / ¥。
    if (patch.siteLabelCurrency !== undefined) {
      const empty = patch.siteLabelCurrency === null || patch.siteLabelCurrency === ''
      provider.siteLabelCurrency = empty ? null : normalizeCurrency(patch.siteLabelCurrency)
      if (patch.siteLabelEvidence !== undefined) {
        provider.siteLabelEvidence = empty ? null : patch.siteLabelEvidence || null
      }
    }
    // 判出来的标价币种（core/currency.js detectPriceCurrency 的结果 + 证据）。
    // 这是**候选值**，不是生效值：priceCurrency 仍由用户或既有数据决定，
    // 免得一次推断失手就把整站价格按错币种重算。用户确认后可照抄到 priceCurrency。
    if (patch.priceCurrencyVerdict !== undefined) {
      provider.priceCurrencyVerdict = patch.priceCurrencyVerdict || null
    }
    // 购汇成本（R2 的 billingUnitCny）：「站点价目表上 1 个单位数字，实际花我多少元」。
    // 空 = 用市场汇率（默认，行为不变）；填 1 = 「充 100 得 100 美元额度」那种站；
    // 填 7.2 = 1 美元额度花 ¥7.2。它只决定「数字 → 人民币」的折算比例，
    // 不改币种判定，也不动已有报价（下一轮同步才生效，见 daemon/server.js siteFxOf）
    if (patch.billingUnitCny !== undefined) {
      const value = Number(patch.billingUnitCny)
      const empty = patch.billingUnitCny === null || patch.billingUnitCny === ''
      provider.billingUnitCny = empty || !Number.isFinite(value) || value <= 0 ? null : value
    }
    // 这个倍数是「实测」还是「用户手填」——实测值可以在下次实测时被刷新，
    // 手填值（manual）永远不覆盖，语义同 peakBasisSource。
    if (patch.billingUnitSource !== undefined) {
      const src = String(patch.billingUnitSource || '').trim()
      provider.billingUnitSource = src || null
    }
    // 实测证据（模型、用量、余额差、推算成本），用来在界面上解释「凭什么说它是 1」
    if (patch.billingUnitEvidence !== undefined) {
      provider.billingUnitEvidence = patch.billingUnitEvidence || null
    }
    // 站点自述信息（/api/status、Sub2API 公共设置）：只做展示与参考，不参与计价。
    // 「完整同步」顺手抄下来，省得用户再手填站名、版本、客服链接
    if (patch.siteName !== undefined) provider.siteName = patch.siteName || null
    if (patch.siteVersion !== undefined) provider.siteVersion = patch.siteVersion || null
    if (patch.quotaPerUnit !== undefined) {
      provider.siteQuotaPerUnit =
        patch.quotaPerUnit === null || patch.quotaPerUnit === '' ? null : Number(patch.quotaPerUnit)
    }
    if (patch.chatLink !== undefined) provider.chatLink = patch.chatLink || null
    if (patch.topUpLink !== undefined) provider.topUpLink = patch.topUpLink || null
    if (patch.displayInCurrency !== undefined) {
      provider.displayInCurrency = patch.displayInCurrency || null
    }
    // 站点自己公布的价目表来源（channels / plaza / pricing）与最近一次全量同步时间
    if (patch.priceSource !== undefined) provider.priceSource = patch.priceSource || null
    if (patch.lastFullSyncAt !== undefined) provider.lastFullSyncAt = patch.lastFullSyncAt || null
    // 上一次同步都干成了什么（分组改名 / 手填价不符 / 合并重复行）。
    // 报告原本只活在前端内存里，刷新一次就没了；存一份摘要，用户回头看还能知道
    // 「刚才那次同步到底改了啥」，不用再跑一遍。
    if (patch.lastSyncSummary !== undefined) provider.lastSyncSummary = patch.lastSyncSummary || null
    // 分组价目表：站点公布的全部分组与倍率（不只是我们买的那几个）。
    // 只存档，是「识别分组」与「补齐缺失倍率」的来源，不改任何已有价格口径
    if (patch.siteGroups !== undefined) {
      const list = Array.isArray(patch.siteGroups) ? patch.siteGroups : []
      provider.siteGroups = list
        .map((g) => ({
          name: String(g?.name || '').trim(),
          rate: Number.isFinite(Number(g?.rate)) ? Number(g.rate) : null,
          source: g?.source || null,
        }))
        .filter((g) => g.name)
      provider.siteGroupsAt = nowIso()
    }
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

export async function createCredential({ providerId, label, secret, group = '', expiresAt = null }) {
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
      expiresAt,
      createdAt: nowIso(),
    }
    db.credentials.push(credential)
    return credential
  })
}

/**
 * 替换一把 Key 的密钥（不动它的 id / 分组 / 名下 offers）。
 * 用于「之前从令牌列表导入了掩码 Key，后来用带查看完整密钥权限的访问令牌
 * 重新同步，拿到了完整 Key」时原地修复，避免新旧两把 Key 并存。
 */
export async function updateCredentialSecret(id, secret) {
  if (!secret || !String(secret).trim()) throw new Error('API Key 不能为空')
  const encrypted = await encryptSecret(String(secret).trim())
  return mutate((db) => {
    const credential = db.credentials.find((c) => c.id === id)
    if (!credential) throw new Error(`凭据不存在：${id}`)
    credential.secret = encrypted
    credential.tail = String(secret).trim().slice(-4)
    return credential
  })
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
    }
    if (patch.expiresAt !== undefined) credential.expiresAt = patch.expiresAt
    // 站点侧的分组名会改（套餐改名），改名那一刻要留痕：旧名 + 时间，
    // 否则用户下次看到分组变了无从判断是站点改的还是自己点错了。
    if (patch.previousGroup !== undefined) credential.previousGroup = patch.previousGroup || null
    if (patch.groupRenamedAt !== undefined) credential.groupRenamedAt = patch.groupRenamedAt || null
    // 站点覆盖率：令牌列表说这把 Key 现在挂在哪个分组（与 group 不同时就是「站点已改名」）
    if (patch.siteGroup !== undefined) credential.siteGroup = patch.siteGroup || null
    // 后台令牌列表里这把 Key 的名字与它自带的分组倍率（Sub2API 的 rate_multiplier）。
    // 令牌名常是「我的套餐」这类人话，比我们自己起的 label 更适合当显示名；
    // 倍率只作参考——真落价时仍以价格表/分组倍率为准
    if (patch.tokenName !== undefined) credential.tokenName = patch.tokenName || null
    if (patch.tokenRate !== undefined) {
      credential.tokenRate =
        patch.tokenRate === null || patch.tokenRate === '' ? null : Number(patch.tokenRate)
    }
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
    db.offers = db.offers.filter((o) => o.credentialId !== id)
    return { deleted: id }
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
 * 供给的去重键：分组 + 归一化后的模型名。
 *
 * 分组是 Key 的属性（同一把 Key 才能拉到同一个池），模型名要归一化
 * ——`Qwen3.8-Max` / `qwen3.8-max` / `qwen3_8_max` 在站点上就是同一个模型，
 * 按原文比较会让每次同步各插一条，最后比价页同站同模型两行。
 */
export function offerKey(group, upstreamName) {
  return `${normalizeGroup(group)}::${normalizeModelKey(upstreamName)}`
}

/**
 * 换分组时把该 Key 名下的行一起迁到新分组。
 *
 * 分组只认 Key（`credential.group`），`offer.group` 只是「落价时用的分组快照」。
 * 以前改了 Key 分组不动行，而同步又按「分组 + 模型名」去重：
 * 下一次同步就把同名模型当新行插进来，同一模型在旧组、新组各一条。
 * 所以改分组必须当场迁移，先把键对齐，再落价。
 */
export function rekeyCredentialOffers(db, credentialId, nextGroup) {
  const want = normalizeGroup(nextGroup)
  let moved = 0
  for (const offer of db.offers) {
    if (offer.credentialId !== credentialId) continue
    if (normalizeGroup(offer.group) === want) continue
    offer.group = want
    offer.updatedAt = nowIso()
    moved += 1
  }
  return { moved, group: want }
}

/**
 * 合并「同站 + 同 Key + 同模型」的重复行（大小写、换组迁移遗留）。
 *
 * 保留哪一条：已定价的优先（手填价 > 倍率 > 未定价），其次保留更早建的那条，
 * 这样用户手填的价格不会被合并掉。被合并掉的行如果还挂着探针/流量引用，
 * 这些引用会跟着一起清掉（pruneOfferRefs），避免读到已删除的行。
 */
export function planDuplicateMerges(db) {
  const buckets = new Map()
  for (const offer of db.offers) {
    const key = `${offer.providerId}::${offer.credentialId || ''}::${normalizeModelKey(offer.upstreamName)}`
    if (!buckets.has(key)) buckets.set(key, [])
    buckets.get(key).push(offer)
  }
  const score = (o) => {
    if (o.inPrice !== null && o.inPrice !== undefined) return 3
    if (o.pricingMode === 'ratio' && o.ratio !== null && o.ratio !== undefined) return 2
    return 1
  }
  const merged = []
  const drop = new Set()
  for (const rows of buckets.values()) {
    if (rows.length < 2) continue
    const sorted = [...rows].sort((a, b) => score(b) - score(a) || String(a.listedAt).localeCompare(String(b.listedAt)))
    const keep = sorted[0]
    const gone = sorted.slice(1)
    // 只要其中一条还在售，合并结果就算在售（下线标记只对「本次没返回」有意义）
    if (gone.some((o) => !o.delistedAt) && keep.delistedAt) keep.delistedAt = null
    for (const row of gone) drop.add(row.id)
    merged.push({
      keepId: keep.id,
      keepName: keep.upstreamName,
      providerId: keep.providerId,
      credentialId: keep.credentialId,
      modelKey: normalizeModelKey(keep.upstreamName),
      dropped: gone.map((o) => ({ id: o.id, upstreamName: o.upstreamName, group: o.group })),
    })
  }
  return { merged, drop }
}

/**
 * 按 planDuplicateMerges 的结果真正合并（保留已定价的那条，删掉重复）。
 * 引用（探针/流量）跟着被删的行一起清掉，避免读到不存在的供给。
 */
export function mergeDuplicateOffers(db) {
  const plan = planDuplicateMerges(db)
  if (!plan.drop.size) return { merged: [], droppedCount: 0 }
  db.offers = db.offers.filter((o) => !plan.drop.has(o.id))
  pruneOfferRefs(db, plan.drop)
  return { merged: plan.merged, droppedCount: plan.drop.size }
}

/**
 * 真正「在役」的供给：没下线（delistedAt）、站点没暂停（paused）、模型没被忽略（ignoredModels）。
 * 这是三条过滤规则的唯一实现——比价 / 概览 / 智能决策 / 网关 / 探针目标都从这里取，
 * 任何一侧自己再写一遍迟早漂移（曾出过「暂停站点仍被派流量」「下线模型仍被探测白烧额度」）。
 * 纯函数：只读 db，不改；调用方拿到的是 db.offers 里的原对象，不要原地修改。
 *
 * @param {{ignoreModels?:boolean}} [options] ignoreModels=false 时跳过「忽略模型」这一条。
 *   免费池用这个：用户忽略某个模型通常是因为它在付费比价里碍事，而免费额度是另一回事——
 *   一起藏掉会让免费池少掉本来能用的供给。暂停站点和下线模型仍然照滤
 *   （那两条表示「这条供给不存在」，不是「不想看」）。
 */
export function routeableOffers(db, { ignoreModels = true } = {}) {
  const pausedIds = new Set(db.providers.filter((p) => p.paused).map((p) => p.id))
  const ignored = ignoreModels
    ? new Set((db.settings?.ignoredModels || []).map((name) => normalizeModelKey(String(name))))
    : new Set()
  return db.offers.filter((offer) => {
    if (offer.delistedAt) return false
    if (pausedIds.has(offer.providerId)) return false
    if (ignored.size) {
      const key = normalizeModelKey(offer.modelKey || offer.upstreamName || '')
      if (key && ignored.has(key)) return false
    }
    return true
  })
}

/**
 * 把一次拉取到的模型列表合并进台账。
 * 已存在的 upstreamName 保留用户手填的价格与分组，只更新"还在不在"。
 * 分组需要手动维护——大多数站的 /v1/models 不返回分组信息。
 */
export async function syncOffers(providerId, credentialId, models, group = '') {
  return mutate((db) => {
    const provider = db.providers.find((p) => p.id === providerId)
    if (!provider) throw new Error(`站点不存在：${providerId}`)
    // 新供给的币种跟随站点价目表（默认美元），别在这里写死——写死一处就多一个口径
    const siteCurrency = declaredPriceCurrency(provider) || normalizeCurrency(provider.currency)
    const g = normalizeGroup(group)
    // 按「分组 + 模型名」去重：同一个站的不同分组可以有同名模型。
    // 两侧都走 normalizeGroup——老数据的分组名可能带尾随空格，
    // 只归一化新键会造成「永远匹配不上、每轮多插一批」
    // 模型名也要归一化：`Qwen3.8-Max` 与 `qwen3.8-max` 是同一个模型，
    // 只按原文比较会让每次同步各插入一条（比价页同站同模型出现两行）。
    const existing = new Map(
      db.offers
        .filter((o) => o.providerId === providerId)
        .map((o) => [offerKey(o.group, o.upstreamName), o]),
    )
    let added = 0
    let revived = 0
    for (const upstreamName of models) {
      const dedupeKey = offerKey(g, upstreamName)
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
      const created = {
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
        currency: siteCurrency,
        // 币种来源：'site' = 跟站点价目表（自动落价可以覆盖）；
        // 'custom' = 用户手填（自动落价不碰）。见 core/currency.js
        currencySource: 'site',
        priceUnit: 'per_mtok',
        listedAt: nowIso(),
        updatedAt: nowIso(),
      }
      db.offers.push(created)
      // 同一批里出现两次同名（站点自己列重了、大小写两版）：新行也要进索引，
      // 否则只在「进循环之前的快照」里查，本批第二条会再插一条重复
      existing.set(dedupeKey, created)
      added += 1
    }
    return { added, revived, total: models.length }
  })
}

/**
 * 把「真零元」的模型补进某个分组，并把该组里价目表已经不再列出的旧行标下线。
 *
 * 为什么单独一个函数：`syncOffers` 只认 Key 的 `/v1/models`，而很多中转站对
 * 免费分组的 `/v1/models` 返回空列表——那些模型只出现在价目表里。光靠列表同步，
 * 免费页会永远停在「本站原先那几个、现在可能已经不存在」的行上。
 *
 * 与 `syncOffers` 的分工：
 *   - 这里只处理零元模型（价格由价目表定死为 0），不碰付费模型
 *   - 顺手把价格对齐成 0，新行不会以「未定价」挂在比价页
 *   - 组内下线只在该组价目表非空时做，避免站点抽风（空价目表）把整组误杀
 *
 * @param {string} providerId
 * @param {{credentialId?:string|null, group?:string, zeroModels?:Array<{name:string,billingMode?:string,callPrice?:number|null}>, listedModels?:string[]}} opts
 *   listedModels 是该分组价目表里出现过的**全部**模型名（含付费的），用来判断「还在不在」
 * @returns {Promise<{added:number, revived:number, repriced:number, delisted:number}>}
 */
export async function adoptFreeOffers(
  providerId,
  { credentialId = null, group = '', zeroModels = [], listedModels = [] } = {},
) {
  return mutate((db) => {
    const provider = db.providers.find((p) => p.id === providerId)
    if (!provider) throw new Error(`站点不存在：${providerId}`)
    const siteCurrency = declaredPriceCurrency(provider) || normalizeCurrency(provider.currency)
    const g = normalizeGroup(group)
    const keyed = new Map(
      db.offers
        .filter((o) => o.providerId === providerId)
        .map((o) => [offerKey(o.group, o.upstreamName), o]),
    )

    let added = 0
    let revived = 0
    let repriced = 0
    const want = new Set()

    for (const model of zeroModels || []) {
      const upstreamName = String(model?.name || '').trim()
      if (!upstreamName) continue
      const key = offerKey(g, upstreamName)
      want.add(key)
      const perCall = (model.billingMode || 'token') === 'per_call'
      let row = keyed.get(key)
      if (!row) {
        row = {
          id: newId('o'),
          providerId,
          credentialId: credentialId || null,
          upstreamName,
          modelKey: normalizeModelKey(upstreamName),
          group: g,
          inPrice: 0,
          outPrice: 0,
          ratio: null,
          siteRatio: null,
          ratioSource: null,
          pricingMode: 'manual',
          benchmarkKey: null,
          currency: siteCurrency,
          currencySource: 'site',
          // 按次计费的模型把「每次 0 元」放 inPrice，见 core/free.js isFreeOffer
          priceUnit: perCall ? 'per_call' : 'per_mtok',
          listedAt: nowIso(),
          updatedAt: nowIso(),
        }
        db.offers.push(row)
        keyed.set(key, row)
        added += 1
        continue
      }
      if (row.delistedAt) {
        delete row.delistedAt
        row.listedAt = nowIso()
        revived += 1
      }
      // 价目表说是 0 就是 0：这行是我们按价目表认领的免费供给，
      // 价格不该由别处（手填/倍率落价）盖成非零，否则免费页会漏掉它
      const nextUnit = perCall ? 'per_call' : 'per_mtok'
      if (
        Number(row.inPrice) !== 0 ||
        Number(row.outPrice) !== 0 ||
        row.pricingMode !== 'manual' ||
        row.priceUnit !== nextUnit
      ) {
        row.inPrice = 0
        row.outPrice = 0
        row.ratio = null
        row.pricingMode = 'manual'
        row.priceUnit = nextUnit
        row.updatedAt = nowIso()
        repriced += 1
      }
    }

    // 覆盖「本站原先已经不存在的免费模型」：同组里价目表不再列出的旧行标下线。
    // 价目表为空说明这次没读到，宁可不动——误杀比漏标更难解释
    let delisted = 0
    const listed = new Set((listedModels || []).map((n) => normalizeModelKey(n)))
    if (listed.size > 0) {
      for (const offer of db.offers) {
        if (offer.providerId !== providerId) continue
        if (normalizeGroup(offer.group) !== g) continue
        if (offer.delistedAt) continue
        if (listed.has(normalizeModelKey(offer.upstreamName))) continue
        offer.delistedAt = nowIso()
        offer.updatedAt = nowIso()
        delisted += 1
      }
    }

    return { added, revived, repriced, delisted }
  })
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
    if (hasDuplicateOffer(db, { providerId: source.providerId, group: name, upstreamName: source.upstreamName })) {
      throw new Error(`该站「${name}」分组下已经有同名模型了`)
    }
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

/**
 * 同站同分组下是否已有同名模型。
 *
 * duplicateOffer 用默认的 excludeId=null（要求目标分组里完全没有这个模型）；
 * PATCH 路由传当前行 id（允许改自己、只防撞别人）。
 */
export function hasDuplicateOffer(db, { providerId, group, upstreamName, excludeId = null }) {
  const name = normalizeGroup(group)
  return db.offers.some(
    (o) =>
      o.id !== excludeId &&
      o.providerId === providerId &&
      normalizeGroup(o.group) === name &&
      normalizeModelKey(o.upstreamName) === normalizeModelKey(upstreamName),
  )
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
 * 只按 credentialId 处理，不碰别的 Key 的行。
 */
export async function markDelisted(providerId, credentialId, keepNames, group = '') {
  const keep = new Set(keepNames)
  // 分组也要参与判断：同一把 Key 在多个分组下可以有同名模型，只按 upstreamName
  // 会「A 分组还在用、B 分组已下线」时把两边一起标记/复活。
  // 不传 group 时保持旧行为（按 credentialId 全覆盖），兼容其它调用点。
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
    return record
  })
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

// ------------------------------------------------------------------- probes

/** 探针记录的保留窗口：长期评分用 14 天半衰期，留 30 天足够，再老的数据只是占体积 */
const PROBE_KEEP_DAYS = 30
const PROBE_KEEP_MAX = 5000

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
    return entry
  })
}

/**
 * 按站点给的分组价格信息给一条供给落价。apply-group（用户选分组）与
 * detect-groups（后台识别分组）共用——此前两处各写一遍三分支，已经漂移过一次。
 *
 * 三分支（顺序固定）：
 *  1. 站点把模型标成 0 价 → 免费（manual + 双零价）。「免费模型」分组往往倍率
 *     写 1，真正免费体现在原价上，必须先判这条，否则会被「基准价 × 倍率」算回原价。
 *     只认本分组精确命中（exact）——全站同名回落拿到的是别的分组的价格，判免费会误伤。
 *  2. 有基准价且倍率已知 → 倍率模式（ratio = rate）。不依赖广场的绝对价，
 *     站点没开模型广场时这条路仍然能走通。
 *  3. 只有渠道/广场的模型原价 → 原价 × 倍率直接填绝对价（manual）。
 *
 * 只改价格字段，不碰 offer.group——分组归属是调用方的语义（一边按用户选择、
 * 一边按后台识别）。返回落价方式：'free' | 'percall' | 'ratio' | 'manual' | 'skip'
 * （skip = 信息不足，调用方只记分组、价格留给用户填）。
 *
 * currency：站点价目表的币种（调用方用 declaredPriceCurrency(provider) 取，没有就传 null 让本函数沿用这条供给原来的币种）。落价同时
 * 把币种写对——广场/channels 不带币种字段，以前这里猜 'CNY'，美元标价站的价
 * 会被当成人民币，`offerCost` 再除一次汇率，比价直接便宜 6.68 倍。
 */
export function applySitePricing(offer, { exact, rate, sitePrice, hasBench, currency, benchCurrency, bench = null, groupPeakEnabled = null, fx = null, sitePublishesGroups = false }) {
  const siteRatio = typeof rate === 'number' ? rate : null
  // 调用方没给（站点还没声明也没推断出来）就沿用这条供给自己的币种：
  // 存量数据里币种本来就是对的，不能被一个默认值静默翻转
  const siteCurrency = currency ? normalizeCurrency(currency) : normalizeCurrency(offer.currency)
  // 站点对「这个分组分不分峰谷」的声明，跟着每次落价一起刷新：
  // null = 没说，交给 peak.js 按原价推断；false = 明确不分，标价即唯一价
  if (groupPeakEnabled !== null && groupPeakEnabled !== undefined) {
    offer.sitePeakEnabled = Boolean(groupPeakEnabled)
  } else if (offer.sitePeakEnabled === undefined) {
    offer.sitePeakEnabled = null
  }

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
    offer.currency = siteCurrency
    offer.currencySource = 'site'
    offer.pricingMode = 'manual'
    offer.ratio = null
    offer.siteRatio = siteRatio
    offer.ratioSource = 'site'
    return 'percall'
  }

  // 从按次切回按量：不清掉单位的话，per_call 会带着 token 价格一起留着
  if (offer.priceUnit === 'per_call') offer.priceUnit = 'per_mtok'

  if (exact && exact.inPrice === 0 && exact.outPrice === 0) {
    offer.pricingMode = 'manual'
    offer.ratio = null
    offer.inPrice = 0
    offer.outPrice = 0
    offer.currency = siteCurrency
    offer.currencySource = 'site'
    offer.siteRatio = siteRatio
    offer.ratioSource = 'site'
    return 'free'
  }

  // 站点直接给了「这个分组的成交价」（广场的 absoluteIn/absoluteOut，已含倍率）时，
  // 倍率就是 1：价格已经是折后价。以前两条路混用同一个字段，同一模型被乘两次，
  // INAI 的 0.06 被算成 0.0036（或反过来漏乘，显示 0.06 却按 0.12 记账）
  // 只认「该分组那一行」的成交价：match() 在分组名对不上时会退回全站价，
  // 那条记录的 absolute 属于别的分组，拿它落价等于替用户买了另一档。
  const absIn = Number(exact?.absoluteIn)
  const absOut = Number(exact?.absoluteOut)
  const hasAbsolute = Number.isFinite(absIn) && absIn >= 0 && Number.isFinite(absOut) && absOut >= 0

  // 站点确实有分组价，但调用方没解析出倍率（分组名对不上、或站点没公布倍率）：
  // 这时不能把「未乘倍率」的原价当成手填价写下去——那会把价格放大约 10 倍。
  // 返回 skip，让调用方保留原值和分组名，等下次分组识别成功再落价。
  // 例外：站点压根不公布分组（sitePublishesGroups=false）时，×1 就是真实价
  if (sitePrice && siteRatio === null && !hasAbsolute && (exact !== null || sitePublishesGroups)) {
    return 'skip'
  }

  // 有基准价 + 站点单价：落成绝对价，倍率只当「派生显示」。
  // **站点给了自己的价时必须用它而不是我们的基准价**——两者常常不等
  // （实测 codexpert 站点原价 3.00/M，我们基准价 2/M），用基准价 × 倍率
  // 会少算 33%，而站点实际是按自己的价扣的。
  if ((siteRatio !== null || hasAbsolute) && hasBench) {
    const hasSiteBase =
      (sitePrice &&
        sitePrice.inPrice !== null && sitePrice.inPrice !== undefined &&
        sitePrice.outPrice !== null && sitePrice.outPrice !== undefined) ||
      hasAbsolute
    if (hasSiteBase) {
      const mult = hasAbsolute ? 1 : siteRatio
      // 站点账面倍率：没有就记 null（不拿 1 冒充「不打折」）
      offer.ratio = siteRatio
      offer.siteRatio = siteRatio
      offer.ratioSource = siteRatio === null ? 'derived' : 'site'
      offer.pricingMode = 'manual'
      // 单价 = 站点该分组该模型的**实际成交价**（元/Mtok）。唯一事实，
      // 峰价、倍率都从它推出来（见 core/quote.js）
      const unitIn = Math.round((hasAbsolute ? absIn : Number(sitePrice.inPrice)) * mult * 1000) / 1000
      const unitOut = Math.round((hasAbsolute ? absOut : Number(sitePrice.outPrice)) * mult * 1000) / 1000
      // 记下站点原价，供倍率变化时重算（见 setGroupRatio）
      offer.siteBaseIn = Number(sitePrice?.inPrice ?? (hasAbsolute ? absIn : NaN))
      offer.siteBaseOut = Number(sitePrice?.outPrice ?? (hasAbsolute ? absOut : NaN))

      // 站点用 time_pricing 声明「工作日 09-12、14-18 ×N」时，标价就是谷价。
      // 这是第一手证据，优先于「拿原价和基准价两档比对」的推断——后者在 INAI
      // 上判反过（把谷价记成峰价），并且一旦写进 peakBasis 就再没人重算
      const peakMult = Number(sitePrice.peakWindows?.maxMultiplier)
      const declaredPeak = Number.isFinite(peakMult) && peakMult > 1
      // 倍率不再读站点：单价 ÷ 基准价页的同档价（同币种、同峰谷档）
      const quote = deriveQuote({
        siteIn: unitIn,
        siteOut: unitOut,
        siteCurrency,
        bench,
        peakMultiplier: declaredPeak ? peakMult : null,
        fx,
      })
      offer.ratioIn = quote.ratioIn
      offer.ratioOut = quote.ratioOut
      offer.benchIn = quote.benchIn
      offer.benchOut = quote.benchOut
      offer.benchCurrency = quote.benchCurrency
      offer.quoteAt = new Date().toISOString()

      if (declaredPeak) {
        offer.inPrice = quote.inPrice
        offer.outPrice = quote.outPrice
        offer.offPeakIn = quote.offPeakIn
        offer.offPeakOut = quote.offPeakOut
        offer.peakBasis = 'offpeak'
        offer.peakBasisSource = 'site-time'
        offer.peakBasisEvidence = `site-time:${peakMult}x`
        offer.peakFactor = quote.peakFactor
        offer.peakBasisAt = new Date().toISOString()
      } else {
        offer.inPrice = unitIn
        offer.outPrice = unitOut
        // 站点没说峰谷时，退回「原价 vs 基准价两档」的推断（见 core/peak.js）。
        // 只记派生系数，绝不动 siteRatio
        const peakInfo = peakBasisOf(offer, bench)
        offer.peakBasis = peakInfo.basis
        // 必须把来源一起写：只写结论不写来源，下一轮就分不清「用户按的」还是
        // 「上一轮自己算的」，同步一次就永久锁死（peak.js 现在只认 source='manual'）
        offer.peakBasisSource = peakInfo.source
        offer.peakBasisEvidence = peakInfo.evidence
        offer.peakFactor = peakFactorOf(offer, bench, peakInfo)
        offer.peakBasisAt = new Date().toISOString()
        if (offer.peakBasis === 'offpeak' && offer.offPeakIn == null) {
          // 推断出「标价是谷价」但没有站点声明的倍率：用基准价的两档比值当峰倍率
          const benchOff = Number(bench?.offPeakIn)
          const benchIn = Number(bench?.in)
          if (Number.isFinite(benchOff) && Number.isFinite(benchIn) && benchIn > 0 && benchOff > 0) {
            const implied = Math.round((benchIn / benchOff) * 1000) / 1000
            offer.offPeakIn = unitIn
            offer.offPeakOut = unitOut
            offer.inPrice = Math.round(unitIn * implied * 1000) / 1000
            offer.outPrice = Math.round(unitOut * implied * 1000) / 1000
            offer.peakFactor = implied
            offer.peakBasisEvidence = `${offer.peakBasisEvidence}+bench-split:${implied}x`
          }
        }
      }
      offer.currency = siteCurrency
      offer.currencySource = 'site'
      if (sitePrice.cacheReadPrice != null) {
        offer.cacheReadPrice = Math.round(Number(sitePrice.cacheReadPrice) * mult * 1000) / 1000
      }
      if (sitePrice.cacheWritePrice != null) {
        offer.cacheWritePrice = Math.round(Number(sitePrice.cacheWritePrice) * mult * 1000) / 1000
      }
      // 只读体检（R1–R12）：页面数字 × 自述倍率 × 基准价 × 声明币种 四者能不能
      // 同时成立。结论挂 offer.priceAudit，界面和同步报告直接读；**绝不改价**，
      // 出错也只返回 null（体检失败不能拖累落价）
      try {
        offer.priceAudit = auditOfferPricing({
          modelKey: offer.modelKey || offer.benchmarkKey || offer.upstreamName || null,
          // 体检要的是「页面上那个数」= 原价 × 分组倍率（就是用户看见的成交价），
          // 不是站点原价：R4 的等式两边都得是同一档的成交价
          pageIn: unitIn,
          pageOut: unitOut,
          officialIn: sitePrice.officialIn,
          officialOut: sitePrice.officialOut,
          siteRate: siteRatio,
          bench,
          // 站点声明的时段倍率就是第一手证据（R3/R9），换算用它的，不借基准价
          timePricing: Array.isArray(sitePrice.peakWindows?.periods)
            ? {
                periods: sitePrice.peakWindows.periods.map((p) => ({
                  basis: 'peak',
                  multiplier: p.multiplier,
                  window: `${p.start}-${p.end}`,
                })),
              }
            : null,
          declaredCurrency: currency ?? null,
          fx: fx ?? undefined,
        })
      } catch {
        offer.priceAudit = null
      }
      return 'site-base'
    }
    offer.ratio = siteRatio
    offer.siteRatio = siteRatio
    offer.ratioSource = 'site'
    // 这次价目表里没有这个模型的条目（广场超时、站点临时报错）时，别把上次的
    // 成交价抹成 null：凌风实测一次同步 5 个错误，9 行价格全变空，用户看到
    // 的是「同步一次掉一批价」。有站点原价 + 倍率就按原口径重算，价格不漂移。
    const baseIn = Number(offer.siteBaseIn)
    const baseOut = Number(offer.siteBaseOut)
    if (!sitePrice && Number.isFinite(baseIn) && baseIn > 0 && Number.isFinite(baseOut) && siteRatio > 0) {
      const pf = Number(offer.peakFactor) > 1 ? Number(offer.peakFactor) : 1
      const offIn = Math.round(baseIn * siteRatio * 1000) / 1000
      const offOut = Math.round(baseOut * siteRatio * 1000) / 1000
      offer.pricingMode = 'manual'
      offer.offPeakIn = pf > 1 ? offIn : null
      offer.offPeakOut = pf > 1 ? offOut : null
      offer.inPrice = Math.round(offIn * pf * 1000) / 1000
      offer.outPrice = Math.round(offOut * pf * 1000) / 1000
      return 'ratio'
    }
    offer.pricingMode = 'ratio'
    offer.inPrice = null
    offer.outPrice = null
    // 倍率模式没有自己的报价：价格由「基准价 × 倍率」算出来，币种就是基准价的币种。
    // 以前这里不写币种，行上留着上次落价的币种 → 显示美元、实际按人民币算，
    // 用户一旦切成手填，同一串数字就被当美元读，差一个汇率
    offer.currency = normalizeCurrency(benchCurrency || offer.currency)
    offer.currencySource = 'bench'
    return 'ratio'
  }

  if (sitePrice) {
    const mult = siteRatio ?? 1
    // 没有基准价的模型也要吃站点声明的时段倍率（如 new-api billing_expr 的
    // peak/off_peak 两档）：标价按谷价存，峰价 = 谷价 × maxMultiplier
    const peakMult = Number(sitePrice.peakWindows?.maxMultiplier)
    const declaredPeak = Number.isFinite(peakMult) && peakMult > 1
    const unitIn = sitePrice.inPrice !== null && sitePrice.inPrice !== undefined
      ? Math.round(sitePrice.inPrice * mult * 1000) / 1000
      : null
    const unitOut = sitePrice.outPrice !== null && sitePrice.outPrice !== undefined
      ? Math.round(sitePrice.outPrice * mult * 1000) / 1000
      : null
    if (unitIn !== null) {
      if (declaredPeak) {
        offer.offPeakIn = unitIn
        offer.inPrice = Math.round(unitIn * peakMult * 1000) / 1000
      } else {
        offer.inPrice = unitIn
      }
    }
    if (unitOut !== null) {
      if (declaredPeak) {
        offer.offPeakOut = unitOut
        offer.outPrice = Math.round(unitOut * peakMult * 1000) / 1000
      } else {
        offer.outPrice = unitOut
      }
    }
    if (declaredPeak) {
      offer.peakBasis = 'offpeak'
      offer.peakBasisSource = 'site-time'
      offer.peakBasisEvidence = `site-time:${peakMult}x`
      offer.peakFactor = peakMult
      offer.peakBasisAt = new Date().toISOString()
    }
    // 币种取站点价目表的口径（见 core/currency.js），不再写死 CNY、也不再靠
    // sitePrice.currency 这个「广场层猜的字段」——广场接口根本不给币种
    offer.currency = siteCurrency
    offer.currencySource = 'site'
    offer.pricingMode = 'manual'
    offer.ratio = null
    offer.siteRatio = siteRatio
    offer.ratioSource = 'site'
    return 'manual'
  }

  return 'skip'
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
      offer.ratio = value
      offer.ratioSource = value === null ? null : value === offer.siteRatio ? 'site' : 'custom'
      // 落过「站点原价 × 倍率」绝对价的行走绝对价模式：改倍率就按站点原价重算。
      // 否则倍率开关对这类行失效（它们已经不吃倍率了）
      const hasSiteBase =
        Number.isFinite(Number(offer.siteBaseIn)) && Number.isFinite(Number(offer.siteBaseOut))
      if (hasSiteBase && value !== null) {
        offer.pricingMode = 'manual'
        offer.inPrice = Math.round(Number(offer.siteBaseIn) * value * 1000) / 1000
        offer.outPrice = Math.round(Number(offer.siteBaseOut) * value * 1000) / 1000
      } else {
        // 清空倍率要同步回手填模式：pricingMode 是定价的权威开关（pricing.js 的约定），
        // 留着 'ratio' + ratio=null + 无手填价会变成自相矛盾的「未定价」行
        offer.pricingMode = value === null ? 'manual' : 'ratio'
      }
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
 * 把自定义倍率恢复成站点公布的值。
 * @param {string} [group] 只恢复某个分组；不传则恢复该站全部
 * @returns {Promise<{restored:number, noSiteValue:string[]}>}
 */
export async function restoreSiteRatio(providerId, group) {
  return mutate((db) => {
    if (!db.providers.some((p) => p.id === providerId)) throw new Error(`站点不存在：${providerId}`)
    const name = group === undefined || group === null ? null : String(group).trim()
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

// --------------------------------------------------------------- 手动排序

/**
 * 保存某个模型的手动候选顺序；传空数组即恢复自动。
 * 只影响「可用的那几条」的相对次序，不会把不可信的站提到前面。
 */
export async function setManualOrder(modelKey, order) {
  return mutate((db) => {
    if (!db.manualOrder || typeof db.manualOrder !== 'object') db.manualOrder = {}
    const key = String(modelKey || '').trim()
    if (!key) throw new Error('缺少模型名')
    if (!Array.isArray(order) || order.length === 0) {
      delete db.manualOrder[key]
      return null
    }
    db.manualOrder[key] = order.map(String)
    return db.manualOrder[key]
  })
}

// ----------------------------------------------------------- 真实流量计数

const TRAFFIC_WINDOW_MS = 3600 * 1000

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
    // 离谱的样本单独标出来：比的是「上报 − 缓存命中」而不是 raw 上报值。
    // 站点上报的 prompt_tokens 含缓存部分，缓存命中 99% 时 raw 值必然远超本地
    // 估算，但那部分按缓存价（通常 1/10 价）收，不是多算钱——拿 raw 比会全是假阳性。
    // 绝对值下限与 quality-signals.js 的 BILLING_MIN_TOKENS 一致：短请求的
    // 字符启发式误差按比例放大后没有判定意义。
    const billedInput = Math.max(0, row.reportedPrompt - row.reportedCached)
    row.billedInput = billedInput
    row.suspicious = billedInput >= 800 && billedInput > row.localTokens * 2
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
 * 记在 kinds 里，不参与可用率，只用来给供给侧设冷却（见 core/failure.js）。
 */
export async function addTraffic(entries, windowMs = TRAFFIC_WINDOW_MS) {
  if (!entries || entries.length === 0) return null
  return mutate((db) => {
    if (!db.traffic || typeof db.traffic !== 'object') db.traffic = {}
    const now = Date.now()
    const atIso = new Date(now).toISOString()
    for (const [offerId, delta] of entries) {
      // 速度样本单独存一份「长期」档：可用率只关心最近 1 小时，但「这个站快不快」
      // 是相对稳定的属性，只留 1 小时会随窗口滚动而闪断（决策页的体验分跟着抖）。
      // 所以窗口滚动时只清 ok/fail，速度样本保留最近 SPEED_SAMPLE_KEEP 条。
      const prevSpeed = db.traffic?.[offerId]?.speed || null
      const row = db.traffic[offerId] || { ok: 0, fail: 0, since: atIso, kinds: {}, quality: { samples: 0, bad: 0 } }
      if (now - new Date(row.since).getTime() > windowMs) {
        row.ok = 0
        row.fail = 0
        row.since = atIso
        row.kinds = {}
        row.lastOkAt = null
        row.lastFailAt = null
        row.quality = { samples: 0, bad: 0 }
      }
      row.ok += delta.ok || 0
      row.fail += delta.fail || 0
      if (delta.ok) row.lastOkAt = atIso
      if (delta.fail) row.lastFailAt = atIso
      // 真实响应的质量信号（空回答 / 计费虚报）：探针之外的第二类完整性证据
      if (delta.quality) {
        if (!row.quality || typeof row.quality !== 'object') row.quality = { samples: 0, bad: 0 }
        row.quality.samples += delta.quality.samples || 0
        row.quality.bad += delta.quality.bad || 0
      }
      // 真实流量的速度画像：只累计「有效样本」（成功、有 token、有首字），
      // 用来判断探针测出来的快慢能不能代表真实工况——探针发的是 1k 级短请求，
      // 而真实请求常常是十几万 token 的长前缀，两者的首字根本不是一个量纲。
      //
      // 每条样本都要带上它自己的 prompt 大小：首字不是站点常数，是 prompt 大小的函数
      // （实测同一站 50–120k 档 5.3s、200k 以上 34.9s，缓存都自报 99%）。
      // 不带大小的样本只能进「全档」，参与不了同档比较。
      if (delta.speed) {
        if (!row.speed || typeof row.speed !== 'object') row.speed = prevSpeed && typeof prevSpeed === 'object' ? prevSpeed : { samples: 0, rows: [] }
        const speed = row.speed
        if (!Array.isArray(speed.rows)) speed.rows = []
        // 兼容老调用方：只给 {ttftMs, tps} 的也收，当成「大小未知」的样本
        const incoming = Array.isArray(delta.speed.rows)
          ? delta.speed.rows
          : Number.isFinite(Number(delta.speed.ttftMs))
            ? [delta.speed]
            : []
        for (const sample of incoming) {
          const ttft = Number(sample?.ttftMs)
          if (!Number.isFinite(ttft) || ttft <= 0) continue
          const tps = Number(sample?.tps)
          const promptTokens = Number(sample?.promptTokens)
          const cachedTokens = Number(sample?.cachedTokens)
          speed.rows.push({
            ttftMs: Math.round(ttft),
            tps: Number.isFinite(tps) && tps > 0 ? Math.round(tps * 10) / 10 : null,
            // prompt 大小决定了这条样本属于哪一档；没有就留 null（只能进全档）
            promptTokens: Number.isFinite(promptTokens) && promptTokens > 0 ? Math.round(promptTokens) : null,
            cachedTokens: Number.isFinite(cachedTokens) && cachedTokens >= 0 ? Math.round(cachedTokens) : null,
            // 断流的请求只测到了首字（我们没等它解码完），留着但不贡献解码速度；
            // clean=true 表示上游其实交付完了（finish_reason 收到），只是客户端先关了连接
            aborted: Boolean(sample?.aborted),
            clean: Boolean(sample?.clean),
            at: sample?.at || atIso,
          })
        }
        if (speed.rows.length > SPEED_SAMPLE_KEEP) speed.rows.splice(0, speed.rows.length - SPEED_SAMPLE_KEEP)
        // 计数器由样本推出来，不再「每次落盘 +1」：
        // 早先那版不管有没有样本都自增，db 里攒出 samples=243 却一条数组都没有的假账
        speed.samples = speed.rows.length
        // 老格式（两条平行数组）由 rows 派生，score.js 与前端的老路径照旧能读
        speed.ttftMs = speed.rows.map((sample) => sample.ttftMs)
        speed.tps = speed.rows.map((sample) => sample.tps).filter((value) => value !== null)
      }
      if (delta.kinds) {
        if (!row.kinds || typeof row.kinds !== 'object') row.kinds = {}
        for (const [kind, count] of Object.entries(delta.kinds)) {
          if (!count) continue
          const current = row.kinds[kind] || { n: 0, lastAt: null }
          current.n += count
          current.lastAt = atIso
          row.kinds[kind] = current
        }
      }
      db.traffic[offerId] = row
    }
    return db.traffic
  })
}

// ------------------------------------------------------------ 路由决策日志

/**
 * 批量写决策日志。
 *
 * 每个网关请求都单独 mutate 一次的话，等于每请求把 1MB 的 db.json 读一遍再整份重写，
 * 高峰期写放大非常吓人。调用方（server.js）攒几秒再一起写，语义不变。
 */
export async function recordRoutingBatch(entries = []) {
  if (!entries.length) return []
  return mutate((db) => {
    if (!Array.isArray(db.routing)) db.routing = []
    const records = entries.map((entry) => ({ id: newId('g'), ts: nowIso(), ...entry }))
    db.routing.push(...records)
    if (db.routing.length > 500) db.routing = db.routing.slice(-500)
    return records
  })
}

export async function listRouting(limit = 50) {
  const db = await readDb()
  return (db.routing || []).slice(-limit).reverse()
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
export async function refreshSiteUnitPrice(providerId, options = {}) {
  const db = await readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) return null
  const prefetched = Number(options.value)
  let unitPrice = Number.isFinite(prefetched) && prefetched > 0 ? prefetched : null
  if (!unitPrice) {
    unitPrice = await providers
      .fetchSiteUnitPrice({ baseUrl: authBaseOf(provider), timeoutMs: 5000 })
      .catch(() => null)
  }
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

/**
 * 令牌策略（界面、续期、调度共用的展示口径）：
 *   access-token  新版 new-api 的站内访问令牌（manual）——不需要登录和续期
 *   auto-renew    有 refresh/login 可自动续期
 *   long-lived    官方长期令牌
 *   manual        其他手动令牌
 *   none          没有令牌
 */
export function tokenPolicyOf(p) {
  if (!p) return 'none'
  const hasToken = Boolean(p.adminToken || p.hasAdminToken)
  if (!hasToken) return 'none'
  if (p.kind === 'new-api' && p.adminTokenSource === 'manual') return 'access-token'
  if (p.adminTokenSource === 'long-lived') return 'long-lived'
  if (renewModeOf(p)) return 'auto-renew'
  return 'manual'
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
          kind: provider.kind,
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
          const detail = String(error.message || error).slice(0, 120)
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
      kind: provider.kind,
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
    tokenPolicy: tokenPolicyOf(p),
    accessTokenCheck: p.accessTokenCheck || null,
    // 长期验证分档：探测结果优先（有证据就用证据），否则按存量字段推导
    longTerm: (() => {
      const policy = tokenPolicyOf(p)
      const staticToken = policy === 'access-token'
      // 站内访问令牌不靠续期活着：直接给「无需续期」的绿色结论，不判根因/动作
      if (staticToken) {
        return {
          tier: 'auto',
          reason: '站内访问令牌，无需续期',
          tier4: 'silent',
          reason4: '站内访问令牌，无需续期',
          rootCause: null,
          action: null,
          note: null,
        }
      }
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

