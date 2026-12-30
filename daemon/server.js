/**
 * 本地 daemon：HTTP API + 静态页。
 * 只绑 127.0.0.1，不做鉴权（个人本机工具）；DSH 插件端（github.com/ZYH1207/dsh-manage-api）复用这些接口。
 */
import { createServer } from 'node:http'
import { once } from 'node:events'
import { readFile } from 'node:fs/promises'
import { join, extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as store from '../core/store.js'
import { normalizeProxyUrl } from '../core/http.js'
import * as fxLib from '../core/fx.js'
import * as inv from '../core/inventory.js'
// 速度样本的保留条数：与 inventory 落盘时用的是同一个常数，别各写一份
import { SPEED_SAMPLE_KEEP } from '../core/speed-profile.js'
// 币种口径的唯一真源：站点价目表的币种由站点声明，不在这里猜
import { declaredPriceCurrency, normalizeCurrency, detectPriceCurrency, currencyDrift, decidePriceCurrency, rateFitCurrency } from '../core/currency.js'
import {
  planCurrencyReconcile,
  applyCurrencyReconcile,
  reconcileCurrencies,
} from '../core/currency-reconcile.js'
import * as pricing from '../core/pricing.js'
// 「单价 ÷ 基准价 = 倍率」的唯一实现（同币种、同峰谷档），价目表与落价都走它
import { deriveQuote, median, ratioFromOffer } from '../core/quote.js'
import * as bench from '../core/benchmark.js'
import * as providers from '../core/providers.js'
// 标价单位实测：发一次最小请求看余额差，唯一不依赖站点自述的判据
import { measureBillingUnit } from '../core/billing-unit.js'
import { scoreOffers, isRoutable, longTermScores, NO_EVIDENCE_QUALITY } from '../core/score.js'
import {
  costProfileOf,
  inputShareOf,
  cacheHitRateOf,
  cacheActualOf,
  blendedWithProfile,
  PROFILE_MIN_SAMPLES,
  DEFAULT_INPUT_SHARE,
  splitCacheSamples,
  CACHE_COLD_GAP_MS,
} from '../core/traffic-profile.js'
import { usageNumbers } from '../core/wire.js'
import { recordCacheSample, readCacheSamples, recentCacheSamples } from '../core/cache-samples.js'
import { classifyFailure, isConnectionError, localNetworkSuspect } from '../core/failure.js'
import { checkRealResponse, estimateRequestTokens } from '../core/quality-signals.js'
import { selectCandidates, listPublicModels, explain } from '../core/router.js'
// 决策侧重（排序偏好）的档位表：前端渲染滑块也读这一份，避免两边各写一套
import { DECISION_MODES, normalizeDecisionMode } from '../core/decision-mode.js'
import {
  splitOffers,
  resolvePool,
  zeroPriceModelsByGroup,
  FREE_PREFIX,
  FREE_BASE_PATH,
} from '../core/free.js'
// 入站协议适配：Anthropic Messages 与 Gemini v1beta 都翻成 OpenAI 再发上游
import * as anthropic from '../core/protocols/anthropic.js'
import * as gemini from '../core/protocols/gemini.js'
import * as responses from '../core/protocols/responses.js'
import { ProtocolError } from '../core/protocols/common.js'
import { rankFreePool } from '../core/rank-free.js'
import * as platforms from '../core/platforms/index.js'
import { recordUsage, usageSummary, tokensUsedByKey, readUsage, localMonthStart } from '../core/usage.js'
import { buildLeaderboards, boardWindowSpecs } from '../core/leaderboards.js'
import { PEAK_WINDOWS, PEAK_SCHEDULE_NOTE, peakStateAt, peakClockLabel } from '../core/peak.js'
import { buildMonitorView, markAlertsRead, markAnnouncementsRead, applySnapshot } from '../core/monitor.js'
import { collectProviderSnapshots } from './monitor-runner.js'
import * as browserSync from '../core/browser/browser-sync.js'
import { probeLongTerm, probeLongTermInBackground } from '../core/browser/longterm-probe.js'
import { runRenewChain } from '../core/browser/renew-chain.js'
import { captureLoginAuto, captureStatus } from '../core/browser/capture-login.js'
import { runBrowserLogin, cancelBrowserLogin, isBrowserLoginActive } from '../core/browser/browser-login.js'
import { clearBrowserProfile } from '../core/browser/chrome-cdp.js'
import { reapOurChrome } from '../core/browser/chrome-reaper.js'
import { runProbes } from './probe-runner.js'
import { REFERENCE_AS_OF, listReference } from '../core/model-prices.js'
import { listPresetSites, listPresetPlatforms } from '../core/catalog.js'

const __dirname = fileURLToPath(new URL('.', import.meta.url))
const WEB_DIR = resolve(__dirname, '../web')

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
}

const MAX_BODY = 1024 * 1024
// 网关的 chat 请求体放宽：长上下文（几十万 token 历史）+ 内嵌图片轻松超 1MB，
// 管理接口的 1MB 上限不该拦住正常的对话请求
const MAX_GATEWAY_BODY = 64 * 1024 * 1024

/** 流式转发的空闲超时：连续这么久没收到上游任何字节，才判定卡死 */
const STREAM_IDLE_MS = 120000

class HttpError extends Error {
  constructor(status, message, extra = null) {
    super(message)
    this.status = status
    // 附加字段会并进错误响应（如 needConfirm）——前端据此决定是否弹确认
    this.extra = extra
  }
}

/**
 * 价格、倍率、限额这类入参必须是非负有限数。
 * 光用 Number() 会把 '' 变成 0、把 'abc' 变成 NaN —— NaN 排进价格排序会让
 * 这个模型莫名其妙变成「最便宜」（比较结果永远是 false），负数同理。
 */
function nonNegative(value, field) {
  if (value === null || value === undefined || value === '') return null
  const n = Number(value)
  if (!Number.isFinite(n)) throw new HttpError(400, `${field}必须是数字`)
  if (n < 0) throw new HttpError(400, `${field}不能是负数`)
  return n
}

/** 文件系统层的 errno：出现这些说明是服务端自己的问题，应当回 500 而不是 400 */
const IO_ERROR_CODES = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOENT', 'ENOSPC', 'EIO', 'EMFILE', 'ENFILE'])

/** 数值参数收敛到 [min, max]；空值/非法值用 fallback（与旧写法 `Number(x) || d` 同语义） */
function clampInt(value, min, max, fallback) {
  const n = Number(value) || fallback
  return Math.min(Math.max(n, min), max)
}

// 站点网络请求的超时（毫秒）：默认值与上限集中定义，别再散落字面量
const SYNC_TIMEOUT_DEFAULT_MS = 15000
const SYNC_TIMEOUT_MAX_MS = 20000
const TOKEN_LIST_TIMEOUT_MS = 20000

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

async function readBody(req, { maxBytes = MAX_BODY } = {}) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) {
      // 超限后要先把剩下的数据读掉，否则连接会被直接掐断，客户端看不到 413
      req.resume()
      throw new HttpError(413, '请求体过大')
    }
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  if (!text.trim()) return {}
  try {
    return JSON.parse(text)
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON')
  }
}

/**
 * 统一入口：探针 + 真实流量 + 时效。三处调用都用这一份，避免口径漂移。
 * promptTokens：本次要转发的请求有多大。真实首字与 prompt 大小强相关
 * （同一站 5 万 token 5.3s、20 万 token 34.9s），所以选站时必须按「本次请求自己的档」
 * 取实测数字，否则等于拿短请求的漂亮数字替长请求作担保。
 */
function scoresFor(db, promptTokens = null) {
  return scoreOffers(db.probes, db.traffic, {
    maxAgeMs: (Number(db.settings.scoreMaxAgeHours) || 6) * 3600 * 1000,
    promptTokens: Number.isFinite(promptTokens) && promptTokens > 0 ? promptTokens : null,
  })
}

// ---- 成本画像（期望成本要用）：输入占比来自 usage.json，命中率来自探针/计费样本。
// 网关每一单都要用这两个数，所以缓存住：读盘只发生在后台刷新，不阻塞请求。
let usageShareCache = { at: 0, share: null, samples: 0 }
let profileCache = { at: 0, map: new Map() }
let cacheSampleCache = { at: 0, rows: [] }

/**
 * 后台刷新逐单缓存样本。60 秒内复用，避免每次选站都重新扫一遍当天文件。
 * 失败沿用上一次：样本少了只会让命中率更靠近先验，不会让转发失败。
 */
async function refreshCacheSamples() {
  if (Date.now() - cacheSampleCache.at < 60 * 1000) return
  try {
    cacheSampleCache = { at: Date.now(), rows: await readCacheSamples() }
    // 新样本进来了，画像缓存立刻作废：否则最多 30 秒内还在用旧命中率，
    // 界面上「实测」来源会晚一拍出现
    profileCache = { at: 0, map: new Map() }
  } catch (error) {
    cacheSampleCache = { ...cacheSampleCache, at: Date.now() }
    console.warn('[缓存样本] 读取失败：', error?.message || error)
  }
}

/** 后台刷新「输入占比」；5 分钟内不重复读盘。失败不抛，沿用上一次的值。 */
async function refreshUsageShare() {
  if (Date.now() - usageShareCache.at < 5 * 60 * 1000) return
  try {
    const usage = await readUsage()
    const info = inputShareOf(usage?.days || {})
    usageShareCache = { at: Date.now(), share: info.share, samples: info.samples }
  } catch {
    usageShareCache = { ...usageShareCache, at: Date.now() }
  }
}

/**
 * 上次成功的站：同一模型最近一条 outcome='ok' / 'ok-cut' 的路由记录。
 * 「ok-cut」是上游已交付完、客户端先关连接（DSH 拿到工具调用就断开的常态），
 * 这一轮内容是完整的，算成功；不算它的话，粘性在这类客户端上形同关闭。
 * 用途只有一个——两条候选价格差很小时优先留在它上面，避免一次抖动就换站、
 * 把上游的前缀缓存全作废（换站省下的钱通常抵不过重算的 prompt）。
 */
function stickyOfferFor(routingRows, model) {
  const rows = Array.isArray(routingRows) ? routingRows : []
  const key = inv.normalizeModelKey(model)
  for (let i = rows.length - 1; i >= 0; i -= 1) {
    const row = rows[i]
    if (!row || (row.outcome !== 'ok' && row.outcome !== 'ok-cut') || !row.chosenOfferId) continue
    if (inv.normalizeModelKey(row.model || '') === key) return row.chosenOfferId
  }
  return null
}

/**
 * 这一单发出去之前，同一条供给最近有没有「热」样本？
 *
 * 用来给逐单缓存样本打标：同一站在 CACHE_COLD_GAP_MS 内刚调用过、prompt 规模相近时，
 * 这一次大概率还是命中缓存的（DeepSeek 前缀缓存窗口约 10 分钟），第一单只有几百 token
 * 就把「固定开销 = prompt − 本地估算」算成天文数字，是报表失真的主要来源。
 * 判据刻意保守：只要没有同规模的近期样本、或近期样本命中率不高，就返回 false。
 *
 * @param {string} offerId
 * @param {number} requestTokens 本次请求的输入 token（0/未知时只按时间判）
 */
export function hasPriors(offerId, requestTokens = 0) {
  if (!offerId) return false
  const now = Date.now()
  // 环形样本最多 2000 条，全取一次比按站过滤更省事，够覆盖最近几小时的全部供给
  const mine = recentCacheSamples(2000).filter((row) => row?.offerId === offerId)
  if (mine.length === 0) return false
  const { warm } = splitCacheSamples(mine)
  if (warm.length === 0) return false
  const last = warm[warm.length - 1]
  if (now - Number(last.at) > CACHE_COLD_GAP_MS) return false
  const tokens = Number(requestTokens) || 0
  // 请求规模比最近那条热样本大不少时，前缀大概率变了（新会话/换了系统提示），按冷启动算
  if (tokens > 0 && tokens > Number(last.prompt || 0) * 1.3) return false
  const cached = Number(last.cached) || 0
  const billed = Math.max(Number(last.prompt) || 0, cached + (Number(last.cacheWrite) || 0))
  return billed > 0 && cached / billed >= 0.2
}

/**
 * 最近 N 天的「实测命中率」——用网关逐单记账算的，不是探针合成值。
 * 这是用户能在界面上对照自己用量的数：`缓存读 ÷ (净输入 + 缓存读 + 缓存写)`。
 *
 * warm / cold 分开统计：`warm: true` 的行是「十分钟内同一站刚热过」的追问
 * （第一单只有几百 token、缓存还没写进去），它们的固定开销不可信，
 * 混进总体会把命中率往下拉。
 */
async function cacheLiveStats({ days = 1, limit = 0 } = {}) {
  let rows = []
  try {
    rows = await readCacheSamples({ days })
  } catch {
    rows = []
  }
  let cachedTokens = 0
  let billedTokens = 0
  let requests = 0
  let coldRequests = 0
  let warmRequests = 0
  const per = new Map()
  for (const row of rows) {
    const prompt = Number(row.prompt) || 0
    const cached = Number(row.cached) || 0
    const write = Number(row.cacheWrite) || 0
    if (prompt <= 0) continue
    const billed = Math.max(prompt, cached + write)
    cachedTokens += cached
    billedTokens += billed
    requests += 1
    if (row.warm === true) warmRequests += 1
    else coldRequests += 1
    const key = row.offerId || row.modelKey || '?'
    const agg = per.get(key) || { offerId: row.offerId || null, modelKey: row.modelKey || '', requests: 0, cachedTokens: 0, billedTokens: 0 }
    agg.requests += 1
    agg.cachedTokens += cached
    agg.billedTokens += billed
    per.set(key, agg)
  }
  const byOffer = [...per.values()]
    .map((x) => ({ ...x, hitRate: x.billedTokens > 0 ? x.cachedTokens / x.billedTokens : null }))
    .sort((a, b) => (b.billedTokens || 0) - (a.billedTokens || 0))
  return {
    windowDays: days,
    requests,
    // 冷启动单：同一站隔了十分钟以上、或前缀变了的那一单，最容易「查出没命中」
    coldRequests,
    // 热样本单：刚调过、还在缓存窗口里，命中率天然偏高，单独计数便于对照
    warmRequests,
    cachedTokens,
    billedTokens,
    hitRate: billedTokens > 0 ? cachedTokens / billedTokens : null,
    byOffer: limit > 0 ? byOffer.slice(0, limit) : byOffer,
    rows: limit > 0 ? rows.slice(-limit) : rows.slice(-200),
  }
}


/**
 * 探针记录平铺成「带 offerId 的行」数组，供 cacheHitRateOf 逐条比对。
 *
 * db.probes 是**数组**（store.js 的 emptyDb 写的是 `probes: []`，
 * inventory.recordProbe 用 push 追加），每条记录自带 offerId。此前这里按 Map 遍历
 * （`Object.entries(db.probes || {})`），数组的 entries 是 `["0", row]`，
 * `Array.isArray(row)` 恒为 false——probeRows 永远是空数组，于是「探针口径的
 * 缓存命中率」在成本画像与成本预览里全都不存在，一律退回先验值。
 *
 * 老库里若还留着 `{offerId: [row, …]}` 的字典形态，这里兼容一下（offerId 从键补）。
 */
function probeRowsOf(db) {
  const probes = db?.probes
  const rows = []
  if (Array.isArray(probes)) {
    for (const row of probes) {
      if (!row || typeof row !== 'object') continue
      // 数组形态下 offerId 是行自带的；缺了就无法归到某条供给，跳过
      if (!row.offerId) continue
      rows.push(row)
    }
    return rows
  }
  if (probes && typeof probes === 'object') {
    for (const [offerId, list] of Object.entries(probes)) {
      if (!Array.isArray(list)) continue
      for (const row of list) {
        if (!row || typeof row !== 'object') continue
        rows.push(row.offerId ? row : { ...row, offerId })
      }
    }
  }
  return rows
}

function costProfilesFor(db) {
  if (Date.now() - profileCache.at < 30 * 1000) return profileCache.map
  const map = new Map()
  const billingSamples = Array.isArray(db.billingSamples) ? db.billingSamples : []
  const probeRows = probeRowsOf(db)
  const inputShare = usageShareCache.share
  const sampleRows = cacheSampleCache.rows
  const profileSettings = costProfileOf(db.settings)
  const useActual = profileSettings.cacheSource === 'actual'
  for (const offer of db.offers || []) {
    const probe = cacheHitRateOf({ offerId: offer.id, probes: probeRows, billingSamples })
    const actual = cacheActualOf({ offerId: offer.id, samples: sampleRows })
    const chosen = useActual ? actual : probe
    map.set(offer.id, {
      cacheHitRate: chosen.rate,
      cacheHitRaw: useActual ? actual.raw : probe.rate,
      cacheHitSource: useActual ? actual.source : probe.source,
      cacheHitLowConfidence: Boolean(chosen.lowConfidence),
      cacheHitProbe: probe.rate,
      cacheHitActual: actual.rate,
      cacheHitWarmSamples: actual.warmSamples,
      cacheHitColdSamples: actual.coldSamples,
      cacheHitWarmTokens: actual.warmTokens,
      inputShare,
    })
  }
  profileCache = { at: Date.now(), map }
  return map
}

/**
 * 平台侧视图：把平台、账号、额度、预计剩余天数拼在一起给前端。
 * 读失败（比如 free.json 被手改坏）不能让整个页面挂掉，所以整体包一层 try。
 */
async function freePlatformState() {
  try {
    // 整个函数只读一次 free.json：此前 listPlatforms/listAccounts/
    // getActiveAccount/daysLeft 各自 readFreeDb，P 个平台 = 2P+2 次全量
    // JSON.parse，而 buildState 是每个写接口和 15 秒轮询的必经之路
    const freeDb = await platforms.readFreeDb()
    const accounts = freeDb.accounts
    // secret 是加密后的 token，绝不该出现在前端状态里；只给一个「有没有」的布尔
    const safeAccounts = accounts.map(({ secret, ...rest }) => ({ ...rest, hasSecret: Boolean(secret) }))
    const enriched = freeDb.platforms.map((platform) => {
      const mine = safeAccounts.filter((a) => a.platformId === platform.id)
      const activeId = freeDb.activeAccount?.[platform.id] || null
      const active = activeId ? accounts.find((a) => a.id === activeId) : null
      const left = platforms.daysLeftInDb(freeDb, active?.id || mine[0]?.id || '')
      // 需要登录的平台（connector 不是 manual）必须有 token 才算「已连接」；
      // 手动平台只要有账号就算——它本来就不发请求。
      const needsLogin = platform.connectorId && platform.connectorId !== 'manual'
      const connected = needsLogin ? mine.some((a) => a.hasSecret) : mine.length > 0
      // 连接器有没有实现签到，决定前端显不显示「签到」按钮
      const connector = platforms.getConnector(platform.connectorId)
      const canCheckin = Boolean(connector && typeof connector.checkin === 'function')
      return {
        ...platform,
        canCheckin,
        accounts: mine,
        activeAccountId: active?.id || null,
        daysLeft: left,
        connected,
      }
    })
    return { platforms: enriched, accounts: safeAccounts }
  } catch (error) {
    return { platforms: [], accounts: [], platformError: error.message || String(error) }
  }
}

/** 站点排名：长期表现（探针 + 真实流量，按时间衰减加权）按站聚合。 */
function buildSiteRanking(providers, paidOffers, longTerm) {
  return providers
    .map((provider) => {
      const stats = paidOffers
        .filter((o) => o.providerId === provider.id)
        .map((o) => longTerm.get(o.id))
        .filter(Boolean)
      if (stats.length === 0) return null
      const avg = (pick) => {
        const values = stats.map(pick).filter((v) => typeof v === 'number')
        return values.length ? values.reduce((a, b) => a + b, 0) / values.length : null
      }
      return {
        providerId: provider.id,
        providerName: provider.name,
        score: Math.round(avg((s) => s.score) ?? 0),
        uptime: avg((s) => s.uptime),
        avgQuality: avg((s) => s.avgQuality),
        avgTtft: Math.round(avg((s) => s.avgTtft) ?? 0) || null,
        modelCount: stats.length,
        probes: stats.reduce((sum, s) => sum + s.total, 0),
        weightedSamples: Math.round(stats.reduce((sum, s) => sum + (s.weightedSamples || 0), 0) * 10) / 10,
        lastAt: stats.map((s) => s.lastAt).sort().pop(),
      }
    })
    .filter(Boolean)
    .sort((a, b) => b.score - a.score)
}

/**
 * 站点「自洽度」：站点公布的 base 价 × 它自己写的分组倍率，是否等于它给出的成交价。
 *
 * 为什么单列一个指标：站点写「×0.05」永远是相对**它自己的 base** 说的，而「算出倍率」
 * 是相对**基准价页**算的。两者分母不同，硬比只会得到假警报——凌风 base 0.3、基准价 2，
 * 站点 ×0.05 算出必然 ×0.0075，差的正是 0.3÷2。真正该报警的是「站点没按自己写的倍率给价」，
 * 比如 GLM 那档写 ×0.25、模型实际按 ×0.2 和 ×0.25 分别卖。
 *
 * @returns {number|null} 该分组内最大的相对偏差（0.05 = 5%），算不出返回 null
 */
function stationDriftOf(byGroup, groupName, groupRate) {
  const drifts = []
  for (const m of byGroup || []) {
    if (inv.normalizeGroup(m.group) !== inv.normalizeGroup(groupName)) continue
    const base = Number(m.inPrice)
    // 只在该条目自己带倍率时才能做这道核对：广场条目常常只给成交价（absoluteIn）
    // 而 inPrice 已经是折后价，再乘一次分组倍率就必然对不上，会造出一堆假警报。
    const rate = Number.isFinite(m.rate) ? Number(m.rate) : null
    if (!Number.isFinite(base) || base <= 0 || rate === null || rate <= 0) continue
    // 成交价：广场条目自带 absoluteIn（已含倍率），渠道条目没有就按 base×率 推
    const actual = Number.isFinite(m.absoluteIn) ? Number(m.absoluteIn) : base * rate
    const expected = base * rate
    if (!(expected > 0)) continue
    // 站点的成交价是四舍五入过的（0.15 × 0.05 = 0.0075，站点写 0.008；1.2 × 0.05 = 0.06 写成 0.064），
    // 所以「绝对差 ≤ 0.0015 或相对差 ≤ 15%」都算一致。真要出问题（倍率没生效）
    // 是两个数量级的差，这里留 15% 足够宽松，也不会把四舍五入报成「没按倍率给价」。
    const tolerance = Math.max(0.0015, expected * 0.15)
    if (Math.abs(actual - expected) <= tolerance) continue
    drifts.push(Math.abs(actual - expected) / expected)
  }
  return drifts.length ? Math.max(...drifts) : null
}

/** 前端站点卡视图：排序 + 脱敏字段 + 免费模型标记。 */
function buildProviderViews(db, freeOffers) {
  // 令牌与余额挂在站点上：它们是「一个后台账号一套」，跟下面挂几个 Key 无关
  // 顺序按 sortOrder（站点卡上的上移/下移），没设过的按创建时间兜底
  return [...db.providers]
    .sort(
      (a, b) =>
        (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0) ||
        String(a.createdAt || '').localeCompare(String(b.createdAt || '')),
    )
    .map((p) => ({
      ...inv.publicProvider(p),
      hasAdminToken: Boolean(p.adminToken),
      adminTokenTail: p.adminTokenTail ?? null,
      paused: Boolean(p.paused),
      // 令牌可用性：'ok' / 'invalid' / null（还没验过）
      tokenStatus: p.tokenStatus ?? null,
      tokenStatusAt: p.tokenStatusAt ?? null,
      tokenStatusMessage: p.tokenStatusMessage ?? null,
      quotaRemaining: typeof p.quotaRemaining === 'number' ? p.quotaRemaining : null,
      currency: p.currency || 'CNY',
      // 生效中的价目表币种（可能是用户声明，也可能是启动时按数据推断的；见 core/currency-reconcile.js）。
      // 和钱包币种 currency 是两件事
      priceCurrency: p.priceCurrency || null,
      // 只有用户显式设过才有值；null 表示「还没定，靠自动推断」
      priceCurrencyDeclared: declaredPriceCurrency(p),
      priceCurrencySource: p.priceCurrencySource || null,
      priceCurrencyVerdict: p.priceCurrencyVerdict || null,
      // 站点价格页上印的符号（$ / ¥）。只是标签：中转站普遍「1 元 = 1 美元额度」，
      // 所以 $0.06 的数字就是 ¥0.06，真正决定换算的是 settings.quotaRate。
      siteLabelCurrency: p.siteLabelCurrency || null,
      // 购汇成本：1 个单位站点数字实际花多少元。null = 用市场汇率（默认）
      billingUnitCny: Number.isFinite(Number(p.billingUnitCny)) && Number(p.billingUnitCny) > 0
        ? Number(p.billingUnitCny)
        : null,
      // 这个数是实测来的还是手填的：probe = 余额实测，manual = 用户手填
      billingUnitSource: p.billingUnitSource || null,
      billingUnitEvidence: p.billingUnitEvidence || null,
      quotaUpdatedAt: p.quotaUpdatedAt ?? null,
      // 登录态：令牌从哪来、什么时候过期、401 时能靠什么续
      adminTokenSource: p.adminTokenSource ?? null,
      adminUserId: p.adminUserId ?? null,
      adminTokenExpiresAt: p.adminTokenExpiresAt ?? null,
      tokenRenewedAt: p.tokenRenewedAt ?? null,
      tokenRenewMethod: p.tokenRenewMethod ?? null,
      tokenRenewError: p.tokenRenewError ?? null,
      tokenRenewAttemptAt: p.tokenRenewAttemptAt ?? null,
      // 站方明确拒绝了刷新令牌（4xx）：再自动续也是白打，卡片要请用户重新导入
      sessionDead: Boolean(p.sessionDead),
      // 'refresh'（有刷新令牌）/ 'login'（账号密码）/ null（不可自动续期）
      renewable: inv.renewModeOf(p),
      // 免费池里这个站有哪几个模型（卡片上标「免费 N」）
      freeModels: freeOffers
        .filter((o) => o.providerId === p.id)
        .map((o) => o.upstreamName || o.modelKey || '')
        .filter(Boolean),
    }))
}

/** 全量模型索引（含被忽略的）与覆盖站点数：忽略模型弹窗要用，不能从过滤后的 offers 推。 */
function buildModelIndex(offers) {
  const counts = new Map()
  for (const offer of offers) {
    if (offer.delistedAt) continue
    const key = offer.modelKey || offer.upstreamName || ''
    if (!key) continue
    counts.set(key, (counts.get(key) || 0) + 1)
  }
  return [...counts.entries()]
    .map(([name, sites]) => ({ name, sites }))
    .sort((a, b) => a.name.localeCompare(b.name))
}

/**
 * 免费池：与付费侧完全隔离。两栏数据分开给，前端不用自己筛。
 * relay 已经由 rankFreePool 排好序并带上 gate / daysLeft——
 * 服务端和前端共用同一份判定，避免两套阈值漂移。
 */
async function buildFreePoolSection(freeOffers, scoreMap, benchmarks, settings) {
  return {
    relay: rankFreePool({
      offers: freeOffers,
      scores: scoreMap,
      benchmarks,
      crossPane: settings.freeCrossPane || 'remaining',
    }).map((row) => ({
      ...row.offer,
      score: row.score,
      gate: row.gate,
      daysLeft: row.daysLeft,
    })),
    // 平台侧数据来自 core/platforms（独立文件 free.json）
    ...(await freePlatformState()),
    crossPane: settings.freeCrossPane || 'remaining',
    allowPaidFallback: Boolean(settings.allowPaidFallback),
  }
}

/** 网关面板视图。 */
function buildGatewaySection(settings) {
  return {
    enabled: Boolean(settings.gateway?.enabled),
    keys: (settings.gateway?.keys || []).map((k) => ({
      id: k.id,
      name: k.name,
      key: k.key,
      enabled: k.enabled,
      monthlyTokenLimit: k.monthlyTokenLimit ?? null,
      note: k.note || '',
      createdAt: k.createdAt,
    })),
  }
}

/**
 * 此刻排序该用峰价还是谷价。
 *
 * 分时段计价的站（INAI / 鑫旺 这类）在夜间是半价，但历史实现一律按峰价排序，
 * 于是「页面第 1 行」（按谷价重排）和「网关会调谁」（按峰价）是两个答案，
 * 夜里还白花近一倍的钱。这里把口径收敛成一个：谷段用谷价，峰段用峰价。
 * 决策页与网关都调它，两边永远同口径——没有开关，按当前时段自动判定。
 */
function routingSlot() {
  return peakStateAt(new Date()) === 'offpeak' ? 'offpeak' : 'peak'
}

/**
 * 此刻排序该用保守价还是实测价。
 *
 * 决策页顶部那个「排序口径」按钮写的就是这个：保守口径按名义单价（不假设缓存命中），
 * 实测口径按每条供给自己的缓存命中率折算成「你实际大概会付多少」。
 * 它以前只管表格怎么排，网关照样按保守价选站，于是「第 1 行最便宜，当前却在第 7 行」。
 * 现在只有一个来源：settings.costBasis，页面和网关都读它。
 */
function routingBasis(settings = {}) {
  return String(settings?.costBasis || '').toLowerCase() === 'measured' ? 'measured' : 'conservative'
}

/** 决策预览：每个模型当前的候选排序，供「智能决策」页展示。 */
function buildDecisions(
  rankedWithCache,
  { paidOffers, providers, credentials, scores, benchmarks, settings, manualOrder, profiles, routing },
) {
  const slot = routingSlot()
  const basis = routingBasis(settings)
  return rankedWithCache.map((group) => {
    const order = manualOrder?.[group.modelKey] || null
    const candidates = selectCandidates({
      offers: paidOffers,
      providers,
      credentials,
      scores,
      benchmarks,
      settings,
      model: group.modelKey,
      order,
      profiles,
      stickyOfferId: stickyOfferFor(routing, group.modelKey),
      stickinessPct: Number(settings?.stickinessPct) || 0,
      slot,
      basis,
    })
    const rankedCandidates = explain(candidates)
    const winner = rankedCandidates.find((c) => c.routable) || null
    return {
      modelKey: group.modelKey,
      candidates: rankedCandidates,
      chosenOfferId: winner?.offerId ?? null,
      chosenProviderName: winner?.providerName ?? null,
      manual: Boolean(order && order.length),
      // 这张表是按哪个时段/成本口径排的：前端拿它标「谷价」「实测」，不再自己猜
      slot,
      basis,
    }
  })
}

/**
 * 免费池的供给来源：**不过滤忽略模型名单**。
 *
 * 口径写在 core/inventory.js#routeableOffers 的注释里：用户忽略某个模型通常是因为
 * 它在付费比价里碍事，而免费额度是另一回事——一起藏会让免费池少掉本来能用的供给。
 * 暂停站点 / 下线模型仍照滤（那两条表示「这条供给不存在」）。
 * 唯一实现收在这里，避免每处调用各写一遍 `{ ignoreModels: false }` 又漏掉一处。
 */
function freePoolOffers(db) {
  return inv.routeableOffers(db, { ignoreModels: false })
}

/**
 * 网关热路径的供给拆分：付费池吃忽略名单（默认），免费池不吃（见上）。
 *
 * 之前 handleChatCompletions 与 gatewayModelRows 各自写了一遍
 * `splitOffers(inv.routeableOffers(db), benchmarks)`——两处都用了默认的
 * ignoreModels:true，于是「被忽略的模型」在免费池里也凭空消失：模型清单里
 * 没有 `free/xxx`，`free/xxx` 请求直接报「免费池里没有这个模型」。
 */
function splitGatewayPools(db, benchmarks) {
  const { paid } = splitOffers(inv.routeableOffers(db), benchmarks)
  const { free } = splitOffers(freePoolOffers(db), benchmarks)
  return { paid, free }
}

/**
 * 组装前端需要的全量视图。
 *
 * `panel: true` 是给 DSH 插件面板用的：那份面板有自己的「忽略模型」名单
 * （`settings.panelIgnoredModels`，只管面板里怎么显示），所以它要看到**全量**在役供给，
 * 由面板自己过滤。路由端名单（`settings.ignoredModels`）在 panel 视图里不参与展示过滤，
 * 否则在网页面板上忽略一个模型就会连带把插件面板的比价/决策也改掉——两份名单必须各走各的。
 * 注意这只影响展示口径；网关路由永远只认 `ignoredModels`（routeableOffers 默认值）。
 */
export async function buildState({ light = false, panel = false } = {}) {
  // 只读视图走 mtime 缓存（网关热路径同一份）：buildState 被 40 个写接口和
  // 15 秒轮询调用，此前每次全量 JSON.parse（db.json 已到 MB 级，约 15ms/次）。
  // 本函数及它调用的评分/比价/决策全部是纯读——约定见 readDbCached 的注释。
  const db = await store.readDbCached()
  const benchmarks = await bench.readBenchmarks()
  // 输入占比来自 usage.json（异步读盘）：等一次再渲染——比价页的折算成本和决策页的
  // 保守价都吃这个数，异步「下一轮才生效」会让两页在刚启动时对不上（几十毫秒的事）。
  await refreshUsageShare()
  const scoreMap = scoresFor(db)
  // 用户开关：放行可疑供给。打开后探针判定不可信/过期的照样参与排序，
  // 由「有效成本 = 价格 ÷ 质量」自己去权衡——质量差的价格会被除上去。
  const allowUntrusted = Boolean(db.settings.allowUntrusted)

  // 探针口径的可信度：没探过的保留（否则新用户永远看不到结论），不可信的算不可信。
  // 快慢不在这里判——首字/速度由体验分按同模型中位折算，绝对毫秒门槛已被删掉
  // （探针量的是 1k 级短请求，真实首字要比它慢 3~4 倍，任何固定上限都会误杀）。
  const probeTrusted = (offerId) => {
    const score = scoreMap.get(offerId)
    if (!score || score.samples === 0) return true
    return isRoutable(score)
  }
  // 实际参与推荐/排序的口径：开关打开就全放行
  const isTrusted = (offerId) => allowUntrusted || probeTrusted(offerId)

  // 免费供给在**数据入口**就切断：比价、概览结论、智能决策一律只看 paid。
  // 不靠渲染层过滤——漏一个分支就会污染「最便宜」的结论。
  // 已下线（delistedAt 有值）的供给保留在库里，但不参与任何展示与路由
  // 已下线 / 被暂停 / 被忽略的过滤收口在 inv.routeableOffers，探针目标也用同一份
  // panel 视图（DSH 插件面板）不看路由端的忽略名单：面板有自己的 settings.panelIgnoredModels，
  // 先把路由端名单放开拿到全量，再按面板名单自己裁一次——两份名单因此完全互不影响。
  const panelIgnored = panel
    ? new Set((Array.isArray(db.settings.panelIgnoredModels) ? db.settings.panelIgnoredModels : []).map(String))
    : null
  const routeable = inv.routeableOffers(db, { ignoreModels: !panel })
  const liveRouteable = panelIgnored && panelIgnored.size
    ? routeable.filter((offer) => !panelIgnored.has(inv.normalizeModelKey(offer.modelKey || offer.upstreamName || '')))
    : routeable
  // 免费池不过滤「忽略模型」：忽略通常是为了在付费比价里藏掉碍事的模型，
  // 而免费额度是另一回事，一起藏会让免费池少掉本来能用的供给。
  // 暂停站点/下线模型仍照滤（见 routeableOffers 的注释）
  const freePoolSource = freePoolOffers(db)

  // 老数据兜底：ratioIn / ratioOut 是后加的字段，早期同步落下的行没有。
  // 站点卡的倍率胶囊、比价页的倍率列、决策页的分组徽章都读它，缺了就会出现
  // 「面板算出 ×0.0075、卡片还写 ×0.05」这种自相矛盾。这里只按「单价 ÷ 基准价」
  // 在内存里补一份视图，不写库、不改价格——不必为了显示让用户把所有站重新同步一遍。
  //
  // ⚠️ 必须写在**副本**上：`store.readDbCached()` 返回的是共享的 db 对象（约定只读）。
  // 以前直接把 offer.ratioIn 写回原对象，等于把「本次算出来的显示值」塞进了进程级缓存：
  // 之后基准价改了（benchmarks 是另一个文件，不会让 db 缓存失效），这一行因为有
  // `Number.isFinite(offer.ratioIn)` 就不再重算，界面一直显示旧倍率。
  // 只复制真正要改的那几行，其余行仍用原对象，保持住下游按引用比对的语义。
  const quoteFx = fxLib.ensureFx(db.settings || {}).rates.CNY
  const ratioView = (offer) => {
    // 手填价的行必须重算：价格是人改的，倍率却是上一次同步按站点价算的，
    // 不改就会出现「卡片写 ×0.0075、实际单价 0.1」这种自相矛盾。
    const manualPrice = offer.priceSource === 'manual-list'
    if (Number.isFinite(offer.ratioIn) && !manualPrice) return offer
    const benchRow = benchmarks[inv.normalizeModelKey(offer.modelKey || offer.upstreamName || '')] || null
    const derived = ratioFromOffer(offer, benchRow, quoteFx)
    if (!derived) return offer
    const view = { ...offer, ratioIn: derived.ratioIn }
    if (Number.isFinite(derived.ratioOut)) view.ratioOut = derived.ratioOut
    return view
  }
  const liveOffers = liveRouteable.map(ratioView)
  const { paid: paidOffers, free: freeOffers } = splitOffers(liveOffers, benchmarks)
  const { free: freeOffersAll } = splitOffers(freePoolSource, benchmarks)

  // 比价页的「标价折算」必须和决策页的保守价同一个数：都按实测输入占比、不看缓存。
  // 以前 rankByModel 不传画像，落回 0.9 的默认输入占比，于是同一个站在两页差一截。
  const { ranked, unpriced } = pricing.rankByModel(
    paidOffers,
    db.settings,
    benchmarks,
    isTrusted,
    usageShareCache.share === null ? {} : { inputShare: usageShareCache.share, cacheHitRate: null },
  )
  const summary = pricing.summarize(
    paidOffers,
    db.settings,
    benchmarks,
    isTrusted,
    usageShareCache.share === null ? {} : { inputShare: usageShareCache.share, cacheHitRate: null },
  )
  // 概览卡的「站点」要能和下面的站点速览对上：速览列全部站点，
  // 而 providerCount 只数「有在售付费供给」的站，所以两个数都下发。
  summary.providerTotal = db.providers.length
  // 被忽略名单藏掉的供给条数：概览写明「另有 N 条在忽略名单里」，
  // 否则用户看到库里一百多条、卡片只有十几条会以为数据丢了。
  summary.ignoredOfferCount = panelIgnored
    ? 0
    : Math.max(0, freePoolSource.length - liveOffers.length)

  const usage = await usageSummary({ days: 30 })
  // 概览「Token / 平均响应」卡：单独取今天 / 近 7 天 / 近 30 天三档，口径用 all
  // （网关流量 + DSH 插件推来的直连用量），否则卡片上的数字和用户实际消耗对不上。
  // usageSummary 读的是内存里的 usage.json，多算两次很便宜。
  const usageTodayAll = await usageSummary({ days: 1, source: 'all' })
  const usage7All = await usageSummary({ days: 7, source: 'all' })
  const usage30All = await usageSummary({ days: 30, source: 'all' })
  // 关注度：有真实用量 > 调过手动顺序 > 探过。headline 优先推你真正在用的模型
  const focusOrder = [
    ...new Set([
      ...Object.entries(usage.byModel || {})
        .sort((a, b) => (b[1].requests || 0) - (a[1].requests || 0))
        .map(([key]) => key),
      ...Object.keys(db.manualOrder || {}),
      ...db.probes.map((p) => p.modelKey).filter(Boolean),
    ]),
  ]

  const topLine = pricing.headline(ranked, db.providers, isTrusted, focusOrder, db.settings)

  // 长期表现：探针 + 真实流量，按时间衰减加权，供概览页排名
  const longTerm = longTermScores(db.probes, db.traffic)
  const siteRanking = buildSiteRanking(db.providers, paidOffers, longTerm)

  const scores = {}
  for (const [offerId, score] of scoreMap) {
    scores[offerId] = {
      ...score,
      // routable 表示「会不会参与路由」，受开关影响
      routable: isTrusted(offerId),
      // probeTrusted 是探针的原始判定，只用于界面打「可疑」标记，不受开关影响
      probeTrusted: probeTrusted(offerId),
    }
  }

  await refreshCacheSamples()
  // 把缓存命中率与延迟挂到比价行上，供前端展示。
  // 命中率优先用「实际口径」（逐单记账 + 冷启动剔除 + 收缩），与决策页一致；
  // 拿不到实测才退回探针中位数——两张表对同一条供给必须说同一个数。
  const profilesForView = costProfilesFor(db)
  // 实测成本：输入占比用真实流量（拿不到才 0.9），命中率用这条供给的实测值，
  // 再按缓存折扣折算输入价。比价页把它单列一列，和上面的「标价折算」并排，
  // 两者差在哪一眼能看出来。
  const measuredProfile = costProfileOf(db.settings)
  const measuredOf = (inCny, outCny, hitRate) =>
    blendedWithProfile({
      inUsdPerMtok: inCny,
      outUsdPerMtok: outCny,
      inputShare: usageShareCache.share === null ? 0.9 : usageShareCache.share,
      hitRate,
      cacheDiscount: measuredProfile.cacheDiscount,
      cacheDiscountEnabled: measuredProfile.cacheDiscountEnabled,
    })
  const rankedWithCache = ranked.map((group) => ({
    ...group,
    rows: group.rows.map((row) => {
      const score = scoreMap.get(row.offerId)
      const prof = profilesForView.get(row.offerId)
      const hitRate = prof?.cacheHitRate ?? score?.cacheHitRate ?? null
      const measured = measuredOf(row.inCnyPerMtok, row.outCnyPerMtok, hitRate)
      const measuredOff =
        row.hasOffPeak && row.offPeakInCnyPerMtok != null
          ? measuredOf(row.offPeakInCnyPerMtok, row.offPeakOutCnyPerMtok, hitRate)
          : null
      return {
        ...row,
        cacheHitSource: prof?.cacheHitSource || (typeof score?.cacheHitRate === 'number' ? 'probe' : null),
        cacheHitRaw: prof?.cacheHitRaw ?? null,
        cacheHitWarmSamples: prof?.cacheHitWarmSamples ?? 0,
        cacheHitLowConfidence: Boolean(prof?.cacheHitLowConfidence),
        cacheHitRate: hitRate,
        measuredCnyPerMtok: measured === null ? null : Math.round(measured * 10000) / 10000,
        measuredOffPeakCnyPerMtok: measuredOff === null ? null : Math.round(measuredOff * 10000) / 10000,
        measuredInputShare: usageShareCache.share,
        ttftMs: score?.ttftMs ?? null,
        avgLatencyMs: score?.latencyMs ?? null,
      }
    }),
  }))

  // 决策预览：每个模型当前的候选排序，供「智能决策」页展示
  const decisions = buildDecisions(rankedWithCache, {
    paidOffers,
    providers: db.providers,
    credentials: db.credentials,
    scores: scoreMap,
    benchmarks,
    settings: db.settings,
    profiles: costProfilesFor(db),
    routing: db.routing,
    manualOrder: db.manualOrder,
  })

  // 成本口径：前端要显示「现在用的是实测输入占比还是固定值」，
  // 否则用户看到有效单价变了却不知道依据从哪来
  const costProfileForView = {
    ...costProfileOf(db.settings),
    inputShareSource: usageShareCache.share === null ? 'default' : 'traffic',
    inputShareSamples: usageShareCache.samples,
    inputShareMeasured: usageShareCache.share,
  }
  // 概览榜单：调用次数 / 性价比 / 质量 / 稳定 / 宝藏 / 余额续航。
  // 口径全部收在 core/leaderboards.js，与比价页、路由器共用同一份
  // 「可信 / 实付」定义，避免两处数字打架。
  // 三个窗口（本周 / 本月 / 近 30 天）一次算完塞给前端，切窗口不用再请求，
  // 也不会出现「切了窗口数字没变」的错觉。
  const windowSpecs = boardWindowSpecs(new Date())
  const usageByWindow = {}
  for (const spec of windowSpecs) {
    usageByWindow[spec.id] = await usageSummary({ days: spec.days, sinceDay: spec.sinceDay })
  }
  const leaderboards = buildLeaderboards({
    windowSpecs,
    usageByWindow,
    siteRanking,
    ranked: rankedWithCache,
    paidOffers,
    providers: db.providers,
    settings: db.settings,
    benchmarks,
    costProfile: costProfileForView,
  })

  const result = {
    settings: db.settings,
    dataDir: store.dataDir(),
    // 决策侧重的档位表：滑块的分段标签、说明文字都以这份为准，
    // 前端不另抄一份，否则改档位要改两处、迟早对不上
    decisionModes: DECISION_MODES,
    decisionMode: normalizeDecisionMode(db.settings.decisionMode),
    // 手动顺序（置顶/拖动落库的那份）：必须给前端一份权威副本。
    // 之前前端只能从 decisions[].candidates 的次序反推，一旦页面按谷价/实测
    // 口径重排过就推不准，表现成「置顶了却没到最上面」。
    manualOrder: db.manualOrder && typeof db.manualOrder === 'object' ? db.manualOrder : {},
    // 成本口径：前端要显示「现在用的是实测输入占比还是固定值」，
    // 否则用户看到有效单价变了却不知道依据从哪来
    costProfile: costProfileForView,
    // 站点卡的「免费 N」徽章与免费池同口径（都不过滤忽略模型），
    // 否则徽章说 2 个、点进去只有 1 个，用户会以为丢数据
    providers: buildProviderViews(db, freeOffersAll),
    verifyNotices: inv.verifyNoticesOf(db.providers),
    credentials: db.credentials.map((c) => {
      // 「算出倍率」= 这把 Key 名下供给的 单价 ÷ 基准价（中位数）。
      // 站点后台给 Key 配的 tokenRate 是另一回事：站点经常改名/改价，
      // 两处不一致时界面必须显示算出来的那个，否则站点卡写 ×0.05、面板写 ×0.0075。
      const own = liveOffers
        .filter((o) => o.credentialId === c.id && Number.isFinite(o.ratioIn) && o.ratioIn > 0)
        .map((o) => o.ratioIn)
      return {
        id: c.id,
        providerId: c.providerId,
        label: c.label,
        group: c.group || '',
        tail: c.tail,
        expiresAt: c.expiresAt,
        // 后台令牌列表里的名字与倍率：完整同步读回来后给站点卡「密钥」栏展示，
        // 免得用户对着 sk-xxx 猜哪把是哪个套餐
        tokenName: c.tokenName || '',
        tokenRate: typeof c.tokenRate === 'number' ? c.tokenRate : null,
        derivedRate: median(own),
      }
    }),
    offers: liveOffers,
    modelIndex: buildModelIndex(db.offers),
    // 免费池：与付费侧完全隔离。两栏数据分开给，前端不用自己筛。
    // 免费池用不过滤「忽略模型」的那份（freeOffersAll），与付费侧的 freeOffers 区分
    freePool: await buildFreePoolSection(freeOffersAll, scoreMap, benchmarks, db.settings),
    benchmarks,
    reference: { asOf: REFERENCE_AS_OF, list: listReference() },
    // 预置目录：只是「省打字」的辅助，不参与逻辑
    catalog: { sites: listPresetSites(), platforms: listPresetPlatforms() },
    ranked: rankedWithCache,
    unpriced,
    decisions,
    summary,
    headline: topLine,
    siteRanking,
    leaderboards,
    // 峰谷：时段口径是官方的（工作日 09-12、14-18 峰，其余含周末谷），
    // 前端据此把「现在峰/谷」标出来，并决定默认展示哪一档价。只读，不参与排序。
    peak: {
      state: peakStateAt(new Date()),
      clock: peakClockLabel(new Date()),
      windows: PEAK_WINDOWS,
      note: PEAK_SCHEDULE_NOTE,
    },
    scores,
    probeTotal: db.probes.length,
    cacheLive: await cacheLiveStats({ days: 1 }),
    gateway: buildGatewaySection(db.settings),
    usage,
    // 当天一张汇总（概览卡用）：input/output/cached 是净值，三者相加才是「今天一共用了多少 token」
    usageToday: { day: usageTodayAll.days[0] || null, ...usageTodayAll.totals },
    // Token 卡的三档区间；一次算好，前端切换只重画不重拉
    usageRanges: {
      today: { day: usageTodayAll.days[0] || null, ...usageTodayAll.totals },
      d7: usage7All.totals,
      d30: usage30All.totals,
    },
    routing: (db.routing || []).slice(-40).reverse(),
  }
  // 轻量版：自动刷新轮询用，只裁 decisions（每模型候选表，最大的一块）。
  // scores 必须保留：概览 / 探针 / 网关页和通知中心都从它派生健康状态，
  // 裁掉的话停在这些页时 15 秒轮询永远不更新评分，界面上「可疑/过期」的标记
  // 一挂就是一整个会话。
  if (light) {
    delete result.decisions
  }
  return result
}

const routes = []
function route(method, pattern, handler) {
  routes.push({ method, pattern, handler })
}

// ------------------------------------------------------------------ 基础

route('GET', /^\/api\/health$/, async () => ({ ok: true, at: new Date().toISOString() }))
route('GET', /^\/api\/state$/, async (ctx) =>
  buildState({ light: ctx.query.get('light') === '1', panel: ctx.query.get('panel') === '1' }),
)

/**
 * 宿主插件（DSH 那一侧）推送它自己观测到的真实用量。
 *
 * 为什么需要：不是所有 DSH 会话都走 ManageAPI 网关——用户可能暂时选了别的渠道，
 * 那部分花掉的钱在界面里完全不可见。插件在 llm/stream 上看到 usage 后推过来，
 * 就能让「今日用量」覆盖全部渠道。
 *
 * 为什么跳过 manage-api：走网关的那部分，网关自己已经记过一次（recordUsage），
 * 插件再推一遍就是同一次请求记两遍账。
 * 分桶口径：keyId 固定 'dsh-plugin'（DSH 插件端写入的桶，字符串保持稳定以免历史数据错桶），providerId 加 'dsh:' 前缀，和网关流量分得开。
 */
route('POST', /^\/api\/ingest\/usage$/, async (ctx) => {
  const body = ctx.body || {}
  const provider = String(body.provider || '').trim()
  const model = String(body.model || '').trim()
  if (!provider || !model) throw new HttpError(400, 'provider 与 model 必填')
  // 走网关的调用网关自己已经记过一次，插件再推一遍就是重复计数。
  // DSH 侧给这个网关起的名字不一定是 manage-api，实测有 dsh-manage-api，
  // 所以按「去掉 dsh- 前缀后是不是 manage-api」来判断。
  if (/^(?:dsh[-_])?manage[-_]?api(?:\/|$)/i.test(provider)) {
    return { ok: true, skipped: 'gateway-managed' }
  }
  const count = (value) => {
    const n = Number(value)
    return Number.isFinite(n) && n > 0 ? Math.round(n) : 0
  }
  const ms = (value) => {
    const n = Number(value)
    return Number.isFinite(n) && n >= 0 ? Math.round(n) : undefined
  }
  await recordUsage({
    keyId: 'dsh-plugin',
    providerId: `dsh:${provider}`,
    model,
    inputTokens: count(body.inputTokens),
    outputTokens: count(body.outputTokens),
    cachedTokens: count(body.cachedTokens),
    cacheCreationTokens: count(body.cacheCreationTokens),
    latencyMs: ms(body.latencyMs),
    ttftMs: ms(body.ttftMs),
    ok: body.ok !== false,
    ts: typeof body.ts === 'string' ? body.ts : undefined,
  })
  return { ok: true, recorded: true }
})


/** 汇率与加权：手工汇率=手动模式；fxAuto 恢复自动；权重 0~1。 */
function applyFxSettings(db, body) {
  const { fxUsdCny, blendInputWeight } = body
  if (fxUsdCny !== undefined) {
    const v = Number(fxUsdCny)
    if (!Number.isFinite(v) || v <= 0) throw new HttpError(400, '汇率必须是正数')
    // 手工填汇率 = 手动模式，自动任务不再覆盖
    db.settings.fx = { ...fxLib.ensureFx(db.settings), rates: { ...fxLib.ensureFx(db.settings).rates, CNY: v }, manual: true, source: 'manual', updatedAt: new Date().toISOString() }
    db.settings.fxUsdCny = v
  }
  // fxAuto: true → 恢复自动拉取
  if (body.fxAuto === true) {
    const fx = fxLib.ensureFx(db.settings)
    fx.manual = false
    db.settings.fx = fx
    db.settings.fxUsdCny = fx.rates.CNY
  }
  if (blendInputWeight !== undefined) {
    const v = Number(blendInputWeight)
    if (!Number.isFinite(v) || v < 0 || v > 1) throw new HttpError(400, '输入权重必须在 0~1 之间')
    db.settings.blendInputWeight = v
  }
}

/** 探针节奏（含「间隔不能超过有效期一半」的自洽校验）。 */
function applyProbeSettings(db, body) {
  if (body.probeIntervalMinutes !== undefined) {
    const v = Number(body.probeIntervalMinutes)
    if (!Number.isFinite(v) || v < 0) throw new HttpError(400, '探测间隔不能为负')
    db.settings.probeIntervalMinutes = v
  }
  if (body.scoreMaxAgeHours !== undefined) {
    const v = Number(body.scoreMaxAgeHours)
    if (!Number.isFinite(v) || v <= 0) throw new HttpError(400, '评分有效期必须大于 0')
    db.settings.scoreMaxAgeHours = v
  }
  // 两个时钟必须自洽：有效期是「允许错过几轮探测」，间隔比有效期还长的话，
  // 每条供给都会在两次探测之间整段过期（之前踩过：间隔和有效期都是 6 小时，
  // 一到点就集体掉出路由池）。这里直接挡住，别让配置自己打自己。
  // 只在本次真的改了这两项时校验——否则旧配置会卡住其它无关设置
  if (body.probeIntervalMinutes !== undefined || body.scoreMaxAgeHours !== undefined) {
    if (db.settings.probeIntervalMinutes > 0) {
      const maxAgeMinutes = (Number(db.settings.scoreMaxAgeHours) || 6) * 60
      if (db.settings.probeIntervalMinutes > maxAgeMinutes / 2) {
        throw new HttpError(
          400,
          `探测间隔（${db.settings.probeIntervalMinutes} 分钟）不能超过评分有效期（${maxAgeMinutes} 分钟）的一半，否则每条供给都会在两轮探测之间过期`,
        )
      }
    }
  }
}

/** 展示与监控类设置：站点单价、免费池偏好、监控节奏、显示币种、余额阈值。 */
function applyDisplaySettings(db, body) {
  // 全局默认站点单价：所有站口径一致时只填一次（如「全部 1:1 充值」填 1）
  if (body.defaultUnitPrice !== undefined) {
    if (body.defaultUnitPrice === null || body.defaultUnitPrice === '') {
      db.settings.defaultUnitPrice = null
    } else {
      const v = Number(body.defaultUnitPrice)
      if (!Number.isFinite(v) || v <= 0) throw new HttpError(400, '默认站点单价必须是正数')
      db.settings.defaultUnitPrice = v
    }
  }
  if (body.allowUntrusted !== undefined) {
    db.settings.allowUntrusted = Boolean(body.allowUntrusted)
  }
  if (body.stickinessPct !== undefined) {
    const v = Number(body.stickinessPct)
    if (!Number.isFinite(v) || v < 0 || v > 1) throw new HttpError(400, '粘性阈值必须是 0~1')
    db.settings.stickinessPct = v
  }
  if (body.costProfile !== undefined) {
    // 成本口径：只接受写明的值，拼错就报错——静默回落会让用户以为自己换了口径
    const raw = body.costProfile || {}
    const current = db.settings.costProfile || {}
    const next = { ...current }
    if (raw.mode !== undefined) {
      const v = String(raw.mode).trim().toLowerCase()
      if (!['expected', 'legacy'].includes(v)) throw new HttpError(400, '成本口径只能是 expected / legacy')
      next.mode = v
    }
    if (raw.inputShare !== undefined) {
      if (raw.inputShare === 'auto' || raw.inputShare === null) {
        next.inputShare = 'auto'
      } else {
        const v = Number(raw.inputShare)
        if (!Number.isFinite(v) || v < 0 || v > 1) throw new HttpError(400, '输入占比必须是 0~1 或 auto')
        next.inputShare = v
      }
    }
    if (raw.cacheDiscount !== undefined) {
      const v = Number(raw.cacheDiscount)
      if (!Number.isFinite(v) || v < 0 || v > 1) throw new HttpError(400, '缓存折扣必须是 0~1')
      next.cacheDiscount = v
    }
    if (raw.cacheDiscountEnabled !== undefined) {
      next.cacheDiscountEnabled = Boolean(raw.cacheDiscountEnabled)
    }
    if (raw.cacheSource !== undefined) {
      const v = String(raw.cacheSource).trim().toLowerCase()
      if (!['actual', 'probe', 'legacy'].includes(v)) {
        throw new HttpError(400, '缓存命中率来源只能是 actual / probe / legacy')
      }
      next.cacheSource = v
    }
    db.settings.costProfile = next
    profileCache = { at: 0, map: new Map() }
  }
  if (body.quality !== undefined) {
    // 体验分开关：关掉就回到「可用率 × 完整性」的老口径，方便对比与回滚
    const raw = body.quality || {}
    const current = db.settings.quality || {}
    const next = { ...current }
    if (raw.experienceEnabled !== undefined) next.experienceEnabled = Boolean(raw.experienceEnabled)
    db.settings.quality = next
  }
  if (body.decisionMode !== undefined) {
    // 只接受写明的档位：拼错 / 手改接口传脏值时报错，而不是静默回落到默认档——
    // 静默回落会让用户以为自己改了偏好、实际还是旧顺序。
    const v = String(body.decisionMode).trim().toLowerCase()
    if (!DECISION_MODES.some((mode) => mode.key === v)) {
      throw new HttpError(400, `决策侧重只能是 ${DECISION_MODES.map((mode) => mode.key).join(' / ')}`)
    }
    db.settings.decisionMode = v
  }
  if (body.freeCrossPane !== undefined) {
    const v = String(body.freeCrossPane)
    if (!['platform', 'relay', 'remaining'].includes(v)) {
      throw new HttpError(400, '免费池跨栏偏好只能是 platform / relay / remaining')
    }
    db.settings.freeCrossPane = v
  }
  if (body.allowPaidFallback !== undefined) {
    db.settings.allowPaidFallback = Boolean(body.allowPaidFallback)
  }
  if (body.monitorIntervalMinutes !== undefined) {
    const v = Number(body.monitorIntervalMinutes)
    if (!Number.isFinite(v) || v < 0) throw new HttpError(400, '监控采集间隔不能为负')
    db.settings.monitorIntervalMinutes = v
  }
  if (body.quotaRate !== undefined) {
    // 额度汇率：1 美元额度 = ? 元人民币。中转站基本都是 1:1，站点价目表上写的
    // $0.06 就是你付的 ¥0.06。改这个只影响「价格怎么显示」，不影响成本核算。
    const v = Number(body.quotaRate)
    if (!Number.isFinite(v) || v <= 0) throw new HttpError(400, '额度汇率必须大于 0')
    db.settings.quotaRate = v
  }
  if (body.displayCurrency !== undefined) {
    const v = String(body.displayCurrency).toUpperCase()
    if (v !== 'CNY' && v !== 'USD') throw new HttpError(400, '显示币种只能是 CNY 或 USD')
    db.settings.displayCurrency = v
  }
  if (body.balanceWarnUsd !== undefined || body.balanceWarnCny !== undefined) {
    // 阈值口径是美元；兼容老前端仍传人民币，按汇率折一次
    const rawUsd = body.balanceWarnUsd
    const rawCny = body.balanceWarnCny
    // 汇率真源在 fx 模块；settings.fxUsdCny 只是兼容镜像
    const fx = Number(fxLib.ensureFx(db.settings).rates.CNY) || 7.2
    const v = rawUsd !== undefined ? Number(rawUsd) : Number(rawCny) / fx
    if (!Number.isFinite(v) || v < 0) throw new HttpError(400, '余额告警阈值不能为负')
    db.settings.balanceWarnUsd = Math.round(v * 100) / 100
  }
}

/** 全局忽略的模型（归一化后去重）。 */
function applyIgnoredModels(db, body) {
  if (body.ignoredModels === undefined) return
  if (!Array.isArray(body.ignoredModels)) throw new HttpError(400, '忽略的模型必须是数组')
  // 归一化后去重：free/glm-5.3 与 glm-5.3 视为同一个模型，忽略一次两边都不再参与
  const list = body.ignoredModels
    .map((name) => (typeof name === 'string' ? inv.normalizeModelKey(name) : ''))
    .filter(Boolean)
  if (list.length > 500) throw new HttpError(400, '最多忽略 500 个模型')
  db.settings.ignoredModels = [...new Set(list)]
}

/** DSH 插件「接入」页的开关：免费池模型是否以 free/ 前缀写进 DSH provider（缺省关）。 */
function applyDshSettings(db, body) {
  if (body.dshFreeModels === undefined) return
  if (typeof body.dshFreeModels !== 'boolean') throw new HttpError(400, 'dshFreeModels 必须是布尔值')
  db.settings.dshFreeModels = body.dshFreeModels
}

/**
 * DSH 插件面板自己的「忽略模型」名单。
 *
 * 和 `ignoredModels` 同名不同范围：这份只决定**插件面板里怎么显示**（比价行、决策候选、
 * 「自动 DSH」模型列表），**不参与路由**——网关、探针、网页版都不看它。
 * 搞成两份是为了让「网页端（路由端）」和「DSH 插件面板」各走各的：
 * 插件里不想看的模型，不该顺带把别的平台接进来的网关模型清单也裁掉。
 */
function applyPanelIgnoredModels(db, body) {
  if (body.panelIgnoredModels === undefined) return
  if (!Array.isArray(body.panelIgnoredModels)) {
    throw new HttpError(400, '面板忽略的模型必须是数组')
  }
  const list = body.panelIgnoredModels
    .map((name) => (typeof name === 'string' ? inv.normalizeModelKey(name) : ''))
    .filter(Boolean)
  if (list.length > 500) throw new HttpError(400, '最多忽略 500 个模型')
  db.settings.panelIgnoredModels = [...new Set(list)]
}

/** 应用设置补丁：分组顺序与原实现一致，逐字段校验与报错文案保持不变。 */
function applySettingsPatch(db, body) {
  applyFxSettings(db, body)
  applyProbeSettings(db, body)
  applyDisplaySettings(db, body)
  applyIgnoredModels(db, body)
  applyPanelIgnoredModels(db, body)
  applyDshSettings(db, body)
  applyCostBasis(db, body)
  applyProxySettings(db, body)
}

/**
 * 出站代理（见 core/http.js）。
 * 允许的值：'' 自动 / 'direct' 强制直连 / 'system' 只跟随系统代理 / http(s)://主机:端口。
 * 只支持 HTTP(S) 代理（Clash / FlClash 的混合端口就是 HTTP 代理）；socks5:// 直接报错，
 * 不静默当成直连——否则用户以为走了代理，实际全直连。
 */
function applyProxySettings(db, body) {
  if (body?.proxyUrl === undefined) return
  const raw = body.proxyUrl === null ? '' : String(body.proxyUrl).trim()
  const parsed = normalizeProxyUrl(raw)
  if (!parsed) {
    throw new HttpError(
      400,
      '代理地址格式不正确：应填 http://主机:端口（如 http://127.0.0.1:7890），只支持 http:// 或 https:// 代理',
    )
  }
  db.settings.proxyUrl = parsed.kind === 'auto' ? '' : parsed.text
}

/**
 * 成本口径（决策页顶部「排序口径」按钮）：conservative 保守价 / measured 实测价。
 * 它不只是显示设置——网关选站也读这一个值，所以改它等于改「谁排第一、谁被调用」。
 * 非法值一律回落保守口径：宁可回到原行为，也不静默切到另一种定价假设。
 */
function applyCostBasis(db, body) {
  if (body?.costBasis === undefined) return
  db.settings.costBasis = String(body.costBasis).toLowerCase() === 'measured' ? 'measured' : 'conservative'
}

route('PATCH', /^\/api\/settings$/, async (ctx) => {
  await store.mutate((db) => applySettingsPatch(db, ctx.body))
  return buildState()
})

// ---------------------------------------------------------------- providers

/** 账号密码登录：拿到的 token 写入 adminToken，下游全部读取逻辑复用。 */
/**
 * 读回这个站已加密保存的账号密码（只读，只走单站点路径）。
 *
 * 用户原话「库里有密码，就让它显示出来呀」：密码框一直留空、只提示「留空 = 沿用已保存的密码」，
 * 于是他空着框点了「自动登录」，它真的拿库里的密码去登录了，他完全不知道库里存了什么。
 * 所以打开弹窗时把存过的那份填回去（界面仍是圆点），他要改就改、不改就直接用。
 *
 * 绝不进 /api/state、绝不进 publicProvider；日志不打印 password 原文。
 */
route('GET', /^\/api\/providers\/([\w-]+)\/login-credential$/, async (ctx) => {
  const db = await store.readDb()
  const provider = (db.providers || []).find((p) => p && p.id === ctx.params[0])
  if (!provider) throw new HttpError(404, '站点不存在')
  const user = provider.loginUserName || null
  // 没存过就如实回空（不回 404：前端分支少一点）
  if (!provider.loginCred) return { user, password: null }
  try {
    const cred = JSON.parse(await store.decryptSecret(provider.loginCred))
    return {
      user: user || (cred && cred.user ? String(cred.user) : null),
      password: cred && cred.password ? String(cred.password) : null,
    }
  } catch {
    // 老数据损坏：给能给的，不让整个面板 500
    return { user, password: null, error: '凭据解不开，请重新填一次' }
  }
})

route('POST', /^\/api\/providers\/([\w-]+)\/login$/, async (ctx) => {
  const { user, password, confirmUnknown } = ctx.body || {}
  if (!user || !password) throw new HttpError(400, '账号和密码都不能为空')
  try {
    const result = await inv.loginWithCredentials(ctx.params[0], {
      user,
      password,
      confirmUnknown: confirmUnknown === true,
    })
    invalidatePricing(ctx.params[0])
    // 登录成功立刻读一次余额并等它写库：返回的 state 直接带新余额，
    // 页面一关框就是新数字，不用等后台采集或手动刷新
    await awaitLoginBalance(ctx.params[0])
    // 令牌刚恢复可用：其余采集（公告 / 分组倍率 / 账单）与续期链继续在后台跑
    collectProviderSnapshots({ providerId: ctx.params[0] }).catch(() => {})
    // 手动登录过一次之后要按「现在到底能不能自己续下去」重新判档，而不是沿用旧结论
    renewAndProbe(ctx.params[0])
    return {
      ...(await buildState()),
      loginResult: { ok: true, kind: result.kind, via: result.via },
    }
  } catch (error) {
    // 系别识别不出、需要用户确认双协议试探：409 + needConfirm，
    // 前端弹确认后带 confirmUnknown 重发
    if (error?.needConfirm) {
      throw new HttpError(409, error.message, { needConfirm: true, evidence: error.evidence || null })
    }
    if (error?.code === 'BROWSER_LOGIN_REQUIRED') {
      throw new HttpError(400, error.message, { browserLoginRequired: true })
    }
    throw error
  }
})

/**
 * 手动登录 / 导入会话 / 浏览器同步成功之后的统一收尾：
 * 先跑一次续期链把能续的都续上，再重探一次把档位与依据更新到最新。
 * 失败不影响已经成功的登录/导入本身，只记日志。
 */
function renewAndProbe(providerId) {
  runRenewChain(providerId, { reason: 'after-login' })
    .catch((error) => console.warn?.(`[续期链] ${providerId} 失败：${error.message}`))
    .finally(() => probeLongTermInBackground(providerId))
}

/** 从本机浏览器（Chrome 系 Local Storage）静默同步该站登录态；无登录态时不动现有令牌。 */
route('POST', /^\/api\/providers\/([\w-]+)\/sync-from-browser$/, async (ctx) => {
  const result = await browserSync.syncProviderFromBrowser(ctx.params[0])
  invalidatePricing(ctx.params[0])
  if (result && result.found) {
    renewAndProbe(ctx.params[0])
    // 浏览器同步成功：异步识别验证码类型（只填空，不阻塞这次同步）
    inv.probeCaptchaKindInBackground(ctx.params[0])
  }
  return { ...result, state: await buildState() }
})

/** 手动「重新尝试全链」：登录 → refresh → 重读 Chrome → 长期令牌 → 只读校验。 */
route('POST', /^\/api\/providers\/([\w-]+)\/renew-chain$/, async (ctx) => {
  const result = await runRenewChain(ctx.params[0], { reason: 'manual' })
  invalidatePricing(ctx.params[0])
  probeLongTermInBackground(ctx.params[0])
  return { ...result, state: await buildState() }
})

/** 一键清理：杀掉所有「我们起的」后台 Chrome（只认我们 profile 目录，绝不碰用户日常 Chrome） */
route('POST', /^\/api\/browser\/cleanup$/, async () => {
  const result = await reapOurChrome({ home: process.env.MANAGE_API_HOME })
  return { ...result, state: await buildState() }
})

/**
 * 清除某站的浏览器 profile（默认保留会话以便下次免登录；用户主动清理时才调）。
 * 清完按 0700 重建空目录，下次启动直接可用。
 */
route('DELETE', /^\/api\/providers\/([\w-]+)\/browser-profile$/, async (ctx) => {
  const dir = clearBrowserProfile(ctx.params[0])
  return { ok: true, profileDir: dir, state: await buildState() }
})

/**
 * 后台登录任务登记：每站一份（新一轮覆盖上一轮），只存在内存里 —— 进程重启即视为 idle。
 * 有了它 POST 才能立刻返回，前端轮询 status 拿进度，不用干等十几秒。
 */
const browserLoginJobs = new Map()

/** 捕获成功后先把余额刷出来（页面轮询马上看到），其余采集随后在后台跑 */
function capturedHook(providerId) {
  return async () => {
    await inv.refreshSiteUnitPrice(providerId).catch(() => null)
    await awaitLoginBalance(providerId)
    collectProviderSnapshots({ providerId }).catch(() => {})
  }
}

/** 起一轮后台登录，结果写回登记表；同一站并发由 runBrowserLogin / 调用方拦。 */
export function startBrowserLoginJob(providerId, options = {}) {
  const startedAt = new Date().toISOString()
  const job = { phase: 'running', startedAt, result: null }
  browserLoginJobs.set(providerId, job)
  const settle = (phase, result) => {
    // 期间被新一轮覆盖时，旧结果不许盖掉新的
    const current = browserLoginJobs.get(providerId)
    if (current !== job) return
    job.phase = phase
    job.result = result
    job.finishedAt = new Date().toISOString()
  }
  try {
    runBrowserLogin(providerId, { logger: console, ...options, onCaptured: options.onCaptured || capturedHook(providerId) })
      .then((result) => settle(result && result.phase ? result.phase : 'unknown', result))
      .catch((error) => settle(
        error && error.code === 'BROWSER_LOGIN_BUSY' ? 'busy' : 'failed',
        {
          phase: error && error.code === 'BROWSER_LOGIN_BUSY' ? 'busy' : 'failed',
          reason: error && error.code === 'BROWSER_LOGIN_BUSY' ? 'busy' : 'browser-error',
          detail: error && error.message ? error.message : String(error),
        },
      ))
  } catch (error) {
    // 同步抛出来的（参数/站点不存在之类）也要落到登记表，别让 status 永远 running
    settle('failed', { phase: 'failed', reason: 'browser-error', detail: error && error.message ? error.message : String(error) })
  }
  return job
}

/**
 * 后台真实 Chrome 自动登录（Turnstile 站的无感方案）。
 *
 * 起一个独立 profile 的 headful Chrome（窗口甩到屏幕外），打开登录页：已经在登录态就
 * 直接读令牌；否则填账号密码提交，让 Turnstile 自己过，拿到令牌导入 + 续期。
 * 过不去（如 rapid）就返回 needs-manual，让前端退回「去验证」。
 *
 * **默认异步**：用户实测「点完之后过了 10 多秒才建好，建好之后又加载了半天才弹窗」——
 * 因为这条路由原来要等浏览器起好、导航完才返回。现在立刻回 starting，进度走 status。
 * 兼容：`?sync=1` 仍走原来的同步行为（返回最终 phase），现有脚本与测试不受影响。
 */
route('POST', /^\/api\/providers\/([\w-]+)\/browser-login$/, async (ctx) => {
  // 允许把「当前输入框里的账号密码」直接带过来（不必先点「登录并启用续期」保存）
  const body = ctx.body || {}
  const credential = body.user && body.password ? { user: body.user, password: body.password } : null
  const manual = body.manual === true
  const wantSync = ctx.query && (ctx.query.get('sync') === '1' || ctx.query.get('sync') === 'true')
  if (wantSync) {
    try {
      const result = await runBrowserLogin(ctx.params[0], {
        logger: console, credential, manual, onCaptured: capturedHook(ctx.params[0]),
      })
      return { ...result, state: await buildState() }
    } catch (error) {
      if (error && error.code === 'BROWSER_LOGIN_BUSY') throw new HttpError(409, error.message)
      throw new HttpError(400, error && error.message ? error.message : String(error))
    }
  }
  // 已经在跑就别再起一个（同一错误语义，前端照旧按 409 处理）
  if (isBrowserLoginActive(ctx.params[0])) {
    throw new HttpError(409, '这个站正在用浏览器登录，等它结束再试')
  }
  const job = startBrowserLoginJob(ctx.params[0], { credential, manual })
  return { phase: 'starting', started: true, at: job.startedAt, state: await buildState() }
})

/** 后台登录进度的对外形状（只含结论字段，绝不含凭据）。 */
export function browserLoginStatusOf(providerId) {
  const job = browserLoginJobs.get(providerId)
  if (!job) return { phase: 'idle' }
  const startedMs = Date.parse(job.startedAt)
  return {
    phase: job.phase,
    startedAt: job.startedAt,
    elapsedMs: Number.isFinite(startedMs) ? Math.max(0, Date.now() - startedMs) : null,
    running: job.phase === 'running',
    result: job.result
      ? {
          phase: job.result.phase || null,
          reason: job.result.reason || null,
          detail: job.result.detail || null,
          expiresAt: job.result.expiresAt || null,
          keepOpen: Boolean(job.result.keepOpen),
          chain: job.result.chain || null,
        }
      : null,
  }
}

/** 后台登录进度：running → captured / needs-manual / cancelled / failed；没跑过就是 idle。 */
route('GET', /^\/api\/providers\/([\w-]+)\/browser-login\/status$/, async (ctx) => {
  return browserLoginStatusOf(ctx.params[0])
})

/**
 * 取消这个站正在跑的后台浏览器登录（用户实测：空密码误点后「转起来了，没有任何取消方式」）。
 * 立刻关掉那个 Chrome，正在跑的 browser-login 会以 phase='cancelled' 收尾，令牌一个字节不动。
 */
route('POST', /^\/api\/providers\/([\w-]+)\/browser-login\/cancel$/, async (ctx) => {
  const cancelled = await cancelBrowserLogin(ctx.params[0])
  if (!cancelled) throw new HttpError(404, '这个站现在没有在跑后台登录')
  // 交人接管期间原请求早就返回了（phase=needs-manual），这里把登记表也落成 cancelled，
  // 前端轮询 status 才能立刻看到「已取消」，而不是一直停在「等你验证」
  const job = browserLoginJobs.get(ctx.params[0])
  if (job && (job.phase === 'running' || job.phase === 'needs-manual')) {
    job.phase = 'cancelled'
    job.result = { ...(job.result || {}), phase: 'cancelled', reason: 'cancelled', keepOpen: false, detail: '你点了取消，已关掉后台浏览器（没有改动任何令牌）' }
  }
  return { ok: true, cancelled: true, state: await buildState() }
})

/**
 * 打开站点让用户在浏览器里过验证，后台自动把新令牌捡回来。
 *
 * 站点（如北辰）登录走 Cloudflare Turnstile，程序登录过不去——但这不该让用户
 * 去复制粘贴：点一下、浏览器里正常登录、回来什么都不用做。
 * 立刻返回 waiting（不阻塞 HTTP），前端用下面的 status 轮询。
 */
route('POST', /^\/api\/providers\/([\w-]+)\/capture-login$/, async (ctx) => {
  try {
    // 先 precheck：浏览器里已有有效登录态就当场返回 captured（用户本来就在登录态里时
    // 不必干等 180 秒）；真的没有才打开浏览器进入 waiting
    const started = await captureLoginAuto(ctx.params[0], { reason: 'manual' })
    return { ...started, state: await buildState() }
  } catch (error) {
    if (error && error.code === 'CAPTURE_BUSY') throw new HttpError(409, error.message)
    throw new HttpError(400, error && error.message ? error.message : String(error))
  }
})

/** 捕获进度：waiting / captured / timeout / idle（只回状态，不含任何令牌） */
route('GET', /^\/api\/providers\/([\w-]+)\/capture-login\/status$/, async (ctx) => {
  const status = captureStatus(ctx.params[0])
  const db = await store.readDb()
  const provider = (db.providers || []).find((p) => p && p.id === ctx.params[0])
  return { ...status, provider: provider ? { id: provider.id, name: provider.name } : null }
})

/** 探测一个站的长期能力：默认只做 A+B（只读 + 只测 refresh），full 才真跑账号登录。 */
route('POST', /^\/api\/providers\/([\w-]+)\/probe-longterm$/, async (ctx) => {
  const full = Boolean(ctx.body && ctx.body.full)
  const probe = await probeLongTerm(ctx.params[0], { full })
  return { ok: true, probe, state: await buildState() }
})

/** User completes the site's browser login, then explicitly imports its session. */
route('POST', /^\/api\/providers\/([\w-]+)\/import-session$/, async (ctx) => {
  try {
    await inv.importProviderSession(ctx.params[0], ctx.body?.session)
  } catch (error) {
    throw new HttpError(400, error.message)
  }
  invalidatePricing(ctx.params[0])
  // 导入会话同样立刻把余额刷出来，页面不用再手动同步
  await awaitLoginBalance(ctx.params[0])
  collectProviderSnapshots({ providerId: ctx.params[0] }).catch(() => {})
  renewAndProbe(ctx.params[0])
  // 导入会话后：异步识别验证码类型（只填空，不覆盖用户标注）
  inv.probeCaptchaKindInBackground(ctx.params[0])
  return buildState()
})

/** 体检站内访问令牌（新版 new-api）：只校验权限，不跑完整同步、不返回令牌原文。 */
route('POST', /^\/api\/providers\/([\w-]+)\/access-token\/probe$/, async (ctx) => {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p && p.id === ctx.params[0])
  if (!provider) throw new HttpError(404, '站点不存在')
  const adminToken = await inv.revealAdminToken(provider.id)
  const baseUrl = inv.apiBaseOf(provider) || provider.siteUrl || ''
  const probe = adminToken
    ? await providers.probeAccessToken({ baseUrl, adminToken })
    : { ok: false, self: false, tokenList: false, reveal: null, userId: null, balanceUsd: null, message: '还没有填写访问令牌' }
  const record = { at: new Date().toISOString(), ...probe }
  await inv.updateProvider(provider.id, { accessTokenCheck: record })
  return { ...(await buildState()), accessTokenCheck: record }
})

/** 显式生成旧版长期令牌，调用者必须确认它会替换旧管理令牌。 */
route('POST', /^\/api\/providers\/([\w-]+)\/long-lived-token$/, async (ctx) => {
  if (ctx.body?.confirmReplace !== true) throw new HttpError(400, '请先确认生成会使该账号旧管理令牌失效')
  await inv.obtainLongLivedToken(ctx.params[0])
  invalidatePricing(ctx.params[0])
  return buildState()
})

route('POST', /^\/api\/providers\/([\w-]+)\/renew-token$/, async (ctx) => {
  const result = await inv.autoRelogin(ctx.params[0], { force: true, ignoreCooldown: true })
  if (!result.ok) throw new HttpError(400, result.reason)
  invalidatePricing(ctx.params[0])
  return buildState()
})

/**
 * 续期探测：**只测 refresh**，绝不触发账号登录（避免人机验证/ALTCHA 与冷却污染）。
 * 失败不覆盖现有有效令牌，只把原因写进 tokenRenewError；面板据此画「长期验证」状态。
 */
route('POST', /^\/api\/providers\/([\w-]+)\/test-renew$/, async (ctx) => {
  return await inv.testTokenRenewal(ctx.params[0])
})



/** 兼容旧前端：session-import 与 renew 两个旧路径保留，内部走同一套新实现。 */
route('POST', /^\/api\/providers\/([\w-]+)\/session-import$/, async (ctx) => {
  const body = ctx.body || {}
  const input = body.session ?? body
  if (input === undefined || input === null || input === '') throw new HttpError(400, '请把站点登录接口返回的内容贴进来（access_token / refresh_token）')
  const result = await inv.importProviderSession(ctx.params[0], input)
  invalidatePricing(ctx.params[0])
  collectProviderSnapshots({ providerId: ctx.params[0] }).catch(() => {})
  renewAndProbe(ctx.params[0])
  inv.probeCaptchaKindInBackground(ctx.params[0])
  return { ...(await buildState()), sessionImport: result }
})

route('POST', /^\/api\/providers\/([\w-]+)\/renew$/, async (ctx) => {
  const result = await inv.autoRelogin(ctx.params[0], { force: true, ignoreCooldown: true })
  if (!result.ok) throw new HttpError(400, result.reason || '续期失败')
  invalidatePricing(ctx.params[0])
  collectProviderSnapshots({ providerId: ctx.params[0] }).catch(() => {})
  return { ...(await buildState()), renew: { ok: true, method: result.method || 'login' } }
})

/** 新增站点：建库后自动探测一次系别（失败不阻断保存）。 */
route('POST', /^\/api\/providers$/, async (ctx) => {
  const created = await inv.createProvider(ctx.body)
  const state = await buildState()
  // 建站后顺手探测一次系别（只读、短超时、失败不阻断保存）：结果写回
  // provider.kind，之后余额/公告/采集都能按系别走确定性路径
  try {
    const detected = await providers.detectProviderKind({ baseUrl: created.baseUrl })
    if (detected.kind && detected.kind !== 'unknown') {
      await inv.updateProvider(created.id, { kind: detected.kind, kindSource: 'auto' })
      const inState = state.providers.find((p) => p.id === created.id)
      if (inState) {
        inState.kind = detected.kind
        inState.kindSource = 'auto'
      }
    } else if (created.kind && created.kind !== 'unknown') {
      // 表单里手选了系别而匿名探测没结果：尊重手选，标 manual（手填的不被自动覆盖）
      await inv.updateProvider(created.id, { kindSource: 'manual' })
      const inState = state.providers.find((p) => p.id === created.id)
      if (inState) inState.kindSource = 'manual'
    }
  } catch {
    /* 探测失败不阻断：kind 保持表单选择或 unknown */
  }
  probeLongTermInBackground(created.id)
  inv.probeCaptchaKindInBackground(created.id)
  return state
})

/** 带令牌识别站点系别：填令牌后前端自动触发（匿名探测不出的站带令牌再探）。 */
route('POST', /^\/api\/providers\/([\w-]+)\/detect-kind$/, async (ctx) => {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === ctx.params[0])
  if (!provider) throw new HttpError(404, '站点不存在')
  // 带令牌识别：部分站的系别特征接口要求登录（匿名 401/403），
  // 优先 adminToken，其次第一把可用的 API Key
  const adminToken = await inv.ensureAdminToken(provider.id)
  const apiKeys = (
    await Promise.all(
      db.credentials
        .filter((c) => c.providerId === provider.id)
        .map((c) => inv.revealSecret(c.id)),
    )
  ).filter(Boolean)
  const auth = adminToken || apiKeys[0] || ''
  const detected = await providers.detectProviderKind({ baseUrl: inv.apiBaseOf(provider), adminToken: auth })
  await inv.updateProvider(provider.id, { kind: detected.kind, kindSource: 'auto' })
  return {
    ...(await buildState()),
    kindResult: { kind: detected.kind, evidence: detected.evidence },
  }
})

route('PATCH', /^\/api\/providers\/([\w-]+)$/, async (ctx) => {
  await inv.updateProvider(ctx.params[0], ctx.body)
  // 换令牌后价格表必须重取，否则还是按旧令牌的结果缓存 5 分钟
  if (ctx.body?.adminToken !== undefined) invalidatePricing(ctx.params[0])
  return buildState()
})

route('DELETE', /^\/api\/providers\/([\w-]+)$/, async (ctx) => {
  await inv.deleteProvider(ctx.params[0])
  invalidatePricing(ctx.params[0])
  return buildState()
})

// 拖拽排序：一次把整份顺序落盘，比逐个 PATCH 少一堆中间态
route('POST', /^\/api\/providers\/reorder$/, async (ctx) => {
  const ids = Array.isArray(ctx.body?.ids) ? ctx.body.ids.map(String) : []
  await inv.reorderProviders(ids)
  return buildState()
})

// -------------------------------------------------------------- credentials

route('POST', /^\/api\/credentials$/, async (ctx) => {
  await inv.createCredential(ctx.body)
  return buildState()
})

route('DELETE', /^\/api\/credentials\/([\w-]+)$/, async (ctx) => {
  await inv.deleteCredential(ctx.params[0])
  return buildState()
})

// ------------------------------------------------------- 同步模型 / 余额

/**
 * 从站点价目表认领「真零元」的模型，补进各自分组。
 *
 * 为什么需要这一步：不少中转站的 `/v1/models` 对免费分组返回空列表
 * （codexpert 的 `免费模型` 组就是 `{"data":[]}`），光靠 Key 同步永远建不出这些行；
 * 价目表是唯一能看到「这一组里有哪些模型、哪些是真零元」的地方。
 * 认领之后：
 *   · 零元模型成为供给行（价格 0），免费页与 `/free/v1` 才能路由到
 *   · 该组里价目表已经不再列出的旧行被标下线（替代「本站已经不存在的免费模型」）
 *   · 探测会覆盖它们（见 core/probe-policy.js 的 withFreeTargets）
 *
 * 读不到价目表不算同步失败：返回 `{ error }`，付费模型照常同步。
 *
 * @returns {Promise<{added:number,revived:number,repriced:number,delisted:number,groups:Array}|{error:string}>}
 */
async function adoptFreeOffersFromPricing(provider, credentials = [], options = {}) {
  try {
    const pricing = options.pricing || (await loadProviderPricing(provider.id, {
      fresh: false,
      prefetchedPricing: options.prefetchedPricing || null,
    })).pricing
    const byGroup = pricing?.byGroup || []
    if (byGroup.length === 0) return { added: 0, revived: 0, repriced: 0, delisted: 0, groups: [] }

    const listedByGroup = new Map()
    for (const model of byGroup) {
      if (!model?.group || !model?.name) continue
      if (!listedByGroup.has(model.group)) listedByGroup.set(model.group, [])
      listedByGroup.get(model.group).push(model.name)
    }

    const summary = { added: 0, revived: 0, repriced: 0, delisted: 0, groups: [] }
    for (const [group, zeroModels] of zeroPriceModelsByGroup(byGroup)) {
      // 组里的模型得用「属于这个分组」的 Key 才调得动；找不到就挂空（只展示、不路由）
      const owner =
        credentials.find((c) => inv.normalizeGroup(c.group || '') === inv.normalizeGroup(group)) || null
      const saved = await inv.adoptFreeOffers(provider.id, {
        credentialId: owner?.id || null,
        group,
        zeroModels,
        listedModels: listedByGroup.get(group) || [],
      })
      summary.added += saved.added
      summary.revived += saved.revived
      summary.repriced += saved.repriced
      summary.delisted += saved.delisted
      if (zeroModels.length > 0) {
        summary.groups.push({
          group,
          credentialId: owner?.id || null,
          models: zeroModels.map((m) => m.name),
          added: saved.added,
          revived: saved.revived,
          repriced: saved.repriced,
          delisted: saved.delisted,
        })
      }
    }
    return summary
  } catch (error) {
    // 站点既没开可用渠道、也没开模型广场：这不是同步失败，只是没有免费模型可认领。
    // 报成 error 会让每次完整同步都顶一条红字，用户以为同步坏了。
    if (error?.code === 'NO_PRICING_SOURCE') {
      return { added: 0, revived: 0, repriced: 0, delisted: 0, groups: [], skipped: 'no-pricing-source' }
    }
    return { error: error.message || String(error) }
  }
}

route('POST', /^\/api\/providers\/([\w-]+)\/sync$/, async (ctx) => {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === ctx.params[0])
  if (!provider) throw new HttpError(404, '站点不存在')
  // 同步模型时把该站**所有** Key 都试一遍，取并集。
  // 只试第一个 Key 是个坑：加了一把新 Key 之后，同步用的还是那把旧的，
  // 旧的过期了就会「明明填了新 Key 却拉不到模型」。
  const targets = ctx.body.credentialId
    ? db.credentials.filter((c) => c.id === ctx.body.credentialId)
    : db.credentials.filter((c) => c.providerId === provider.id)
  if (targets.length === 0) throw new HttpError(400, '该站点还没有 Key，先添加一个')

  const previous = new Set(
    db.offers.filter((o) => o.providerId === provider.id).map((o) => o.upstreamName),
  )

  // 逐把 Key 同步，各自带自己的分组——不能先并集再统一塞进第一把的分组，
  // 否则两把 Key 属于不同分组时，模型会挂到错误的分组上，行数也会虚高。
  //
  // 拉取并行、写盘串行：串行拉取时最坏情况是「N 把 Key × 超时」，
  // 两把就能等一分半；而 mutate 是读-改-写，并发写会互相覆盖。
  const startedAt = Date.now()
  const syncTimeoutMs = Math.min(Number(db.settings.probeTimeoutMs) || SYNC_TIMEOUT_DEFAULT_MS, SYNC_TIMEOUT_MAX_MS)
  // 价目表公布了分组时，按「分组 → 模型」过滤 /v1/models 返回的跨组模型
  const groupModelNames = new Map()
  try {
    const loaded = await loadProviderPricing(provider.id, { fresh: false })
    for (const m of loaded.pricing.byGroup || []) {
      if (!m?.group || !m?.name) continue
      const g = inv.normalizeGroup(m.group)
      if (!groupModelNames.has(g)) groupModelNames.set(g, new Set())
      groupModelNames.get(g).add(inv.normalizeModelKey(m.name))
    }
  } catch { /* 没有价目表就不做分组过滤 */ }
  const fetched = await Promise.all(
    targets.map(async (credential) => {
      const apiKey = await inv.revealSecret(credential.id)
      if (!apiKey) {
        return { credential, error: 'Key 解密失败，可能是 master.key 被替换过' }
      }
      try {
        const result = await providers.listModels({
          baseUrl: inv.apiBaseOf(provider),
          apiKey,
          timeoutMs: syncTimeoutMs,
        })
        let models = result.models
        const allowed = groupModelNames.get(inv.normalizeGroup(credential.group || ''))
        if (allowed && allowed.size > 0) {
          models = models.filter((name) => allowed.has(inv.normalizeModelKey(name)))
        }
        return { credential, models, rawCount: result.models.length }
      } catch (error) {
        return { credential, error: error.message || String(error) }
      }
    }),
  )

  const allModels = new Set()
  const failures = []
  const keyErrors = []
  const perKey = []
  let added = 0
  let removedTotal = 0

  for (const row of fetched) {
    if (row.error) {
      // 先攒着：等认领跑完再决定这句话是「失败」还是「说明」——
      // 免费分组本来就不给 /v1/models，报成失败会让用户以为同步坏了
      keyErrors.push({ credential: row.credential, error: row.error })
      continue
    }
    const saved = await inv.syncOffers(
      provider.id,
      row.credential.id,
      row.models,
      row.credential.group || '',
    )
    // 拉到了模型才敢标：空响应多半是站点抽风，不是「模型全下线了」
    const pruned =
      row.models.length > 0
        ? await inv.markDelisted(provider.id, row.credential.id, row.models, row.credential.group || '')
        : { delisted: 0, revived: 0 }
    added += saved.added
    removedTotal += pruned.delisted
    for (const name of row.models) allModels.add(name)
    perKey.push({
      credentialId: row.credential.id,
      label: row.credential.label,
      group: row.credential.group || '',
      count: row.models.length,
      removed: pruned.delisted,
      // 复活现在由 syncOffers 当场摘标记（revived），markDelisted 只负责标记消失的；
      // 两者相加保持「本次同步复活了几个」的口径不变
      revived: (saved.revived || 0) + pruned.revived,
    })
  }

  // 从价目表认领真零元的模型（/v1/models 看不到的那种），见函数注释
  const freeAdopted = await adoptFreeOffersFromPricing(provider, targets)

  // 免费分组不开放 /v1/models 是常态：这些 Key 的「没返回任何模型」不是同步失败，
  // 而是「模型是从价目表认领的」。报成错误会让人以为同步坏了（免费页有东西、
  // 列表却是空的，看着像自相矛盾），所以改写成说明。
  const adoptedGroups = new Map(
    (freeAdopted?.groups || []).map((entry) => [inv.normalizeGroup(entry.group), entry]),
  )
  const notes = []
  for (const item of keyErrors) {
    const adopted = adoptedGroups.get(inv.normalizeGroup(item.credential.group || ''))
    if (adopted) {
      notes.push(
        `${item.credential.label}：/v1/models 没返回模型（该站对这个分组不开放），已按价目表认领 ${adopted.models.length} 个免费模型`,
      )
    } else {
      failures.push({ label: item.credential.label, error: item.error })
    }
  }

  if (allModels.size === 0 && !(freeAdopted?.groups?.length > 0)) {
    throw new HttpError(
      502,
      `所有 Key 都拉不到模型：${failures.map((f) => `${f.label}: ${f.error}`).join(' | ')}`,
    )
  }

  const elapsedMs = Date.now() - startedAt
  const list = [...allModels]

  const current = new Set(list)
  const state = await buildState()
  return {
    ...state,
    sync: {
      providerId: provider.id,
      fetched: list.length,
      added,
      removed: [...previous].filter((name) => !current.has(name)),
      pruned: removedTotal,
      elapsedMs,
      keysUsed: perKey.length,
      keysTotal: targets.length,
      // 每把 Key 各自拉到几个模型——总数是并集，用户看到「11 个」时能对上账
      perKey,
      failures,
      // 「不是失败、但值得说一句」的：免费分组的模型来自价目表而非 /v1/models
      notes,
      // 从价目表认领的免费模型（`/v1/models` 看不到的那种），没有价格表时为 null
      freeAdopted,
    },
  }
})

// ------------------------------------------------------------ 完整同步
//
// 一个站点从「点登录 / 填令牌」到「价格能用于选站」要跨好几步：
//   站点自述 → 后台令牌列表 → 同步模型 → 认分组 → 落倍率 → 读余额 → 对齐币种
// 这些以前散在卡片上的几个按钮里，用户得逐个点、还得知道先点哪个；漏一步价格就是旧的。
// 这里串成一个接口，并把「上游本来就会返回、我们以前丢掉」的东西一并存下来：
//   · /api/status 的站名 / 版本 / 计费单位 / 客服链接      → provider.siteName 等
//   · /api/pricing 的分组倍率                              → provider.siteGroups（补缺失分组）
//   · 后台令牌列表的 name / rate / 我们还没导入的 Key      → credential.tokenName/tokenRate + 自动导入
//   · 余额（含 via）                                       → provider.quotaRemaining + 监控曲线
// 每个阶段独立容错：某一步读不到只进报告，不影响其它步骤；真正写坏数据的地方为零——
// 价格仍只经由 inv.applySitePricing（经 applyPricingRow）落，币种仍走同一个 reconcile。
route('GET', /^\/api\/providers\/([\w-]+)\/price-list$/, async (ctx) => {
  // 只读：这个站「我这几把 Key 所在分组」里有哪些模型、各自什么价。
  // 价目表默认只列已经建了 offer 的模型，这里把同分组的其余模型补上，
  // 让人一眼看出「这个分组还能买什么、值不值得接进来」。
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === ctx.params[0])
  if (!provider) throw new HttpError(404, '站点不存在')
  const creds = db.credentials.filter((c) => c.providerId === provider.id)
  const ownGroups = [...new Set(creds.map((c) => String(c.group || '').trim()).filter(Boolean))]
  // ?group= 用来「预览别的档」：面板里点某个分组名，就能先看清那一档有哪些模型、什么价，
  // 再决定要不要切过去。不传就只列自己 Key 所在的分组。
  const previewGroup = String(ctx.query?.get('group') || '').trim()
  const keyGroups = previewGroup ? [previewGroup] : ownGroups
  const previewing = Boolean(previewGroup && !ownGroups.some((g) => inv.normalizeGroup(g) === inv.normalizeGroup(previewGroup)))
  if (!keyGroups.length) return { providerId: provider.id, keyGroups, ownGroups, groups: [], error: null }

  const offers = db.offers.filter((o) => o.providerId === provider.id)
  const offerKeys = new Set(offers.map((o) => inv.normalizeModelKey(o.modelKey || o.upstreamName || '')))
  // 判断「这个模型有没有谷价档」要看基准价里配没配谷价（基准价在 benchmarks.json，不在 db.json）
  const benchmarks = await bench.readBenchmarks()
  // 站点报价币种 + 汇率：倍率必须「同币种相除」才算得准（core/quote.js 负责折算）
  const siteCurrency = declaredPriceCurrency(provider)
  const fx = fxLib.ensureFx(db.settings || {}).rates.CNY
  // 读价可疑的判据与 full-sync 那段保持一致：只给理由，不猜数——
  // 猜一个数字比缺价更糟，用户会照着错价去比价。
  const probedUnit = Number(provider.billingUnitCny)
  const unitKnown = Number.isFinite(probedUnit) && probedUnit > 0
  const labelsUsd = String(provider.siteLabelCurrency || '').toUpperCase() === 'USD'
  const suspectReasonOf = (offer) => {
    if (!offer) return null
    if (offer.priceSource === 'manual-list') return null
    const codes = Array.isArray(offer.priceAudit?.codes) ? offer.priceAudit.codes : []
    if (codes.includes('currency-suspect')) return '站点给的数字和它的币种/官方价自相矛盾，按人民币读可能高估或低估'
    if (unitKnown && Math.abs(probedUnit - 1) > 0.2) {
      return `实测成本口径是 ×${probedUnit}，页面数字不是「1 元」，要乘这个系数才是实付`
    }
    if (!unitKnown && labelsUsd) return '站点价格页按 $ 标价，但成本口径还没实测过——不确定页面数字是「1 元」还是「1 美元」'
    if (codes.includes('unit-unverified') && offer.pricingMode === 'manual') {
      return '这条价是「站点原价 × 分组倍率」推出来的，没能用成交价或余额反推单位'
    }
    return null
  }

  let pricing = null
  let error = null
  try {
    // 有的站在令牌失效时会把请求挂住（不是立刻 401），给个上限，别让价目表转圈
    pricing = (await Promise.race([
      loadProviderPricing(provider.id),
      new Promise((_, reject) => setTimeout(() => reject(new Error('站点价目表读取超时（8 秒）')), 8000)),
    ])).pricing
  } catch (e) {
    // 站点没开价目表接口、令牌过期都可能是原因：把原始信息带回去，前端降级成只显示已接入的
    error = e.message || String(e)
  }

  const norm = inv.normalizeGroup
  // 手工价：站点没给价（或给错价）时用户自己填的成交价，按 provider → 分组 → 模型 存着
  const manualAll = db.settings.priceListManual?.[provider.id] || {}
  const ignoredKeys = new Set((db.settings.ignoredModels || []).map((k) => inv.normalizeModelKey(k)))
  const offerByKey = new Map(
    offers
      .filter((o) => !o.delisted)
      .map((o) => [inv.normalizeModelKey(o.modelKey || o.upstreamName || ''), o]),
  )
  const groups = []
  // 分组倍率有两个出处：实时价目表（plaza/channels）与同步时存档的 provider.siteGroups
  // （来自 /api/pricing 或 groups/available）。两个清单口径不同、条数也不同，
  // 以前这里只查前者，于是「同步认得、价目表查不到」的分组直接按 ×1 不打折显示
  // （凌风 0.03 倍率的分组被显示成原价就是这么来的）。两处都查，实时优先。
  const siteGroupRate = new Map(
    (provider.siteGroups || [])
      .filter((g) => g && g.name && Number.isFinite(g.rate))
      .map((g) => [norm(g.name), g.rate]),
  )
  for (const name of keyGroups) {
    const key = norm(name)
    const liveRate = pricing?.groups?.find((g) => norm(g.name) === key)?.rate
    const storedRate = siteGroupRate.get(key)
    const rate = Number.isFinite(liveRate) ? liveRate : (Number.isFinite(storedRate) ? storedRate : null)
    const rateKnown = Number.isFinite(rate) && rate > 0
    const rateSource = Number.isFinite(liveRate) ? 'pricing' : Number.isFinite(storedRate) ? 'siteGroups' : null
    const mul = rateKnown ? rate : 1
    // channels 站给的是「平台上架了什么模型」的目录，分组条目里没有模型清单，
    // 所以 (分组 × 模型) 是笛卡尔积：秋 API 这个分组实际只有 2 个模型，接口把整个
    // 平台的 46 个都摊了进来。这类站的行只能来自「这个 Key 自己拉到的模型」，
    // 目录只用来查原价（下面 offer 兜底块会用到）。
    const catalog = pricing?.catalog === true
    const rows = catalog ? [] : (pricing?.byGroup || []).filter((m) => m.group && norm(m.group) === key)
    const manual = manualAll
    const models = []
    const seenKeys = new Set()
    const pushModel = (modelName, modelKey, inBase, outBase, peakMultiplier = null) => {
      const offer = offerByKey.get(modelKey) || null
      // 手填价是按「分组」存的：预览别的档时，不能拿当前档的手填价盖住那一档的站点价，
      // 否则用户看到的是「别的档的价 + 这一档的倍率」，两句话互相矛盾。
      const manualRaw = manual[modelKey] || null
      const manualEntry = manualRaw && (!manualRaw.group || norm(manualRaw.group) === key) ? manualRaw : null
      const round = (v) => (Number.isFinite(v) ? Math.round(v * 10000) / 10000 : null)
      // 显示价：手填 > 已接入 offer 的成交价 > 站点原价 × 分组倍率
      const manualIn = Number.isFinite(manualEntry?.in) ? manualEntry.in : null
      const manualOut = Number.isFinite(manualEntry?.out) ? manualEntry.out : null
      // 分不分峰谷是「这家站、这条供给」自己的事：
      // 只有站点标价本身就是谷价（peakBasis=offpeak），或这条供给已经存了谷价（offPeakIn/Out 来自站点价目表或手填），
      // 才算有谷价档。基准价里有谷价 ≠ 这家站按峰谷收（秋按 2/8 卖就是单档）。
      const offPeak = Boolean(
        (offer &&
          (offer.peakBasis === 'offpeak' ||
            Number.isFinite(offer.offPeakIn) ||
            Number.isFinite(offer.offPeakOut))) ||
          (manualEntry && (Number.isFinite(manualEntry.offIn) || Number.isFinite(manualEntry.offOut))),
      )
      // 单价 = 站点原价 × 站点分组倍率（这是站点实际扣的钱，唯一事实）
      const unitIn = rateKnown && Number.isFinite(inBase) ? round(inBase * mul) : null
      const unitOut = rateKnown && Number.isFinite(outBase) ? round(outBase * mul) : null
      // 倍率**不读站点**：单价 ÷ 基准价页的同档价（同币种），见 core/quote.js。
      // 站点账面 rate_multiplier 只放在 group.rate 里做「对不对得上」的校验
      const quote = deriveQuote({
        siteIn: unitIn,
        siteOut: unitOut,
        siteCurrency,
        bench: benchmarks[modelKey] || null,
        peakMultiplier,
        fx,
      })
      const baseIn = unitIn
      const baseOut = unitOut
      // 只有「这条供给确实属于正在显示的这一档」时才拿它的成交价；预览别的档时用站点价算出来
      const ownOffer = offer && norm(offer.group || '') === key ? offer : null
      const inPrice = manualIn ?? (Number.isFinite(ownOffer?.inPrice) ? ownOffer.inPrice : quote.inPrice)
      const outPrice = manualOut ?? (Number.isFinite(ownOffer?.outPrice) ? ownOffer.outPrice : quote.outPrice)
      // 手填价的行，倍率必须按「手填价 ÷ 基准价」重算：否则会出现
      // 「价格是我填的、倍率还是站点算的」两套口径，改完价看着像没生效。
      let ratioIn = quote.ratioIn
      let ratioOut = quote.ratioOut
      if (Number.isFinite(manualIn) && manualIn > 0) {
        const manualQuote = ratioFromOffer(
          { inPrice: manualIn, outPrice: manualOut ?? manualIn, currency: siteCurrency },
          benchmarks[modelKey] || null,
          fx,
        )
        if (manualQuote) {
          ratioIn = manualQuote.ratioIn
          ratioOut = manualQuote.ratioOut
        }
      }
      models.push({
        model: modelName,
        modelKey,
        inBase,
        outBase,
        inPrice,
        outPrice,
        // 倍率：派生值。null = 基准价页没有这个模型（不许拿 1 顶替）
        ratioIn,
        ratioOut,
        benchIn: quote.benchIn,
        benchOut: quote.benchOut,
        benchCurrency: quote.benchCurrency,
        // 峰谷：站点用 time_pricing 声明过就是「标价=谷价、峰价=标价×N」
        peakMultiplier: quote.peakMultiplier,
        peakIn: quote.peakMultiplier ? quote.inPrice : null,
        peakOut: quote.peakMultiplier ? quote.outPrice : null,
        // 这个模型本身有没有谷价档：基准价里配了 offPeak 才有，没配就是单档价
        offPeak,
        // 谷价：手填优先，其次是 offer 上已经折出来的那档；都没填时前端显示「自动」
        offIn: Number.isFinite(manualEntry?.offIn)
          ? manualEntry.offIn
          : (ownOffer?.offPeakInPrice ?? quote.offPeakIn ?? null),
        offOut: Number.isFinite(manualEntry?.offOut)
          ? manualEntry.offOut
          : (ownOffer?.offPeakOutPrice ?? quote.offPeakOut ?? null),
        hasOffer: Boolean(ownOffer),
        offerId: ownOffer?.id || null,
        ignored: ignoredKeys.has(modelKey),
        manual: Boolean(manualEntry),
        editedAt: manualEntry?.editedAt || null,
        // 读价可疑时给一句理由（界面挂「可疑」徽标，点它直接进手填）；不猜数
        suspect: ownOffer ? suspectReasonOf(ownOffer) : null,
      })
      seenKeys.add(modelKey)
    }
    for (const m of rows) {
      const modelKey = inv.normalizeModelKey(m.name)
      pushModel(
        m.name,
        modelKey,
        Number.isFinite(m.inPrice) ? m.inPrice : null,
        Number.isFinite(m.outPrice) ? m.outPrice : null,
        Number(m.peakWindows?.maxMultiplier) > 1 ? Number(m.peakWindows.maxMultiplier) : null,
      )
    }
    // 站点这次没返回、但用户手填过价的模型也要列出来（按手填时记住的分组归位），否则填完就消失
    for (const [modelKey, entry] of Object.entries(manual)) {
      if (seenKeys.has(modelKey)) continue
      if (entry.group && norm(entry.group) !== key) continue
      pushModel(entry.model || modelKey, modelKey, null, null)
    }
    // 分组倍率取「该分组各模型派生倍率的中位数」：个别模型可能是按次计费或
    // 站点定价异常，中位数比平均值稳。站点账面 rate 单独放在 siteRate 里，
    // 界面可以并排显示「站点说 ×0.06 / 实测 ×0.06」，对不上就是站点改了价
    const derivedRate = median(models.map((m) => m.ratioIn).filter((v) => v > 0))
    // 「对不对得上」只比站点自己那套账（base×它写的倍率 = 它给的价）。
    // 拿 derivedRate 去比站点 rate 是错的：分母不同（站点 base ≠ 基准价），
    // 凌风 base 0.3 / 基准价 2 会永远显示「对不上」，那是站点定价策略不是我们算错。
    const drift = stationDriftOf(pricing?.byGroup, name, rate)
    groups.push({
      group: name,
      // 兼容老界面：rate 仍是站点账面倍率（读不到为 null）
      rate: Number.isFinite(rate) ? rate : null,
      siteRate: Number.isFinite(rate) ? rate : null,
      // 新口径：倍率由「单价 ÷ 基准价」算出，不读站点
      derivedRate,
      rateMatches: Number.isFinite(drift) ? drift < 0.05 : null,
      // 站点 base 与基准价的倍数：解释「站点 ×0.05」和「算出 ×0.0075」为什么不相等
      benchGap:
        Number.isFinite(derivedRate) && Number.isFinite(rate) && rate > 0 && derivedRate > 0
          ? Math.round((derivedRate / rate) * 1000) / 1000
          : null,
      rateKnown,
      rateSource,
      models,
    })
  }
  // 站点没给这个分组的模型清单时，至少把「已经接进来的模型」列出来，
  // 否则这个分组永远是一张空白（用户看到的正是「站点没有返回这个分组的模型」）。
  for (const g of groups) {
    if (g.models.length) continue
    const key = norm(g.group)
    for (const offer of offers) {
      if (offer.delistedAt) continue
      if (norm(offer.group || '') !== key) continue
      const modelKey = inv.normalizeModelKey(offer.modelKey || offer.upstreamName || '')
      const manualEntry = manualAll[modelKey] || null
      // 没有站点模型清单时，用这条供给自己记住的「原价 × 倍率」当单价，
      // 倍率照样按「单价 ÷ 基准价」重算一遍（不读站点账面 rate）
      const offerMul = Number(offer.siteRatio ?? offer.ratio)
      const unitIn =
        Number.isFinite(offer.siteBaseIn) && Number.isFinite(offerMul)
          ? Math.round(offer.siteBaseIn * offerMul * 10000) / 10000
          : Number.isFinite(offer.inPrice)
            ? offer.inPrice
            : null
      const unitOut =
        Number.isFinite(offer.siteBaseOut) && Number.isFinite(offerMul)
          ? Math.round(offer.siteBaseOut * offerMul * 10000) / 10000
          : Number.isFinite(offer.outPrice)
            ? offer.outPrice
            : null
      // 峰谷口径要从这条供给自己的两个数反推：落库的 inPrice 是峰价、offPeakIn 是谷价，
      // 两者之比就是站点声明的峰时倍率。只信 peakFactor 会踩到「旧的 1 锁死在库里」，
      // 算出来的倍率就成了「谷价 ÷ 峰基准」——凭空少一半（INAI 显示 ×0.03 就是这么来的）。
      const offUnitIn = Number.isFinite(offer.offPeakIn) && offer.offPeakIn > 0 ? offer.offPeakIn : unitIn
      const offUnitOut = Number.isFinite(offer.offPeakOut) && offer.offPeakOut > 0 ? offer.offPeakOut : unitOut
      const peakFromOffer =
        Number.isFinite(offer.offPeakIn) && offer.offPeakIn > 0 && Number.isFinite(offer.inPrice) && offer.inPrice > offer.offPeakIn
          ? Math.round((offer.inPrice / offer.offPeakIn) * 100) / 100
          : Number(offer.peakFactor) > 1
            ? Number(offer.peakFactor)
            : null
      const quote = deriveQuote({
        siteIn: offUnitIn,
        siteOut: offUnitOut,
        siteCurrency: offer.currency || siteCurrency,
        bench: benchmarks[modelKey] || null,
        peakMultiplier: peakFromOffer,
        fx,
      })
      g.models.push({
        model: offer.upstreamName || offer.modelKey || modelKey,
        modelKey,
        inBase: Number.isFinite(offer.siteBaseIn) ? offer.siteBaseIn : null,
        outBase: Number.isFinite(offer.siteBaseOut) ? offer.siteBaseOut : null,
        inPrice: manualEntry?.in ?? (Number.isFinite(offer.inPrice) ? offer.inPrice : null),
        outPrice: manualEntry?.out ?? (Number.isFinite(offer.outPrice) ? offer.outPrice : null),
        ratioIn: quote.ratioIn,
        ratioOut: quote.ratioOut,
        benchIn: quote.benchIn,
        benchOut: quote.benchOut,
        benchCurrency: quote.benchCurrency,
        peakMultiplier: quote.peakMultiplier,
        offPeak: offer.peakBasis === 'offpeak' || Number.isFinite(offer.offPeakIn) || Number.isFinite(offer.offPeakOut),
        offIn: manualEntry?.offIn ?? (Number.isFinite(offer.offPeakIn) ? offer.offPeakIn : quote.offPeakIn),
        offOut: manualEntry?.offOut ?? (Number.isFinite(offer.offPeakOut) ? offer.offPeakOut : quote.offPeakOut),
        hasOffer: true,
        offerId: offer.id,
        ignored: ignoredKeys.has(modelKey),
        manual: Boolean(manualEntry),
        editedAt: manualEntry?.editedAt || null,
        fromOffer: true,
      })
    }
    g.models.sort((a, b) => String(a.model).localeCompare(String(b.model)))
    // 行是这里才补上的，分组倍率得跟着重算——否则面板会显示「算出 —」，
    // 明明每一行都有 ×0.065（秋 API 的 46→7 行修复后就是这样露出来的）
    g.derivedRate = median(g.models.map((m) => m.ratioIn).filter((v) => Number.isFinite(v) && v > 0))
    // 口径与分组列表一致：只判断「站点有没有按自己写的倍率给价」，不拿 derivedRate 去比 rate
    const rowDrift = stationDriftOf(pricing?.byGroup, g.group, g.rate)
    g.rateMatches = Number.isFinite(rowDrift) ? rowDrift < 0.05 : null
    g.benchGap =
      Number.isFinite(g.derivedRate) && Number.isFinite(g.rate) && g.rate > 0 && g.derivedRate > 0
        ? Math.round((g.derivedRate / g.rate) * 1000) / 1000
        : null
  }

  // 分组名读到了、模型一个都没有：多半是站点令牌失效（接口只回分组不认模型），
  // 把原因说清楚，别让人以为「这个站没模型」。
  const modelCount = groups.reduce((sum, g) => sum + g.models.length, 0)
  const filledFromOffers = groups.some((g) => g.models.some((m) => m.fromOffer))
  if (filledFromOffers && error) {
    error = '站点没有返回模型清单，下面是已接入的模型（价格取自现有供给）'
  }
  if (!error && modelCount === 0 && groups.length > 0) {
    error =
      pricing?.source === 'channels'
        ? '站点只返回了分组名，没有模型清单——多半是站点令牌已失效，去「站点」页重新登录后再同步'
        : '站点没有开放价目表接口，读不到模型清单'
  }
  return {
    providerId: provider.id,
    keyGroups,
    ownGroups,
    previewGroup: previewing ? previewGroup : null,
    groups,
    error,
    source: pricing?.source || null,
  }
})

route('PATCH', /^\/api\/providers\/([\w-]+)\/price-list$/, async (ctx) => {
  // 行内改价：写进 settings.priceListManual（站点没给价时的兜底），
  // 如果有对应 offer，顺手把成交价落到 offer 上——否则改了价目表却选不到这个价。
  const providerId = ctx.params[0]
  const body = ctx.body || {}
  const group = String(body.group || '').trim()
  const modelKey = inv.normalizeModelKey(String(body.model || body.modelKey || ''))
  if (!group) throw new HttpError(400, '缺少分组名')
  if (!modelKey) throw new HttpError(400, '缺少模型名')
  const num = (v) => (v === null || v === undefined || v === '' ? null : nonNegative(v, '单价'))
  const inPrice = num(body.in)
  const outPrice = num(body.out)
  const offIn = num(body.offIn)
  const offOut = num(body.offOut)

  const benchTable = await bench.readBenchmarks().catch(() => ({}))
  const changedOffer = await store.mutate((db) => {
    const provider = db.providers.find((p) => p.id === providerId)
    if (!provider) throw new HttpError(404, '站点不存在')
    db.settings.priceListManual = db.settings.priceListManual || {}
    // 按 provider → modelKey 平铺：分组名各站写法不一（还有全角括号、别名），
    // 拿它当键迟早对不上；模型 key 是归一化过的，稳定
    const byModel = (db.settings.priceListManual[providerId] = db.settings.priceListManual[providerId] || {})
    if (body.clear) {
      delete byModel[modelKey]
    } else {
      byModel[modelKey] = {
        model: String(body.model || '').trim() || modelKey,
        group,
        in: inPrice,
        out: outPrice,
        offIn,
        offOut,
        editedAt: new Date().toISOString(),
      }
    }
    const offer = db.offers.find(
      (o) => !o.delisted && o.providerId === providerId && inv.normalizeModelKey(o.modelKey || o.upstreamName || '') === modelKey,
    )
    if (offer && !body.clear) {
      if (inPrice !== null) {
        offer.inPrice = inPrice
        offer.pricingMode = 'manual'
        offer.priceSource = 'manual-list'
      }
      if (outPrice !== null) offer.outPrice = outPrice
      if (offIn !== null) offer.offPeakIn = offIn
      if (offOut !== null) offer.offPeakOut = offOut
      // 改完价必须当场把倍率重算一遍：倍率是「单价 ÷ 基准价」的派生量，
      // 价格变了倍率不跟着变，站点卡胶囊、比价页倍率列就会继续显示改价前的折扣
      // （用户看到的就是「我改了价，倍率没动」）。
      const benchKey = offer.benchmarkKey || offer.modelKey || offer.upstreamName
      const benchRow = benchKey ? benchTable[inv.normalizeModelKey(benchKey)] || benchTable[benchKey] : null
      if (benchRow) {
        const fx = fxLib.ensureFx(db.settings || {}).rates.CNY
        const quote = ratioFromOffer(offer, benchRow, fx)
        if (quote) {
          offer.ratioIn = quote.ratioIn
          offer.ratioOut = quote.ratioOut
          offer.ratio = quote.ratioIn
          offer.ratioSource = 'manual'
          offer.benchIn = benchRow.in
          offer.benchOut = benchRow.out
          offer.benchCurrency = benchRow.currency || 'CNY'
          offer.quoteAt = new Date().toISOString()
        }
      }
    }
    if (offer && body.clear) {
      // 手填痕迹要一起清掉：只删 settings 里那条的话，行上还留着 manual-list 的成交价，
      // 而价目表的显示优先级是「手填 > offer 价 > 站点原价×倍率」，旧数字继续顶在最前面，
      // 用户点了「清除手填」却发现价格没变——这就是以前「手填价删不掉」的真相。
      delete offer.priceSource
      // 峰谷来源一起清：让人工断言失效，下一次算价按站点原价重新判
      delete offer.peakBasisSource
    }
    return { offerId: offer?.id || null }
  })

  if (body.clear) {
    // 手填一删就立刻按站点价重落一次，不然得等到下一次同步才回到正确价格
    await repriceOfferFromSite(providerId, { group, modelKey }).catch((error) =>
      console.error('[price-list] 重落价异常：', error?.stack || error),
    )
  }

  const state = await buildState()
  return { ...state, priceListEdit: { providerId, group, model: body.model || modelKey, offerId: changedOffer.offerId } }
})

/**
 * 实测标价单位：发一次最小请求（几十 token，约 ¥0.00002），用余额差反推
 * 「价目表上 1 个数字实际花我多少钱」。
 *
 * 为什么不能靠符号：鑫旺页面写 `$0.11`，实测扣费 31×0.11+47×0.44 = 0.00002409，
 * 分毫不差 —— 页面的 `$` 只是标签；而真按美元结算的站，余额差会是页面数字的 fx 倍。
 * 也不靠「官方价比例」：那要求站点把官方价写对，实测一半站点是编的。
 */
route('POST', /^\/api\/providers\/([\w-]+)\/probe-unit$/, async (ctx) => {
  const providerId = ctx.params[0]
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new HttpError(404, '站点不存在')

  const baseUrl = inv.apiBaseOf(provider) || provider.siteUrl || ''
  const adminToken = await inv.revealAdminToken(provider.id).catch(() => null)
  const offerRows = db.offers.filter((o) => o.providerId === provider.id && !o.delistedAt && !o.delisted)
  const credentials = db.credentials.filter((c) => c.providerId === provider.id)
  const fx = fxLib.ensureFx(db.settings || {}).rates.CNY

  if (!credentials.length) throw new HttpError(400, '这个站还没有 Key，无法实测（需要一把能用的 Key 发请求看余额）')

  // 候选模型：按页面单价从便宜到贵，优先有谷价的（便宜、扣费小、误差小）
  const candidates = offerRows
    .filter((o) => Number.isFinite(Number(o.inPrice)) && Number(o.inPrice) > 0)
    .map((o) => ({
      model: o.modelKey || o.upstreamName,
      inPrice: Number(o.inPrice),
      outPrice: Number.isFinite(Number(o.outPrice)) ? Number(o.outPrice) : Number(o.inPrice),
      offPeakIn: Number.isFinite(Number(o.offPeakIn)) ? Number(o.offPeakIn) : null,
      offPeakOut: Number.isFinite(Number(o.offPeakOut)) ? Number(o.offPeakOut) : null,
    }))
    .sort((a, b) => a.inPrice - b.inPrice)

  let verdict = null
  const attempts = []
  for (const credential of credentials.slice(0, 3)) {
    const apiKey = await inv.revealSecret(credential.id)
    if (!apiKey) continue
    const measured = await measureBillingUnit({ baseUrl, apiKey, adminToken, kind: provider.kind, candidates, fx })
    attempts.push({ credentialId: credential.id, label: credential.label, ...measured, tried: undefined })
    if (measured.ok) {
      verdict = measured
      break
    }
  }

  if (!verdict) {
    return {
      ok: false,
      providerId,
      reason: attempts[0]?.reason || '实测失败',
      attempts,
    }
  }

  const evidence = {
    at: new Date().toISOString(),
    model: verdict.model,
    delta: verdict.delta,
    expected: verdict.expected,
    raw: verdict.raw,
    confidence: verdict.confidence,
    usage: verdict.usage,
    fx,
    reason: verdict.reason,
  }

  await inv.updateProvider(providerId, {
    billingUnitCny: verdict.unit,
    billingUnitSource: 'probe',
    billingUnitEvidence: evidence,
  })

  // 单位变了，本站所有报价的成本口径都要重算（价格本身不动，改的是「数字 → 元」）
  const state = await buildState()
  return { ok: true, providerId, ...verdict, tried: undefined, attempts, ...state }
})

route('POST', /^\/api\/providers\/([\w-]+)\/full-sync$/, async (ctx) => {
  const startedAt = Date.now()
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === ctx.params[0])
  if (!provider) throw new HttpError(404, '站点不存在')

  const adminToken = await inv.revealAdminToken(provider.id)
  const baseUrl = inv.apiBaseOf(provider) || provider.siteUrl || ''
  const report = {
    providerId: provider.id,
    startedAt: new Date(startedAt).toISOString(),
    identity: null,
    pricing: null,
    keys: { existing: 0, matched: 0, imported: 0, repaired: 0, masked: 0, maskedKeys: [], importedKeys: [], groupRenamed: [], groupUnresolved: [] },
    models: { fetched: 0, added: 0, pruned: 0, perKey: [] },
    balance: null,
    changes: { offersPriced: 0, offersUnpriced: 0, offersKept: 0, groups: 0, manualStale: [] },
    // 峰谷识别结果：站点标价是峰价还是谷价，按基准价原价比对得出
    peak: { offpeak: [], peak: 0, none: 0, checked: 0 },
    // 读价可疑的条目（有具体理由才会进），界面据此提示「这一条建议手填」
    priceSuspect: [],
    errors: [],
    notes: [],
    elapsedMs: 0,
  }

  // ---- 1. 站点自述：不要令牌也能读到大半
  let identity = null
  try {
    identity = await providers.fetchSiteIdentity({ baseUrl, adminToken })
  } catch (error) {
    report.errors.push(`站点信息：${error.message || error}`)
  }
  if (identity && (identity.siteName || identity.version || identity.quotaPerUnit)) {
    report.identity = {
      siteName: identity.siteName,
      version: identity.version,
      quotaPerUnit: identity.quotaPerUnit,
      chatLink: identity.chatLink,
      topUpLink: identity.topUpLink,
      displayInCurrency: identity.displayInCurrency,
      kind: identity.kind,
      evidence: identity.evidence,
    }
    await inv.updateProvider(provider.id, {
      siteName: identity.siteName,
      siteVersion: identity.version,
      quotaPerUnit: identity.quotaPerUnit,
      chatLink: identity.chatLink,
      topUpLink: identity.topUpLink,
      displayInCurrency: identity.displayInCurrency,
    })
    // 系别：用户手选过的不覆盖；探测到的与库里不同就顺手纠正
    if (identity.kind !== 'unknown' && provider.kindSource !== 'manual' && provider.kind !== identity.kind) {
      await inv.updateProvider(provider.id, { kind: identity.kind, kindSource: 'auto' })
      report.notes.push(`系别识别为 ${identity.kind}（${identity.evidence}）`)
    }
  }

  // 充值比例（1 美元额度值多少元）：new-api 的 /api/status.price 就是它。
  // 币种判定（decidePriceCurrency）与「实际花费」折算都要用；手填过的绝不覆盖。
  // 以前只在账号登录时刷新，纯 API Key 的站在 full-sync 里拿不到，币种只能靠猜。
  try {
    const unitPrice = await inv.refreshSiteUnitPrice(provider.id, { value: identity?.unitPrice })
    if (unitPrice && !(provider.unitPriceSource === 'manual' && Number(provider.unitPrice) > 0)) {
      provider.unitPrice = unitPrice
      provider.unitPriceSource = provider.unitPriceSource || 'auto'
    }
  } catch { /* 读不到就沿用现有值 */ }

  // ---- 2. 站点价目表：/api/pricing 是 one-api/new-api 唯一公开计价公式的地方
  let ratioTable = null
  try {
    ratioTable = await providers.fetchRatioTable({ baseUrl, adminToken })
  } catch (error) {
    report.errors.push(`价目表：${error.message || error}`)
  }
  if (ratioTable?.ok) {
    report.pricing = {
      source: ratioTable.source,
      groups: ratioTable.groups.length,
      models: ratioTable.models.length,
      completionRatio: ratioTable.completionRatio,
    }
    if (ratioTable.groups.length > 0) {
      // 只存档：这是我们「买不起的分组」也能看到的公开信息，用于识别与补倍率
      await inv.updateProvider(provider.id, {
        siteGroups: ratioTable.groups.map((g) => ({
          name: g.name,
          rate: g.rate,
          source: ratioTable.source,
          // 站点的峰谷声明原样存档：true/false 直接影响「标价是唯一价还是谷价」
          peakEnabled: g.peakEnabled === undefined ? null : Boolean(g.peakEnabled),
          peakRate: g.peakRate ?? null,
        })),
      })
    }
  }

  // ---- 2b. 分组名归一（早做一次）：站点改套餐名后，库里的旧名既查不到倍率、也查不到
  // 模型清单。等到第 5 步再改就晚了——第 4 步已经按旧分组名把新行写进去，改完两边撞键成重复行。
  // 这里先只用「公开分组表 + 倍率」对一次；第 5 步拿到实时价目表后再补一次（幂等）。
  const earlyGroupFix = await reconcileCredentialGroups(provider.id, { pricing: null, ratioTable })
  for (const item of earlyGroupFix.renamed) {
    report.keys.groupRenamed.push(item)
    report.notes.push(`分组改名：${item.label} 「${item.from || '空'}」→「${item.to}」（按倍率 ${item.rate} 认领）`)
  }
  for (const item of earlyGroupFix.unresolved) {
    if (!report.keys.groupUnresolved.some((u) => u.credentialId === item.credentialId && u.reason === item.reason)) {
      report.keys.groupUnresolved.push(item)
    }
  }

  // ---- 3. 后台令牌列表：导入缺的 Key、补令牌名与倍率、补空分组
  let items = []
  if (adminToken) {
    try {
      const fetched = await providers.fetchTokenList({
        baseUrl,
        adminToken,
        timeoutMs: TOKEN_LIST_TIMEOUT_MS,
      })
      items = fetched.items || []
      await inv.setTokenStatus(provider.id, { ok: true })
    } catch (error) {
      // 401/403 才是令牌的锅，网络/结构问题不标红
      if (/HTTP (401|403)/.test(String(error?.message || ''))) {
        await inv.setTokenStatus(provider.id, { ok: false, message: error.message })
      }
      report.errors.push(`令牌列表：${error.message || error}`)
    }
  } else {
    report.notes.push('没有后台令牌，跳过令牌列表与未导入 Key 的补录')
  }

  const existing = db.credentials.filter((c) => c.providerId === provider.id)
  report.keys.existing = existing.length
  const secretOf = new Map()
  for (const credential of existing) {
    secretOf.set(credential.id, await inv.revealSecret(credential.id))
  }

  for (const item of items) {
    if (!item?.key) continue
    // 站点只给掩码 Key（含 * / •）：调用 /v1/models 必然 401，绝不能当完整 Key 入库。
    // 需要站内「访问令牌」带「查看完整密钥」权限，或用户手动粘贴 API Key。
    if (item.masked || /[*•]/.test(String(item.key))) {
      report.keys.masked += 1
      report.keys.maskedKeys.push({ name: item.name || '', group: item.group || '' })
      continue
    }
    const owner = [...secretOf.entries()].find(([, secret]) =>
      Boolean(secret) && !/[*•]/.test(secret) && providers.matchTokenBySecret([item], secret),
    )
    if (owner) {
      const credentialId = owner[0]
      const credential = existing.find((c) => c.id === credentialId)
      const patch = { tokenName: item.name || null, tokenRate: item.rate ?? null }
      // 分组：站点令牌列表说的就是「这把 Key 现在挂在哪个分组」，是事实而不是猜测。
      // 以前只在「库里为空」时才写，于是站点一改套餐名（INAI 0.09x→0.06x、凌风 0.03→0.05）
      // 库里就永久留着旧名，按名字查倍率必然查空、落价退化成全站原价。
      // 手选的（groupSource='manual'）仍然不动——那是用户买的档位，但把它记成 siteGroup，
      // 好在报告里明确告诉用户「站点说它现在是另一个分组」。
      if (item.group) {
        const nextGroup = inv.normalizeGroup(item.group)
        const prevGroup = inv.normalizeGroup(credential?.group || '')
        if (credential?.groupSource === 'manual') {
          patch.siteGroup = nextGroup
          if (nextGroup && prevGroup && nextGroup !== prevGroup) {
            report.keys.groupUnresolved.push({
              credentialId,
              label: credential.label,
              group: credential.group || '',
              siteGroup: nextGroup,
              reason: 'pinned-stale',
            })
          }
        } else if (nextGroup && nextGroup !== prevGroup) {
          // 令牌列表的分组名不一定等于「模型广场里的分组名」：鑫旺的令牌页写
          // 「Deepseek《常规全天峰谷价》实际倍率0.1左右」，广场里只有「Deepseek《常规》」。
          // 直接照抄过去会让按名字查价全部落空（byGroupModel 命中不了，价格退回全站价），
          // 所以只有当站点自己的分组表里确实有这个名字时，才认定它是真的改名。
          const siteKnown = new Set()
          for (const g of ratioTable?.groups || []) {
            const k = inv.normalizeGroup(g.name || '')
            if (k) siteKnown.add(k)
          }
          for (const g of provider.siteGroups || []) {
            const k = inv.normalizeGroup(g.name || '')
            if (k) siteKnown.add(k)
          }
          if (siteKnown.size && !siteKnown.has(nextGroup)) {
            patch.siteGroup = nextGroup
            report.keys.groupUnresolved.push({
              credentialId,
              label: credential?.label || '',
              group: credential.group || '',
              siteGroup: nextGroup,
              reason: 'token-name-not-in-site',
            })
          } else {
            patch.group = nextGroup
            patch.groupSource = 'auto'
            report.keys.groupRenamed.push({
              credentialId,
              label: credential?.label || '',
              from: credential?.group || '',
              to: nextGroup,
              source: 'token-list',
            })
          }
        }
      }
      await inv.updateCredential(credentialId, patch)
      report.keys.matched += 1
      continue
    }
    // 之前从令牌列表导入了掩码 Key（旧版本没有拦截）：这次拿到完整 Key 就原地修复，
    // 不新建第二把重复 Key。按名字优先认领，名字对不上时只在「仅一把掩码 Key」时兜底。
    const maskedIds = [...secretOf.entries()]
      .filter(([, secret]) => Boolean(secret) && /[*•]/.test(secret))
      .map(([credentialId]) => credentialId)
    const maskedOwner = maskedIds.find((credentialId) => {
      const credential = existing.find((c) => c.id === credentialId)
      if (!credential) return false
      if (item.name && (credential.tokenName === item.name || credential.label === item.name)) return true
      return maskedIds.length === 1 && Boolean(item.group)
        && inv.normalizeGroup(credential.group || '') === inv.normalizeGroup(item.group)
    })
    if (maskedOwner) {
      const secret = /^sk-/i.test(item.key) ? item.key : `sk-${item.key}`
      await inv.updateCredentialSecret(maskedOwner, secret)
      await inv.updateCredential(maskedOwner, {
        tokenName: item.name || null,
        tokenRate: item.rate ?? null,
        ...(item.group ? { group: inv.normalizeGroup(item.group), groupSource: 'auto' } : {}),
      })
      secretOf.set(maskedOwner, secret)
      report.keys.matched += 1
      report.keys.repaired += 1
      continue
    }
    // 后台有、我们没导入的 Key：直接补进来（用户登录后本来就拥有它）。
    // 这是「填令牌之后能拿到的信息」里最容易被漏掉的一项。
    // 令牌列表给的是裸 key（new-api/sub2api 都去掉 sk- 前缀存），实际调用要带 sk-，
    // 所以补录时按站点惯例还原成用户手填的形态
    const tail = String(item.key).slice(-4)
    const secret = /^sk-/i.test(item.key) ? item.key : `sk-${item.key}`
    const created = await inv.createCredential({
      providerId: provider.id,
      label: item.name || `后台令牌 ${tail}`,
      secret,
      group: item.group || '',
      expiresAt: item.expiresAt || null,
    })
    if (item.name || typeof item.rate === 'number') {
      await inv.updateCredential(created.id, {
        tokenName: item.name || null,
        tokenRate: item.rate ?? null,
      })
    }
    secretOf.set(created.id, secret)
    report.keys.imported += 1
    report.keys.importedKeys.push({ tail, name: item.name || '', group: item.group || '' })
  }
  if (report.keys.masked > 0) {
    const names = report.keys.maskedKeys.slice(0, 3).map((k) => k.name || k.group || '未命名').join('、')
    report.errors.push(
      `令牌列表：站点只返回了掩码 Key（${names}）${report.keys.repaired ? `，其中 ${report.keys.repaired} 把已用完整 Key 修复` : '，没有导入'}。` +
        '请在站点「访问令牌」里勾选「查看完整密钥」后重新同步，或手动粘贴完整 API Key。',
    )
  }

  // ---- 3b. 价目表：模型同步前先读一次，用「分组 → 模型」过滤 /v1/models 返回的跨组模型
  // （站点 /v1/models 常常返回账号下全部模型，比如 Deepseek官Key 的 Key 也会列出
  //  只属于 gpt-images 的图片模型；不过滤就会把别的分组的模型全塞进这一档）
  let pricing = { groups: [], source: null }
  let match = () => null
  let byGroupModel = new Map()
  let benchTable = {}
  let pricingError = null
  try {
    const loaded = await loadProviderPricing(provider.id, { fresh: true, prefetchedPricing: ratioTable?.raw })
    pricing = loaded.pricing
    match = loaded.match
    byGroupModel = loaded.byGroupModel
    benchTable = loaded.benchTable
  } catch (error) {
    pricingError = error
    benchTable = await bench.readBenchmarks()
  }
  const groupModelNames = new Map()
  for (const m of pricing.byGroup || []) {
    if (!m?.group || !m?.name) continue
    const g = inv.normalizeGroup(m.group)
    if (!groupModelNames.has(g)) groupModelNames.set(g, new Set())
    groupModelNames.get(g).add(inv.normalizeModelKey(m.name))
  }

  // ---- 4. 同步模型：每把 Key 用自己的分组，避免不同套餐的模型挂错组
  const credentials = (await store.readDb()).credentials.filter((c) => c.providerId === provider.id)
  const syncTimeoutMs = Math.min(
    Number(db.settings.probeTimeoutMs) || SYNC_TIMEOUT_DEFAULT_MS,
    SYNC_TIMEOUT_MAX_MS,
  )
  const fetchedModels = await Promise.all(
    credentials.map(async (credential) => {
      const apiKey = await inv.revealSecret(credential.id)
      if (!apiKey) return { credential, error: 'Key 解密失败，可能是 master.key 被替换过' }
      if (/[*•]/.test(apiKey)) {
        return { credential, error: '库里这把 Key 是掩码（站点令牌列表未返回完整密钥）。请使用勾选「查看完整密钥」权限的站内访问令牌重新同步，或手动粘贴完整 API Key' }
      }
      try {
        const result = await providers.listModels({
          baseUrl: inv.apiBaseOf(provider),
          apiKey,
          timeoutMs: syncTimeoutMs,
        })
        let models = result.models
        const allowed = groupModelNames.get(inv.normalizeGroup(credential.group || ''))
        if (allowed && allowed.size > 0) {
          models = models.filter((name) => allowed.has(inv.normalizeModelKey(name)))
        }
        return { credential, models, rawCount: result.models.length }
      } catch (error) {
        return { credential, error: error.message || String(error) }
      }
    }),
  )
  const modelKeyErrors = []
  for (const row of fetchedModels) {
    if (row.error) {
      // 先攒着：免费分组本来就不给 /v1/models，报成错误会误导（见下方认领处）
      modelKeyErrors.push({ credential: row.credential, error: row.error })
      continue
    }
    const saved = await inv.syncOffers(
      provider.id,
      row.credential.id,
      row.models,
      row.credential.group || '',
    )
    // 拉到模型才敢标下架：空响应多半是站点抽风
    const pruned =
      row.models.length > 0
        ? await inv.markDelisted(
            provider.id,
            row.credential.id,
            row.models,
            row.credential.group || '',
          )
        : { delisted: 0, revived: 0 }
    report.models.fetched += row.models.length
    report.models.added += saved.added
    report.models.pruned += pruned.delisted
    report.models.perKey.push({
      credentialId: row.credential.id,
      label: row.credential.label,
      group: row.credential.group || '',
      count: row.models.length,
      added: saved.added,
      pruned: pruned.delisted,
    })
    if (Number.isFinite(row.rawCount) && row.rawCount !== row.models.length) {
      report.notes.push(
        `模型列表（${row.credential.label}）：/v1/models 返回 ${row.rawCount} 个，按分组「${row.credential.group || '未分组'}」只保留 ${row.models.length} 个（其余不在该分组的价目表里）`,
      )
    }
  }

  // ---- 4b. 免费模型：价目表里「原价 0」的模型常常不在 /v1/models 里
  // （中转站对这一组返回空列表是常态），按价目表把它们认领成免费供给，
  // 顺带把该组里已经消失的旧免费行标下线
  const freeAdopted = await adoptFreeOffersFromPricing(provider, credentials, { prefetchedPricing: ratioTable?.raw, pricing: pricingError ? null : pricing })
  report.models.freeAdopted = freeAdopted
  for (const entry of freeAdopted?.groups || []) {
    report.notes.push(
      `免费模型：${entry.group} 认领 ${entry.models.length} 个（新增 ${entry.added}、下线 ${entry.delisted}）`,
    )
  }
  if (freeAdopted?.error) report.errors.push(`免费模型：${freeAdopted.error}`)
  else if (freeAdopted?.skipped === 'no-pricing-source') {
    report.notes.push('免费模型：站点未提供可用渠道/模型广场，跳过认领（不影响付费模型同步）')
  }
  // 免费分组不给 /v1/models 是常态：这些 Key 的「没返回模型」不是失败而是说明
  const adoptedGroups = new Map(
    (freeAdopted?.groups || []).map((entry) => [inv.normalizeGroup(entry.group), entry]),
  )
  for (const item of modelKeyErrors) {
    const adopted = adoptedGroups.get(inv.normalizeGroup(item.credential.group || ''))
    if (adopted) {
      report.notes.push(
        `${item.credential.label}：/v1/models 没返回模型（该分组不开放），已按价目表认领 ${adopted.models.length} 个免费模型`,
      )
    } else {
      report.errors.push(`模型列表（${item.credential.label}）：${item.error}`)
    }
  }

  // ---- 5. 认分组 + 落价：价格表优先，缺的分组用 /api/pricing 的 group_ratio 补
  if (pricingError) {
    // 站上没有 channels/广场接口时这是常态：/api/pricing 已经给了分组倍率，
    // 缺的只是「每个模型的单价」，不该在报告里当成失败吓用户一跳
    const where = ratioTable?.ok ? report.notes : report.errors
    where.push(`价格表：${pricingError.message || pricingError}`)
  }
  const rateOfGroup = new Map(pricing.groups.map((g) => [inv.normalizeGroup(g.name), g.rate]))
  for (const group of ratioTable?.groups || []) {
    const key = inv.normalizeGroup(group.name)
    if (!rateOfGroup.has(key)) rateOfGroup.set(key, group.rate)
  }
  // 站点分组存档（第 2 步刚写进 provider.siteGroups 的那份）也要算进来：
  // channels 站的 priceSource 是 channels，pricing.groups 常常只带「有模型的分组」，
  // 而 ratioTable 又可能 404——两边都没覆盖到的分组，倍率会变成 null，
  // 落价时就把「原价」当成「成交价」写进去（等于凭空给用户涨价/降价）。
  for (const group of provider.siteGroups || []) {
    const key = inv.normalizeGroup(group.name || '')
    if (!key) continue
    if (!rateOfGroup.has(key) || !(Number(rateOfGroup.get(key)) > 0)) {
      if (Number.isFinite(Number(group.rate)) && Number(group.rate) > 0) {
        rateOfGroup.set(key, Number(group.rate))
      }
    }
  }

  // ---- 5a. 判「标价币种」。广场/价目表只给数字、不给单位：实测 /api/pricing 是 404、
  // /api/v1/settings/public 里没有 currency、前端是 SPA 空壳连 ¥/$ 都不在 HTML 里。
  // 所以同一个 0.000001 既可能是 ¥1/Mtok 也可能是 $1/Mtok，差 6.7 倍。
  // 参照物用同一个模型对象里的 official_pricing（官方美元价）：中转站普遍报「官方价打几折」，
  // 哪种读法能把 base 放回官方价附近，就是哪种币种（倍率约掉了，不参与判定）。
  // 这一轮**只记录判定结果与证据，不改 priceCurrency、不改任何价格数字**——
  // 20 个站已经存着的价格是按旧口径落的，静默翻币种等于凭一个推断改掉整站的钱。
  const syncFx = fxLib.ensureFx(db.settings || {}).rates.CNY
  const priceModels = (pricing?.byGroup || []).map((m) => ({
    name: m.name,
    baseIn: Number.isFinite(Number(m.baseIn)) ? Number(m.baseIn) : Number(m.inPrice),
    officialIn: Number(m.officialIn),
    group: m.group,
  }))
  const statistical = detectPriceCurrency(priceModels, { fx: syncFx })
  // 更硬的一手：站点自己写的「0.05 倍率」跟它的成交价 ÷ 我们基准价 对得上吗？
  // 只在某一种币种读法下对得上，那种读法就是它报价的单位。
  const rateFitBench = await bench.readBenchmarks().catch(() => ({}))
  const rateFitEntries = (pricing?.byGroup || []).map((m) => {
    const groupRate = rateOfGroup.get(inv.normalizeGroup(m.group || '')) ?? null
    const unit = Number.isFinite(Number(m.absoluteIn))
      ? Number(m.absoluteIn)
      : Number.isFinite(Number(m.inPrice)) && Number(groupRate) > 0
        ? Number(m.inPrice) * Number(groupRate)
        : null
    return { name: m.name, rate: groupRate, unit, benchKey: inv.normalizeModelKey(m.name) }
  })
  const rateFit = rateFitCurrency(rateFitEntries, rateFitBench, { fx: syncFx })
  // 站点自己说了币种（sub2api 的 settings.public.currency）就不用统计推断
  const declared = String(identity?.displayInCurrency ?? '').trim().toUpperCase()
  const declaredCurrency = ['USD', 'CNY', 'RMB', 'USDT'].includes(declared)
    ? declared === 'RMB' ? 'CNY' : declared === 'USDT' ? 'USD' : declared
    : null
  const verdict = declaredCurrency
    ? {
        currency: declaredCurrency,
        confident: true,
        source: 'declared',
        votes: null,
        abstain: null,
        comparable: null,
        medianError: statistical.medianError,
        samples: statistical.samples,
        reason: `站点自己在设置里声明了 ${declaredCurrency}`,
      }
    : {
        currency: statistical.currency,
        confident: statistical.confident,
        source: 'official',
        votes: statistical.votes,
        abstain: statistical.abstain,
        comparable: statistical.comparable,
        medianError: statistical.medianError,
        samples: statistical.samples,
        reason: statistical.reason,
      }
  const drift = verdict.currency ? currencyDrift(priceModels, verdict.currency, { fx: syncFx }) : null
  const currentPriceCurrency = declaredPriceCurrency(provider)

  // 把「判出来的币种」真正落到 provider 上：这一步必须在下面的落价循环之前，
  // 因为 applySitePricing 用的是 declaredPriceCurrency(provider)=provider.priceCurrency。
  // 顺序错了就会出现「币种判成 CNY，但价格已经按 USD 写好」——同一个站一半对一半错。
  // 充值比例：站点自己的（1 美元额度值多少元）优先，没填就用网关全局口径
  const verdictUnitPrice = provider.unitPrice ?? (db.settings || {}).quotaRate ?? null
  const decision = decidePriceCurrency({    statistical:
      verdict.source === 'official'
        ? {
            currency: verdict.currency,
            confident: verdict.confident,
            medianError: verdict.medianError,
            votes: verdict.votes,
            reason: verdict.reason,
          }
        : null,
    declared: verdict.source === 'declared' ? verdict.currency : null,
    rateFit,
    pageLabel: provider.siteLabelCurrency || null,
    current: currentPriceCurrency,
    source: provider.priceCurrencySource || null,
    unitPrice: verdictUnitPrice,
  })
  if (decision.changed && decision.currency) {
    await inv.updateProvider(provider.id, {
      priceCurrency: decision.currency,
      priceCurrencySource: decision.source,
      priceCurrencyEvidence: {
        at: new Date().toISOString(),
        from: currentPriceCurrency || null,
        by: decision.source,
        reason: decision.reason,
        fx: syncFx,
        medianError: verdict.medianError || null,
        votes: verdict.votes || null,
        samples: verdict.samples || null,
      },
    })
    // 就地改，下一段落价才会用新币种（不要只改库里的副本）
    provider.priceCurrency = decision.currency
    provider.priceCurrencySource = decision.source
    report.notes.push(
      `币种：${currentPriceCurrency || '未定'} → ${decision.currency}（${decision.reason}），` +
        `本次同步的价格按 ${decision.currency} 落库。`,
    )
  }

  const priceCurrencyVerdict = {
    at: new Date().toISOString(),
    currency: verdict.currency,
    confident: verdict.confident,
    source: verdict.source,
    // 「官方价比例」是主判据（用户 2026-12-03 定：按证据自动判）；页面符号只在
    // 官方价样本不够时兜底。判定结论与生效值分开记，方便回看「为什么这个站按 $ 读」。
    advisory: verdict.source === 'official' && !verdict.confident,
    decidedBy: decision.source,
    // 生效的标价币种（不是「统计旁证倾向的那个」——两者在退化证据下经常不一致）
    effective: decision.currency || currentPriceCurrency || null,
    applied: decision.changed ? decision.currency : null,
    previous: currentPriceCurrency || null,
    unitPrice: verdictUnitPrice,
    quotaRate: (db.settings || {}).quotaRate ?? null,
    // 「成交价 ÷ 基准价 = 站点写的倍率」这条实证的票数，面板/报告里用来解释结论
    rateFit: {
      currency: rateFit.currency,
      confident: rateFit.confident,
      votes: rateFit.votes,
      total: rateFit.total,
      reason: rateFit.reason,
    },
    votes: verdict.votes,
    abstain: verdict.abstain,
    comparable: verdict.comparable,
    medianError: verdict.medianError,
    drift,
    fx: syncFx,
    samples: verdict.samples,
    reason: verdict.reason,
    decisionReason: decision.reason,
    // 与库里现有口径是否一致：false 表示「这个站的价可能一直是按错的币种读的」
    matchesCurrent: verdict.currency ? verdict.currency === (decision.currency || currentPriceCurrency) : null,
  }
  report.currency = priceCurrencyVerdict
  // 已经用更硬的证据（充值比例 / 站点声明 / 倍率反推）定下币种时，就别说「没判出来」了
  const decidedByHardEvidence = Boolean(decision.currency && decision.source && decision.source !== 'kept')
  if (!verdict.currency && !decidedByHardEvidence) {
    report.notes.push(`币种：没判出来（${verdict.reason}），沿用库里现有口径 ${currentPriceCurrency || '未定'}`)
  } else if (verdict.currency && verdict.currency !== (decision.currency || currentPriceCurrency)) {
    // 官方价旁证与实际采用的判据打架时，明确说「以哪条为准」，否则用户只看到一句
    // 「算出来是 USD、库里是 CNY」，不知道到底改了没改、信谁
    report.notes.push(
      `币种：官方价旁证倾向 ${verdict.currency}，但按「${decision.reason}」定为 ${decision.currency || currentPriceCurrency || '未定'}（旁证在这些站会退化：站点把官方价也印成同一套数字）`,
    )
  }
  if (verdict.source === 'official' && !verdict.confident && !decidedByHardEvidence) {
    report.notes.push(`币种：官方价样本不足（${verdict.samples ?? 0} 条），判定只当旁证`)
  }
  if (Number.isFinite(drift) && drift > 0.3) {
    report.notes.push(`币种复核：按 ${verdict.currency} 读，报价与官方价中位偏差 ${(drift * 100).toFixed(0)}%，站点可能改了标价方式`)
  }

  // ---- 5b. 分组名漂移：库里存的名字站点上已经不存在时，按「倍率 + 手里有哪些模型」对回现名。
  // 不做这一步，INAI「DS 0.09x 特惠」会一直查不到倍率，落价只能退回全站原价。
  const groupFix = await reconcileCredentialGroups(provider.id, { pricing, ratioTable })
  const alreadyRenamed = new Set(report.keys.groupRenamed.map((r) => `${r.credentialId}::${r.to}`))
  for (const item of groupFix.renamed) {
    if (alreadyRenamed.has(`${item.credentialId}::${item.to}`)) continue
    report.keys.groupRenamed.push(item)
    report.notes.push(`分组改名：${item.label} 「${item.from || '空'}」→「${item.to}」（按倍率 ${item.rate} 认领）`)
  }
  for (const item of groupFix.unresolved) {
    if (report.keys.groupUnresolved.some((u) => u.credentialId === item.credentialId && u.reason === item.reason)) continue
    report.keys.groupUnresolved.push(item)
  }
  if (groupFix.renamed.length) {
    report.notes.push('改名只动了分组归属，价格仍按站点原价 × 倍率落，想要旧名可以点「应用分组」重新选')
  }
  // 改名之后要重新读一次 Key：下面落价用的 group 就是这里的值
  const credentialsNow = (await store.readDb()).credentials.filter((c) => c.providerId === provider.id)

  const rows = []
  for (const credential of credentialsNow) {
    const secret = await inv.revealSecret(credential.id)
    const hit = providers.matchTokenBySecret(items, secret)
    const group = credential.group || (hit?.group ? String(hit.group) : '')
    const rate =
      typeof hit?.rate === 'number' ? hit.rate : (rateOfGroup.get(inv.normalizeGroup(group)) ?? null)
    rows.push({
      credentialId: credential.id,
      label: credential.label,
      group,
      rate,
      matched: Boolean(group),
      pinned: credential.groupSource === 'manual',
      updated: 0,
      unpriced: 0,
      manualKept: 0,
    })
  }

  await store.mutate((d) => {
    const migrated = { moved: 0, pinned: 0 }
    // 手填价即真相：先把 settings 里手填的数字写回行上，再谈落价。
    // 不然会出现「价目表显示 0.1（读手填）、胶囊显示 ×0.004（读被覆盖后的 0.008）」，
    // 同一行两个数，用户只会觉得倍率自己在变。
    const manualOf = d.settings.priceListManual?.[provider.id] || {}
    for (const offer of d.offers) {
      if (offer.providerId !== provider.id || offer.delistedAt) continue
      if (offer.priceSource !== 'manual-list') continue
      const entry = manualOf[inv.normalizeModelKey(offer.modelKey || offer.upstreamName || '')]
      if (!entry) continue
      if (Number.isFinite(entry.in) && entry.in >= 0) offer.inPrice = entry.in
      if (Number.isFinite(entry.out) && entry.out >= 0) offer.outPrice = entry.out
      if (Number.isFinite(entry.offIn) && entry.offIn >= 0) offer.offPeakIn = entry.offIn
      if (Number.isFinite(entry.offOut) && entry.offOut >= 0) offer.offPeakOut = entry.offOut
    }
    for (const row of rows) {
      if (!row.matched) continue
      // 手选过分组的 Key：分组归属与倍率取用户买的那一档（商务事实），不从站点重新推断。
      // 但价格必须继续跟站点走——「锁分组」不等于「锁价格」：以前这里直接 continue，
      // 结果这把 Key 从此不再参与同步，站点改价/改峰谷/下架都看不见，
      // 手改过的价也永远烂在行上（INAI「DS 0.09x」就是这么变成 0.12/0.48 化石的）。
      if (row.pinned) {
        migrated.pinned += 1
        // 倍率不知道时不能瞎落：applySitePricing 会把「没有倍率」当成 ×1，
        // 一跑就把打过折的价格还原成站点原价，比不跑更糟。
        // 具体能不能落，到每行再看它自己记的倍率（见 ownRateOf）。
      }
      // 分组只认 Key：先把这把 Key 的行迁到它当前的分组，再落价。
      // pinned 的行也走这一步——迁到的正是用户手选的那个分组，等于把分组钉住。
      migrated.moved += inv.rekeyCredentialOffers(d, row.credentialId, row.group).moved
      for (const offer of d.offers) {
        if (offer.providerId !== provider.id) continue
        if (offer.credentialId !== row.credentialId) continue
        const rate = Number(row.rate) > 0 ? row.rate : ownRateOf(offer)
        // 倍率不明也照样落价：广场给的是「该分组该模型的成交价」，单价不依赖倍率
        // （真的没法定价时 applySitePricing 返回 skip，下面统一计入 unpriced）
        const applied = applyPricingRow(offer, {
          match,
          group: row.group,
          rate,
          byGroupModel,
          benchTable,
          currency: declaredPriceCurrency(provider),
          requireHit: false,
          groups: pricing.groups || [],
          fx: fxLib.ensureFx(d.settings || {}).rates.CNY,
          billingUnitCny: siteUnitOf(provider),
        })
        if (applied.via === 'skip') row.unpriced += 1
        else if (applied.via === 'manual-kept') row.manualKept += 1
        else row.updated += 1
        // 手填价和站点价打架：改过分组的站，手填的数字往往还停在旧倍率上
        // （INAI 的 0.12/0.48 是「0.09x 时代」抄下来的，现在该是 0.06/0.24）。
        // 同步不替用户改手填值（那是人工决定），但必须报出来——否则界面上永远
        // 挂着一个站点上根本不存在的价，而且它压住同步结果，看起来像「同步没生效」。
        //
        // 比价必须「同档比同档」：站点是谷价时，峰时段的成交价 = 谷价 × 站点时段倍率。
        // 手填 0.12 在峰时段就是对的价，不能拿它去比谷价 0.06 然后报「不符」。
        const manualRow = d.settings?.priceListManual?.[provider.id]?.[offer.modelKey]
        const round3 = (v) => Math.round(v * 1000) / 1000
        const baseIn = Number(offer.siteBaseIn)
        const baseOut = Number(offer.siteBaseOut)
        const peakMult = Number(offer.peakFactor) > 1 ? Number(offer.peakFactor) : 1
        const offIn = Number.isFinite(baseIn) && baseIn > 0 ? round3(baseIn * rate) : null
        const offOut = Number.isFinite(baseOut) && baseOut > 0 ? round3(baseOut * rate) : null
        const peakIn = offIn !== null ? round3(offIn * peakMult) : null
        const peakOut = offOut !== null ? round3(offOut * peakMult) : null
        const near = (a, b) =>
          Number.isFinite(a) && Number.isFinite(b) && b > 0 && Math.abs(a - b) / b <= 0.005
        if (manualRow && (offIn !== null || peakIn !== null)) {
          const mIn = Number(manualRow.in)
          const mOut = Number(manualRow.out)
          const mOffIn = Number(manualRow.offIn)
          const mOffOut = Number(manualRow.offOut)
          // 手填的可能是峰价也可能是谷价，任一对得上就不算不符
          const inOk = near(mIn, offIn) || near(mIn, peakIn)
          const outOk = !Number.isFinite(mOut) || near(mOut, offOut) || near(mOut, peakOut)
          const offOk =
            (!Number.isFinite(mOffIn) || near(mOffIn, offIn)) &&
            (!Number.isFinite(mOffOut) || near(mOffOut, offOut))
          if (Number.isFinite(mIn) && !(inOk && outOk && offOk)) {
            report.changes.manualStale.push({
              offerId: offer.id,
              model: offer.modelKey || offer.upstreamName || '',
              group: row.group || '',
              manualIn: mIn,
              manualOut: Number.isFinite(mOut) ? mOut : null,
              siteIn: offIn,
              siteOut: offOut,
              peakIn,
              peakOut,
              peakFactor: peakMult,
              editedAt: manualRow.editedAt || null,
            })
          }
        }
      }
    }
    // 改名/迁移之后必须去重：第 4 步按「分组 + 模型名」写行时用的还是旧分组名，
    // 迁移把旧行搬到新键上，两边就撞成两条（同一模型两行、一条有价一条没价）。
    const dedup = inv.mergeDuplicateOffers(d)
    if (dedup.merged.length) {
      report.changes.mergedDuplicates = dedup.droppedCount
      report.notes.push(
        `合并重复行 ${dedup.merged.length} 组（分组改名后旧行与新行撞键，已保留有价的那条）`,
      )
    }
    if (report.changes.manualStale.length) {
      report.notes.push(
        `${report.changes.manualStale.length} 个模型的手填价与站点价不符：界面显示手填值、实际成交按站点价，在价目表点「清除手填」即可对齐`,
      )
      report.changes.manualStale = report.changes.manualStale.slice(0, 20)
    }
    // 峰谷识别汇总：谁「按谷价挂」要能一眼看出来，否则用户只看到价格悄悄变了
    const seenPeak = new Map()
    for (const offer of d.offers) {
      if (offer.providerId !== provider.id || offer.delistedAt) continue
      if (!offer.peakBasis) continue
      seenPeak.set(offer.id, offer)
    }
    const peakList = [...seenPeak.values()]
    report.peak.checked = peakList.length
    report.peak.peak = peakList.filter((o) => o.peakBasis === 'peak').length
    report.peak.none = peakList.filter((o) => o.peakBasis === 'none').length
    report.peak.offpeak = peakList
      .filter((o) => o.peakBasis === 'offpeak')
      .map((o) => ({
        offerId: o.id,
        model: o.modelKey || o.upstreamName || '',
        group: o.group || '',
        factor: o.peakFactor || 1,
        evidence: o.peakBasisEvidence || '',
        siteBase: [o.siteBaseIn, o.siteBaseOut].filter((v) => Number.isFinite(v)),
      }))
    // 判不了的单独列：这几条只能按单档算，谷价折扣要么漏了、要么本来就没有。
    // 看得到的理由（custom-base / unknown）比一句「检查完成」有用得多。
    // 峰谷「判不了」只指这一种情况：官方这个模型**有两档价**，但站点标价对不上任何一档
    // （或者站点压根没给原价）。反过来，官方只有一档价的模型本来就不分峰谷，单档就是对的；
    // 连基准价都没有的则是「缺价」，跟峰谷无关——两类都不该混进待补里吓人。
    const peakUnknown = []
    const priceGaps = []
    // 遍历全部在架供给，而不是只遍历「有 peakBasis 的行」：
    // 被 skip 掉的行（分组对不上、站点没给价）压根没有 peakBasis，旧写法里它们
    // 既不算缺价也不进待补，报告一片绿、价目表却是一片空。
    for (const o of d.offers) {
      if (o.providerId !== provider.id) continue
      if (o.delistedAt) continue // 已下架的行不参与体检，否则报告里全是「僵尸模型」
      if (o.peakBasisEvidence === 'per-call') continue
      if (o.pricingMode === 'free') continue
      const benchKey = o.benchmarkKey || o.modelKey || o.upstreamName
      const bench = benchKey ? benchTable[benchKey] : null
      const benchHasOffPeak =
        Boolean(bench) && Number.isFinite(bench.offPeakIn) && Number.isFinite(bench.offPeakOut)
      const hasSiteBase = Number.isFinite(o.siteBaseIn) && Number.isFinite(o.siteBaseOut)
      if (!bench) {
        priceGaps.push({ offerId: o.id, model: o.modelKey || o.upstreamName || '', group: o.group || '' })
        continue
      }
      // 峰谷判不了的只可能是「该判但没判出」的行
      if (o.peakBasis !== 'none' || o.peakBasisSource === 'manual') continue
      if (!benchHasOffPeak) continue
      peakUnknown.push({
        offerId: o.id,
        model: o.modelKey || o.upstreamName || '',
        group: o.group || '',
        evidence: o.peakBasisEvidence || 'unknown',
        needs: hasSiteBase ? 'custom-base' : 'site-base',
        hasSiteBase,
        benchHasOffPeak,
        siteBase: [o.siteBaseIn, o.siteBaseOut].filter((v) => Number.isFinite(v)),
        benchBase: [bench.in, bench.out],
      })
    }
    report.peak.undetermined = peakUnknown
    report.priceGaps = priceGaps
    // 价格体检：比的是「站点自己标的原价」和「官方基准价」，不是打完倍率的成交价
    // ——成交价当然比官方价低，那样比等于每条都「不一致」。站点原价对不上，
    // 才说明这家站用的是自己的价目表（或者在官方价上加了价），值得提醒一句。
    report.priceDiffs = []
    for (const offer of d.offers) {
      if (offer.providerId !== provider.id) continue
      if (offer.delistedAt) continue // 下架行不参与价差体检
      const siteIn = Number(offer.siteBaseIn)
      const siteOut = Number(offer.siteBaseOut)
      if (!Number.isFinite(siteIn) || !Number.isFinite(siteOut) || siteIn <= 0) continue
      const benchKey = offer.benchmarkKey || offer.modelKey || offer.upstreamName
      const bench = benchKey ? benchTable[benchKey] : null
      if (!bench) continue
      // 挂谷价的站：站点原价本来就在谷价档，对谷价
      const useOff = offer.peakBasis === 'offpeak' && Number.isFinite(bench.offPeakIn)
      const refIn = useOff ? bench.offPeakIn : bench.in
      const refOut = useOff ? bench.offPeakOut : bench.out
      if (!Number.isFinite(refIn) || !Number.isFinite(refOut) || refIn <= 0) continue
      const diffIn = (siteIn - refIn) / refIn
      const diffOut = (siteOut - refOut) / refOut
      if (Math.abs(diffIn) <= 0.03 && Math.abs(diffOut) <= 0.03) continue
      report.priceDiffs.push({
        offerId: offer.id,
        model: offer.modelKey || offer.upstreamName || '',
        group: offer.group || '',
        siteIn,
        siteOut,
        benchIn: refIn,
        benchOut: refOut,
        offPeakRef: useOff,
        diffPct: Number((diffIn * 100).toFixed(1)),
      })
      if (report.priceDiffs.length >= 12) break
    }
    // 读价可疑：这几种情况说明「写进去的数字可能不是站点真正扣的钱」，
    // 与其让用户自己盯，不如逐条说清哪里可疑、可疑到什么程度，给一个手填入口。
    // 注意：只报「可疑」，不猜数——猜错比缺价更糟（用户会照着错价去比价）。
    report.priceSuspect = []
    const unitProbed = Number(provider.billingUnitCny)
    const unitKnown = Number.isFinite(unitProbed) && unitProbed > 0
    const labelsUsd = String(provider.siteLabelCurrency || '').toUpperCase() === 'USD'
    for (const offer of d.offers) {
      if (offer.providerId !== provider.id) continue
      if (offer.delistedAt) continue
      if (offer.priceSource === 'manual-list') continue // 已经是人填的，不用再劝
      const audit = offer.priceAudit || null
      const codes = Array.isArray(audit?.codes) ? audit.codes : []
      let reason = ''
      let severity = 'warn'
      if (codes.includes('currency-suspect')) {
        reason = '站点给的数字和它的币种/官方价自相矛盾，按人民币读可能高估或低估'
      } else if (unitKnown && Math.abs(unitProbed - 1) > 0.2) {
        reason = `实测成本口径是 ×${unitProbed}，页面数字不是「1 元」，标价要乘这个系数才是实付`
        severity = 'bad'
      } else if (!unitKnown && labelsUsd) {
        reason = '站点价格页按 $ 标价，但成本口径还没实测过——不确定页面数字是「1 元」还是「1 美元」'
      } else if (codes.includes('unit-unverified') && offer.pricingMode === 'manual') {
        reason = '这条价是「站点原价 × 分组倍率」推出来的，没能用成交价或余额反推单位'
      }
      if (!reason) continue
      report.priceSuspect.push({
        offerId: offer.id,
        model: offer.modelKey || offer.upstreamName || '',
        group: offer.group || '',
        reason,
        severity,
        inPrice: Number.isFinite(offer.inPrice) ? offer.inPrice : null,
      })
      if (report.priceSuspect.length >= 12) break
    }
    applyCurrencyReconcile(d, planCurrencyReconcile(d, benchTable, fxOfSettings(d)))
  })
  report.changes.offersPriced = rows.reduce((n, r) => n + r.updated, 0)
  report.changes.offersUnpriced = rows.reduce((n, r) => n + r.unpriced, 0)
  // 手填价的行不算「落价」：它们的价是人定的，同步只是没去覆盖
  report.changes.offersKept = rows.reduce((n, r) => n + r.manualKept, 0)
  report.changes.groups = new Set(
    rows.filter((r) => r.matched).map((r) => inv.normalizeGroup(r.group)),
  ).size

  // ---- 6. 余额：所有 Key 都试，令牌 401 时自动重登一次
  try {
    const apiKeys = (await Promise.all(credentials.map((c) => inv.revealSecret(c.id)))).filter(Boolean)
    let balance = await providers.tryBalanceWithKeys({
      baseUrl: inv.apiBaseOf(provider),
      apiKeys,
      adminToken,
      kind: provider.kind,
    })
    if (!balance.ok && /HTTP (401|403)/.test(String(balance.reason || ''))) {
      const relogin = await inv.autoRelogin(provider.id)
      if (relogin.ok) {
        balance = await providers.tryBalanceWithKeys({
          baseUrl: inv.apiBaseOf(provider),
          apiKeys,
          adminToken: relogin.token,
          kind: provider.kind,
        })
      }
    }
    report.balance = {
      ok: Boolean(balance.ok),
      remaining: balance.remaining ?? null,
      currency: balance.currency ?? null,
      via: balance.via ?? null,
      reason: balance.ok ? null : balance.reason || null,
    }
    if (balance.ok) {
      await inv.updateProvider(provider.id, {
        quotaRemaining: balance.remaining,
        currency: balance.currency,
      })
      await store.mutate((current) =>
        applySnapshot(current, {
          providerId: provider.id,
          at: new Date().toISOString(),
          balance,
        }),
      )
    }
  } catch (error) {
    report.errors.push(`余额：${error.message || error}`)
  }

  await inv.updateProvider(provider.id, {
    lastFullSyncAt: new Date().toISOString(),
    // 判出来的标价币种（只记录，不改 priceCurrency：见 5a 的注释）
    priceCurrencyVerdict,
    priceSource: pricing?.source || ratioTable?.source || null,
    // 只留「需要人看一眼」的结论：分组改了名、哪些 Key 没认领、哪些手填价压着站点价、
    // 合并了几组重复行。整份 report 太大（每个 Key 每行都有明细），不入库。
    lastSyncSummary: {
      at: new Date().toISOString(),
      offersPriced: report.changes.offersPriced,
      offersUnpriced: report.changes.offersUnpriced,
      offersKept: report.changes.offersKept,
      priceGaps: (report.priceGaps || []).slice(0, 20),
      groupRenamed: report.keys.groupRenamed.slice(0, 10).map((x) => ({ label: x.label, from: x.from, to: x.to, rate: x.rate })),
      groupUnresolved: report.keys.groupUnresolved.slice(0, 10).map((x) => ({ label: x.label, reason: x.reason })),
      manualStale: report.changes.manualStale.slice(0, 20),
      // 读价可疑的条目也留一份：刷新页面后仍要能看到「这几条建议手填」
      priceSuspect: (report.priceSuspect || []).slice(0, 12),
      // 币种结论也要留一份，否则刷新页面后「标价币种」那一行整个消失
      currency: report.currency
        ? {
            effective: report.currency.effective,
            decidedBy: report.currency.decidedBy,
            unitPrice: report.currency.unitPrice,
            decisionReason: report.currency.decisionReason,
            applied: report.currency.applied,
            previous: report.currency.previous,
            drift: report.currency.drift,
          }
        : null,
      mergedDuplicates: report.changes.mergedDuplicates || 0,
      errorCount: report.errors.length,
    },
  })
  report.elapsedMs = Date.now() - startedAt
  return { ...(await buildState()), fullSync: report }
})

route('POST', /^\/api\/providers\/([\w-]+)\/group-ratio$/, async (ctx) => {
  const result = await inv.setGroupRatio(ctx.params[0], ctx.body.group, ctx.body.ratio)
  return { ...(await buildState()), groupRatioResult: result }
})

/**
 * 站点价格的加载与匹配，供「选分组」和「应用倍率」共用。
 *
 * 中转站的倍率是按「分组」定的，所以流程一定是：先知道你在哪个分组，
 * 再拿这个分组的倍率去乘模型原价。这两步拆成两个接口：
 *   GET  /groups      —— 只读，列出该站所有分组 + 每个分组能对上几个模型
 *   POST /apply-group —— 写，把选定分组的倍率落到 offer 上
 *
 * 价格表按站点缓存 5 分钟：每点一次「选分组」都要走两次网络（channels 失败再回落 plaza），
 * 一个站十几个分组、来回点几次就明显卡。缓存只影响「读」，写操作后主动失效。
 */
const PRICING_TTL_MS = 5 * 60 * 1000
// 失败也要缓存一小会儿：站点超时要 10 秒，连点几次「选分组」会一直转圈。
// 30 秒足够让用户看到「读不到」，又不至于让一次抖动锁死五分钟。
const PRICING_FAIL_TTL_MS = 30 * 1000
const pricingCache = new Map()

function invalidatePricing(providerId) {
  pricingCache.delete(providerId)
}

async function loadProviderPricing(providerId, { fresh = false, prefetchedPricing = null } = {}) {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new HttpError(404, '站点不存在')

  const cached = pricingCache.get(providerId)
  if (!fresh && cached) {
    const ttl = cached.error ? PRICING_FAIL_TTL_MS : PRICING_TTL_MS
    if (Date.now() - cached.at < ttl) {
      if (cached.error) {
        const cachedError = new HttpError(502, cached.error)
        if (cached.code) cachedError.code = cached.code
        throw cachedError
      }
    }
  }

  let pricing
  if (!fresh && cached && !cached.error && Date.now() - cached.at < PRICING_TTL_MS) {
    pricing = cached.data
  } else {
    try {
      const adminToken = await inv.revealAdminToken(provider.id)
      pricing = await providers.fetchProviderPricing({
        baseUrl: inv.apiBaseOf(provider),
        adminToken,
        kind: provider.kind,
        prefetchedPricing,
      })
      pricingCache.set(providerId, { at: Date.now(), data: pricing })
    } catch (error) {
      const message = error.message || String(error)
      pricingCache.set(providerId, { at: Date.now(), error: message, code: error.code || null })
      // 令牌失效：登录过的站先自动重登一次（冷却 10 分钟），成功就用新令牌
      // 重取一次；手动令牌/重登失败才标红到站点卡
      if (/HTTP (401|403)/.test(message)) {
        const relogin = await inv.autoRelogin(provider.id)
        if (relogin.ok) {
          invalidatePricing(provider.id)
          const retried = await providers.fetchProviderPricing({
            baseUrl: inv.apiBaseOf(provider),
            adminToken: relogin.token,
            kind: provider.kind,
            prefetchedPricing,
          })
          pricingCache.set(providerId, { at: Date.now(), data: retried })
          pricing = retried
        } else {
          await inv.setTokenStatus(provider.id, { ok: false, message }).catch(() => {})
          throw new HttpError(502, `${message}（${relogin.reason}）`)
        }
      } else {
        const wrapped = new HttpError(502, message)
        // 保留 fetchProviderPricing 打的机器可读标记（如 NO_PRICING_SOURCE），
        // 否则「可选」调用方只能靠中文文案判断，文案一改就失效
        if (error.code) wrapped.code = error.code
        throw wrapped
      }
    }
  }

  const byModel = new Map()
  for (const model of pricing.models) {
    const key = inv.normalizeModelKey(model.name)
    if (!byModel.has(key)) byModel.set(key, model)
  }
  // 分组已知时优先按 (分组, 模型) 取——同一模型在不同分组可能是不同上游、不同原价
  const byGroupModel = new Map()
  for (const model of pricing.byGroup || []) {
    if (!model.group) continue
    // 键一律归一化：令牌列表/广场/用户手选三处的分组名常差一个空格或全半角
    byGroupModel.set(`${inv.normalizeGroup(model.group)}::${inv.normalizeModelKey(model.name)}`, model)
  }
  // 同一个分组在两个接口里可能叫不同名字：鑫旺的 /api/pricing 叫
  // 「Deepseek《常规全天峰谷价》实际倍率0.1左右」，模型广场叫「Deepseek《常规》」。
  // Key 上记的是前者、价目表按后者索引，精确匹配永远 miss，价格就退回全站价（0.055 = 1×0.055）。
  // 这里按「倍率相同」或「名字前缀包含」把别名登记进去，让两套名字指向同一条价。
  const plazaGroups = new Map()
  for (const model of pricing.byGroup || []) {
    if (!model.group) continue
    if (!plazaGroups.has(model.group)) plazaGroups.set(model.group, model.rate ?? null)
  }
  const siteGroupList = (provider.siteGroups || []).map((g) => ({
    name: inv.normalizeGroup(g.name || ''),
    rate: Number.isFinite(g.rate) ? g.rate : null,
  })).filter((g) => g.name)
  for (const [plazaName, plazaRate] of plazaGroups) {
    const pKey = inv.normalizeGroup(plazaName)
    if (!pKey) continue
    const alias = siteGroupList.find((g) => {
      if (g.name === pKey) return false
      if (Number.isFinite(g.rate) && Number.isFinite(plazaRate) && Math.abs(g.rate - plazaRate) < 1e-9) return true
      return g.name.startsWith(pKey) || pKey.startsWith(g.name)
    })
    if (!alias) continue
    for (const model of pricing.byGroup || []) {
      if (inv.normalizeGroup(model.group || '') !== pKey) continue
      const key = `${alias.name}::${inv.normalizeModelKey(model.name)}`
      if (!byGroupModel.has(key)) byGroupModel.set(key, model)
    }
  }

  const offers = db.offers.filter((o) => o.providerId === provider.id)
  // 分组已知、站点也确实公布了分组时，绝不退到「全站同名模型」：那是别的分组的原价，
  // 乘上本 Key 的倍率会得到一个谁都没报过的数（鑫旺 0.055 就是这么来的）。
  const groupNames = new Set(
    [...(pricing.byGroup || [])].map((m) => inv.normalizeGroup(m.group || '')).filter(Boolean),
  )
  const publishesGroups = groupNames.size > 0
  const match = (offer, group) => {
    const want = group ? inv.normalizeGroup(group) : ''
    if (want) {
      const hit = byGroupModel.get(`${want}::${offer.modelKey}`)
      if (hit) return hit
      const byName = byGroupModel.get(`${want}::${inv.normalizeModelKey(offer.upstreamName)}`)
      if (byName) return byName
      if (publishesGroups) {
        const elsewhere = [...byGroupModel.keys()].some((k) => k.endsWith(`::${offer.modelKey}`))
        if (elsewhere) return null
      }
    }
    return (
      byModel.get(offer.modelKey) ||
      byModel.get(inv.normalizeModelKey(offer.upstreamName)) ||
      null
    )
  }

  const credentials = db.credentials.filter((c) => c.providerId === provider.id)
  // 「当前分组」取第一把 Key 的分组：分组是 Key 的属性（不同 Key 可能买的是不同套餐），
  // 但绝大多数站一个账号一个分组，用第一把来展示足够。
  const credential = credentials[0] || null

  return {
    db,
    provider,
    credential,
    credentials,
    pricing,
    offers,
    byModel,
    byGroupModel,
    match,
    benchTable: await bench.readBenchmarks(),
  }
}

/**
 * 列出该站的分组，并预估每个分组能覆盖多少个模型。
 *
 * 这一步只读不写，用户选中之后再调 apply-group——因为「选哪个分组」是用户的
 * 商务事实（他买的是哪个套餐），工具不该替他猜。
 */
route('GET', /^\/api\/providers\/([\w-]+)\/groups$/, async (ctx) => {
  const credentialId = ctx.query?.get('credentialId') || ''
  const fresh = ctx.query?.get('fresh') === '1'
  const { db, provider, credential, credentials, pricing, offers, match, byGroupModel } = await loadProviderPricing(
    ctx.params[0],
    { fresh },
  )
  // 分组是「这把 Key」的属性：从哪一行点进来的，就显示哪一把的当前分组。
  const active = credentials.find((c) => c.id === credentialId) || credential
  const current = active?.group || ''

  // 广场能给出「哪个分组有哪些模型」，就按分组严格数；只有渠道数据时只能全站数，
  // 每个分组都会显示成同一个数——那就没意义了，所以优先用严格口径。
  // 例外：channels 的 byGroup 是「平台目录 × 分组」的笛卡尔积，按它数会把整个平台的
  // 模型都算成这一档的（秋 API 实际 2 个模型被数成 46 个），所以直接数自己的供给。
  const catalogOnly = pricing?.catalog === true
  const strict = byGroupModel.size > 0 && !catalogOnly
  const coveredIn = (groupName) =>
    catalogOnly
      ? offers.filter(
          (offer) => !offer.delistedAt && inv.normalizeGroup(offer.group || '') === inv.normalizeGroup(groupName),
        ).length
      : strict
        ? offers.filter((offer) => byGroupModel.has(`${groupName}::${offer.modelKey}`)).length
        : offers.filter((offer) => match(offer, groupName)).length

  // 每个分组的「算出倍率」：单价 ÷ 基准价。列表里直接给出来，
  // 否则用户得先预览一遍那一档才知道它到底是不是真的 ×0.06。
  const benchmarksForGroups = await bench.readBenchmarks().catch(() => ({}))
  const groupCurrency = declaredPriceCurrency(db.providers.find((p) => p.id === ctx.params[0]))
  const groupFx = fxLib.ensureFx(db.settings || {}).rates.CNY
  // 每个分组的「算出倍率」：单价 ÷ 基准价。另外算一个「站点自洽度」：
  // 站点给的成交单价 vs 它自己那条 base × 它自己写的倍率。
  // 这两个数分母不同（站点 base 常常不等于基准价），把它们互相比只会制造假警报：
  // 凌风 base 0.3、基准价 2，站点写 ×0.05，算出必然是 ×0.0075——差的正是 0.3÷2，
  // 那不是我们算错，是站点把 base 定得比基准价低 6.7 倍。
  const derivedOf = (groupName, groupRate = null) => {
    const ratios = []
    const drifts = []
    for (const m of pricing.byGroup || []) {
      if (inv.normalizeGroup(m.group) !== inv.normalizeGroup(groupName)) continue
      const base = Number.isFinite(m.absoluteIn) ? m.absoluteIn : Number.isFinite(m.inPrice) ? m.inPrice : null
      if (!Number.isFinite(base) || base <= 0) continue
      // 没公布分组倍率的站（channels 站常常 rate=null）：inPrice 就是成交单价，别再乘一遍。
      // 渠道价目表的条目有时连 rate 都不带，那就用分组公布的那一档，最后才当 ×1。
      const mult = Number.isFinite(m.absoluteIn)
        ? 1
        : Number.isFinite(m.rate)
          ? m.rate
          : Number.isFinite(groupRate)
            ? groupRate
            : 1
      const unit = Math.round(base * mult * 10000) / 10000
      // 站点自己那套账：base × 倍率 ≈ 它给的成交价。不等就是站点没按自己公布的倍率给价。
      // 只在该条目自己带倍率时核对（广场条目常常只给成交价，inPrice 已是折后价，
      // 再乘一遍必然对不上）；并且容忍四舍五入：绝对差 ≤0.0015 或相对差 ≤15% 都算一致。
      const stationBase = Number(m.inPrice)
      const stationRate = Number.isFinite(m.rate) ? m.rate : null
      if (Number.isFinite(stationBase) && stationBase > 0 && stationRate !== null && stationRate > 0) {
        const expected = stationBase * stationRate
        const tolerance = Math.max(0.0015, expected * 0.15)
        if (expected > 0 && Math.abs(unit - expected) > tolerance) drifts.push(Math.abs(unit - expected) / expected)
      }
      const quote = deriveQuote({
        siteIn: unit,
        siteOut: Number.isFinite(m.absoluteOut) ? m.absoluteOut : Number.isFinite(m.outPrice) ? m.outPrice : null,
        siteCurrency: groupCurrency,
        bench: benchmarksForGroups[inv.normalizeModelKey(m.name)] || null,
        peakMultiplier: Number(m.peakWindows?.maxMultiplier) > 1 ? Number(m.peakWindows.maxMultiplier) : null,
        fx: groupFx,
      })
      if (Number.isFinite(quote?.ratioIn) && quote.ratioIn > 0) ratios.push(quote.ratioIn)
    }
    return {
      derivedRate: ratios.length ? median(ratios) : null,
      // 最大偏差，用「有没有哪一条没按倍率给价」当判据
      stationDrift: drifts.length ? Math.max(...drifts) : null,
    }
  }

  // 只列「已经接进来的 Key 所在的分组」。站点动辄二三十档，其余那些跟这个站的
  // 账单没有关系，读出来只会让面板变成一张看不懂的价目墙。
  const ownGroups = []
  for (const c of credentials) {
    const name = String(c.group || '').trim()
    if (!name) continue
    if (ownGroups.some((g) => inv.normalizeGroup(g) === inv.normalizeGroup(name))) continue
    ownGroups.push(name)
  }
  const interested = ownGroups.length
    ? (pricing.groups || []).filter((g) =>
        ownGroups.some((name) => inv.normalizeGroup(name) === inv.normalizeGroup(g.name)),
      )
    : // 一个分组都还没落到 Key 上（刚建站、刚登录完）：这时把站点公布的分组全列出来，
      // 否则面板空着，用户连「该选哪一档」都看不到，也就永远走不到下一步。
      (pricing.groups || [])
  // Key 上挂的分组名站点已经没有了（改名/下线）：也要列出来，否则面板什么都不显示，
  // 用户根本不知道「我挂的这一档在站点上已经不存在」。倍率能从上一次同步存下的
  // siteGroups 里认出来就带上，别显示成「—」让人以为没算。
  const staleRateOf = (name) =>
    (provider?.siteGroups || []).find((g) => inv.normalizeGroup(g.name) === inv.normalizeGroup(name))?.rate ?? null
  const stale = ownGroups
    .filter((name) => !interested.some((g) => inv.normalizeGroup(g.name) === inv.normalizeGroup(name)))
    .map((name) => ({ name, rate: staleRateOf(name), stale: true }))

  const groups = [...interested, ...stale]
    .map((g) => {
      const { derivedRate, stationDrift } = derivedOf(g.name, g.rate)
      return {
        name: g.name,
        rate: g.rate,
        // 站点上已经没有这一档了（改名或下线），前端要显式提醒
        stale: Boolean(g.stale),
        derivedRate,
        // 「一致」只看站点自己那套账：它写的倍率 × 它的 base 是否等于它给的价。
        // 和 derivedRate 差多少，是「站点 base 与基准价差几倍」，那是站点的定价策略，
        // 不是算错——所以不拿这两个数互相比。
        rateMatches: Number.isFinite(stationDrift) ? stationDrift < 0.05 : null,
        // 站点自己账上的最大偏差（null = 没法核对，比如广场只给成交价不给倍率）
        stationDrift: Number.isFinite(stationDrift) ? stationDrift : null,
        // 站点倍率 × 基准差 = 算出倍率；把这个倍数给前端，让用户一眼看出两个数为什么不一样
        benchGap:
          Number.isFinite(derivedRate) && Number.isFinite(g.rate) && g.rate > 0 && derivedRate > 0
            ? Math.round((derivedRate / g.rate) * 1000) / 1000
            : null,
        modelCount: coveredIn(g.name),
        // 名字按归一后的口径比：站点写成「GLM 」和「glm」是同一档
        isCurrent: Boolean(current) && inv.normalizeGroup(g.name) === inv.normalizeGroup(current),
      }
    })
    // 当前档永远排最前，其余按能覆盖的模型数、倍率
    .sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
      if (b.modelCount !== a.modelCount) return b.modelCount - a.modelCount
      return (a.rate ?? 99) - (b.rate ?? 99)
    })

  const unmatched = offers.filter((offer) => !match(offer, current)).map((o) => o.upstreamName)

  return {
    providerId: ctx.params[0],
    credentialId: active?.id || null,
    credentialLabel: active?.label || null,
    keyCount: credentials.length,
    current,
    source: pricing.source,
    groups,
    unmatched,
    // 一个分组都没有时，前端直接提示「读不到分组」
    hasGroupInfo: groups.some((g) => g.rate !== null),
  }
})

/**
 * 应用某个分组的倍率：把 Key 的分组记下来，再按这个分组把倍率/价格落到 offer。
 *
 * 写完之后全站的价格、比价、决策、路由会一起变——因为它们都读同一份 offers。
 */
/**
 * 两条落价路径（apply-group / detect-groups）共用的单行落价：
 * 取站点价 → 套三分支 → 写分组与时间戳。此前两处各写一遍循环骨架，已经漂移过一次。
 * requireHit=true 时匹配不到返回 { unmatched }（apply-group 的语义）；
 * detect-groups 用 false——它没匹配到也要先把分组记下来。
 */
/**
 * 落价用的汇率：站点自己能定，定不了才用市场汇率。
 *
 * 为什么要有这一层：`provider.billingUnitCny` 回答的是「站点价目表上 1 个单位
 * 数字，实际花我多少人民币」——这是**购汇成本**，不是币种。
 *   · 秋：数字是人民币、符号印成 `$`          → 1（声明币种错了，见 currency-suspect）
 *   · 凌风：数字是美元、1 美元额度花 ¥7.2      → 7.2（与市场汇率一致，看不出差别）
 *   · 某站「充 100 得 100 美元额度」           → 1（这时它比市场便宜 7 倍，是真便宜）
 * 也就是说：币种决定「×不×汇率」，这个数决定「×多少」。默认 null = 用市场汇率，
 * 行为与改动前完全一致。
 */
function siteUnitOf(provider) {
  const own = Number(provider?.billingUnitCny)
  return Number.isFinite(own) && own > 0 ? own : null
}

function applyPricingRow(offer, { match, group, rate, byGroupModel, benchTable, currency, requireHit = true, groups = [], fx = null, billingUnitCny = null }) {
  const key = offer.benchmarkKey || offer.modelKey || offer.upstreamName
  // 手填价优先：同步不能覆盖用户明确填过的价。
  // 以前同步照写站点价、只把手填值留在 settings 里，结果价目表显示 0.1（手填优先）、
  // 站点卡胶囊显示 ×0.004（按被覆盖后的 0.008 算）——同一行两个数，
  // 用户看到的就是「我没改价，倍率自己变了」。
  // 例外：显式换分组（group 与行上不同）时按新档重算，那是用户点「用这一档」的动作。
  const switchingGroup = Boolean(group) && inv.normalizeGroup(group) !== inv.normalizeGroup(offer.group || '')
  const hit = match(offer, group)
  if (offer.priceSource === 'manual-list' && !switchingGroup) {
    const benchRow = benchTable[key] || null
    // 站点原价照样刷新：手填的是「你愿意付的价」，但报告里要说的「站点现在多少钱」
    // 必须是最新的，否则 manualStale 会拿半年前的 siteBase 去比，永远报「不符」。
    const freshBaseIn = Number.isFinite(Number(hit?.inPrice)) ? Number(hit.inPrice) : Number(hit?.absoluteIn)
    const freshBaseOut = Number.isFinite(Number(hit?.outPrice)) ? Number(hit.outPrice) : Number(hit?.absoluteOut)
    if (Number.isFinite(freshBaseIn) && freshBaseIn > 0) offer.siteBaseIn = freshBaseIn
    if (Number.isFinite(freshBaseOut) && freshBaseOut > 0) offer.siteBaseOut = freshBaseOut
    const quote = benchRow ? ratioFromOffer(offer, benchRow, fx) : null
    if (quote) {
      offer.ratioIn = quote.ratioIn
      offer.ratioOut = quote.ratioOut
      offer.ratio = quote.ratioIn
      offer.ratioSource = 'manual'
      offer.benchIn = benchRow.in
      offer.benchOut = benchRow.out
      offer.benchCurrency = benchRow.currency || 'CNY'
      offer.quoteAt = new Date().toISOString()
    }
    if (billingUnitCny === null) delete offer.billingUnitCny
    else offer.billingUnitCny = billingUnitCny
    offer.updatedAt = new Date().toISOString()
    return { via: 'manual-kept', key }
  }
  if (!hit && requireHit) return { unmatched: true }
  // 站点公布了分组、该模型也在别组价目表里，但不在本 Key 的分组里：
  // 不能拿「基准价 × 本组倍率」硬估一个谁都没报过的价（跨组的图片模型尤其明显）。
  // 清掉旧同步可能留下的派生价，保持「未定价」等用户手填或换分组。
  if (!hit && group && (groups || []).length > 0 && byGroupModel && byGroupModel.size > 0) {
    const modelKey = offer.modelKey || inv.normalizeModelKey(offer.upstreamName || '')
    const existsElsewhere = modelKey && [...byGroupModel.keys()].some((k) => k.endsWith(`::${modelKey}`))
    if (existsElsewhere) {
      offer.pricingMode = 'manual'
      offer.ratio = null
      offer.ratioIn = null
      offer.ratioOut = null
      offer.inPrice = null
      offer.outPrice = null
      offer.priceUnit = 'per_mtok'
      offer.updatedAt = new Date().toISOString()
      return { via: 'skip', key }
    }
  }
  // 分组自带的峰谷声明：站点要是明确说了「这个分组不按峰谷计费」，
  // 就不该再拿基准价的谷价去猜（Fox 这类站就是这样被算高一倍的）
  const groupMeta = (groups || []).find((g) => inv.normalizeGroup(g.name) === inv.normalizeGroup(group)) || null
  const via = inv.applySitePricing(offer, {
    exact: byGroupModel.get(`${inv.normalizeGroup(group)}::${offer.modelKey}`) || null,
    rate,
    sitePrice: hit,
    hasBench: Boolean(benchTable[key]),
    // 站点价目表的币种：由站点声明（core/currency.js），与「钱包币种」分开
    currency,
    // 基准价的币种：倍率模式的价格是「基准价 × 倍率」，钱在基准价那个币种里，
    // 不是站点报价的币种——不传下去就会出现「按人民币算、标美元」的行
    benchCurrency: benchTable[key]?.currency ?? null,
    // 基准价整条传下去：识别「站点标价是峰价还是谷价」要拿原价对两档价比
    bench: benchTable[key] || null,
    // null = 站点没声明（按原价推断）；false = 站点说了不分峰谷；true = 明确分峰谷
    groupPeakEnabled: groupMeta && groupMeta.peakEnabled !== undefined ? Boolean(groupMeta.peakEnabled) : null,
    // 汇率：倍率 = 单价 ÷ 基准价，两边币种可能不同，必须先折到同一币种（core/quote.js）
    fx,
    // 站点是否公布了分组：公布却没对上名字时要 skip（别拿原价冒充成交价），
    // 压根不公布分组的站 ×1 就是真实价
    sitePublishesGroups: (groups || []).length > 0,
  })
  // 必须归一化：站点令牌列表里的分组名常带尾随空格，直接写进去会和
  // syncOffers 里归一化过的去重键永远对不上，每同步一轮多插一整套行
  if (group) offer.group = inv.normalizeGroup(group)
  // 站点记账额度的换算系数（充 ¥__ 得 1 额度）：落给 offer 自己，比价时才算得进去
  // （core/pricing.js 的 offerCost）。站点没填就清掉，免得改了单位之后还留着旧值。
  if (billingUnitCny === null) delete offer.billingUnitCny
  else offer.billingUnitCny = billingUnitCny
  offer.updatedAt = new Date().toISOString()
  return { via, key }
}

/**
 * 把「库里存的 Key 分组名」重新对回站点现在的名字。
 *
 * 为什么需要：分组名是站点侧随时会改的展示文案（INAI 把「DS 0.09x 特惠」改成
 * 「DS 0.06x 特惠」、凌风从 0.03 改到 0.05），也不是每类站点都提供「这把 Key 属于哪个组」
 * 的接口（sub2api 的广场站根本没有令牌列表）。名字一旦对不上价格表，落价就只能退回
 * 全站价，价目表也会显示成「倍率未知」。
 *
 * 做法：名字在站点分组表里查不到时，用**倍率**认领——Key 自己的 tokenRate、或它名下
 * 各行记住的 siteRatio/ratio，与站点某分组的 rate_multiplier 完全相等；若倍率撞车，
 * 再用「站点那个分组确实挂过这把 Key 现有的模型」来定唯一。
 *
 * 手选的（groupSource='manual'）不动：那是用户买的档位，只记一条 unresolved 让界面提示。
 */
async function reconcileCredentialGroups(providerId, { pricing, ratioTable }) {
  const empty = { renamed: [], unresolved: [] }
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) return empty

  const site = new Map()
  const add = (name, rate, id = null) => {
    const key = inv.normalizeGroup(name || '')
    if (!key) return
    const prev = site.get(key)
    if (!prev) {
      site.set(key, { name: key, rate: Number.isFinite(rate) ? rate : null, id: id || null })
      return
    }
    if (!Number.isFinite(prev.rate) && Number.isFinite(rate)) prev.rate = rate
    if (!prev.id && id) prev.id = id
  }
  for (const g of pricing?.groups || []) add(g.name, g.rate, g.id ?? null)
  for (const g of ratioTable?.groups || []) add(g.name, g.rate)
  // 同步存档的分组表是最后一道：广场只列「有模型的分组」，别的分组（Grok/Codex/Nvidia）
  // 只在 /api/pricing 里出现过，改名判断不能因此把它们当成「站点没有」。
  for (const g of provider.siteGroups || []) add(g.name, g.rate)
  if (!site.size) return empty

  // 站点每个分组挂了哪些模型：倍率撞车时用来挑对的那一个
  const modelsOfGroup = new Map()
  for (const m of pricing?.byGroup || []) {
    if (!m?.group || !m?.name) continue
    const key = inv.normalizeGroup(m.group)
    if (!modelsOfGroup.has(key)) modelsOfGroup.set(key, new Set())
    modelsOfGroup.get(key).add(inv.normalizeModelKey(m.name))
  }

  const offers = db.offers.filter((o) => o.providerId === providerId && !o.delistedAt)
  // 每个分组每条模型的「成交单价」——用来在分组名改过、站点又不给倍率时认领分组。
  // 为什么需要它：鑫旺这类广场的 rate_multiplier 全是空的，只有成交价，
  // 名字对不上就只能靠「你 Key 上现有的价 = 这个分组的价」来认。
  const absOfGroupModel = new Map()
  for (const m of pricing?.byGroup || []) {
    if (!m?.group || !m?.name) continue
    const unit = Number.isFinite(m.absoluteIn) ? Number(m.absoluteIn) : Number(m.inPrice)
    if (!Number.isFinite(unit) || unit <= 0) continue
    absOfGroupModel.set(`${inv.normalizeGroup(m.group)}::${inv.normalizeModelKey(m.name)}`, unit)
  }
  // 分组级「折算倍率」= 该组模型的成交价 ÷ 基准价。站点不给 rate_multiplier 时，
  // 这是唯一能跟 Key 上记的倍率对上的东西（鑫旺《常规》：0.11 ÷ 2 = 0.055 = 该 Key 的倍率）。
  const benchForClaim = await bench.readBenchmarks().catch(() => ({}))
  const groupRatioOf = (groupName) => {
    const want = inv.normalizeGroup(groupName)
    const vals = []
    for (const m of pricing?.byGroup || []) {
      if (inv.normalizeGroup(m.group || '') !== want) continue
      const unit = Number.isFinite(m.absoluteIn) ? Number(m.absoluteIn) : Number(m.inPrice)
      const benchIn = Number(benchForClaim[inv.normalizeModelKey(m.name)]?.in)
      if (Number.isFinite(unit) && unit > 0 && Number.isFinite(benchIn) && benchIn > 0) vals.push(unit / benchIn)
    }
    if (!vals.length) return null
    vals.sort((a, b) => a - b)
    return vals[Math.floor(vals.length / 2)]
  }
  /** 按「分组折算倍率 ≈ Key 倍率」认领，返回 {group, ratio, hits} 或 null */
  const rateFitClaim = (targetRate) => {
    if (!Number.isFinite(targetRate) || targetRate <= 0) return null
    const hits = []
    for (const g of site.values()) {
      const ratio = groupRatioOf(g.name)
      if (!Number.isFinite(ratio) || ratio <= 0) continue
      if (Math.abs(ratio - targetRate) / targetRate <= 0.1) hits.push({ g, ratio })
    }
    if (hits.length !== 1) return null
    return { group: hits[0].g, ratio: hits[0].ratio }
  }
  /** 用「现有成交价」给这把 Key 找分组，返回 {group, hits, total} 或 null */  const priceFit = (own) => {
    if (!absOfGroupModel.size) return null
    const priced = own
      .map((o) => ({
        key: inv.normalizeModelKey(o.modelKey || o.upstreamName || ''),
        price: Number(o.inPrice),
      }))
      .filter((x) => x.key && Number.isFinite(x.price) && x.price > 0)
    if (!priced.length) return null
    const scored = []
    for (const g of site.values()) {
      let hits = 0
      for (const row of priced) {
        const unit = absOfGroupModel.get(`${inv.normalizeGroup(g.name)}::${row.key}`)
        if (!Number.isFinite(unit) || unit <= 0) continue
        if (Math.abs(row.price - unit) / unit <= 0.02) hits += 1
      }
      scored.push({ g, hits })
    }
    scored.sort((a, b) => b.hits - a.hits)
    const top = scored[0]
    const second = scored[1]
    const need = Math.min(2, priced.length)
    if (!top || top.hits < need) return null
    if (second && second.hits >= top.hits) return null
    return { group: top.g, hits: top.hits, total: priced.length }
  }
  const renamed = []
  const unresolved = []
  for (const credential of db.credentials.filter((c) => c.providerId === providerId)) {
    const current = inv.normalizeGroup(credential.group || '')
    if (credential.groupSource === 'manual') {
      if (current && !site.has(current)) {
        unresolved.push({
          credentialId: credential.id,
          label: credential.label,
          group: credential.group || '',
          reason: 'pinned-stale',
        })
      }
      continue
    }
    if (current && site.has(current)) continue

    const own = offers.filter((o) => o.credentialId === credential.id)
    const ownModels = new Set(
      own.map((o) => inv.normalizeModelKey(o.modelKey || o.upstreamName || '')).filter(Boolean),
    )
    const rates = new Set()
    if (Number.isFinite(credential.tokenRate) && credential.tokenRate > 0) rates.add(credential.tokenRate)
    for (const o of own) {
      const r = Number(o.siteRatio ?? o.ratio)
      if (Number.isFinite(r) && r > 0) rates.add(r)
    }
    const base = { credentialId: credential.id, label: credential.label, group: credential.group || '' }
    // 先试「按成交价认领」：站点改了分组名、又不公布倍率时，这是唯一还能用的凭据
    const byPrice = priceFit(own)
    const byRatioFit = rates.size ? null : rateFitClaim(Number(credential.tokenRate))
    if (!rates.size) {
      const fit = byRatioFit || (byPrice ? { group: byPrice.group, ratio: byPrice.group.rate ?? null, hits: byPrice.hits } : null)
      if (fit) {
        const next = fit.group
        await inv.updateCredential(credential.id, {
          group: next.name,
          groupSource: 'auto',
          previousGroup: credential.group || null,
          groupRenamedAt: new Date().toISOString(),
        })
        renamed.push({
          credentialId: credential.id,
          label: credential.label,
          from: credential.group || '',
          to: next.name,
          rate: next.rate ?? null,
          source: byRatioFit ? 'ratio-fit' : 'price-fit',
          hits: byPrice?.hits ?? null,
          total: byPrice?.total ?? null,
        })
        continue
      }
      unresolved.push({ ...base, reason: 'no-rate' })
      continue
    }

    let candidates = [...site.values()].filter(
      (g) =>
        Number.isFinite(g.rate) && [...rates].some((r) => Math.abs(g.rate - r) < 1e-9),
    )
    if (candidates.length > 1) {
      const scored = candidates.map((g) => {
        const models = modelsOfGroup.get(inv.normalizeGroup(g.name))
        const hits = models ? [...models].filter((m) => ownModels.has(m)).length : 0
        return { g, hits }
      })
      scored.sort((a, b) => b.hits - a.hits)
      if (scored[0].hits > 0 && (scored[1]?.hits ?? 0) < scored[0].hits) candidates = [scored[0].g]
    }
    if (candidates.length !== 1) {
      // 倍率认不出来，退一步：先按「分组折算倍率 = Key 倍率」，再按「成交价吻合」。
      // 这一条能救回「rate 全空」的站（鑫旺）和「倍率撞车」的站。
      const fit = rateFitClaim(Number(credential.tokenRate)) || (byPrice ? { group: byPrice.group, ratio: null, hits: byPrice.hits } : null)
      if (fit) {
        const next = fit.group
        await inv.updateCredential(credential.id, {
          group: next.name,
          groupSource: 'auto',
          previousGroup: credential.group || null,
          groupRenamedAt: new Date().toISOString(),
        })
        renamed.push({
          credentialId: credential.id,
          label: credential.label,
          from: credential.group || '',
          to: next.name,
          rate: next.rate ?? null,
          source: fit.ratio ? 'ratio-fit' : 'price-fit',
          hits: byPrice?.hits ?? null,
          total: byPrice?.total ?? null,
        })
        continue
      }
      unresolved.push({
        ...base,
        reason: candidates.length ? 'ambiguous' : 'no-match',
        candidates: candidates.map((g) => g.name),
        rates: [...rates],
      })
      continue
    }
    const next = candidates[0]
    await inv.updateCredential(credential.id, {
      group: next.name,
      groupSource: 'auto',
      previousGroup: credential.group || null,
      groupRenamedAt: new Date().toISOString(),
    })
    renamed.push({
      credentialId: credential.id,
      label: credential.label,
      from: credential.group || '',
      to: next.name,
      rate: next.rate,
      source: 'rate',
    })
  }
  return { renamed, unresolved }
}

/**
 * 行上自己记着的倍率。
 *
 * 站点给的分组名会被改（INAI「DS 0.09x 特惠」→「DS 0.06x 特惠」、凌风 0.03→0.05），
 * 这时按名字查倍率必然查空；但这一行当初就是按某个倍率落过价的，
 * `siteRatio`/`ratio` 就是那个值的凭据——用它比「算不出来就保留旧价」正确得多。
 */
function ownRateOf(offer) {
  const v = Number(offer?.siteRatio ?? offer?.ratio)
  return Number.isFinite(v) && v > 0 ? v : null
}

/**
 * 按站点价把「某个分组下的某个模型」的行重落一次。
 *
 * 用途：清除手填价这类「用户刚把手拿开」的时刻，必须立刻回到站点口径，
 * 否则要等到下一次同步才正确，中间显示的仍是半旧数字。
 * 走的是 applyPricingRow，与 full-sync / apply-group 完全同一条路径——
 * 以前每加一个入口就复制一份算价逻辑，口径已经漂移过好几回。
 *
 * @returns {Promise<number>} 实际重落的行数（0 = 价目表读不到、也没有可用的倍率）
 */
async function repriceOfferFromSite(providerId, { group, modelKey }) {
  // 站点读不到时用行上存着的「站点原价 + 当初的倍率」本地还原，不必等下一次同步
  const restoreFromStored = async (rate = null) => {
    let n = 0
    await store.mutate((d) => {
      for (const offer of d.offers) {
        if (offer.providerId !== providerId) continue
        if (inv.normalizeModelKey(offer.modelKey || offer.upstreamName || '') !== modelKey) continue
        const useRate = Number(rate) > 0 ? Number(rate) : ownRateOf(offer)
        const baseIn = Number(offer.siteBaseIn)
        const baseOut = Number(offer.siteBaseOut)
        if (!(useRate > 0) || !(baseIn > 0)) continue
        const peak = Number(offer.peakFactor) > 1 ? Number(offer.peakFactor) : 1
        const round = (v) => Math.round(v * 1000) / 1000
        offer.offPeakIn = round(baseIn * useRate)
        offer.offPeakOut = baseOut > 0 ? round(baseOut * useRate) : offer.offPeakOut
        offer.inPrice = round(baseIn * useRate * peak)
        offer.outPrice = baseOut > 0 ? round(baseOut * useRate * peak) : offer.outPrice
        offer.pricingMode = 'manual'
        n += 1
      }
    })
    return n
  }
  let loaded
  try {
    loaded = await loadProviderPricing(providerId, { fresh: true })
  } catch (error) {
    console.error('[price-list] 重落价读不到价目表：', error?.message || error)
    // 价格表读不到（站点抖动/5 分钟失败缓存）：按行上存的站点原价还原，
    // 别让「清除手填」看起来没生效
    return restoreFromStored(null)
  }
  const { provider, pricing, match, byGroupModel, benchTable } = loaded
  const key = inv.normalizeGroup(group)
  // 分组倍率有两个出处：实时价目表、同步存档的 siteGroups；都对不上就看行自己的
  const groupRate =
    pricing?.groups?.find((g) => inv.normalizeGroup(g.name) === key)?.rate ??
    (provider.siteGroups || []).find((g) => inv.normalizeGroup(g.name) === key)?.rate ??
    null
  let touched = 0
  await store.mutate((d) => {
    for (const offer of d.offers) {
      if (offer.providerId !== providerId) continue
      if (inv.normalizeModelKey(offer.modelKey || offer.upstreamName || '') !== modelKey) continue
      const rate = Number(groupRate) > 0 ? groupRate : ownRateOf(offer)
      if (!(Number(rate) > 0)) continue
      applyPricingRow(offer, {
        match,
        group,
        rate,
        byGroupModel,
        benchTable,
        currency: declaredPriceCurrency(provider),
        requireHit: false,
        groups: pricing.groups || [],
        fx: fxLib.ensureFx(d.settings || {}).rates.CNY,
        billingUnitCny: siteUnitOf(provider),
      })
      touched += 1
    }
  })
  if (touched === 0) {
    // 价目表读到了但这条模型不在里面（站点只给分组不给模型）：
    // 同样按行上存的站点原价还原，避免停在一个手填的旧数字上。
    touched = await restoreFromStored(groupRate)
  }
  return touched
}

route('POST', /^\/api\/providers\/([\w-]+)\/apply-group$/, async (ctx) => {
  const providerId = ctx.params[0]
  const group = inv.normalizeGroup(ctx.body.group)
  const credentialId = String(ctx.body.credentialId || '')
  const { provider, credential, credentials, pricing, offers, match, benchTable, byGroupModel } =
    await loadProviderPricing(providerId)

  // 分组是 Key 的属性，必须作用在「你点的那把 Key」上，不能默认第一把
  const target = credentials.find((c) => c.id === credentialId) || credential
  if (!target) throw new HttpError(400, '该站点还没有 Key')

  // 分组名两侧可能有空白差异（实测 Key 存的「国模-0045 p哥」与站点公布的
  // 「国模-0045 p哥 」差一个尾随空格），归一化后再匹配，否则倍率解析成 null，
  // 落价会退回「原价手填」，价格直接放大约 10 倍
  const rateOfGroup = new Map(pricing.groups.map((g) => [inv.normalizeGroup(g.name), g.rate]))
  const rates = pricing.groups.map((g) => g.rate).filter((r) => typeof r === 'number')
  const uniformRate = rates.length > 0 && rates.every((r) => r === rates[0]) ? rates[0] : null
  // 分组没给（或这个站只有一个分组）时，能确定倍率就用，确定不了就按原价算
  const rate = group && rateOfGroup.has(group) ? rateOfGroup.get(group) : uniformRate

  // 记下这把 Key 属于哪个分组，下次打开就不用再选
  const prevGroup = inv.normalizeGroup(target.group)
  if (group !== prevGroup) {
    // 用户在「导入倍率」里手选的分组：标记 manual，之后自动识别不覆盖
    await inv.updateCredential(target.id, { group, groupSource: 'manual' })
  }

  let updated = 0
  let viaRatio = 0
  let viaPercall = 0
  const unmatched = []
  const missingBench = []
  const report = { migrated: 0, merged: null }

  await store.mutate((d) => {
    // 换分组先把这把 Key 的行一起迁过去：分组只认 Key，行上的 group 只是
    // 「落价时用的快照」。不迁的话下次同步会按「分组 + 模型名」再插一条，
    // 同一模型在旧组、新组各一条（RapidApi 实锤）。
    const migrated = inv.rekeyCredentialOffers(d, target.id, group)
    report.migrated = migrated.moved
    for (const offer of d.offers) {
      if (offer.providerId !== provider.id) continue
      // 只接管属于这把 Key 的行。优先按 credentialId 精确判断——
      // 两把 Key 都在默认分组时，光看 group 会互相踩。
      // 没有 credentialId 的老数据才回落到 group 比较。
      if (offer.credentialId) {
        if (offer.credentialId !== target.id) continue
      } else if (inv.normalizeGroup(offer.group) !== prevGroup) {
        continue
      }

      // 落价三分支（免费优先 / 倍率模式 / 广场价×倍率）与 detect-groups 共用
      // applyPricingRow → inv.applySitePricing——exact 只认本分组精确命中，
      // 全站回落价用它判免费会误伤
      const applied = applyPricingRow(offer, {
        match,
        group,
        rate,
        byGroupModel,
        benchTable,
        currency: declaredPriceCurrency(provider),
        groups: pricing.groups || [],
        fx: fxLib.ensureFx(d.settings || {}).rates.CNY,
        billingUnitCny: siteUnitOf(provider),
      })
      if (applied.unmatched) {
        unmatched.push(offer.upstreamName)
        continue
      }
      if (applied.via === 'ratio') viaRatio += 1
      if (applied.via === 'percall') viaPercall += 1
      if (applied.via === 'manual' && !benchTable[applied.key]) missingBench.push(offer.upstreamName)
      updated += 1
    }
    // 落完价顺手对齐整站币种：这批行刚变成「有倍率 × 基准价」的证据
    applyCurrencyReconcile(d, planCurrencyReconcile(d, benchTable, fxOfSettings(d)))
    // 迁移/历史遗留可能留下「同 Key 同模型」的重复行，顺手合并（保留已定价的那条）
    report.merged = inv.mergeDuplicateOffers(d)
  })

  return {
    ...(await buildState()),
    groupResult: {
      group,
      rate,
      updated,
      viaRatio,
      viaPercall,
      unmatched,
      missingBench,
      source: pricing.source,
      modelTotal: offers.length,
      // 明确回传「改的是哪把 Key」，前端据此提示，避免「我改的是第二把，第一把却变了」
      credentialId: target.id,
      credentialLabel: target.label,
      migrated: report.migrated,
      merged: report.merged?.droppedCount || 0,
    },
  }
})

/**
 * 从站点后台的「令牌列表」反查每把 Key 属于哪个分组，并直接按各自的分组应用倍率。
 *
 * 这一步比「让用户从十几个分组里猜」可靠得多：分组是你买套餐时的商务事实，
 * 站点后台存着，我们只需要读出来。
 */
route('POST', /^\/api\/providers\/([\w-]+)\/detect-groups$/, async (ctx) => {
  const providerId = ctx.params[0]
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new HttpError(404, '站点不存在')

  const adminToken = await inv.revealAdminToken(provider.id)
  if (!adminToken) {
    throw new HttpError(400, '需要先在站点卡片上填「令牌」，才能读后台的令牌列表')
  }

  const credentials = db.credentials.filter((c) => c.providerId === provider.id)
  if (credentials.length === 0) throw new HttpError(400, '该站点还没有 Key')

  let items = []
  let source = null
  try {
    const fetched = await providers.fetchTokenList({
      baseUrl: inv.apiBaseOf(provider),
      adminToken,
      timeoutMs: TOKEN_LIST_TIMEOUT_MS,
    })
    items = fetched.items
    source = fetched.source
    await inv.setTokenStatus(provider.id, { ok: true })
  } catch (error) {
    // 401/403 说明令牌本身失效，别的错（网络、结构）不算令牌的锅
    if (/HTTP (401|403)/.test(String(error?.message || ''))) {
      await inv.setTokenStatus(provider.id, { ok: false, message: error.message })
    }
    throw error
  }

  // 价格表读不到不影响「认分组」——令牌列表本身就带倍率（Sub2API），够用了
  let pricing = { groups: [] }
  let match = () => null
  let byGroupModel = new Map()
  let benchTable = {}
  let pricingError = null
  try {
    const loaded = await loadProviderPricing(providerId)
    pricing = loaded.pricing
    match = loaded.match
    byGroupModel = loaded.byGroupModel
    benchTable = loaded.benchTable
  } catch (error) {
    pricingError = error.message || String(error)
    benchTable = await bench.readBenchmarks()
  }
  const rateOfGroup = new Map(pricing.groups.map((g) => [inv.normalizeGroup(g.name), g.rate]))
  // 站点只公布一个统一倍率时，没分组的 Key 也能落价——否则「识别分组」对
  // 无分组站（哈利恩/leekbox/智惠这类）永远一条都不落，而手动「应用分组」
  // 却会兜底，同一个站两条路径价格口径不一样
  const publishedRates = pricing.groups.map((g) => g.rate).filter((r) => typeof r === 'number')
  const uniformRate = publishedRates.length > 0 && publishedRates.every((r) => r === publishedRates[0])
    ? publishedRates[0]
    : null

  const results = []
  for (const credential of credentials) {
    const secret = await inv.revealSecret(credential.id)
    const hit = providers.matchTokenBySecret(items, secret)
    const group = hit?.group ? String(hit.group) : ''
    if (!group) {
      // 后台没给分组：能用统一倍率落价就照落（分组留空），落不了再报告
      const fallbackRate = typeof hit?.rate === 'number' ? hit.rate : uniformRate
      results.push({
        credentialId: credential.id,
        label: credential.label,
        matched: false,
        priceable: typeof fallbackRate === 'number',
        group: '',
        rate: typeof fallbackRate === 'number' ? fallbackRate : null,
        reason: hit
          ? '这把 Key 在后台没有分组：按站点统一倍率落价'
          : '后台令牌列表里找不到这把 Key：按站点统一倍率落价',
        updated: 0,
      })
      continue
    }
    // 后台识别只写 auto：用户在「导入倍率」里手选过的分组是商务事实，
    // 后台令牌列表的线索不能覆盖它（识别结果仍会显示在结果里）
    const manualPinned = credential.groupSource === 'manual'
    if (!manualPinned) await inv.updateCredential(credential.id, { group, groupSource: 'auto' })
    // 令牌里直接带了倍率就用它（Sub2API），否则查价格表
    // 钉住的 Key：价格要按「用户买的那一档」算，不能按后台识别出来的分组算，
    // 否则识别到新分组就等于偷偷改了商务价格
    const priceGroup = manualPinned ? (credential.group || group) : group
    const rate = priceGroup === group && typeof hit.rate === 'number'
      ? hit.rate
      : (rateOfGroup.get(inv.normalizeGroup(priceGroup))
        ?? (typeof credential.tokenRate === 'number' ? credential.tokenRate : null))
    results.push({
      credentialId: credential.id,
      label: credential.label,
      matched: true,
      priceable: true,
      group: priceGroup,
      detectedGroup: group,
      tokenName: hit.name || '',
      rate,
      // 手选过的 Key 后台识别不覆盖分组，但价格仍要跟着站点走
      pinned: manualPinned,
      updated: 0,
    })
  }

  let dedupe = { merged: [], droppedCount: 0 }
  let detectMigrated = 0
  // 钉住分组的 Key 数量：这些 Key 的分组不动，但价照样重落（见循环内注释）
  let detPinned = 0
  // 按每把 Key 自己的分组落倍率。只动属于该 Key 的行，互不干扰。
  // 落价三分支（免费优先 / 倍率模式 / 广场价×倍率）与 apply-group 共用
  // inv.applySitePricing——两处此前各写一遍，细节已经漂移过一次
  await store.mutate((d) => {
    const migrate = { moved: 0 }
    for (const row of results) {
      if (!row.priceable) continue
      // 手选过分组的 Key：分组归属取用户那一档，但价格继续跟站点走。
      // 以前这里直接 continue，导致「点一次应用分组」= 这个 Key 再也不落价。
      if (row.pinned) {
        detPinned += 1
        // 倍率不明也可以继续：广场给的是「该分组的成交价」，不依赖倍率
      }
      // 分组只认 Key：先把这把 Key 的行迁到它当前的分组，再落价
      migrate.moved += inv.rekeyCredentialOffers(d, row.credentialId, row.group).moved
      for (const offer of d.offers) {
        if (offer.providerId !== provider.id) continue
        if (offer.credentialId !== row.credentialId) continue

        // 分组名先写上——这一步不依赖价格表，读不到广场也该记住「你属于哪个分组」。
        // applyPricingRow 内部会归一化写入；没匹配到价也照样落分组（requireHit=false）
        const applied = applyPricingRow(offer, {
          match,
          group: row.group,
          rate: row.rate,
          byGroupModel,
          benchTable,
          currency: declaredPriceCurrency(provider),
          requireHit: false,
          groups: pricing.groups || [],
          fx: fxLib.ensureFx(d.settings || {}).rates.CNY,
          billingUnitCny: siteUnitOf(provider),
        })
        if (applied.via === 'skip') {
          // 既没有基准价、也没有广场价：只记分组，价格留给用户自己填
          row.unpriced = (row.unpriced || 0) + 1
          continue
        }
        row.updated += 1
      }
    }
    // 同 apply-group：识别分组后这批行有了倍率证据，立刻对齐整站币种
    applyCurrencyReconcile(d, planCurrencyReconcile(d, benchTable, fxOfSettings(d)))
    dedupe = inv.mergeDuplicateOffers(d)
    detectMigrated = migrate.moved
  })

  return {
    ...(await buildState()),
    detectResult: {
      tokenCount: items.length,
      source,
      keyCount: credentials.length,
      matched: results.filter((r) => r.matched).length,
      pricingError,
      results,
      migrated: detectMigrated,
      pinned: detPinned,
      merged: dedupe.droppedCount || 0,
    },
  }
})

/**
 * 分组体检 + 修复：把「行上的分组」对齐到它所属 Key 的分组，并合并重复行。
 *
 * 分组只认 Key（`credential.group`）。行上的 `offer.group` 是「落价时用的快照」，
 * 历史原因会漂移：改了 Key 分组却没迁行、同一模型大小写不同各插一条、
 * 站点卡的「N 个分组」把空分组也算成一个。这里一次性整理干净。
 *
 * 默认只预览（dry-run），带 `{apply:true}` 才落库——这两步会改行数与分组归属，
 * 先让用户看清楚再点头。
 */
route('POST', /^\/api\/groups\/repair$/, async (ctx) => {
  const apply = Boolean(ctx.body?.apply)
  const db = await store.readDb()
  const credOf = new Map(db.credentials.map((c) => [c.id, c]))
  const providerOf = new Map(db.providers.map((p) => [p.id, p]))

  const moves = []
  let orphans = 0
  for (const offer of db.offers) {
    const credential = offer.credentialId ? credOf.get(offer.credentialId) : null
    if (!credential) {
      orphans += 1
      continue
    }
    const want = inv.normalizeGroup(credential.group)
    const have = inv.normalizeGroup(offer.group)
    if (want === have) continue
    moves.push({
      offerId: offer.id,
      providerId: offer.providerId,
      provider: providerOf.get(offer.providerId)?.name || offer.providerId,
      credentialId: credential.id,
      credential: credential.label,
      upstreamName: offer.upstreamName,
      from: have,
      to: want,
    })
  }

  const plan = inv.planDuplicateMerges(db)
  const duplicates = plan.merged.map((row) => ({
    ...row,
    provider: providerOf.get(row.providerId)?.name || row.providerId,
    credential: credOf.get(row.credentialId)?.label || '',
  }))

  const byProvider = []
  const map = new Map()
  for (const move of moves) {
    if (!map.has(move.providerId)) map.set(move.providerId, { providerId: move.providerId, provider: move.provider, rows: 0, keys: new Set(), groups: new Set() })
    const entry = map.get(move.providerId)
    entry.rows += 1
    entry.keys.add(move.credential)
    entry.groups.add(`${move.from || '∅'} → ${move.to || '∅'}`)
  }
  for (const entry of map.values()) {
    byProvider.push({ ...entry, keys: [...entry.keys], groups: [...entry.groups] })
  }

  const report = {
    applied: apply,
    moves,
    movesByProvider: byProvider,
    duplicates,
    orphanOffers: orphans,
  }
  if (!apply || (!moves.length && !duplicates.length)) {
    return { ...(await buildState()), groupsRepair: { ...report, offersMoved: 0, offersMerged: 0 } }
  }

  const result = await store.mutate((d) => {
    const touched = new Set()
    for (const move of moves) touched.add(move.credentialId)
    let moved = 0
    for (const credentialId of touched) {
      const credential = d.credentials.find((c) => c.id === credentialId)
      if (!credential) continue
      moved += inv.rekeyCredentialOffers(d, credentialId, credential.group).moved
    }
    const merged = inv.mergeDuplicateOffers(d)
    return { moved, merged: merged.droppedCount || 0 }
  })
  return {
    ...(await buildState()),
    groupsRepair: { ...report, applied: true, offersMoved: result.moved, offersMerged: result.merged },
  }
})

/** 把自定义倍率恢复成站点公布的值。 */
route('POST', /^\/api\/providers\/([\w-]+)\/restore-ratio$/, async (ctx) => {
  const group = ctx.body?.group
  const result = await inv.restoreSiteRatio(ctx.params[0], group)
  return { ...(await buildState()), restoreResult: result }
})

/**
 * 扣费核对：拉站方记录的用量/消费，和「我们按当前价格估算的消费」对比。
 * 差异大说明倍率有水分、或者计费口径不一致。
 */
route('POST', /^\/api\/providers\/([\w-]+)\/usage-check$/, async (ctx) => {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === ctx.params[0])
  if (!provider) throw new HttpError(404, '站点不存在')
  if (!db.credentials.some((c) => c.providerId === provider.id)) throw new HttpError(400, '该站还没有 Key')
  const adminToken = await inv.revealAdminToken(provider.id)
  if (!adminToken) {
    throw new HttpError(400, '需要先在站点卡片上点「令牌」，填一个站点后台的登录令牌')
  }

  const raw = await providers.fetchSiteUsage({ baseUrl: inv.apiBaseOf(provider), adminToken })

  // 我们这边的估算：usage 记录里的 token × 当前价格
  const usageData = await readUsage()
  const benchmarks = await bench.readBenchmarks()
  const offers = db.offers.filter((o) => o.providerId === provider.id)
  let estInput = 0
  let estOutput = 0
  let estCost = 0
  let estRequests = 0

  for (const bucket of Object.values(usageData.days || {})) {
    for (const [composite, row] of Object.entries(bucket)) {
      // model 排在复合键最后一段，名字里含 | 时剩余段重新 join（与 usage.js 同规则）
      const [, providerId, ...modelParts] = composite.split('|')
      const model = modelParts.join('|')
      if (providerId !== provider.id) continue
      estRequests += row.requests || 0
      estInput += row.input || 0
      estOutput += row.output || 0
      const offer = offers.find((o) => (o.modelKey || o.upstreamName) === model)
      if (!offer) continue
      const cost = pricing.offerCost(offer, db.settings, benchmarks)
      if (typeof cost.inCnyPerMtok === 'number') estCost += ((row.input || 0) / 1e6) * cost.inCnyPerMtok
      if (typeof cost.outCnyPerMtok === 'number') estCost += ((row.output || 0) / 1e6) * cost.outCnyPerMtok
    }
  }

  // ---- 真正的核验：拿「我们本地算出来的 token 数」和「站点上报的 token 数」比。
  // 这是唯一不依赖站点自报数字的独立证据——站点虚报 prompt_tokens 时，
  // 我们记录的 usage 会跟着虚报，光和它自己比永远一致。
  // 数据来自网关侧抽样（recordBillingSample）和探针（探针也走同一套上游调用）
  const sampleRows = await inv.listBillingSamples(provider.id, 30)
  const probeRows = (db.probes || []).filter((r) => r.providerId === provider.id && r.ok && r.promptTokens)
  const siteStats = (raw?.['/api/v1/usage/stats']?.data) || raw?.['/api/v1/usage/stats'] || null

  const verify = {
    // 逐条样本：本地估算 vs 上游上报
    samples: [
      // 老探针记录没有 requestTokens，没有对照价值，只保留能比对的
      ...probeRows
        .filter((r) => typeof r.requestTokens === 'number' && r.requestTokens > 0)
        .slice(-15)
        .map((r) => ({
          at: r.ts,
          source: 'probe',
          modelKey: r.modelKey || null,
          local: r.requestTokens,
          reported: r.promptTokens ?? null,
        })),
      ...sampleRows.map((r) => ({
        at: r.ts,
        source: 'gateway',
        modelKey: r.modelKey,
        local: r.localTokens,
        reported: r.reportedPrompt,
        // 缓存命中量：界面用「上报 − 缓存」和本地估算比，否则缓存率高时必然显示虚高
        reportedCached: Number(r.reportedCached) || 0,
        suspicious: Boolean(r.suspicious),
      })),
    ]
      .sort((a, b) => String(b.at).localeCompare(String(a.at)))
      .slice(0, 30),
    // 站点声明的全站合计（若有）
    site: siteStats
      ? {
          requests: siteStats.total_requests ?? null,
          input: siteStats.total_input_tokens ?? null,
          cacheRead: siteStats.total_cache_read_tokens ?? null,
          output: siteStats.total_output_tokens ?? null,
          cost: siteStats.total_cost ?? null,
          actualCost: siteStats.total_actual_cost ?? null,
        }
      : null,
  }

  return {
    raw,
    estimate: {
      requests: estRequests,
      input: estInput,
      output: estOutput,
      cost: Math.round(estCost * 10000) / 10000,
    },
    verify,
  }
})

/**
 * 读一次余额并写回站点（balance 路由的主体）。
 * 返回 { ok, ... } 形状与 providers.tryBalanceWithKeys 一致，失败不抛错
 * ——余额读不到不该让整轮同步失败，卡片上会显示原因并保留上次值。
 */
async function readBalanceFor(providerId) {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new HttpError(404, '站点不存在')
  const credentials = db.credentials.filter((c) => c.providerId === provider.id)
  // 只要「有一把 Key」或「有令牌」就能读：令牌本身就够走后台账户接口，
  // 以前强制要求 Key，导致先填令牌、还没加 Key 的站读不到余额
  if (credentials.length === 0 && !provider.adminToken) {
    throw new HttpError(400, '该站点还没有 Key，也没有令牌——填一个才能读余额')
  }

  // 所有 Key 都试（与 sync 同口径）：旧 Key 过期、新 Key 可用时也能读到余额
  const apiKeys = (await Promise.all(credentials.map((c) => inv.revealSecret(c.id)))).filter(Boolean)
  const adminToken = await inv.revealAdminToken(provider.id)
  const result = await providers.tryBalanceWithKeys({
    baseUrl: inv.apiBaseOf(provider),
    apiKeys,
    adminToken,
    kind: provider.kind,
  })
  // 令牌失效会挂在 reason 里（HTTP 401/403）——登录过的站先自动重登一次
  // 再试；手动令牌/重登失败才标红到卡片
  if (adminToken && !result.ok && /HTTP (401|403)/.test(String(result.reason || ''))) {
    const relogin = await inv.autoRelogin(provider.id)
    if (relogin.ok) {
      const retried = await providers.tryBalanceWithKeys({
        baseUrl: inv.apiBaseOf(provider),
        apiKeys,
        adminToken: relogin.token,
        kind: provider.kind,
      })
      if (retried.ok) {
        await inv.updateProvider(provider.id, {
          quotaRemaining: retried.remaining,
          currency: retried.currency,
        })
        return retried
      }
      result.reason = retried.reason || result.reason
    }
  }
  if (adminToken) {
    const bad = /HTTP (401|403)/.test(String(result.reason || ''))
    if (bad) await inv.setTokenStatus(provider.id, { ok: false, message: result.reason, status: 401 })
    else if (result.ok) await inv.setTokenStatus(provider.id, { ok: true })
  }
  // 余额是账号级的，写回站点——挂在 Key 上会导致「加第二个 Key 余额显示 0」
  if (result.ok) {
    await inv.updateProvider(provider.id, {
      quotaRemaining: result.remaining,
      currency: result.currency,
    })
    // 手动刷一次余额也进曲线——否则用户点了刷新，图上却没动静。
    await store.mutate((current) =>
      applySnapshot(current, {
        providerId: provider.id,
        at: new Date().toISOString(),
        balance: result,
      }),
    )
  }
  return result
}

/** 登录成功后最多等这么久把余额读回来；超时也不影响登录，后台采集会继续补 */
const LOGIN_BALANCE_WAIT_MS = 5000

/**
 * 登录/导入会话成功后立刻把余额读回并写库：页面拿到返回的 state 时卡片就是新余额。
 * 慢站最多等 LOGIN_BALANCE_WAIT_MS，等不到交给后台采集；读不到不影响登录本身。
 */
async function awaitLoginBalance(providerId) {
  let timer = null
  try {
    await Promise.race([
      readBalanceFor(providerId).catch(() => null),
      new Promise((resolve) => {
        timer = setTimeout(resolve, LOGIN_BALANCE_WAIT_MS)
        timer.unref?.()
      }),
    ])
  } finally {
    if (timer) clearTimeout(timer)
  }
}

route('POST', /^\/api\/providers\/([\w-]+)\/balance$/, async (ctx) => {
  const result = await readBalanceFor(ctx.params[0])
  return { ...(await buildState()), balance: result }
})

// -------------------------------------------------------------------- 监控
//
// 监控页一次要的东西比较多（余额曲线、变动流、公告、告警、采集记录），
// 全部塞进 /api/state 会让每次进页面都变重，所以单独一个接口按需拉。

/** 组装监控视图：唯一的入口，四个路由共用，保证口径一致。 */
async function monitorView(days = 7) {
  const db = await store.readDb()
  const benchmarks = await bench.readBenchmarks()
  return buildMonitorView(db, { usageData: await readUsage(), benchmarks, days })
}

route('POST', /^\/api\/fx\/refresh$/, async () => {
  const result = await fxLib.refreshFx({ logger: console })
  if (!result.ok) {
    // 手动模式与网络失败都如实告诉页面，让用户知道「没更新」而不是假装成功
    if (result.error === 'manual') return { ...result, hint: '当前是手动汇率，先恢复自动再刷新' }
    return { ...result, hint: '拉取失败，继续用上一次的汇率' }
  }
  return result
})

route('GET', /^\/api\/monitor$/, async (ctx) => {
  const days = clampInt(ctx.query.get('days'), 1, 90, 7)
  return monitorView(days)
})

route('POST', /^\/api\/monitor\/collect$/, async (ctx) => {
  const providerId = ctx.body?.providerId || null
  const results = await collectProviderSnapshots({ providerId })
  const days = clampInt(ctx.body?.days, 1, 90, 7)
  return { ...(await monitorView(days)), results }
})

route('POST', /^\/api\/monitor\/alerts\/read$/, async (ctx) => {
  const ids = Array.isArray(ctx.body?.ids) ? ctx.body.ids : []
  await store.mutate((db) => markAlertsRead(db, ids))
  return monitorView(7)
})

route('POST', /^\/api\/monitor\/announcements\/read$/, async (ctx) => {
  const ids = Array.isArray(ctx.body?.ids) ? ctx.body.ids : []
  await store.mutate((db) => markAnnouncementsRead(db, ids))
  return monitorView(7)
})

// ------------------------------------------------------------------- 决策排序

route('PUT', /^\/api\/decisions\/([^/]+)\/order$/, async (ctx) => {
  const modelKey = decodeURIComponent(ctx.params[0])
  await inv.setManualOrder(modelKey, ctx.body.order)
  return buildState()
})

// ---------------------------------------------------------------- 成本预览

/**
 * 成本口径预览（dry-run）：把「现在怎么算」和「按真实流量画像怎么算」并排列出来。
 *
 * 为什么要有这个接口：新口径会把绝对成本整体改小一个量级、排名也会动几位，
 * 这种改动不该由后端偷偷生效。先看一眼名单，确认合理再切 `costProfile.mode`。
 */
/**
 * 最近这些真实请求的缓存命中率（逐单，不是抽样、不是探针）。
 *
 * 数据来自网关转发成功时记下的样本，内存环形里保留最近 2000 单，
 * 所以这个接口反映的是「此刻你正在用的这条链路」——换站、换会话都会立刻反映出来。
 */
route('GET', /^\/api\/cache\/live$/, async (ctx) => {
  const limit = Math.max(1, Math.min(500, Number(ctx.query.get('limit')) || 50))
  const rows = recentCacheSamples(limit)
  const db = await store.readDbCached()
  const labels = new Map()
  for (const offer of db.offers || []) {
    const provider = (db.providers || []).find((p) => p.id === offer.providerId)
    labels.set(offer.id, {
      providerName: provider?.name || null,
      upstreamName: offer.upstreamName || null,
      modelKey: offer.modelKey || offer.upstreamName || null,
    })
  }
  const byOffer = new Map()
  for (const row of rows) {
    const cached = Number(row.cached) || 0
    const billed = Math.max(Number(row.prompt) || 0, cached + (Number(row.cacheWrite) || 0))
    const acc = byOffer.get(row.offerId) || { offerId: row.offerId, requests: 0, cachedTokens: 0, billedTokens: 0 }
    acc.requests += 1
    acc.cachedTokens += cached
    acc.billedTokens += billed
    byOffer.set(row.offerId, acc)
  }
  const byOfferRows = [...byOffer.values()]
    .map((acc) => ({
      ...acc,
      ...(labels.get(acc.offerId) || {}),
      hitRate: acc.billedTokens > 0 ? acc.cachedTokens / acc.billedTokens : null,
    }))
    .sort((a, b) => b.billedTokens - a.billedTokens)
  const totalCached = byOfferRows.reduce((sum, item) => sum + item.cachedTokens, 0)
  const totalBilled = byOfferRows.reduce((sum, item) => sum + item.billedTokens, 0)
  return {
    window: rows.length,
    hitRate: totalBilled > 0 ? totalCached / totalBilled : null,
    cachedTokens: totalCached,
    billedTokens: totalBilled,
    byOffer: byOfferRows,
    rows,
  }
})

route('POST', /^\/api\/cost\/preview$/, async (ctx) => {
  const db = await store.readDbCached()
  const benchmarks = await bench.readBenchmarks()
  const scoreMap = scoresFor(db)
  const routeable = inv.routeableOffers(db, { ignoreModels: true })
  const { paid } = splitOffers(routeable, benchmarks)
  const profile = costProfileOf(db.settings)

  const usage = await readUsage()
  const shareInfo = inputShareOf(usage?.days || {})
  const inputShare =
    profile.inputShare === 'auto' ? (shareInfo.share ?? DEFAULT_INPUT_SHARE) : profile.inputShare

  const billingSamples = Array.isArray(db.billingSamples) ? db.billingSamples : []
  const probeRows = probeRowsOf(db)

  await refreshCacheSamples()
  const sampleRows = cacheSampleCache.rows

  const providerNames = new Map((db.providers || []).map((p) => [p.id, p.name]))
  const rows = []
  for (const offer of paid) {
    const cost = pricing.offerCost(offer, db.settings, benchmarks)
    if (cost.perCall || cost.blendedUsdPerMtok === null) continue
    const score = scoreMap.get(offer.id) || null
    const probe = cacheHitRateOf({ offerId: offer.id, probes: probeRows, billingSamples })
    const actual = cacheActualOf({ offerId: offer.id, samples: sampleRows })
    const hit = profile.cacheSource === 'actual' ? actual : probe
    const blendFor = (rate) =>
      blendedWithProfile({
        inUsdPerMtok: cost.inUsdPerMtok,
        outUsdPerMtok: cost.outUsdPerMtok,
        inputShare,
        hitRate: rate,
        cacheDiscount: profile.cacheDiscount,
        cacheDiscountEnabled: profile.cacheDiscountEnabled,
      })
    const blended = blendFor(hit.rate)
    const probeBlended = blendFor(probe.rate)
    const quality = score?.quality ?? null
    // 期望成本 = 混合价 ÷ 质量：质量未知时用先验 0.5（与路由的 effectiveCost 同口径）
    const divisor = quality === null ? NO_EVIDENCE_QUALITY : Math.max(quality, 0.05)
    rows.push({
      offerId: offer.id,
      providerName: providerNames.get(offer.providerId) || null,
      upstreamName: offer.upstreamName || null,
      modelKey: inv.normalizeModelKey(offer.modelKey || offer.upstreamName || ''),
      legacyUsd: cost.blendedUsdPerMtok,
      expectedUsd: blended === null ? null : blended / divisor,
      blendedUsd: blended,
      quality,
      hitRate: hit.rate,
      hitSource: hit.source,
      hitLowConfidence: hit.lowConfidence,
      hitRateProbe: probe.rate,
      hitRateActual: actual.rate,
      hitWarmSamples: actual.warmSamples,
      hitColdSamples: actual.coldSamples,
      expectedUsdProbe: probeBlended === null ? null : probeBlended / divisor,
      routable: score ? isRoutable(score) : false,
    })
  }

  const byModel = new Map()
  for (const row of rows) {
    if (!byModel.has(row.modelKey)) byModel.set(row.modelKey, [])
    byModel.get(row.modelKey).push(row)
  }
  const models = [...byModel.entries()].map(([modelKey, list]) => {
    const legacySorted = [...list].sort((a, b) => a.legacyUsd - b.legacyUsd)
    const expectedSorted = [...list].sort(
      (a, b) => (a.expectedUsd ?? Infinity) - (b.expectedUsd ?? Infinity),
    )
    const rankNow = new Map(legacySorted.map((row, index) => [row.offerId, index + 1]))
    const rankNew = new Map(expectedSorted.map((row, index) => [row.offerId, index + 1]))
    return {
      modelKey,
      rows: expectedSorted.map((row) => ({
        ...row,
        rankNow: rankNow.get(row.offerId) || null,
        rankNew: rankNew.get(row.offerId) || null,
        rankDelta: (rankNow.get(row.offerId) || 0) - (rankNew.get(row.offerId) || 0),
      })),
    }
  })
  models.sort((a, b) => b.rows.length - a.rows.length)

  return {
    profile: {
      mode: profile.mode,
      inputShare,
      inputShareSource: profile.inputShare === 'auto' ? 'usage' : 'settings',
      inputShareSamples: shareInfo.samples,
      cacheDiscount: profile.cacheDiscount,
      cacheDiscountEnabled: profile.cacheDiscountEnabled,
      cacheSource: profile.cacheSource,
      minSamples: PROFILE_MIN_SAMPLES,
    },
    models: ctx.body?.model ? models.filter((m) => m.modelKey === inv.normalizeModelKey(ctx.body.model)) : models,
  }
})

// ------------------------------------------------------------------- probes

route('POST', /^\/api\/probes\/run$/, async (ctx) => {
  // 上限 40：13 条在售供给时「探测全部」要能一次盖住，而 20 只是旧默认——
  // 以前这里默认 5，前端也硬写 5，于是按钮叫「全部」却永远只打 5 条。
  const limit = Math.min(Number(ctx.body.limit) || 20, 40)
  const offerId = ctx.body.offerId
  // 明确点名一批供给（免费页「探测全部免费模型」用）：列表说了算，不做轮转挑选
  const offerIds = Array.isArray(ctx.body.offerIds)
    ? ctx.body.offerIds.filter((id) => typeof id === 'string' && id)
    : undefined
  // 手动探测同样受冷却约束：429 还在冷却时再打一针只会加重限流，
  // 而「要不要现在硬探一次」应该由人明确决定，所以给 409 + force 开关。
  if (offerId && !ctx.body.force) {
    const db0 = await store.readDb()
    const scores = scoreOffers(db0.probes, db0.traffic, {
      maxAgeMs: (Number(db0.settings.scoreMaxAgeHours) || 6) * 3600 * 1000,
    })
    const blocked = scores.get(offerId)?.blocked
    if (blocked && blocked.until > Date.now()) {
      const mins = Math.max(1, Math.round((blocked.until - Date.now()) / 60000))
      throw new HttpError(
        409,
        `这条供给还在冷却中（${blocked.kind || '上次失败'}），还剩 ${mins} 分钟。现在再探多半还是同一个错误，冷却结束会自动重试；一定要现在验就点一次「强制再探」。`,
        { cooldown: { kind: blocked.kind || null, until: blocked.until } },
      )
    }
  }
  const results = await runProbes({
    providerId: ctx.body.providerId,
    offerId,
    offerIds,
    limit,
    // 单条点「验一次」是人在等结果，顺便问一句身份自述（只展示、不评分）；
    // 批量与定时任务不问，省掉每轮那一发白请求。
    deep: Boolean(offerId),
  })
  if (results.length === 0) {
    throw new HttpError(400, '没有可探测的目标：需要该站至少一个 Key，并已同步模型列表')
  }
  return { ...(await buildState()), probeResults: results }
})

// ------------------------------------------------------------------- offers

route('PATCH', /^\/api\/offers\/([\w-]+)$/, async (ctx) => {
  const benchmarks = await bench.readBenchmarks()
  await store.mutate((db) => {
    const offer = db.offers.find((o) => o.id === ctx.params[0])
    if (!offer) throw new HttpError(404, '模型记录不存在')
    const b = ctx.body
    const switchingToManual = b.pricingMode === 'manual' && offer.pricingMode !== 'manual'
    if (b.pricingMode !== undefined) {
      offer.pricingMode = b.pricingMode === 'ratio' ? 'ratio' : 'manual'
    }
    if (b.ratio !== undefined) {
      offer.ratio = nonNegative(b.ratio, '分组倍率')
    }
    if (b.benchmarkKey !== undefined) offer.benchmarkKey = b.benchmarkKey || null
    if (b.inPrice !== undefined) offer.inPrice = nonNegative(b.inPrice, '输入单价')
    if (b.outPrice !== undefined) offer.outPrice = nonNegative(b.outPrice, '输出单价')
    // 用户手改币种 = 他告诉我们「这条我填的数字是什么钱」，打上 custom 标记：
    // 之后自动落价（按站点价目表重写价格与币种）仍然可以覆盖，但「币种体检」
    // 不会去动它。见 core/currency.js
    if (b.currency !== undefined) {
      offer.currency = normalizeCurrency(b.currency)
      offer.currencySource = 'custom'
    }
    if (b.priceUnit !== undefined) {
      offer.priceUnit = pricing.PRICE_UNITS.includes(b.priceUnit) ? b.priceUnit : 'per_mtok'
    }
    // 峰谷口径：auto 交给 core/peak.js 按证据判断；其余三态是人工断言，
    // 同步落价不会覆盖（否则用户刚设的「标价是谷价」下一次同步就被冲掉）
    if (b.peakBasis !== undefined) {
      const allowed = ['auto', 'none', 'peak', 'offpeak']
      const value = allowed.includes(b.peakBasis) ? b.peakBasis : 'auto'
      offer.peakBasis = value
      offer.peakBasisSource = value === 'auto' ? 'auto' : 'manual'
      offer.peakBasisAt = new Date().toISOString()
    }
    // 手填谷价（价目表里「谷价（入/出）」两列）：null = 清空，交回自动判断。
    // 存的是折算后的每百万 token 单价，优先级高于「按基准价峰/谷比还原」。
    if (b.offPeakIn !== undefined) {
      offer.offPeakIn = b.offPeakIn === null ? null : nonNegative(b.offPeakIn, '谷价（输入）')
    }
    if (b.offPeakOut !== undefined) {
      offer.offPeakOut = b.offPeakOut === null ? null : nonNegative(b.offPeakOut, '谷价（输出）')
    }
    // 倍率模式定义在 token 口径上（基准价 × 倍率 = 每百万 token 价）——
    // 切到 ratio 时按次的单位自动回 per_mtok，避免出现 per_call + ratio 的死角
    if (offer.pricingMode === 'ratio' && offer.priceUnit === 'per_call') {
      offer.priceUnit = 'per_mtok'
    }
    if (b.group !== undefined) {
      const name = inv.normalizeGroup(b.group)
      if (inv.hasDuplicateOffer(db, {
        providerId: offer.providerId,
        group: name,
        upstreamName: offer.upstreamName,
        excludeId: offer.id,
      })) {
        throw new HttpError(400, `该站「${name || '默认'}」分组下已经有同名模型了`)
      }
      offer.group = name
    }
    // 从「倍率」切到「价格」时，把当前算出来的价格种进手填字段：
    // 否则这条供给瞬间变成「未定价」并从比价表消失，看着像切换没生效。
    // per_call 除外：按次的单价与 token 折算价是两回事，用户传什么就用什么
    if (switchingToManual && offer.priceUnit !== 'per_call' && (offer.inPrice == null || offer.outPrice == null)) {
      const asRatio = pricing.resolveOfferPrice({ ...offer, pricingMode: 'ratio' }, benchmarks)
      if (asRatio && asRatio.source === 'ratio') {
        offer.inPrice = asRatio.inPrice
        offer.outPrice = asRatio.outPrice
        offer.currency = asRatio.currency
        // 种进来的价来自基准价表（不是用户手填），币种跟随基准价
        offer.currencySource = 'site'
        offer.priceUnit = 'per_mtok'
      }
    }
    offer.updatedAt = new Date().toISOString()
  })
  return buildState()
})

route('POST', /^\/api\/offers\/([\w-]+)\/duplicate$/, async (ctx) => {
  await inv.duplicateOffer(ctx.params[0], { group: ctx.body.group })
  return buildState()
})

// --------------------------------------------------------------- 币种体检

function fxOfSettings(db) {
  return Number(fxLib.ensureFx(db?.settings || {}).rates.CNY) || pricing.DISPLAY_FX_DEFAULT
}

/**
 * 把 reconcile 计划压成接口视图：按站点说清楚「声明了什么 / 数据推断出什么 / 投了几票 / 改了几条」。
 * 前端没有体检按钮，这里只供 curl、测试和排障用；真正的自动纠正在启动和每次落价之后跑。
 */
function currencyReconcileView(plan) {
  const providers = plan.providers.map((p) => ({
    providerId: p.providerId,
    provider: p.provider,
    declared: p.declared,
    inferred: p.inferred,
    next: p.next,
    votes: p.votes,
    total: p.total,
    changed: p.offers.filter((o) => o.relabel ? false : o.from !== o.to).length,
    relabeled: p.offers.filter((o) => o.relabel).length,
    notes: p.notes,
  }))
  const rows = plan.providers.flatMap((p) =>
    p.offers
      .filter((o) => o.from !== o.to)
      .map((o) => ({ ...o, providerId: p.providerId, provider: p.provider })),
  )
  return {
    changed: providers.filter((p) => p.changed > 0).length,
    changedOffers: plan.changedOffers,
    providers,
    // 行数可能上百，预览只回前 200 条
    rows: rows.slice(0, 200),
  }
}

route('POST', /^\/api\/currency\/recheck$/, async (ctx) => {
  const apply = Boolean(ctx.body?.apply)
  const db = await store.readDb()
  const benchmarks = await bench.readBenchmarks()
  const fx = fxOfSettings(db)
  if (!apply) return { applied: false, ...currencyReconcileView(planCurrencyReconcile(db, benchmarks, fx)) }
  const { plan, result } = await store.mutate((d) => reconcileCurrencies(d, benchmarks, fx))
  return { applied: true, ...currencyReconcileView(plan), ...result }
})

// -------------------------------------------------------------- 免费池 · 配额

route('POST', /^\/api\/offers\/([\w-]+)\/free-quota$/, async (ctx) => {
  const quota = ctx.body?.quota ?? ctx.body ?? null
  await inv.setFreeQuota(ctx.params[0], quota)
  return buildState()
})

// ------------------------------------------------------------ 免费池 · 平台侧

route('POST', /^\/api\/free\/platforms$/, async (ctx) => {
  const platform = await platforms.upsertPlatform(ctx.body || {})
  const state = await buildState()
  return { ...state, platformResult: platform }
})

route('DELETE', /^\/api\/free\/platforms\/([\w-]+)$/, async (ctx) => {
  await platforms.deletePlatform(ctx.params[0])
  return buildState()
})

route('POST', /^\/api\/free\/accounts$/, async (ctx) => {
  // 自动连接的平台必须带凭据才允许建账号：不然谁都能塞一个「剩余 100」的空账号，
  // 让页面显示有额度、实际根本用不了（这也是「登录失败还能录入积分」的来源之一）。
  const platformId = ctx.body?.platformId
  const db = await platforms.readFreeDb()
  const platform = db.platforms.find((p) => p.id === platformId)
  if (!platform) throw new HttpError(404, '平台不存在')
  if (platform.connectorId !== 'manual' && !ctx.body?.secret) {
    throw new HttpError(400, '这个平台的账号要连上之后才建，先点「连接」')
  }
  const account = await platforms.addAccount(ctx.body || {})
  const state = await buildState()
  return { ...state, accountResult: account }
})

route('DELETE', /^\/api\/free\/accounts\/([\w-]+)$/, async (ctx) => {
  await platforms.deleteAccount(ctx.params[0])
  return buildState()
})

route('POST', /^\/api\/free\/accounts\/([\w-]+)\/checkin$/, async (ctx) => {
  const freeDb = await platforms.readFreeDb()
  const account = freeDb.accounts.find((a) => a.id === ctx.params[0])
  if (!account) throw new HttpError(404, '账号不存在')
  const platform = freeDb.platforms.find((p) => p.id === account.platformId)
  const connector = platform ? platforms.getConnector(platform.connectorId) : null

  // 没有连接器、或连接器不会签到：只能说清楚「这里没有自动签到」，不能假装签成功
  if (!connector || typeof connector.checkin !== 'function') {
    throw new HttpError(400, '这个平台没有自动签到，只能手动记一笔')
  }
  if (!account.secret) {
    throw new HttpError(400, '这个账号还没连上平台，先点「连接」授权')
  }

  // 真签到：打到平台接口，成功才写账本
  const result = await connector.checkin(account)
  const reward = Number(result?.reward) || 0
  if (result?.ok !== false) {
    await platforms.checkin(account.id, {
      reward,
      note: result?.alreadyToday ? '今日已签（重复触发）' : '每日签到',
    })
  }
  const state = await buildState()
  return { ...state, checkinResult: result }
})

// ------------------------------------------------- 免费池 · 平台连接（OAuth 轮询）

/** 取平台 + 它的连接器；连接器缺失说明这个平台只能手动记账 */
async function platformConnector(platformId) {
  const db = await platforms.readFreeDb()
  const platform = db.platforms.find((p) => p.id === platformId)
  if (!platform) throw new HttpError(404, '平台不存在')
  const connector = platforms.getConnector(platform.connectorId)
  if (!connector || typeof connector.startConnect !== 'function') {
    throw new HttpError(400, '这个平台不支持自动连接，先手动记额度')
  }
  return { platform, connector }
}

/**
 * 连接器只给「还剩多少」，窗口得从重置时间反推：
 * 离重置还有好几天 → 月周期；一两天内 → 日周期。
 * 原来固定写 'day'，配上月底的 resetAt，就成了「每天重置、下次重置在 10 天后」。
 */
function windowFromReset(resetAt, fallback = 'day') {
  const at = Date.parse(resetAt || '')
  if (!Number.isFinite(at)) return fallback
  return (at - Date.now()) / 86400000 > 3 ? 'month' : 'day'
}

/**
 * 把连接器读回来的额度整理成落库形状。
 *
 * 不编造 limit/used：连接器只读得到剩余量，硬造总量会画出「已用 0/113」这种假进度。
 */
function quotaPatch(quota, previous) {
  const resetAt = quota.refreshAt || previous?.resetAt || null
  return {
    unit: quota.unit || previous?.unit || 'credit',
    remaining: Number(quota.remaining),
    cycleRemaining: quota.cycleRemaining ?? null,
    cycleSize: quota.cycleSize ?? null,
    bonusTokens: quota.bonusTokens ?? previous?.bonusTokens ?? null,
    tenantKey: quota.tenantKey || previous?.tenantKey || '',
    // ZCode 语义标记：remaining 含一次性赠量（不受周期闸门限制）。
    // 本次没带就继承上次的——连接器升级过渡期不丢标记
    remainingIncludesOneTime: Boolean(quota.remainingIncludesOneTime || previous?.remainingIncludesOneTime) || undefined,
    limit: null,
    used: null,
    window: windowFromReset(resetAt, previous?.window || 'day'),
    resetAt,
  }
}

/** 读一次额度并写回账号；读不到不算致命错误，卡片保持上一次的数字。 */
async function refreshAccountQuota(connector, account) {
  const quota = await connector.quota(account)
  if (!quota || !Number.isFinite(Number(quota.remaining))) return null
  await platforms.updateAccount(account.id, { quota: quotaPatch(quota, account.quota) })
  return quota
}

route('POST', /^\/api\/free\/platforms\/([\w-]+)\/connect$/, async (ctx) => {
  const { platform, connector } = await platformConnector(ctx.params[0])
  // 这里**不建账号**：授权可能被取消、可能超时，先落库就会留下一张
  // 「连过但从没拿到 token」的空卡，还会被算进账号数与剩余额度。
  // 账号等授权真的回来了再建（见下面的 connect/poll）。
  const existing = await platforms.listAccounts(platform.id)
  const account = existing.find((a) => a.secret) || null

  const started = await connector.startConnect({ product: platform.connectorId })
  const state = await buildState()
  return { ...state, connect: { ...started, accountId: account?.id || null } }
})

route('POST', /^\/api\/free\/platforms\/([\w-]+)\/connect\/poll$/, async (ctx) => {
  const { platform, connector } = await platformConnector(ctx.params[0])
  const existing = await platforms.listAccounts(platform.id)
  // 已有账号就顺手把凭据落上去；没有就只把凭据拿回来，等下面建号，
  // 这样「轮询到一半关掉页面」不会在库里留下半张卡。
  const accountId =
    ctx.body?.accountId || existing.find((a) => a.secret)?.id || existing[0]?.id || null
  const result = await connector.pollConnect({
    state: ctx.body?.state,
    product: platform.connectorId,
    accountId,
  })

  let created = null
  if (result?.ready) {
    if (accountId) {
      await platforms.updateAccount(accountId, {
        status: 'ok',
        ...(result.profile?.label ? { label: result.profile.label } : {}),
      })
    } else if (result.credential) {
      // 授权成功才建账号。saveCredential 不传 id 时只返回密文，不落库。
      const secret = await connector.saveCredential(result.credential)
      created = await platforms.addAccount({
        platformId: platform.id,
        label: result.profile?.label || '主账号',
        status: 'ok',
        secret,
      })
    }
    // 连上就顺手读一次额度：用户点完连接最想看到的就是「还剩多少」。
    // 两条提示可能同时存在（昵称没读到 + 额度没读到），合并成一句给前端，不要互相覆盖。
    const warnings = [result.warning].filter(Boolean)
    const target = created || existing.find((a) => a.id === accountId)
    if (target) {
      try {
        await refreshAccountQuota(connector, target)
      } catch (error) {
        warnings.push(`额度还没读到（${error?.message || error}），点「刷新」再试一次`)
      }
    }
    if (warnings.length) result.warning = warnings.join('；')
  }

  const state = await buildState()
  return { ...state, connectPoll: result, connectAccount: created ? { id: created.id } : null }
})

route('POST', /^\/api\/free\/platforms\/([\w-]+)\/refresh$/, async (ctx) => {
  const { platform, connector } = await platformConnector(ctx.params[0])
  const accounts = await platforms.listAccounts(platform.id)
  const connected = accounts.filter((a) => a.secret)
  if (!connected.length) throw new HttpError(400, '还没有连接，先点「连接」')

  // 平台可能有多个账号（同一租户的多把钥匙），只刷第一个会让其余卡片永远停在旧数字上
  const results = []
  for (const account of connected) {
    try {
      const quota = await refreshAccountQuota(connector, account)
      results.push({ accountId: account.id, ok: true, quota })
    } catch (error) {
      results.push({ accountId: account.id, ok: false, error: error?.message || String(error) })
    }
  }

  const state = await buildState()
  const quota = results.find((row) => row.ok)?.quota || null
  return { ...state, refreshResult: { ok: results.some((row) => row.ok), quota, results } }
})

/** 把疑似凭据的字段打码，诊断信息要能直接贴给人看 */
function redactSecrets(value, depth = 0) {
  if (depth > 6 || value === null || typeof value !== 'object') return value
  if (Array.isArray(value)) return value.map((v) => redactSecrets(v, depth + 1))
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    out[k] = /token|secret|password|authorization|cookie/i.test(k) ? '***' : redactSecrets(v, depth + 1)
  }
  return out
}

/**
 * 诊断：把平台只读接口的原始返回带出来。
 *
 * 连接器里那些字段名是反推的，对不上时唯一可靠的解法是看真实响应。
 * 前端点「诊断」后会把结果复制到剪贴板，用户贴给我就能一次改对。
 */
route('POST', /^\/api\/free\/platforms\/([\w-]+)\/diagnose$/, async (ctx) => {
  const { platform, connector } = await platformConnector(ctx.params[0])
  if (typeof connector.diagnose !== 'function') {
    throw new HttpError(400, '这个平台的连接器没有诊断接口')
  }
  const accounts = await platforms.listAccounts(platform.id)
  const account = accounts.find((a) => a.secret) || accounts[0]
  if (!account?.secret) throw new HttpError(400, '还没有连接，先点「连接」')
  const data = await connector.diagnose(account)
  return { diagnose: redactSecrets(data) }
})

// -------------------------------------------------------------- benchmarks

route('PUT', /^\/api\/benchmarks$/, async (ctx) => {
  const { modelKey, ...entry } = ctx.body
  if (!modelKey) throw new HttpError(400, '缺少 modelKey')
  const key = inv.normalizeModelKey(modelKey) || String(modelKey)
  const existing = await bench.readBenchmarks()
  const isNew = !existing[key]
  // 新增条目没有站点可以继承币种，必须显式选；否则 setBenchmark 会按美元兜底，
  // 人民币口径的基准价被当成美元，算出来的价差 6.68 倍
  if (isNew && entry.currency !== 'USD' && entry.currency !== 'CNY') {
    throw new HttpError(400, '新增基准价必须选币种（USD 或 CNY）')
  }
  await bench.setBenchmark(key, { ...entry, source: isNew ? 'manual' : entry.source })
  return buildState()
})

route('DELETE', /^\/api\/benchmarks\/(.+)$/, async (ctx) => {
  await bench.deleteBenchmark(decodeURIComponent(ctx.params[0]))
  return buildState()
})

route('POST', /^\/api\/benchmarks\/import$/, async (ctx) => {
  const db = await store.readDb()
  const providerId = ctx.body.providerId
  if (!providerId) throw new HttpError(400, '缺少 providerId')
  const importProvider = db.providers.find((p) => p.id === providerId)
  if (!importProvider) throw new HttpError(404, '站点不存在')
  // 币种只有一个真源：站点卡片上的「报价币种」。没声明就拒绝导入，
  // 而不是按美元兜底——人民币站会被写差 6.68 倍，且事后看不出来
  if (!declaredPriceCurrency(importProvider)) {
    throw new HttpError(
      400,
      `「${importProvider.name}」还没声明报价币种。先到站点卡片把「报价币种」选成 USD 或 CNY，再回来导入；否则基准价会按美元写，人民币站会差 6.68 倍。`,
    )
  }
  const result = await bench.importBenchmarksFrom(db.offers, providerId)
  return { ...(await buildState()), importResult: result }
})

route('POST', /^\/api\/benchmarks\/seed$/, async () => {
  const db = await store.readDb()
  const keys = [...new Set(db.offers.map((o) => o.modelKey || o.upstreamName))]
  const result = await bench.seedReferenceBenchmarks(keys)
  return { ...(await buildState()), seedResult: result }
})

/**
 * 从某个站点的模型广场导入「官方价」到基准价表。
 * 和站点页的「广场导入」分工：这里只写基准价（参照物），那边只写倍率。
 */
route('POST', /^\/api\/benchmarks\/import-plaza$/, async (ctx) => {
  const db = await store.readDb()
  const providerId = ctx.body.providerId
  if (!providerId) throw new HttpError(400, '先选一个站点')
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new HttpError(404, '站点不存在')
  // 同上：币种必须由站点声明，否则这批基准价会静默变成美元
  if (!declaredPriceCurrency(provider)) {
    throw new HttpError(
      400,
      `「${provider.name}」还没声明报价币种。先到站点卡片把「报价币种」选成 USD 或 CNY，再回来导入；否则基准价会按美元写，人民币站会差 6.68 倍。`,
    )
  }

  const adminToken = await inv.revealAdminToken(provider.id)
  const pricing = await providers.fetchProviderPricing({ baseUrl: inv.apiBaseOf(provider), adminToken, kind: provider.kind })

  // 读-改-写走 benchmark.js 的串行队列，与手动改价 / 载入参考价 / 从站导入互斥，
  // 并发到达时不再互相覆盖
  const result = await bench.mutateBenchmarks((table) => {
    const added = []
    let skipped = 0
    let zeroPriced = 0
    for (const model of pricing.models) {
      const modelKey = inv.normalizeModelKey(model.name)
      if (!modelKey) continue
      if (model.inPrice === null && model.outPrice === null) {
        skipped += 1
        continue
      }
      if (table[modelKey]) {
        skipped += 1
        continue
      }
      // 基准价必须存「倍率之前」的原价：倍率模式算价是「基准价 × 倍率」，
      // 而广场给的 inPrice 已经乘过分组倍率（core/model-plaza.js），照抄进基准表
      // 就是让每个倍率行被打两次折（实测差 12.5 倍）。baseIn/baseOut 是原价，
      // 拿不到才退回实际价（channels 源没有倍率，两者相等）。
      const baseIn = model.baseIn === undefined ? model.inPrice : model.baseIn
      const baseOut = model.baseOut === undefined ? model.outPrice : model.baseOut
      // 0 价基准会把整行算成免费，宁可不收
      if (baseIn !== null && baseIn !== undefined && Number(baseIn) <= 0 && (baseOut === null || baseOut === undefined || Number(baseOut) <= 0)) {
        zeroPriced += 1
        skipped += 1
        continue
      }
      table[modelKey] = {
        display: model.name,
        in: baseIn === null || baseIn === undefined ? null : Number(baseIn),
        out: baseOut === null || baseOut === undefined ? null : Number(baseOut),
        offPeakIn: null,
        offPeakOut: null,
        // 基准价表照抄该站的价目表口径（默认美元）——标错币种会让所有
        // 倍率模式的供给跟着差一个汇率
        currency: declaredPriceCurrency(provider),
        source: `${pricing.source}:${provider.id}`,
        updatedAt: new Date().toISOString(),
      }
      added.push({ modelKey, in: baseIn, out: baseOut })
    }
    return { added, skipped, zeroPriced }
  })

  return {
    ...(await buildState()),
    plazaBenchResult: {
      added: result.added.length,
      skipped: result.skipped,
      zeroPriced: result.zeroPriced,
      total: pricing.models.length,
      source: pricing.source,
      items: result.added,
    },
  }
})

// 基准价表「按原价口径重建」：把表里已经乘过倍率的条目（plaza / channels /
// imported 三种来源）用站点当前的价目表原价重算一遍。默认 dry-run，只返回
// from → to；`{apply:true}` 才落盘。手填（manual）、参考价（reference）、
// 种子（seed）三种来源一律不动——那是用户或官方给的数，不是我们抄错的。
route('POST', /^\/api\/benchmarks\/rebuild$/, async (ctx) => {
  const db = await store.readDb()
  const apply = Boolean(ctx.body.apply)
  const only = Array.isArray(ctx.body.providers) && ctx.body.providers.length > 0
    ? new Set(ctx.body.providers.map(String))
    : null

  const targets = db.providers.filter((p) => !only || only.has(p.id))
  const fresh = new Map() // modelKey -> { baseIn, baseOut, currency, source }
  const providersReport = []
  for (const provider of targets) {
    const adminToken = await inv.revealAdminToken(provider.id)
    if (!adminToken) {
      providersReport.push({ providerId: provider.id, provider: provider.name, ok: false, error: '没有站点令牌' })
      continue
    }
    try {
      const pricing = await providers.fetchProviderPricing({ baseUrl: inv.apiBaseOf(provider), adminToken, kind: provider.kind })
      // 站点没声明价目表币种时留 null：宁可不动条目上原有的币种，
      // 也不要把人民币标价的站悄悄改成美元（那正好是差 7 倍的错）
      const currency = declaredPriceCurrency(provider)
      let models = 0
      for (const model of pricing.models) {
        const key = inv.normalizeModelKey(model.name)
        if (!key) continue
        const baseIn = model.baseIn === undefined ? model.inPrice : model.baseIn
        const baseOut = model.baseOut === undefined ? model.outPrice : model.baseOut
        if (baseIn === null && baseOut === null) continue
        if (baseIn !== null && Number(baseIn) <= 0 && (baseOut === null || Number(baseOut) <= 0)) continue
        // 先到的站优先：同一模型在多站都能读到原价时，取第一个可读的
        if (!fresh.has(key)) {
          fresh.set(key, {
            baseIn: baseIn === null || baseIn === undefined ? null : Number(baseIn),
            baseOut: baseOut === null || baseOut === undefined ? null : Number(baseOut),
            currency,
            source: `${pricing.source}:${provider.id}`,
          })
        }
        models += 1
      }
      providersReport.push({ providerId: provider.id, provider: provider.name, ok: true, models, source: pricing.source })
    } catch (error) {
      providersReport.push({ providerId: provider.id, provider: provider.name, ok: false, error: error.message })
    }
  }

  // 可重算的来源：广场 / 渠道 / 从站导入。历史数据里这些来源写的是裸 `plaza`
  // `channels`（不带站点 id），新代码写的是 `plaza:<id>`——两种都要认，
  // 否则老库 150 多条条目会被当成「不可重算」直接跳过（实测 179 条里只有 19 条能命中）。
  const REBUILDABLE = ['plaza', 'channels', 'imported']
  const isRebuildable = (source) =>
    REBUILDABLE.some((name) => source === name || source.startsWith(`${name}:`))
  const changes = []
  const table = await bench.readBenchmarks()
  for (const [modelKey, entry] of Object.entries(table)) {
    const src = String(entry?.source || '')
    if (!isRebuildable(src)) continue
    const hit = fresh.get(modelKey)
    if (!hit) continue
    const sameIn = Number(entry.in ?? null) === Number(hit.baseIn ?? null) || (entry.in === null && hit.baseIn === null)
    const sameOut = Number(entry.out ?? null) === Number(hit.baseOut ?? null) || (entry.out === null && hit.baseOut === null)
    // 币种只在这站明确声明了的时候才动；没声明就沿用条目原来的
    const nextCurrency = hit.currency ? normalizeCurrency(hit.currency) : normalizeCurrency(entry.currency)
    if (sameIn && sameOut && nextCurrency === normalizeCurrency(entry.currency)) continue
    changes.push({
      modelKey,
      display: entry.display || modelKey,
      fromIn: entry.in ?? null,
      fromOut: entry.out ?? null,
      toIn: hit.baseIn,
      toOut: hit.baseOut,
      fromSource: src,
      toSource: hit.source,
      currency: nextCurrency,
      currencyChanged: nextCurrency !== normalizeCurrency(entry.currency),
    })
  }

  let offersRelabeled = 0
  if (apply && changes.length > 0) {
    const byKey = new Map(changes.map((c) => [c.modelKey, c]))
    await bench.mutateBenchmarks((t) => {
      for (const change of changes) {
        t[change.modelKey] = {
          ...t[change.modelKey],
          in: change.toIn,
          out: change.toOut,
          currency: change.currency,
          source: change.toSource,
          updatedAt: new Date().toISOString(),
        }
      }
      return null
    })
    // 倍率行没有自己的报价，币种就是基准价的币种；顺手把标签对齐，
    // 免得「显示美元、按人民币算」的行继续留在库里
    const relabel = await store.mutate((d) => {
      let n = 0
      for (const offer of d.offers) {
        if (offer.pricingMode !== 'ratio') continue
        const key = offer.benchmarkKey || offer.modelKey || offer.upstreamName
        const change = byKey.get(key) || (fresh.has(key) ? { currency: fresh.get(key).currency } : null)
        if (!change || !change.currency) continue
        if (offer.currency === change.currency && offer.currencySource === 'bench') continue
        offer.currency = change.currency
        offer.currencySource = 'bench'
        offer.updatedAt = new Date().toISOString()
        n += 1
      }
      return n
    })
    offersRelabeled = relabel
  }

  return {
    ...(await buildState()),
    benchRebuild: {
      applied: apply && changes.length > 0,
      scanned: Object.keys(table).length,
      freshModels: fresh.size,
      providers: providersReport,
      changes: changes.slice(0, 300),
      changedCount: changes.length,
      offersRelabeled,
    },
  }
})

// ------------------------------------------------------------------- 网关管理

route('POST', /^\/api\/gateway\/keys$/, async (ctx) => {
  await inv.createGatewayKey(ctx.body)
  return buildState()
})

route('PATCH', /^\/api\/gateway\/keys\/([\w-]+)$/, async (ctx) => {
  await inv.updateGatewayKey(ctx.params[0], ctx.body)
  return buildState()
})

route('DELETE', /^\/api\/gateway\/keys\/([\w-]+)$/, async (ctx) => {
  await inv.deleteGatewayKey(ctx.params[0])
  return buildState()
})

route('POST', /^\/api\/gateway\/keys\/([\w-]+)\/rotate$/, async (ctx) => {
  await inv.rotateGatewayKey(ctx.params[0])
  return buildState()
})

route('GET', /^\/api\/usage$/, async (ctx) => {
  const days = clampInt(ctx.query.get('days'), 1, 365, 30)
  // 默认只看网关出口；插件端（DSH 直连渠道）要自己的账，用 source=dsh。
  const source = ['gateway', 'dsh', 'all'].includes(ctx.query.get('source'))
    ? ctx.query.get('source')
    : 'gateway'
  return { usage: await usageSummary({ days, source }), source }
})

route('PATCH', /^\/api\/gateway$/, async (ctx) => {
  if (ctx.body.enabled !== undefined) await inv.setGatewayEnabled(ctx.body.enabled)
  return buildState()
})

route('GET', /^\/api\/gateway\/routing$/, async (ctx) => {
  const limit = clampInt(ctx.query.get('limit'), 1, 200, 50)
  return { routing: await inv.listRouting(limit) }
})

// ------------------------------------------------------------------ 导出

route('GET', /^\/api\/export\/config$/, async (ctx) => {
  const providerId = ctx.query.get('providerId')
  const includeKey = ctx.query.get('includeKey') === '1'
  if (includeKey && ctx.req.headers['x-manage-api-intent'] !== 'reveal-secret') {
    // 明文 Key 只给页面自己的「导出」按钮：跨站请求拿不到这个自定义头（预检会被拒）
    throw new HttpError(403, '导出明文 Key 需要页面内的确认操作')
  }
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new HttpError(404, '站点不存在')
  const credential = db.credentials.find((c) => c.providerId === provider.id)
  const models = db.offers.filter((o) => o.providerId === provider.id).map((o) => o.upstreamName)
  const apiKey = includeKey && credential ? await inv.revealSecret(credential.id) : 'sk-********'

  const openaiCompatible = {
    baseURL: inv.apiBaseOf(provider),
    apiKey,
    models,
  }
  const envBlock = [
    `# ${provider.name}`,
    `export OPENAI_BASE_URL="${inv.apiBaseOf(provider)}"`,
    `export OPENAI_API_KEY="${apiKey}"`,
  ].join('\n')

  return { provider: { id: provider.id, name: provider.name, baseUrl: inv.apiBaseOf(provider) }, openaiCompatible, envBlock, modelCount: models.length }
})

// ------------------------------------------------------------------ 网关

// 决策日志攒批写：每个请求都单独 mutate 等于把 1MB 的 db.json 整份重写一遍，
// 高峰期写放大很吓人。攒 2 秒一起落盘，界面最多晚 2 秒看到。
const routingBuffer = []
let routingTimer = null

function flushRouting() {
  if (routingTimer) {
    clearTimeout(routingTimer)
    routingTimer = null
  }
  if (!routingBuffer.length) return Promise.resolve()
  const batch = routingBuffer.splice(0, routingBuffer.length)
  return inv.recordRoutingBatch(batch).catch((error) => {
    // 写失败把本批塞回队头，并重挂定时器——决策日志是排查依据，
    // 静默丢弃等于让「为什么选了它」永远查不到
    console.error('[网关] 决策日志写盘失败，已回队重试：', error)
    routingBuffer.unshift(...batch)
    if (!routingTimer && routingBuffer.length > 0) routingTimer = setTimeout(flushRouting, 2000)
  })
}

function queueRouting(entry) {
  routingBuffer.push(entry)
  if (routingBuffer.length >= 200) flushRouting() // 上游一直失败时别把内存堆爆
  if (!routingTimer) routingTimer = setTimeout(flushRouting, 2000)
}

// 真实流量计数先攒内存，每 5 秒刷一次盘——每个请求都重写 db.json 太重
const TRAFFIC_FLUSH_MS = 5000
const trafficBuffer = new Map()
let trafficTimer = null

// 本机网络抖动：5 分钟内几个站的连接层失败同时出现 → 更像我们自己的网络断了
const recentConnectionFails = new Map()

function bufferTraffic(offerId, ok, error, quality, providerId = null, speed = null) {
  if (!offerId) return
  const entry = trafficBuffer.get(offerId) || {
    ok: 0,
    fail: 0,
    kinds: {},
    quality: { samples: 0, bad: 0 },
    speed: { samples: 0, rows: [] },
  }
  if (ok) entry.ok += 1
  else {
    // 只有站点故障算 fail；额度/限流/模型不在分组单独计数，不拉低可用率
    const { kind, countsAsOutage } = classifyFailure(error)
    if (kind === 'connection') {
      // 连接层失败：单条先按站方故障记，但若同一窗口里别的站也这样，
      // 更像是本机网络断了——那次不扣可用率，只留痕（kinds.local-network）。
      const { localNetwork } = localNetworkSuspect(providerId || offerId, recentConnectionFails)
      if (localNetwork) {
        entry.kinds['local-network'] = (entry.kinds['local-network'] || 0) + 1
      } else {
        entry.fail += 1
        entry.kinds[kind] = (entry.kinds[kind] || 0) + 1
      }
    } else if (countsAsOutage) entry.fail += 1
    else entry.kinds[kind] = (entry.kinds[kind] || 0) + 1
  }
  // 真实响应的质量信号（空回答/计费虚报）：探针之外的第二类完整性证据
  if (quality) {
    entry.quality = entry.quality || { samples: 0, bad: 0 }
    entry.quality.samples += 1
    if (quality.bad) entry.quality.bad += 1
  }
  // 速度样本：真实流量的首字与解码速度（决策页要拿它判断探针代表不代表真实工况）。
  // 只统计成功且有 token 的请求；被取消的请求时长没有意义，不能进样本。
  // 每条样本都带上 prompt 大小（promptTokens）：首字不是站点常数，是前缀大小的函数，
  // 不带大小的样本没法参与「同档比较」，也就没法回答用户真正关心的那个问题。
  if (speed && (ok || speed.aborted)) {
    const ttft = Number(speed.ttftMs)
    if (Number.isFinite(ttft) && ttft > 0) {
      if (!entry.speed || !Array.isArray(entry.speed.rows)) entry.speed = { samples: 0, rows: [] }
      entry.speed.rows.push({
        ttftMs: Math.round(ttft),
        tps: Number(speed.tps),
        promptTokens: Number(speed.promptTokens),
        cachedTokens: Number(speed.cachedTokens),
        aborted: Boolean(speed.aborted),
            // 干净断流（上游已交付完、客户端先关）!= 真被掐断：
            // 前者这一轮是完整的，只是我们没读 [DONE]
            clean: Boolean(speed.clean),
        at: new Date().toISOString(),
      })
      // 缓冲只有 5 秒窗口，上限只是保险：真正去重/裁旧在 inventory.addTraffic
      if (entry.speed.rows.length > SPEED_SAMPLE_KEEP) entry.speed.rows.splice(0, entry.speed.rows.length - SPEED_SAMPLE_KEEP)
      entry.speed.samples = entry.speed.rows.length
    }
  }
  trafficBuffer.set(offerId, entry)
  scheduleTrafficFlush()
}

/** 挂上（或复用）下一次流量落盘。触发时先把 handle 置 null，所以失败重试要重新调用它。 */
function scheduleTrafficFlush() {
  if (trafficTimer) return
  trafficTimer = setTimeout(() => {
    trafficTimer = null
    flushTraffic().catch(() => {})
  }, TRAFFIC_FLUSH_MS)
}

async function flushTraffic() {
  if (trafficBuffer.size === 0) return
  const snapshot = [...trafficBuffer.entries()]
  trafficBuffer.clear()
  try {
    await inv.addTraffic(snapshot)
  } catch (error) {
    // 写失败把快照合并回 buffer（累加而不是覆盖），下个 5 秒周期重试——
    // 流量计数直接参与可用率评分，丢一批等于成败样本凭空消失
    console.error('[网关] 流量计数写盘失败，已回队重试：', error)
    for (const [offerId, entry] of snapshot) {
      const current = trafficBuffer.get(offerId) || { ok: 0, fail: 0, kinds: {}, quality: { samples: 0, bad: 0 } }
      current.ok += entry.ok
      current.fail += entry.fail
      for (const [kind, count] of Object.entries(entry.kinds || {})) {
        current.kinds[kind] = (current.kinds[kind] || 0) + count
      }
      if (entry.quality) {
        current.quality = current.quality || { samples: 0, bad: 0 }
        current.quality.samples += entry.quality.samples || 0
        current.quality.bad += entry.quality.bad || 0
      }
      // 速度样本同样要回队：写盘失败丢掉几条首字样本，路由就少几条同档证据
      if (Array.isArray(entry.speed?.rows) && entry.speed.rows.length > 0) {
        if (!current.speed || !Array.isArray(current.speed.rows)) current.speed = { samples: 0, rows: [] }
        current.speed.rows.push(...entry.speed.rows)
        if (current.speed.rows.length > SPEED_SAMPLE_KEEP) {
          current.speed.rows.splice(0, current.speed.rows.length - SPEED_SAMPLE_KEEP)
        }
        current.speed.samples = current.speed.rows.length
      }
      trafficBuffer.set(offerId, current)
    }
    // 触发本次刷新的那个定时器在回调里已经把自己置 null 了：这里必须自己重挂，
    // 否则「这之后没有新请求」时这批计数就永远躺在内存里（对比 flushRouting 的
    // 重挂逻辑）。有请求时 scheduleTrafficFlush 会把这段等待重新利用起来。
    scheduleTrafficFlush()
  }
}

/**
 * 退出前把攒批的决策日志与流量计数落盘（index.js 的 shutdown 调用）。
 * 进程退出不会执行 setTimeout 攒的刷新，不冲掉的话最后 2-5 秒的数据就丢了——
 * 流量计数直接参与可用率评分，丢一批等于让站点的成败样本凭空消失。
 * 幂等：buffer 已空就是 no-op，退出路径里可以放心多次调用。
 */
export async function flushGatewayBuffers() {
  if (trafficTimer) {
    clearTimeout(trafficTimer)
    trafficTimer = null
  }
  try {
    await flushRouting()
    await flushTraffic()
  } catch (error) {
    console.error('[网关] 退出前落盘失败：', error)
  }
}

function openaiError(res, status, message, type = 'invalid_request_error', details = null) {
  if (res.writableEnded) return
  const error = { message, type, code: status }
  // 结构化原因：客户端/日志不必再去正则抠那句中文
  if (details) error.details = details
  const body = JSON.stringify({ error })
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(body)
}

/**
 * 「库里明明有这个模型，网关却说没有」的三种原因，逐条数出来。
 *
 * 以前这三类（命中忽略名单 / 站点暂停 / 已下架）全部收敛成一句「没有可用的 X」，
 * 而且提示里的「已同步的模型」列表本身也是过滤后的——用户看到的现象是
 * 「模型明明在比价页，网关说没有」，无从判断该去改站点还是改忽略名单。
 * 实测这类模型有 53 个（deepseek-v4-pro、glm-5.3-flash、kimi-k3…）。
 */
function blockedModelReport(db, model) {
  const key = inv.normalizeModelKey(model)
  const pausedIds = new Set(db.providers.filter((p) => p.paused).map((p) => p.id))
  const ignored = new Set(
    (db.settings?.ignoredModels || []).map((name) => inv.normalizeModelKey(String(name))),
  )
  const report = { total: 0, ignored: 0, paused: 0, delisted: 0, ignoredListed: false, pausedProviders: [] }
  const pausedNames = new Set()
  for (const offer of db.offers) {
    const offerKey = inv.normalizeModelKey(offer.modelKey || offer.upstreamName || '')
    const sameName = offerKey === key || String(offer.upstreamName || '').trim() === String(model).trim()
    if (!sameName) continue
    report.total += 1
    if (offer.delistedAt) {
      report.delisted += 1
      continue
    }
    if (pausedIds.has(offer.providerId)) {
      report.paused += 1
      const provider = db.providers.find((item) => item.id === offer.providerId)
      if (provider) pausedNames.add(provider.name)
      continue
    }
    if (ignored.has(offerKey)) report.ignored += 1
  }
  report.ignoredListed = ignored.has(key)
  report.pausedProviders = [...pausedNames].slice(0, 5)
  return report
}

/** 把 blockedModelReport 翻成一句能照着做的话；库里根本没有这个模型时返回 null。 */
function blockedModelHint(model, report) {
  if (!report || report.total === 0) return null
  const bits = []
  if (report.ignored) bits.push(`${report.ignored} 条在忽略名单里`)
  if (report.paused) {
    const names = report.pausedProviders.length ? `（${report.pausedProviders.join('、')}）` : ''
    bits.push(`${report.paused} 条所属站点已暂停${names}`)
  }
  if (report.delisted) bits.push(`${report.delisted} 条已下架`)
  if (bits.length === 0) return null
  const todo = []
  if (report.ignored) todo.push('到「探针」页的忽略名单里把它移除')
  if (report.paused) todo.push('到「站点」页恢复对应站点')
  if (report.delisted) todo.push('重新同步一次模型列表')
  return `没有可用的 ${model}：库里有 ${report.total} 条供给，其中${bits.join('、')}。${
    todo.length ? `${todo.join('，')}，再试。` : ''
  }`
}

function authorizeGateway(req, db, url = null) {
  const gateway = db.settings.gateway
  if (!Array.isArray(gateway?.keys)) return { ok: false, status: 503, message: '网关尚未初始化' }
  if (!gateway.enabled) return { ok: false, status: 503, message: '网关已在设置中关闭' }
  // 三种方言各自的鉴权位置：
  //   OpenAI   Authorization: Bearer <key>
  //   Anthropic x-api-key: <key>
  //   Gemini    x-goog-api-key: <key> 或 ?key=<key>
  const header = String(req.headers.authorization || '')
  let token = header.replace(/^Bearer\s+/i, '').trim()
  if (!token) token = String(req.headers['x-api-key'] || '').trim()
  if (!token) token = String(req.headers['x-goog-api-key'] || '').trim()
  if (!token && url) token = String(url.searchParams.get('key') || '').trim()
  if (!token) {
    return {
      ok: false,
      status: 401,
      message: '缺少 API Key：OpenAI 用 Authorization: Bearer，Anthropic 用 x-api-key，Gemini 用 x-goog-api-key 或 ?key=',
    }
  }
  const keyRecord = gateway.keys.find((k) => k.key === token)
  if (!keyRecord) return { ok: false, status: 401, message: 'API Key 无效' }
  if (!keyRecord.enabled) return { ok: false, status: 403, message: `Key「${keyRecord.name}」已被禁用` }
  return { ok: true, keyRecord }
}

/**
 * 把一次请求转给某个候选站。
 *
 * 关键在流式的提交边界：必须读到第一个 chunk 并确认它不是错误，才向客户端
 * writeHead。在这之前失败都可以静默换站；一旦提交，就只能收尾，不能重试。
 */
async function forwardToUpstream({
  candidate,
  body,
  res,
  attemptIndex,
  pool = 'paid',
  clientSignal = null,
  requestTokens = 0,
  writer = null,
}) {
  const apiKey = await inv.revealSecret(candidate.credential.id)
  if (!apiKey) return { committed: false, error: 'Key 解密失败' }

  const isStream = body.stream === true
  const clientWantsUsage = Boolean(body.stream_options?.include_usage)
  const upstreamBody = { ...body, model: candidate.offer.upstreamName }
  // 客户端没要求 usage 时也让它返回——网关自己统计用，转发时再把那个 chunk 滤掉
  if (isStream && !clientWantsUsage) {
    upstreamBody.stream_options = { ...(body.stream_options || {}), include_usage: true }
  }

  const controller = new AbortController()
  const startedAt = Date.now()

  // 超时口径是「空闲」而不是「总时长」：长回答连续有字节就不该被杀掉，
  // 只有连续 STREAM_IDLE_MS 没收到任何东西才当上游卡死。
  let timer = null
  let idleTimedOut = false
  // 客户端先走（浏览器按 ESC、关页面、Ctrl+C）时本地会 abort 上游 fetch，
  // 读流随之抛 AbortError。这个错误必须和「站方断流」分开：以前它落进默认归因，
  // countsAsOutage=true，一次 ESC 就被记成站点断流，拉低可用率还把排查引向站方。
  let clientGone = false
  const armTimer = (ms) => {
    if (timer) clearTimeout(timer)
    timer = setTimeout(() => {
      idleTimedOut = true
      controller.abort()
    }, ms)
  }
  const touch = () => armTimer(STREAM_IDLE_MS)
  armTimer(STREAM_IDLE_MS)

  // 客户端先走了就别再喂上游：否则对面继续生成，白烧额度还占着连接
  const onClientGone = () => {
    clientGone = true
    if (!controller.signal.aborted) controller.abort()
  }
  if (clientSignal) {
    if (clientSignal.aborted) onClientGone()
    else clientSignal.addEventListener('abort', onClientGone, { once: true })
  }

  const cleanup = () => {
    if (timer) clearTimeout(timer)
    timer = null
    if (clientSignal) clientSignal.removeEventListener('abort', onClientGone)
  }

  // 这一单是不是「刚热过的会话再调一次」：只影响缓存样本的可信度标注，不影响转发
  const warmCacheHint = hasPriors(candidate.offer.id, Number(requestTokens) || 0)
  let upstreamRes
  // 上游 HTTP 状态：成功时记成 200，非 2xx 时记成它自己的状态码。
  // 路由日志要靠它区分「网关自己拦下（如站点货币未声明）」和「站点返回 5xx」。
  let upstreamStatus = null
  try {
    upstreamRes = await fetch(`${inv.apiBaseOf(candidate.provider).replace(/\/+$/, '')}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Accept: isStream ? 'text/event-stream' : 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      body: JSON.stringify(upstreamBody),
      signal: controller.signal,
    })
  } catch (error) {
    cleanup()
    // 客户端自己走了：abort 是我们主动发的，不能记成「连接失败」算到站头上
    if (clientGone || clientSignal?.aborted) {
      return { committed: false, clientAborted: true, error: '客户端已断开' }
    }
    // 空闲超时和客户端断开都是 AbortError，但成因完全不同：前者是站卡死（要记账），
    // 后者不是站的错（上层按 clientSignal 排除）。错误文本必须能区分，否则
    // 路由日志里只剩一句 This operation was aborted，排查时看不出所以然
    if (idleTimedOut) {
      return { committed: false, error: `上游 ${STREAM_IDLE_MS / 1000} 秒无响应（首字超时）` }
    }
    return { committed: false, error: `连接失败：${error.message}` }
  }

  upstreamStatus = upstreamRes.status
  if (!upstreamRes.ok) {
    const text = await upstreamRes.text().catch(() => '')
    cleanup()
    return { committed: false, error: `HTTP ${upstreamRes.status} ${text.slice(0, 160).replace(/\s+/g, ' ')}`, upstreamStatus: upstreamRes.status }
  }

  const headers = {
    'X-ManageAPI-Provider': encodeURIComponent(candidate.provider.name),
    'X-ManageAPI-Attempts': String(attemptIndex + 1),
    // 这条候选本来不该被用（评分不健康 / 首字超限），是「全都不合格只能硬试」
    // 才轮到它。以前这个状态只存在于路由注释里，客户端无法区分
    // 「选了个健康站」和「所有站都不合格、硬试出来的」——补一个显式标记
    ...(candidate.routable ? {} : { 'X-ManageAPI-Degraded': '1' }),
    'X-ManageAPI-Quality': candidate.quality === null ? 'unknown' : candidate.quality.toFixed(2),
    // 这次到底是免费池、付费池，还是免费池不够用后回落到的付费池——
    // 回落是显式开关（settings.allowPaidFallback），但客户端仍应能看出来
    'X-ManageAPI-Pool': pool || 'paid',
    // 期望成本与它用到的画像：客户端的账本要能对上「为什么这次走这家」，
    // 也方便排查「命中率是不是取到了先验值」
    'X-ManageAPI-EffCost': typeof candidate.priceUsd === 'number' ? candidate.priceUsd.toFixed(6) : 'unknown',
    'X-ManageAPI-CacheHit':
      typeof candidate.cacheHitRate === 'number' ? candidate.cacheHitRate.toFixed(3) : 'unknown',
    'X-ManageAPI-Sticky': candidate.sticky ? '1' : '0',
  }
  if (!isStream) {
    let payload
    try {
      payload = await upstreamRes.json()
    } catch {
      cleanup()
      // 客户端在读完响应前就走了：这不是「上游返回坏 JSON」
      if (clientGone || clientSignal?.aborted) {
        return { committed: false, clientAborted: true, error: '客户端已断开' }
      }
      return { committed: false, error: '上游返回的不是 JSON', upstreamStatus }
    }
    cleanup()
    if (payload?.error) {
      return { committed: false, error: payload.error.message || '上游返回 error 字段', upstreamStatus }
    }
    // 响应已经拿到了，只是客户端先走了：token 照样计费、照样记用量，
    // 但不写已经死掉的 socket，也不把它算成站点的成功样本
    if (clientGone || clientSignal?.aborted) {
      return {
        committed: true,
        clientAborted: true,
        usage: payload.usage || null,
        ttftMs: null,
        upstreamStatus,
        warmCacheHint,
        finishReason: payload?.choices?.[0]?.finish_reason ?? null,
      }
    }
    res.writeHead(200, {
      'Content-Type': writer?.jsonType || 'application/json; charset=utf-8',
      ...headers,
    })
    res.end(writer ? writer.renderJson(payload) : JSON.stringify(payload))
    // 真实响应的质量信号（空回答 / 计费虚报），只记录不在这里判定
    const choice = payload?.choices?.[0]
    const message = choice?.message || {}
    return {
      committed: true,
      usage: payload.usage || null,
      ttftMs: null,
      upstreamStatus,
      warmCacheHint,
      realCheck: {
        contentChars: (message.content || '').length + (message.reasoning_content || '').length,
        hasToolCalls: Boolean(message.tool_calls?.length),
        finishReason: choice?.finish_reason ?? null,
        promptTokens: payload?.usage?.prompt_tokens ?? null,
      },
    }
  }

  const reader = upstreamRes.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let committed = false
  let usage = null
  let ttftMs = null
  // 流式响应的质量信号：累计正文长度、是否出现工具调用、结束原因
  let contentChars = 0
  let hasToolCalls = false
  let finishReason = null

  const commit = () => {
    if (committed) return
    res.writeHead(200, {
      'Content-Type': writer?.streamType || 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...headers,
    })
    committed = true
    ttftMs = Date.now() - startedAt
  }

  /**
   * 等一次 drain，但客户端断开时必须立刻返回。
   *
   * 之前是 `if (!res.write(chunk)) await once(res, 'drain')`：客户端在缓冲区满之后
   * 直接关连接时，只有 'close' 会来，'drain' 永远不会来——协程连同上游 reader
   * 一起永久挂住（这一单的路由日志/用量/流量计数全都不再写，socket 也一直占着）。
   * 这里三方竞速：drain = 继续，close / error = 客户端已走，抛错交给上层收尾。
   *
   * 注意要主动 abort 掉「竞速里输掉的那两个 once」：否则每遇到一次背压就多留两个
   * 监听器，长流会一路涨到 MaxListenersExceededWarning。
   */
  const waitDrainOrGone = () => {
    const ac = new AbortController()
    const waits = ['drain', 'close', 'error'].map((event) => once(res, event, { signal: ac.signal }))
    // 输掉的那两个 once 会在 abort 时 reject（AbortError），先各自吞掉
    for (const wait of waits) wait.catch(() => {})
    return Promise.race(waits).finally(() => ac.abort())
  }

  const push = async (chunk) => {
    // 客户端已经断开时 res.write 会静默失败，drain 也不会再来——直接抛，让上层收尾
    if (res.destroyed || res.writableEnded) throw new Error('客户端已断开')
    if (res.write(chunk)) return
    await waitDrainOrGone()
    if (res.destroyed || res.writableEnded) throw new Error('客户端已断开')
  }

  /**
   * 这一帧算不算「用户能看见的内容」。
   *
   * 提交判据从「收到第一帧」改成「收到第一帧有内容的帧」：上游常常先吐 delta.role
   * 空帧、心跳或 content 空串帧，以前这些也会把 committed 置真，站点还没真正开口
   * 就不能再换站了。现在这类帧先进 held 缓冲，等第一帧真内容到了再一起冲刷。
   */
  const chunkIsContent = (parsed, payloadText) => {
    if (parsed === null) return String(payloadText || '').length > 0
    const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : null
    if (!choice) return false
    const delta = choice.delta || {}
    if (typeof delta.content === 'string' && delta.content.length > 0) return true
    if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length > 0) return true
    if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) return true
    return false
  }

  /** 未提交前攒下的帧；超过上限直接冲刷，避免把长思考流无限缓冲在内存里。 */
  const HELD_LIMIT = 64 * 1024
  const held = []
  let heldBytes = 0
  // 协议写出器只初始化一次：Anthropic 要先发 message_start，Gemini 数组流要先发 `[`
  let writerStarted = false

  const startWriter = async () => {
    if (!writer || writerStarted) return
    writerStarted = true
    for (const frame of writer.begin()) await push(frame)
  }

  /** 把一帧上游 OpenAI 数据交给协议写出器；OpenAI 客户端直接原样转发。 */
  const emitFrame = async (parsed, raw) => {
    if (!writer) {
      await push(raw)
      return
    }
    for (const frame of writer.frame(parsed, raw)) await push(frame)
  }

  const flushHeld = async () => {
    commit()
    await startWriter()
    while (held.length) {
      const item = held.shift()
      await emitFrame(item.parsed, item.raw)
    }
    heldBytes = 0
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      touch()
      buffer += decoder.decode(value, { stream: true })

      let boundary
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, boundary + 2)
        buffer = buffer.slice(boundary + 2)

        const dataLine = raw.split('\n').find((line) => line.trim().startsWith('data:'))
        const payloadText = dataLine ? dataLine.trim().slice(5).trim() : ''
        let parsed = null
        if (payloadText && payloadText !== '[DONE]') {
          try {
            parsed = JSON.parse(payloadText)
          } catch {
            /* 心跳或非 JSON 行，原样转发 */
          }
        }

        if (parsed?.usage) usage = parsed.usage

        // 累计真实响应的质量信号（空回答 / 工具调用 / 结束原因）
        const choice = Array.isArray(parsed?.choices) ? parsed.choices[0] : null
        if (choice) {
          const delta = choice.delta || {}
          if (typeof delta.content === 'string') contentChars += delta.content.length
          if (typeof delta.reasoning_content === 'string') contentChars += delta.reasoning_content.length
          if (Array.isArray(delta.tool_calls) && delta.tool_calls.length > 0) hasToolCalls = true
          if (choice.finish_reason) finishReason = choice.finish_reason
        }

        // 第一个事件就是错误：还没提交，可以换站
        if (!committed && parsed?.error) {
          await reader.cancel().catch(() => {})
          cleanup()
          return { committed: false, error: parsed.error.message || '上游返回 error' }
        }

        // 已提交后上游在带内报错：协议客户端等的是明确的失败事件，
        // 不能把 error 帧当普通数据丢掉、最后再发一个「成功」的收尾。
        if (parsed?.error) {
          await reader.cancel().catch(() => {})
          cleanup()
          // 写出器必须**有** fail 才调用：这里原来是无条件 writer.fail(...)，
          // 而 Anthropic / Gemini 的写出器当时并没有这个方法——一旦上游在提交后
          // 带内报错，网关自己抛 TypeError，客户端拿不到任何失败事件。
          // 现在三方（Anthropic / Gemini / Responses）都实现了 fail；这里仍用
          // writer?.fail 守卫，缺实现的写出器退回「把原始错误帧照转」。
          if (writer?.fail) {
            await startWriter()
            try {
              for (const frame of writer.fail(parsed.error.message || '上游返回 error')) await push(frame)
            } catch {
              /* 客户端已经走了 */
            }
          } else {
            await flushHeld().catch(() => {})
            try {
              await push(raw)
            } catch {
              /* 客户端已经走了 */
            }
          }
          if (!res.writableEnded) res.end()
          return {
            committed: true,
            usage,
            ttftMs,
            upstreamStatus,
            streamError: parsed.error.message || '上游返回 error',
          }
        }

        // 只带 usage 的收尾 chunk，客户端没要求就别塞给它。
        // 协议写出器（Anthropic/Gemini）的 usage 已经在上面记进 usage 变量，
        // 会在 message_delta / usageMetadata 里补出来，这里一律不再单独成帧。
        const usageOnly =
          parsed && Array.isArray(parsed.choices) && parsed.choices.length === 0 && parsed.usage
        if (usageOnly && (!clientWantsUsage || writer)) continue

        if (!chunkIsContent(parsed, payloadText)) {
          held.push({ parsed, raw })
          heldBytes += raw.length
          if (heldBytes > HELD_LIMIT) await flushHeld()
          continue
        }
        await flushHeld()
        await emitFrame(parsed, raw)
      }

      // 非标准上游可能不用 \n\n 分隔，攒太多就整块放行
      if (buffer.length > 8192) {
        await flushHeld()
        await emitFrame(null, buffer)
        buffer = ''
      }
    }

    if (buffer) {
      await flushHeld()
      await emitFrame(null, buffer)
    }

    if (!committed) {
      cleanup()
      return { committed: false, error: '上游没有返回任何内容', upstreamStatus }
    }

    // 流结束时把 held 里剩下的非内容帧也交给写出器。特别是「只有 finish_reason」
    // 的收尾帧：上游不发 [DONE] 时它一直留在 held 里，writer 就拿不到 length/
    // content_filter，会把截断误报成正常完成。
    await flushHeld()

    // 协议收尾：Anthropic 的 message_delta/message_stop、Gemini 的 finishReason/`]`
    if (writer) {
      await startWriter()
      // usage 常来自那个 choices:[] 的收尾帧；协议写出器拿不到它（被上面过滤了），
      // 这里把整轮记下的 usage 补给它，否则 Anthropic/Responses 的收尾用量会是空的
      writer.noteUsage?.(usage)
      for (const frame of writer.finish()) await push(frame)
    }

    res.end()
  } catch (error) {
    await reader.cancel().catch(() => {})
    cleanup()
    // 客户端取消（ESC）会让 reader.read() 抛 AbortError，push() 也会抛「客户端已断开」。
    // 这既不是站方断流也不是网关故障：已写出的部分内容保留，但绝不记成站点失败。
    if (clientGone || clientSignal?.aborted) {
      if (!res.writableEnded) res.end()
      // finishReason 一起带回去：断流时它是「这轮到底说完没有」的唯一证据。
      // 收到了 = 上游已经把这一整轮交付完（finish_reason 在最后一个内容帧里），
      // 客户端只是没读最后的 [DONE] 就关了 socket；没收到 = 真的说到一半被掐。
      return { committed, usage, ttftMs, clientAborted: true, upstreamStatus, warmCacheHint, finishReason }
    }
    const reason = idleTimedOut ? `上游流中断（${STREAM_IDLE_MS / 1000} 秒无数据）` : error.message
    if (!committed) return { committed: false, error: `流中断：${reason}`, upstreamStatus }
    // Responses 客户端靠 response.failed 判断这一轮失败了；只断流会让它一直等 completed
    if (writer?.fail) {
      try {
        for (const frame of writer.fail(reason)) await push(frame)
      } catch {
        /* 客户端已经走了，写不出去就算了 */
      }
    }
    if (!res.writableEnded) res.end()
    return { committed: true, usage, ttftMs, streamError: reason }
  }

  cleanup()
  return {
    committed: true,
    usage,
    ttftMs,
    upstreamStatus,
    warmCacheHint,
    realCheck: { contentChars, hasToolCalls, finishReason, promptTokens: usage?.prompt_tokens ?? null },
  }
}

async function handleChatCompletions(req, res, db, keyRecord, options = {}, isFreeEntry = false) {
  const protocol = options?.protocol || null
  const route = options?.route || {}
  const rawBody = await readBody(req, { maxBytes: MAX_GATEWAY_BODY })
  // 入站方言 → OpenAI 请求。协议层只做纯翻译，鉴权/选站/记账都还在网关里。
  let request
  try {
    request = protocol
      ? await protocol.parseRequest(rawBody, route)
      : { body: rawBody, model: rawBody?.model, stream: rawBody?.stream === true }
  } catch (error) {
    if (error instanceof ProtocolError) {
      return sendProtocolError(res, protocol, error.status, error.message, error.type, error.details)
    }
    throw error
  }
  const body = request.body
  const fail = (status, message, type, details) =>
    sendProtocolError(res, protocol, status, message, type, details)
  // 客户端关闭连接时立刻取消上游请求：否则上游会继续生成，白烧额度还占着连接。
  // res 随请求销毁，监听器跟着回收，不需要手动摘。
  const clientAbort = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) clientAbort.abort()
  })
  const rawModel = request.model ?? body?.model
  if (!rawModel) return fail(400, '请求体缺少 model 字段')
  // 两条路都能进免费池：入口路径（/free/v1）或模型名带 free/ 前缀。
  // 前缀必须在这里判——body 是在这个函数里才读出来的，调用方看不到 model。
  const parsed = resolvePool({ pathname: '', model: rawModel })
  const model = parsed.model
  const isFree = isFreeEntry || parsed.isFree

  // 月度 token 上限（可选，Key 上配置）。「本月」按用户本地时区归属——
  // 用 UTC 月的话，东八区月底最后 8 小时的用量会算进下个月的额度
  // used 是**计费口径的总量**（含缓存读/写，见 usage.tokensUsedByKey 的注释）：
  // 拿净值比限额会让重度命中缓存的 Key 用不到上限的十分之一就被判够用。
  if (keyRecord?.monthlyTokenLimit) {
    const monthStart = localMonthStart()
    const used = await tokensUsedByKey(keyRecord.id, monthStart)
    if (used >= keyRecord.monthlyTokenLimit) {
      return fail(
        429,
        `Key「${keyRecord.name}」本月已用 ${used.toLocaleString()} token，达到上限 ${keyRecord.monthlyTokenLimit.toLocaleString()}`,
        'insufficient_quota',
      )
    }
  }

  const benchmarks = await bench.readBenchmarks()
  // 本次请求有多大：真实首字与 prompt 大小强相关（同一站 5 万 token 5.3s、20 万 token 34.9s），
  // 所以选站阶段就要按「本次请求自己的档」取实测数字，不能等发完再补。
  const requestTokens = estimateRequestTokens(body)
  const scores = scoresFor(db, requestTokens)
  // 免费池只在自己的供给里选；付费池永远看不到免费项。
  // 默认两边互不回落（免费用不了就明确报错，别偷偷扣钱），
  // 只有 settings.allowPaidFallback 显式打开时才允许「免费不够用 → 付费顶上」。
  // 免费池不吃忽略模型名单——口径收在 splitGatewayPools 里（见其注释）。
  const split = splitGatewayPools(db, benchmarks)
  const manualOrder = db.manualOrder?.[inv.normalizeModelKey(model)] || null
  const pick = (offers) =>
    selectCandidates({
      offers,
      providers: db.providers,
      credentials: db.credentials,
      scores,
      benchmarks,
      settings: db.settings,
      model,
      order: manualOrder,
      profiles: costProfilesFor(db),
      stickyOfferId: stickyOfferFor(db.routing, model),
      stickinessPct: Number(db.settings.stickinessPct) || 0,
      // 和决策页同一个时段口径：谷段在网关这里也按谷价排，
      // 否则页面说「INAI 最便宜」而网关仍调 X-AI，用户看到的和实际扣费对不上
      slot: routingSlot(),
      // 成本口径同理：页面上「排序口径」选的是实测，网关就按实测选站——
      // 一个开关决定排行，不能让「第 1 行最便宜」和「当前」打分家
      basis: routingBasis(db.settings),
    })

  // 免费池先过闸门（额度 / 指纹 / 截断 / 过期），过了才交给路由排序。
  // 闸门是硬排除——免费成本恒为 0，不能靠「便宜但烂」的加权把它排下去。
  const freeRows = isFree
    ? rankFreePool({
        offers: split.free,
        scores,
        benchmarks,
        crossPane: db.settings.freeCrossPane || 'remaining',
      })
    : []
  const gateOf = new Map(freeRows.map((row) => [row.offer.id, row.gate]))

  let pool = isFree ? 'free' : 'paid'
  let candidates = pick(isFree ? freeRows.filter((row) => !row.gate).map((row) => row.offer) : split.paid)

  // 免费池一个都挑不出来时，先弄清是「池里没这个模型」还是「有但全被闸门挡住」；
  // 开了 allowPaidFallback 就在这一步回落到付费池。
  if (isFree && candidates.length === 0) {
    const inPool = pick(split.free) // 不过闸门，只为判断「有没有这个模型」
    if (db.settings.allowPaidFallback) {
      const paid = pick(split.paid)
      if (paid.length > 0) {
        candidates = paid
        pool = 'paid-fallback'
      }
    }
    if (candidates.length === 0) {
      if (inPool.length > 0) {
        const reasons = inPool
          .map((c) => {
            const gate = gateOf.get(c.offer.id)
            return `${c.offer.upstreamName}${gate ? `（${gate.label}）` : ''}`
          })
          .join('、')
        const tail = db.settings.allowPaidFallback ? '；付费池里也没有可用的同款模型' : ''
        return fail(
          402,
          `免费池里的 ${model} 现在都用不了：${reasons}${tail}。可去「免费」页补额度或换模型`,
          'free_pool_exhausted',
        )
      }
      const available = listPublicModels({ offers: split.free, scores }).map((m) => m.id)
      const report = blockedModelReport(db, model)
      const hint = blockedModelHint(model, report)
      return fail(
        404,
        hint
          ? `${hint}（免费池现在可用：${available.slice(0, 20).join(', ') || '无'}）`
          : `免费池里没有 ${model}。免费模型：${available.slice(0, 20).join(', ') || '（无，去「免费」页看看）'}`,
        hint ? 'model_blocked' : 'model_not_in_free_pool',
        { model, pool: 'free', blocked: report },
      )
    }
  }

  if (candidates.length === 0) {
    const available = listPublicModels({ offers: split.paid, scores }).map((m) => m.id)
    // 先分清「库里没有」和「有但被挡住」——这两件事的处理办法完全不同
    const report = blockedModelReport(db, model)
    const hint = blockedModelHint(model, report)
    return fail(
      404,
      hint
        ? `${hint}已同步的模型：${available.slice(0, 20).join(', ') || '（无）'}`
        : `没有可用的 ${model}。已同步的模型：${available.slice(0, 20).join(', ') || '（无，先去同步模型列表）'}`,
      hint ? 'model_blocked' : 'model_not_found',
      { model, pool: 'paid', blocked: report },
    )
  }

  const started = Date.now()
  const failures = []
  // 失败范围决定下一步：provider 级 → 跳过这家其余供给；request 级 → 原样报错，别再换站
  const skippedProviders = new Set()
  let requestScopedError = null

  for (let index = 0; index < candidates.length; index += 1) {
    const candidate = candidates[index]
    if (skippedProviders.has(candidate.provider.id)) continue
    // 客户端已断开就别再换站：后面的候选会立刻因 aborted 失败，
    // 把「根本没发出去的请求」记成它们的失败，污染可用率评分
    if (clientAbort.signal.aborted) return
    const attemptStarted = Date.now()
    try {
      // 每个候选都新建写出器：上一家可能还没提交就失败，流状态不能带过来
      const writer = protocol
        ? protocol.createWriter({
            model,
            stream: body.stream === true,
            inputTokensHint: requestTokens,
            mode: route.mode,
            // Responses 要拿原始 messages 做 previous_response_id 的会话存档；
            // keyId 用于 GET/DELETE 时校验会话归属
            meta: { ...request.meta, keyId: keyRecord?.id ?? null },
          })
        : null
      const result = await forwardToUpstream({
        candidate,
        body,
        res,
        attemptIndex: index,
        pool,
        clientSignal: clientAbort.signal,
        requestTokens,
        writer,
      })
      if (result.committed) {
        const latencyMs = Date.now() - started
        // 客户端取消（ESC / 关页面）：上游确实被我们 abort 了，但这不是站的失败样本。
        // 记成 client-aborted —— 既不拉低可用率，也不把「被取消」伪装成成功。
        const clientAborted = Boolean(result.clientAborted)
        const cut = clientAborted || Boolean(result.streamError)
        // 「干净断流」：上游已经把 finish_reason 发过来了，说明这一轮模型交付完毕，
        // 只是客户端没读最后的 [DONE] 就关了连接（DSH 拿到工具调用就断开，是典型情况）。
        // 这种请求和「模型话说到一半被掐」在账上必须分开：前者是完成的，后者才可能丢内容。
        // 不分开的话，永远回答不了「上游是不是被提前掐断」这个问题。
        const cleanCut = cut && Boolean(result.finishReason)
        // 真实流量的命中率：决策页显示的是「探针给的先验」，这次请求的真实值更可信。
        // 记进路由日志后，同一站的实测命中率会比探针更早反映「缓存被关掉」这种事
        const realUsage = usageNumbers(result.usage)
        const realPrompt = Number(realUsage.promptTokens)
        const realCached = Number(realUsage.cachedTokens)
        const realHitRate =
          Number.isFinite(realPrompt) && realPrompt > 0 && Number.isFinite(realCached) && realCached >= 0
            ? Math.min(1, realCached / realPrompt)
            : null
        queueRouting({
          model,
          pool,
          keyId: keyRecord?.id ?? null,
          keyName: keyRecord?.name ?? null,
          chosenOfferId: candidate.offer.id,
          chosenProviderId: candidate.offer.providerId,
          chosenProviderName: candidate.provider.name,
          upstreamModel: candidate.offer.upstreamName,
          chosenGroup: candidate.offer.group || '',
          attempts: index + 1,
          outcome: cut ? (cleanCut ? 'ok-cut' : clientAborted ? 'client-aborted' : 'stream-broken') : 'ok',
          latencyMs,
          ttftMs: result.ttftMs ?? null,
          // 断流的两条证据一起记：finishReason 决定这轮算不算说完了，
          // cut 让统计能一眼把「我们不等」和「站方断流」分开
          finishReason: result.finishReason ?? null,
          cut,
          usage: result.usage || null,
          cacheHitRate: realHitRate,
          candidates: explain(candidates),
          failures,
        })
        const usageNums = usageNumbers(result.usage)
        // 真实流量的速度画像：首字 + 解码速度。探针发的是 1k 级短请求，
        // 真实请求常是十几万 token 的长前缀，两者的首字差 3~4 倍（实测），
        // 所以必须单独记一份真实值，决策页才能说清「探针代表不代表真实工况」。
        const trafficSpeed = (() => {
          const completionTokens = Number(usageNums.completionTokens)
          const ttft = Number(result.ttftMs)
          // 断流不代表首字没用：首字是真的等到了，只是我们没等它说完。
          // 我们自己这轮 20 万 token 的对话几乎全是「拿到工具调用就断流」，
          // 把这些扔掉等于「长对话」这一档永远没有实测样本——而它正是最该测的那一档。
          // cut / cleanCut 在外层已经算好（同一份证据），这里直接用，别再 shadow 一份
          if (!Number.isFinite(ttft) || ttft <= 0) return null
          // 这条样本是在多大的前缀上量出来的：不记下来，事后就无法回答
          // 「这个站的 30 秒首字是 5 万 token 还是 20 万 token 的」。优先用上游回报的
          // 真实 prompt_tokens，拿不到才退回本地估算（宁可粗，也要有档）
          const promptTokens =
            Number.isFinite(Number(usageNums.promptTokens)) && Number(usageNums.promptTokens) > 0
              ? Number(usageNums.promptTokens)
              : requestTokens
          const cachedTokens = Number.isFinite(Number(usageNums.cachedTokens)) ? Number(usageNums.cachedTokens) : null
          const base = {
            ttftMs: ttft,
            tps: null,
            promptTokens: promptTokens > 0 ? promptTokens : null,
            cachedTokens,
            aborted: cut,
            // 断流里只有「干净断流」是上游交付完毕的：这种样本的解码速度是真的
            clean: cleanCut,
          }
          // 脏断流（话说到一半被掐）解码时间不完整，只能记首字；
          // 干净断流整轮都交付了，解码速度照算
          if ((cut && !cleanCut) || !(completionTokens > 0)) return base
          const decodeMs = Number(latencyMs) - ttft
          return { ...base, tps: decodeMs > 0 ? completionTokens / (decodeMs / 1000) : null }
        })()
        if (process.env.MAPI_DEBUG_SPEED) {
          console.error('[speed-debug]', JSON.stringify({ ttft: result.ttftMs, clientAborted, streamError: result.streamError, completionTokens: usageNums.completionTokens, promptTokens: usageNums.promptTokens, trafficSpeed }))
        }
        await recordCacheSample({
          offerId: candidate.offer.id,
          providerId: candidate.offer.providerId,
          modelKey: candidate.offer.modelKey || candidate.offer.upstreamName || null,
          keyId: keyRecord?.id ?? null,
          promptTokens: usageNums.promptTokens,
          cachedTokens: usageNums.cachedTokens,
          cacheWriteTokens: usageNums.cacheWriteTokens,
          stream: Boolean(result.stream || result.streaming),
          // 分段标记：同一站短间隔重复调用时，第一单往往只有几百 token、缓存还没写进去，
          // 报表固定开销会严重失真。标了 warm 的行在统计里只算上界
          warm: result.warmCacheHint !== false,
          warmHint: result.warmCacheHint === true ? 'recent-warm' : 'no-evidence',
        }).catch((error) => console.warn('[缓存样本] 记录失败：', error))
        await recordUsage({
          keyId: keyRecord?.id ?? '-',
          providerId: candidate.offer.providerId,
          model: candidate.offer.modelKey || candidate.offer.upstreamName,
          inputTokens: usageNums.promptTokens,
          outputTokens: usageNums.completionTokens,
          cachedTokens: usageNums.cachedTokens,
          // 缓存写入是独立计费项（站点按 cache_creation 收，通常是输入价的 1.25 倍）。
          // 上游字段名各家不一，Anthropic 系在 cache_creation_input_tokens，
          // OpenAI 兼容层常放在 prompt_tokens_details.cache_creation_tokens
          cacheCreationTokens: usageNums.cacheWriteTokens,
          latencyMs,
          ttftMs: result.ttftMs,
          // 被用户取消的请求不记错误：token 已经产生（要计花费），但不是站点失败
          ok: clientAborted || !result.streamError,
        })
        bufferTraffic(
          candidate.offer.id,
          !clientAborted && !result.streamError,
          clientAborted ? '客户端已断开' : result.streamError,
          // 只有成功响应才谈得上「空回答/计费虚报」；断流已经算失败了
          result.streamError || !result.realCheck
            ? null
            : checkRealResponse({
                ...result.realCheck,
                requestTokens,
                // 缓存命中要扣掉再判「多算钱」：上报值含缓存部分，不扣会把长上下文
                // 高命中的站全判成虚报
                cachedTokens: usageNums.cachedTokens,
              }),
          // 签名是 (offerId, ok, error, quality, providerId, speed)，顺序不能错：
          // 之前这里只写到 providerId 的位置就断了，trafficSpeed 少了一个实参没传——
          // 于是「真实速度」这一档从上线起就没写进过库（samples 在涨、首字数组永远空），
          // 路由只能用探针的 1k 级数字给 20 万 token 的请求定价。
          candidate.offer.providerId,
          trafficSpeed,
        )
        // 计费核对样本：本地估算的请求 token vs 上游上报的 prompt_tokens。
        // 这是唯一不依赖站点自报数字的独立证据，虚报时两者会明显背离。
        // 只抽样记录（每 N 次一条），避免把 usage 文件撑大
        if (!result.streamError && result.usage?.prompt_tokens) {
          await inv
            .recordBillingSample(candidate.offer.id, {
              providerId: candidate.offer.providerId,
              modelKey: candidate.offer.modelKey || null,
              localTokens: requestTokens,
              reportedPrompt: usageNums.promptTokens,
              reportedCached: usageNums.cachedTokens,
            })
            .catch((error) => console.warn('[计费样本] 记录失败：', error))
        }
        // 免费池的额度必须跟着真实调用扣：以前只有手动填的接口能改 freeQuota，
        // 于是「额度用尽」永远判不出来，网关会一直往一个已经空了的池子里发请求。
        if (pool === 'free') {
          const tokens =
            (Number(result.usage?.prompt_tokens) || 0) + (Number(result.usage?.completion_tokens) || 0)
          await inv.consumeFreeQuota(candidate.offer.id, { tokens, requests: 1 }).catch((error) => {
            // 扣减失败不阻断请求，但必须留痕：额度账不平会让免费池超额发放
            console.warn('[免费池] 额度扣减失败：', error)
          })
        }
        return
      }
      // 客户端断开导致的失败不是站的错，不进失败名单、不计流量
      if (result.clientAborted || clientAbort.signal.aborted) return
      failures.push({
        providerName: candidate.provider.name,
        providerId: candidate.provider.id,
        offerId: candidate.offer.id,
        error: result.error,
        // 非 2xx 但打卡成功（没带上游状态）说明是我们自己拦下的，不是站点故障。
        // 以前日志只有一句「站点: 请求返回 402」，看不出是谁在拦
        gatewayBlocked: result.upstreamStatus == null,
        httpStatus: result.upstreamStatus ?? null,
        ms: Date.now() - attemptStarted,
      })
      bufferTraffic(candidate.offer.id, false, result.error, null, candidate.offer.providerId)
      const scope = classifyFailure(result.error).scope
      if (scope === 'provider') skippedProviders.add(candidate.provider.id)
      if (scope === 'request') {
        requestScopedError = result.error
        break
      }
    } catch (error) {
      if (clientAbort.signal.aborted) return
      failures.push({
        providerName: candidate.provider.name,
        providerId: candidate.provider.id,
        offerId: candidate.offer.id,
        error: error.message || String(error),
        gatewayBlocked: false,
        httpStatus: null,
        ms: Date.now() - attemptStarted,
      })
      bufferTraffic(candidate.offer.id, false, error.message || String(error), null, candidate.offer.providerId)
      const scope = classifyFailure(error.message || String(error)).scope
      if (scope === 'provider') skippedProviders.add(candidate.provider.id)
      if (scope === 'request') {
        requestScopedError = error.message || String(error)
        break
      }
    }
  }

  // 请求本身不成立：换多少家结果都一样，直接把上游原话交回去（400 而不是 502）
  if (requestScopedError) {
    queueRouting({
      model,
      pool,
      keyId: keyRecord?.id ?? null,
      keyName: keyRecord?.name ?? null,
      chosenOfferId: null,
      attempts: failures.length,
      outcome: 'failed',
      failKind: 'request-scoped',
      latencyMs: Date.now() - started,
      candidates: explain(candidates),
      failures,
      note: requestScopedError,
    })
    return fail(400, `请求本身不成立：${requestScopedError}`, 'invalid_request_error')
  }

  queueRouting({
    model,
    pool,
    keyId: keyRecord?.id ?? null,
    keyName: keyRecord?.name ?? null,
    chosenOfferId: null,
    attempts: candidates.length,
    outcome: 'failed',
    failKind: 'all-failed',
    latencyMs: Date.now() - started,
    candidates: explain(candidates),
    failures,
  })
  await recordUsage({
    keyId: keyRecord?.id ?? '-',
    providerId: '-',
    model,
    latencyMs: Date.now() - started,
    ok: false,
  })
  return fail(
    502,
    `所有候选站都失败了：${failures.map((f) => `${f.providerName}: ${f.error}`).join(' | ')}`,
    'upstream_error',
  )
}

/** 按路径/请求头判断客户端说的是哪种方言；OpenAI 路径返回 null。 */
function protocolForPath(pathname, req) {
  if (pathname === '/v1beta' || pathname.startsWith('/v1beta/')) return gemini
  if (pathname === '/v1/messages' || pathname.startsWith('/v1/messages/')) return anthropic
  if (pathname === '/v1/responses' || pathname.startsWith('/v1/responses/')) return responses
  if (pathname === '/v1/models') {
    // Anthropic SDK 查模型列表走 /v1/models 但带 anthropic-version / x-api-key
    return req.headers['anthropic-version'] || req.headers['x-api-key'] ? anthropic : null
  }
  return null
}

/** 错误也要说客户端的方言：OpenAI 一种、Anthropic 一种、Gemini 一种。 */
function sendProtocolError(res, protocol, status, message, type, details) {
  if (res.writableEnded) return
  if (!protocol) return openaiError(res, status, message, type, details)
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(protocol.renderError(status, message, type, details))
}

/** count_tokens 没有上游接口，用网关自己的估算（和选站用的同一套口径）。 */
async function handleCountTokens(req, res, protocol, route = {}) {
  const rawBody = await readBody(req, { maxBytes: MAX_GATEWAY_BODY })
  let request
  try {
    request = await protocol.countTokensRequest(rawBody, route)
  } catch (error) {
    if (error instanceof ProtocolError) {
      return sendProtocolError(res, protocol, error.status, error.message, error.type, error.details)
    }
    throw error
  }
  const tokens = estimateRequestTokens(request.body)
  if (protocol === gemini) return json(res, 200, { totalTokens: tokens })
  return json(res, 200, { input_tokens: tokens })
}

/** /v1/models 与 /v1beta/models 共用的模型清单（含免费池口径）。 */
async function gatewayModelRows(db, isFreeEntry) {
  const scores = scoresFor(db)
  const benchmarks = await bench.readBenchmarks()
  // 与 chat 路径同一份拆分：免费池不过滤忽略模型（口径见 splitGatewayPools）
  const split = splitGatewayPools(db, benchmarks)
  const shape = (m, ownedBy, prefix = '') => ({
    id: `${prefix}${m.id}`,
    object: 'model',
    created: Math.floor(Date.now() / 1000),
    owned_by: ownedBy,
    providers: m.providers,
    healthy: m.healthy,
  })
  if (isFreeEntry) {
    return listPublicModels({ offers: split.free, scores }).map((m) => shape(m, 'manage-api-free'))
  }
  // 付费入口：付费模型 + 带 free/ 前缀的免费模型。
  // 带前缀是有意的——用户在下拉里能看见、能选，且一眼知道走的是免费池。
  const paidModels = listPublicModels({ offers: split.paid, scores })
  const freeModels = listPublicModels({ offers: split.free, scores })
  return [
    ...paidModels.map((m) => shape(m, 'manage-api')),
    ...freeModels.map((m) => shape(m, 'manage-api-free', FREE_PREFIX)),
  ]
}

async function handleProxy(req, res, url) {
  let pathname = url.pathname.replace(/\/+$/, '') || '/'
  // /free/v1/... 是免费池专用入口：整条路径剥掉 /free，剩下的按普通网关处理
  const isFreeEntry = pathname === FREE_BASE_PATH || pathname.startsWith(`${FREE_BASE_PATH}/`)
  if (isFreeEntry) pathname = pathname.slice(FREE_BASE_PATH.length) || '/'

  // 网关热路径用带缓存的读：db.json 已到 1MB，每请求解析一遍要 15ms 左右。
  // 注意：这里返回的对象是共享的，下游只读不改（写操作一律走 mutate）。
  const db = await store.readDbCached()

  const auth = authorizeGateway(req, db, url)
  if (!auth.ok) {
    return sendProtocolError(
      res,
      protocolForPath(pathname, req),
      auth.status,
      auth.message,
      'authentication_error',
    )
  }

  if (pathname === '/v1/models') {
    const rows = await gatewayModelRows(db, isFreeEntry)
    if (protocolForPath(pathname, req) === anthropic) {
      return json(res, 200, anthropic.modelsResponse(rows))
    }
    return json(res, 200, { object: 'list', data: rows })
  }

  // Gemini 的模型列表：Google SDK 初始化时会先 GET 这个
  if (pathname === '/v1beta/models') {
    const rows = await gatewayModelRows(db, isFreeEntry)
    return json(res, 200, gemini.modelsResponse(rows))
  }

  if (pathname === '/v1/chat/completions') {
    return handleChatCompletions(req, res, db, auth.keyRecord, {}, isFreeEntry)
  }

  // ---------------------------------------------------------------- Anthropic
  if (pathname === '/v1/messages') {
    if (req.method !== 'POST') {
      return sendProtocolError(res, anthropic, 405, '/v1/messages 只支持 POST', 'invalid_request_error')
    }
    return handleChatCompletions(
      req,
      res,
      db,
      auth.keyRecord,
      { protocol: anthropic, route: {} },
      isFreeEntry,
    )
  }
  if (pathname === '/v1/messages/count_tokens') {
    if (req.method !== 'POST') {
      return sendProtocolError(
        res,
        anthropic,
        405,
        '/v1/messages/count_tokens 只支持 POST',
        'invalid_request_error',
      )
    }
    return handleCountTokens(req, res, anthropic)
  }

  // ---------------------------------------------------------------- Responses
  if (pathname === '/v1/responses') {
    if (req.method !== 'POST') {
      return sendProtocolError(res, responses, 405, '/v1/responses 只支持 POST', 'invalid_request_error')
    }
    return handleChatCompletions(
      req,
      res,
      db,
      auth.keyRecord,
      // keyId 用于 previous_response_id 的归属校验，必须和 GET/DELETE 用同一把 Key
      { protocol: responses, route: { keyId: auth.keyRecord?.id ?? null } },
      isFreeEntry,
    )
  }
  // 已保存的响应：GET 取回、DELETE 删除。Codex 主要用 POST，这两个是 Responses 规范的一部分。
  const responsesItem = /^\/v1\/responses\/([^/]+)$/.exec(pathname)
  if (responsesItem) {
    let responseId
    try {
      responseId = decodeURIComponent(responsesItem[1])
    } catch {
      return sendProtocolError(res, responses, 400, 'response id 不是合法的 URL 编码', 'invalid_request_error')
    }
    if (req.method === 'GET' || req.method === 'DELETE') {
      const record = await responses.getStoredResponse(responseId)
      // 旧记录没有 keyId（本次升级前保存的），仍然允许读取；新记录按 Key 隔离
      const owned = !record || !record.keyId || !auth.keyRecord?.id || record.keyId === auth.keyRecord.id
      if (!record || !owned) {
        return sendProtocolError(res, responses, 404, `response 不存在或已过期：${responseId}`, 'not_found_error')
      }
      if (req.method === 'GET') return json(res, 200, record.response || record)
      const existed = await responses.deleteStoredResponse(responseId)
      if (!existed) {
        return sendProtocolError(res, responses, 404, `response 不存在：${responseId}`, 'not_found_error')
      }
      return json(res, 200, { id: responseId, object: 'response', deleted: true })
    }
    return sendProtocolError(res, responses, 405, `${pathname} 只支持 GET / DELETE`, 'invalid_request_error')
  }
  if (/^\/v1\/responses\/[^/]+\/cancel$/.test(pathname)) {
    return sendProtocolError(
      res,
      responses,
      404,
      '不支持取消已完成的响应；流式请求直接断开连接即可中止',
      'not_found_error',
    )
  }

  // ------------------------------------------------------------------- Gemini
  // 形态：/v1beta/models/{model}:generateContent | :streamGenerateContent | :countTokens
  const geminiRoute = /^\/v1beta\/models\/(.+):(generateContent|streamGenerateContent|countTokens)$/.exec(
    pathname,
  )
  if (geminiRoute) {
    if (req.method !== 'POST') {
      return sendProtocolError(res, gemini, 405, `${pathname} 只支持 POST`, 'invalid_request_error')
    }
    let model
    try {
      model = decodeURIComponent(geminiRoute[1]).replace(/^models\//, '')
    } catch {
      return sendProtocolError(res, gemini, 400, '模型名不是合法的 URL 编码', 'invalid_request_error')
    }
    const action = geminiRoute[2]
    if (action === 'countTokens') return handleCountTokens(req, res, gemini, { model })
    return handleChatCompletions(
      req,
      res,
      db,
      auth.keyRecord,
      {
        protocol: gemini,
        route: {
          model,
          stream: action === 'streamGenerateContent',
          // streamGenerateContent 默认是 JSON 数组，只有 ?alt=sse 才是 SSE
          mode: url.searchParams.get('alt') === 'sse' ? 'sse' : 'array',
        },
      },
      isFreeEntry,
    )
  }

  return sendProtocolError(
    res,
    protocolForPath(pathname, req),
    404,
    `暂不支持 ${pathname}。可用：/v1/chat/completions、/v1/responses、/v1/messages、/v1beta/models/{model}:generateContent、/v1/models`,
    'invalid_request_error',
  )
}

// ------------------------------------------------------------------ 静态

async function serveStatic(req, res, pathname) {
  const rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '')
  const target = resolve(WEB_DIR, rel)
  // 必须比到「目录 + 分隔符」：startsWith(WEB_DIR) 会把 web-evil/ 这种兄弟目录也放过去
  if (target !== WEB_DIR && !target.startsWith(WEB_DIR + sep)) {
    res.writeHead(403).end('Forbidden')
    return
  }
  try {
    const data = await readFile(target)
    res.writeHead(200, {
      'Content-Type': MIME[extname(target).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
    })
    res.end(data)
  } catch {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('Not Found')
  }
}

// ------------------------------------------------------------------ server

/**
 * 只接受本机回环 Host。
 *
 * 为什么必须查：攻击者可以让自己的域名解析到 127.0.0.1（DNS rebinding），浏览器
 * 就会把发往 evil.com 的请求原样打到本地端口上，服务端看到的是一个完全合法的请求。
 * 校验 Host 是唯一能区分「浏览器在跟本机说话」和「浏览器以为在跟 evil.com 说话」的信号。
 */
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '[::1]', '::1'])

function hostIsLocal(req) {
  const raw = String(req.headers.host || '').trim().toLowerCase()
  if (!raw) return true // HTTP/1.0 无 Host 的本地调试请求，放行
  const name = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.split(':')[0]
  return LOCAL_HOSTS.has(name)
}

export function createAppServer() {
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const pathname = url.pathname

    if (!hostIsLocal(req)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden: 只接受 127.0.0.1 / localhost 访问')
      return
    }

    if (
      pathname === '/v1' ||
      pathname.startsWith('/v1/') ||
      pathname === '/v1beta' ||
      pathname.startsWith('/v1beta/') ||
      pathname === FREE_BASE_PATH ||
      pathname.startsWith(`${FREE_BASE_PATH}/`)
    ) {
      try {
        await handleProxy(req, res, url)
      } catch (error) {
        if (!res.writableEnded) {
          // 协议路径的 500 也要按方言渲染，否则 Anthropic 客户端只会看到一句
          //「unexpected token」而不是真正的错误文本
          sendProtocolError(
            res,
            protocolForPath(pathname, req),
            500,
            error.message || String(error),
            'server_error',
          )
        }
      }
      return
    }

    if (!pathname.startsWith('/api/')) {
      await serveStatic(req, res, pathname)
      return
    }

    // method 必须在 try 外声明：catch 里要用它记日志，写在 try 里会变成 ReferenceError
    const method = req.method === 'HEAD' ? 'GET' : req.method
    try {
      // 变更类请求必须带 JSON 头。表单/纯文本的跨站请求发不出这个头（要预检），
      // 顺带挡掉「任意网页往本地端口 POST 一坨 JSON」的 CSRF 路径。
      if (method !== 'GET' && method !== 'DELETE') {
        const type = String(req.headers['content-type'] || '').toLowerCase()
        if (!type.startsWith('application/json')) {
          throw new HttpError(415, '请求体必须是 application/json')
        }
      }
      for (const r of routes) {
        if (r.method !== method) continue
        const match = r.pattern.exec(pathname)
        if (!match) continue
        const body = method === 'GET' || method === 'DELETE' ? {} : await readBody(req)
        const result = await r.handler({
          body,
          params: match.slice(1),
          query: url.searchParams,
          req,
          res,
        })
        if (res.writableEnded) return
        json(res, 200, result ?? { ok: true })
        return
      }
      json(res, 404, { error: `没有这个接口：${method} ${pathname}` })
    } catch (error) {
      // HttpError 是业务校验失败；带 errno 的是磁盘/文件系统层的故障，得报 500，
      // 否则「db.json 写不进去」会被当成「你参数填错了」。
      const status =
        error instanceof HttpError
          ? error.status
          : error instanceof store.StorageError || IO_ERROR_CODES.has(error?.code)
            ? 500
            : 400
      if (status >= 500) console.error(`[api] ${method} ${pathname} 失败：`, error)
      if (!res.writableEnded) {
        json(res, status, { error: error.message || String(error), ...(error?.extra || {}) })
      }
    }
  })
}
