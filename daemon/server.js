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
import * as fxLib from '../core/fx.js'
import * as inv from '../core/inventory.js'
// 速度样本的保留条数：与 inventory 落盘时用的是同一个常数，别各写一份
import { SPEED_SAMPLE_KEEP } from '../core/speed-profile.js'
// 币种口径的唯一真源：站点价目表的币种由站点声明，不在这里猜
import { declaredPriceCurrency, normalizeCurrency } from '../core/currency.js'
import {
  planCurrencyReconcile,
  applyCurrencyReconcile,
  reconcileCurrencies,
} from '../core/currency-reconcile.js'
import * as pricing from '../core/pricing.js'
import * as bench from '../core/benchmark.js'
import * as providers from '../core/providers.js'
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
import { rankFreePool } from '../core/rank-free.js'
import * as platforms from '../core/platforms/index.js'
import { recordUsage, usageSummary, tokensUsedByKey, readUsage, localMonthStart } from '../core/usage.js'
import { buildLeaderboards, boardWindowSpecs } from '../core/leaderboards.js'
import { PEAK_WINDOWS, PEAK_SCHEDULE_NOTE, peakStateAt, peakClockLabel } from '../core/peak.js'
import { buildMonitorView, markAlertsRead, markAnnouncementsRead, applySnapshot } from '../core/monitor.js'
import { collectProviderSnapshots } from './monitor-runner.js'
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


function costProfilesFor(db) {
  if (Date.now() - profileCache.at < 30 * 1000) return profileCache.map
  const map = new Map()
  const billingSamples = Array.isArray(db.billingSamples) ? db.billingSamples : []
  const probeRows = []
  for (const [offerId, rows] of Object.entries(db.probes || {})) {
    for (const row of Array.isArray(rows) ? rows : []) probeRows.push({ ...row, offerId })
  }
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
      ...p,
      hasAdminToken: Boolean(p.adminToken),
      adminTokenTail: p.adminTokenTail ?? null,
      paused: Boolean(p.paused),
      // 令牌可用性：'ok' / 'invalid' / null（还没验过）
      tokenStatus: p.tokenStatus ?? null,
      tokenStatusAt: p.tokenStatusAt ?? null,
      quotaRemaining: typeof p.quotaRemaining === 'number' ? p.quotaRemaining : null,
      currency: p.currency || 'CNY',
      // 生效中的价目表币种（可能是用户声明，也可能是启动时按数据推断的；见 core/currency-reconcile.js）。
      // 和钱包币种 currency 是两件事
      priceCurrency: p.priceCurrency || null,
      // 只有用户显式设过才有值；null 表示「还没定，靠自动推断」
      priceCurrencyDeclared: declaredPriceCurrency(p),
      priceCurrencySource: p.priceCurrencySource || null,
      quotaUpdatedAt: p.quotaUpdatedAt ?? null,
      // 登录态：令牌从哪来、什么时候过期、401 时能靠什么续
      adminTokenSource: p.adminTokenSource ?? null,
      adminUserId: p.adminUserId ?? null,
      adminTokenExpiresAt: p.adminTokenExpiresAt ?? null,
      tokenRenewedAt: p.tokenRenewedAt ?? null,
      tokenRenewMethod: p.tokenRenewMethod ?? null,
      tokenRenewError: p.tokenRenewError ?? null,
      // 'refresh'（sub2api 刷新令牌）/ 'login'（账号密码）/ null（不可自动续期）
      renewable: renewModeOf(p),
      // 免费池里这个站有哪几个模型（卡片上标「免费 N」）
      freeModels: freeOffers
        .filter((o) => o.providerId === p.id)
        .map((o) => o.upstreamName || o.modelKey || '')
        .filter(Boolean),
    }))
    // 密文也不该下发给浏览器：界面只需要「有没有」和尾号
    .map((view) => {
      delete view.adminToken
      delete view.loginCred
      delete view.refreshTokenEnc
      return view
    })
}

/** 这个站的令牌能不能自动续、靠什么续。界面与「立即续期」按钮共用这一个口径。 */
function renewModeOf(p) {
  if (!p) return null
  if (!['login', 'session'].includes(p.adminTokenSource)) return null
  if (p.kind === 'sub2api' && p.refreshTokenEnc) return 'refresh'
  if (p.adminTokenSource === 'login' && p.loginCred) return 'login'
  return null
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
  const liveOffers = panelIgnored && panelIgnored.size
    ? routeable.filter((offer) => !panelIgnored.has(inv.normalizeModelKey(offer.modelKey || offer.upstreamName || '')))
    : routeable
  // 免费池不过滤「忽略模型」：忽略通常是为了在付费比价里藏掉碍事的模型，
  // 而免费额度是另一回事，一起藏会让免费池少掉本来能用的供给。
  // 暂停站点/下线模型仍照滤（见 routeableOffers 的注释）
  const freePoolSource = inv.routeableOffers(db, { ignoreModels: false })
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
    credentials: db.credentials.map((c) => ({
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
    })),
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
    // 令牌刚恢复可用：顺手跑一轮该站采集（余额 / 公告 / 分组倍率），
    // 不用等 30 分钟调度——用户看到登录成功时，数据也应该跟着回来。
    // 后台任务不阻断登录结果，但失败要留痕，不能静默
    collectProviderSnapshots({ providerId: ctx.params[0] }).catch((error) => {
      console.error('[登录后采集] 失败：', error)
    })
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
    // 站点要人机验证：不是失败，而是「换条路」——让用户把浏览器里的登录响应导入进来
    if (error?.code === 'BROWSER_LOGIN_REQUIRED') {
      throw new HttpError(409, error.message, { needSessionImport: true })
    }
    throw error
  }
})

/**
 * 导入登录响应：站点开了人机验证时，用户自己在浏览器里过验证码，
 * 把登录接口返回的 access_token / refresh_token 贴进来。
 * 本工具只接管令牌与后续续期，不做任何验证码绕过。
 */
route('POST', /^\/api\/providers\/([\w-]+)\/session-import$/, async (ctx) => {
  const body = ctx.body || {}
  const input = body.session ?? body // 允许直接贴文本，也允许 {session:{...}}
  if (input === undefined || input === null || input === '') {
    throw new HttpError(400, '请把站点登录接口返回的内容贴进来（access_token / refresh_token）')
  }
  const result = await inv.importProviderSession(ctx.params[0], input)
  invalidatePricing(ctx.params[0])
  collectProviderSnapshots({ providerId: ctx.params[0] }).catch((error) => {
    console.error('[导入登录态后采集] 失败：', error)
  })
  return { ...(await buildState()), sessionImport: result }
})

/** 手动触发一次续期（站点卡上的「立即续期」），走与 401 自动续期完全相同的路径。 */
route('POST', /^\/api\/providers\/([\w-]+)\/renew$/, async (ctx) => {
  const result = await inv.autoRelogin(ctx.params[0])
  if (!result.ok) throw new HttpError(400, result.reason || '续期失败')
  invalidatePricing(ctx.params[0])
  collectProviderSnapshots({ providerId: ctx.params[0] }).catch((error) => {
    console.error('[续期后采集] 失败：', error)
  })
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
  return state
})

/** 带令牌识别站点系别：填令牌后前端自动触发（匿名探测不出的站带令牌再探）。 */
route('POST', /^\/api\/providers\/([\w-]+)\/detect-kind$/, async (ctx) => {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === ctx.params[0])
  if (!provider) throw new HttpError(404, '站点不存在')
  // 带令牌识别：部分站的系别特征接口要求登录（匿名 401/403），
  // 优先 adminToken，其次第一把可用的 API Key
  const adminToken = await inv.revealAdminToken(provider.id)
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
async function adoptFreeOffersFromPricing(provider, credentials = []) {
  try {
    const { pricing } = await loadProviderPricing(provider.id, { fresh: false })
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
        return { credential, models: result.models }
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
  const keyGroups = [...new Set(creds.map((c) => String(c.group || '').trim()).filter(Boolean))]
  if (!keyGroups.length) return { providerId: provider.id, keyGroups, groups: [], error: null }

  const offers = db.offers.filter((o) => o.providerId === provider.id)
  const offerKeys = new Set(offers.map((o) => inv.normalizeModelKey(o.modelKey || o.upstreamName || '')))
  // 判断「这个模型有没有谷价档」要看基准价里配没配谷价（基准价在 benchmarks.json，不在 db.json）
  const benchmarks = await bench.readBenchmarks()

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
  for (const name of keyGroups) {
    const key = norm(name)
    const rate = pricing?.groups?.find((g) => norm(g.name) === key)?.rate ?? null
    const mul = Number.isFinite(rate) && rate > 0 ? rate : 1
    const rows = (pricing?.byGroup || []).filter((m) => m.group && norm(m.group) === key)
    const manual = manualAll
    const models = []
    const seenKeys = new Set()
    const pushModel = (modelName, modelKey, inBase, outBase) => {
      const offer = offerByKey.get(modelKey) || null
      const manualEntry = manual[modelKey] || null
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
      const inPrice = manualIn ?? (Number.isFinite(offer?.inPrice) ? offer.inPrice : round(inBase === null ? null : inBase * mul))
      const outPrice =
        manualOut ?? (Number.isFinite(offer?.outPrice) ? offer.outPrice : round(outBase === null ? null : outBase * mul))
      models.push({
        model: modelName,
        modelKey,
        inBase,
        outBase,
        inPrice,
        outPrice,
        // 这个模型本身有没有谷价档：基准价里配了 offPeak 才有，没配就是单档价
        offPeak,
        // 谷价：手填优先，其次是 offer 上已经折出来的那档；都没填时前端显示「自动」
        offIn: Number.isFinite(manualEntry?.offIn) ? manualEntry.offIn : (offer?.offPeakInPrice ?? null),
        offOut: Number.isFinite(manualEntry?.offOut) ? manualEntry.offOut : (offer?.offPeakOutPrice ?? null),
        hasOffer: Boolean(offer),
        offerId: offer?.id || null,
        ignored: ignoredKeys.has(modelKey),
        manual: Boolean(manualEntry),
        editedAt: manualEntry?.editedAt || null,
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
      )
    }
    // 站点这次没返回、但用户手填过价的模型也要列出来（按手填时记住的分组归位），否则填完就消失
    for (const [modelKey, entry] of Object.entries(manual)) {
      if (seenKeys.has(modelKey)) continue
      if (entry.group && norm(entry.group) !== key) continue
      pushModel(entry.model || modelKey, modelKey, null, null)
    }
    groups.push({ group: name, rate: Number.isFinite(rate) ? rate : null, models })
  }
  // 站点没给这个分组的模型清单时，至少把「已经接进来的模型」列出来，
  // 否则这个分组永远是一张空白（用户看到的正是「站点没有返回这个分组的模型」）。
  for (const g of groups) {
    if (g.models.length) continue
    const key = norm(g.group)
    for (const offer of offers) {
      if (norm(offer.group || '') !== key) continue
      const modelKey = inv.normalizeModelKey(offer.modelKey || offer.upstreamName || '')
      const manualEntry = manualAll[modelKey] || null
      g.models.push({
        model: offer.upstreamName || offer.modelKey || modelKey,
        modelKey,
        inBase: Number.isFinite(offer.siteBaseIn) ? offer.siteBaseIn : null,
        outBase: Number.isFinite(offer.siteBaseOut) ? offer.siteBaseOut : null,
        inPrice: manualEntry?.in ?? (Number.isFinite(offer.inPrice) ? offer.inPrice : null),
        outPrice: manualEntry?.out ?? (Number.isFinite(offer.outPrice) ? offer.outPrice : null),
        offPeak: offer.peakBasis === 'offpeak' || Number.isFinite(offer.offPeakIn) || Number.isFinite(offer.offPeakOut),
        offIn: manualEntry?.offIn ?? (Number.isFinite(offer.offPeakIn) ? offer.offPeakIn : null),
        offOut: manualEntry?.offOut ?? (Number.isFinite(offer.offPeakOut) ? offer.offPeakOut : null),
        hasOffer: true,
        offerId: offer.id,
        ignored: ignoredKeys.has(modelKey),
        manual: Boolean(manualEntry),
        editedAt: manualEntry?.editedAt || null,
        fromOffer: true,
      })
    }
    g.models.sort((a, b) => String(a.model).localeCompare(String(b.model)))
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
  return { providerId: provider.id, keyGroups, groups, error, source: pricing?.source || null }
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
    }
    return { offerId: offer?.id || null }
  })

  const state = await buildState()
  return { ...state, priceListEdit: { providerId, group, model: body.model || modelKey, offerId: changedOffer.offerId } }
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
    keys: { existing: 0, matched: 0, imported: 0, importedKeys: [] },
    models: { fetched: 0, added: 0, pruned: 0, perKey: [] },
    balance: null,
    changes: { offersPriced: 0, offersUnpriced: 0, groups: 0 },
    // 峰谷识别结果：站点标价是峰价还是谷价，按基准价原价比对得出
    peak: { offpeak: [], peak: 0, none: 0, checked: 0 },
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
    const owner = [...secretOf.entries()].find(([, secret]) =>
      providers.matchTokenBySecret([item], secret),
    )
    if (owner) {
      const credentialId = owner[0]
      const credential = existing.find((c) => c.id === credentialId)
      const patch = { tokenName: item.name || null, tokenRate: item.rate ?? null }
      // 分组只补「还没定」的：手选的商务事实不覆盖，留空才写自动识别结果
      if (item.group && !credential?.group) {
        patch.group = item.group
        patch.groupSource = 'auto'
      }
      await inv.updateCredential(credentialId, patch)
      report.keys.matched += 1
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
      try {
        const result = await providers.listModels({
          baseUrl: inv.apiBaseOf(provider),
          apiKey,
          timeoutMs: syncTimeoutMs,
        })
        return { credential, models: result.models }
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
  }

  // ---- 4b. 免费模型：价目表里「原价 0」的模型常常不在 /v1/models 里
  // （中转站对这一组返回空列表是常态），按价目表把它们认领成免费供给，
  // 顺带把该组里已经消失的旧免费行标下线
  const freeAdopted = await adoptFreeOffersFromPricing(provider, credentials)
  report.models.freeAdopted = freeAdopted
  for (const entry of freeAdopted?.groups || []) {
    report.notes.push(
      `免费模型：${entry.group} 认领 ${entry.models.length} 个（新增 ${entry.added}、下线 ${entry.delisted}）`,
    )
  }
  if (freeAdopted?.error) report.errors.push(`免费模型：${freeAdopted.error}`)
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
  let pricing = { groups: [], source: null }
  let match = () => null
  let byGroupModel = new Map()
  let benchTable = {}
  try {
    const loaded = await loadProviderPricing(provider.id, { fresh: true })
    pricing = loaded.pricing
    match = loaded.match
    byGroupModel = loaded.byGroupModel
    benchTable = loaded.benchTable
  } catch (error) {
    // 站上没有 channels/广场接口时这是常态：/api/pricing 已经给了分组倍率，
    // 缺的只是「每个模型的单价」，不该在报告里当成失败吓用户一跳
    const where = ratioTable?.ok ? report.notes : report.errors
    where.push(`价格表：${error.message || error}`)
    benchTable = await bench.readBenchmarks()
  }
  const rateOfGroup = new Map(pricing.groups.map((g) => [inv.normalizeGroup(g.name), g.rate]))
  for (const group of ratioTable?.groups || []) {
    const key = inv.normalizeGroup(group.name)
    if (!rateOfGroup.has(key)) rateOfGroup.set(key, group.rate)
  }

  const rows = []
  for (const credential of credentials) {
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
    })
  }

  await store.mutate((d) => {
    const migrated = { moved: 0 }
    for (const row of rows) {
      if (!row.matched) continue
      // 手选过分组的 Key：分组归属与倍率都不动（用户买的那一档是商务事实）
      if (row.pinned) continue
      // 分组只认 Key：先把这把 Key 的行迁到它当前的分组，再落价
      migrated.moved += inv.rekeyCredentialOffers(d, row.credentialId, row.group).moved
      for (const offer of d.offers) {
        if (offer.providerId !== provider.id) continue
        if (offer.credentialId !== row.credentialId) continue
        const applied = applyPricingRow(offer, {
          match,
          group: row.group,
          rate: row.rate,
          byGroupModel,
          benchTable,
          currency: declaredPriceCurrency(provider),
          requireHit: false,
          groups: pricing.groups || [],
        })
        if (applied.via === 'skip') row.unpriced += 1
        else row.updated += 1
      }
    }
    // 峰谷识别汇总：谁「按谷价挂」要能一眼看出来，否则用户只看到价格悄悄变了
    const seenPeak = new Map()
    for (const offer of d.offers) {
      if (offer.providerId !== provider.id || !offer.peakBasis) continue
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
    for (const o of peakList) {
      if (o.peakBasis !== 'none' || o.peakBasisSource === 'manual') continue
      if (o.peakBasisEvidence === 'per-call') continue
      const benchKey = o.benchmarkKey || o.modelKey || o.upstreamName
      const bench = benchKey ? benchTable[benchKey] : null
      const benchHasOffPeak =
        Boolean(bench) && Number.isFinite(bench.offPeakIn) && Number.isFinite(bench.offPeakOut)
      const hasSiteBase = Number.isFinite(o.siteBaseIn) && Number.isFinite(o.siteBaseOut)
      if (!bench) {
        priceGaps.push({ offerId: o.id, model: o.modelKey || o.upstreamName || '', group: o.group || '' })
        continue
      }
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
    applyCurrencyReconcile(d, planCurrencyReconcile(d, benchTable, fxOfSettings(d)))
  })
  report.changes.offersPriced = rows.reduce((n, r) => n + r.updated, 0)
  report.changes.offersUnpriced = rows.reduce((n, r) => n + r.unpriced, 0)
  report.changes.groups = rows.filter((r) => r.matched).length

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
    priceSource: pricing?.source || ratioTable?.source || null,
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

async function loadProviderPricing(providerId, { fresh = false } = {}) {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new HttpError(404, '站点不存在')

  const cached = pricingCache.get(providerId)
  if (!fresh && cached) {
    const ttl = cached.error ? PRICING_FAIL_TTL_MS : PRICING_TTL_MS
    if (Date.now() - cached.at < ttl) {
      if (cached.error) throw new HttpError(502, cached.error)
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
      })
      pricingCache.set(providerId, { at: Date.now(), data: pricing })
    } catch (error) {
      const message = error.message || String(error)
      pricingCache.set(providerId, { at: Date.now(), error: message })
      // 令牌失效：登录过的站先自动重登一次（冷却 10 分钟），成功就用新令牌
      // 重取一次；手动令牌/重登失败才标红到站点卡
      if (/HTTP (401|403)/.test(message)) {
        const relogin = await inv.autoRelogin(provider.id)
        if (relogin.ok) {
          invalidatePricing(provider.id)
          const retried = await providers.fetchProviderPricing({
            baseUrl: inv.apiBaseOf(provider),
            adminToken: relogin.token,
          })
          pricingCache.set(providerId, { at: Date.now(), data: retried })
          pricing = retried
        } else {
          await inv.setTokenStatus(provider.id, { ok: false, message }).catch(() => {})
          throw new HttpError(502, `${message}（${relogin.reason}）`)
        }
      } else {
        throw new HttpError(502, message)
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
    byGroupModel.set(`${model.group}::${inv.normalizeModelKey(model.name)}`, model)
  }

  const offers = db.offers.filter((o) => o.providerId === provider.id)
  const match = (offer, group) =>
    (group && byGroupModel.get(`${group}::${offer.modelKey}`)) ||
    byModel.get(offer.modelKey) ||
    byModel.get(inv.normalizeModelKey(offer.upstreamName)) ||
    null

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
  const { credential, credentials, pricing, offers, match, byGroupModel } = await loadProviderPricing(
    ctx.params[0],
    { fresh },
  )
  // 分组是「这把 Key」的属性：从哪一行点进来的，就显示哪一把的当前分组。
  const active = credentials.find((c) => c.id === credentialId) || credential
  const current = active?.group || ''

  // 广场能给出「哪个分组有哪些模型」，就按分组严格数；只有渠道数据时只能全站数，
  // 每个分组都会显示成同一个数——那就没意义了，所以优先用严格口径。
  const strict = byGroupModel.size > 0
  const coveredIn = (groupName) =>
    strict
      ? offers.filter((offer) => byGroupModel.has(`${groupName}::${offer.modelKey}`)).length
      : offers.filter((offer) => match(offer, groupName)).length

  const groups = pricing.groups
    .map((g) => ({
      name: g.name,
      rate: g.rate,
      modelCount: coveredIn(g.name),
      isCurrent: g.name === current,
    }))
    // 能覆盖模型的排前面，其次是倍率低的
    .sort((a, b) => {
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
function applyPricingRow(offer, { match, group, rate, byGroupModel, benchTable, currency, requireHit = true, groups = [] }) {
  const key = offer.benchmarkKey || offer.modelKey || offer.upstreamName
  const hit = match(offer, group)
  if (!hit && requireHit) return { unmatched: true }
  // 分组自带的峰谷声明：站点要是明确说了「这个分组不按峰谷计费」，
  // 就不该再拿基准价的谷价去猜（Fox 这类站就是这样被算高一倍的）
  const groupMeta = (groups || []).find((g) => inv.normalizeGroup(g.name) === inv.normalizeGroup(group)) || null
  const via = inv.applySitePricing(offer, {
    exact: byGroupModel.get(`${group}::${offer.modelKey}`) || null,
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
  })
  // 必须归一化：站点令牌列表里的分组名常带尾随空格，直接写进去会和
  // syncOffers 里归一化过的去重键永远对不上，每同步一轮多插一整套行
  if (group) offer.group = inv.normalizeGroup(group)
  offer.updatedAt = new Date().toISOString()
  return { via, key }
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
    const rate = typeof hit.rate === 'number' ? hit.rate : (rateOfGroup.get(inv.normalizeGroup(group)) ?? null)
    results.push({
      credentialId: credential.id,
      label: credential.label,
      matched: true,
      priceable: true,
      group,
      tokenName: hit.name || '',
      rate,
      // 手选过的 Key 后台识别不覆盖，但倍率仍按后台分组落价（分组归属不动）
      pinned: manualPinned,
      updated: 0,
    })
  }

  let dedupe = { merged: [], droppedCount: 0 }
  let detectMigrated = 0
  // 按每把 Key 自己的分组落倍率。只动属于该 Key 的行，互不干扰。
  // 落价三分支（免费优先 / 倍率模式 / 广场价×倍率）与 apply-group 共用
  // inv.applySitePricing——两处此前各写一遍，细节已经漂移过一次
  await store.mutate((d) => {
    const migrate = { moved: 0 }
    for (const row of results) {
      if (!row.priceable) continue
      // 手选过分组的 Key：分组归属与倍率都不动（用户买的那一档是商务事实），
      // 只在结果里报告后台识别到的分组供参考
      if (row.pinned) continue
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

route('POST', /^\/api\/providers\/([\w-]+)\/balance$/, async (ctx) => {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === ctx.params[0])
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
        return { ...(await buildState()), balance: retried }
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
  const probeRows = []
  for (const [offerId, rows] of Object.entries(db.probes || {})) {
    for (const row of Array.isArray(rows) ? rows : []) probeRows.push({ ...row, offerId })
  }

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
  const pricing = await providers.fetchProviderPricing({ baseUrl: inv.apiBaseOf(provider), adminToken })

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
      const pricing = await providers.fetchProviderPricing({ baseUrl: inv.apiBaseOf(provider), adminToken })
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
  if (!trafficTimer) {
    trafficTimer = setTimeout(() => {
      trafficTimer = null
      flushTraffic().catch(() => {})
    }, 5000)
  }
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

function authorizeGateway(req, db) {
  const gateway = db.settings.gateway
  if (!Array.isArray(gateway?.keys)) return { ok: false, status: 503, message: '网关尚未初始化' }
  if (!gateway.enabled) return { ok: false, status: 503, message: '网关已在设置中关闭' }
  const header = String(req.headers.authorization || '')
  const token = header.replace(/^Bearer\s+/i, '').trim()
  if (!token) return { ok: false, status: 401, message: '缺少 API Key，请在 Authorization 头里带上 Bearer <网关 Key>' }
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
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', ...headers })
    res.end(JSON.stringify(payload))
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
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      ...headers,
    })
    committed = true
    ttftMs = Date.now() - startedAt
  }

  const push = async (chunk) => {
    // 客户端已经断开时 res.write 会静默失败，drain 也不会再来——直接抛，让上层收尾
    if (res.destroyed || res.writableEnded) throw new Error('客户端已断开')
    if (!res.write(chunk)) await once(res, 'drain')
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

  const flushHeld = async () => {
    commit()
    while (held.length) await push(held.shift())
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

        // 只带 usage 的收尾 chunk，客户端没要求就别塞给它
        const usageOnly =
          parsed && Array.isArray(parsed.choices) && parsed.choices.length === 0 && parsed.usage
        if (usageOnly && !clientWantsUsage) continue

        if (!chunkIsContent(parsed, payloadText)) {
          held.push(raw)
          heldBytes += raw.length
          if (heldBytes > HELD_LIMIT) await flushHeld()
          continue
        }
        await flushHeld()
        await push(raw)
      }

      // 非标准上游可能不用 \n\n 分隔，攒太多就整块放行
      if (buffer.length > 8192) {
        await flushHeld()
        await push(buffer)
        buffer = ''
      }
    }

    if (buffer) {
      await flushHeld()
      await push(buffer)
    }

    if (!committed) {
      cleanup()
      return { committed: false, error: '上游没有返回任何内容', upstreamStatus }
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

async function handleChatCompletions(req, res, db, keyRecord, isFreeEntry = false) {
  const body = await readBody(req, { maxBytes: MAX_GATEWAY_BODY })
  // 客户端关闭连接时立刻取消上游请求：否则上游会继续生成，白烧额度还占着连接。
  // res 随请求销毁，监听器跟着回收，不需要手动摘。
  const clientAbort = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) clientAbort.abort()
  })
  const rawModel = body?.model
  if (!rawModel) return openaiError(res, 400, '请求体缺少 model 字段')
  // 两条路都能进免费池：入口路径（/free/v1）或模型名带 free/ 前缀。
  // 前缀必须在这里判——body 是在这个函数里才读出来的，调用方看不到 model。
  const parsed = resolvePool({ pathname: '', model: rawModel })
  const model = parsed.model
  const isFree = isFreeEntry || parsed.isFree

  // 月度 token 上限（可选，Key 上配置）。「本月」按用户本地时区归属——
  // 用 UTC 月的话，东八区月底最后 8 小时的用量会算进下个月的额度
  if (keyRecord?.monthlyTokenLimit) {
    const monthStart = localMonthStart()
    const used = await tokensUsedByKey(keyRecord.id, monthStart)
    if (used >= keyRecord.monthlyTokenLimit) {
      return openaiError(
        res,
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
  const split = splitOffers(inv.routeableOffers(db), benchmarks)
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
        return openaiError(
          res,
          402,
          `免费池里的 ${model} 现在都用不了：${reasons}${tail}。可去「免费」页补额度或换模型`,
          'free_pool_exhausted',
        )
      }
      const available = listPublicModels({ offers: split.free, scores }).map((m) => m.id)
      const report = blockedModelReport(db, model)
      const hint = blockedModelHint(model, report)
      return openaiError(
        res,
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
    return openaiError(
      res,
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
      const result = await forwardToUpstream({
        candidate,
        body,
        res,
        attemptIndex: index,
        pool,
        clientSignal: clientAbort.signal,
        requestTokens,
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
    return openaiError(res, 400, `请求本身不成立：${requestScopedError}`, 'invalid_request_error')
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
  return openaiError(
    res,
    502,
    `所有候选站都失败了：${failures.map((f) => `${f.providerName}: ${f.error}`).join(' | ')}`,
    'upstream_error',
  )
}

async function handleProxy(req, res, url) {
  let pathname = url.pathname.replace(/\/+$/, '') || '/'
  // /free/v1/... 是免费池专用入口：整条路径剥掉 /free，剩下的按普通网关处理
  const isFreeEntry = pathname === FREE_BASE_PATH || pathname.startsWith(`${FREE_BASE_PATH}/`)
  if (isFreeEntry) pathname = pathname.slice(FREE_BASE_PATH.length) || '/'

  // 网关热路径用带缓存的读：db.json 已到 1MB，每请求解析一遍要 15ms 左右。
  // 注意：这里返回的对象是共享的，下游只读不改（写操作一律走 mutate）。
  const db = await store.readDbCached()

  const auth = authorizeGateway(req, db)
  if (!auth.ok) return openaiError(res, auth.status, auth.message, 'authentication_error')

  if (pathname === '/v1/models') {
    const scores = scoresFor(db)
    const benchmarks = await bench.readBenchmarks()
    const split = splitOffers(inv.routeableOffers(db), benchmarks)
    const shape = (m, ownedBy, prefix = '') => ({
      id: `${prefix}${m.id}`,
      object: 'model',
      created: Math.floor(Date.now() / 1000),
      owned_by: ownedBy,
      providers: m.providers,
      healthy: m.healthy,
    })

    if (isFreeEntry) {
      const models = listPublicModels({ offers: split.free, scores })
      return json(res, 200, {
        object: 'list',
        data: models.map((m) => shape(m, 'manage-api-free')),
      })
    }

    // 付费入口：付费模型 + 带 free/ 前缀的免费模型。
    // 带前缀是有意的——用户在下拉里能看见、能选，且一眼知道走的是免费池。
    const paidModels = listPublicModels({ offers: split.paid, scores })
    const freeModels = listPublicModels({ offers: split.free, scores })
    return json(res, 200, {
      object: 'list',
      data: [
        ...paidModels.map((m) => shape(m, 'manage-api')),
        ...freeModels.map((m) => shape(m, 'manage-api-free', FREE_PREFIX)),
      ],
    })
  }

  if (pathname === '/v1/chat/completions') {
    return handleChatCompletions(req, res, db, auth.keyRecord, isFreeEntry)
  }

  return openaiError(res, 404, `暂不支持 ${pathname}，目前只代理 /v1/chat/completions 与 /v1/models`)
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
      pathname === FREE_BASE_PATH ||
      pathname.startsWith(`${FREE_BASE_PATH}/`)
    ) {
      try {
        await handleProxy(req, res, url)
      } catch (error) {
        if (!res.writableEnded) openaiError(res, 500, error.message || String(error), 'server_error')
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
