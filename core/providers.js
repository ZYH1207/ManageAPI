/**
 * 出站请求层：从站点拉模型列表、尽力探测余额。
 *
 * 刻意保守：余额接口各家实现不一（one-api 要系统令牌，new-api 又不同），
 * 拉不到就如实返回原因，绝不猜一个数字填进台账。
 */
import { fetchModelPlaza, flattenPlaza } from './model-plaza.js'
import { readVendorBalance } from './balance.js'
import { isNewApiPricingPayload, buildNewApiPricing } from './newapi-pricing.js'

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

async function requestJson(url, { apiKey, userId, timeoutMs = 15000, headers = {}, method = 'GET', body, extraHeaders = {} } = {}) {
  let response
  try {
    response = await fetch(url, {
      method,
      headers: {
        Accept: 'application/json',
        ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        ...(apiKey ? { Authorization: `Bearer ${apiKey}` } : {}),
        // new-api 的管理接口要求带上登录用户 id，否则拿 access_token 也一律 401
        ...(userId ? { 'New-Api-User': String(userId) } : {}),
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
    // 返回 HTML 而不是 JSON，几乎都是「地址填成了后台网页」——把排查方向直接说出来，
    // 否则用户只能看到一串 <!doctype html>，不知道该改什么
    const looksHtml = /^\s*<(!doctype|html)/i.test(text)
    const shown = text.slice(0, 120).replace(/\s+/g, ' ')
    if (looksHtml) {
      throw new Error(
        `返回的是网页而不是 JSON 接口（${url}）。多半是「地址」被填成了后台页面——` +
          `应该填 API 端点，形如 https://站点域名/v1，不要带 /dashboard、/console 这类后台路径。返回片段：${shown}`,
      )
    }
    throw new Error(`返回的不是 JSON（${url}）：${shown}`)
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
function originCandidates(baseUrl) {
  const list = [originOf(baseUrl), originOf(baseUrl, { stripApiPrefix: true })]
  return [...new Set(list.filter(Boolean))]
}

/** one-api 系的 quota 是内部计费单位（1/500000 美元），换算成美元展示 */
const QUOTA_PER_USD = 500000
function quotaToUsd(quota) {
  return Math.round((quota / QUOTA_PER_USD) * 100) / 100
}

/** 各调用场景的默认超时（毫秒）：集中定义，站点协议差异一眼可见 */
const TIMEOUTS = {
  listModels: 15000,
  detectKind: 5000,
  balance: 10000,
  announcements: 8000,
  siteSpend: 20000,
  siteUsage: 15000,
  tokenList: 15000,
  login: 12000,
}

/** 兼容几种常见返回形态，抽出模型 id 列表。 */function extractModelIds(payload) {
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
 * 拉取模型列表。成功即代表这条 Key 到该站是通的。
 * @returns {{models:string[], raw:number, elapsedMs:number}}
 */
export async function listModels({ baseUrl, apiKey, timeoutMs = TIMEOUTS.listModels }) {
  // API 端点允许为空（新建站点时只填网站地址，端点在加 Key 时才填）。
  // 这里必须拦住：否则会拼出 "null/models" 这种请求，报错完全看不懂
  if (!String(baseUrl || '').trim()) {
    throw new Error('这个站点还没有填 API 端点。在「密钥」面板里填上 https://站点域名/v1 再同步')
  }
  const url = `${String(baseUrl).replace(/\/+$/, '')}/models`
  const started = Date.now()
  const payload = await requestJson(url, { apiKey, timeoutMs })
  const models = extractModelIds(payload)
  if (models.length === 0) {
    throw new Error('接口通了但没有返回任何模型，可能是该站未开放 /v1/models')
  }
  return { models, raw: models.length, elapsedMs: Date.now() - started }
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
export async function detectProviderKind({ baseUrl, timeoutMs = TIMEOUTS.detectKind, adminToken = '' } = {}) {
  const origins = originCandidates(baseUrl)
  let sawStatus = false
  let statusHint = ''

  // 识别请求带上 adminToken / API Key：部分站的系别特征接口需要登录才可达
  // （匿名探测返回 401/403 时带令牌重试往往就通了），不带就只能靠匿名可达的特征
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
export async function tryBalance({ baseUrl, apiKey, adminToken, kind, timeoutMs = TIMEOUTS.balance }) {
  // 模型厂商有专用余额接口，先试它——这类接口不认 one-api 的 /api/user/self
  const vendor = await readVendorBalance({ baseUrl, apiKey, timeoutMs, requestJson })
  if (vendor) return vendor

  const origins = originCandidates(baseUrl)

  // 统一错误变量：admin 分支与 sk- 分支共用。
  // 必须声明在 admin 分支**之前**——此前它声明在下面的 sk- 分支，而 admin 分支的 catch
  // 先给它赋值，命中 TDZ 抛出 `Cannot access 'lastError' before initialization`：
  // 于是「管理令牌失效」被降级成一句 JS 报错，带令牌但失效的站点余额永远刷不出来。
  let lastError = null

  // 有管理令牌时优先走账户接口：Sub2API 用 /api/v1/user/profile，one-api 系用 /api/user/self
  if (adminToken) {
    // 单独记鉴权失败：多 origin 轮询时「A 域名 401 + B 域名 404」的最后错误是 404，
    // 只记最后错误会把令牌失效漏掉——令牌永远不标红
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
          const payload = await requestJson(`${origin}${path}`, { apiKey: adminToken, timeoutMs })
          const data = payload?.data ?? payload
          // Sub2API 这类直接给货币值；这类中转站几乎都按美元计价，
          // 只有明确写了 currency 才当人民币
          const money = data?.balance ?? data?.credits
          if (typeof money === 'number') {
            return {
              ok: true,
              remaining: money,
              currency: String(data?.currency || '').toUpperCase() === 'CNY' ? 'CNY' : 'USD',
              via: 'admin-token',
            }
          }
          // one-api / new-api 的 quota 是内部计费单位（1/500000 美元），不是钱
          const quota = data?.quota ?? data?.remain_quota ?? data?.remaining
          if (typeof quota === 'number') {
            return {
              ok: true,
              remaining: quotaToUsd(quota),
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
  // 注意：这里只剥 /v1 尾巴、保留用户填的子路径（与 originOf 的「只留协议+主机」不同——
  // 挂在反代子路径下的站要带上那段路径才能命中接口）
  const origin = String(baseUrl).replace(/\/v\d+\/?$/i, '').replace(/\/+$/, '')
  const candidates = [`${origin}/api/user/self`, `${origin}/api/user/dashboard`]
  // lastError 已在函数开头（admin 分支之前）声明，这里复用同一个变量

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
          remaining: isQuota ? quotaToUsd(remaining) : remaining,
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
 * 多把 Key 依次试余额，任何一把成功即返回；全失败时返回最后一次的结果。
 * 背景：用户常常在旧 Key 过期后又加新的，「只试第一把」会让余额永远失败，
 * 而模型同步（sync 路由）早就改成所有 Key 都试了，两边口径应当一致。
 * 管理令牌失效时换 Key 也救不了，直接短路返回。
 */
export async function tryBalanceWithKeys({ baseUrl, apiKeys = [], adminToken, timeoutMs = 10000 }) {
  const keys = apiKeys.filter(Boolean)
  if (keys.length === 0) return tryBalance({ baseUrl, apiKey: '', adminToken, timeoutMs })
  let last = null
  for (const apiKey of keys) {
    const result = await tryBalance({ baseUrl, apiKey, adminToken, timeoutMs })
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
 * @returns {Promise<{groups:Array, models:Array, raw:any}>}
 */
export async function fetchAvailableChannels({ baseUrl, adminToken, timeoutMs = 10000 }) {
  const origin = originOf(baseUrl, { stripApiPrefix: true })
  if (!origin) throw new Error('这个站点还没有填 API 端点。在「密钥」面板里填上 https://站点域名/v1 再试')
  const payload = await requestJson(`${origin}/api/v1/channels/available`, {
    apiKey: adminToken,
    timeoutMs,
  })

  const channels = Array.isArray(payload)
    ? payload
    : Array.isArray(payload?.data)
      ? payload.data
      : []

  const groups = []
  const models = []
  const byGroup = []
  // 站方给的是「每 token 单价」，界面用「每百万 token」，乘 1e6。
  // 0.8e-6 * 1e6 在浮点下是 0.7999999999999999，所以统一收敛到 6 位。
  const perM = (v) => (v === null || v === undefined ? null : Math.round(Number(v) * 1e6 * 1e6) / 1e6)
  for (const channel of channels) {
    if (!channel || typeof channel !== 'object') continue
    for (const platform of channel.platforms || []) {
      // 先把这个 platform 下的模型摊平一次，再按分组复制——
      // 以前只 push 到扁平的 models，分组归属就丢了，于是「同一模型在不同分组
      // 不同原价」只能靠猜（byGroup 为空时落价退回全站价）
      const platformModels = (platform.supported_models || [])
        .filter((model) => model?.name)
        .map((model) => {
          const p = model.pricing || {}
          return {
            name: String(model.name),
            platform: platform.platform || null,
            inPrice: perM(p.input_price),
            outPrice: perM(p.output_price),
            cacheReadPrice: perM(p.cache_read_price),
          }
        })
      for (const group of platform.groups || []) {
        if (!group?.name) continue
        const name = String(group.name)
        groups.push({
          name,
          rate: group.rate_multiplier === null || group.rate_multiplier === undefined
            ? null
            : Number(group.rate_multiplier),
          peakEnabled: Boolean(group.peak_rate_enabled),
          peakRate: group.peak_rate_multiplier ? Number(group.peak_rate_multiplier) : null,
          platform: platform.platform || null,
          channel: channel.name || null,
        })
        for (const model of platformModels) byGroup.push({ ...model, group: name })
      }
      models.push(...platformModels)
    }
  }

  return { groups, models, byGroup, catalog: true, raw: payload }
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
export async function fetchAnnouncements({ baseUrl, apiKey, adminToken, kind, timeoutMs = TIMEOUTS.announcements }) {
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
 * 拉取站点自己的账单（按天）。
 *
 * 为什么必须读站点账单、而不是拿网关记录的 token 乘单价：
 *   - 上游有相当比例请求不返回 usage，网关只能记 0（实测约 26% 的 token 缺失）
 *   - 上游的 prompt_tokens_details.cached_tokens 不稳定（同一站同一天，
 *     有时报 553216、有时报 128），拿它做减法还原净值不可信
 * 站点账单是它自己算的账，不会错——「实际消费」就该用它。
 *
 * **必须翻页拉全**：单页上限 1000 条，而高峰期一天能到 995+ 条，只读第一页
 * 会静默少算（实测 10-27 漏了 192 次 / $0.76）。分页上限兜底 20 页（2 万条），
 * 防止站点忽略 page 参数时死循环。
 *
 * @returns {{actualCost:number, totalCost:number, requests:number,
 *            inputTokens:number, cacheReadTokens:number, outputTokens:number,
 *            fetchedAt:string, truncated:boolean}}
 */
export async function fetchSiteDailySpend({ baseUrl, adminToken, date, timeoutMs = TIMEOUTS.siteSpend }) {
  const origin = originOf(baseUrl, { stripApiPrefix: true })
  if (!origin) throw new Error('这个站点还没有填 API 端点。在「密钥」面板里填上 https://站点域名/v1 再试')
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

export async function fetchSiteUsage({ baseUrl, adminToken, timeoutMs = TIMEOUTS.siteUsage }) {
  const origin = originOf(baseUrl, { stripApiPrefix: true })
  if (!origin) throw new Error('这个站点还没有填 API 端点。在「密钥」面板里填上 https://站点域名/v1 再试')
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
export async function fetchTokenList({ baseUrl, adminToken, timeoutMs = TIMEOUTS.tokenList }) {
  const origins = originCandidates(baseUrl)

  const attempts = [
    { path: '/api/v1/keys', source: 'sub2api' },
    { path: '/api/token/?p=0&size=100', source: 'one-api' },
    { path: '/api/token?p=0&size=100', source: 'one-api' },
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
        const payload = await requestJson(where, { apiKey: adminToken, timeoutMs })
        const raw = pickTokenArray(payload)
        if (raw.length === 0) {
          shapeError = `接口有响应但没认出列表结构：${JSON.stringify(payload).slice(0, 120)}`
          tried.push(`${where} 200（结构不认识）`)
          continue
        }
        const items = raw.map(normalizeToken)
        // 新版 new-api 默认返回掩码 Key（如 ENw***Q9x）：有「查看完整密钥」权限的
        // 访问令牌可以调 reveal 接口换回完整 Key，否则掩码 Key 调 /v1/models 必 401
        if (items.some((it) => it.masked)) {
          await revealMaskedTokens({ origin, items, adminToken, timeoutMs })
        }
        return { items, raw: payload, source: attempt.source }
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

/**
 * 体检站点「访问令牌」（新版 new-api 个人设置里的 access token）。
 * 只验证 ManageAPI 需要的几类接口能不能读，**不返回任何 Key / 令牌原文**。
 *   self       → /api/user/self（个人资料 + 钱包）
 *   tokenList  → /api/token/（API 密钥-查看）
 *   reveal     → /api/token/<id>/key（查看完整密钥；站点还没有 Key 时为 null）
 */
export async function probeAccessToken({ baseUrl, adminToken, timeoutMs = 12000 } = {}) {
  const result = {
    ok: false,
    self: false,
    tokenList: false,
    reveal: null,
    userId: null,
    balanceUsd: null,
    message: '',
  }
  if (!adminToken) return { ...result, message: '还没有填写访问令牌' }
  const origins = originCandidates(baseUrl)
  if (origins.length === 0) return { ...result, message: '站点地址未填写或格式不正确' }
  const origin = origins[0]

  // 1) 个人资料 / 钱包
  try {
    const payload = await requestJson(`${origin}/api/user/self`, { apiKey: adminToken, timeoutMs })
    if (payload?.success === false || (payload?.code != null && payload.code !== 0)) {
      throw new Error(payload?.message || '站点拒绝了访问令牌')
    }
    const data = payload?.data ?? payload
    if (data && typeof data === 'object') {
      result.self = true
      const uid = data.id ?? data.user_id
      if (uid !== undefined && uid !== null) result.userId = String(uid)
      const quota = data.quota ?? data.remain_quota
      if (typeof quota === 'number') result.balanceUsd = Math.round((quota / QUOTA_PER_USD) * 100) / 100
    }
  } catch (error) {
    const message = String(error?.message || error)
    return {
      ...result,
      message: /HTTP (401|403)/.test(message) ? '访问令牌无效或已过期（401/403）' : `读取个人资料失败：${message}`,
    }
  }

  // 2) 令牌列表
  let firstTokenId = null
  try {
    const payload = await requestJson(`${origin}/api/token/?p=0&size=1`, { apiKey: adminToken, timeoutMs })
    if (payload?.success === false) throw new Error(payload?.message || '站点拒绝了访问令牌')
    const raw = pickTokenArray(payload)
    result.tokenList = true
    firstTokenId = raw[0]?.id ?? raw[0]?.token_id ?? null
  } catch (error) {
    const message = String(error?.message || error)
    return {
      ...result,
      message: /HTTP (401|403)/.test(message)
        ? '访问令牌缺少「API 密钥-查看」权限'
        : `读取令牌列表失败：${message}`,
    }
  }

  // 3) 查看完整密钥
  if (firstTokenId !== null && firstTokenId !== undefined) {
    try {
      const payload = await requestJson(
        `${origin}/api/token/${encodeURIComponent(String(firstTokenId))}/key`,
        { method: 'POST', apiKey: adminToken, timeoutMs, body: '{}' },
      )
      const key = payload?.data?.key ?? payload?.key
      result.reveal = typeof key === 'string' && key.trim() !== '' && !/[*•]/.test(key)
      if (!result.reveal) result.message = '「查看完整密钥」接口没有返回完整 Key，请确认该权限已勾选'
    } catch (error) {
      result.reveal = false
      const message = String(error?.message || error)
      result.message = /HTTP (401|403)/.test(message)
        ? '缺少「查看完整密钥」权限：令牌列表只能读到掩码 Key，请在访问令牌里勾选该权限后重新保存'
        : `读取完整密钥失败：${message}`
    }
  }

  result.ok = result.self && result.tokenList && result.reveal !== false
  if (!result.ok && !result.message) result.message = '访问令牌权限不完整'
  return result
}

/** 把两种结构统一成 { name, key, group, rate } */
function normalizeToken(token) {
  const g = token?.group
  const group = typeof g === 'string' ? g : String(g?.name || '')
  const rate = typeof g === 'object' && g ? Number(g.rate_multiplier) : NaN
  const key = String(token?.key || '')
  const id = token?.id ?? token?.token_id ?? null
  return {
    id: id === null || id === undefined || id === '' ? null : id,
    name: String(token?.name || ''),
    key,
    group,
    rate: Number.isFinite(rate) ? rate : null,
    // 新版 new-api 的令牌列表默认只返回掩码（含 * / •），除非调用方有「查看完整密钥」
    // 权限（例如勾选了该权限的站内访问令牌）。掩码 Key 调 /v1/models 必然 401，不能入库。
    masked: /[*•]/.test(key),
  }
}

/**
 * 把令牌列表里的掩码 Key 换成完整 Key（新版 new-api 的 reveal 接口）。
 *   批量：POST /api/token/batch/keys { ids } → { data: { keys: { "<id>": "<key>" } } }
 *   单条：POST /api/token/<id>/key      → { data: { key: "<key>" } }
 * 没有「查看完整密钥」权限时接口会 403，这里静默保留 masked，由调用方给出准确提示。
 */
async function revealMaskedTokens({ origin, items, adminToken, timeoutMs = TIMEOUTS.tokenList }) {
  const targets = items.filter((it) => it.masked && it.id !== null && it.id !== undefined)
  if (targets.length === 0) return items
  const applyKey = (item, raw) => {
    const value = typeof raw === 'object' && raw ? raw.key : raw
    const key = typeof value === 'string' ? value.trim() : ''
    if (!key || /[*•]/.test(key)) return false
    item.key = key
    item.masked = false
    return true
  }
  try {
    const payload = await requestJson(`${origin}/api/token/batch/keys`, {
      method: 'POST',
      apiKey: adminToken,
      timeoutMs,
      body: JSON.stringify({ ids: targets.map((it) => it.id) }),
    })
    const keys = payload?.data?.keys
    if (keys && typeof keys === 'object') {
      for (const item of targets) {
        const hit = Array.isArray(keys)
          ? keys.find((entry) => String(entry?.id) === String(item.id))
          : keys[String(item.id)] ?? keys[item.id]
        applyKey(item, hit)
      }
    }
  } catch { /* 回退到逐条 reveal */ }
  for (const item of targets.filter((it) => it.masked)) {
    try {
      const payload = await requestJson(`${origin}/api/token/${encodeURIComponent(String(item.id))}/key`, {
        method: 'POST',
        apiKey: adminToken,
        timeoutMs,
        body: '{}',
      })
      applyKey(item, payload?.data?.key ?? payload?.key)
    } catch { /* 无权限就保持 masked */ }
  }
  return items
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
  // 掩码 Key 不能参与匹配：拿它去比尾号只会把掩码本身当成 Key
  const usable = (items || []).filter((t) => t && !t.masked && !/[*•]/.test(String(t.key || '')))

  const exact = usable.find((t) => String(t.key || '').replace(/^sk-/i, '').trim() === bare)
  if (exact) return exact

  const tail = bare.slice(-6)
  if (tail.length < 6) return null
  const byTail = usable.filter((t) => String(t.key || '').replace(/^sk-/i, '').endsWith(tail))
  return byTail.length === 1 ? byTail[0] : null
}

/** 从一堆候选里取第一个可用的文本 / 数字，全空返回 null。 */
function pickText(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.trim()) return value.trim()
    if (typeof value === 'number' && Number.isFinite(value)) return value
  }
  return null
}

function pickNumber(...values) {
  for (const value of values) {
    const num = typeof value === 'number' ? value : Number.parseFloat(String(value ?? ''))
    if (Number.isFinite(num)) return num
  }
  return null
}

/**
 * 读站点自述信息：名称、版本、计费单位、客服/充值链接、计价币种。
 *
 * 这些字段站点本来就在 /api/status 里公开（`detectProviderKind` 早就打到了这个接口，
 * 但只取 kind/evidence，其余全丢），用户建完站还得自己抄一遍站名和版本。
 * 全字段尽力而为，取不到就是 null——信息采集不阻断主流程，也不抛错。
 *
 * @returns {Promise<{siteName:string|null, version:string|null, quotaPerUnit:number|null,
 *   chatLink:string|null, topUpLink:string|null, displayInCurrency:string|null,
 *   startTime:number|null, kind:string, evidence:string, raw:object|null}>}
 */
export async function fetchSiteIdentity({ baseUrl, adminToken = '', timeoutMs = TIMEOUTS.detectKind } = {}) {
  const identity = {
    siteName: null,
    version: null,
    quotaPerUnit: null,
    chatLink: null,
    topUpLink: null,
    displayInCurrency: null,
    unitPrice: null,
    startTime: null,
    kind: 'unknown',
    evidence: '',
    raw: null,
  }
  for (const origin of originCandidates(baseUrl)) {
    try {
      const payload = await requestJson(`${origin}/api/status`, { timeoutMs, apiKey: adminToken })
      const data = payload?.data ?? payload
      if (!data || typeof data !== 'object') continue
      identity.siteName = pickText(data.system_name, data.site_name, data.name)
      identity.version = pickText(data.version)
      identity.quotaPerUnit = pickNumber(data.quota_per_unit)
      identity.chatLink = pickText(data.chat_link)
      identity.topUpLink = pickText(data.top_up_link, data.topup_link)
      identity.displayInCurrency = pickText(data.display_in_currency)
      // 充值比例（1 美元额度值多少元）：/api/status 的 price / usd_exchange_rate。
      // full-sync 直接用这里读到的值，不再单独再打一次 /api/status
      identity.unitPrice = pickNumber(data.price, data.usd_exchange_rate)
      identity.startTime = pickNumber(data.start_time)
      identity.kind = identity.version ? 'new-api' : 'one-api'
      identity.evidence = `/api/status${identity.version ? ` v${identity.version}` : ''}`
      identity.raw = data
      return identity
    } catch {
      /* 下一个 origin */
    }
  }
  // Sub2API：公共设置里同样有站名/币种/计费单位
  for (const origin of originCandidates(baseUrl)) {
    try {
      const payload = await requestJson(`${origin}/api/v1/settings/public`, {
        timeoutMs,
        apiKey: adminToken,
      })
      const data = payload?.data ?? payload
      if (!data || typeof data !== 'object') continue
      identity.siteName = pickText(data.site_name, data.siteName, data.name, data.title)
      identity.version = pickText(data.version)
      identity.quotaPerUnit = pickNumber(data.quota_per_unit, data.quotaPerUnit)
      identity.chatLink = pickText(data.chat_link, data.support_url, data.supportUrl)
      identity.displayInCurrency = pickText(data.currency, data.display_in_currency)
      identity.kind = 'sub2api'
      identity.evidence = '/api/v1/settings/public'
      identity.raw = data
      return identity
    } catch {
      /* 下一个 origin */
    }
  }
  return identity
}

/**
 * 读站点价目表（`/api/pricing`）。这是 one-api / new-api 唯一公开计价公式的地方：
 * `model_ratio` + `completion_ratio` 决定模型单价、`group_ratio` 决定分组倍率。
 *
 * `channels`（要登录）与 `广场` 覆盖不到的分组，只能从这里拿——以前完全不读这个
 * 接口，所以 one-api 站只能让用户手填倍率。
 *
 * 注意：这里只「存档」，不改价格口径。单价仍走 channels/plaza（它们已是每 Mtok 定价），
 * 这份表的意义是「站点自己怎么算的」+ 补齐缺失的分组倍率。
 *
 * @returns {Promise<{ok:boolean, groups:Array<{name,rate}>, models:Array<{name,ratio}>,
 *   prices:Array<{name,price}>, completionRatio:number|null, source:string|null, raw:object|null}>}
 */
export async function fetchRatioTable({ baseUrl, adminToken = '', timeoutMs = TIMEOUTS.detectKind } = {}) {
  const empty = {
    ok: false,
    groups: [],
    models: [],
    prices: [],
    completionRatio: null,
    source: null,
    raw: null,
  }
  for (const origin of originCandidates(baseUrl)) {
    try {
      const payload = await requestJson(`${origin}/api/pricing`, { timeoutMs, apiKey: adminToken })
      const data = payload?.data ?? payload
      // 新版 new-api（v1.0.0-rc.53+）：data 是数组，group_ratio 在顶层。
      // 这里只负责存档分组倍率与模型清单；单价的换算在 newapi-pricing.js。
      if (Array.isArray(data)) {
        const groupRatioRaw = payload?.group_ratio || payload?.groupRatio || {}
        const groups = Object.entries(groupRatioRaw && typeof groupRatioRaw === 'object' ? groupRatioRaw : {})
          .map(([name, rate]) => ({ name: String(name), rate: pickNumber(rate) }))
          .filter((g) => g.name && g.rate !== null)
        const rows = data.filter((row) => row && typeof row === 'object')
        const models = rows
          .map((row) => ({ name: String(row.model_name || ''), ratio: pickNumber(row.model_ratio) }))
          .filter((m) => m.name)
        const prices = rows
          .map((row) => ({ name: String(row.model_name || ''), price: pickNumber(row.model_price) }))
          .filter((m) => m.name && m.price !== null)
        if (groups.length > 0 || models.length > 0 || prices.length > 0) {
          return {
            ok: true,
            groups,
            models,
            prices,
            completionRatio: null,
            source: 'pricing',
            raw: payload,
          }
        }
        continue
      }
      if (!data || typeof data !== 'object') continue
      const groupRatio = data.group_ratio || data.groupRatio || {}
      const modelRatio = data.model_ratio || data.modelRatio || {}
      const modelPrice = data.model_price || data.modelPrice || {}
      const groups = Object.entries(groupRatio)
        .map(([name, rate]) => ({ name: String(name), rate: pickNumber(rate) }))
        .filter((g) => g.name && g.rate !== null)
      const models = Object.entries(modelRatio)
        .map(([name, ratio]) => ({ name: String(name), ratio: pickNumber(ratio) }))
        .filter((m) => m.name)
      const prices = Object.entries(modelPrice)
        .map(([name, price]) => ({ name: String(name), price: pickNumber(price) }))
        .filter((m) => m.name)
      if (groups.length === 0 && models.length === 0 && prices.length === 0) continue
      return {
        ok: true,
        groups,
        models,
        prices,
        completionRatio: pickNumber(data.completion_ratio, data.completionRatio),
        source: 'pricing',
        raw: data,
      }
    } catch {
      /* 下一个 origin */
    }
  }
  // Sub2API 没有 /api/pricing：分组倍率挂在 groups/available 的 rate_multiplier 上
  for (const origin of originCandidates(baseUrl)) {
    try {
      const payload = await requestJson(`${origin}/api/v1/groups/available`, {
        timeoutMs,
        apiKey: adminToken,
      })
      const list = Array.isArray(payload) ? payload : payload?.data || payload?.groups || []
      const groups = (Array.isArray(list) ? list : [])
        .map((g) => ({
          name: String(g?.name || g?.group || g?.id || ''),
          rate: pickNumber(g?.rate_multiplier, g?.rateMultiplier, g?.rate),
        }))
        .filter((g) => g.name && g.rate !== null)
      if (groups.length > 0) return { ...empty, ok: true, groups, source: 'sub2api' }
    } catch {
      /* 下一个 origin */
    }
  }
  return empty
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
async function fetchNewApiPricing({ baseUrl, adminToken, timeoutMs = TIMEOUTS.tokenList }) {
  let sawArray = false
  let unsupported = []
  let lastError = null
  for (const origin of originCandidates(baseUrl)) {
    try {
      const payload = await requestJson(`${origin}/api/pricing`, { timeoutMs, apiKey: adminToken })
      if (!isNewApiPricingPayload(payload)) continue
      sawArray = true
      const built = buildNewApiPricing(payload)
      if (built.byGroup.length > 0 || built.models.length > 0) return { ok: true, pricing: built }
      unsupported = built.unsupported || []
    } catch (error) {
      lastError = error
    }
  }
  return { ok: false, sawArray, unsupported, error: lastError }
}

/** 新版 /api/pricing 能解析但一条价都没换算出来时的准确文案（不再误导「填令牌」）。 */
function newApiPricingFailureMessage({ sawArray, unsupported }) {
  if (!sawArray) return null
  const sample = (unsupported || [])
    .slice(0, 3)
    .map((u) => `${u.name}${u.group ? `[${u.group}]` : ''} = ${u.expr || u.reason}`)
    .join('；')
  return sample
    ? `该站价目表是新版 new-api 计费表达式（tiered_expr），当前无法换算：${sample}`
    : '该站 /api/pricing 返回了新版结构，但没有解析出任何可用的模型价格'
}

export async function fetchProviderPricing({ baseUrl, adminToken, kind = '', prefetchedPricing = null }) {
  // 同一轮 full-sync 里 fetchRatioTable 已经拉过 /api/pricing：新版数组结构直接复用，
  // 不再重复请求（站点慢的时候一次就 3~5 秒，full-sync 本来会打 2~3 次）
  if (prefetchedPricing && isNewApiPricingPayload(prefetchedPricing)) {
    const built = buildNewApiPricing(prefetchedPricing)
    if (built.byGroup.length > 0 || built.models.length > 0) return built
  }
  let channelError = null

  // channels 对所有系别都试（混合站可能同时有 status 公告与 channels 倍率）；
  // 系别分支只保留在 tryBalance / 公告上——那里省的是 10 秒级的超时等待
  if (adminToken) {
    try {
      const result = await fetchAvailableChannels({ baseUrl, adminToken })
      if (result.groups.length > 0 || result.models.length > 0) {
        // byGroup 也一并给出去：同一模型在不同分组原价不同，缺了它落价只能退回全站价。
        // catalog=true：这个接口给的是「平台上架了什么模型」的目录，分组条目里没有
        // 模型清单，所以 (分组 × 模型) 是笛卡尔积，不能当成「这个分组给你这些模型」，
        // 只能用来查价。界面要列「这一档有哪些模型」时得用这个 Key 自己拉到的模型。
        return {
          groups: result.groups,
          models: result.models,
          byGroup: result.byGroup || [],
          catalog: true,
          source: 'channels',
        }
      }
    } catch (error) {
      channelError = error
    }
  }

  // one-api / new-api 系优先试新版 /api/pricing（数组结构 + tiered_expr）：
  // 它们本来就没有 Sub2API 的模型广场，先试可省一次必然 404 的请求
  let pricingAttempt = null
  const isNewApiFamily = kind === 'new-api' || kind === 'one-api'
  if (isNewApiFamily) {
    pricingAttempt = await fetchNewApiPricing({ baseUrl, adminToken })
    if (pricingAttempt.ok) return pricingAttempt.pricing
  }

  try {
    const plazaGroups = await fetchModelPlaza({ baseUrl })
    const { byModel, groupList, allEntries } = flattenPlaza(plazaGroups)
    const toModel = (m) => ({
      name: m.name,
      // 和 channels 保持同一语义：这里给「原价」（未乘倍率），倍率由调用方按分组套。
      // 按次/按张计费的模型没有 token 单价，别硬塞一个数字进去
      inPrice: m.billingMode === 'token' ? m.baseIn : null,
      outPrice: m.billingMode === 'token' ? m.baseOut : null,
      // 缓存读价（元/百万 token 原价，未乘倍率）：命中缓存的部分按它计费，
      // 通常是输入价的 1/10。不传下去的话花费会按输入全价算，虚高很多
      cacheReadPrice: m.billingMode === 'token' ? (m.baseCacheRead ?? null) : null,
      cacheWritePrice: m.billingMode === 'token' ? (m.baseCacheWrite ?? null) : null,
      billingMode: m.billingMode || 'token',
      // 广场给的是「原价」（inPrice/outPrice 两字段就是 baseIn/baseOut），但同一条记录
      // 里还带着**含分组倍率的成交价**（model-plaza 里 inPrice = 原价 × 倍率）。
      // 单独放成 absolute*：分组命中时直接用它当单价，不必再乘一次倍率。
      // 以前两条路混用同一个字段，同一模型在 INAI 被算出 0.06 和 0.12 两个价。
      absoluteIn: m.billingMode === 'token' ? (m.inPrice ?? null) : null,
      absoluteOut: m.billingMode === 'token' ? (m.outPrice ?? null) : null,
      // 站点声明的时段倍率（INAI：工作日 09-12、14-18 价格 ×2）。只透传不算价：
      // 这里给的是「原价」，峰价 = 原价 × maxMultiplier，由落价环节统一折算
      peakWindows: m.peakWindows || null,
      // 按次单价（元/次，已按站点算法乘过倍率）；token 计费时为 null
      callPrice: m.callPrice ?? null,
      // 币种不在这里给：广场/channels 的报价没有币种字段，价目表口径由站点声明
      // （core/currency.js 的 priceCurrency），落价时由 inventory 统一写入
      // 官方价（美元/百万 token，站点自己填的）：唯一用途是判「这个站的报价到底是
      // 人民币还是美元」——中转站普遍报「官方价打几折」，哪种读法能把原价放回官方价
      // 附近就是哪种币种（见 core/currency.js detectPriceCurrency）。不参与落价。
      officialIn: m.officialIn ?? null,
      officialOut: m.officialOut ?? null,
      group: m.groupName || null,
    })
    return {
      groups: groupList.map((g) => ({ name: g.name, rate: g.rateMultiplier })),
      // models：每个模型一条（同模型跨分组时取「最多分组采用」的那个价）
      models: [...byModel.values()].map(toModel),
      // byGroup：每个 (分组, 模型) 一条——分组已知时用它，价格更准
      byGroup: allEntries.map(toModel),
      source: 'plaza',
    }
  } catch (error) {
    // 广场也不可用时，再试一次新版 /api/pricing（unknown 站或广场 404 的 new-api 站）
    if (!pricingAttempt) pricingAttempt = await fetchNewApiPricing({ baseUrl, adminToken })
    if (pricingAttempt.ok) return pricingAttempt.pricing
    const pricingMsg = newApiPricingFailureMessage(pricingAttempt)
    if (pricingMsg) {
      const notSupported = new Error(pricingMsg)
      notSupported.code = 'NO_PRICING_SOURCE'
      throw notSupported
    }

    // 两条路都是 404：这个站既没有可用渠道接口、也没开模型广场——它只是不提供
    // 价目来源，不是故障。打上 code 让「可选」调用方（如免费模型认领）能跳过，
    // 而显式点「同步价格」的地方仍然把消息展示给用户。
    const missingBoth =
      channelError &&
      /404/.test(String(channelError.message || '')) &&
      /404/.test(String(error.message || ''))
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
      const combined = isNewApiFamily
        ? `该站没有可用的模型单价来源：可用渠道（${channelError.message}）与模型广场（${error.message}）都不可用，/api/pricing 也没有新版计费表达式`
        : `可用渠道读取失败（${channelError.message}），模型广场也不可用（${error.message}）`
      if (missingBoth) {
        const notSupported = new Error(combined)
        notSupported.code = 'NO_PRICING_SOURCE'
        throw notSupported
      }
      throw new Error(combined)
    }
    if (/404/.test(String(error.message || ''))) {
      const message = isNewApiFamily
        ? '该站没有公开模型单价（模型广场 /api/v1/model-plaza 返回 404；/api/pricing 只有倍率表、没有模型单价）。可在价目表里手动填价。'
        : '该站没有开启模型广场。填一个「令牌」就能读「可用渠道」，那里数据更全。'
      const notSupported = new Error(message)
      notSupported.code = 'NO_PRICING_SOURCE'
      throw notSupported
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
/** 从 JWT exp 推断到期时间（只读，不验签）：响应没带 expires_in 时的兜底 */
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

function parseSetCookieValue(lines, name) {
  const pattern = new RegExp(`(?:^|[,\\s])${name}=([^;,\\s]+)`)
  for (const line of lines || []) {
    const match = pattern.exec(String(line || ''))
    if (match) return match[1]
  }
  return null
}

/**
 * 新版 new-api 的刷新接口：Cookie 里的 HttpOnly `new_api_refresh` 换 access_token。
 * 响应会轮换 Cookie（Set-Cookie），必须把新值一并返回，否则下一次刷新会失效。
 */
async function postNewApiRefresh({ origin, refreshToken, timeoutMs = 12000, browserHeaders = true }) {
  let response
  try {
    response = await fetch(`${origin}/api/user/auth/refresh`, {
      method: 'POST',
      headers: {
        ...browserLikeHeaders(origin, browserHeaders),
        Accept: 'application/json',
        Cookie: `new_api_refresh=${refreshToken}`,
      },
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch (error) {
    if (error?.name === 'TimeoutError') throw new Error(`请求超时（${timeoutMs}ms）：${origin}/api/user/auth/refresh`)
    const cause = error?.cause?.code || error?.code || error?.message || 'unknown'
    throw new Error(`连接失败（${cause}）：${origin}/api/user/auth/refresh`)
  }
  const text = await response.text()
  if (!response.ok) {
    const error = new Error(describeHttpError(response.status, text))
    error.status = response.status
    try {
      const body = JSON.parse(text)
      if (body?.code) error.code = body.code
    } catch { /* 非 JSON 错误体 */ }
    throw error
  }
  let payload
  try {
    payload = JSON.parse(text)
  } catch {
    throw new Error('刷新接口返回的不是 JSON')
  }
  const d = payload?.data ?? payload
  if (payload?.success === false || (payload?.code != null && payload.code !== 0) || !d?.access_token) {
    const error = new Error(payload?.message || '站点刷新响应未返回 access_token，请重新登录')
    if (payload?.code) error.code = payload.code
    throw error
  }
  const setCookies = typeof response.headers.getSetCookie === 'function'
    ? response.headers.getSetCookie()
    : [response.headers.get('set-cookie')].filter(Boolean)
  const rotated = parseSetCookieValue(setCookies, 'new_api_refresh')
  return {
    token: d.access_token,
    refreshToken: rotated || refreshToken,
    expiresAt: tokenExpiresAt(d) || jwtExpiresAt(d.access_token),
    userId: d.user?.id ?? d.user_id ?? d.id ?? null,
    kind: 'new-api',
  }
}

/**
 * 刷新令牌。失败保留 HTTP 状态供编排层决定是否允许重登。
 *   sub2api          POST /api/v1/auth/refresh { refresh_token }
 *   new-api（新版）  POST /api/user/auth/refresh，Cookie: new_api_refresh=<值>
 */
export async function refreshProviderToken({ baseUrl, refreshToken, kind = '', timeoutMs = 12000, browserHeaders = true }) {
  if (!refreshToken) throw new Error('没有可用的刷新令牌')
  if (kind === 'new-api') {
    const origins = originCandidates(baseUrl)
    if (origins.length === 0) throw new Error('站点地址未填写或格式不正确，无法自动续期')
    let lastError = null
    for (const origin of origins) {
      try {
        return await postNewApiRefresh({ origin, refreshToken, timeoutMs, browserHeaders })
      } catch (error) {
        lastError = error
        if (error.status === 409) {
          // 前端也可能正在刷新（AUTH_REFRESH_RACE）：稍等重试一次
          await new Promise((resolve) => setTimeout(resolve, 300))
          try {
            return await postNewApiRefresh({ origin, refreshToken, timeoutMs, browserHeaders })
          } catch (retryError) {
            lastError = retryError
            if (retryError.status === 409) break
          }
        }
        if (lastError?.status === 401 || lastError?.status === 403) break
      }
    }
    throw lastError || new Error('站点刷新失败')
  }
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
        const challenge = new Error('此站登录需要人机验证。请在浏览器里正常登录这个站点，再把登录响应（access_token / refresh_token）导入进来；本工具不做验证码绕过。')
        challenge.code = 'BROWSER_LOGIN_REQUIRED'
        throw challenge
      }
      errors.push(`${flavor}: ${msg.slice(0, 120)}`)
    }
  }
  throw new Error(`登录失败（${errors.join('；')}）`)
}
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

