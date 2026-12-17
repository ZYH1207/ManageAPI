/**
 * 出站请求层：从站点拉模型列表、尽力探测余额。
 *
 * 刻意保守：余额接口各家实现不一（one-api 要系统令牌，new-api 又不同），
 * 拉不到就如实返回原因，绝不猜一个数字填进台账。
 */
import { fetchModelPlaza, flattenPlaza } from './model-plaza.js'
import { readVendorBalance } from '../fault/balance.js'
import { fetchNewApiPricing } from '../pricing/newapi-pricing.js'
import { normalizeGroup } from '../store/store.js'

function describeHttpError(status, bodyText) {
  const snippet = String(bodyText || '').slice(0, 180).replace(/\s+/g, ' ').trim()
  if (status === 401 || status === 403) return `Key 无效或无权限（HTTP ${status}）${snippet ? `：${snippet}` : ''}`
  if (status === 404) return `接口不存在（HTTP 404），检查地址是否该带 /v1`
  if (status === 429) return `被限流（HTTP 429）`
  if (status >= 500) return `站点异常（HTTP ${status}）${snippet ? `：${snippet}` : ''}`
  return `请求失败（HTTP ${status}）${snippet ? `：${snippet}` : ''}`
}

// 浏览器级 UA：很多站按「像不像浏览器」决定要不要人机验证。
// 用户在浏览器里登录没有验证码、程序登录却被拦，最常见的就是这条判定。
const BROWSER_UA = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'

/**
 * 登录/刷新这类「人」的请求要带的浏览器化请求头。
 *
 * 只带 UA / Accept / Accept-Language / Origin / Referer，**绝不伪造 cookie 或 token**。
 * 站点若真强制 ALTCHA，这些头也过不去——那时如实报验证码，不假装成功。
 *
 * @param {string} origin 站点 origin（如 https://api.example.com）
 * @param {boolean} [enabled] settings.loginBrowserHeaders，默认 true
 */
export function browserLikeHeaders(origin, enabled = true) {
  if (enabled === false) return {}
  let base = ''
  try { base = new URL(origin).origin } catch { base = '' }
  return {
    'User-Agent': BROWSER_UA,
    Accept: 'application/json, text/plain, */*',
    'Accept-Language': 'zh-CN,zh;q=0.9,en;q=0.8',
    ...(base ? { Origin: base, Referer: `${base}/` } : {}),
  }
}

async function requestJson(url, { apiKey, timeoutMs = 15000, headers = {}, method = 'GET', body, extraHeaders = {} } = {}) {
  let response
  try {
    response = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        ...headers,
        ...extraHeaders,
      },
      body: body === undefined ? undefined : String(body),
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new Error(`请求超时（${timeoutMs}ms）：${url}`)
    const cause = error?.cause?.code || error?.code || error?.message || 'unknown'
    throw new Error(`连接失败（${cause}）：${url}`)
  }
  const text = await response.text()
  if (!response.ok) {
    const error = new Error(describeHttpError(response.status, text))
    // 调用方要区分「令牌失效」和「网络/结构问题」，所以把状态码挂到错误上
    error.status = response.status
    throw error
  }
  try {
    return JSON.parse(text)
  } catch {
    // 返回 HTML 几乎只有一个原因：地址填成了后台网页（/dashboard 之类），
    // 而不是 API。原话只给用户一串 <!doctype html>，他无从下手——直接说清怎么改。
    if (/^\s*</.test(text)) {
      throw new Error(
        `站点地址填错了：这个地址返回的是网页（HTML），不是 API。` +
          `请把「API 端点」写成 网站地址 + 路径（多数中转站是 https://你的域名/v1）。当前请求：${url}`,
      )
    }
    throw new Error(`返回的不是 JSON：${text.slice(0, 120)}`)
  }
}

/**
 * 从 baseUrl 里取「协议 + 主机」。
 *
 * 协议必须跟着用户填的走：自建/内网站点多半是纯 http（常带端口），硬拼 https 连都连不上。
 * 之前这几处都写死了 https，导致这类站的「识别分组」「令牌列表」「余额」全部失败。
 */
function originOf(baseUrl, { stripApiPrefix = false } = {}) {
  const match = String(baseUrl || '').match(/^(https?):\/\/([^/]+)/i)
  if (!match) return ''
  const host = stripApiPrefix ? match[2].replace(/^api\./i, '') : match[2]
  return `${match[1].toLowerCase()}://${host}`
}

/** 同一站点可能有 api. 前缀，两种主机都值得试一次（去重、保持顺序） */
function originCandidates(baseUrl, { stripApiPrefix = true } = {}) {
  const list = [originOf(baseUrl), stripApiPrefix ? originOf(baseUrl, { stripApiPrefix: true }) : '']
  return [...new Set(list.filter(Boolean))]
}

/**
 * 站点 `/v1/models` 里「模型能力」字段的映射表。
 *
 * 中转站的返回形态五花八门（one-api / new-api / sub2api / 各家魔改），同一个
 * 东西的键名能有好几种。这里**只认下面这些明确写出的来源**，不按名字猜语义：
 *
 *   上下文窗口 ← context_length / context_window / max_context_length / max_input_tokens
 *   最大输出   ← max_output_tokens / max_tokens
 *   图片能力   ← input_modalities / modalities（数组含 image）
 *                architecture.input_modalities（数组含 image）
 *                supports_vision === true
 *
 * 取不到的字段就是「不知道」，**绝不填默认值**：写个假数字比留空更糟
 * （客户端会照着它发超长请求，打上游 400）。值必须是正整数才算数。
 *
 * @param {any} item 站点返回里的一个模型对象
 * @returns {{contextWindow?:number, maxTokens?:number, inputModalities?:string[], source?:string}}
 */
export function extractModelFacts(item) {
  const facts = {}
  const sources = []
  if (!item || typeof item !== 'object') return facts
  const posInt = (v) => {
    const n = Number(v)
    return Number.isInteger(n) && n > 0 ? n : null
  }
  const pick = (obj, keys) => {
    for (const k of keys) {
      if (obj && obj[k] !== undefined && obj[k] !== null && obj[k] !== '') return obj[k]
    }
    return undefined
  }
  // 上下文窗口
  const ctx = posInt(pick(item, ['context_length', 'context_window', 'max_context_length', 'max_input_tokens']))
  if (ctx !== null) { facts.contextWindow = ctx; sources.push('context') }
  // 最大输出
  const maxOut = posInt(pick(item, ['max_output_tokens', 'max_tokens']))
  if (maxOut !== null) { facts.maxTokens = maxOut; sources.push('maxTokens') }
  // 图片能力：三种写法，任一明确含 image 即为「支持图片」
  const modalityList = (v) => (Array.isArray(v) ? v.map((x) => String(x).toLowerCase()) : null)
  const archInput = item.architecture && typeof item.architecture === 'object' ? item.architecture.input_modalities : undefined
  const lists = [modalityList(item.input_modalities), modalityList(item.modalities), modalityList(archInput)].filter(Boolean)
  const supportsVision = item.supports_vision === true
  if (supportsVision || lists.some((l) => l.includes('image'))) {
    facts.inputModalities = ['text', 'image']
    sources.push('vision')
  } else if (lists.length > 0) {
    // 明确给了模态列表但都不含 image —— 这是「明确不支持」，记为否定事实
    facts.inputModalities = ['text']
    sources.push('vision:negative')
  }
  if (sources.length > 0) facts.source = sources.join('+')
  return facts
}

/** 兼容几种常见返回形态，抽出模型 id 列表。 */
function extractModelIds(payload) {
  const list = Array.isArray(payload) ? payload : payload?.data || payload?.models || []
  const ids = []
  for (const item of list) {
    if (typeof item === 'string') ids.push(item)
    else if (item && typeof item === 'object') {
      const id = item.id || item.model || item.name
      if (id) ids.push(String(id))
    }
  }
  return [...new Set(ids)].sort((a, b) => a.localeCompare(b))
}

/**
 * 抽出「模型 id + 能力事实」的完整清单（供元数据层落库）。
 * @returns {Array<{id:string, contextWindow?:number, maxTokens?:number, inputModalities?:string[], source?:string}>}
 */
export function extractModelEntries(payload) {
  const list = Array.isArray(payload) ? payload : payload?.data || payload?.models || []
  const byId = new Map()
  for (const item of list) {
    let id = null
    let facts = {}
    if (typeof item === 'string') id = item
    else if (item && typeof item === 'object') {
      id = item.id || item.model || item.name
      facts = extractModelFacts(item)
    }
    if (!id) continue
    id = String(id)
    if (byId.has(id)) continue
    byId.set(id, { id, ...facts })
  }
  return [...byId.values()]
}

/**
 * 拉取模型列表。成功即代表这条 Key 到该站是通的。
 * @returns {{models:string[], entries:Array, raw:number, elapsedMs:number}}
 */
export async function listModels({ baseUrl, apiKey, timeoutMs = 15000 }) {
  const url = `${String(baseUrl).replace(/\/+$/, '')}/models`
  const started = Date.now()
  const payload = await requestJson(url, { apiKey, timeoutMs })
  const models = extractModelIds(payload)
  if (models.length === 0) {
    throw new Error('接口通了但没有返回任何模型，可能是该站未开放 /v1/models')
  }
  // entries 带上能拿到的能力事实，供 callers 落库到 provider.modelMeta；
  // models（纯 id 列表）保持原样，旧的去重/同步逻辑不用改。
  const entries = extractModelEntries(payload)
  return { models, entries, raw: models.length, elapsedMs: Date.now() - started }
}

/**
 * 探测站点系别（只读，不改任何数据）。判定依据（见 README 路线图「站点登录态」）：
 *   GET /api/status  有 quota_per_unit / chat_link / announcements → one-api 系
 *                    且 data.version 有值，或 GET /api/pricing 也通  → new-api
 *   GET /api/v1/settings/public 或 /api/v1/groups/available 通       → sub2api
 *   都不通                                                            → unknown
 *
 * 探测失败（网络/超时）与「确定没有」都返回 unknown——调用方不阻断保存。
 *
 * @returns {Promise<{kind:'one-api'|'new-api'|'sub2api'|'unknown', evidence:string}>}
 */
export async function detectProviderKind({ baseUrl, timeoutMs = 5000, adminToken = '' } = {}) {
  const origins = originCandidates(baseUrl)
  let sawStatus = false
  let statusHint = ''

  // 识别请求带上 adminToken / API Key：部分站的系别特征接口需要登录才可达
  // （匿名探测返回 401/403 时带令牌重试往往就通了），不带就只能靠匿名可达的特征
  const authHeaders = {}
  if (adminToken) authHeaders.Authorization = `Bearer ${adminToken}`

  for (const origin of origins) {
    // ---- one-api / new-api 系：/api/status 是公共接口
    try {
      const payload = await requestJson(`${origin}/api/status`, { timeoutMs, apiKey: adminToken })
      const data = payload?.data ?? payload
      const hints = ['quota_per_unit', 'chat_link', 'announcements', 'version', 'start_time']
      const hit = hints.filter((k) => data && data[k] !== undefined)
      if (hit.length > 0) {
        sawStatus = true
        // new-api 在 status 里带 version；没有 version 但 /api/pricing 通也是 new-api
        if (data.version) {
          return { kind: 'new-api', evidence: `/api/status 带 version=${String(data.version).slice(0, 40)}` }
        }
        statusHint = `status 命中 ${hit.join(',')}`
        try {
          await requestJson(`${origin}/api/pricing`, { timeoutMs, apiKey: adminToken })
          return { kind: 'new-api', evidence: `${statusHint}；/api/pricing 通（new-api 特有）` }
        } catch {
          return { kind: 'one-api', evidence: statusHint }
        }
      }
    } catch {
      /* 下一个 origin / 下一类探测 */
    }

    // ---- Sub2API：/api/v1/settings/public 或 /api/v1/groups/available。
    // groups/available 常要求登录，带令牌能识别出匿名探测不出的站
    for (const path of ['/api/v1/settings/public', '/api/v1/groups/available']) {
      try {
        await requestJson(`${origin}${path}`, { timeoutMs, apiKey: adminToken })
        return { kind: 'sub2api', evidence: `${path} 通（Sub2API 专用）` }
      } catch {
        /* 下一个 */
      }
    }
  }

  return {
    kind: 'unknown',
    evidence: sawStatus ? `status 可达但无系别特征（${statusHint || '空'}）` : '各系特征接口均不可达',
  }
}

/**
 * 只读探测站点「登录要不要验证码」——新站导入后靠它自动判四档，
 * 不再只靠已知站名回填（名字匹配只是老站兜底）。
 *
 * 口径：
 *   sub2api      GET /api/v1/settings/public
 *   one-api/新API GET /api/settings
 *   turnstile_enabled=true                     → turnstile（后台静默，蓝）
 *   aliyun_captcha_enabled / tencent_* = true  → image（需人工辅助，黄）
 *   端点通、JSON 里没有任何验证码字段          → none（完全自动，绿）
 *   端点不存在 / 超时 / 非 JSON / 被拒          → null（不猜，留空等用户标注）
 *
 * 只读、短超时、绝不写库、绝不触发登录。
 */
export async function probeCaptchaKind({ baseUrl, siteUrl, apiBase, adminToken = '', timeoutMs = 4000 } = {}) {
  const origins = []
  for (const value of [apiBase, baseUrl, siteUrl]) {
    for (const origin of originCandidates(value || '')) origins.push(origin)
  }
  const uniqueOrigins = [...new Set(origins.filter(Boolean))]
  const paths = ['/api/v1/settings/public', '/api/settings']
  const truthy = (v) => v === true || v === 1 || v === 'true' || v === '1'
  const turnstileKeys = ['turnstile_enabled', 'cf_turnstile_enabled', 'enable_turnstile']
  const imageKeys = ['aliyun_captcha_enabled', 'tencent_captcha_enabled', 'captcha_enabled', 'image_captcha_enabled', 'enable_captcha']

  for (const origin of uniqueOrigins) {
    for (const path of paths) {
      let data
      try {
        const payload = await requestJson(`${origin}${path}`, { timeoutMs, apiKey: adminToken })
        data = payload?.data ?? payload
      } catch {
        continue // 404 / 超时 / 非 JSON / 401：试下一个，不猜
      }
      if (!data || typeof data !== 'object') continue
      const scopes = [data]
      if (data.captcha && typeof data.captcha === 'object') scopes.push(data.captcha)
      const has = (keys) => scopes.some((scope) => keys.some((k) => truthy(scope[k])))
      if (has(turnstileKeys)) return 'turnstile'
      if (has(imageKeys)) return 'image'
      return 'none' // 端点通、是 JSON、没有验证码字段：明确「不需要验证码」
    }
  }
  return null
}

/**
 * 读站点的「充值汇率」：1 个站内额度单位 = 多少人民币。读不到返回 null。
 *
 * 为什么需要它：中转站按「额度单位」记账（1 单位 = 500000 quota），但 1 单位卖多少
 * 人民币各家不同——绝大多数 1:1（充 ¥1 到账 1 单位），也有一批按官方美元价收
 * ¥7 / ¥7.3（1 单位 = ¥7）。格子API（api.geziapi.com）就是后者：实测充值 ¥7
 * 到账 quota=500000（= 1 单位），站点自己也按 ¥7 显示余额。
 *
 * 只看 /api/status 的两个字段，不猜：
 *   price             充值价格（元/美元）——就是「1 单位额度卖多少人民币」
 *   usd_exchange_rate 前端显示汇率，正常站与 price 相同
 * 两者都没有或都是 0 就返回 null（调用方保持现状，不瞎填）。
 *
 * @returns {Promise<number|null>}
 */
export async function fetchSiteUnitPrice({ baseUrl, adminToken = '', timeoutMs = 5000 } = {}) {
  for (const origin of originCandidates(baseUrl)) {
    try {
      const payload = await requestJson(`${origin}/api/status`, { timeoutMs, apiKey: adminToken })
      const d = payload?.data ?? payload
      const price = Number(d?.price)
      const rate = Number(d?.usd_exchange_rate)
      const value = Number.isFinite(price) && price > 0 ? price : Number.isFinite(rate) && rate > 0 ? rate : null
      if (value) return value
    } catch {
      /* 下一个 origin */
    }
  }
  return null
}

/**
 * 尽力读取余额。读不到是常态，返回原因供界面提示，不抛错。
 *
 * 现实情况：one-api / new-api 的 /api/user/self 需要「用户访问令牌」（登录后
 * 在设置里生成），不是 sk- key；不少站直接关了这些接口；自建网关更是只有 /v1/*。
 * 所以失败时给出可执行的建议，而不是一个技术错误码。
 *
 * kind 已知的站走确定性单路径（不再把另一个系的端点白试一遍）；
 * unknown / 缺省保留双路径盲试探（判定失败的兜底，不劣于现状）。
 *
 * @returns {{ok:boolean, remaining?:number, currency?:string, reason?:string}}
 */
export async function tryBalance({ baseUrl, apiKey, adminToken, userId, kind, timeoutMs = 10000 }) {
  // 模型厂商有专用余额接口，先试它——这类接口不认 one-api 的 /api/user/self
  const vendor = await readVendorBalance({ baseUrl, apiKey, timeoutMs, requestJson })
  if (vendor) return vendor

  const origins = originCandidates(baseUrl)

  // 有管理令牌时优先走账户接口：Sub2API 用 /api/v1/user/profile，one-api 系用 /api/user/self
  if (adminToken) {
    let lastError = null
    // 单独记鉴权失败：多 origin 轮询时「A 域名 401 + B 域名 404」的最后错误是 404，
    // 只看 lastError 会把令牌失效漏掉——令牌永远不标红
    let authError = null
    // 系别已知的站只走自己的路径（/api/v1/user/profile 是 Sub2API 专用，
    // /api/user/self 是 one-api/new-api 系）；unknown 保留双路径盲试探
    const adminPaths =
      kind === 'sub2api'
        ? ['/api/v1/user/profile']
        : kind === 'one-api' || kind === 'new-api'
          ? ['/api/user/self']
          : ['/api/v1/user/profile', '/api/user/self']
    for (const origin of origins) {
      for (const path of adminPaths) {
        try {
          const payload = await requestJson(`${origin}${path}`, { apiKey: adminToken, timeoutMs,
            headers: userId && path === '/api/user/self' ? { 'New-Api-User': String(userId) } : {} })
          const data = payload?.data ?? payload
          // Sub2API 这类直接给货币值；这类中转站几乎都按美元计价，
          // 只有明确写了 currency 才当人民币
          const money = data?.balance ?? data?.credits
          if (typeof money === 'number') {
            // 赠金是另一个口袋：/api/v1/user/profile 只给本金 balance，
            // 「赠送额度」在 /api/v1/rewards/overview 里。以前只看 profile，
            // 「本金 0 + 赠金 2」的站被读成 0——卡片一片红、低于阈值告警也说反话
            const gift = await fetchGiftBalance({
              baseUrl,
              adminToken,
              timeoutMs: Math.min(timeoutMs, 5000),
            })
            return {
              ok: true,
              // 可用 = 本金 + 赠金可用。赠金只能按站点规则抵扣（还有有效期），
              // 但它确实能花；漏掉会让「余额够不够」的判断整体偏保守到失真
              remaining: gift ? Math.round((money + gift.amount) * 1e6) / 1e6 : money,
              // 本金单独留一份：卡片要能写清「余额 $2.00（其中赠金 $2.00）」
              principal: money,
              giftBalance: gift?.amount ?? null,
              giftExpiry: gift?.expiry ?? null,
              currency: String(data?.currency || '').toUpperCase() === 'CNY' ? 'CNY' : 'USD',
              via: 'admin-token',
            }
          }
          // one-api / new-api 的 quota 是内部计费单位（1/500000 美元），不是钱
          const quota = data?.quota ?? data?.remain_quota ?? data?.remaining
          if (typeof quota === 'number') {
            return {
              ok: true,
              remaining: Math.round((quota / 500000) * 100) / 100,
              currency: 'USD',
              via: 'admin-token-quota',
            }
          }
          return {
            ok: false,
            reason: `管理接口通了，但没认出余额字段。返回片段：${JSON.stringify(data).slice(0, 140)}`,
          }
        } catch (error) {
          lastError = error
          if (/HTTP (401|403)/.test(String(error?.message || ''))) authError = error
        }
      }
    }
    if (authError) {
      return { ok: false, reason: '管理令牌已失效（401），请重新从浏览器复制一个，或手动填余额。' }
    }
  }

  // 回落到 sk- key 的老路
  const origin = String(baseUrl).replace(/\/v\d+\/?$/i, '').replace(/\/+$/, '')
  const candidates = [`${origin}/api/user/self`, `${origin}/api/user/dashboard`]
  let lastError = null

  for (const url of candidates) {
    try {
      const payload = await requestJson(url, { apiKey, timeoutMs })
      const data = payload?.data ?? payload
      const remaining = data?.quota ?? data?.balance ?? data?.remain_quota
      if (typeof remaining === 'number') {
        // one-api 的 quota 单位是 1/500000 美元，换算成美元更直观
        const isQuota = data?.quota !== undefined
        return {
          ok: true,
          remaining: isQuota ? Math.round((remaining / 500000) * 100) / 100 : remaining,
          // 裸 balance 字段多半是美元余额；只有站点显式声明 CNY 才算人民币
          currency: isQuota || String(data?.currency || '').toUpperCase() !== 'CNY' ? 'USD' : 'CNY',
        }
      }
      return { ok: false, reason: '接口能访问，但返回里没有可识别的余额字段（quota / balance）' }
    } catch (error) {
      lastError = error
    }
  }

  const message = lastError?.message || ''
  if (message.includes('404')) {
    return {
      ok: false,
      reason:
        '该站没有对 API Key 开放余额接口（返回 404）。可以在 Key 那行点「令牌」填一个后台登录令牌，或者直接手动填余额。',
    }
  }
  if (message.includes('401') || message.includes('403')) {
    return {
      ok: false,
      reason: '余额接口需要「用户访问令牌」，不是 sk- key。点 Key 那行的「令牌」填一个，或者手动填余额。',
    }
  }
  return { ok: false, reason: `余额接口不可用：${message || '未知原因'}。可手动填余额。` }
}

/**
 * 读「赠送额度」（Sub2API 的赠金）。
 *
 * 和余额不是一个口袋：`/api/v1/user/profile` 只给本金 balance，赠金在
 * `/api/v1/rewards/overview`：gift_available_balance（可用）、gift_balance（账面）、
 * nearest_expiry（最近一笔到期）、consumption_multiplier（赠金自己的消耗倍率）。
 *
 * 读不到就当没有（返回 null）：这条是加分项，不能让它把余额读取拖挂——
 * 老站点没这个接口、令牌只开了部分权限，都只是「没有赠金」，不是余额失败。
 *
 * @returns {Promise<{amount:number, expiry:string|null, multiplier:number|null}|null>}
 */
export async function fetchGiftBalance({ baseUrl, adminToken, timeoutMs = 5000 }) {
  if (!adminToken) return null
  const origin = originOf(baseUrl, { stripApiPrefix: true })
  if (!origin) return null
  try {
    const payload = await requestJson(`${origin}/api/v1/rewards/overview`, {
      apiKey: adminToken,
      timeoutMs,
    })
    const data = payload?.data ?? payload
    // 优先「可用」：账面余额里可能还压着冻结或已过期未清理的部分
    const amount = Number(data?.gift_available_balance ?? data?.gift_balance)
    if (!Number.isFinite(amount) || amount <= 0) return null
    const multiplier = Number(data?.consumption_multiplier)
    return {
      amount: Math.round(amount * 1e6) / 1e6,
      expiry: data?.nearest_expiry || null,
      multiplier: Number.isFinite(multiplier) ? multiplier : null,
    }
  } catch {
    // 401 / 404 / 超时都只意味着「这个站没有可读的赠金」，不影响本金余额
    return null
  }
}

/**
 * 多把 Key 依次试余额，任何一把成功即返回；全失败时返回最后一次的结果。
 * 背景：用户常常在旧 Key 过期后又加新的，「只试第一把」会让余额永远失败，
 * 而模型同步（sync 路由）早就改成所有 Key 都试了，两边口径应当一致。
 * 管理令牌失效时换 Key 也救不了，直接短路返回。
 */
export async function tryBalanceWithKeys({ baseUrl, apiKeys = [], adminToken, userId, kind, timeoutMs = 10000 }) {
  const keys = apiKeys.filter(Boolean)
  if (keys.length === 0) return tryBalance({ baseUrl, apiKey: '', adminToken, userId, kind, timeoutMs })
  let last = null
  for (const apiKey of keys) {
    const result = await tryBalance({ baseUrl, apiKey, adminToken, userId, kind, timeoutMs })
    if (result.ok) return result
    last = result
    if (adminToken && String(result.reason || '').includes('管理令牌已失效')) return result
  }
  return last
}

/**
 * 拉取「可用渠道」列表（Sub2API 的 /api/v1/channels/available）。
 *
 * 结构是三层嵌套，分组藏在第二层：
 *   data[] → { name(渠道名), platforms[] → { groups[], supported_models[] } }
 * 每个 group 有 rate_multiplier（倍率），每个 model 有 pricing（原价）。
 *
 * 这个接口比模型广场更通用——不需要站开启广场，有登录令牌就能读。
 *
 * 返回三份数据，粒度依次变细（和模型广场的 groups / models / byGroup 同构）：
 *   groups   每个分组一条（名字 + 倍率）
 *   models   每个模型一条（全站原价，不知道分组）
 *   byGroup  每个「分组 × 模型」一条（原价 + 该分组倍率下的按次价）
 *
 * byGroup 是必须的：同一个渠道下的模型由该渠道的每个分组都能调，「这个分组到底
 * 有哪些模型」只有渠道结构知道。以前只返回前两份，于是分组页只能把全站模型数
 * 当成每个分组的模型数（22 个分组全显示 37 个模型），用户看不出 GM1 里究竟是
 * 哪几个模型，也就没法判断该选哪个分组。
 *
 * @returns {Promise<{groups:Array, models:Array, byGroup:Array, raw:any}>}
 */
/**
 * 拉渠道监控（Sub2API 的 /api/v1/channel-monitors）。
 *
 * 返回每条渠道的当前状态、7 天可用率、延迟、缓存命中率、平均输出速度
 * 与最近 60 次探测时间线——和站点后台「渠道状态」页同一份数据。
 * 令牌失效/接口不存在由调用方区分（error.status）。
 */
export async function fetchChannelMonitors({ baseUrl, adminToken, timeoutMs = 15000 }) {
  const origin = originOf(baseUrl, { stripApiPrefix: true })
  if (!origin) throw new Error(`站点地址无法解析：${baseUrl}`)
  const payload = await requestJson(`${origin}/api/v1/channel-monitors`, {
    apiKey: adminToken,
    timeoutMs,
  })
  const items = Array.isArray(payload?.data?.items)
    ? payload.data.items
    : Array.isArray(payload?.data)
      ? payload.data
      : []
  return items
}

/**
 * 拉渠道质量的公开静态快照（部分站点，如 Rapid 的
 * /custom-spa/channel-status-bot.json）。
 *
 * 这些站点的 /api/v1/channel-monitors 只给基础探测字段，缓存命中率、
 * 首字、真实可用率放在前端额外拿的公开快照里。没这个文件的站点（返回 404
 * 或 HTML）不是错误——直接返回 null，调用方继续用基础监控数据。
 *
 * 与站点前端同一口径：只接受带 channels 数组的 JSON，并保留 generated_at
 * 供调用方判断这份快照是否够新。
 */
export async function fetchChannelMetricSnapshot({ baseUrl, timeoutMs = 5000 } = {}) {
  for (const origin of originCandidates(baseUrl)) {
    try {
      const payload = await requestJson(`${origin}/custom-spa/channel-status-bot.json`, {
        timeoutMs,
        headers: { 'Cache-Control': 'no-store' },
      })
      if (Array.isArray(payload?.channels)) return payload
    } catch {
      /* 站点没有这个快照：静默忽略，别影响基础监控 */
    }
  }
  return null
}

/**
 * 拉新版渠道监控矩阵（/api/v1/channel-monitor-v2/matrix）。
 *
 * 实测 yyds 这类站点把基础 /channel-monitors 返回空数组，真实数据在
 * V3 页面的 matrix 接口里：按平台×分组给可用率、缓存率、首字 P50、
 * 输出 TPS P50。参数与站点前端一致：group_by=platform_group、
 * include_last_known=true，range 支持 90m / 24h / 7d / 30d。
 */
export async function fetchChannelMonitorMatrix({
  baseUrl,
  adminToken,
  range = '7d',
  timeoutMs = 15000,
}) {
  const origin = originOf(baseUrl, { stripApiPrefix: true })
  if (!origin) throw new Error(`站点地址无法解析：${baseUrl}`)
  const query = new URLSearchParams({
    group_by: 'platform_group',
    include_last_known: 'true',
    range: String(range || '7d'),
  })
  const payload = await requestJson(`${origin}/api/v1/channel-monitor-v2/matrix?${query.toString()}`, {
    apiKey: adminToken,
    timeoutMs,
  })
  const data = payload?.data || {}
  const items = Array.isArray(data.items) ? data.items : []
  return { items, coverage: data.coverage || null }
}

export async function fetchAvailableChannels({ baseUrl, adminToken, timeoutMs = 10000 }) {
  const origin = originOf(baseUrl, { stripApiPrefix: true })
  if (!origin) throw new Error(`站点地址无法解析：${baseUrl}`)
  const payload = await requestJson(`${origin}/api/v1/channels/available`, {
    apiKey: adminToken,
    timeoutMs,
  })

  const channels = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : []

  // 站方给的是「每 token 单价」，界面用「每百万 token」，乘 1e6。
  // 0.8e-6 * 1e6 在浮点下是 0.7999999999999999，所以统一收敛到 6 位。
  const perM = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 1e6 * 1e6) / 1e6)
  const round3 = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 1000) / 1000)
  const billingModeOf = (p) =>
    p.billing_mode === 'per_request' || p.billing_mode === 'image' ? p.billing_mode : 'token'
  // 按次价：优先顶层；分档价（intervals）里带 per_request_price 的取第一档（与广场同规则）
  const callBaseOf = (p) => {
    const tier = (Array.isArray(p.intervals) ? p.intervals : []).find(
      (row) => row && row.per_request_price !== null && row.per_request_price !== undefined,
    )?.per_request_price
    return p.per_request_price ?? tier ?? null
  }

  const groups = []
  const models = []
  const byGroup = []
  for (const channel of channels) {
    if (!channel || typeof channel !== 'object') continue
    for (const platform of channel.platforms || []) {
      // 这个渠道的分组：渠道给出的模型由它们每一个都能调，所以「分组 × 模型」
      // 是笛卡尔积，不能按「模型属于哪个分组」去猜——同一个模型确实同时在多个分组里
      const platformGroups = (platform.groups || []).filter((group) => group?.name)
      for (const group of platformGroups) {
        groups.push({
          name: String(group.name),
          rate: group.rate_multiplier === null || group.rate_multiplier === undefined
            ? null
            : Number(group.rate_multiplier),
          peakEnabled: Boolean(group.peak_rate_enabled),
          peakRate: group.peak_rate_multiplier ? Number(group.peak_rate_multiplier) : null,
          platform: platform.platform || null,
          channel: channel.name || null,
        })
      }
      for (const model of platform.supported_models || []) {
        if (!model?.name) continue
        const p = model.pricing || {}
        const name = String(model.name)
        const billingMode = billingModeOf(p)
        models.push({
          name,
          platform: platform.platform || null,
          inPrice: perM(p.input_price),
          outPrice: perM(p.output_price),
          cacheReadPrice: perM(p.cache_read_price),
          // 按次/按张计费的模型不能当成按 token 的来比价；站点级这条没有分组倍率，
          // 所以 callPrice 留空（落价时会被 skip，而不是编一个数字出来）
          billingMode,
          callPrice: null,
        })
        for (const group of platformGroups) {
          const rate = Number(group.rate_multiplier)
          const multiplier = Number.isFinite(rate) && rate > 0 ? rate : 1
          const callBase = callBaseOf(p)
          byGroup.push({
            name,
            platform: platform.platform || null,
            channel: channel.name || null,
            group: String(group.name),
            rate: Number.isFinite(rate) ? rate : null,
            billingMode,
            // 原价（未乘分组倍率）：和广场同口径，倍率由 applySitePricing 统一乘
            inPrice: perM(p.input_price),
            outPrice: perM(p.output_price),
            cacheReadPrice: perM(p.cache_read_price),
            cacheWritePrice: perM(p.cache_write_price),
            // 按次/按张价是「每次多少元」，站点前端就是原价 × 分组倍率，必须同算法
            callPrice:
              callBase === null || !Number.isFinite(Number(callBase))
                ? null
                : round3(Number(callBase) * multiplier),
          })
        }
      }
    }
  }

  return { groups, models, byGroup, raw: payload }
}

/**
 * 拉站点公告。多数站点是公共接口，不需要登录：
 *   new-api / one-api 系  GET /api/status → announcements[]
 *   sub2api                GET /api/v1/announcements → [{ id, title, content, ... }]
 *
 * 读不到就当没有——公告是锦上添花，不该让整轮采集失败。
 *
 * @returns {Promise<Array<{sourceKey:string, title:string, content:string, publishedAt:string|null}>>}
 */
export async function fetchAnnouncements({ baseUrl, apiKey, adminToken, kind, timeoutMs = 8000 }) {
  const origins = originCandidates(baseUrl)
  const token = adminToken || apiKey
  const out = []
  const seen = new Set()
  // 系别已知的站只试自己的公告来源；unknown 双路都试
  const tryStatus = kind !== 'sub2api'
  const trySub2api = kind === 'sub2api' || kind === undefined || kind === null || kind === 'unknown'

  const push = (raw) => {
    if (!raw) return
    const title = String(raw.title || raw.subject || '').trim()
    const content = String(raw.content || raw.body || raw.text || raw.message || '').trim()
    if (!title && !content) return
    const publishedAt =
      raw.publishDate || raw.published_at || raw.starts_at || raw.created_at || raw.updated_at || null
    // 没有 id 的站点用「标题 + 发布时间」当幂等键——用下标会在列表变化时重复入库
    const key =
      raw.id !== undefined && raw.id !== null
        ? `id:${raw.id}`
        : `t:${title.slice(0, 60)}|${publishedAt ? new Date(publishedAt).toISOString() : ''}`
    if (seen.has(key)) return
    seen.add(key)
    out.push({
      sourceKey: key,
      title: title || content.slice(0, 60),
      content,
      publishedAt: publishedAt ? new Date(publishedAt).toISOString() : null,
    })
  }

  for (const origin of origins) {
    // 1) new-api / one-api 系：/api/status 里的 announcements 数组
    if (tryStatus) {
      try {
        const payload = await requestJson(`${origin}/api/status`, { apiKey: token, timeoutMs })
        const data = payload?.data ?? payload
        const list = Array.isArray(data) ? data : data?.announcements
        if (Array.isArray(list)) for (const item of list) push(item)
        if (out.length > 0) return out
      } catch {
        /* 试下一个接口 */
      }
    }

    // 2) sub2api：/api/v1/announcements
    if (trySub2api) {
      try {
        const payload = await requestJson(`${origin}/api/v1/announcements`, { apiKey: token, timeoutMs })
        const data = payload?.data ?? payload
        const list = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : []
        for (const item of list) push(item)
        if (out.length > 0) return out
      } catch {
        /* 试下一个主机 */
      }
    }
  }

  return out
}
/**
 * 取一页账单明细，供 core/ledger/site-ledger.js 的翻页器调用。
 *
 * 为什么单独暴露一个「单页」函数而不是在这里翻完：翻页策略（上限、page_size
 * 校验、什么时候算拉完）属于聚合层的知识，放在 core/ledger/site-ledger.js 一处；
 * 这里只负责「打一次接口，把 JSON 交回去」。
 *
 * @param {{baseUrl:string, adminToken:string, page?:number, pageSize?:number,
 *          day?:string|null, timeoutMs?:number}} input
 */
export async function fetchUsagePage({
  baseUrl,
  adminToken,
  page = 1,
  pageSize = 1000,
  day = null,
  timeoutMs = 20000,
}) {
  const origin = originOf(baseUrl, { stripApiPrefix: true })
  if (!origin) throw new Error(`站点地址无法解析：${baseUrl}`)
  const params = new URLSearchParams({ page: String(page), page_size: String(pageSize) })
  // 不传日期 = 站点返回全量（最新在前）；传了才按天过滤。
  // 两种写法实测都成立，但按天过滤能显著减少翻页数，有 day 就用。
  const d = String(day || '').slice(0, 10)
  if (/^\d{4}-\d{2}-\d{2}$/.test(d)) {
    params.set('start_date', d)
    params.set('end_date', d)
  }
  return requestJson(`${origin}/api/v1/usage?${params.toString()}`, { apiKey: adminToken, timeoutMs })
}

/**
 * 读站点分组表：group_id → { name, rate }。
 *
 * 账单明细里只有 group_id 数字，名字和倍率要从这里换。读不到不算失败——
 * 聚合层会把 group 留空，只是没法按分组名比对台账而已。
 *
 * @returns {Promise<Map<number, {id:number, name:string, rate:number|null}>>}
 */
export async function fetchGroupIndex({ baseUrl, adminToken, timeoutMs = 10000 }) {
  const origins = originCandidates(baseUrl)
  let payload = null
  let lastError = null
  let balanceUnit = ''
  for (const origin of origins) {
    try {
      const response = await fetch(`${origin}/api/v1/auth/me`, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${adminToken}` },
        signal: AbortSignal.timeout(timeoutMs),
      })
      balanceUnit = String(response.headers.get('x-subnexus-balance-unit') || '').trim()
      if (response.ok) await response.text().catch(() => '')
      // 这个站要求所有管理请求带上读到的金额单位，否则建 Key 会 409
      // BALANCE_UNIT_CHANGED；读不到就继续用旧行为，不硬塞空头。
      const headers = balanceUnit ? { 'X-Subnexus-Balance-Unit': balanceUnit } : {}
      payload = await requestJson(`${origin}/api/v1/groups/available`, {
        apiKey: adminToken,
        timeoutMs,
        headers,
      })
      if (payload) break
    } catch (error) {
      lastError = error
    }
  }
  if (!payload) throw lastError || new Error(`站点地址无法解析：${baseUrl}`)
  const list = Array.isArray(payload) ? payload : Array.isArray(payload?.data) ? payload.data : []
  const index = new Map()
  for (const g of list) {
    if (!g || g.id === undefined || g.id === null) continue
    index.set(Number(g.id), {
      id: Number(g.id),
      name: normalizeGroup(g.name),
      rate: typeof g.rate_multiplier === 'number' ? g.rate_multiplier : null,
    })
  }
  return index
}

/**
 * 读取站点是否处于单分组模式。
 *
 * Sub2API 的建 Key 请求在单分组模式里只认 `group_id`，多分组模式只认
 * `group_ids`。这里不靠 provider.kind 猜：同一系别的站后台配置也可能不同。
 * 建 Key 失败时接口原话会带 "Single-group mode uses group_id"，那才是权威线索。
 */
export async function fetchKeyRoutingMode({ baseUrl, adminToken, timeoutMs = 10000 }) {
  const origins = originCandidates(baseUrl)
  let payload = null
  let lastError = null
  for (const origin of origins) {
    try {
      payload = await requestJson(`${origin}/api/v1/keys`, { apiKey: adminToken, timeoutMs })
      break
    } catch (error) {
      lastError = error
    }
  }
  if (!payload) throw lastError || new Error(`站点地址无法解析：${baseUrl}`)
  const data = payload?.data ?? {}
  const mode = String(data.routing_mode || '').trim().toLowerCase()
  const items = Array.isArray(data.items) ? data.items : []
  const inferred = mode === 'multi' || mode === 'multiple' || items.some((k) => k && k.group_id !== undefined && k.group_id !== null)
    ? 'multi'
    : mode === 'single' || items.length === 0
      ? 'single'
      : 'unknown'
  return { mode, inferred, keyCount: items.length }
}

/**
 * 在站点后台创建一把 API Key，并把站点原文交回调用方落本地台账。
 *
 * 建完立刻落本地是本功能的底线：站点 Key 原文只在响应里出现一次，
 * 留在内存里等整批结束会丢。服务端按组串行写入，调用方只负责调度节奏。
 *
 * @returns {{id:string, key:string, groupId:number, name:string, balanceUnit:string}}
 */
export async function createProviderKey({
  baseUrl, adminToken, groupId, groupIds, name, timeoutMs = 10000, retry429 = 2,
  balanceUnit: explicitBalanceUnit = '',
}) {
  if (!adminToken) throw new Error('请先填站点管理令牌')
  const id = Number(groupId)
  if (!Number.isInteger(id) || id <= 0) throw new Error(`站点分组 id 无效：${groupId}`)
  const origins = originCandidates(baseUrl)
  let lastError = null
  for (const origin of origins) {
    // yyds / Sub2API 新版要求请求头带当前金额单位；不读就建 Key 会 409。
    // 每次建之前现读一次，避免站点改单位后还拿旧值硬发。
    let balanceUnit = String(explicitBalanceUnit || '').trim()
    if (!balanceUnit) {
      try {
        const response = await fetch(`${origin}/api/v1/auth/me`, {
          headers: { Accept: 'application/json', Authorization: `Bearer ${adminToken}` },
          signal: AbortSignal.timeout(timeoutMs),
        })
        balanceUnit = String(response.headers.get('x-subnexus-balance-unit') || '').trim()
        if (response.ok) await response.text().catch(() => '')
      } catch {
        // 老站没有这个头，继续按老协议建 Key
      }
    }
    const headers = balanceUnit ? { 'X-Subnexus-Balance-Unit': balanceUnit } : {}
    const body = {
      name: String(name || 'ManageAPI').trim().slice(0, 120) || 'ManageAPI',
      expires_at: null,
      quota: 0,
      ...(Array.isArray(groupIds) && groupIds.length > 0
        ? { group_ids: groupIds.map(Number).filter((n) => Number.isInteger(n) && n > 0) }
        : { group_id: id }),
    }
    for (let attempt = 0; attempt <= retry429; attempt += 1) {
      try {
        const payload = await requestJson(`${origin}/api/v1/keys`, {
          apiKey: adminToken,
          method: 'POST',
          timeoutMs,
          body: JSON.stringify(body),
          extraHeaders: headers,
        })
        const data = payload?.data ?? payload
        if (payload?.code !== undefined && payload.code !== 0) {
          throw new Error(String(payload.message || '站点拒绝创建 Key'))
        }
        if (!data?.key) throw new Error('站点返回的 Key 原文为空，无法导入')
        return {
          id: String(data.id ?? ''),
          key: String(data.key),
          groupId: Number(data.group_id ?? id),
          name: String(data.name || body.name),
        }
      } catch (error) {
        lastError = error
        // 并发创建最容易撞 429。只对这个状态码退避重试，其它错误立刻停，
        // 不把「令牌失效」「分组不存在」误当成限流去刷接口。
        const limited = error?.status === 429 || /429|限流|rate limit/i.test(String(error?.message || ''))
        if (!limited || attempt === retry429) break
        await new Promise((resolve) => setTimeout(resolve, 400 * 2 ** attempt))
      }
    }
  }
  throw lastError || new Error('站点拒绝创建 Key')
}

/** 删除站点后台令牌；只用于「建好但本地落库失败」的回滚，不供前端直接调用。 */
export async function deleteProviderKey({ baseUrl, adminToken, keyId, timeoutMs = 10000, balanceUnit: explicitBalanceUnit = '' }) {
  if (!adminToken || !keyId) return false
  const origins = originCandidates(baseUrl)
  let balanceUnit = String(explicitBalanceUnit || '').trim()
  if (!balanceUnit) {
    try {
      const response = await fetch(`${origins[0]}/api/v1/auth/me`, {
        headers: { Accept: 'application/json', Authorization: `Bearer ${adminToken}` },
        signal: AbortSignal.timeout(timeoutMs),
      })
      balanceUnit = String(response.headers.get('x-subnexus-balance-unit') || '').trim()
      if (response.ok) await response.text().catch(() => {})
    } catch {}
  }
  const headers = balanceUnit ? { 'X-Subnexus-Balance-Unit': balanceUnit } : {}
  for (const origin of origins) {
    try {
      await requestJson(`${origin}/api/v1/keys/${encodeURIComponent(String(keyId))}`, {
        apiKey: adminToken, method: 'DELETE', timeoutMs, extraHeaders: headers,
      })
      return true
    } catch {
      // 继续试另一个主机前缀
    }
  }
  return false
}

/**
 * 拉取站点自己的账单（按天）。
 *
 * 为什么必须读站点账单、而不是拿网关记录的 token 乘单价：
 *   - 上游有相当比例请求不返回 usage，网关只能记 0（实测约 26% 的 token 缺失）
 *   - 上游的 prompt_tokens_details.cached_tokens 不稳定（同一站同一天，
 *     有时报 553216、有时报 128），拿它做减法还原净值不可信
 * 站点账单是它自己算的账，不会错——「实际消费」就该用它。
 *
 * **必须翻页拉全**：单页上限 1000 条，而高峰期一天能到 995+ 条，只读第一页
 * 会静默少算（上游实测漏过 192 次 / $0.76）。分页上限兜底 20 页（2 万条），
 * 防止站点忽略 page 参数时死循环。
 *
 * @returns {Promise<{actualCost:number, totalCost:number, requests:number,
 *                    inputTokens:number, cacheReadTokens:number, outputTokens:number,
 *                    fetchedAt:string, truncated:boolean}>}
 */
export async function fetchSiteDailySpend({ baseUrl, adminToken, date, timeoutMs = 20000 }) {
  const origin = originOf(baseUrl, { stripApiPrefix: true })
  if (!origin) throw new Error(`站点地址无法解析：${baseUrl}`)
  const day = String(date || '').slice(0, 10)
  if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) throw new Error(`日期格式不对：${date}`)

  const PAGE_SIZE = 1000
  const MAX_PAGES = 20
  const items = []
  let truncated = false
  let seenTotal = null

  for (let page = 1; page <= MAX_PAGES; page += 1) {
    const url = `${origin}/api/v1/usage?start_date=${day}&end_date=${day}&page=${page}&page_size=${PAGE_SIZE}`
    const payload = await requestJson(url, { apiKey: adminToken, timeoutMs })
    const batch = payload?.data?.items
    if (!Array.isArray(batch)) throw new Error('站点返回里没有 usage 明细')
    if (seenTotal === null && Number.isFinite(Number(payload?.data?.total))) {
      seenTotal = Number(payload.data.total)
    }
    items.push(...batch)
    // 不足一页 = 已到末尾；或已取满站点声明的 total
    if (batch.length < PAGE_SIZE) break
    if (seenTotal !== null && items.length >= seenTotal) break
    if (page === MAX_PAGES) truncated = true
  }
  // 站点声明了总数却拿不够，也标成不完整，界面据此提示
  if (seenTotal !== null && items.length < seenTotal) truncated = true

  let actualCost = 0
  let totalCost = 0
  let inputTokens = 0
  let cacheReadTokens = 0
  let outputTokens = 0
  for (const item of items) {
    actualCost += Number(item.actual_cost) || 0
    totalCost += Number(item.total_cost) || 0
    inputTokens += Number(item.input_tokens) || 0
    cacheReadTokens += Number(item.cache_read_tokens) || 0
    outputTokens += Number(item.output_tokens) || 0
  }
  return {
    actualCost: Math.round(actualCost * 1e6) / 1e6,
    totalCost: Math.round(totalCost * 1e4) / 1e4,
    // 条数以实际拉到的明细为准：站点的 total 字段可能是「当前筛选下的总数」，
    // 翻页没拉全时两者不一致，用 items.length 才不会虚报
    requests: items.length,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    // 拉取时刻：当天账单还在增长，界面要标「截至 HH:mm」，否则会被当成实时值
    fetchedAt: new Date().toISOString(),
    truncated,
  }
}

export async function fetchSiteUsage({ baseUrl, adminToken, timeoutMs = 15000 }) {
  const origin = originOf(baseUrl, { stripApiPrefix: true })
  if (!origin) throw new Error(`站点地址无法解析：${baseUrl}`)
  const paths = ['/api/v1/usage/summary', '/api/v1/usage/stats', '/api/v1/user/profile']

  const results = {}
  for (const path of paths) {
    try {
      results[path] = await requestJson(`${origin}${path}`, { apiKey: adminToken, timeoutMs })
    } catch (error) {
      results[path] = { __error: error.message }
    }
  }
  return results
}

/**
 * 读站点的「令牌列表」——每把 Key 在后台属于哪个分组，站点自己最清楚。
 *
 * 两类站的接口不同，按优先级试：
 *   Sub2API   GET /api/v1/keys        → { data: { items: [{ key, name, group: { name, rate_multiplier } }] } }
 *   one-api   GET /api/token/?p=0...  → { data: { items: [{ key, name, group: '分组名' }] } }
 *
 * Sub2API 那条更好：它把 group 展开成对象，连倍率一起给了，
 * 所以连「模型广场」都不用读，站慢的时候也能用。
 *
 * @returns {Promise<{items:Array<{name,key,group,rate}>, raw:any, source:string}>}
 */
export async function fetchTokenList({ baseUrl, adminToken, userId, timeoutMs = 15000 }) {
  const origins = originCandidates(baseUrl)

  const attempts = [
    { path: '/api/v1/keys', source: 'sub2api' },
    // size 开到 1000： relay 用户在站上建上百个令牌很常见，默认页大小会漏
    { path: '/api/token/?p=0&size=1000', source: 'one-api' },
    { path: '/api/token?p=0&size=1000', source: 'one-api' },
  ]

  const tried = []
  // 401 比 404 重要得多：404 只说明「这个路径没有」，401 说明「令牌本身不行」。
  // 之前直接抛最后一个错误，导致令牌过期的站显示成「接口不存在」，指错了方向。
  let authError = null
  let shapeError = null
  let firstError = null

  for (const attempt of attempts) {
    for (const origin of origins) {
      const where = `${origin}${attempt.path}`
      try {
        const payload = await requestJson(where, { apiKey: adminToken, timeoutMs,
          headers: userId && attempt.source === 'one-api' ? { 'New-Api-User': String(userId) } : {} })
        const raw = pickTokenArray(payload)
        // 空列表是合法响应：站点把 Key 全删光了，批量建 Key 正是为这个场景做的。
        // 不能把 data.items=[] 当成「结构不认识」，否则用户永远没法重建。
        const recognized = Array.isArray(payload?.data?.items) || Array.isArray(payload?.data) ||
          Array.isArray(payload?.items) || Array.isArray(payload?.tokens) || Array.isArray(payload)
        if (raw.length === 0 && !recognized) {
          shapeError = `接口有响应但没认出列表结构：${JSON.stringify(payload).slice(0, 120)}`
          tried.push(`${where} 200（结构不认识）`)
          continue
        }
        // new-api 把令牌列表做了掩码（只回 CJLw**********GPFj）。掩码值导不进来，
        // 但**尾号还在**：用户已经手动贴过 Key 时，靠尾号就能把「这把 Key 属于哪个
        // 分组」认出来（见 matchTokenByTail）。所以这里不再整体报错。
        const maskedCount = raw.filter((t) => String(t?.key || '').includes('*')).length
        return {
          items: raw.map(normalizeToken),
          raw: payload,
          source: attempt.source,
          masked: maskedCount === raw.length,
          maskedCount,
        }
      } catch (error) {
        const message = error.message || String(error)
        tried.push(`${where} ${message}`)
        if (/HTTP 40[13]/.test(message)) authError = message
        else if (!firstError) firstError = message
      }
    }
  }

  if (authError) {
    throw new Error(
      '站点令牌已失效或无权限（401/403）。在站点卡片上点「令牌」，从浏览器重新复制一个再试。',
    )
  }
  if (shapeError) throw new Error(shapeError)
  throw new Error(
    `这个站没有暴露「令牌列表」接口，读不到每把 Key 属于哪个分组。改用「导入倍率」手动选即可。已试过：${tried.join('；')}`,
  )
}

/** 把两种结构统一成 { name, key, group, rate } */
function normalizeToken(token) {
  const g = token?.group
  const group = typeof g === 'string' ? g : String(g?.name || '')
  const rate = typeof g === 'object' && g ? Number(g.rate_multiplier) : NaN
  return {
    // 站点令牌 id：账单明细里的 api_key_id 就是它。**必须留着**——白名单只认
    // 「与我们 credential 关联的 token 的 id」，丢了 id 就没法把外部 key 挡在外面。
    id: token?.id !== undefined && token?.id !== null ? String(token.id) : (token?.key_id !== undefined && token?.key_id !== null ? String(token.key_id) : ''),
    name: String(token?.name || ''),
    key: String(token?.key || ''),
    group,
    rate: Number.isFinite(rate) ? rate : null,
  }
}

/**
 * 只从「与我们 credential 关联的站点令牌」里取 api_key_id 白名单。
 *
 * 为什么不能拿当天全部 api_key_id 当自家：真实案例 pojia 同账号还有别的客户端
 * （站点 839 次 vs 我们 337 条），首轮把全部 id 学进白名单就等于把外部消费固化进来。
 *
 * 匹配顺序：明文 Key 精确 → 明文尾号 → 掩码列表尾号（站点只回 `CJLw****GPFj` 时）。
 * 认不出对应令牌的 credential 直接跳过；一条都认不出 → 返回空数组（调用方据此「不学」）。
 *
 * @param {Array} tokens fetchTokenList 的 items（含 id / key / 掩码）
 * @param {Array<{secretPlain?:string, tail?:string}>} credentials
 * @returns {string[]} 站点令牌 id（字符串，去重）
 */
export function ownUsageKeyIdsFromTokens(tokens, credentials = []) {
  const list = Array.isArray(tokens) ? tokens : []
  const ids = new Set()
  for (const cred of Array.isArray(credentials) ? credentials : []) {
    const secret = String(cred?.secretPlain || '').trim()
    const tail = String(cred?.tail || '').trim()
    const hit = (secret && matchTokenBySecret(list, secret)) || (tail && matchTokenByTail(list, tail)) || null
    if (!hit) continue
    const id = hit.id !== undefined && hit.id !== null ? String(hit.id) : ''
    if (id) ids.add(id)
  }
  return [...ids]
}

/**
 * 按「Key 尾号」匹配站点令牌（掩码列表专用）。
 *
 * new-api 只回 `CJLw**********GPFj`，明文拿不到，但尾 4 位是真的——用户手动贴进来
 * 的 Key 我们存了 tail。尾号重复（同一站两把 Key 尾号一样）时返回 null，不猜。
 */
export function matchTokenByTail(items, tail) {
  const want = String(tail || '').trim()
  if (!want) return null
  const hits = (Array.isArray(items) ? items : []).filter((t) => {
    const key = String(t?.key || '')
    return key.includes('*') && key.slice(-want.length) === want
  })
  return hits.length === 1 ? hits[0] : null
}

function pickTokenArray(payload) {
  const candidates = [
    payload?.data?.items,
    payload?.data,
    payload?.items,
    payload?.tokens,
    Array.isArray(payload) ? payload : null,
  ]
  for (const c of candidates) {
    if (Array.isArray(c)) return c
  }
  return []
}

/**
 * 把「我们存的 sk-xxx」和「站点令牌列表里的 key」对上。
 *
 * 站点返回的 key 通常不带 sk- 前缀，所以两边都剥掉前缀再比；
 * 完全比不中时退一步用尾号，但只在尾号唯一时才认——尾号撞车比认错强。
 */
export function matchTokenBySecret(items, secret) {
  const bare = String(secret || '').replace(/^sk-/i, '').trim()
  if (!bare) return null

  const exact = items.find((t) => String(t.key || '').replace(/^sk-/i, '').trim() === bare)
  if (exact) return exact

  const tail = bare.slice(-6)
  if (tail.length < 6) return null
  const byTail = items.filter((t) => String(t.key || '').replace(/^sk-/i, '').endsWith(tail))
  return byTail.length === 1 ? byTail[0] : null
}

/**
 * 把 channels 的价格并进广场结果：广场优先，channels 只补广场没有的 (分组, 模型)。
 *
 * 为什么不是反过来：channels 的单价口径不统一——实测同一站点里，大部分模型给的是
 * 原价，一部分给的是「原价 × 分组倍率」的折后价，还有一部分读的是 official_pricing。
 * 下游 applySitePricing 会统一再乘一次倍率，所以折后价那批会被乘两次（二次打折）。
 * 广场把 pricing 与 rate_multiplier 分开返回，口径唯一，才适合当基准。
 *
 * 只补缺、不覆盖：广场已经给出的价格一定是原价口径，channels 的同名条目即使有值
 * 也一律让位。补位时把 channels 的价按「它自己声明的倍率」还原成原价——channels
 * 的 rate 与广场 rate 若一致，就能把折后价反推回原价，避免把折后价当原价塞进去。
 */
function mergeChannelIntoPlaza(plaza, channel) {
  const groupRate = new Map()
  for (const g of channel.groups || []) {
    if (g?.name) groupRate.set(normalizeGroup(g.name), typeof g.rate === 'number' ? g.rate : null)
  }
  const plazaRate = new Map()
  for (const g of plaza.groups || []) {
    if (g?.name) plazaRate.set(normalizeGroup(g.name), typeof g.rate === 'number' ? g.rate : null)
  }
  const seen = new Map(plaza.byGroup.map((m) => [`${normalizeGroup(m.group)}::${m.name}`, m]))
  const seenModel = new Map(plaza.models.map((m) => [m.name, m]))
  const added = []
  // 广场有行但没价、被 channels 补上的条数：用于决定 source 标记与可观测性
  let filled = 0

  // 广场有这一条、但单价是空的（站点没给 token 价，或只有按次价）时，
  // 用 channels 的价补进去——「缺价」正是最需要补位的场景，
  // 不能因为「条目已存在」就跳过。倍率仍用广场的（口径唯一）。
  const fillMissing = (target, src) => {
    const hasPrice = (v) => v !== null && v !== undefined && Number.isFinite(Number(v))
    if (target.billingMode === 'token' && !hasPrice(target.inPrice) && !hasPrice(target.outPrice)) {
      if (hasPrice(src.inPrice) || hasPrice(src.outPrice)) {
        target.inPrice = src.inPrice ?? null
        target.outPrice = src.outPrice ?? null
        target.cacheReadPrice = src.cacheReadPrice ?? target.cacheReadPrice ?? null
        target.cacheWritePrice = src.cacheWritePrice ?? target.cacheWritePrice ?? null
        return true
      }
    }
    return false
  }

  for (const m of channel.byGroup || []) {
    const group = normalizeGroup(m.group)
    const key = `${group}::${m.name}`
    const existing = seen.get(key)
    if (existing) {
      if (fillMissing(existing, m)) filled += 1
      continue
    }
    const chRate = groupRate.get(group)
    const plRate = plazaRate.get(group)
    const rate = typeof plRate === 'number' ? plRate : (typeof chRate === 'number' ? chRate : null)
    const entry = {
      name: m.name,
      group: m.group || '',
      platform: m.platform ?? null,
      inPrice: m.inPrice ?? null,
      outPrice: m.outPrice ?? null,
      cacheReadPrice: m.cacheReadPrice ?? null,
      cacheWritePrice: m.cacheWritePrice ?? null,
      billingMode: m.billingMode || 'token',
      callPrice: m.callPrice ?? null,
      rate,
    }
    if (entry.inPrice === null && entry.outPrice === null && entry.callPrice === null) continue
    seen.set(key, entry)
    added.push(entry)
  }

  // 全站维度（models）也补一遍：分组页的「全站数」和没分组信息的行靠它
  for (const m of channel.models || []) {
    const existing = seenModel.get(m.name)
    if (existing) {
      if (fillMissing(existing, m)) filled += 1
      continue
    }
    if (m.inPrice === null && m.outPrice === null && m.callPrice === null) continue
    const entry = {
      name: m.name,
      platform: m.platform ?? null,
      inPrice: m.inPrice ?? null,
      outPrice: m.outPrice ?? null,
      cacheReadPrice: m.cacheReadPrice ?? null,
      cacheWritePrice: m.cacheWritePrice ?? null,
      billingMode: m.billingMode || 'token',
      callPrice: m.callPrice ?? null,
      group: null,
    }
    seenModel.set(m.name, entry)
    plaza.models.push(entry)
  }

  if (added.length > 0) plaza.byGroup.push(...added)
  // 只要 channels 真的贡献了东西（补了缺价或补了广场没有的行），就如实标出来，
  // 否则用户看到「广场」会以为价格全来自广场，排查口径问题时对不上账
  if (added.length > 0 || filled > 0) plaza.source = 'plaza+channels'
  return plaza
}

/**
 * 统一的价格来源：优先「可用渠道」，回落「模型广场」。
 *
 * 两条路的差异：
 *   channels —— 要登录令牌，但数据全（分组倍率 + 模型原价），不要求站开广场
 *   plaza    —— 不要令牌，但要求站主动开启模型广场
 *
 * 调用方拿到的结构是统一的，不用关心走了哪条。
 *
 * @returns {Promise<{groups:Array<{name,rate}>, models:Array, byGroup:Array, source:string}>}
 */
export async function fetchProviderPricing({ baseUrl, adminToken, kind, timeoutMs = 15000 }) {
  let channelError = null
  let channelResult = null

  // channels 对所有系别都试（混合站可能同时有 status 公告与 channels 倍率）；
  // 系别分支只保留在 tryBalance / 公告上——那里省的是 10 秒级的超时等待
  if (adminToken) {
    try {
      const result = await fetchAvailableChannels({ baseUrl, adminToken, timeoutMs })
      if (result.groups.length > 0 || result.models.length > 0) {
        // 注意：**不能在这里直接 return**。channels 的单价口径并不统一——
        // 实测绿萝 268 条里 231 条给原价、30 条给的是「原价 × 分组倍率」的
        // 折后价、7 条两者都不是（站点对部分模型读的是 official_pricing）。
        // 直接返回会让下游 applySitePricing 再乘一次倍率，折后价那批就变成
        // 「二次打折」（实测 kimi-k3 被算成 0.0295，真实价 2，差 68 倍）。
        // 所以先留作候选，交给下面的广场数据做交叉校验再决定用谁的价。
        channelResult = {
          groups: result.groups,
          models: result.models,
          // 渠道结构里其实带着「分组 → 模型」，以前在这里被丢掉，导致分组页
          // 只能按全站数糊弄；现在原样传下去，按分组数模型、按分组落价才对得上
          byGroup: result.byGroup,
          source: 'channels',
        }
      }
    } catch (error) {
      channelError = error
    }
  }

  // new-api 的公开价格表：不用令牌、不用开模型广场。没它就读不到「分组倍率 + 单价」——
  // 格子API 这种「模型能同步、分组和定价全空」的站，根子就是缺这条路。
  let pricingError = null
  try {
    const result = await fetchNewApiPricing({ baseUrl, timeoutMs })
    if (result.groups.length > 0 && result.models.length > 0) return result
  } catch (error) {
    pricingError = error
  }

  try {
    const plazaGroups = await fetchModelPlaza({ baseUrl, timeoutMs })
    const { byModel, groupList, allEntries } = flattenPlaza(plazaGroups)
    const toModel = (m) => ({
      name: m.name,
      // 站点的平台分类：广场的 groups 上带着，透传到 (分组, 模型) 行
      platform: m.platform ?? null,
      // 分组倍率：站点定价表要同时显示「官方原价 / 折后实付」
      rate: m.rateMultiplier ?? null,
      // 和 channels 保持同一语义：这里给「原价」（未乘倍率），倍率由调用方按分组套。
      // 按次/按张计费的模型没有 token 单价，别硬塞一个数字进去
      inPrice: m.billingMode === 'token' ? m.baseIn : null,
      outPrice: m.billingMode === 'token' ? m.baseOut : null,
      // 缓存读价（元/百万 token 原价，未乘倍率）：命中缓存的部分按它计费，
      // 通常是输入价的 1/10。不传下去的话花费会按输入全价算，虚高很多
      cacheReadPrice: m.billingMode === 'token' ? (m.baseCacheRead ?? null) : null,
      cacheWritePrice: m.billingMode === 'token' ? (m.baseCacheWrite ?? null) : null,
      billingMode: m.billingMode || 'token',
      // 按次单价（元/次，已按站点算法乘过倍率）；token 计费时为 null
      callPrice: m.callPrice ?? null,
      group: m.groupName || null,
    })
    const plazaPricing = {
      groups: groupList.map((g) => ({ name: g.name, rate: g.rateMultiplier })),
      // models：每个模型一条（同模型跨分组时取「最多分组采用」的那个价）
      models: [...byModel.values()].map(toModel),
      // byGroup：每个 (分组, 模型) 一条——分组已知时用它，价格更准
      byGroup: allEntries.map(toModel),
      source: 'plaza',
    }
    // 广场是「原价 + 倍率」分开给的口径，比 channels 干净，优先用它。
    // channels 只在广场没覆盖到的地方补位（广场要求站点开启，channels 不用）。
    if (channelResult) return mergeChannelIntoPlaza(plazaPricing, channelResult)
    return plazaPricing
  } catch (error) {
    // 广场读不到时，channels 的结果仍然是可用的：它的单价口径虽然不统一，
    // 但总比「什么都读不到」强。宁可带着瑕疵给出去，也不要整站没价。
    if (channelResult) return channelResult
    if (channelError) {
      // 令牌失效（401/403，Sub2API 的 TOKEN_EXPIRED 属于这类）是最常见的失败原因，
      // 给出可执行的指引而不是把两个技术错误串在一起——用户该知道下一步去哪
      const authFailed = /HTTP (401|403)/.test(String(channelError.message || ''))
      if (authFailed) {
        throw new Error(
          `站点令牌已失效（${channelError.message}）。到站点卡片点「令牌」重新填写并保存，然后再导入；` +
            `模型广场也未开启（${error.message}）。`,
        )
      }
      const pricingHint = pricingError ? `，公开价格表也不可用（${pricingError.message}）` : ''
      throw new Error(
        `可用渠道读取失败（${channelError.message}）${pricingHint}，模型广场也不可用（${error.message}）`,
      )
    }
    if (pricingError) {
      throw new Error(
        `读不到这个站的价格表（${pricingError.message}）；模型广场也不可用（${error.message}）。` +
          '填一个「令牌」还能走「可用渠道」，或者手动填倍率。',
      )
    }
    throw new Error('该站没有开启模型广场。填一个「令牌」就能读「可用渠道」，那里数据更全。')
  }
}

// ------------------------------------------------------------------ 登录态
//
// 站点账号密码登录，拿到「与手动令牌同级的鉴权凭据」写回 adminToken——
// 余额/公告/用量核对/分组识别全部现有逻辑零改动复用。协议按系别分支：
//   sub2api            POST /api/v1/auth/login {email, password}
//                      → data.{access_token, refresh_token, expires_in}（Bearer）
//   one-api / new-api  POST /api/user/login {username, password}
//                      → data.{token, id}（new-api 请求还要带 New-Api-User: <id> 头）
//                      ⚠ new-api ≥ v1.0.0-rc 把令牌字段改名为 access_token
//                      （配 access_expires_at），老版本才是 token——两个都认
// 两种协议的产物统一为 { token, userId, refreshToken }——编排层（inventory）
// 负责写回 adminToken / refreshTokenEnc 与失效重试。
//
// 红线：站点开启验证码（Turnstile/腾讯/2FA）时明确报错，不做打码绕过。

const LOGIN_HINTS = /captcha|turnstile|验证码|2fa|totp/i

/** 有效期只展示站方声明，不把未声明当成永久有效。 */
export function tokenExpiresAt(data, now = Date.now()) {
  const absolute = data?.access_expires_at ?? data?.expires_at
  if (absolute != null && absolute !== '') {
    const n = Number(absolute)
    const ms = Number.isFinite(n) ? (n < 1e12 ? n * 1000 : n) : Date.parse(absolute)
    if (Number.isFinite(ms) && ms > 0 && ms <= 8.64e15) return new Date(ms).toISOString()
  }
  const seconds = Number(data?.expires_in)
  if (Number.isFinite(seconds) && seconds > 0 && now + seconds * 1000 <= 8.64e15) {
    return new Date(now + seconds * 1000).toISOString()
  }
  return null
}

/** Sub2API 官方旋转式刷新；失败保留 HTTP 状态供编排层决定是否允许重登。 */
/** 从访问令牌 JWT 的 exp 推断到期时间（只读，不验签）：响应没带 expires_in 时的兜底。 */
export function jwtExpiresAt(token) {
  const parts = String(token || "").split(".")
  if (parts.length !== 3) return null
  try {
    const payload = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"))
    const exp = Number(payload?.exp)
    if (!Number.isFinite(exp) || exp <= 0) return null
    const ms = exp * 1000
    if (ms > 8.64e15) return null
    return new Date(ms).toISOString()
  } catch { return null }
}

export async function refreshProviderToken({ baseUrl, refreshToken, timeoutMs = 12000, browserHeaders = true }) {
  if (!refreshToken) throw new Error('没有可用的刷新令牌')
  const origin = originOf(baseUrl, { stripApiPrefix: true }) || originOf(baseUrl)
  if (!origin) throw new Error('站点地址未填写或格式不正确，无法自动续期')
  const payload = await requestJson(`${origin}/api/v1/auth/refresh`, {
    method: 'POST', timeoutMs,
    headers: browserLikeHeaders(origin, browserHeaders),
    body: JSON.stringify({ refresh_token: refreshToken }),
  })
  const d = payload?.data ?? payload
  if (payload?.success === false || (payload?.code != null && payload.code !== 0) || !d?.access_token) throw new Error('站点刷新响应未返回 access_token，请重新登录')
  return {
    token: d.access_token,
    refreshToken: d.refresh_token || d.refreshToken || null,
    expiresAt: tokenExpiresAt(d) || jwtExpiresAt(d.access_token),
    kind: 'sub2api',
  }
}

/** 旧版 OneAPI/NewAPI 官方接口：显式生成会替换旧管理令牌，不能用于探测。 */
export async function generateLongLivedToken({ baseUrl, adminToken, userId, timeoutMs = 12000 }) {
  if (!adminToken) throw new Error('请先账号登录或填写有效的网站令牌')
  let payload
  try {
    payload = await requestJson(`${originOf(baseUrl)}/api/user/token`, {
      apiKey: adminToken, timeoutMs,
      headers: userId ? { 'New-Api-User': String(userId) } : {},
    })
  } catch (error) {
    if ([404, 405].includes(error.status)) throw new Error('此站不支持旧版生成接口。请到站点后台的个人访问令牌页面完成安全验证，生成后导入。')
    throw error
  }
  if (payload?.success !== true || typeof payload.data !== 'string' || !payload.data.trim()) {
    throw new Error('站点未返回长期管理令牌，请到站点后台生成后导入')
  }
  return { token: payload.data.trim() }
}

/**
 * 账号密码登录。kind 已知走对应端点，unknown 按 sub2api → one-api 顺序都试。
 * @returns {Promise<{token:string, userId:string|null, refreshToken:string|null, kind:string}>}
 */
export async function loginProvider({ baseUrl, kind, user, password, timeoutMs = 12000, browserHeaders = true }) {
  const name = String(user || '').trim()
  if (!name || !password) throw new Error('账号和密码都不能为空')

  const attempts =
    kind === 'sub2api'
      ? ['sub2api']
      : kind === 'one-api' || kind === 'new-api'
        ? ['one-api']
        : ['sub2api', 'one-api']

  const errors = []
  for (const flavor of attempts) {
    try {
      if (flavor === 'sub2api') {
        const origin = originOf(baseUrl, { stripApiPrefix: true }) || originOf(baseUrl)
        if (!origin) throw new Error('站点地址未填写或格式不正确，无法登录')
        const payload = await requestJson(`${origin}/api/v1/auth/login`, {
          method: 'POST',
          timeoutMs,
          headers: { ...browserLikeHeaders(origin, browserHeaders), 'Content-Type': 'application/json' },
          body: JSON.stringify({ email: name, password }),
        })
        const d = payload?.data ?? payload
        const token = d?.access_token || d?.accessToken
        if (!token) throw new Error(`登录响应里没有 access_token：${JSON.stringify(d).slice(0, 120)}`)
        return {
          token,
          userId: (() => { const raw = d?.user_id ?? d?.user?.id ?? d?.id; return raw === null || raw === undefined ? null : String(raw) })(),
          refreshToken: d?.refresh_token || d?.refreshToken || null,
          expiresAt: tokenExpiresAt(d) || jwtExpiresAt(token),
          kind: 'sub2api',
        }
      }
      // one-api / new-api：{username, password} → data.token（new-api 用 id 配 New-Api-User 头）
      // new-api 新版返回 access_token（JWT，带 access_expires_at），老版 one-api 返回 token。
      // 只认 token 会让整批 new-api 站登录失败：「登录响应里没有 token」——这里两个都收。
      const origin = originOf(baseUrl)
      const payload = await requestJson(`${origin}/api/user/login`, {
        method: 'POST',
        timeoutMs,
        headers: { ...browserLikeHeaders(origin, browserHeaders), 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: name, password }),
      })
      if (payload && payload.success === false) {
        throw new Error(payload.message || '登录被拒绝')
      }
      const d = payload?.data ?? payload
      const token = d?.access_token || d?.accessToken || d?.token
      if (!token) {
        throw new Error(
          `登录响应里没有 token/access_token：${JSON.stringify(d).slice(0, 120)}`,
        )
      }
      const uid = d?.id ?? d?.user_id ?? d?.user?.id
      return {
        token,
        userId: uid !== undefined && uid !== null ? String(uid) : null,
        refreshToken: null,
        expiresAt: tokenExpiresAt(d) || jwtExpiresAt(token),
        kind: kind === 'one-api' ? 'one-api' : 'new-api',
      }
    } catch (error) {
      const msg = String(error?.message || error)
      // 验证码/2FA 是硬边界：站点要求人机验证时立即明确报错，不换端点重试
      if (LOGIN_HINTS.test(msg)) {
        const challenge = new Error('此站需要在官网完成人机验证。请打开站点后台正常登录，再导入登录令牌；账号密码直连暂不可用。')
        challenge.code = 'BROWSER_LOGIN_REQUIRED'
        throw challenge
      }
      errors.push(`${flavor}: ${msg.slice(0, 120)}`)
    }
  }
  throw new Error(`登录失败（${errors.join('；')}）`)
}
