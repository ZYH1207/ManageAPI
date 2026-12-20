/**
 * 本地 daemon：HTTP API + 静态页。
 * 只绑 127.0.0.1，不做鉴权（个人本机工具）；DSH 插件壳将来直接复用这些接口。
 */
import { createServer } from 'node:http'
import { once } from 'node:events'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join, extname, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'

import * as store from '../core/store/store.js'
import { appendAudit, auditEntryFromRequest, readAudit, pruneAudit, AUDIT_KEEP_DAYS } from '../core/store/audit.js'
import { recordAttempt, metricsSnapshot } from '../core/store/metrics.js'
import * as circuit from '../core/gateway/circuit-breaker.js'
import * as fxLib from '../core/pricing/fx.js'
import * as inv from '../core/model/inventory.js'
import * as browserSync from '../core/browser/browser-sync.js'
import { probeLongTerm, probeLongTermInBackground } from '../core/browser/longterm-probe.js'
import { runRenewChain } from '../core/browser/renew-chain.js'
import { captureLoginAuto, captureStatus } from '../core/browser/capture-login.js'
import { runBrowserLogin, cancelBrowserLogin, isBrowserLoginActive } from '../core/browser/browser-login.js'
import { clearBrowserProfile } from '../core/browser/chrome-cdp.js'
import { reapOurChrome } from '../core/browser/chrome-reaper.js'
import * as pricing from '../core/pricing/pricing.js'
import { withGroupRateFallbacks, guessGroupRate } from '../core/pricing/group-ratio.js'
import * as bench from '../core/probe/benchmark.js'
import { ensureFx } from '../core/pricing/fx.js'
import { syncReferenceBenchmarks } from '../core/pricing/reference-sync.js'
import { buildCalibration } from '../core/pricing/price-calibrate.js'
import { deriveLedgerPricing } from '../core/pricing/ledger-derived.js'
import { baseBasisOf } from '../core/pricing/peak-basis.js'
import { slotAt } from '../core/pricing/peak-slot.js'
import { upstreamDigest, digestSuffix } from '../core/fault/upstream-digest.js'
import { resolveFlashVersion, summarizeFlashVersion, normalizeFlashVersion } from '../core/pricing/flash-version.js'
import * as providers from '../core/model/providers.js'
import { scoreOffers, isRoutable, longTermScores } from '../core/model/score.js'
import { displayNamesOf, collectVisionModels, collectModelFacts, shapeModelEntry, sanitizeModelOverrides, modelMetaFor } from '../core/model/models-meta.js'
import {
  classifyFailure,
  trafficDelta,
  isLocalDefect,
  looksLikeLocalNetworkOutage,
  gatewayFailureAction,
} from '../core/fault/failure.js'
import { checkRealResponse, estimateRequestTokens } from '../core/fault/quality-signals.js'
import {
  protocolForPath,
  upstreamPath,
  createStreamInspector,
  extractNonStream,
  usageNumbers,
  isTerminalChunk,
  rewriteAppendedChunk,
  dataLineKind,
  malformedFrameError,
  truncatedFrameError,
  validateGatewayRequest,
} from '../core/gateway/wire.js'
// Anthropic Messages 适配：客户端说 Anthropic，上游基本只会 Chat，出入口各翻一次。
// 只在这一层翻译，路由 / 评分 / 计费 / 空回合守卫全部照旧吃 Chat 形状
import { anthropicToChat, attachAnthropicSink, anthropicErrorBody } from '../core/gateway/anthropic-wire.js'
// Anthropic Messages 原生协议纯透传：/v1/messages → 原生 /messages 上游，请求形体/响应字节不改，
// 只旁路读 usage 记账（以前这一格走「翻成 Chat 再翻回 Anthropic」的两次翻译）
import {
  ANTHROPIC_MESSAGES_PATH,
  buildAnthropicUpstreamBody,
  createAnthropicUsageCollector,
} from '../core/gateway/anthropic-passthrough.js'
// Gemini 原生协议纯透传：入口 /v1beta/models/{model}:action → 上游协议为 gemini 的站，
// 请求体与响应字节一字不改，只旁路解析 usageMetadata 记账（不做方言翻译）
import { searchDeclaredInRequest, geminiPayloadSearched, anthropicPayloadSearched } from '../core/gateway/web-search.js'
import { requestHasImage, isLongRequest } from '../core/gateway/capability-signals.js'
import {
  parseGeminiModelPath,
  geminiUpstreamUrl,
  geminiUsageToChat,
  createGeminiUsageCollector,
  geminiErrorPayload,
  geminiModelsResponse,
  estimateGeminiTokens,
} from '../core/gateway/gemini-passthrough.js'
import {
  anthropicMessageToChat, anthropicUpstreamToChatStream, chatToAnthropicRequest,
  looksLikeAnthropicMessage,
} from '../core/gateway/anthropic-upstream.js'
// 原生 Responses 上游：客户端是 chat、站只认 /responses 时在出入口各翻一次
import {
  chatToResponsesRequest, looksLikeResponsesOutput, responsesMessageToChat, responsesUpstreamToChatStream,
} from '../core/gateway/responses-upstream.js'
import {
  forgetUpstreamProtocol, learnUpstreamProtocol, resolveUpstreamProtocol,
  shouldLearnNativeAnthropic, upstreamPathFor,
} from '../core/gateway/upstream-protocol.js'
import { detailRows, detailRow, sumBuckets, facetOptions } from '../core/ledger/usage-detail.js'
import { checkDetailHealth } from './detail-health.js'
import { createIngestDeduper, ingestSignature, resolveDedupeHours } from './ingest-dedupe.js'
import { sanitizeCachedTokens } from '../core/ledger/cache-sanity.js'
import {
  selectCandidates,
  listPublicModels,
  explain,
  admissionFailure,
  admissionOf,
  admissionTags,
  isTooSlow,
  candidateChain,
  applyPinnedChoice,
} from '../core/gateway/router.js'
import { snapTtftMs, ttftTierTable, describeTtftLimit } from '../core/probe/latency.js'
import { pauseStatus, normalizeWindows, isTime, MAX_WINDOWS } from '../core/gateway/schedule.js'
import {
  DECISION_MODES,
  decisionModeTable,
  describeDecisionMode,
  normalizeDecisionMode,
} from '../core/gateway/decision-mode.js'
// 锁定失败后转移：手动勾选那条挂了之后还剩谁、按什么排。
// 只管勾选的请求，没勾选的一律不受影响——语义边界写在模块头注释里
import {
  LOCK_FAILOVER_MODES,
  applyLockFailover,
  describeLockFailover,
  lockFailoverTable,
  normalizeLockFailover,
} from '../core/gateway/lock-failover.js'
import {
  pickAutoRoute,
  normalizeAutoRoute,
  applyAutoRoutePick,
  enableAutoRoute,
  disableAutoRoute,
  autoThinkIntent,
  isAutoThinkModel,
  AUTO_ROUTE_CLIENT_SWITCH,
  AUTO_THINK_MODEL,
  recordAffinity,
  readConversation,
} from '../core/gateway/auto-route.js'
import {
  ALL_BUSY_OPTIONS,
  CONTEXT_OPTIONS,
  EFFORT_LEVEL_OPTIONS,
  EFFORT_OPTIONS,
  FIRST_TOKEN_OPTIONS,
  GROUP_ALGOS,
  MODEL_LIST_OPTIONS,
  SESSION_KEEP_OPTIONS,
  activeGroupOf,
  normalizeRouteGroups,
  newRouteGroup,
  algoOf,
  routingTargetOf,
} from '../core/gateway/route-groups.js'
import * as usageLib from '../core/ledger/usage.js'
// 缓存亲和（借鉴 Magpie）：对话指纹 + 「该不该为了缓存钉住上次那个供给」
import { conversationFingerprint, recordFrom, listAffinityModes } from '../core/gateway/affinity.js'
// 路由编排：速度模型（标定）+ 余额守卫（阈值切换）+ 兜底阶梯（绝不报错）
import { buildRoutingContext, compareRoutedRows, decideRoute, scoreRow } from '../core/gateway/route-orchestrator.js'
// 请求耗时细分（借鉴 Magpie 的 net 明细）：分开 own / wait / head / flow
import { PhaseTimer, diagnosePhases } from '../core/probe/net-timing.js'
import {
  ensureFailoverToken,
  activeReports,
  addFaultReport,
  expireFaultReports,
  clearFaultReports,
  faultMatcher,
  normalizeFailover,
  skipTargetOf,
  FAULT_HOLD_MS,
} from '../core/gateway/failover.js'
import { splitOffers, isFreeOffer, resolvePool, FREE_PREFIX, FREE_BASE_PATH } from '../core/pricing/free.js'
import { rankFreePool } from '../core/pricing/rank-free.js'
import {
  offersForScope,
  buildPriceBoard,
  priceBoardSummary,
  normalizePriceBoardScope,
  buildPriceCompare,
} from '../core/pricing/price-board.js'
import { buildLedgerIndex, ledgerForOffer } from '../core/ledger/ledger-index.js'
import { trackActive, listActive } from '../core/gateway/active-requests.js'
import * as pc from './price-calibrator.js'
import * as pcProbe from '../core/pricing/price-probe.js'
import * as platforms from '../core/platforms/index.js'
import { recordUsage, usageSummary, tokensUsedByKey, resetUsage, readUsage, localMonthStart, parseComposite } from '../core/ledger/usage.js'
import {
  appendDetail,
  readDetail,
  listDetailDays,
  DETAIL_RETENTION_DAYS,
} from '../core/ledger/usage-ledger.js'
import { buildMonitorView, markAlertsRead, markAnnouncementsRead, applySnapshot } from '../core/probe/monitor.js'
import { aggregateLongTerm } from '../core/ledger/offer-stats.js'
import { readProbeSpend, clearProbeSpend, buildProbeSpendView } from '../core/probe/probe-spend.js'
import { collectProviderSnapshots } from './monitor-runner.js'
import { buildLeaderboards, boardWindowSpecs } from '../core/leaderboards.js'
import { syncProviderLedger, syncAllLedgers, buildLedgerView, BACKFILL_DAYS } from './ledger-runner.js'
import { diffOffer, recordPriceChanges, listPriceChanges, driftedOfferIds } from '../core/pricing/price-drift.js'
import { buildStamp, injectBuildStamp } from './build-stamp.js'
import { instanceInfo } from './instance-info.js'
import { runProbes } from './probe-runner.js'
import { probeProtocols } from '../core/probe/protocol-probe.js'
import {
  saveProtocolRecord,
  removeProtocolRecord,
  clearProtocolRecords,
  pruneProtocolRecords,
  buildProtocolRecord,
} from '../core/probe/protocol-records.js'
import { REFERENCE_AS_OF, listReference } from '../core/pricing/model-prices.js'
import { listPresetSites, listPresetPlatforms } from '../core/model/catalog.js'
import {
  normalizeEmptyGuard,
  judgeEmptyTurn,
  buildEmptyEvent,
  estimateRetryCost,
  planEmptyRetry,
  ensureEmptyEvents,
  recordEmptyEvent,
  clearEmptyEvents,
  summarizeEmptyEvents,
  ensureDetours,
  activeDetours,
  recordDetour,
  resolveDetour,
  emptyWastedMs,
  pickClosestCandidate,
  DETOUR_RECHECK_MS,
  EMPTY_DETOUR_WINDOW_MS,
  EMPTY_DETOUR_WASTED_MS,
  EMPTY_REPLY_BADGE_WINDOW_MS,
  RETRY_TIERS,
} from '../core/gateway/empty-guard.js'
import { repairToolCalls, buildRepairChunks } from '../core/fault/tool-repair.js'
import {
  buildFaultSignal,
  judgeEmptyFault,
  dampenFaultByCluster,
  publishFault,
  faultSubscriberCount,
  activeFaultSignals,
  combineWithDetours,
  summarizeFaultSignals,
  applyFaultToFailover,
  recordFaultSignal,
  FAULT_WINDOW_MS,
} from '../core/fault/fault-signal.js'
import * as diag from '../core/fault/diagnosis.js'
import { probeEgress, judgeEgress, worstEgressLayer, attributeFailures } from '../core/gateway/egress.js'
import { previewReset, resetNegativeEvidence } from '../core/fault/evidence-reset.js'
import { runCheckup } from './checkup-runner.js'
import {
  assessRequestImpact,
  shouldEscalate,
  faultKindOf,
  holdMinutesFor,
  IMPACT,
  OUTCOME,
  classifyOutcome,
  explainStreamError,
  isLocalOnlyFailure,
} from '../core/fault/fault-triage.js'
import * as faultReporter from '../core/fault/fault-reporter.js'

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

/**
 * 转发（流式与非流式）的空闲超时：连续这么久没收到上游任何字节，才判定卡死。
 *
 * 语义是**空闲**而不是**总时长**：只要字节持续到达，长回答就不该被杀。
 * 环境变量覆盖只给自测用——端到端测试不可能真等 120 秒来证明「有字节就不杀」。
 */
const STREAM_IDLE_MS = Number(process.env.MANAGE_API_STREAM_IDLE_MS) || 120000
/** 客户端断开事件的聚合窗口：同一供给 10 分钟内只留一条，后面的只加 hits */
const CLIENT_ABORT_EVENT_DEDUPE_MS = 10 * 60_000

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

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    'Content-Length': Buffer.byteLength(body),
  })
  res.end(body)
}

/**
 * 按数据块读取上游响应体，并在每块到达时调用 `touch()` 重置空闲计时。
 *
 * 返回值是整段文本；解析 JSON 交给调用方（解析失败要报「不是 JSON」，
 * 而不是混进读体超时的错误里——两者的处置完全不同）。
 *
 * @param {Response} upstreamRes
 * @param {{touch?: () => void}} [opts]
 * @returns {Promise<string>}
 */
async function readUpstreamText(upstreamRes, { touch = null } = {}) {
  // 没有 body（204 / HEAD）时直接当空体，不要对 null 调 getReader()
  if (!upstreamRes.body) return ''
  const reader = upstreamRes.body.getReader()
  const decoder = new TextDecoder()
  let text = ''
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      // 有字节流动就续命：长回答不该被「总时长」杀掉，只有真空闲才算卡死
      touch?.()
      text += decoder.decode(value, { stream: true })
    }
    text += decoder.decode()
    return text
  } finally {
    await reader.cancel().catch(() => {})
  }
}

async function readBodyWithRaw(req, { maxBytes = MAX_BODY } = {}) {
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
  const raw = Buffer.concat(chunks)
  const text = raw.toString('utf8')
  if (!text.trim()) return { value: {}, raw }
  try {
    return { value: JSON.parse(text), raw }
  } catch {
    throw new HttpError(400, '请求体不是合法 JSON')
  }
}

async function readBody(req, { maxBytes = MAX_BODY } = {}) {
  const { value } = await readBodyWithRaw(req, { maxBytes })
  return value
}

/** 读原始请求体（Buffer）：Gemini 纯透传要原样转发字节，不能先 JSON 再序列化回去。 */
async function readRawBody(req, { maxBytes = MAX_BODY } = {}) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > maxBytes) {
      req.resume()
      throw new HttpError(413, '请求体过大')
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}

/** 统一入口：探针 + 真实流量 + 时效。三处调用都用这一份，避免口径漂移。 */
function scoresFor(db) {
  const scores = scoreOffers(db.probes, db.traffic, {
    maxAgeMs: (Number(db.settings.scoreMaxAgeHours) || 6) * 3600 * 1000,
    // 真实首字来源：与探针首字分开算（探针 45 token vs 真实 25 万上下文，
    // 混平均会让人以为站很快）。见 core/model/score.js#realTtftOf
    offerStats: db.offerStats,
    // 用户点过「重新累积」的供给：界线之前的探针证据不再参与评分。
    // 记录一条没删（只存时间戳），删掉标记就能全部恢复。
    evidenceReset: db.evidenceReset || {},
  })
  // 把渠道状态合进评分对象：探针/决策页直接读它显示徽章；匹配到主模型且渠道报错时
  // 挂 channelUnavailable，让 admissionOf / 决策页「只显示可使用」/网关都按准入失败处理。
  // 分组级渠道记录（match='group'）不阻断；渠道降级（degraded，只是慢）也不阻断。
  const assignments = channelStatusAssignments(db.offers || [])
  for (const offer of db.offers || []) {
    if (!offer?.id) continue
    const assignment = assignments.get(offer.id) || {}
    const channel = assignment.channelStatus || null
    const sibling = assignment.channelSiblingStatus || null
    if (!channel && !sibling && !scores.has(offer.id)) continue
    let score = scores.get(offer.id)
    if (!score) {
      // 一次没探过、也没有真实流量的供给原本不在评分表里；但有渠道状态时补一个
      // 最小评分壳，页面才能显示渠道徽章，决策/网关也能把它按渠道状态拦下
      score = {
        status: 'unknown',
        availability: null,
        availabilitySamples: 0,
        samples: 0,
        trafficSamples: 0,
        quality: null,
        integrityFaults: [],
        realTtftSamples: 0,
        fingerprintRate: null,
        truncationRate: null,
        billingRate: null,
        ttftMs: null,
        lastProbeAt: null,
        evidenceAt: null,
        confidence: null,
        blocked: null,
        pendingRecovery: null,
        billingOnly: false,
        preflightOnly: false,
      }
      scores.set(offer.id, score)
    }
    if (channel) score.channelStatus = channel
    if (sibling) score.channelSiblingStatus = sibling
    const failure = channelAdmissionFailure(channel)
    if (failure) {
      score.channelUnavailable = true
      score.channelFailureText = failure.text
    }
  }
  return scores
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

/** 组装前端需要的全量视图。 */
async function buildState({ light = false } = {}) {
  // 只读视图走 mtime 缓存（网关热路径同一份）：buildState 被 40 个写接口和
  // 15 秒轮询调用，此前每次全量 JSON.parse（db.json 已到 MB 级，约 15ms/次）。
  // 本函数及它调用的评分/比价/决策全部是纯读——约定见 readDbCached 的注释。
  const db = await store.readDbCached()
  const benchmarks = await bench.readBenchmarks()
  const scoreMap = scoresFor(db)
  const maxTtftMs = Number(db.settings.maxTtftMs) || 0
  // 用户开关：放行可疑供给。打开后探针判定不可信/过期的照样参与排序，
  // 由当前决策侧重（性价比 / 价格 / 首字速度）决定先后。
  const allowUntrusted = Boolean(db.settings.allowUntrusted)

  // 探针口径的可信度：没探过的保留（否则新用户永远看不到结论），
  // 不可信、或超过首字上限的算不可信
  const probeTrusted = (offerId) => {
    const score = scoreMap.get(offerId)
    if (!score || score.samples === 0) return true
    if (!isRoutable(score)) return false
    if (maxTtftMs > 0 && typeof score.ttftMs === 'number' && score.ttftMs > maxTtftMs) return false
    return true
  }
  // 实际参与推荐/排序的口径：开关打开就全放行
  const isTrusted = (offerId) => allowUntrusted || probeTrusted(offerId)

  // 免费供给在**数据入口**就切断：比价、概览结论、智能决策一律只看 paid。
  // 不靠渲染层过滤——漏一个分支就会污染「最便宜」的结论。
  // 已下线（delistedAt 有值）的供给保留在库里，但不参与任何展示与路由
  // 已下线 / 被暂停 / 被忽略的过滤收口在 inv.routeableOffers，探针目标也用同一份
  // 分组本地别名：只影响展示。`group` 一律保留站点原名——别名不是键，
  // 判档/决策/版本判定/Key 分组/expose 全都继续吃原始 group。
  const liveOffers = inv.routeableOffers(db).map((o) => ({
    ...o,
    groupAlias: inv.resolveGroupAlias(db.settings, o.providerId, o.group),
  }))
  const { paid: paidOffers, free: freeOffers } = splitOffers(liveOffers, benchmarks)

  // 「站点卡上点开分组看模型」用的台账：providerId → 分组名 → 模型清单。
  //
  // 为什么只认本地台账：站点接口给的是「分组名录」+「平台级模型表」，两者是并列的，
  // 谁属于哪个分组接口没说过——交叉相乘会编出不存在的组合。真正把模型绑到分组上的，
  // 是「这个分组下的 Key 同步回来了哪些模型」，也就只有 db.offers 知道。
  //
  // 口径：**全量**（被忽略的也列，打标记）+ 去掉已下线。这里回答的是「站点上这个
  // 分组里有什么」，不是「哪些会参与比价」；按 routeableOffers 过滤的话，忽略过模型的
  // 用户看到的分组会几乎全空（本地真实数据里 208 条供给被忽略了 203 条）。
  //
  // 同一趟循环里再按 credentialId 存一份：密钥面板上 Key 那行的「总 / 忽略 / 可用」
  // 要的是「这把 Key 同步回来哪些模型」，口径必须和分组清单一致——所以不另写一遍
  // 价格换算和忽略判定，直接共用同一个 entry。
  const modelsByGroup = {}
  const modelsByCredential = {}
  {
    // 单行开关徽章的 ignored 标记必须用完整规则（整类名单 + 单行例外）：
    // 整类被忽略时捞出来的那个要显示「已显示」，不能只查身份键名单
    const isIgnored = inv.ignoreChecker(db)
    const aliases = db.settings?.modelAliases || {}
    for (const offer of db.offers) {
      if (offer.delistedAt) continue
      const name = String(offer.upstreamName || offer.modelKey || '').trim()
      if (!name) continue
      const key = inv.modelIdentityKey(offer.modelKey || offer.upstreamName || '', aliases)
      // 价格走 offerCost：和比价/花费同一份换算（倍率模式的实际价、按次分支）
      const cost = pricing.offerCost(offer, db.settings, benchmarks)
      const entry = {
        name,
        ratio: offer.ratio === null || offer.ratio === undefined ? null : Number(offer.ratio),
        // 站点公布倍率与来源一并带出来：分组被整组忽略时外层胶囊也得靠台账显示倍率，
        // 不能只看 routeableOffers（那条链路里已经没有被忽略的供给了）。
        siteRatio: offer.siteRatio === null || offer.siteRatio === undefined ? null : Number(offer.siteRatio),
        ratioSource: offer.ratioSource || null,
        free: isFreeOffer(offer, benchmarks),
        // 作用域：这一条供给自己的站 + 分组。不传就等于只问全局例外，
        // 「只开这一行」会被读成「整类都开」
        ignored: isIgnored(name, { providerId: offer.providerId, group: offer.group }),
        perCall: Boolean(cost.perCall),
        inCny: cost.inCnyPerMtok,
        outCny: cost.outCnyPerMtok,
        callCny: cost.callPriceCny ?? null,
      }
      const groupKey = offer.group || ''
      const site = (modelsByGroup[offer.providerId] ||= {})
      ;(site[groupKey] ||= []).push(entry)
      if (offer.credentialId) (modelsByCredential[offer.credentialId] ||= []).push(entry)
    }
    for (const site of Object.values(modelsByGroup)) {
      for (const list of Object.values(site)) list.sort((a, b) => a.name.localeCompare(b.name))
    }
    for (const list of Object.values(modelsByCredential)) list.sort((a, b) => a.name.localeCompare(b.name))
  }

  const { ranked, unpriced } = pricing.rankByModel(paidOffers, db.settings, benchmarks, isTrusted)
  const summary = pricing.summarize(paidOffers, db.settings, benchmarks, isTrusted)
  // 概览标题要像朋友版一样同时交代「在售 / 忽略」：providerCount 只数有在售付费供给的站，
  // 速览列的是全部站点；忽略数直接复用上面分组台账里的 ignored 标记，不再写第二份判定。
  summary.providerTotal = db.providers.length
  summary.ignoredOfferCount = Object.values(modelsByGroup)
    .flatMap((site) => Object.values(site))
    .flat()
    .filter((entry) => entry.ignored).length

  // 用量按模型身份键汇总：同一个模型两种写法不该在用量页拆成两行
  const usage = await usageSummary({
    days: 30,
    resolveModel: (name) => inv.modelIdentityKey(name, db.settings?.modelAliases || {}),
  })
  // 关注度：有真实用量 > 调过手动顺序 > 探过。结论句默认推你真正在用的模型。
  // 三个来源的名字形状不一（用量是写入时的 modelKey、探针是 modelKey、手动排序是用户输入），
  // 统一过一道身份键，否则「你在用的模型」永远匹配不上比价分组键，结论句就只会推价差最大的
  const aliases = db.settings?.modelAliases || {}
  const toIdentity = (name) => inv.modelIdentityKey(name, aliases) || ''
  const focusOrder = [
    ...new Set([
      ...Object.entries(usage.byModel || {})
        .sort((a, b) => (b[1].requests || 0) - (a[1].requests || 0))
        .map(([key]) => toIdentity(key)),
      ...Object.keys(db.manualOrder || {}).map(toIdentity),
      ...db.probes.map((p) => toIdentity(p.modelKey)).filter(Boolean),
    ].filter(Boolean)),
  ]

  // 长期表现：探针 + 真实流量，按时间衰减加权，供概览页排名
  const longTerm = longTermScores(db.probes, db.traffic)
  const siteRanking = db.providers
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

  const scores = {}
  for (const [offerId, score] of scoreMap) {
    // 比价页的状态标签和决策页同一份判定（core/gateway/router.js#admissionTags）：
    // 慢速、可疑、不稳定可以同时成立，前端只管照着画，不在浏览器里再判一遍。
    // 慢速口径同样只留 isTooSlow 一份（评分过期不算慢）
    const tooSlow = isTooSlow(score, maxTtftMs)
    // 准入判定和 selectCandidates 里那份用同一个形状：samples 是探针 + 真实流量，
    // allowUntrusted 让「放行可疑供给」在比价页也生效，否则两个页面结论会打架
    const gateRow = {
      ...score,
      tooSlow,
      allowUntrusted,
      samples: (score.samples || 0) + (score.trafficSamples || 0),
    }
    scores[offerId] = {
      ...score,
      // routable 表示「会不会参与路由」，受开关影响
      routable: isTrusted(offerId),
      // probeTrusted 是探针的原始判定，只用于界面打「可疑」标记，不受开关影响
      probeTrusted: probeTrusted(offerId),
      tooSlow,
      // samples 仍是探针样本数（探针页按「探针 + 真实流量」分开显示），
      // 只有标签和准入用合并后的证据量
      tags: admissionTags(gateRow),
      // 比价页「只显示允许放行」按它过滤：门禁结论只有 admissionOf 一份，
      // 前端不拿标签自己再拼一遍「什么算不合格」
      admission: admissionOf(gateRow),
      // 仅探针页展示用；没有匹配渠道状态就是 null，不显示任何渠道标记
      channelFallback: channelFallbackFor(db, offerId, score),
      // 渠道状态独立挂在每个评分上：探针页/决策页都要根据它给模型打「不可用 / 降级」徽章。
      // 只用于显示，不写回 score.status / tags / admission
      channelStatus: score.channelStatus || channelStatusForOffer(
        channelMetricsStore,
        db.offers.find((offer) => offer.id === offerId) || null,
      ),
    }
  }

  // 把缓存命中率与延迟挂到比价行上，供前端展示；
  // official 是官方有效成本（基准价表 + offerCost 同一算法），供比价组头做参照
  //
  // 2026-11-12 增：账单实测价（effIn/effOut）与实付（paidPerMtok）也挂到每行。
  // 决策页的「官方 xx%」和价格列改用它——原来的 blended 是 offerCost 估算，
  // 实测与真实扣费偏差 96% 的供给超过 30%，拿它指导选站是错的。
  // 当前峰谷时段（一线真源 core/pricing/peak-slot.js）：候选行、界面角标都读这一份
  const slotNow = slotAt(new Date(), db.settings)
  const ledgerIndexForRank = buildLedgerIndex(db)
  // 当前汇率（唯一真源 fx 模块）：用于「币种疑似标错」判定，不硬编码 6.69
  const fxNow = Number(fxLib.ensureFx(db.settings).rates?.CNY) || 6.6878
  const rankedWithCache = ranked.map((group) => ({
    ...group,
    official: pricing.officialCost(benchmarks[group.modelKey], db.settings),
    rows: group.rows.map((row) => {
      const score = scoreMap.get(row.offerId)
      const offer = db.offers.find((o) => o.id === row.offerId)
      const lg = offer ? ledgerForOffer(ledgerIndexForRank, offer) : null
      const verifyDiff =
        lg && lg.effIn !== null && row.inCnyPerMtok
          ? Math.round(((lg.effIn - row.inCnyPerMtok) / row.inCnyPerMtok) * 1000) / 10
          : null
      return {
        ...row,
        cacheHitRate: score?.cacheHitRate ?? null,
        ttftMs: score?.ttftMs ?? null,
        // 真实首字与探针首字并列（不混算）：比价行首字列同样按「真实优先」显示
        realTtftMs: score?.realTtftMs ?? null,
        realTtftSamples: score?.realTtftSamples ?? 0,
        avgLatencyMs: score?.latencyMs ?? null,
        // ---- 标价校验（2026-11-12）----
        // 价格一律用站点标价（row.inCnyPerMtok / blendedCnyPerMtok），
        // 这里只传「账单能否核对上标价」的证据，不传替代价格。
        priceSource: lg && lg.effIn !== null ? 'ledger' : 'benchmark',
        // 账单反推单价与标价的偏差百分比：0 = 一致，null = 无从核对
        verifyDiffPct: verifyDiff,
        // 币种疑似标错（比值 ≈ 汇率倍）：单独标记，界面要给不同提示。
        // 判定用比值而非百分比差——百分比差为负时反推会漏判（实测踩过）。
        verifyCurrencySuspect: (() => {
          if (verifyDiff === null || !(row.inCnyPerMtok > 0)) return null
          const ratio = lg.effIn / row.inCnyPerMtok
          const inv = ratio > 0 ? 1 / ratio : null
          const near = (r) => Math.abs(r - fxNow) / fxNow <= 0.15
          return near(ratio) || (inv !== null && near(inv))
        })(),
        effIn: lg?.effIn ?? null,
        effOut: lg?.effOut ?? null,
        paidPerMtok: lg?.paidPerMtok ?? null,
        ledgerTokens: lg?.tokens ?? null,
        ledgerDays: lg?.days ?? null,
        ledgerThin: lg?.thin ?? null,
      }
    }),
  }))

  // 比价分组的手动拖拽顺序（比价页组头把手拖拽）：排过就是用户定的，
  // 没排过的键跟在后面按默认顺序（ranked 已是字典序，稳定）。改价格
  // 永远不影响分组之间的顺序——它只重排组内的行
  if (Array.isArray(db.pricingGroupOrder) && db.pricingGroupOrder.length > 0) {
    const idx = new Map(db.pricingGroupOrder.map((key, i) => [key, i]))
    rankedWithCache.sort(
      (a, b) =>
        (idx.has(a.modelKey) ? idx.get(a.modelKey) : Infinity) -
        (idx.has(b.modelKey) ? idx.get(b.modelKey) : Infinity),
    )
  }

  // 决策预览：每个模型当前的候选排序，供「智能决策」页展示。
  // 比价分组的键现在可能是多个站点写法的合并体（claude-opus-4-5 + claude-opus-4.5），
  // 不能直接拿分组键当「请求模型名」丢给 selectCandidates——它按名字匹配供给，
  // 那样两个写法都匹配不上。用组内任一成员的 upstreamName 当入口即可（selectCandidates
  // 内部再按身份键展开成整组）。
  // 外部监控上报的真实故障（故障转移）：降级不拉黑，准入、排序、快照共用一个判定
  const isFaulted = faultMatcher(db.failover)
  // 「空回复」展示徽章：近 1 小时发生过空回合（含补全救回来的）的供给。
  // 只是给人看的，不影响准入与路由；网关路径不传这份，天然不参与派活
  const emptyRecent = new Map()
  {
    const since = Date.now() - EMPTY_REPLY_BADGE_WINDOW_MS
    for (const event of db.emptyTurns || []) {
      if (!event.offerId) continue
      const ts = Date.parse(event.ts || '')
      if (!Number.isFinite(ts) || ts < since) continue
      emptyRecent.set(event.offerId, (emptyRecent.get(event.offerId) || 0) + 1)
    }
  }
  // 路由上下文只算一次（全库共享）：标定比值 / 各站余额 / 站点速度先验。
  // 40 多个模型各算一遍没必要——这些东西与具体模型无关，只与「站点和供给」有关。
  const routeCtxForDecisions = (() => {
    try { return buildRoutingContext(db) } catch { return null }
  })()
  // 页面重排用的决策侧重：必须与网关派活用**同一个来源**。
  //
  // 网关是 `routeTarget?.decisionMode || db.settings.decisionMode`（见
  // handleChatCompletions），也就是「有生效路由组就听组里的档位」。这里以前只读
  // 全局设置，于是「选了一个价格优先的路由组」时：页面按全局档（比如流畅度）排，
  // 网关按组里的价格档排，两边给出不同的「当前选」——用户看到的又是两套口径。
  // 2026-11-12 与勾选那批 bug 同族，一并收口。
  const routeTargetForDecisions = routingTargetOf(
    db.settings.routeGroups,
    normalizeAutoRoute(db.settings.autoRoute),
    db.settings,
  )
  const decisionModeForDecisions = normalizeDecisionMode(
    routeTargetForDecisions?.decisionMode || db.settings.decisionMode,
  )

  // 决策候选的指标兜底要靠这份聚合：渠道状态（内存快照）+ 本地历史（offerStats）。
  // 一次建好索引，别在几十个候选上反复扫整个 offerStats。
  const decisionOfferStats = buildOfferStatsDecisionIndex(db.offerStats)
  const decisions = rankedWithCache.map((group) => {
    const model = group.rows[0]?.upstreamName || group.modelKey
    // 手动顺序与勾选同一口径：收在 inv.manualOrderOf，别在这里再拼一份
    const order = inv.manualOrderOf(db, model) || inv.manualOrderOf(db, group.modelKey)
    // 候选行要标「官方 xx%」：综合成本从 rank 行按 offerId 取，不重复算
    const costByOffer = new Map(group.rows.map((r) => [r.offerId, r]))
    const candidates = selectCandidates({
      offers: paidOffers,
      providers: db.providers,
      credentials: db.credentials,
      scores: scoreMap,
      benchmarks,
      settings: db.settings,
      model,
      order,
      isFaulted,
      emptyRecent,
    })
    // 把编排层的真实评分也搬到候选上。
    //
    // 为什么必须下发这个：页面上显示的首字是**探针口径**，而排序用的是
    // 「真实首字（或标定后的探针）× 余额惩罚 × 质量惩罚 × 生成耗时」。
    // 不把这条链路显式摊开，用户就会看到「这个站速度 2 秒很快，为什么不选它」
    // —— 实际上是它的真实速度 9 秒、或者余额只剩 2 天、或者它被亲和钉在别的站。
    // （这正是 2026-10-31 用户提出的困惑。）
    const routeScores = new Map()
    if (routeCtxForDecisions) {
      for (const c of candidates) {
        try {
          const s = scoreRow(c, routeCtxForDecisions)
          routeScores.set(c.offer.id, s)
        } catch { /* 单条算不出来不影响整页 */ }
      }
    }
    const rankedCandidates = explain(candidates).map((c) => {
      // 峰谷判定**逐供给**做（同一模型在不同站可能一个取峰价、一个取谷价）：
      // 站点声明 → 账单实测 → 未知。纯展示，不参与排序与准入。
      const offerRecord = db.offers.find((o) => o && o.id === c.offerId) || null
      // 基准价口径（峰价 / 谷价 / 自定 / 无）：只在价格角标上标出来，
      // 证明「倍率看着低一半」可能只是拿谷价当基准。纯展示，不参与任何计算。
      const baseBasis = offerRecord ? baseBasisOf(db, offerRecord, benchmarks) : null
      // V4.1 Flash 版本（1214 / 1017 / 0910 / 人工任意版本 / 未标注）：人工覆盖优先，其次看名字。
      // 两代能力不同，逐供给判完再往上合（见 decision.flashVersion）。
      const flashVersion = resolveFlashVersion(db, {
        providerId: c.providerId,
        modelKey: offerRecord?.modelKey || c.upstreamName,
        upstreamName: c.upstreamName,
        // 分组名也是版本线索：实测有站把 1017 写在分组名里（模型名是裸名）
        groupName: offerRecord?.group || c.group || '',
      })
      // 比价页已并入决策页：候选行上的「官方 xx%」要和比价页同口径，
      // 所以把 rank 算好的综合成本（含峰谷）按 offerId 搬到候选上，
      // 块头官方参照直接用同一份 group.official（officialCost，唯一口径）
      const row = costByOffer.get(c.offerId)
      const rs = routeScores.get(c.offerId)
      const base = row
        ? {
            ...c,
            // 基准价口径（逐供给）：账单优先 → 标价兜底 → 无。纯展示字段
            baseBasis,
            flashVersion,
            blendedCnyPerMtok: row.blendedCnyPerMtok ?? null,
            offPeakBlendedCnyPerMtok: row.offPeakBlendedCnyPerMtok ?? null,
            peakBlendedCnyPerMtok: row.peakBlendedCnyPerMtok ?? null,
            // 这个模型有没有峰谷价：基准价表里填了谷价才算（判定在 core/pricing/peak-slot.js）。
            // 供给行的 hasOffPeak 只有部分来源会带，这里用基准价兜底判定，保证角标不丢。
            hasOffPeak: Boolean(
              row.hasOffPeak ||
                (() => {
                  // 用与计价完全同一条解析路径判断（基准价别名、倍率、按次计费都在里面），
                  // 别在这里另写一份「查基准价表」的近似判断，否则角标和实际计价会打架
                  const ofr = db.offers.find((o) => o && o.id === c.offerId) || null
                  if (!ofr) return false
                  try {
                    const rp = pricing.resolveOfferPrice(ofr, benchmarks)
                    return rp?.offPeakInPrice != null || rp?.offPeakOutPrice != null
                  } catch {
                    return false
                  }
                })(),
            ),
            slot: row.slot ?? slotNow.slot,
            slotApplied: Boolean(row.slotApplied),
            // 价格细目（决策页价格列次行「输入 X · 输出 Y / 按次 Z」）：
            // 比价 rank 行本来就带，这里只是透传，不算第二遍
            inCnyPerMtok: row.inCnyPerMtok ?? null,
            outCnyPerMtok: row.outCnyPerMtok ?? null,
            perCall: Boolean(row.perCall),
            callPriceCny: row.callPriceCny ?? null,
            // ---- 标价校验证据（2026-11-12）----
            // explain() 是白名单，会丢掉 rank 行上新加的字段；而决策页
            // 要显示「已核对/不符/未核对」和实付价，所以在这里按 offerId 搬回来。
            priceSource: row.priceSource ?? null,
            verifyDiffPct: row.verifyDiffPct ?? null,
            verifyCurrencySuspect: row.verifyCurrencySuspect ?? null,
            effIn: row.effIn ?? null,
            effOut: row.effOut ?? null,
            paidPerMtok: row.paidPerMtok ?? null,
            // 缓存命中率（0–1）：来自逐单记账加权，决策页「命中率 / 缓存」列直接用。
            // 没有逐单样本就是 null，前端显示「无样本」而不是拿先验冒充。
            cacheHitRate: Number.isFinite(row.cacheHitRate) ? row.cacheHitRate : null,
            ledgerTokens: row.ledgerTokens ?? null,
            ledgerDays: row.ledgerDays ?? null,
            ledgerThin: row.ledgerThin ?? null,
          }
        : { ...c, baseBasis, flashVersion }
      const scoreForMetrics = scoreMap.get(c.offerId) || null
      const channelMetric = findChannelMetricForOffer(
        channelMetricsStore,
        c.providerId,
        offerRecord?.group || c.group || '',
        [c.upstreamName, offerRecord?.modelKey, offerRecord?.upstreamName],
      )
      const metrics = resolveDecisionMetrics({
        score: scoreForMetrics,
        channel: channelMetric,
        stats: decisionOfferStats.get(c.offerId) || null,
      })
      const channelStatus = c.channelStatus || channelStatusForOffer(
        channelMetricsStore,
        offerRecord || {
          providerId: c.providerId,
          group: c.group || '',
          upstreamName: c.upstreamName,
          modelKey: c.modelKey,
        },
      )
      const candidateOut = rs
        ? {
            ...base,
            // 真实排序分（越小越优）与它的组成
            routeScore: rs.score,
            scoreExplain: rs.explain,
            scoreParts: rs.parts,
            speedInfo: rs.speed,
            balanceInfo: rs.balance,
          }
        : base
      return { ...candidateOut, metrics, channelStatus }
    })
    // 页面的行号必须与「网关会先派谁」一致，但**不能按 routeScore 重排** ——
    // routeScore 里价格权重恒为 0，按它排会让「价格」「首字速度」「流程度」
    // 这几档一起失效：贵 2.9 倍的那家一分钱不扣照样第一，速度档也会被余额
    // 惩罚（×1.6）翻转。用户切了档等于没切，比算错更难发现（2026-11-11 修）。
    //
    // 现在直接调网关那个排序函数 compareRoutedRows（梯队 → 决策侧重 → routeScore），
    // 两处同一份实现。以前这里是「页面按分重排、网关按档重排」，同一份数据给出
    // 两个第一名——页面写着「当前选 绿萝」，网关却在派秋，用户根本没法判断谁对。
    //
    // 手动顺序存在时**跳过重排**：拖过的顺序必须原样显示（网关侧同一契约，
    // decideRoute 以 orderRank 为第一排序键）。页面按分重排会把拖好的顺序
    // 打乱，用户只会以为拖拽坏了（2026-11-08 修复，run-empty-guard 的根因）。
    if (!order) {
      rankedCandidates.sort((a, b) =>
        compareRoutedRows(a, b, { decisionMode: decisionModeForDecisions }),
      )
    }

    // 勾选 > 排序：决策页点选的那条就是「当前选」，与顺序无关（顺序不动）。
    // 勾选的牌哪怕准入没放行也算数——人的明确指定，探针准入管不住人手点的；
    // 网关侧同口径（handleChatCompletions 把同一个 id 交给 decideRoute），
    // 真发失败了照样沿候选链故障转移。
    //
    // 查找口径收在 inv.pinnedOfferIdOf：这里以前用裸键、网关用身份键，
    // 两套查法必然漂移（2026-11-12 的「页面写当前选、网关派别人」就是这么来的）。
    // pinnedState 说明「勾了但派不到」的原因，页面据此报警，不再假装它生效。
    //
    // 两个键要各查一遍、并且**用同一个键**去查状态：分组身份键与组内写法
    // （upstreamName）在合并组里可能不同，勾选只挂在其中一个下面。以前状态那一行
    // 只按 model 查，勾选是按 group.modelKey 命中的时候会报 null，页面就少了红标。
    const pinKey = inv.pinnedOfferIdOf(db, model) ? model : inv.pinnedOfferIdOf(db, group.modelKey) ? group.modelKey : null
    const pinnedOfferId = pinKey ? inv.pinnedOfferIdOf(db, pinKey) : null
    const pinnedState = pinKey ? inv.pinnedOfferStateOf(db, pinKey) : null

    // 「当前选」必须与网关**同一个判定**，不能各写一套「谁算可用」。
    //
    // 以前这里是自己筛：`rankedCandidates.find(c => c.admission?.ok && !c.faulted)`。
    // 而网关走的是 decideRoute 的兜底阶梯——准入没通过但「偏慢 / 无证据 / 降级 /
    // 冷却已过」的供给**照样会被派出去**（core/gateway/fallback-ladder.js 的设计原则：
    // 报错是最后手段）。于是页面写「没有可用供给」，网关却在正常派活；
    // 反过来，页面挑中的那条若被 maxPerTier 截断，网关也不派它。
    //
    // 现在直接问 decideRoute 要链首：准入 → 阶梯 → 勾选顶到最前 → 档位排序，
    // 全部同一份实现。顺序参数也照传（拖过的手动顺序是第一排序键）。
    const pageOrderRank = order && order.length > 0
      ? new Map(order.map((id, index) => [String(id), index]))
      : null
    const pageDecision = routeCtxForDecisions
      ? decideRoute(candidates, routeCtxForDecisions, {
          tried: new Set(),
          maxPerTier: 4,
          orderRank: pageOrderRank,
          decisionMode: decisionModeForDecisions,
          pinnedOfferId,
        })
      : null
    const winnerOfferId = pageDecision?.chain?.[0]?.offer?.id ?? null
    const winner = winnerOfferId
      ? rankedCandidates.find((c) => c.offerId === winnerOfferId) || null
      : null
    return {
      modelKey: group.modelKey,
      display: group.display || group.modelKey,
      variants: group.variants || [],
      // 行级版本汇总：全部候选同一版本才标那一个；混了两个版本（含未标注与已知版本并存）
      // 就返回 conflict，页面报警——用户明确要求 1017 与 0910 绝对不能混。
      flashVersion: summarizeFlashVersion(
        rankedCandidates.map((c) => ({ site: c.providerName, ...(c.flashVersion || {}) })),
      ),
      // 官方价参照（原厂价 + 官方有效成本）：比价页并进来后由决策页展示，
      // 计算源仍是 benchmarks × officialCost，不在决策里另算一遍
      official: group.official || null,
      candidates: rankedCandidates,
      pinnedOfferId,
      // 勾选状态：'ok' = 真的在候选里；'missing'/'delisted'/'paused'/'ignored'/
      // 'not-in-model' = 勾了但派不到，text 给人看原因。没勾选是 null
      pinnedState,
      // 页面要能一眼看出「当前选」到底是不是你勾的那条：勾了但派不到时
      // winner 会回落到自动第一名，两个 id 不相等就是证据
      pinnedApplied: Boolean(pinnedOfferId && winner?.offerId === pinnedOfferId),
      chosenOfferId: winner?.offerId ?? null,
      chosenProviderId: winner?.providerId ?? null,
      chosenProviderName: winner?.providerName ?? null,
      // 同一站可能有多个分组供这个模型，只报站名分不清走的是哪条线
      chosenGroup: winner?.group || '',
      manual: Boolean((order && order.length) || pinnedOfferId),
    }
  })

  const windowSpecs = boardWindowSpecs(new Date())
  const usageByWindow = {}
  for (const spec of windowSpecs) {
    usageByWindow[spec.id] = await usageSummary({
      days: spec.days,
      sinceDay: spec.sinceDay,
      resolveModel: (name) => inv.modelIdentityKey(name, db.settings?.modelAliases || {}),
    })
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
    costProfile: { cacheDiscount: 0.9 },
  })
  // 当前峰谷时段（一线真源在 core/pricing/peak-slot.js）：界面上的「峰 / 谷」小方框
  // 和每一条供给的实际计价都读它，避免一个页面两种判断。
  const peakSlot = slotNow
  const usageTodayAll = await usageSummary({ days: 1, source: 'all' })
  const usage7All = await usageSummary({ days: 7, source: 'all' })
  const usage30All = await usageSummary({ days: 30, source: 'all' })

  // 看板顶部结论：直接吃 decisions（和决策页「当前选」、网关派活同一份），
  // 档位 / 关注模型都在这里定，不在 pricing 里再从 ranked 挑一遍
  const topLine = pricing.decisionHeadline({
    decisions,
    settings: db.settings,
    focusModels: focusOrder,
  })
  // 结论句里那个可点的模型名：本机未被忽略、并且填了价格的模型（就是 decisions 这批）。
  // 没有可用供给的也列出来但标灰——比默默消失强，至少看得出「这个模型现在没人接单」
  const headlineModels = decisions.map((decision) => ({
    modelKey: decision.modelKey,
    display: decision.display || decision.modelKey,
    available: decision.candidates.filter((c) => c.admission?.ok).length,
    total: decision.candidates.length,
  }))

  // 合并视图算一次，给 modelMerge / modelDisplay 共用（几百条供给 × 全表遍历，别重复算）
  const mergeView = inv.modelMergeView(db, Object.keys(benchmarks))

  const result = {
    settings: db.settings,
    // 「定时关闭检测」当前状态：暂停中 / 几点恢复 / 下次几点开始。
    // 由服务端算（core/gateway/schedule.js 是唯一实现），前端只负责显示，避免两边各写一套跨夜判断
    probePause: pauseStatus(db.settings.probePauseWindows),
    // 首字门槛的 20 档 + 速度等级：前端直接照着渲染，不在浏览器里另算一份
    ttftTiers: ttftTierTable(),
    ttftLimitText: describeTtftLimit(db.settings.maxTtftMs),
    // 决策侧重：四档的标签 / 说明由服务端下发，前端只负责画和发 PATCH
    decisionMode: normalizeDecisionMode(db.settings.decisionMode),
    decisionModes: decisionModeTable(),
    // 锁定失败后转移：档位表 + 当前值 + 一句话说明。
    // 和 decisionMode 一样，标签/说明只由服务端下发，浏览器不另抄一份
    lockFailover: normalizeLockFailover(db.settings.lockFailover),
    lockFailoverModes: lockFailoverTable(),
    lockFailoverText: describeLockFailover(db.settings.lockFailover),
    // 亲和档位清单：前端不另抄一份（口径的唯一定义在 core/gateway/affinity.js）
    affinityModes: listAffinityModes(),
    decisionModeText: describeDecisionMode(db.settings.decisionMode),
    // 自动路由（一键接管）：决策页的开关与「正在使用」照这份显示。
    // modelKey 之后的找补（哪个站、哪个分组、供给还活着吗）前端从
    // decisions 里按 modelKey 自己查，服务端不重复算一遍。
    // virtualAutoThink：网关清单里那个虚拟模型到底可不可点（客户端拨开关用）。
    // 2026-10-30 起客户端拨开关暂时关闭（AUTO_ROUTE_CLIENT_SWITCH）：清单里没这一项，
    // 这里也必须报 false，否则界面上还会写「客户端点 AutoThink = 开」——一句没用的提示。
    // 另外还要排除用户自己真有个同名供给的情况（那时真供给优先，与网关同一套判定）
    autoRoute: normalizeAutoRoute(db.settings.autoRoute),
    // 路由组（2026-11-02）：当前配置 + 可选算法档，前端一次拿全
    routeGroups: (() => {
      const norm = normalizeRouteGroups(db.settings.routeGroups)
      return {
        ...norm,
        active: activeGroupOf(norm),
        algos: GROUP_ALGOS,
        // 组级设置的选项表（Magpie 那套的完整对照）
        options: {
          firstToken: FIRST_TOKEN_OPTIONS,
          allBusy: ALL_BUSY_OPTIONS,
          context: CONTEXT_OPTIONS,
          sessionKeep: SESSION_KEEP_OPTIONS,
          modelList: MODEL_LIST_OPTIONS,
          effort: EFFORT_OPTIONS,
          effortLevel: EFFORT_LEVEL_OPTIONS,
        },
      }
    })(),
    // 路由健康快照：标定可信度 + 各站余额状态。
    //
    // 为什么单独给一块：这两个是「自动路由凭什么这么选」的前提，用户看不到了解释
    // 就没法判断该不该调阈值。特别是标定 —— 它把「探针值」翻译成「真实体感」，
    // 没有它，面板上的首字数字和实际感受会差好几倍（实测 2~10 倍）。
    routingHealth: (() => {
      try {
        const ctx = buildRoutingContext(db)
        const bal = []
        for (const p of (db.providers || [])) {
          const a = ctx.balances.get(p.id)
          if (!a) continue
          bal.push({
            providerId: p.id,
            name: p.name,
            state: a.state,
            quota: a.quota,
            daysLeft: a.daysLeft === null ? null : Number(a.daysLeft.toFixed(2)),
            dailySpend: ctx.dailySpend.get(p.id) ?? null,
            reason: a.reason,
          })
        }
        bal.sort((x, y) => {
          const rank = { empty: 0, critical: 1, low: 2, unknown: 3, healthy: 4 }
          return (rank[x.state] ?? 9) - (rank[y.state] ?? 9)
        })
        return {
          calibration: {
            available: ctx.calibration?.global !== null,
            ratio: ctx.calibration?.global ?? null,
            text: ctx.calibrationText,
            samples: ctx.calibration?.samples ?? null,
          },
          providerSpeedPrior: Object.fromEntries(ctx.providerSpeedPrior),
          balances: bal,
        }
      } catch (error) {
        // 健康快照算不出来不能拖垮整个 state（面板打不开比少一块数据更糟）
        return { error: String(error?.message ?? error) }
      }
    })(),
    // 客户端「停在哪个模型」（身份键）：客户端选了一个具体模型、把接管关掉时记下的
    pinnedModelKey: db.settings.pinnedModelKey || null,
    // 客户端能否拨开关：清单里那个虚拟 AutoThink 是否存在（用户真有个同名的供给时
    // 虚拟模型让位，界面上的提示跟着诚实地消失）。判定与网关同一份
    virtualAutoThink:
      AUTO_ROUTE_CLIENT_SWITCH &&
      autoThinkIntent(AUTO_THINK_MODEL, inv.routeableOffers(db)) === 'virtual',
    // 漂移监视器快照（真实速度/基线/降级名单/最近转移）+ 轮巡状态：诊断页展示。
    // 纯读缓存（tick 每分钟算一次），这里不重算
    drift: driftWatcherHook?.snapshot?.() ?? null,
    probePatrol: autoProbeHook?.snapshot?.() ?? null,
    // 故障转移：上报令牌（给外部监控系统的接入配置）+ 活跃上报清单。
    // 读状态时顺手把到期记录标记成 expired（幂等，纯内存判断 + 有变化才写）
    failover: (() => {
      expireFaultReports(db.failover)
      return {
        token: db.settings.failoverToken,
        holdMs: FAULT_HOLD_MS,
        active: activeReports(db.failover),
        reports: (db.failover?.reports || []).slice(-20).reverse(),
      }
    })(),
    // 看板结论句的档位：与 decisionMode 分开存，概览页自己那条三档条改的就是它
    headlineMode: normalizeDecisionMode(db.settings.headlineMode),
    headlineModeText: describeDecisionMode(db.settings.headlineMode),
    // 看板第二句（全场冠军行）的档位：与 headlineMode 分开存
    championMode: normalizeDecisionMode(db.settings.championMode),
    dataDir: store.dataDir(),
    // 「到期需要你验证一次」的结构化通知：两端通知中心直接渲染这一份
    verifyNotices: inv.verifyNoticesOf(db.providers),
    // 令牌与余额挂在站点上：它们是「一个后台账号一套」，跟下面挂几个 Key 无关
    // 顺序按 sortOrder（站点卡上的上移/下移），没设过的按创建时间兜底
    providers: [...db.providers]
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
        // 余额探底（≤ 0.01）：整站供给已离场，前端照这个画红徽章，别在前端再算一遍阈值
        balanceDepleted: inv.balanceDepleted(p),
        // 令牌可用性：'ok' / 'invalid' / null（还没验过）
        tokenStatus: p.tokenStatus ?? null,
        tokenStatusAt: p.tokenStatusAt ?? null,
        quotaRemaining: typeof p.quotaRemaining === 'number' ? p.quotaRemaining : null,
        currency: p.currency || 'CNY',
        quotaUpdatedAt: p.quotaUpdatedAt ?? null,
        // 免费池里这个站有哪几个模型（卡片上标「免费 N」）
        freeModels: freeOffers
          .filter((o) => o.providerId === p.id)
          .map((o) => o.upstreamName || o.modelKey || '')
          .filter(Boolean),
      })),
    credentials: db.credentials.map((c) => ({
      id: c.id,
      providerId: c.providerId,
      label: c.label,
      group: c.group || '',
      tail: c.tail,
      expiresAt: c.expiresAt,
    })),
    offers: liveOffers,
    // 分组 → 模型清单（见上面 modelsByGroup 的注释；与 offers 的区别是含被忽略的供给）
    modelsByGroup,
    // Key → 模型清单：密钥面板那行「总 / 忽略 / 可用」点开的弹窗用它。
    // 和 modelsByGroup 同一份 entry、同一个口径，只是换了索引键。
    modelsByCredential,
    // 模型合并的当前结果与「疑似未合并」建议（纯函数，前端只负责展示）
    modelMerge: mergeView,
    /**
     * 名字 → 身份键，以及 身份键 → 展示名。
     *
     * 前端各处（用量、基准价、忽略模型）本来各有一份「模型名」，合并之后
     * 必须能落到同一个键上才不会又拆成两行。前端没有归一的实现（也不该有第二份），
     * 所以由后端把这张索引算出：前端只查表，口径永远只有一份。
     */
    modelIdentity: (() => {
      const map = {}
      const aliasTable = db.settings?.modelAliases || {}
      const add = (name) => {
        const raw = String(name || '').trim()
        if (!raw) return
        const id = inv.modelIdentityKey(raw, aliasTable)
        if (!id) return
        map[raw.toLowerCase()] = id
        // 归一后的键自己去查一次：前端拿到的可能是身份键本身
        if (!map[id]) map[id] = id
      }
      for (const offer of db.offers) add(offer.modelKey || offer.upstreamName)
      for (const key of Object.keys(benchmarks)) add(key)
      for (const name of db.settings?.ignoredModels || []) add(name)
      for (const name of Object.keys(aliasTable)) add(name)
      return map
    })(),
    /** 身份键 → 给人看的名字（合并组用组内公认写法，单条就是它自己） */
    modelDisplay: (() => {
      const map = {}
      for (const group of mergeView.groups) map[group.id] = group.display || group.id
      return map
    })(),
    // 全部模型（含被忽略的）与覆盖站点数：忽略模型弹窗要用，不能从过滤后的 offers 推
    modelIndex: (() => {
      const counts = new Map()
      for (const offer of db.offers) {
        if (offer.delistedAt) continue
        const key = offer.modelKey || offer.upstreamName || ''
        if (!key) continue
        counts.set(key, (counts.get(key) || 0) + 1)
      }
      return [...counts.entries()]
        .map(([name, sites]) => ({ name, sites }))
        .sort((a, b) => a.name.localeCompare(b.name))
    })(),
    // 免费池：与付费侧完全隔离。两栏数据分开给，前端不用自己筛。
    // relay 已经由 rankFreePool 排好序并带上 gate / daysLeft——
    // 服务端和前端共用同一份判定，避免两套阈值漂移。
    freePool: {
      relay: rankFreePool({
        offers: freeOffers,
        scores: scoreMap,
        benchmarks,
        depletedProviderIds: new Set(db.providers.filter(inv.balanceDepleted).map((p) => p.id)),
        crossPane: db.settings.freeCrossPane || 'remaining',
      }).map((row) => ({
        ...row.offer,
        score: row.score,
        gate: row.gate,
        daysLeft: row.daysLeft,
      })),
      // 平台侧数据来自 core/platforms（独立文件 free.json）
      ...(await freePlatformState()),
      crossPane: db.settings.freeCrossPane || 'remaining',
      allowPaidFallback: Boolean(db.settings.allowPaidFallback),
    },
    benchmarks,
    reference: { asOf: REFERENCE_AS_OF, list: listReference() },
    // 预置目录：只是「省打字」的辅助，不参与逻辑
    catalog: { sites: listPresetSites(), platforms: listPresetPlatforms() },
    ranked: rankedWithCache,
    unpriced,
    decisions,
    // 当前峰谷时段：界面据此给「峰 / 谷」小方框上色，和每条供给的实际计价同源
    slot: peakSlot,
    summary,
    headline: topLine,
    // 全场冠军：全部模型各自「能登场」的牌合在一起按 championMode 比出的第一名
    champion: pricing.decisionChampion({ decisions, settings: db.settings }),
    // 结论句里可点的模型下拉：本机未忽略且填了价格的模型，带可用供给数
    headlineModels,
    leaderboards,
    usageToday: { day: usageTodayAll.days[0] || null, ...usageTodayAll.totals },
    usageRanges: {
      today: { day: usageTodayAll.days[0] || null, ...usageTodayAll.totals },
      d7: usage7All.totals,
      d30: usage30All.totals,
    },
    // 站点原始走账清单：真实实付单价、台账校验差异、同模型谁真的便宜。
    // 与 ranked（挂牌 blended，不算缓存价）是两个口径，前端要分开标——
    // 混着显示会重现「GPT 看着比 DeepSeek 便宜」那个结论错误
    ledger: buildLedgerView(db, { days: 7 }),
    siteRanking,
    scores,
    // 出口自检：决策页顶部的状态条与「这批失败是谁的」结论都读这一份。
    // 只给最新一轮 + 结论，不把 50 轮历史塞进每次 15 秒轮询的响应里。
    egress: (() => {
      const latest = db.egress?.latest || null
      if (!latest) return null
      const since = Date.now() - 10 * 60_000
      const failures = (db.routing || [])
        .filter((r) => Date.parse(r.ts || '') >= since)
        .flatMap((r) => (r.failures || []).map((f) => ({ ...f, ts: r.ts })))
      return {
        latest,
        verdict: judgeEgress(latest),
        layer: worstEgressLayer(latest),
        attribution: attributeFailures({ record: latest, failures }),
        // 用户点过「重新累积」的供给：界面要能标出来「这条的账是从 X 点重新算的」
        evidenceReset: db.evidenceReset || {},
      }
    })(),
    probeTotal: db.probes.length,
    gateway: (() => {
      const nativeKeyIds = inv.normalizeNativeProviderKeyIds(db.settings.nativeProviderKeyIds, db.settings.nativeProviderKeyId)
      const nativeEffectiveIds = inv.resolveNativeProviderKeyIds(db.settings)
      const nativeMode = inv.normalizeNativeProviderMode(db.settings.nativeProviderMode)
      // per-key 模式下主 Key 整个概念不生效：不解析、不标记（避免 UI 误显示「已选主 Key」）
      const mergedPrimaryId = nativeMode === 'merged' ? inv.resolveMergedPrimaryKeyId(db.settings) : null
      return {
      enabled: Boolean(db.settings.gateway?.enabled),
      keys: (db.settings.gateway?.keys || []).map((k) => {
        const access = k.modelAccess || null
        return {
          id: k.id,
          name: k.name,
          // 明文：面板要能一键复制（这是既有行为，不是本次新增的出口）
          key: k.key,
          enabled: k.enabled,
          monthlyTokenLimit: k.monthlyTokenLimit ?? null,
          // 输出模型选择模式：manual = 人工勾选，optionalSmart = 智能决策里勾子集，
          // smart（含旧数据）= 智能决策全量。
          modelAccessMode: inv.gatewayKeyModelMode(k),
          modelAccess: access,
          // 概要：插件那条 provider 会被这把 Key 的模型范围限制成什么样
          modelAccessSummary: access && access.enabled
            ? {
                enabled: true,
                models:
                  (Array.isArray(access.models) ? access.models.length : 0) +
                  (Array.isArray(access.scopes) ? access.scopes.length : 0),
              }
            : { enabled: false, models: null },
          note: k.note || '',
          createdAt: k.createdAt,
          // 用户有没有明确勾它（严格：只认设置里的数组）
          nativeSelected: nativeKeyIds.includes(String(k.id)),
          // 实际会不会用它（含「空数组时自动挑第一把」的回落）
          nativeEffective: nativeEffectiveIds.includes(String(k.id)),
          // merged 模式下，是不是那把负责发请求的主 Key
          mergedPrimary: Boolean(mergedPrimaryId) && String(k.id) === mergedPrimaryId,
        }
      }),
      // 插件自动注册的 provider 用哪些 Key（只有 id，没有明文）
      nativeProviderKeyIds: nativeKeyIds,
      nativeProviderKeyEffectiveIds: nativeEffectiveIds,
      // 兼容旧的单值口径（老插件读这个）
      nativeProviderKeyId: nativeKeyIds[0] || null,
      nativeProviderKeyEffectiveId: nativeEffectiveIds[0] || null,
      // 输出到 DSH 的那条 provider 叫什么（生效值；没设置就是默认，绝不回 null）
      nativeProviderId: inv.resolveNativeProviderId(db.settings),
      nativeProviderName: inv.resolveNativeProviderName(db.settings),
      // per-key：每把 Key 一条 provider；merged：合并成一条，只有主 Key 发请求
      nativeProviderMode: nativeMode,
      nativeProviderMergedKeyId: db.settings.nativeProviderMergedKeyId || null,
      nativeProviderMergedKeyEffectiveId: mergedPrimaryId,
      // 全局「对外输出」：面板按这个形状回显（缺省 = 全部）
      expose: inv.normalizeGatewayExpose(db.settings.gateway?.expose),
      modelOptions: (() => {
        const providers = new Map(db.providers.map((p) => [p.id, p.name]))
        const sites = new Map()
        for (const decision of decisions) {
          for (const candidate of decision.candidates || []) {
            if (!candidate.providerId) continue
            let site = sites.get(candidate.providerId)
            if (!site) {
              site = {
                id: candidate.providerId,
                name: providers.get(candidate.providerId) || candidate.providerName || candidate.providerId,
                groups: new Map(),
              }
              sites.set(candidate.providerId, site)
            }
            const groupName = candidate.group || '未分组'
            let group = site.groups.get(groupName)
            if (!group) {
              group = { name: groupName, models: new Map() }
              site.groups.set(groupName, group)
            }
            group.models.set(decision.modelKey, {
              id: decision.modelKey,
              name: decision.display || decision.modelKey,
            })
          }
        }
        return {
          sites: [...sites.values()]
            .map((site) => ({
              ...site,
              groups: [...site.groups.values()]
                .map((group) => ({ ...group, models: [...group.models.values()].sort((a, b) => a.name.localeCompare(b.name)) }))
                .sort((a, b) => a.name.localeCompare(b.name)),
            }))
            .sort((a, b) => a.name.localeCompare(b.name)),
        }
      })(),
      }
    })(),
    usage,
    // 局域网访问面板：开关在 settings.lanPanel，实际绑没绑在 daemon 侧（lanHook）
    lan: (() => {
      const panel = db.settings.lanPanel || {}
      const host = lanHook?.status?.() || {}
      return {
        enabled: Boolean(panel.enabled),
        token: panel.token || null,
        address: host.address || panel.address || null,
        url: host.url || null,
        open: Boolean(host.open),
        error: host.error || null,
      }
    })(),
    routing: (db.routing || []).slice(-40).reverse(),
  }
  // 轻量版：自动刷新轮询用，砍掉最大的两块（scores 73KB / decisions 20KB），
  // 前端把这两项沿用旧值——比价/决策页轮询时仍走完整版
  if (light) {
    // 只裁 decisions（每模型候选表，最大的一块）。scores 要保留：概览 / 探针 /
    // 网关页和通知中心都从它派生健康状态，裁掉的话停在这些页时 15 秒轮询
    // 永远不更新评分，界面上「可疑/过期」的标记一挂就是一整个会话。
    delete result.decisions
  }
  return result
}

const routes = []

/** 审计目录：与 db.json 同层（~/.manage-api/audit），不塞进 db */
function auditDirPath() {
  return join(store.dataDir(), 'audit')
}

/**
 * 落一条审计。**同步返回、异步写盘**：审计丢一条比请求变慢可接受得多。
 * 只在写操作上调用（GET 由 auditEntryFromRequest 直接回 null）。
 */
// 超期审计（>90 天）清理：启动时一次、之后每天一次；定时器 unref，不挡退出
void pruneAudit({ dir: auditDirPath() })
{
  const timer = setInterval(() => void pruneAudit({ dir: auditDirPath() }), 24 * 60 * 60 * 1000)
  if (timer && typeof timer.unref === 'function') timer.unref()
}

function recordAuditFromRequest({ req, method, pathname, body, error = null, ms = null }) {
  try {
    const entry = auditEntryFromRequest({
      method,
      pathname,
      body,
      ok: !error,
      error: error ? (error && error.message ? error.message : String(error)) : '',
      ms,
      source: String(req?.headers?.['x-manageapi-source'] || ''),
    })
    if (!entry) return
    void appendAudit(entry, { dir: auditDirPath() })
  } catch (hookError) {
    // 审计自身的 bug 绝不许影响业务请求
    console.error('[audit] 记录失败（不影响主流程）：', hookError && hookError.message ? hookError.message : hookError)
  }
}

function route(method, pattern, handler) {
  routes.push({ method, pattern, handler })
}

// ------------------------------------------------------------------ 基础

/**
 * 审计查询：谁在什么时候改了什么。只读。
 *
 * 默认查最近 7 天、最新在前、最多 200 条。支持按站与动作过滤——
 * 排查「这个站的价格怎么变了」时，先按 providerId 一筛就够了。
 */
/**
 * 可观测性快照：QPS、状态码分布、延迟分位数、每站失败与连续失败。
 *
 * 进程内数据、重启清零（不是台账）。字段名固定，只加不改。
 * 熔断器状态等第三项做完再填，现在给一个 enabled:false 的占位。
 */
route('GET', /^\/api\/metrics$/, async () => {
  const db = await store.readDbCached().catch(() => null)
  return metricsSnapshot({ circuit: circuit.circuitSnapshot(db?.providers || []) })
})

route('GET', /^\/api\/audit$/, async (ctx) => {
  const entries = await readAudit({
    dir: auditDirPath(),
    days: Number(ctx.query.get('days') || 7),
    providerId: String(ctx.query.get('providerId') || ''),
    action: String(ctx.query.get('action') || ''),
    limit: Number(ctx.query.get('limit') || 200),
  })
  return { entries, keepDays: AUDIT_KEEP_DAYS, dir: auditDirPath() }
})

route('GET', /^\/api\/health$/, async () => ({ ok: true, at: new Date().toISOString() }))
route('GET', /^\/api\/instance$/, async (ctx) => instanceInfo({
  port: ctx.req.socket.localPort,
  dataDir: store.dataDir(),
  build: buildStamp(WEB_DIR),
}))
route('GET', /^\/api\/state$/, async (ctx) => buildState({ light: ctx.query.get('light') === '1' }))

/**
 * 一键校准（账单实测价）：只读，单站按需。
 *
 * 为什么不塞进 /api/state：每个站可能有几十个模型 × 每行六七个数，
 * 而这一页是按需看的。塞进 state 等于让每次轮询都背这份数据。
 */
route('GET', /^\/api\/price-calibrate$/, async (ctx) => {
  const db = await store.readDbCached()
  const providerId = String(ctx.query.get('providerId') || '')
  const days = Math.max(1, Math.min(60, Number(ctx.query.get('days')) || 7))
  const report = buildCalibration(db, { providerId, days })
  // 本站网关自己的请求数：站点账单是账号维度，同一把 Key 可能还有别的客户端在用。
  // 按「分组 + 模型」对齐网关用量账本，界面默认只展示本站确实派过的行。
  const gwByGroup = new Map()
  const gwByModel = new Map()
  try {
    const usage = await usageSummary({ days })
    for (const b of usage.buckets || []) {
      if (b.providerId !== providerId) continue
      const n = Number(b.row && b.row.requests) || 0
      if (!n) continue
      const model = String(b.model || '').toLowerCase()
      const group = String(b.group || '').toLowerCase()
      gwByModel.set(model, (gwByModel.get(model) || 0) + n)
      if (group) {
        const key = `${group}\x01${model}`
        gwByGroup.set(key, (gwByGroup.get(key) || 0) + n)
      }
    }
  } catch {
    /* 用量账本读不到不挡账单核对，只是没有「本站请求」这一列 */
  }
  const offerById = new Map((db.offers || []).map((o) => [o.id, o]))
  // 精简：界面只用到这些字段；不带 token、不带账单原文
  return {
    ok: report.ok,
    reason: report.reason || null,
    providerId: report.providerId,
    providerName: report.providerName,
    days: report.days,
    lastDay: report.lastDay,
    stale: report.stale,
    thresholdPct: report.thresholdPct,
    needsCalibration: report.needsCalibration,
    // 单位信息必须一起回：标价是人民币/Mtok，实付是站点记账单位，
    // 不换算就相除会把汇率混进差异里
    unitBlocked: Boolean(report.unitBlocked),
    unitReason: report.unitReason || null,
    models: (report.models || []).map((m) => {
      const offer = offerById.get(m.offerId)
      const name = String(
        (offer && (offer.modelKey || offer.upstreamName)) || m.modelKey || m.upstreamName || '',
      ).toLowerCase()
      const group = String(m.group || (offer && offer.group) || '').toLowerCase()
      return {
        modelKey: m.modelKey,
        group: m.group,
        listedIn: m.listedIn,
        listedOut: m.listedOut,
        listedUnit: m.listedUnit,
        billedIn: m.billedIn,
        billedOut: m.billedOut,
        billedUnit: m.billedUnit,
        billedInCny: m.billedInCny,
        billedOutCny: m.billedOutCny,
        rate: m.rate,
        rateSource: m.rateSource,
        unitReason: m.unitReason,
        inPct: m.inPct,
        outPct: m.outPct,
        discount: m.discount,
        requests: m.requests,
        // 本站网关同窗口派过的次数（分组口径）；0 = 这段账单不是本网关产生的
        gatewayRequests: group ? gwByGroup.get(`${group}\x01${name}`) || 0 : gwByModel.get(name) || 0,
        gatewayRequestsModel: gwByModel.get(name) || 0,
      }
    }),
  }
})

/** 标价变更记录（只读）：同步时发现站点改价就会记一条。 */
route('GET', /^\/api\/price-changes$/, async (ctx) => {
  const db = await store.readDbCached()
  const days = Math.max(1, Math.min(365, Number(ctx.query.get('days')) || 30))
  const limit = Math.max(1, Math.min(500, Number(ctx.query.get('limit')) || 200))
  const providerId = String(ctx.query.get('providerId') || '')
  const rows = listPriceChanges(db, { days, limit, providerId })
  return { ok: true, days, count: rows.length, changes: rows }
})

// 最近的活动（首屏用）：不订阅，拿一次快照就够画「刚才发生了什么」
// ------------------------------------------------------------ 数据导出
//
// 用户 2026-11-02 的需求：用量、诊断、路由历史这些**留档/分析**用得上，
// 现在只能手抄。导出成 CSV（表格工具直接开）或 JSON（脚本处理）。
//
// 刻意不导出：凭据明文、adminToken、master.key —— 导出物是要发出去/存起来的，
// 带上这些等于把全部上游 Key 送人。要备份完整配置走「备份」那条路（带加密）。
const EXPORT_DATASETS = {
  usage: { label: '用量', build: (db) => null, async: true },
  routing: { label: '路由历史', build: (db) => (db.routing || []).slice(-2000) },
  faults: { label: '故障与错误', build: (db) => ({ events: db.faultEvents || [], signals: db.faultSignals || [], errorbook: db.errorbook || {} }) },
  probes: { label: '探针记录', build: (db) => (db.probes || []).slice(-2000) },
  offers: { label: '供给与报价', build: (db) => buildOfferExport(db) },
}

route('GET', /^\/api\/export\/([a-z]+)$/, async (ctx) => {
  const name = ctx.params[0]
  const ds = EXPORT_DATASETS[name]
  if (!ds) throw new HttpError(404, `没有这个导出集：${name}（可选 ${Object.keys(EXPORT_DATASETS).join(' / ')}）`)
  const db = await store.readDb()
  const format = String(ctx.query.get('format') || 'csv')
  // 用量存在独立的 usage.json（不在 db.json 里），要异步读
  const rows = ds.async ? await buildUsageExport() : ds.build(db)
  const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19)

  if (format === 'json') {
    const { res } = ctx
    res.writeHead(200, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Disposition': `attachment; filename="manage-api-${name}-${stamp}.json"`,
    })
    res.end(JSON.stringify(rows, null, 2))
    return undefined
  }

  // CSV：列取所有行键的并集（不同行字段可能不同，比如失败记录没有 ttft）
  const list = Array.isArray(rows) ? rows : [rows]
  const cols = []
  const seen = new Set()
  for (const row of list.slice(0, 200)) {
    for (const k of Object.keys(row || {})) {
      if (seen.has(k)) continue
      seen.add(k)
      cols.push(k)
    }
  }
  const cell = (v) => {
    if (v === null || v === undefined) return ''
    const s2 = typeof v === 'object' ? JSON.stringify(v) : String(v)
    // CSV 转义：含逗号/引号/换行必须括起来并把引号翻倍
    return /[",\n\r]/.test(s2) ? `"${s2.replace(/"/g, '""')}"` : s2
  }
  const csv = [cols.join(','), ...list.map((row) => cols.map((c) => cell(row?.[c])).join(','))].join('\n')
  const { res } = ctx
  res.writeHead(200, {
    'Content-Type': 'text/csv; charset=utf-8',
    // BOM：Excel 打开中文不乱码（没有它就是乱码，实测很常见）
    'Content-Disposition': `attachment; filename="manage-api-${name}-${stamp}.csv"`,
  })
  res.end('\uFEFF' + csv)
  return undefined
})

/**
 * 用量展开成扁平行（每行一个 天 × 供给 的聚合）。
 *
 * 数据在独立的 usage.json（core/ledger/usage.js 管的），不在 db.json 里。
 * 复合键是 `keyId|providerId|model`（竖线分隔，不是 \u0001 —— 那是老格式）。
 */
async function buildUsageExport() {
  const usage = await usageLib.readUsage()
  const db = await store.readDb()
  const providers = new Map((db.providers || []).map((p) => [p.id, p.name]))
  const models = new Map()
  for (const o of db.offers || []) {
    for (const key of [o.modelKey, o.upstreamName]) {
      if (key && !models.has(key)) models.set(key, o.modelKey || o.upstreamName)
    }
  }
  const out = []
  for (const [day, buckets] of Object.entries(usage?.days || {})) {
    for (const [key, v] of Object.entries(buckets || {})) {
      // 兼容两种分隔符：新库用 `\u0001`，老库用 `|`
      const parts = String(key).includes('\u0001') ? String(key).split('\u0001') : String(key).split('|')
      const providerId = parts.length >= 3 ? parts[1] : ''
      const model = parts.length >= 3 ? parts[2] : parts[1] || ''
      out.push({
        day,
        provider: providers.get(providerId) || providerId || '',
        model: models.get(model) || model || '',
        requests: v.requests || 0,
        errors: v.errors || 0,
        input: v.input || 0,
        output: v.output || 0,
        cached: v.cached || 0,
        reasoning: v.reasoning || 0,
      })
    }
  }
  return out
}

/** 供给展开成扁平行（含价格，方便自己算账） */
function buildOfferExport(db) {
  const providers = new Map((db.providers || []).map((p) => [p.id, p.name]))
  return (db.offers || []).map((o) => ({
    offerId: o.id,
    provider: providers.get(o.providerId) || o.providerId,
    group: o.group || '',
    model: o.modelKey || o.upstreamName || '',
    upstreamName: o.upstreamName || '',
    inPrice: o.inPrice ?? '',
    outPrice: o.outPrice ?? '',
    enabled: o.enabled === false ? 'no' : 'yes',
  }))
}

// ------------------------------------------------------------ 全局搜索
//
// 一个输入框搜遍：站点 / 模型 / 分组 / Key / 路由组 / 错误指纹。
//
// 为什么需要（用户 2026-11-02 的痛点）：每个页面各有一个搜索框，
// 但想找「glm 这个模型在我这儿到底什么状况」得分别去站点、决策、探针、
// 用量各搜一遍。跨页搜是纯收益、不改变任何判定逻辑——只读不写。
//
// 返回结构统一成 { type, title, subtitle, tab, anchor }，
// 前端据此跳页并可选高亮。tab 是本项目的视图 id（overview/monitor/...）。
route('GET', /^\/api\/search$/, async (ctx) => {
  const q = String(ctx.query.get('q') || '').trim().toLowerCase()
  if (!q) return { q: '', hits: [] }
  const db = await store.readDb()
  const hits = []
  const hit = (type, title, subtitle, tab, extra = {}) => {
    if (hits.length >= 60) return
    hits.push({ type, title, subtitle: subtitle || '', tab, ...extra })
  }
  const match = (text) => String(text || '').toLowerCase().includes(q)

  // 站点
  for (const p of db.providers || []) {
    if (match(p.name) || match(p.baseUrl))
      hit('站点', p.name, p.baseUrl, 'monitor', { providerId: p.id })
  }

  // 凭据（只露尾号，不露明文）
  for (const c of db.credentials || []) {
    const prov = (db.providers || []).find((p) => p.id === c.providerId)
    if (match(c.label) || match(c.tail) || match(`${prov?.name || ''} ${c.label}`))
      hit('凭据', `${prov?.name || '?'} · ${c.label}`, `尾号 …${c.tail || '?'}`, 'monitor', {
        providerId: c.providerId,
      })
  }

  // 模型 / 分组（从供给里取，去重）
  const seenModel = new Set()
  const seenGroup = new Set()
  for (const o of db.offers || []) {
    const model = o.modelKey || o.upstreamName
    if (model && match(model) && !seenModel.has(model)) {
      seenModel.add(model)
      const prov = (db.providers || []).find((p) => p.id === o.providerId)
      hit('模型', model, prov?.name || '', 'decision', { model })
    }
    if (o.group && match(o.group) && !seenGroup.has(o.group)) {
      seenGroup.add(o.group)
      hit('分组', o.group, (db.providers || []).find((p) => p.id === o.providerId)?.name || '', 'decision')
    }
  }

  // 路由组
  for (const g of normalizeRouteGroups(db.settings.routeGroups).groups) {
    if (match(g.name) || g.models.some((m) => match(m)))
      hit('路由组', g.name, `${g.models.length} 个模型 · ${algoOf(g.algo).label}`, 'route')
  }

  // 错误指纹（诊断页的 errorbook）
  for (const [fp, entry] of Object.entries(db.errorbook || {})) {
    const msg = String(entry?.sample || entry?.message || entry?.lastMessage || '')
    if (match(msg) || match(fp))
      hit('错误指纹', (entry?.kind || fp).slice(0, 40), msg.slice(0, 80), 'diagnosis')
  }

  // 网关 Key（只露名字+尾号）
  for (const k of db.settings.gateway?.keys || []) {
    if (match(k.name))
      hit('网关 Key', k.name, `尾号 …${String(k.key || '').slice(-6)}`, 'gateway')
  }

  return { q: ctx.query.get('q'), hits }
})

// ------------------------------------------------------------ 路由组（2026-11-02）
//
// 一个组 = 一组模型 + 组级算法。自动路由按 activeId 指向的那个组工作。
// 为什么给独立端点而不是塞进 PATCH /api/settings：组的增删改是**结构化操作**
// （要生成 id、去重、校验成员上限），塞进通用 settings 合并逻辑里迟早把
// 一个半成品组写进库。这里每个动作都过一次 normalize。
route('GET', /^\/api\/route-groups$/, async () => {
  const db = await store.readDb()
  const norm = normalizeRouteGroups(db.settings.routeGroups)
  return {
    ...norm,
    active: activeGroupOf(norm),
    algos: GROUP_ALGOS,
    options: {
      firstToken: FIRST_TOKEN_OPTIONS,
      allBusy: ALL_BUSY_OPTIONS,
      context: CONTEXT_OPTIONS,
      sessionKeep: SESSION_KEEP_OPTIONS,
      modelList: MODEL_LIST_OPTIONS,
      effort: EFFORT_OPTIONS,
      effortLevel: EFFORT_LEVEL_OPTIONS,
    },
  }
})

route('POST', /^\/api\/route-groups$/, async (ctx) => {
  const body = ctx.body || {}
  let created = null
  await store.mutate(async (db) => {
    const norm = normalizeRouteGroups(db.settings.routeGroups)
    created = newRouteGroup(
      { name: body.name || '新路由组', models: body.models || [], algo: body.algo },
      norm.groups,
    )
    if (norm.groups.length >= 12) throw new HttpError(400, '最多 12 个路由组')
    norm.groups.push(created)
    // 新建的组如果是第一个，自动设为生效——否则用户建完了发现「没反应」
    if (!norm.activeId) norm.activeId = created.id
    db.settings.routeGroups = norm
  })
  return { group: created }
})

route('PATCH', /^\/api\/route-groups\/([\w-]+)$/, async (ctx) => {
  const id = ctx.params[0]
  const body = ctx.body || {}
  let updated = null
  await store.mutate(async (db) => {
    const norm = normalizeRouteGroups(db.settings.routeGroups)
    const group = norm.groups.find((g) => g.id === id)
    if (!group) throw new HttpError(404, `没有这个路由组：${id}`)
    if (body.name !== undefined) group.name = String(body.name).trim() || group.name
    if (body.models !== undefined) group.models = Array.isArray(body.models) ? body.models : group.models
    if (body.algo !== undefined) group.algo = String(body.algo)
    // Magpie 那套组级设置：原样透传，靠 normalizeRouteGroups 校验合法性
    for (const field of [
      'patterns',
      'modelListMode',
      'firstTokenMs',
      'allBusyMs',
      'contextMode',
      'contextCustom',
      'sessionKeep',
      'effort',
      'effortLevel',
      'weights',
    ]) {
      if (body[field] !== undefined) group[field] = body[field]
    }
    // 过一遍归一化：成员去重/限量、算法回落合法值
    db.settings.routeGroups = normalizeRouteGroups(norm)
    updated = db.settings.routeGroups.groups.find((g) => g.id === id)
  })
  return { group: updated }
})

route('DELETE', /^\/api\/route-groups\/([\w-]+)$/, async (ctx) => {
  const id = ctx.params[0]
  await store.mutate(async (db) => {
    const norm = normalizeRouteGroups(db.settings.routeGroups)
    norm.groups = norm.groups.filter((g) => g.id !== id)
    // 删掉的正好是生效组 → 清空 activeId，回到「全场」
    if (norm.activeId === id) norm.activeId = null
    db.settings.routeGroups = norm
  })
  return { ok: true }
})

/** 切换生效组。activeId 传 null/空 = 不启用任何组（回到全场） */
route('POST', /^\/api\/route-groups\/active$/, async (ctx) => {
  const body = ctx.body || {}
  const wanted = typeof body.id === 'string' && body.id ? body.id : null
  let result = null
  await store.mutate(async (db) => {
    const norm = normalizeRouteGroups(db.settings.routeGroups)
    if (wanted && !norm.groups.some((g) => g.id === wanted)) {
      throw new HttpError(404, `没有这个路由组：${wanted}`)
    }
    norm.activeId = wanted
    db.settings.routeGroups = norm
    result = activeGroupOf(norm)
  })
  return { active: result }
})

route('GET', /^\/api\/activity$/, async (ctx) => ({
  seq: activitySeq,
  items: recentActivity(Number(ctx.query.get('limit')) || 60),
}))

/**
 * 实时活动流（SSE）。
 *
 * 为什么不复用轮询：路由图要的是「谁正在派给谁」的**瞬时**状态，
 * 轮询 1 秒一次既不够快、又白烧 CPU；SSE 一条长连接推一帧就是一行数据。
 *
 * 为什么用 `retry` + 心跳：中间隔了代理/休眠时连接会静默断掉，
 * 没有心跳前端就永远停在最后一帧；`retry` 让浏览器自己重连。
 */
route('GET', /^\/api\/activity\/stream$/, async (ctx) => {
  const { req, res } = ctx
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    // 明确关掉 nginx 之类的缓冲：否则帧会攒一批才吐，实时性没了
    'X-Accel-Buffering': 'no',
  })
  res.write('retry: 3000\n\n')
  // 首帧把游标和最近的历史发过去：前端据此补齐「断线期间漏掉的」
  res.write(`event: hello\ndata: ${JSON.stringify({ seq: activitySeq, items: recentActivity(40) })}\n\n`)

  const send = (entry) => {
    res.write(`data: ${JSON.stringify(entry)}\n\n`)
  }
  activitySubscribers.add(send)

  // 心跳：15 秒一个注释行，既保活又不会污染前端的 data 解析
  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n')
    } catch {
      /* 连接已断，close 会来收尾 */
    }
  }, 15_000)
  heartbeat.unref?.()

  const cleanup = () => {
    clearInterval(heartbeat)
    activitySubscribers.delete(send)
  }
  req.on('close', cleanup)
  res.on('close', cleanup)
  return undefined // 已经自己写完了，别再让上层 json()
})

/**
 * 模型能力清单：给「模型能力」编辑面板用。
 *
 * 与 `/v1/models` 同一套计算（同一份 displayNames/vision/facts/overrides），
 * 所以面板看到的就是客户端会拿到的值；`overrides` 单独给出，供面板回显「覆盖中」。
 */
route('GET', /^\/api\/model-capabilities$/, async () => {
  const db = await store.readDbCached()
  const metaCtx = {
    displayNames: displayNamesOf(db.offers || []),
    visionModels: collectVisionModels(db),
    modelFacts: collectModelFacts(db),
    modelOverrides: sanitizeModelOverrides(db.settings.modelOverrides),
  }
  const ids = [...new Set((db.offers || []).map((o) => o && o.modelKey).filter(Boolean))].sort()
  return {
    models: ids.map((id) => {
      const meta = modelMetaFor(id, metaCtx)
      return {
        id,
        name: meta.name || id,
        contextWindow: meta.context_window ?? null,
        maxTokens: meta.max_tokens ?? null,
        inputModalities: Array.isArray(meta.input_modalities) ? meta.input_modalities : null,
        reasoningEfforts: Array.isArray(meta.reasoning_efforts) ? meta.reasoning_efforts : meta.reasoning === true ? [] : null,
        source: meta.capability_source || 'unknown',
      }
    }),
    overrides: metaCtx.modelOverrides,
  }
})

route('PATCH', /^\/api\/settings$/, async (ctx) => {
  let lanPanelAfter = null
  await store.mutate(async (db) => {
    const { fxUsdCny, blendInputWeight } = ctx.body
    if (fxUsdCny !== undefined) {
      const v = Number(fxUsdCny)
      if (!Number.isFinite(v) || v <= 0) throw new HttpError(400, '汇率必须是正数')
      // 手工填汇率 = 手动模式，自动任务不再覆盖
      db.settings.fx = { ...fxLib.ensureFx(db.settings), rates: { ...fxLib.ensureFx(db.settings).rates, CNY: v }, manual: true, source: 'manual', updatedAt: new Date().toISOString() }
      db.settings.fxUsdCny = v
    }
    // fxAuto: true → 恢复自动拉取
    if (ctx.body.fxAuto === true) {
      const fx = fxLib.ensureFx(db.settings)
      fx.manual = false
      db.settings.fx = fx
      db.settings.fxUsdCny = fx.rates.CNY
    }
    // 输出到 DSH 的 provider 名字（用户可改）：键名进 profile 的 providers[<id>]，显示名进 DSH 界面。
    // 键名冲突检测只能在插件侧做（后端看不到 profile 里别人的 provider），这里只管格式。
    if (ctx.body.nativeProviderId !== undefined) {
      const value = String(ctx.body.nativeProviderId || '').trim()
      if (!inv.NATIVE_PROVIDER_ID_RE.test(value)) {
        throw new HttpError(400, 'provider 键名只能用小写字母/数字/连字符（1~40 个字符，不能以连字符开头）')
      }
      db.settings.nativeProviderId = value
    }
    if (ctx.body.nativeProviderName !== undefined) {
      const value = String(ctx.body.nativeProviderName || '').trim()
      if (!value) throw new HttpError(400, 'provider 显示名不能为空')
      if (value.length > inv.NATIVE_PROVIDER_NAME_MAX) {
        throw new HttpError(400, `provider 显示名最多 ${inv.NATIVE_PROVIDER_NAME_MAX} 个字符`)
      }
      db.settings.nativeProviderName = value
    }
    // 原生 provider 模式：per-key（每把 Key 一条）| merged（合并成一条，用主 Key 发请求）
    if (ctx.body.nativeProviderMode !== undefined) {
      const mode = String(ctx.body.nativeProviderMode || '').trim()
      if (!inv.NATIVE_PROVIDER_MODES.includes(mode)) {
        throw new HttpError(400, `未知的原生 provider 模式：${ctx.body.nativeProviderMode}（只支持 per-key / merged）`)
      }
      db.settings.nativeProviderMode = mode
    }
    // 插件自动注册的那条 provider 用哪些 Key（存 id，绝不存明文）。
    // 多选：每把 Key 各写一条 provider；空数组 = 自动挑第一把可用。
    if (ctx.body.nativeProviderKeyIds !== undefined || ctx.body.nativeProviderKeyId !== undefined) {
      const wanted = inv.normalizeNativeProviderKeyIds(ctx.body.nativeProviderKeyIds, ctx.body.nativeProviderKeyId)
      const keys = Array.isArray(db.settings.gateway?.keys) ? db.settings.gateway.keys : []
      const missing = wanted.filter((id) => !keys.some((k) => k && String(k.id) === id))
      if (missing.length) throw new HttpError(400, `没有这把 Key：${missing.join(', ')}`)
      db.settings.nativeProviderKeyIds = wanted
      // 旧单值字段一起维护，老客户端/老插件读它也能对
      db.settings.nativeProviderKeyId = wanted[0] || null
    }
    // merged 模式的主 Key：只有该模式下才校验与落库；per-key 下按约定忽略，不报错
    if (ctx.body.nativeProviderMergedKeyId !== undefined) {
      const mode = inv.normalizeNativeProviderMode(db.settings.nativeProviderMode)
      if (mode === 'merged') {
        const raw = ctx.body.nativeProviderMergedKeyId
        const wanted = raw === null || raw === undefined ? '' : String(raw).trim()
        if (wanted) {
          const keys = Array.isArray(db.settings.gateway?.keys) ? db.settings.gateway.keys : []
          if (!keys.some((k) => k && String(k.id) === wanted)) throw new HttpError(400, `没有这把 Key：${wanted}`)
          db.settings.nativeProviderMergedKeyId = wanted
        } else {
          db.settings.nativeProviderMergedKeyId = null
        }
      }
    }
    // 分组别名（整体替换）：只影响展示，不写回 offer.group
    if (ctx.body.groupAliases !== undefined) {
      db.settings.groupAliases = inv.sanitizeGroupAliases(ctx.body.groupAliases)
    }
    if (ctx.body.modelOverrides !== undefined) {
      // 只影响展示/声明，不碰路由与计费；非法值在清洗时丢弃而不是整单拒绝
      if (ctx.body.modelOverrides !== null && (typeof ctx.body.modelOverrides !== 'object' || Array.isArray(ctx.body.modelOverrides))) {
        throw new HttpError(400, 'modelOverrides 必须是对象')
      }
      db.settings.modelOverrides = sanitizeModelOverrides(ctx.body.modelOverrides || {})
    }
    if (blendInputWeight !== undefined) {
      const v = Number(blendInputWeight)
      if (!Number.isFinite(v) || v < 0 || v > 1) throw new HttpError(400, '输入权重必须在 0~1 之间')
      db.settings.blendInputWeight = v
    }
    if (ctx.body.probeIntervalMinutes !== undefined) {
      const v = Number(ctx.body.probeIntervalMinutes)
      if (!Number.isFinite(v) || v < 0) throw new HttpError(400, '探测间隔不能为负')
      db.settings.probeIntervalMinutes = v
    }
    // 漂移监视器（daemon/drift-watcher.js）的可调参数：总开关 / 漂移阈值 /
    // 冷却期 / 试跑窗样本数。只在自动路由开着时工作，这个开关是独立闸门
    if (ctx.body.driftEnabled !== undefined) db.settings.driftEnabled = Boolean(ctx.body.driftEnabled)
    // 上游不认 reasoning_effort 时，是否剥掉该字段重试一次（默认开）
    if (ctx.body.reasoningPassthroughFallback !== undefined) {
      db.settings.reasoningPassthroughFallback = Boolean(ctx.body.reasoningPassthroughFallback)
    }
    // 登录成功、关掉独立浏览器之后，把用户的 Chrome 还回前台（默认开）
    if (ctx.body.activateBrowserOnLoginDone !== undefined) {
      db.settings.activateBrowserOnLoginDone = Boolean(ctx.body.activateBrowserOnLoginDone)
    }
    if (ctx.body.driftThresholdPct !== undefined) {
      const v = Number(ctx.body.driftThresholdPct)
      if (!Number.isFinite(v) || v < 5 || v > 90) throw new HttpError(400, '漂移阈值必须在 5–90 之间（%）')
      db.settings.driftThresholdPct = v
    }
    if (ctx.body.driftCooldownMinutes !== undefined) {
      const v = Number(ctx.body.driftCooldownMinutes)
      if (!Number.isFinite(v) || v < 1 || v > 120) throw new HttpError(400, '冷却期必须在 1–120 分钟之间')
      db.settings.driftCooldownMinutes = v
    }
    if (ctx.body.driftTrialSamples !== undefined) {
      const v = Number(ctx.body.driftTrialSamples)
      if (!Number.isFinite(v) || v < 1 || v > 100) throw new HttpError(400, '试跑窗样本数必须在 1–100 之间')
      db.settings.driftTrialSamples = v
    }
    if (ctx.body.scoreMaxAgeHours !== undefined) {
      const v = Number(ctx.body.scoreMaxAgeHours)
      if (!Number.isFinite(v) || v <= 0) throw new HttpError(400, '评分有效期必须大于 0')
      db.settings.scoreMaxAgeHours = v
    }
    // 定时关闭检测：整表替换，校验收口在 core/gateway/schedule.js。
    // 起止相同直接拒：既不是「不暂停」也不是「全天」，写进库里只会让调度器行为变得靠猜
    if (ctx.body.probePauseWindows !== undefined) {
      const list = ctx.body.probePauseWindows
      if (!Array.isArray(list)) throw new HttpError(400, '暂停时段必须是数组')
      if (list.length > MAX_WINDOWS) throw new HttpError(400, `暂停时段最多 ${MAX_WINDOWS} 段`)
      const windows = []
      for (const item of list) {
        const start = String(item?.start ?? '').trim()
        const end = String(item?.end ?? '').trim()
        if (!isTime(start) || !isTime(end)) {
          throw new HttpError(400, `时段 ${start || '（空）'}~${end || '（空）'} 格式不对，应为 HH:MM`)
        }
        if (start === end) throw new HttpError(400, `时段 ${start}~${end} 起止时间相同，没意义`)
        windows.push({ id: String(item?.id || `${start}-${end}`), start, end })
      }
      // 归一化会顺手去掉重复段（同一段时间存两遍没有意义，只会让「有几段」数不清）
      db.settings.probePauseWindows = normalizeWindows(windows)
    }
    // 两个时钟必须自洽：有效期是「允许错过几轮探测」，间隔比有效期还长的话，
    // 每条供给都会在两次探测之间整段过期（之前踩过：间隔和有效期都是 6 小时，
    // 一到点就集体掉出路由池）。这里直接挡住，别让配置自己打自己。
    // 只在本次真的改了这两项时校验——否则旧配置会卡住其它无关设置
    if (ctx.body.probeIntervalMinutes !== undefined || ctx.body.scoreMaxAgeHours !== undefined) {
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
    if (ctx.body.maxTtftMs !== undefined) {
      // 空串 / null = 不限（0），别把空输入当成「0 毫秒」——那是谁都过不了
      const raw = ctx.body.maxTtftMs
      const v = raw === null || raw === '' ? 0 : Number(raw)
      if (!Number.isFinite(v) || v < 0) {
        throw new HttpError(400, '首字延迟门槛必须是 0（不限）或正数毫秒')
      }
      // 取档收口在这里：不论前端发什么数字，落库的都是 1000~20000 的整档，
      // 否则「20 档」只是界面上的说法，路由读到的还是原始值
      db.settings.maxTtftMs = snapTtftMs(v)
    }
    // 两个档位，同一个校验口径：decisionMode 管路由派活，headlineMode 管看板那句话。
    // 非法值直接 400，不静默回落：一个拼错的档位名若被当成「性价比」，用户会以为
    // 自己在按速度排、实际却在按价格排——静默错配置比报错危险得多。
    for (const key of ['decisionMode', 'headlineMode', 'championMode']) {
      if (ctx.body[key] === undefined) continue
      const v = String(ctx.body[key])
      if (!DECISION_MODES.some((mode) => mode.key === v)) {
        const label =
          key === 'decisionMode' ? '决策侧重' : key === 'headlineMode' ? '看板结论句档位' : '全场冠军档位'
        throw new HttpError(400, `${label}只能是 ${DECISION_MODES.map((mode) => mode.key).join(' / ')}`)
      }
      db.settings[key] = v
      // 自动路由接管中用户切了决策档位：这是显式的意图变更，立刻按新档位
      // 强制重选一次（不受 15% 迟滞约束），否则开关还开着、「正在使用」
      // 却还是旧档位的最优——口径漂了，接管就名存实亡
      if (key === 'decisionMode' && normalizeAutoRoute(db.settings.autoRoute).enabled) {
        const pick = pickAutoRoute(db, { scores: scoresFor(db), benchmarks: await bench.readBenchmarks(), force: true })
        if (pick) applyAutoRoutePick(db.settings, pick)
      }
    }
    // 锁定失败后转移：只能是我们认识的那八档。
    // 理由同下面的决策档位——静默回落会让用户以为「我锁死了」，实际按别的口径在转。
    // 这一档尤其不能猜：猜错就是又一夜把钱烧在别的站上。
    if (ctx.body.lockFailover !== undefined) {
      const v = String(ctx.body.lockFailover)
      if (!LOCK_FAILOVER_MODES.some((mode) => mode.key === v)) {
        throw new HttpError(400, `锁定失败后转移只能是 ${LOCK_FAILOVER_MODES.map((mode) => mode.key).join(' / ')}`)
      }
      db.settings.lockFailover = v
    }
    // 自动路由开关：开启时立刻全场挑选一次并落盘，决策页不用等第一个
    // 请求才有「正在使用」可显示；关闭时清掉挑选记录——模型名只是接管
    // 期间的临时状态，关了还留着会让人误以为它仍在生效
    if (ctx.body.autoRouteEnabled !== undefined) {
      // 开关的记账跑 core/gateway/auto-route.js 那一份：客户端点名 AutoThink 走的是同两个函数，
      // 两边各写一遍「开 / 关」迟早漂（比如关的时候该不该保留 scope）
      if (ctx.body.autoRouteEnabled) {
        enableAutoRoute(db.settings)
        const pick = pickAutoRoute(db, { scores: scoresFor(db), benchmarks: await bench.readBenchmarks(), force: true })
        if (pick) applyAutoRoutePick(db.settings, pick)
      } else {
        disableAutoRoute(db.settings)
      }
    }
    // 界面解绑「客户端钉住的模型」（决策页「客户端停在 X」后面的小叉）
    if (ctx.body.pinnedModelKey !== undefined) {
      db.settings.pinnedModelKey = ctx.body.pinnedModelKey
        ? inv.modelIdentityKey(String(ctx.body.pinnedModelKey), db.settings?.modelAliases) || null
        : null
    }
    if (ctx.body.focusModel !== undefined) {
      // 看板结论句里选中的模型：空 / null = 交回自动（按用量 > 手动排序 > 探过 挑）
      if (ctx.body.focusModel === null || ctx.body.focusModel === '') {
        db.settings.focusModel = null
      } else {
        const v = String(ctx.body.focusModel).trim()
        if (!v) throw new HttpError(400, '关注模型不能是空字符串')
        // 归一化后再落库：free/glm-5.3 与 glm-5.3 是同一个模型，
        // 两处各存一份迟早对不上（决策页、看板、路由都要按同一把 key 找）
        db.settings.focusModel = inv.normalizeModelKey(v)
      }
    }
    // 全局默认站点单价：所有站口径一致时只填一次（如「全部 1:1 充值」填 1）
    if (ctx.body.defaultUnitPrice !== undefined) {
      if (ctx.body.defaultUnitPrice === null || ctx.body.defaultUnitPrice === '') {
        db.settings.defaultUnitPrice = null
      } else {
        const v = Number(ctx.body.defaultUnitPrice)
        if (!Number.isFinite(v) || v <= 0) throw new HttpError(400, '默认站点单价必须是正数')
        db.settings.defaultUnitPrice = v
      }
    }
    if (ctx.body.allowUntrusted !== undefined) {
      db.settings.allowUntrusted = Boolean(ctx.body.allowUntrusted)
    }
    if (ctx.body.freeCrossPane !== undefined) {
      const v = String(ctx.body.freeCrossPane)
      if (!['platform', 'relay', 'remaining'].includes(v)) {
        throw new HttpError(400, '免费池跨栏偏好只能是 platform / relay / remaining')
      }
      db.settings.freeCrossPane = v
    }
    if (ctx.body.allowPaidFallback !== undefined) {
      db.settings.allowPaidFallback = Boolean(ctx.body.allowPaidFallback)
    }
    if (ctx.body.monitorIntervalMinutes !== undefined) {
      const v = Number(ctx.body.monitorIntervalMinutes)
      if (!Number.isFinite(v) || v < 0) throw new HttpError(400, '监控采集间隔不能为负')
      // 上限一天一次：再长就等于关了，还不如直接填 0（语义还明确）
      if (v > store.MONITOR_INTERVAL_MAX) {
        throw new HttpError(400, `监控采集间隔最大 ${store.MONITOR_INTERVAL_MAX} 分钟（一天一次）；要关就填 0`)
      }
      db.settings.monitorIntervalMinutes = v
      // 用户亲手设过就不许迁移逻辑再改它（见 store.migrate）
      db.settings.monitorIntervalTouched = true
    }
    if (ctx.body.displayCurrency !== undefined) {
      const v = String(ctx.body.displayCurrency).toUpperCase()
      // CNY 已退出单位体系：与站内 USD 计费完全同口径（1:1），老值在迁移里改名
      if (v !== 'USD' && v !== 'RUSD') throw new HttpError(400, '价格单位只能是 USD / RUSD（真实美元）')
      db.settings.displayCurrency = v
    }
    if (ctx.body.balanceWarnUsd !== undefined || ctx.body.balanceWarnCny !== undefined) {
      // 阈值口径是美元；兼容老前端仍传人民币，按汇率折一次
      const rawUsd = ctx.body.balanceWarnUsd
      const rawCny = ctx.body.balanceWarnCny
      // 汇率真源在 fx 模块；settings.fxUsdCny 只是兼容镜像
      const fx = Number(fxLib.ensureFx(db.settings).rates.CNY) || 7.2
      const v = rawUsd !== undefined ? Number(rawUsd) : Number(rawCny) / fx
      if (!Number.isFinite(v) || v < 0) throw new HttpError(400, '余额告警阈值不能为负')
      db.settings.balanceWarnUsd = Math.round(v * 100) / 100
    }
    if (ctx.body.ignoredModels !== undefined) {
      if (!Array.isArray(ctx.body.ignoredModels)) throw new HttpError(400, '忽略的模型必须是数组')
      // 存**身份键**：同一个模型的不同写法是同一个模型，忽略一次所有写法都不再参与。
      // 以前存存储键（normalizeModelKey），忽略 deepseek-v4.1-flash 时
      // deepseek-4.1-flash 那条还会照常出现在比价里
      const aliases = db.settings?.modelAliases || {}
      const list = ctx.body.ignoredModels
        .map((name) => (typeof name === 'string' ? inv.modelIdentityKey(name, aliases) : ''))
        .filter(Boolean)
      if (list.length > 500) throw new HttpError(400, '最多忽略 500 个模型')
      // 写名单 + 清掉这一批新忽略的模型上遗留的「单行显示」例外（实现在 inventory，
      // 便于纯函数测试）。不清的话整组忽略之后还会单蹦一行出来。
      const enforce = Array.isArray(ctx.body.enforceIgnored) ? ctx.body.enforceIgnored : []
      inv.applyIgnoredModels(db, list, { enforce })
    }
    // 局域网访问面板：打开时顺手生成令牌（关着的时候库里不躺一把看似能用的令牌），
    // 并记下绑定地址——只为诊断，真正的绑定状态在 daemon 侧
    if (ctx.body.lanPanel !== undefined) {
      const panel = db.settings.lanPanel || (db.settings.lanPanel = { enabled: false, token: null, address: null })
      const enabled = Boolean(ctx.body.lanPanel)
      // 单向否定（deny-wins）：关 → 留否决票；开 → 若已有否决票，必须显式 force 才能清。
      // settings 是共享数据（多设备同一份 db.json），这条规则防止
      // 「一台关了、另一台又打开」在局域网里悄悄互相推翻。
      if (!enabled) {
        panel.deny = true
      } else if (panel.deny === true) {
        if (ctx.body.lanPanelForce !== true) {
          throw new HttpError(409, '局域网面板已被否决（有人关过它）。要重新开启请传 lanPanelForce: true')
        }
        panel.deny = false
      }
      if (enabled && !panel.token) panel.token = newPanelToken()
      panel.enabled = enabled
      lanPanelAfter = { ...panel }
    }
  })
  // 监听器的生杀放在 mutate 之后：设置先落盘，再按新状态开/关端口。
  // 不重启进程——用户点开关就应该立刻生效，否则这个开关就只是个摆设
  if (lanPanelAfter) {
    const applied = await lanHook?.apply(lanPanelAfter)
    if (applied?.error) console.error(`  [lan] ${applied.error}`)
  }
  return buildState()
})

// ---------------------------------------------------------------- 局域网面板

/** 换一把局域网访问令牌：旧 cookie / 旧链接立刻失效 */
route('POST', /^\/api\/lan\/token\/rotate$/, async () => {
  await store.mutate((db) => {
    const panel = db.settings.lanPanel || (db.settings.lanPanel = { enabled: false, token: null, address: null })
    panel.token = newPanelToken()
  })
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
  const wantSync = ctx.query && (ctx.query.get('sync') === '1' || ctx.query.get('sync') === 'true')
  if (wantSync) {
    try {
      const result = await runBrowserLogin(ctx.params[0], {
        logger: console, credential, onCaptured: capturedHook(ctx.params[0]),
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
  const job = startBrowserLoginJob(ctx.params[0], { credential })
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

/** 手动解除「失败率过高」封禁：失败率是统计量，必须留一条申诉通道。 */
route('POST', /^\/api\/offers\/([\w-]+)\/clear-block$/, async (ctx) => {
  const result = await inv.clearTrafficBlock(ctx.params[0])
  if (!result.ok) throw new HttpError(404, '这条供给没有可清除的失败计数')
  return { ...(await buildState()), cleared: result.before }
})

/** 新增站点：建库后自动探测一次系别（失败不阻断保存）。 */
route('POST', /^\/api\/providers$/, async (ctx) => {
  const created = await inv.createProvider(ctx.body)
  const state = await buildState()
  // 建站后顺手探测一次系别（只读、短超时、失败不阻断保存）：结果写回
  // provider.kind，之后余额/公告/采集都能按系别走确定性路径
  try {
    const detected = await providers.detectProviderKind({ baseUrl: created.baseUrl })
    await inv.updateProvider(created.id, { kind: detected.kind, kindSource: 'auto' })
    const inState = state.providers.find((p) => p.id === created.id)
    if (inState) {
      inState.kind = detected.kind
      inState.kindSource = 'auto'
    }
  } catch {
    /* 探测失败不阻断：kind 保持 unknown */
  }
  // 建站后异步探一次长期能力（只读浏览器 + 只测 refresh，不登录，不阻塞保存）
  probeLongTermInBackground(created.id)
  // 建站后异步识别验证码类型（只读 GET 站点配置，只填空，不阻塞保存）
  inv.probeCaptchaKindInBackground(created.id)
  return state
})

/** 重新识别站点系别（用户显式触发，允许覆盖任何旧值）。 */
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
  const detected = await providers.detectProviderKind({ baseUrl: provider.baseUrl, adminToken: auth })
  await inv.updateProvider(provider.id, { kind: detected.kind, kindSource: 'auto' })
  return {
    ...(await buildState()),
    kindResult: { kind: detected.kind, evidence: detected.evidence },
  }
})

/**
 * 给某个站点的某个分组起本地别名（`alias` 传空串/null 即清除）。
 *
 * 用户要求：「导入进来之后，分组的名称我就能自己自由编辑，不受原版的分组名称影响。」
 * 只改展示——`group` 原值一个字都不动，内部判定继续用它。
 */
route('PUT', /^\/api\/providers\/([\w-]+)\/group-alias$/, async (ctx) => {
  const group = String(ctx.body?.group || '').trim()
  const alias = ctx.body?.alias === undefined ? null : ctx.body.alias
  try {
    const result = await inv.setGroupAlias(ctx.params[0], group, alias)
    return { ...result, state: await buildState() }
  } catch (error) {
    throw new HttpError(400, error && error.message ? error.message : String(error))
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

route('PATCH', /^\/api\/credentials\/([\w-]+)$/, async (ctx) => {
  await inv.updateCredential(ctx.params[0], ctx.body)
  return buildState()
})

route('DELETE', /^\/api\/credentials\/([\w-]+)$/, async (ctx) => {
  await inv.deleteCredential(ctx.params[0])
  return buildState()
})

/**
 * 批量删 Key：默认只从本地台账移除。
 *
 * 站点令牌列表是掩码值（new-api 常见），本地凭据里也没有稳定的后台 key id，
 * 所以不能声称「已删站点 Key」。要连站点一起删时，前端必须逐把给出后台 id，
 * 这里只删明确给了 id 的；给不出的留在站点上，结果里如实报出来。
 */
route('POST', /^\/api\/credentials\/bulk-delete$/, async (ctx) => {
  // 放在通配 /^\/api\/credentials\/([\w-]+)$/ 之前，避免被当成普通 credential id
  const ids = [...new Set((Array.isArray(ctx.body?.ids) ? ctx.body.ids : []).map(String).filter(Boolean))]
  if (ids.length === 0) throw new HttpError(400, '请先勾选要删除的 Key')
  if (ids.length > 100) throw new HttpError(400, '一次最多删除 100 把 Key，请分批操作')
  const db = await store.readDb()
  const wanted = ids.map((id) => db.credentials.find((c) => c.id === id)).filter(Boolean)
  if (wanted.length === 0) throw new HttpError(404, '这些 Key 已经不存在了')

  // remote=true 表示「从站点后台一起删」；后台 id 完全由服务端从令牌列表匹配得出，
  // 前端不传 id，避免拿本地 credential id 去当站点 key id 误删别人的令牌。
  const remoteDelete = ctx.body?.remote === true
  const remoteIds = ctx.body?.remoteIds && typeof ctx.body.remoteIds === 'object' ? ctx.body.remoteIds : {}
  const deletedRemote = []
  const failedRemote = []
  // 先按站点分组：每站只拉一次令牌列表，整批只解析一次，避免 N 把 Key 打 N 次后台。
  const byProvider = new Map()
  for (const credential of wanted) {
    if (!credential.providerId) continue
    if (!byProvider.has(credential.providerId)) byProvider.set(credential.providerId, [])
    byProvider.get(credential.providerId).push(credential)
  }
  for (const [providerId, credentials] of byProvider) {
    if (!remoteDelete && Object.keys(remoteIds).length === 0) break
    const provider = db.providers.find((p) => p.id === providerId)
    if (!provider) continue
    let tokens = []
    try {
      tokens = await withAdminToken(providerId, async (token, userId) =>
        (await providers.fetchTokenList({ baseUrl: provider.baseUrl, adminToken: token, userId, timeoutMs: 20000 })).items,
      )
    } catch (error) {
      for (const c of credentials) if (remoteIds[c.id]) failedRemote.push({ id: c.id, error: error.message || String(error) })
      continue
    }
    for (const credential of credentials) {
      let secret = ''
      try { secret = await inv.revealSecret(credential.id) } catch {}
      // 先按服务端拿到的令牌 id（若有）精确找；remote=true 时再用完整 Key / 尾号匹配。
      const explicitId = remoteIds[credential.id]
      const hit = explicitId
        ? tokens.find((t) => String(t?.id ?? t?.keyId ?? t?.key) === String(explicitId))
        : remoteDelete
          ? tokens.find((t) =>
              (secret && providers.matchTokenBySecret([t], secret)) ||
              (credential.tail && providers.matchTokenByTail([t], credential.tail)),
            )
          : null
      const matched = Boolean(hit && (
        (secret && providers.matchTokenBySecret([hit], secret)) ||
        (credential.tail && providers.matchTokenByTail([hit], credential.tail))
      ))
      // 拿不到后台 id / 对不上令牌，就只删本地，绝不猜着去删站上的 Key。
      if (!matched) {
        failedRemote.push({ id: credential.id, error: '没能在站点令牌列表里对上，站点 Key 未删除' })
        continue
      }
      try {
        const ok = await withAdminToken(providerId, (token) =>
          providers.deleteProviderKey({ baseUrl: provider.baseUrl, adminToken: token, keyId: hit.id || wantedId }),
        )
        if (ok) deletedRemote.push(credential.id)
        else failedRemote.push({ id: credential.id, error: '站点没有确认删除' })
      } catch (error) {
        failedRemote.push({ id: credential.id, error: error.message || String(error) })
      }
    }
  }

  for (const credential of wanted) await inv.deleteCredential(credential.id)
  return {
    ...(await buildState()),
    bulkDeleteResult: {
      total: wanted.length,
      deletedLocal: wanted.length,
      deletedRemote: deletedRemote.length,
      failedRemote,
    },
  }
})

// 面板是本地工具：已存的 Key 允许按需查看/复制全文（不随 state 下发，避免常驻内存）
route('GET', /^\/api\/credentials\/([\w-]+)\/secret$/, async (ctx) => {
  return { secret: await inv.revealSecret(ctx.params[0]) }
})

// ------------------------------------------------------- 同步模型 / 余额

async function executeProviderSync(providerId, body = {}) {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new HttpError(404, '站点不存在')
  // 建 Key 后的即时同步不能反手把刚落库的新 Key 当成后台不认识的残留删掉：
  // 后台令牌列表常滞后几秒，站点刚建的 Key 可能还没出现在列表里。
  const skipReconcile = body.skipReconcile === true

  // 一键导入：点同步时先把站点后台建过的密钥（令牌列表）收进来，
  // 新 Key 一起参与本轮模型同步。没填令牌 / 站点不暴露列表接口都不算错，
  // 同步主体仍是已有的 Key——导入只是顺手，不能让它把同步撜住。
  const syncTimeoutMs = Math.min(Number(db.settings.probeTimeoutMs) || 15000, 20000)
  let keyImport = { attempted: false, imported: 0, skipped: 0, total: 0, labels: [] }
  let keyReconcile = { attempted: false, deletedCredentials: 0, deletedOffers: 0, groups: [], keptManual: [] }
  try {
    const adminToken = await inv.ensureAdminToken(provider.id)
    if (adminToken) {
      const fetched = await withAdminToken(provider.id, (token, userId) =>
        providers.fetchTokenList({ baseUrl: provider.baseUrl, adminToken: token, userId, timeoutMs: syncTimeoutMs }),
      )
      if (!skipReconcile) {
        const result = await inv.importProviderKeys(provider.id, fetched.items)
        keyImport = { attempted: true, ...result, source: fetched.source }
        // 令牌列表是权威名单，空列表 = 站上已经没有 Key；此时也要清本地残留。
        // 只有读取失败才不清，避免网络/结构异常时批量误删。
        const reconciliation = await inv.reconcileCredentials(provider.id, fetched.items)
        keyReconcile = { attempted: true, ...reconciliation }
      } else {
        keyImport = { attempted: false, skipped: true, reason: '建 Key 后即时同步，跳过令牌对账', imported: 0, skippedCount: 0, labels: [] }
      }
    }
  } catch (error) {
    keyImport = {
      attempted: true,
      imported: 0,
      skipped: 0,
      total: 0,
      labels: [],
      error: error.message || String(error),
    }
  }
  // 顺手校准充值汇率：¥7=1 单位的站靠它把余额/实际消费折成人民币
  await inv.refreshSiteUnitPrice(provider.id).catch(() => null)
  // 导入可能刚建了新 Key：目标清单要按落库后的台账重取
  let dbNow = db
  if (keyImport.imported > 0 || keyReconcile.deletedCredentials.length > 0) dbNow = await store.readDb()

  // 同步模型时把该站**所有** Key 都试一遍，取并集。
  // 只试第一个 Key 是个坑：加了一把新 Key 之后，同步用的还是那把旧的，
  // 旧的过期了就会「明明填了新 Key 却拉不到模型」。
  const targets = body.credentialId
    ? dbNow.credentials.filter((c) => c.id === body.credentialId)
    : dbNow.credentials.filter((c) => c.providerId === provider.id)
  if (targets.length === 0) {
    // 后台令牌列表权威地告诉我们「站上已经没有 Key」：本地也刚清完，这是一次成功同步，
    // 不该再抛 400 把清理结果吞掉。前端会明确提示「清掉 N 把，站点现在没有 Key」。
    if (keyReconcile.attempted && keyReconcile.deletedCredentials.length > 0) {
      return {
        ...(await buildState()),
        sync: {
          providerId: provider.id,
          fetched: 0,
          added: 0,
          removed: [],
          pruned: keyReconcile.deletedOffers,
          elapsedMs: 0,
          keysUsed: 0,
          keysTotal: 0,
          perKey: [],
          failures: [],
          keyImport,
          keyReconcile,
          balance: { ok: false, reason: '站点已经没有 Key，跳过余额同步' },
          groups: { ok: false, skipped: true, error: '站点已经没有 Key，跳过分组识别' },
        },
      }
    }
    // 导入失败的原因（掩码 / 没有令牌列表）直接跟在后面：否则用户只会看到
    // 「还没有 Key」，不知道该去哪拿
    const hint = keyImport?.error ? `：${keyImport.error}` : ''
    throw new HttpError(400, `该站点还没有 Key，先添加一个${hint}`)
  }

  const previous = new Set(
    dbNow.offers.filter((o) => o.providerId === provider.id).map((o) => o.upstreamName),
  )

  // 逐把 Key 同步，各自带自己的分组——不能先并集再统一塞进第一把的分组，
  // 否则两把 Key 属于不同分组时，模型会挂到错误的分组上，行数也会虚高。
  //
  // 拉取并行、写盘串行：串行拉取时最坏情况是「N 把 Key × 超时」，
  // 两把就能等一分半；而 mutate 是读-改-写，并发写会互相覆盖。
  const startedAt = Date.now()
  const fetched = await Promise.all(
    targets.map(async (credential) => {
      const apiKey = await inv.revealSecret(credential.id)
      if (!apiKey) {
        return { credential, error: 'Key 解密失败，可能是 master.key 被替换过' }
      }
      try {
        const result = await providers.listModels({
          baseUrl: provider.baseUrl,
          apiKey,
          timeoutMs: syncTimeoutMs,
        })
        return { credential, models: result.models, entries: result.entries || [] }
      } catch (error) {
        return { credential, error: error.message || String(error) }
      }
    }),
  )

  const allModels = new Set()
  const failures = []
  const perKey = []
  let added = 0
  let removedTotal = 0

  // 站点自报的模型能力事实（上下文窗口 / 最大输出 / 图片）落库。多把 Key 通常返回同一份，
  // 重复 id 由 recordModelMeta 按 providerId+模型名幂等覆盖，后写覆盖前写也无妨（同站同值）。
  const allEntries = []
  for (const row of fetched) {
    if (row.error) continue
    for (const entry of row.entries || []) allEntries.push(entry)
  }
  if (allEntries.length > 0) await inv.recordModelMeta(provider.id, allEntries)

  for (const row of fetched) {
    if (row.error) {
      failures.push({ label: row.credential.label, error: row.error })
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

  if (allModels.size === 0) {
    throw new HttpError(
      502,
      `所有 Key 都拉不到模型：${failures.map((f) => `${f.label}: ${f.error}`).join(' | ')}`,
    )
  }

  const elapsedMs = Date.now() - startedAt
  const list = [...allModels]

  // ------------------------------------------------ 余额与分组：同步的组成部分
  //
  // 「一键同步」按钮以前是前端串三个接口凑出来的（sync → balance → detect-groups），
  // 于是「同步」这个动作本身只有模型，别处再点一次同步就得不到余额和分组。
  // 现在收进同一个接口：单站同步 = 完整同步，前端只打一次。
  // 两者都不算整轮失败——余额读不到、分组读不到都只报告，不把已经拉到的模型丢掉。
  const balance = await readBalanceFor(provider.id).catch((error) => ({
    ok: false,
    reason: error.message || String(error),
  }))
  let groups = { ok: false, skipped: true }
  const hasAdminToken = Boolean(await inv.ensureAdminToken(provider.id).catch(() => null))
  if (hasAdminToken) {
    groups = await detectGroupsFor(provider.id)
      .then((r) => ({ ok: true, ...r.detectResult }))
      .catch((error) => ({ ok: false, error: error.message || String(error) }))
  } else {
    groups = { ok: false, skipped: true, error: '没有站点令牌，跳过分组识别（不影响模型同步）' }
  }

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
      keyImport,
      keyReconcile,
      // 余额与分组随同步一起做，前端据此给出一句完整反馈
      balance,
      groups,
    },
  }
}

route('POST', /^\/api\/providers\/([\w-]+)\/sync$/, async (ctx) => {
  return executeProviderSync(ctx.params[0], ctx.body || {})
})

route('POST', /^\/api\/providers\/([\w-]+)\/group-ratio$/, async (ctx) => {
  const result = await inv.setGroupRatio(ctx.params[0], ctx.body.group, ctx.body.ratio)
  return { ...(await buildState()), groupRatioResult: result }
})

/**
 * 删掉一个分组。
 *
 * 两种来源语义不同：「＋」复制出来的孤儿分组跟着供给行一起删掉；Key 自带的分组
 * 保留 Key，只把分组归属清掉（之后在 Key 那行重新「选分组」就能加回来）。
 * 具体规则收在 inv.deleteGroup，路由只负责回传全量 state。
 */
route('POST', /^\/api\/providers\/([\w-]+)\/delete-group$/, async (ctx) => {
  const result = await inv.deleteGroup(ctx.params[0], ctx.body.group)
  return { ...(await buildState()), groupDeleteResult: result }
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

/**
 * 拿站点令牌执行一次读操作，401/403 时自动重登一次再重试。
 *
 * new-api 的 access_token 有 20 分钟有效期（实测格子API：登录后 20 分钟内
 * /api/token/ 能读，过期就 401 AUTH_TOKEN_EXPIRED，而 /api/user/self 这类接口
 * 仍然 200）。令牌列表正是短命的那一类——不重登，「分组同步」会一直报
 * 「令牌已失效」，用户却明明刚登录过。
 */
async function withAdminToken(providerId, fn) {
  const token = await inv.ensureAdminToken(providerId)
  const getUserId = async () => (await store.readDb()).providers.find(p => p.id === providerId)?.adminUserId
  if (!token) return fn('', await getUserId())
  try {
    return await fn(token, await getUserId())
  } catch (error) {
    // 注意别只认「HTTP 401」：fetchTokenList 会把鉴权失败包成
    // 「站点令牌已失效或无权限（401/403）…」，那串里没有「HTTP 」
    if (!/40[13]/.test(String(error?.message || ''))) throw error
    const relogin = await inv.autoRelogin(providerId)
    if (!relogin.ok) throw error
    return await fn(relogin.token, await getUserId())
  }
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
  // 超时跟站点设置走：站点的「可用渠道」是整站规模的响应，实测会拖到 10 秒以上；
  // 用默认超时会把整份分组/倍率读成失败，界面就只剩一句「读不到分组」
  const pricingTimeoutMs = Math.min(Number(db.settings?.probeTimeoutMs) || 15000, 20000)
  if (!fresh && cached && !cached.error && Date.now() - cached.at < PRICING_TTL_MS) {
    pricing = cached.data
  } else {
    try {
      const adminToken = await inv.ensureAdminToken(provider.id)
      pricing = await providers.fetchProviderPricing({
        baseUrl: provider.baseUrl,
        adminToken,
        kind: provider.kind,
        timeoutMs: pricingTimeoutMs,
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
            baseUrl: provider.baseUrl,
            adminToken: relogin.token,
            kind: provider.kind,
            timeoutMs: pricingTimeoutMs,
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

  const benchmarks = await bench.readBenchmarks()
  // 站点没给分组倍率时，按「分组名里的疑似倍率 → 输入输出价对比官方基准价」补上。
  // 放在 pricing 入口统一补，apply-group / detect-groups / 站点定价页读到的都是同一份。
  pricing = withGroupRateFallbacks(pricing, benchmarks)

  const byModel = new Map()
  for (const model of pricing.models) {
    const key = inv.normalizeModelKey(model.name)
    if (!byModel.has(key)) byModel.set(key, model)
  }
  // 分组已知时优先按 (分组, 模型) 取——同一模型在不同分组可能是不同上游、不同原价
  const byGroupModel = new Map()
  for (const model of pricing.byGroup || []) {
    if (!model.group) continue
    // 分组名归一化：站点公告与 Key 上的分组名经常差一个尾随空格，
    // 不归一化就会「exact 查不到 → 退回全站原价」，价格直接放大 10 倍
    byGroupModel.set(`${inv.normalizeGroup(model.group)}::${inv.normalizeModelKey(model.name)}`, model)
  }

  const offers = db.offers.filter((o) => o.providerId === provider.id)
  const match = (offer, group) =>
    (group && byGroupModel.get(`${inv.normalizeGroup(group)}::${offer.modelKey}`)) ||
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
    benchTable: benchmarks,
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
      ? offers.filter((offer) => byGroupModel.has(`${inv.normalizeGroup(groupName)}::${offer.modelKey}`)).length
      : offers.filter((offer) => match(offer, groupName)).length

  // 每个分组的模型名单（弹出框只显示数量，名单放 tooltip）。渠道与广场两条路的
  // byGroup 都有这个映射了，所以这里一律按分组数，不再退回全站数
  const modelNamesIn = new Map()
  for (const model of pricing.byGroup || []) {
    if (!model.group) continue
    const key = inv.normalizeGroup(model.group)
    if (!modelNamesIn.has(key)) modelNamesIn.set(key, [])
    const list = modelNamesIn.get(key)
    if (!list.includes(model.name)) list.push(model.name)
  }

  const groups = pricing.groups
    .map((g) => ({
      name: inv.normalizeGroup(g.name),
      rate: g.rate,
      modelCount: coveredIn(g.name),
      isCurrent: inv.normalizeGroup(g.name) === inv.normalizeGroup(current),
      // 这个分组里有哪些模型：没读到分组级数据时为空数组（前端就不显示 tooltip）
      models: modelNamesIn.get(inv.normalizeGroup(g.name)) || [],
    }))
    // 能覆盖模型的排前面，其次是倍率低的
    .sort((a, b) => {
      if (b.modelCount !== a.modelCount) return b.modelCount - a.modelCount
      return (a.rate ?? 99) - (b.rate ?? 99)
    })

  const unmatched = offers.filter((offer) => !match(offer, current)).map((o) => o.upstreamName)

  // 存着的分组名在站点分组表里还能不能找到。站方改过分组名（「[GM1]国模分组
  // （DS\qwen3.8\Glm5.3\K3）010」→「[GM1]Deepseek-v4.1(1017)/Minimax-m3.1」）之后
  // 就对不上了：倍率查不到、价格落不下去，而界面看上去一切正常。必须明确告知
  const currentKnown = !current || groups.some((g) => g.isCurrent)

  return {
    providerId: ctx.params[0],
    credentialId: active?.id || null,
    credentialLabel: active?.label || null,
    keyCount: credentials.length,
    current,
    currentKnown,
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
 * 站点分组全集：后台分组表是权威，渠道状态 / 价目表只做补充。
 *
 * 模型广场只列站方愿意公开、且有模型的组，不能拿来当分组目录——实测 Rapid 的
 * 渠道状态、模型广场、后台真正可建 Key 的分组三者对不上。所以这里做并集：
 *   admin          /api/v1/groups/available（有 group id / 倍率，可建 Key）
 *   channelStatus  渠道状态缓存里的 group_name（能看出这个组有没有渠道在跑）
 *   pricing        可用渠道 / 模型广场 / /api/pricing 里出现过的组
 * 每项带上 groupIds、rate、platforms、sources、channel 汇总，前端据此渲染全量分组。
 * 后台分组表读不到（没填令牌 / 非 Sub2API）不报错，只是 sources 里没有 admin。
 */
async function collectProviderGroupDirectory(provider, pricing, { byId = null } = {}) {
  const map = new Map()
  const touch = (rawName) => {
    const name = inv.normalizeGroup(rawName)
    if (!name) return null
    let row = map.get(name)
    if (!row) {
      row = { name, rate: null, groupIds: [], platforms: [], sources: [], channel: null }
      map.set(name, row)
    }
    return row
  }
  const addPlatform = (row, platform) => {
    const text = String(platform || '').trim()
    if (text && !row.platforms.includes(text)) row.platforms.push(text)
  }
  const addSource = (row, source) => {
    if (source && !row.sources.includes(source)) row.sources.push(source)
  }
  const pricingSources = String(pricing?.source || '')
    .split('+')
    .map((part) => part.trim())
    .filter(Boolean)
  for (const group of pricing?.groups || []) {
    const row = touch(group?.name)
    if (!row) continue
    const rate = Number(group?.rate)
    if (row.rate === null && Number.isFinite(rate)) row.rate = rate
    if (group?.platform) addPlatform(row, group.platform)
    for (const source of pricingSources) addSource(row, source)
  }
  for (const model of pricing?.byGroup || []) {
    const row = touch(model?.group)
    if (!row) continue
    if (model?.platform) addPlatform(row, model.platform)
    for (const source of pricingSources) addSource(row, source)
  }
  let adminIndex = byId
  if (!adminIndex) {
    try {
      const adminToken = await inv.ensureAdminToken(provider.id)
      if (adminToken) {
        adminIndex = await withAdminToken(provider.id, (token) =>
          providers.fetchGroupIndex({ baseUrl: provider.baseUrl, adminToken: token }),
        )
      }
    } catch {
      adminIndex = null
    }
  }
  if (adminIndex) {
    for (const group of adminIndex.values()) {
      const row = touch(group?.name)
      if (!row) continue
      if (group?.id !== undefined && group?.id !== null && !row.groupIds.includes(Number(group.id))) {
        row.groupIds.push(Number(group.id))
      }
      const rate = Number(group?.rate)
      if (Number.isFinite(rate)) row.rate = rate
      addSource(row, 'admin')
    }
  }
  // 渠道状态只读内存缓存，不为打开定价页再打一轮站点（后台轮询会持续刷新它）
  let channelItems = []
  const metrics = channelMetricsStore.get(provider.id)
  if (metrics && Array.isArray(metrics.items) && metrics.items.length > 0) {
    channelItems = metrics.items
  } else {
    for (const [key, entry] of channelStatusCache) {
      if (!key.startsWith(`${provider.id}:`)) continue
      const items = entry?.data?.items
      if (Array.isArray(items) && items.length > channelItems.length) channelItems = items
    }
  }
  const channelSeen = new Map()
  for (const item of channelItems) {
    const row = touch(item?.group || item?.group_name)
    if (!row) continue
    addSource(row, 'channelStatus')
    if (item?.provider) addPlatform(row, item.provider)
    const status = String(item?.status || 'unknown').toLowerCase()
    const stat = channelSeen.get(row.name) || { total: 0, bad: 0, degraded: 0 }
    stat.total += 1
    if (CHANNEL_BLOCK_STATUSES.has(status)) stat.bad += 1
    else if (status === 'degraded' || status === 'warning') stat.degraded += 1
    channelSeen.set(row.name, stat)
  }
  for (const [name, stat] of channelSeen) {
    const row = map.get(name)
    if (row) row.channel = stat
  }
  return [...map.values()]
}

/**
 * 本地已落价的供给 → 站点定价宽表的一行。
 *
 * 站点没公布价格的分组（后台有、模型广场没列）在建好 Key 并同步/落价之后，
 * 本地已经有供给和价格了；站点定价页只看站点接口的话会一直显示「没有公布」，
 * 所以用本地供给补缺。行上标 local:true，界面明确区分「站方公布」和「本地已落价」。
 *
 * 价格口径和站点定价页一致：
 *   - 倍率模式：offer.inPrice/outPrice 存的是原价，rate=offer.ratio；前端再乘倍率
 *   - 价格模式（manual）：inPrice/outPrice 是最终价，rate=1，前端不再打折
 *   - 缓存价在库里已经乘过倍率（applySitePricing 的 scaleTo），这里除回去还原原价，
 *     否则前端按 rate 再乘一次会二次打折
 */
function localOfferToCatalogRow(offer, group, platform = null) {
  const name = String(offer?.upstreamName || offer?.modelKey || '').trim()
  if (!name) return null
  const num = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? null : Number(v))
  const ratioRaw = Number(offer?.ratio)
  const ratioMode = offer?.pricingMode === 'ratio' && Number.isFinite(ratioRaw) && ratioRaw >= 0
  const rate = ratioMode ? ratioRaw : 1
  const baseOf = (v) => {
    const n = num(v)
    if (n === null) return null
    if (!ratioMode || rate <= 0) return n
    return Math.round((n / rate) * 1e6) / 1e6
  }
  if (offer?.priceUnit === 'per_call') {
    return {
      name,
      group,
      platform,
      rate,
      billingMode: 'per_request',
      callPrice: num(offer.inPrice),
      inPrice: null,
      outPrice: null,
      cacheReadPrice: null,
      cacheWritePrice: null,
      local: true,
    }
  }
  return {
    name,
    group,
    platform,
    rate,
    billingMode: 'token',
    inPrice: num(offer.inPrice),
    outPrice: num(offer.outPrice),
    cacheReadPrice: baseOf(offer.cacheReadPrice),
    cacheWritePrice: baseOf(offer.cacheWritePrice),
    local: true,
  }
}

// 站点价目表（只读）：把站点「可用渠道 / 模型广场」公布的分组、模型、单价拉回来，
// 再并上后台分组表与渠道状态里的组；站点没公布、但本地已经落价的模型用本地供给补缺。
route('GET', /^\/api\/providers\/([\w-]+)\/site-pricing$/, async (ctx) => {
  const fresh = ctx.query?.get('fresh') === '1'
  const { provider, pricing, db } = await loadProviderPricing(ctx.params[0], { fresh })
  const groups = await collectProviderGroupDirectory(provider, pricing)
  const published = Array.isArray(pricing.byGroup) ? pricing.byGroup : []
  const seen = new Set(
    published.map((m) => `${inv.normalizeGroup(m?.group)}::${inv.normalizeModelKey(m?.name)}`),
  )
  const byGroup = new Map(groups.map((g) => [g.name, g]))
  const localModels = []
  for (const offer of db.offers || []) {
    if (offer.providerId !== provider.id || offer.delistedAt) continue
    const group = inv.normalizeGroup(offer.group)
    if (!group) continue
    const key = `${group}::${inv.normalizeModelKey(offer.modelKey || offer.upstreamName)}`
    if (seen.has(key)) continue
    seen.add(key)
    const platform = byGroup.get(group)?.platforms?.[0] || null
    const row = localOfferToCatalogRow(offer, group, platform)
    if (!row) continue
    if (row.billingMode !== 'per_request' && row.inPrice === null && row.outPrice === null
      && row.cacheReadPrice === null && row.cacheWritePrice === null) continue
    localModels.push(row)
    const meta = byGroup.get(group)
    if (meta && !meta.sources.includes('local')) meta.sources.push('local')
  }
  return {
    providerId: ctx.params[0],
    source: pricing.source,
    groups,
    models: [...published, ...localModels],
  }
})

/**
 * 站点定价页「按分组批量建 Key」的可选项。
 *
 * 返回的是站点后台令牌列表里**还没有 Key 的分组**，不是模型广场的全部分组：
 * 站点建 Key 要的是后台 group id，而模型广场只有名字。两边按归一化后的名字对齐，
 * 认不出 id 的分组明确列出来，让用户知道为什么不能勾。
 */
route('GET', /^\/api\/providers\/([\w-]+)\/key-groups$/, async (ctx) => {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === ctx.params[0])
  if (!provider) throw new HttpError(404, '站点不存在')
  const adminToken = await inv.ensureAdminToken(provider.id)
  if (!adminToken) throw new HttpError(400, '请先填站点管理令牌，才能读后台分组和令牌列表')

  const [byId, tokens, pricing] = await Promise.all([
    withAdminToken(provider.id, (token) => providers.fetchGroupIndex({ baseUrl: provider.baseUrl, adminToken: token })),
    withAdminToken(provider.id, (token, userId) => providers.fetchTokenList({ baseUrl: provider.baseUrl, adminToken: token, userId, timeoutMs: 20000 })),
    loadProviderPricing(provider.id).then((r) => r.pricing).catch(() => null),
  ])

  const normalize = (v) => inv.normalizeGroup(v)
  const existing = new Map()
  for (const token of tokens.items || []) {
    const name = normalize(typeof token?.group === 'string' ? token.group : token?.group?.name)
    if (name) existing.set(name, (existing.get(name) || 0) + 1)
  }
  // 模型广场的分组顺序就是用户在这一页看到的顺序，以它为基准排
  const directory = await collectProviderGroupDirectory(
    provider,
    pricing || { groups: [], byGroup: [] },
    { byId },
  )
  const directoryByName = new Map(directory.map((g) => [g.name, g]))
  const names = []
  for (const model of pricing?.byGroup || []) {
    const name = normalize(model?.group)
    if (name && !names.includes(name)) names.push(name)
  }
  // 后台有、模型广场没公布的组也要出现，才能直接勾选建 Key
  for (const group of directory) {
    if (group?.name && !names.includes(group.name)) names.push(group.name)
  }
  const groups = names.map((name) => {
    const ids = [...new Set([
      ...byId.values().filter((g) => normalize(g.name) === name).map((g) => g.id),
      ...(directoryByName.get(name)?.groupIds || []),
    ])]
    const meta = directoryByName.get(name)
    return {
      name,
      groupIds: ids,
      rate: [...byId.values()].find((g) => normalize(g.name) === name)?.rate ?? meta?.rate ?? null,
      existingKeys: existing.get(name) || 0,
      selectable: ids.length > 0 && !existing.has(name),
      reason: ids.length === 0
        ? '后台分组表里找不到这个分组名，无法创建对应 Key'
        : existing.has(name)
          ? `这个分组已经有 ${existing.get(name)} 把 Key`
          : '',
      sources: meta?.sources || [],
      channel: meta?.channel || null,
      platforms: meta?.platforms || [],
    }
  })
  return { providerId: provider.id, source: tokens.source, groups }
})

/**
 * 在站点后台按选中的分组创建 Key，并立刻落进本地台账。
 * 建好后顺手同步一次模型：分组胶囊的颜色取 modelsByGroup，不等同步就点开
 * 会还是灰色（没有供给），必须让用户再点一次「一键同步」才上色。
 *
 * 节奏：默认 2 并发 + 每完成一批等待 250ms。用户先前用高并发撞过站点 429，
 * 所以这里是「比串行快，但绝不把站点当压测目标」；429 会在 providers 层退避重试。
 * 每把 Key 在站点响应里只出现一次，所以建好就落库，整批结束再统一同步模型。
 */
/** 建 Key 的标签按用户口径：平台（模型族）+ 渠道名 + 倍率，如 claude/promax/0.14。 */
function bulkKeyLabel(job, pricing) {
  const group = job.name || ''
  const rows = (pricing?.byGroup || []).filter((m) => inv.normalizeGroup(m?.group) === group)
  const counts = new Map()
  for (const row of rows) {
    const platform = String(row?.platform || '').trim().toLowerCase()
    if (!platform) continue
    counts.set(platform, (counts.get(platform) || 0) + 1)
  }
  // 一个分组可能同时挂多个模型族，按站点定价里出现次数最多的那个命名；平手取字典序
  const platform = [...counts.entries()].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] || 'mixed'
  const channel = group.replace(/[【】]/g, '').trim() || 'default'
  const rate = (pricing?.byGroup || []).find((m) => inv.normalizeGroup(m?.group) === group && Number.isFinite(Number(m?.rate)))?.rate
  const rateText = rate === undefined || rate === null ? 'rate-unknown' : String(Math.round(Number(rate) * 1000) / 1000)
  return `${platform}/${channel}/${rateText}`.slice(0, 120)
}

route('POST', /^\/api\/providers\/([\w-]+)\/create-group-keys$/, async (ctx) => {
  const providerId = ctx.params[0]
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new HttpError(404, '站点不存在')
  const requested = Array.isArray(ctx.body?.groups) ? ctx.body.groups : []
  if (requested.length === 0) throw new HttpError(400, '请先勾选要建 Key 的分组')
  if (requested.length > 100) throw new HttpError(400, '一次最多创建 100 把 Key，请分批操作')
  const concurrency = Math.min(Math.max(Number(ctx.body?.concurrency) || 2, 1), 4)
  const tokenInfo = await withAdminToken(providerId, async (token, userId) => {
    const [byId, tokens, pricing] = await Promise.all([
      providers.fetchGroupIndex({ baseUrl: provider.baseUrl, adminToken: token }),
      providers.fetchTokenList({ baseUrl: provider.baseUrl, adminToken: token, userId, timeoutMs: 20000 }),
      loadProviderPricing(providerId).then((r) => r.pricing).catch(() => null),
    ])
    return { token, byId, tokens, pricing }
  })
  const { token, byId, tokens, pricing } = tokenInfo
  const normalize = (v) => inv.normalizeGroup(v)
  const jobs = []
  const seen = new Set()
  for (const row of requested) {
    const name = normalize(row?.name)
    if (!name || seen.has(name)) continue
    seen.add(name)
    const matches = [...byId.values()].filter((g) => normalize(g.name) === name)
    const wanted = Array.isArray(row?.groupIds) && row.groupIds.length > 0
      ? row.groupIds.map(Number).filter((id) => matches.some((g) => g.id === id))
      : matches.map((g) => g.id)
    // 不能只按「站点令牌列表里的分组名」判重：刚建好的 Key 列表可能滞后，
    // 本地台账才是刚落库的权威。两边任一已有 Key 就跳过，避免重复建、重复扣额度。
    const localHas = db.credentials.some(
      (c) => c.providerId === providerId && normalize(c.group) === name,
    )
    const siteHas = (tokens.items || []).some((t) => {
      const group = typeof t?.group === 'string' ? t.group : t?.group?.name
      return normalize(group) === name
    })
    if (wanted.length === 0 || localHas || siteHas) continue
    jobs.push({ name, groupIds: wanted })
  }
  if (jobs.length === 0) {
    return {
      ...(await buildState()),
      bulkKeyResult: { total: 0, created: 0, failed: 0, results: [], skippedReason: '选中的分组都已经有 Key，或后台分组表里找不到对应 id' },
    }
  }

  const results = []
  let cursor = 0
  const worker = async () => {
    while (cursor < jobs.length) {
      const job = jobs[cursor]
      cursor += 1
      try {
        const label = bulkKeyLabel(job, pricing)
        const created = await providers.createProviderKey({
          baseUrl: provider.baseUrl,
          adminToken: token,
          groupId: job.groupIds[0],
          groupIds: job.groupIds.length > 1 ? job.groupIds : null,
          name: label,
        })
        await inv.createCredential({
          providerId,
          label,
          secret: created.key,
          group: job.name,
          groupSource: 'auto',
        })
        results.push({ group: job.name, ok: true, keyId: created.id, tail: created.key.slice(-4) })
      } catch (error) {
        results.push({ group: job.name, ok: false, error: error.message || String(error) })
      }
      // 每批之间留一点间隔，降低被站点限流的概率
      await new Promise((resolve) => setTimeout(resolve, 250))
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, jobs.length) }, () => worker()))

  const failed = results.filter((r) => !r.ok)
  const createdCount = results.length - failed.length
  let syncResult = null
  if (createdCount > 0) {
    // 分组胶囊的颜色取 modelsByGroup（由同步落下的 offers 生成）。建完 Key 不补这一步，
    // 用户得再点一次一键同步才看到颜色——同一次操作里顺手补上，失败不影响建 Key 结果。
    syncResult = await executeProviderSync(providerId, { skipReconcile: true }).catch((error) => ({
      ok: false,
      error: error.message || String(error),
    }))
  }
  return {
    ...(syncResult && syncResult.providers ? syncResult : await buildState()),
    bulkKeyResult: {
      total: jobs.length,
      created: createdCount,
      failed: failed.length,
      results,
      synced: Boolean(syncResult && !syncResult.error),
    },
  }
})

/**
 * 定价弹窗的完整模型清单。
 *
 * 不能用 state.offers：那份按「能不能路由」过滤过（忽略/暂停的都不在），
 * 于是忽略全部之后定价页就空了。定价是数据维护，不该受路由开关影响，
 * 所以这里单独给一份「这个站全部未下线供给」，按需拉、不塞进 15 秒轮询。
 */
route('GET', /^\/api\/providers\/([\w-]+)\/pricing-offers$/, async (ctx) => {
  const db = await store.readDbCached()
  const provider = db.providers.find((p) => p.id === ctx.params[0])
  if (!provider) throw new HttpError(404, '站点不存在')
  const rows = db.offers
    .filter((offer) => offer.providerId === provider.id && !offer.delistedAt)
    .map((offer) => ({
      id: offer.id,
      providerId: offer.providerId,
      group: offer.group || '',
      upstreamName: offer.upstreamName || '',
      modelKey: offer.modelKey || '',
      inPrice: offer.inPrice ?? null,
      outPrice: offer.outPrice ?? null,
      ratio: offer.ratio ?? null,
      pricingMode: offer.pricingMode || 'manual',
      ratioSource: offer.ratioSource || null,
      currency: offer.currency || null,
      priceUnit: offer.priceUnit || null,
      priceSource: offer.priceSource || null,
      updatedAt: offer.updatedAt || null,
    }))
  const priced = rows.filter((row) => row.inPrice !== null || row.outPrice !== null || row.ratio !== null).length
  return { providerId: provider.id, offers: rows, counts: { total: rows.length, priced } }
})

// ── 认领未归属 Key ───────────────────────────────────────────────
//
// 账单里有些 Key 确实是我们的，但我们没有它的明文（换过 Key / 只在站点后台建过），
// 于是进不了 credentials、被判成「未归属」。认领就是把它登记成自己的：
// 只写 `provider.adoptedKeyTails = ["a5b9", …]`，**不伪造 credential**（那会让面板显示
// 一把不存在的 Key，也会把「Key 数量」这类统计弄错）。
// 认领只影响归属标签与口径提示，**不改任何价格字段**。
route('POST', /^\/api\/providers\/([\w-]+)\/adopt-key$/, async (ctx) => {
  const providerId = ctx.params[0]
  const tail = String(ctx.body.tail || '').trim().toLowerCase()
  if (!/^[0-9a-z]{4}$/.test(tail)) throw new HttpError(400, '尾号必须是 4 位字母或数字')
  let out = null
  await store.mutate((db) => {
    const provider = (db.providers || []).find((p) => p.id === providerId)
    if (!provider) throw new HttpError(404, '站点不存在')
    const known = provider.unassignedKeys && typeof provider.unassignedKeys === 'object' ? provider.unassignedKeys : {}
    if (!known[tail]) throw new HttpError(400, `没有尾号 ${tail} 的未归属 Key（先同步一次账单）`)
    const list = Array.isArray(provider.adoptedKeyTails) ? provider.adoptedKeyTails.slice() : []
    if (!list.includes(tail)) list.push(tail)
    provider.adoptedKeyTails = list
    out = { tail, name: known[tail].name || '', requests: known[tail].requests || 0, adopted: list.length }
    return db
  })
  return { ok: true, providerId, ...out }
})

route('POST', /^\/api\/providers\/([\w-]+)\/apply-group$/, async (ctx) => {
  const providerId = ctx.params[0]
  const group = inv.normalizeGroup(ctx.body.group)
  const credentialId = String(ctx.body.credentialId || '')
  const { db, provider, credential, credentials, pricing, match, benchTable, byGroupModel } =
    await loadProviderPricing(providerId)

  // 分组是 Key 的属性，必须作用在「你点的那把 Key」上，不能默认第一把
  const target = credentials.find((c) => c.id === credentialId) || credential
  if (!target) throw new HttpError(400, '该站点还没有 Key')

  // 分组删掉之后重新导入：那把 Key 名下的供给行跟着分组一起删了，光应用倍率只会
  // 更新 0 条，分组看起来再也加不回来。所以「这个 Key 一条供给都没有」时，先按它
  // 重新拉一次模型把行建出来——和「识别分组」共用同一份实现（inv.importCredentialModels）。
  const timeoutMs = Math.min(Number(db.settings?.probeTimeoutMs) || 15000, 20000)
  const imported = await inv.importCredentialModels(provider, target, group, { timeoutMs })
  const resynced = imported.imported
  const resyncError = imported.error

  // 分组名两侧可能有空白差异（实测 Key 存的「国模-0045 p哥」与站点公布的
  // 「国模-0045 p哥 」差一个尾随空格），归一化后再匹配，否则倍率解析成 null，
  // 落价会退回「原价手填」，价格直接放大约 10 倍
  const normGroup = (value) => inv.normalizeGroup(value)
  const rateOfGroup = new Map(pricing.groups.map((g) => [normGroup(g.name), g.rate]))
  const rates = pricing.groups.map((g) => g.rate).filter((r) => typeof r === 'number')
  const uniformRate = rates.length > 0 && rates.every((r) => r === rates[0]) ? rates[0] : null
  // 站点分组表里还有没有这个名字。站方改过分组名之后就没有了，而「查不到倍率」
  // 在那种情况下不是「站点没公布倍率」——不能按原价 × 1 落价（会贵一个倍率）
  let rate = group && rateOfGroup.has(normGroup(group)) ? rateOfGroup.get(normGroup(group)) : uniformRate
  // 站点没给这个分组的倍率时，再按分组名 / 输入输出价对官方价补一次；
  // loadProviderPricing 已经为站点分组表里的名字补过，这里兜住只在 Key 上见过的分组名
  if (group && rate === null) {
    const groupKey = normGroup(group)
    const groupRows = (pricing.byGroup || []).filter((m) => normGroup(m?.group) === groupKey)
    const guessed = guessGroupRate(group, groupRows, benchTable)
    if (guessed) rate = guessed.rate
  }
  // 分组过期 = 分组表里没这个名字，而且令牌列表也没给倍率。两者同时落空才是真的没法算。
  // 反过来，站点没在「可用渠道」里公开某些专属分组（实测 [CC2] 只在令牌列表里有，
  // 倍率 0.55 也是那边给的），那种情况价格能算对，不能当成过期去跳过
  const groupKnown =
    !group || pricing.groups.length === 0 || rate !== null || rateOfGroup.has(normGroup(group))

  // 记下这把 Key 属于哪个分组，下次打开就不用再选
  const prevGroup = inv.normalizeGroup(target.group)
  if (group !== prevGroup) {
    // 用户在「导入倍率」里手选的分组：标记 manual，之后自动识别不覆盖
    await inv.updateCredential(target.id, { group, groupSource: 'manual' })
  }

  let updated = 0
  let viaRatio = 0
  let viaPercall = 0
  let modelTotal = 0
  const unmatched = []
  const missingBench = []

  await store.mutate((d) => {
    for (const offer of d.offers) {
      if (offer.providerId !== provider.id) continue
      modelTotal += 1
      // 只接管属于这把 Key 的行。优先按 credentialId 精确判断——
      // 两把 Key 都在默认分组时，光看 group 会互相踩。
      // 没有 credentialId 的老数据才回落到 group 比较。
      if (offer.credentialId) {
        if (offer.credentialId !== target.id) continue
      } else if (inv.normalizeGroup(offer.group) !== inv.normalizeGroup(prevGroup)) {
        continue
      }

      const hit = match(offer, group)
      if (!hit) {
        unmatched.push(offer.upstreamName)
        continue
      }

      const key = offer.benchmarkKey || offer.modelKey || offer.upstreamName
      // 落价三分支（免费优先 / 倍率模式 / 广场价×倍率）与 detect-groups 共用
      // inv.applySitePricing——exact 只认本分组精确命中，全站回落价用它判免费会误伤
      // 标价变更检测：站点这次给的价与库里存量不同就记一条（值没变不写）
      const priceBefore = { inPrice: offer.inPrice, outPrice: offer.outPrice, ratio: offer.ratio }
      const via = inv.applySitePricing(offer, {
        exact: byGroupModel.get(`${group}::${offer.modelKey}`) || null,
        rate,
        sitePrice: hit,
        // 基准价查表带归一：站上叫 claude-opus-4-5、基准价表里叫 claude-opus-4.5
        // 是完全正常的事，按原名查会得出「没基准价 → 落成手填价」的结论，倍率就白丢了
        hasBench: Boolean(bench.benchmarkEntry(benchTable, key)),
        groupKnown,
      })
      const priceChanges = diffOffer(priceBefore, {
        inPrice: offer.inPrice,
        outPrice: offer.outPrice,
        ratio: offer.ratio,
      })
      if (priceChanges.length > 0) {
        const prov = db.providers.find((p) => p.id === offer.providerId)
        recordPriceChanges(db, {
          providerId: offer.providerId,
          providerName: prov ? prov.name : '',
          offer,
          changes: priceChanges,
          source: 'sync',
        })
      }
      if (via === 'ratio') viaRatio += 1
      if (via === 'percall') viaPercall += 1
      if (via === 'manual' && !bench.benchmarkEntry(benchTable, key)) missingBench.push(offer.upstreamName)

      // 行上标出它属于哪个分组，页面就不用再显示「默认分组」了
      if (group) offer.group = group
      offer.updatedAt = new Date().toISOString()
      updated += 1
    }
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
      modelTotal,
      // 站点分组表里没有这个分组名（站方多半改过名）：此时倍率对不上、价格不落，
      // 前端要明确提示去「选分组」重新选一次，而不是让用户以为已经生效
      groupUnknown: !groupKnown,
      // 分组被删掉之后重新导入时，按这把 Key 补回来的模型数（0 = 没有重建）
      resynced,
      resyncError,
      // 明确回传「改的是哪把 Key」，前端据此提示，避免「我改的是第二把，第一把却变了」
      credentialId: target.id,
      credentialLabel: target.label,
    },
  }
})

/**
 * 从站点后台的「令牌列表」反查每把 Key 属于哪个分组，并直接按各自的分组应用倍率。
 *
 * 这一步比「让用户从十几个分组里猜」可靠得多：分组是你买套餐时的商务事实，
 * 站点后台存着，我们只需要读出来。
 */
/**
 * 识别分组并把倍率落到供给行上（detect-groups 的主体）。
 *
 * 抽成函数是为了让 POST /sync 也能调用：单站「同步」必须是完整同步
 * （模型 + 余额 + 分组 + 价格），不能只有全站的「立即同步」才做全套。
 * 抛错语义保持不变，调用方自己决定要不要把它当成整轮失败。
 */
async function detectGroupsFor(providerId) {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new HttpError(404, '站点不存在')

  const adminToken = await inv.ensureAdminToken(provider.id)
  if (!adminToken) {
    throw new HttpError(400, '需要先在站点卡片上填「令牌」，才能读后台的令牌列表')
  }

  const credentials = db.credentials.filter((c) => c.providerId === provider.id)
  if (credentials.length === 0) throw new HttpError(400, '该站点还没有 Key')

  let items = []
  let source = null
  try {
    const fetched = await withAdminToken(provider.id, (token, userId) =>
      providers.fetchTokenList({ baseUrl: provider.baseUrl, adminToken: token, userId, timeoutMs: 20000 }),
    )
    items = fetched.items
    source = fetched.source
    await inv.setTokenStatus(provider.id, { ok: true })
  } catch (error) {
    // 401/403 说明令牌本身失效，别的错（网络、结构）不算令牌的锅
    if (/40[13]/.test(String(error?.message || ''))) {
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
  const normGroupName = (value) => inv.normalizeGroup(value)
  const rateOfGroup = new Map(pricing.groups.map((g) => [normGroupName(g.name), g.rate]))
  const importTimeoutMs = Math.min(Number(db.settings?.probeTimeoutMs) || 15000, 20000)

  const results = []
  for (const credential of credentials) {
    const secret = await inv.revealSecret(credential.id)
    // 明文匹配优先；站点把列表掩码时退到「尾号匹配」——掩码值导不进来，
    // 但尾 4 位是真的，用户手动贴的 Key 存着 tail，够认出是哪一把
    const bySecret = providers.matchTokenBySecret(items, secret)
    const hit = bySecret || providers.matchTokenByTail(items, credential.tail)
    // 分组名必须归一化再写入：offers 与 credentials 两边口径不一致时，
    // 下一轮 syncOffers 的去重键就永远匹配不上，于是每同步一次就多插一整套
    // 重复行（实测一个模型积到 7 份，比价页同一分组刷出 7 行一模一样的）
    const group = inv.normalizeGroup(hit?.group)
    if (!group) {
      results.push({
        credentialId: credential.id,
        label: credential.label,
        matched: false,
        reason: hit ? '这把 Key 在后台没有分组' : '后台令牌列表里找不到这把 Key',
      })
      continue
    }
    // 后台识别只写 auto：用户在「导入倍率」里手选过的分组是商务事实，
    // 后台令牌列表的线索不能覆盖它（识别结果仍会显示在结果里）
    const manualPinned = credential.groupSource === 'manual'
    if (!manualPinned) await inv.updateCredential(credential.id, { group, groupSource: 'auto' })
    // 令牌里直接带了倍率就用它（Sub2API），否则查价格表，再不行走名称 / 官方价兜底
    let rate = typeof hit.rate === 'number' ? hit.rate : (rateOfGroup.get(normGroupName(group)) ?? null)
    if (rate === null) {
      const groupKey = normGroupName(group)
      const groupRows = (pricing.byGroup || []).filter((m) => normGroupName(m?.group) === groupKey)
      const guessed = guessGroupRate(group, groupRows, benchTable)
      if (guessed) rate = guessed.rate
    }
    // 这把 Key 名下一条供给都没有（新加的 Key、或分组被删后重加）：光把分组名
    // 记下来，界面上它永远是「0 个模型」，用户看到的就是「GM1 里的 Deepseek
    // 读不出来」。这里按它自己的 Key 把模型导进来（与「选分组」同一份实现）。
    const importedModels = await inv.importCredentialModels(provider, credential, group, {
      timeoutMs: importTimeoutMs,
    })
    results.push({
      credentialId: credential.id,
      label: credential.label,
      matched: true,
      // 这条分组是从哪认出来的：明文 / 尾号（掩码列表）
      matchedBy: bySecret ? 'secret' : 'tail',
      group,
      tokenName: hit.name || '',
      rate,
      // 手选过的 Key 后台识别不覆盖，但倍率仍按后台分组落价（分组归属不动）
      pinned: manualPinned,
      updated: 0,
      // 本次顺手导入了几个模型（0 = 已有供给行，或拉模型失败）
      imported: importedModels.imported,
      importError: importedModels.error,
      // 站点分组表里没这个名字，而且令牌列表也没给倍率：站方多半改过名，价格不能动
      groupUnknown:
        rate === null && pricing.groups.length > 0 && !rateOfGroup.has(normGroupName(group)),
    })
  }

  // 按每把 Key 自己的分组落倍率。只动属于该 Key 的行，互不干扰。
  // 落价三分支（免费优先 / 倍率模式 / 广场价×倍率）与 apply-group 共用
  // inv.applySitePricing——两处此前各写一遍，细节已经漂移过一次
  await store.mutate((d) => {
    for (const row of results) {
      if (!row.matched) continue
      // 手选过分组的 Key：分组归属与倍率都不动（用户买的那一档是商务事实），
      // 只在结果里报告后台识别到的分组供参考
      if (row.pinned) continue
      for (const offer of d.offers) {
        if (offer.providerId !== provider.id) continue
        if (offer.credentialId !== row.credentialId) continue

        const key = offer.benchmarkKey || offer.modelKey || offer.upstreamName
        const hit = match(offer, row.group)
        // 分组名先写上——这一步不依赖价格表，读不到广场也该记住「你属于哪个分组」
        offer.group = inv.normalizeGroup(row.group)

        const priceBefore = { inPrice: offer.inPrice, outPrice: offer.outPrice, ratio: offer.ratio }
        const via = inv.applySitePricing(offer, {
          exact: byGroupModel.get(`${inv.normalizeGroup(row.group)}::${offer.modelKey}`) || null,
          rate: row.rate,
          sitePrice: hit,
          hasBench: Boolean(benchTable[key]),
          groupKnown: !row.groupUnknown,
        })
        // 第二处同步落价点（detect-groups / 应用分组）：同样记录站点改价
        const priceChanges = diffOffer(priceBefore, {
          inPrice: offer.inPrice,
          outPrice: offer.outPrice,
          ratio: offer.ratio,
        })
        if (priceChanges.length > 0) {
          recordPriceChanges(db, {
            providerId: offer.providerId,
            providerName: provider.name || '',
            offer,
            changes: priceChanges,
            source: 'sync',
          })
        }
        if (via === 'skip') {
          // 既没有基准价、也没有广场价：只记分组，价格留给用户自己填
          offer.updatedAt = new Date().toISOString()
          row.unpriced = (row.unpriced || 0) + 1
          continue
        }
        offer.updatedAt = new Date().toISOString()
        row.updated += 1
      }
    }
  })

  return {
    detectResult: {
      tokenCount: items.length,
      source,
      keyCount: credentials.length,
      matched: results.filter((r) => r.matched).length,
      pricingError,
      results,
    },
  }
}

route('POST', /^\/api\/providers\/([\w-]+)\/detect-groups$/, async (ctx) => {
  return { ...(await buildState()), ...(await detectGroupsFor(ctx.params[0])) }
})

/** 把自定义倍率恢复成站点公布的值。 */
route('POST', /^\/api\/providers\/([\w-]+)\/restore-ratio$/, async (ctx) => {
  const group = ctx.body?.group
  const result = await inv.restoreSiteRatio(ctx.params[0], group)
  return { ...(await buildState()), restoreResult: result }
})

/**
 * 同步站点原始走账清单。
 *
 * 和上面的 usage-check 是两件事，别混：
 *   usage-check —— 拿站点账单去核**我们的估算**准不准（诊断用）
 *   这个        —— 把账单本身当**权威数据源**存下来（比价、单价、台账校验都用它）
 *
 * POST /api/ledger/sync            全部站点
 * POST /api/ledger/sync/:providerId 单个站点
 */
route('POST', /^\/api\/ledger\/sync$/, async (ctx) => {
  const days = Number(ctx.body?.days)
  const result = await syncAllLedgers({
    days: Number.isFinite(days) ? Math.min(Math.max(days, 0), 30) : BACKFILL_DAYS,
    force: Boolean(ctx.body?.force),
    // 治折后价残留：要真改台账价格，必须显式请求（前端给一个单独的按钮）
    healPrices: Boolean(ctx.body?.healPrices),
  })
  // 结果必须放独立键：state 里已经有 providers（站点列表），
  // 直接 {...result, ...state} 会让站点列表把同步结果整个盖掉，
  // 前端读 res.providers 拿到的就是站点对象（没有 ok/error 字段）——
  // 实测表现是「已同步 0 个站点，6 个失败：undefined」
  return { ...(await buildState({ light: true })), ledgerResult: result }
})

route('POST', /^\/api\/ledger\/sync\/([\w-]+)$/, async (ctx) => {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === ctx.params[0])
  if (!provider) throw new HttpError(404, '站点不存在')
  const adminToken = await inv.ensureAdminToken(provider.id)
  if (!adminToken) {
    throw new HttpError(400, '需要先在站点卡片上点「令牌」，填一个站点后台的登录令牌')
  }
  const days = Number(ctx.body?.days)
  const result = await syncProviderLedger(provider, {
    adminToken,
    days: Number.isFinite(days) ? Math.min(Math.max(days, 0), 30) : BACKFILL_DAYS,
    force: Boolean(ctx.body?.force),
    healPrices: Boolean(ctx.body?.healPrices),
  })
  return { ...(await buildState({ light: true })), ledgerResult: result }
})

/** 只读账单视图（前端轮询/展开明细时用，不带整份 state） */
route('GET', /^\/api\/ledger$/, async (ctx) => {
  const db = await store.readDbCached()
  const days = Number(ctx.query.get('days'))
  return buildLedgerView(db, { days: Number.isFinite(days) ? Math.min(Math.max(days, 1), 30) : 7 })
})

/**
 * 扣费核对：拉站方记录的用量/消费，和「我们按当前价格估算的消费」对比。
 * 差异大说明倍率有水分、或者计费口径不一致。
 */
route('POST', /^\/api\/providers\/([\w-]+)\/usage-check$/, async (ctx) => {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === ctx.params[0])
  if (!provider) throw new HttpError(404, '站点不存在')
  const credential = db.credentials.find((c) => c.providerId === provider.id)
  if (!credential) throw new HttpError(400, '该站还没有 Key')
  const adminToken = await inv.ensureAdminToken(provider.id)
  if (!adminToken) {
    throw new HttpError(400, '需要先在站点卡片上点「令牌」，填一个站点后台的登录令牌')
  }

  const raw = await providers.fetchSiteUsage({ baseUrl: provider.baseUrl, adminToken })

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
      // 复合键解析走 usage.js 的唯一实现：现版键是 keyId / providerId / group / model，
      // 自己 split('|') 在新格式上什么都切不出来，providerId 判等永远不成立，
      // 整个桶被 continue 掉——核验面板会显示「本地估算 0」。model 里含 |
      // 的情况也由它统一处理，不用在这里再 join 一遍。
      const { providerId, model } = parseComposite(composite)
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
 * 余额写回站点。字段口径（余额 / 赠金 / 到期）在 inv.applyBalanceResult，
 * 这里只负责找到站点——手动读余额、采集、重登重试三处都走它，别再各写一遍。
 */
async function persistBalance(providerId, result, at) {
  return store.mutate((db) => {
    const provider = db.providers.find((p) => p.id === providerId)
    return inv.applyBalanceResult(provider, result, at)
  })
}

/**
 * 读一次余额并写回站点（balance 路由的主体）。
 *
 * 抽成函数是为了让 POST /sync 复用：单站「同步」应当是完整同步
 * （模型 + 余额 + 分组 + 价格），而不是只有全站的「立即同步」才做全套。
 * 返回 { ok, ... } 形状与 providers.tryBalanceWithKeys 一致，失败不抛错
 * ——余额读不到不该让整轮同步失败，卡片上会显示原因并保留上次值。
 */
async function readBalanceFor(providerId) {
  const db = await store.readDb()
  const provider = db.providers.find((p) => p.id === providerId)
  if (!provider) throw new HttpError(404, '站点不存在')
  const credentials = db.credentials.filter((c) => c.providerId === provider.id)

  // 余额是「账号级」的：有管理令牌就够了，不需要任何 sk- Key。
  // 以前这里先要求至少一把 Key，导致令牌已填、Key 还没导的站（new-api 把令牌列表
  // 做了掩码，导不进来）连余额都读不到，一键同步三项全报「该站点还没有 Key」。
  const adminToken = await inv.ensureAdminToken(provider.id)
  if (credentials.length === 0 && !adminToken) throw new HttpError(400, '该站点还没有 Key')

  // 校准充值汇率：读余额正是最需要它的时刻（¥7=1 单位的站，余额不折就是错的）
  await inv.refreshSiteUnitPrice(provider.id).catch(() => null)

  // 所有 Key 都试（与 sync 同口径）：旧 Key 过期、新 Key 可用时也能读到余额
  const apiKeys = (await Promise.all(credentials.map((c) => inv.revealSecret(c.id)))).filter(Boolean)
  const result = await providers.tryBalanceWithKeys({
    baseUrl: provider.baseUrl,
    apiKeys,
    adminToken,
    kind: provider.kind,
    userId: provider.adminUserId,
  })
  // 令牌失效会挂在 reason 里（HTTP 401/403）——登录过的站先自动重登一次
  // 再试；手动令牌/重登失败才标红到卡片
  if (adminToken && !result.ok && /(?:HTTP )?40[13]/.test(String(result.reason || ''))) {
    const relogin = await inv.autoRelogin(provider.id)
    if (relogin.ok) {
      const retried = await providers.tryBalanceWithKeys({
        baseUrl: provider.baseUrl,
        apiKeys,
        adminToken: relogin.token,
        userId: (await store.readDb()).providers.find(p => p.id === provider.id)?.adminUserId,
        kind: provider.kind,
      })
      if (retried.ok) {
        await persistBalance(provider.id, retried)
        return retried
      }
      result.reason = retried.reason || result.reason
    }
  }
  if (adminToken) {
    const bad = /(?:HTTP )?40[13]/.test(String(result.reason || ''))
    if (bad) await inv.setTokenStatus(provider.id, { ok: false, message: result.reason, status: 401 })
    else if (result.ok) await inv.setTokenStatus(provider.id, { ok: true })
  }
  // 余额是账号级的，写回站点——挂在 Key 上会导致「加第二个 Key 余额显示 0」
  if (result.ok) {
    // 写回站点 + 手动刷一次余额也进曲线——否则用户点了刷新，图上却没动静。
    // 两件事放同一份 mutate 里，卡片和曲线不会一个新一个旧
    const at = new Date().toISOString()
    await store.mutate((current) => {
      inv.applyBalanceResult(
        current.providers.find((p) => p.id === provider.id),
        result,
        at,
      )
      return applySnapshot(current, { providerId: provider.id, at, balance: result })
    })
  } else {
    await persistBalance(provider.id, result)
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

route('GET', /^\/api\/fx$/, async () => {
  const fx = await fxLib.readFx()
  return { ...fx, stale: fxLib.isStale(fx), refreshMs: fxLib.FX_REFRESH_MS }
})

route('POST', /^\/api\/fx\/refresh$/, async () => {
  const result = await fxLib.refreshFx({ logger: console })
  if (!result.ok) {
    // 手动模式与网络失败都如实告诉页面，让用户知道「没更新」而不是假装成功
    if (result.error === 'manual') return { ...result, hint: '当前是手动汇率，先恢复自动再刷新' }
    return { ...result, hint: '拉取失败，继续用上一次的汇率' }
  }
  return result
})

/**
 * 渠道状态：把各站后台「渠道状态」的监控数据拉回来（只读）。
 *
 * 数据源是 Sub2API 的 /api/v1/channel-monitors：每条渠道的当前状态、
 * 7 天可用率、对话延迟、缓存命中率、平均输出速度和最近 60 次探测时间线。
 *
 * 更新节奏：daemon 后台每 30 秒主动刷新一次（站点自己约 60 秒更新一轮），
 * 页面进入时直接拿内存里的结果，不再等一次实时请求；超过 TTL 的缓存先返回旧值，
 * 同时后台补新值（stale-while-revalidate），手动刷新带 refresh=1 才强制等新结果。
 */
const CHANNEL_STATUS_TTL_MS = 20_000
const CHANNEL_STATUS_POLL_MS = 30_000
const CHANNEL_STATUS_DAYS = 7
const channelStatusCache = new Map()
// 同一个 provider + days 的抓取正在跑时复用同一个 Promise，避免定时轮询和页面请求同时打站点
const channelStatusInflight = new Map()
// 渠道状态最近一次抓取结果的内存副本：智能决策页拿它当「渠道状态」这一层指标来源，
// 探针/决策页也拿它给模型打渠道状态徽章。后台定时刷新和页面请求共用同一份结果。
const channelMetricsStore = new Map()
/** 单测专用：渠道状态缓存测试要连续换 mock 响应时直接清掉。 */
export function __testResetChannelStatusCache() {
  channelStatusCache.clear()
  channelStatusInflight.clear()
  channelMetricsStore.clear()
}
const channelNum = (value) => (value === null || value === undefined || value === '' ? null : Number.isFinite(Number(value)) ? Number(value) : null)
// 时间线里算「可用」的状态：operational/healthy/ok 正常，degraded/warning 慢但还活着也算可用；
// error/failed/offline/critical 与其它非 unknown 状态都按不可用计。
const CHANNEL_TIMELINE_UP = new Set(['operational', 'healthy', 'ok', 'success', 'degraded', 'warning'])
/**
 * 从渠道的探测时间线计算近 1 小时统计：站点每条约 60 秒一条、最多 60 条，
 * 用最新一条的时间戳往前推 60 分钟做窗口，避免时间线稀疏时把更早的记录也算进来。
 * 返回的 availability 是 0–100 的百分数（与 availability_7d 同口径），没点就是 null。
 */
function channelTimelineStats(timeline) {
  const list = Array.isArray(timeline) ? timeline : []
  if (list.length === 0) return { ok: 0, bad: 0, total: 0, mixed: false, availability: null }
  const times = list
    .map((point) => Date.parse(point?.at || point?.checked_at || ''))
    .filter(Number.isFinite)
  const newest = times.length > 0 ? Math.max(...times) : null
  const cutoff = newest !== null ? newest - 3_600_000 : null
  let ok = 0
  let bad = 0
  for (const point of list) {
    const key = String(point?.status || '').toLowerCase()
    if (!key || key === 'unknown') continue
    if (cutoff !== null) {
      const ts = Date.parse(point?.at || point?.checked_at || '')
      if (Number.isFinite(ts) && ts < cutoff) continue
    }
    if (CHANNEL_TIMELINE_UP.has(key)) ok += 1
    else bad += 1
  }
  const total = ok + bad
  return {
    ok,
    bad,
    total,
    mixed: ok > 0 && bad > 0,
    availability: total > 0 ? Math.round((ok / total) * 10000) / 100 : null,
  }
}
const SNAPSHOT_MAX_AGE_MS = 180_000
const SNAPSHOT_MAX_FUTURE_MS = 60_000
/** 与站点前端同口径：快照生成时间必须在 3 分钟内且不能超前超过 1 分钟。 */
function channelSnapshotFresh(snapshot, now = Date.now()) {
  const ts = Date.parse(snapshot?.generated_at || '')
  if (!Number.isFinite(ts)) return false
  const age = now - ts
  return age >= -SNAPSHOT_MAX_FUTURE_MS && age <= SNAPSHOT_MAX_AGE_MS
}

function normalizeChannelMonitor(item) {
  const name = String(item?.name || '')
  const rateMatch = name.match(/^【([0-9]+(?:\.[0-9]+)?)】/)
  const usage = item?.usage_metrics || null
  const firstTokenMs = channelNum(
    item?.first_token_ms ??
      item?.firstTokenMs ??
      usage?.first_token_ms ??
      item?.ttft_p50_ms ??
      usage?.ttft_p50_ms,
  )
  const timeline = (Array.isArray(item?.timeline) ? item.timeline : []).slice(-60).map((point) => ({
    status: point?.status || 'unknown',
    latencyMs: channelNum(point?.latency_ms),
    pingMs: channelNum(point?.ping_latency_ms),
    at: point?.checked_at || null,
  }))
  return {
    id: item?.id ?? null,
    name,
    provider: item?.provider || null,
    group: item?.group_name || '',
    primaryModel: item?.primary_model || '',
    status: item?.primary_status || 'unknown',
    latencyMs: channelNum(item?.primary_latency_ms),
    pingMs: channelNum(item?.primary_ping_latency_ms),
    availability: channelNum(item?.availability_7d ?? item?.availability),
    // 近 1 小时可用率由时间线现算（站点只给 7 天可用率，那个对「现在是不是挂了」太钝）
    availability1h: channelTimelineStats(timeline).availability,
    // 新版站会在 usage_metrics 里给这两个数；老站（实测 rapid 等）只给探测数据，
    // 根本没有这段。不能把「字段不存在」和「命中率 0」混为一谈——前者是没数据，
    // 后者是明确的质量结论。rawUsagePresent 让前端把「—」解释成「站方没给」。
    rawUsagePresent: Boolean(usage),
    cacheHitRate: channelNum(usage?.cache_hit_rate),
    outputTps: channelNum(usage?.average_output_tps),
    windowHours: channelNum(usage?.window_hours),
    updatedAt: usage?.updated_at || null,
    // 统一后的首字指标：Rapid 静态快照的 ttft_p50_ms、yyds V3 的
    // insight.ttft_p50_ms、或站点 usage_metrics 里带来的首字都落到这里。
    firstTokenMs,
    firstTokenLabel:
      item?.first_token_label || item?.ttft_label || usage?.first_token_label || null,
    metricSource: item?.metric_source || usage?.metric_source || (usage ? 'usage_metrics' : null),
    metricUpdatedAt: usage?.updated_at || null,
    sampleCount: channelNum(usage?.sample_count ?? item?.sample_count),
    // 站点监控不给 usage_metrics 时，仍带一个「这个渠道最近有没有真实用量」
    // 的提示。缓存命中率/平均输出的具体数只能由用量台账按同站同分组回填，
    // 不能拿全站 usage 冒充某一条渠道的表现。
    hasLocalUsage: false,
    enabled: item?.enabled !== false,
    visibility: item?.visibility || '',
    extraModels: Array.isArray(item?.extra_models)
      ? item.extra_models.map((m) => (typeof m === 'string' ? m : m?.name || m?.model)).filter(Boolean)
      : [],
    timeline,
    rate: rateMatch ? Number(rateMatch[1]) : null,
  }
}

/** 新版渠道监控矩阵（yyds 等 V3 站）的一行 → 标准渠道监控形状。 */
function matrixItemToMonitor(item) {
  const insight = item?.insight || {}
  const metrics = item?.metrics || {}
  const rawCache = insight.cache_rate ?? metrics.cache_rate
  const rawAvailability =
    insight.availability ??
    (Number.isFinite(channelNum(metrics.success_rate)) ? channelNum(metrics.success_rate) : null)
  const firstToken = channelNum(insight.ttft_p50_ms ?? metrics.ttft?.p50_ms)
  const tps = channelNum(insight.output_tps_p50)
  const pct = (value) => (value === null ? null : value <= 1 ? value * 100 : value)
  const statusOf = (raw) => {
    const key = String(raw || '').toLowerCase()
    if (key === 'healthy' || key === 'operational') return 'operational'
    if (key === 'warning' || key === 'degraded') return 'degraded'
    if (key === 'critical' || key === 'error' || key === 'failed') return 'error'
    return 'unknown'
  }
  const status = statusOf(insight.status) !== 'unknown'
    ? statusOf(insight.status)
    : statusOf(item?.health?.overall)
  const usage = {}
  const cache = pct(channelNum(rawCache))
  if (cache !== null) usage.cache_hit_rate = cache
  if (tps !== null) usage.average_output_tps = tps
  if (firstToken !== null) usage.first_token_ms = firstToken
  if (firstToken !== null) usage.first_token_label = '首 Token P50'
  if (insight.bucket_start) usage.updated_at = insight.bucket_start
  const sampleCount = channelNum(metrics.ttft?.sample_count)
  if (sampleCount !== null) usage.sample_count = sampleCount
  usage.metric_source = 'usage_logs'
  return {
    id: `${item?.platform || ''}:${item?.group_id ?? item?.group_name ?? ''}`,
    name: item?.group_name || `${item?.platform || ''} #${item?.group_id ?? ''}`,
    provider: item?.platform || null,
    group_name: item?.group_name || '',
    primary_model: '',
    primary_status: status,
    availability_7d: pct(channelNum(rawAvailability)),
    usage_metrics: Object.keys(usage).length > 1 ? usage : null,
  }
}

/** 把 Rapid 静态快照里的缓存率 / 首字 / 真实可用率按渠道 id 补到基础监控行上。 */
function applySnapshotMetrics(row, snap, snapshot) {
  if (!snap) return row
  const out = { ...row }
  if (snap.group_name && !out.group) out.group = String(snap.group_name)
  if (snap.model && !out.primaryModel) out.primaryModel = String(snap.model)
  if (snap.status && (out.status === 'unknown' || !out.status)) out.status = String(snap.status)
  const success = channelNum(snap.success_rate ?? snap.availability)
  if (success !== null) out.availability = success
  const cache = channelNum(snap.cache_rate)
  if (cache !== null) {
    out.cacheHitRate = cache
    out.rawUsagePresent = true
  }
  const ttft = channelNum(snap.ttft_p50_ms ?? snap.ttft_ms ?? snap.first_token_ms)
  if (ttft !== null) {
    out.firstTokenMs = ttft
    if (!out.firstTokenLabel) out.firstTokenLabel = snap.ttft_label || '首字 P50'
  }
  if (snap.ttft_label) out.firstTokenLabel = String(snap.ttft_label)
  if (snap.metric_source) out.metricSource = String(snap.metric_source)
  out.metricUpdatedAt = snap.checked_at || snapshot?.generated_at || out.metricUpdatedAt
  const samples = channelNum(snap.sample_count)
  if (samples !== null) out.sampleCount = samples
  return out
}

function channelMatrixRange(days) {
  if (days <= 1) return '90m'
  if (days <= 2) return '24h'
  if (days <= 7) return '7d'
  return '30d'
}

const channelNorm = (value) => String(value || '').replace(/\s+/g, ' ').trim().toLowerCase()

/**
 * 在渠道指标里找候选对应的那条：先按 primaryModel 匹配（渠道监控只探主模型，
 * extraModels 没被单独探过，不能继承主模型的指标），同一模型有多个渠道时优先
 * 分组也对得上的；只有不含 primaryModel 的分组级记录（V3 matrix 这类平台×分组
 * 汇总）才按分组匹配。
 *
 * 不再「分组优先」：分组里往往有多个模型，而带 primaryModel 的渠道记录只代表
 * 主探测模型那一个，按分组套给同组其它模型会把 Hydrogen 的可用率/首字套到 Neo 上。
 */
function findChannelMetricForOffer(store, providerId, group, names) {
  const entry = store.get(providerId)
  if (!entry) return null
  const items = Array.isArray(entry.items) ? entry.items : []
  const targetGroup = channelNorm(group)
  const nameSet = new Set((names || []).filter(Boolean).map(channelNorm))
  if (nameSet.size > 0) {
    const byModel = items.filter((item) => item?.primaryModel && nameSet.has(channelNorm(item.primaryModel)))
    if (byModel.length > 0) {
      if (targetGroup) {
        const exact = byModel.find(
          (item) => channelNorm(item?.group) === targetGroup || channelNorm(item?.name) === targetGroup,
        )
        if (exact) return exact
      }
      return byModel[0]
    }
  }
  if (targetGroup) {
    const groupLevel = items.find(
      (item) =>
        !item?.primaryModel &&
        (channelNorm(item?.group) === targetGroup || channelNorm(item?.name) === targetGroup),
    )
    if (groupLevel) return groupLevel
  }
  return null
}

/**
 * 渠道状态 → 模型状态（只用于页面展示，不写回 score.status / tags / admission）。
 *
 * 为什么不能按分组把渠道状态套给同组所有模型：渠道监控的 primary_status 是
 * 对 primary_model 那一个模型的探测结论，同组/同渠道的其它模型（例如同一个渠道
 * 里 Hydrogen 挂了但 Neo 正常）并没有被这条记录单独证明异常。按分组硬套会把
 * Neo 一起标成不可用。所以状态归因只认模型本身：
 *   - 渠道记录带 primaryModel 时，只匹配 upstreamName/modelKey 等于 primaryModel 的供给；
 *   - 没有 primaryModel 的渠道记录（V3 matrix 这类按平台×分组汇总的）才按分组匹配，
 *     并标 match='group'，前端把它当分组级兜底。
 * 同一条模型有多个渠道记录时取最严重的状态（有 error 就不会被另一条 operational 盖掉）。
 */
const CHANNEL_STATUS_SEVERITY = { operational: 0, unknown: 0, degraded: 1, warning: 1, error: 2, failed: 2, offline: 2, critical: 2 }
// 渠道状态里算「明确坏了」、应作为准入失败的原始状态（degraded 只是慢，不算）
const CHANNEL_BLOCK_STATUSES = new Set(['error', 'failed', 'offline', 'critical'])
/**
 * 渠道状态是否构成准入失败。
 * 只有「匹配到 primary_model 的模型级记录」且原始状态是明确报错时才算；
 * 分组级记录（match='group'）不阻断——不清楚组里具体哪个模型坏了。
 */
function channelAdmissionFailure(channel) {
  if (!channel || channel.match !== 'model') return null
  const status = String(channel.status || '').toLowerCase()
  if (!CHANNEL_BLOCK_STATUSES.has(status)) return null
  const who = channel.channelName || channel.group || '渠道'
  const model = channel.model ? `主模型 ${channel.model}` : '主模型'
  const avail =
    channel.availability1h !== null && channel.availability1h !== undefined
      ? `，近 1 小时可用率 ${Number(channel.availability1h).toFixed(1)}%`
      : ''
  return {
    kind: 'channel',
    text: `渠道状态不可用：${who} 的${model}探测报错${avail}`,
  }
}
function channelStatusForOffer(store, offer) {
  if (!offer) return null
  const entry = store.get(offer.providerId)
  if (!entry) return null
  const items = Array.isArray(entry.items) ? entry.items : []
  const names = new Set([offer.upstreamName, offer.modelKey].filter(Boolean).map(channelNorm))
  if (names.size === 0) return null
  let matches = items
    .filter((item) => item?.primaryModel && names.has(channelNorm(item.primaryModel)))
    .map((item) => ({ item, match: 'model' }))
  if (matches.length > 1) {
    const groupNorm = channelNorm(offer.group)
    if (groupNorm) {
      const byGroup = matches.filter(({ item }) => channelNorm(item.group) === groupNorm)
      if (byGroup.length > 0) matches = byGroup
    }
  }
  if (matches.length === 0 && offer.group) {
    const groupNorm = channelNorm(offer.group)
    matches = items
      .filter((item) => !item?.primaryModel && channelNorm(item.group || item.name) === groupNorm)
      .map((item) => ({ item, match: 'group' }))
  }
  if (matches.length === 0) return null
  let best = null
  for (const match of matches) {
    const status = String(match.item.status || 'unknown').toLowerCase()
    if (!status || status === 'unknown') continue
    const severity = CHANNEL_STATUS_SEVERITY[status] ?? 1
    if (!best || severity > best.severity) best = { ...match, status, severity }
  }
  if (!best) return null
  const item = best.item
  const summary = channelTimelineStats(item.timeline)
  const availability1h =
    item.availability1h !== null && item.availability1h !== undefined && Number.isFinite(Number(item.availability1h))
      ? Number(item.availability1h)
      : summary.availability
  return {
    status: best.status,
    availability: channelNum(item.availability),
    availability1h: channelNum(availability1h),
    group: item.group || '',
    channelName: item.name || '',
    channelId: item.id ?? null,
    providerId: offer.providerId,
    model: item.primaryModel || '',
    // 渠道测到的延迟/首字/缓存/输出速度：探针页把它们当作「探针口径」数据显示
    latencyMs: channelNum(item.latencyMs),
    pingMs: channelNum(item.pingMs),
    firstTokenMs: channelNum(item.firstTokenMs),
    firstTokenLabel: item.firstTokenLabel || null,
    cacheHitRate: channelNum(item.cacheHitRate),
    outputTps: channelNum(item.outputTps),
    metricUpdatedAt: item.metricUpdatedAt || item.updatedAt || null,
    updatedAt: item.metricUpdatedAt || item.updatedAt || (entry.at ? new Date(entry.at).toISOString() : null),
    match: best.match,
    timeline: summary.total > 0
      ? { ok: summary.ok, bad: summary.bad, total: summary.total, mixed: summary.mixed }
      : null,
    source: 'channel',
  }
}

const REAL_DECISION_WINDOW_MS = 48 * 3600 * 1000
const emptyPerfAcc = () => ({
  ttftSum: 0,
  ttftCount: 0,
  genOut: 0,
  genTime: 0,
  cached: 0,
  billed: 0,
  ok: 0,
  total: 0,
})
function addPerfAcc(acc, b) {
  const cached = Number(b.cachedTokens) || 0
  const billedRaw = Number(b.billedInputTokens)
  const billed = Number.isFinite(billedRaw) && billedRaw > 0 ? billedRaw : Number(b.inputTokens) || 0
  const ok = Number(b.ok) || 0
  acc.ttftSum += Number(b.ttftSum) || 0
  acc.ttftCount += Number(b.ttftCount) || 0
  acc.genOut += Number(b.genOutSum) || 0
  acc.genTime += Number(b.genTimeSum) || 0
  acc.cached += cached
  acc.billed += billed
  acc.ok += ok
  acc.total += ok + (Number(b.broken) || 0) + (Number(b.failed) || 0)
}
function finishPerfAcc(acc) {
  return {
    ttftMs: acc.ttftCount > 0 ? Math.round(acc.ttftSum / acc.ttftCount) : null,
    cacheHitRate: acc.billed > 0 ? acc.cached / acc.billed : null,
    availability: acc.total > 0 ? acc.ok / acc.total : null,
    outputTps: acc.genTime > 0 ? Math.round((acc.genOut / (acc.genTime / 1000)) * 10) / 10 : null,
    samples: acc.total,
  }
}
/** offerStats 小时桶 → 每供给的近期（48h）与历史（全部保留天数）平均表现。 */
function buildOfferStatsDecisionIndex(offerStats, now = Date.now()) {
  const raw = new Map()
  for (const [key, b] of Object.entries(offerStats || {})) {
    if (!b) continue
    const offerId = String(key).split('|')[0]
    if (!offerId) continue
    let entry = raw.get(offerId)
    if (!entry) {
      entry = { recent: emptyPerfAcc(), history: emptyPerfAcc() }
      raw.set(offerId, entry)
    }
    addPerfAcc(entry.history, b)
    const hour = String(key).slice(offerId.length + 1)
    const ts = Date.parse(`${hour}:00:00Z`)
    if (Number.isFinite(ts) && now - ts <= REAL_DECISION_WINDOW_MS) addPerfAcc(entry.recent, b)
  }
  const out = new Map()
  for (const [offerId, entry] of raw) {
    out.set(offerId, {
      recent: finishPerfAcc(entry.recent),
      history: finishPerfAcc(entry.history),
    })
  }
  return out
}
function pickMetric(candidates) {
  for (const item of candidates) {
    if (!item) continue
    const value = item.value
    if (value === null || value === undefined || value === '' || !Number.isFinite(Number(value))) continue
    return { ...item, value: Number(value) }
  }
  return { value: null, source: null }
}
/**
 * 智能决策的展示指标优先级：实测 > 探针 > 渠道状态 > 既往平均历史。
 * 只影响展示与来源标注，不改路由评分口径（网关仍按它自己的证据链派活）。
 */
function resolveDecisionMetrics({ score, channel, stats }) {
  const recent = stats?.recent || null
  const history = stats?.history || null
  const chDetail = channel
    ? {
        label: channel.firstTokenLabel || null,
        metricSource: channel.metricSource || null,
        updatedAt: channel.metricUpdatedAt || channel.updatedAt || null,
        sampleCount: channel.sampleCount ?? null,
      }
    : {}
  const ttft = pickMetric([
    { source: 'real', value: score?.realTtftMs, samples: score?.realTtftSamples ?? 0 },
    { source: 'probe', value: score?.ttftMs, samples: score?.samples ?? 0 },
    { source: 'channel', value: channel?.firstTokenMs, ...chDetail },
    { source: 'history', value: history?.ttftMs, samples: history?.samples ?? 0 },
  ])
  const cache = pickMetric([
    { source: 'real', value: recent?.cacheHitRate, samples: recent?.samples ?? 0 },
    { source: 'probe', value: score?.cacheHitRate, samples: score?.samples ?? 0 },
    {
      source: 'channel',
      value: channel?.cacheHitRate !== null && channel?.cacheHitRate !== undefined
        ? Number(channel.cacheHitRate) / 100
        : null,
      ...chDetail,
    },
    { source: 'history', value: history?.cacheHitRate, samples: history?.samples ?? 0 },
  ])
  const availability = pickMetric([
    { source: 'real', value: recent?.availability, samples: recent?.samples ?? 0 },
    { source: 'probe', value: score?.availability, samples: score?.samples ?? 0 },
    {
      source: 'channel',
      // 渠道状态兜底优先用近 1 小时可用率（时间线现算），没有时间线才退回 7 天值
      value: (() => {
        const oneHour = channel?.availability1h
        const raw = oneHour !== null && oneHour !== undefined ? oneHour : channel?.availability
        return raw !== null && raw !== undefined ? Number(raw) / 100 : null
      })(),
      window: channel?.availability1h !== null && channel?.availability1h !== undefined ? '1h' : '7d',
      ...chDetail,
    },
    { source: 'history', value: history?.availability, samples: history?.samples ?? 0 },
  ])
  return { ttft, cache, availability }
}
/** 单测专用：验证决策指标来源优先级与渠道状态内存匹配。 */
export function __testResolveDecisionMetrics(args = {}) {
  return resolveDecisionMetrics(args)
}
export function __testLookupChannelMetric(providerId, group, names = []) {
  return findChannelMetricForOffer(channelMetricsStore, providerId, group, names)
}
// 探针页缺探针结论时的「显示兜底」：渠道状态只填独立的 channelFallback 字段，
// 不写回 score.status / tags / admission / routable。网关准入和路由口径绝不被它接管；
// 它只是把后台已有的渠道状态摆在探针页，省得用户看见一片「未探测」什么线索都没有。
// 只在探针状态确实没有结论时挂：unknown（一次都没探到可靠性证据）、
// inconclusive（失败样本不够）、stale（证据过期）都算「没有当前可用的探针结论」。
// healthy / degraded / unstable 是真结论，渠道状态不覆盖它（前端另外并排显示异常渠道徽章）。
function channelFallbackFor(db, offerId, score) {
  if (!['unknown', 'inconclusive', 'stale'].includes(score.status)) return null
  const offer = (db.offers || []).find((item) => item.id === offerId)
  if (!offer) return null
  const status = channelStatusForOffer(channelMetricsStore, offer)
  if (!status || !status.status || status.status === 'unknown') return null
  return {
    status: status.status,
    availability: status.availability,
    availability1h: status.availability1h ?? null,
    group: status.group || status.channelName || '',
    channelName: status.channelName || '',
    updatedAt: status.updatedAt || null,
    source: 'channel',
    match: status.match,
    timeline: status.timeline || null,
  }
}
/** 单测专用：复算一条供给的展示兜底，不经过整份 state。 */
export function __testChannelFallbackFor(db, offer, score) {
  return channelFallbackFor(db, offer?.id, score)
}
export function __testChannelStatusForOffer(offer) {
  return channelStatusForOffer(channelMetricsStore, offer)
}
export function __testChannelAdmissionFailure(channel) {
  return channelAdmissionFailure(channel)
}
/**
 * 给每个 offer 分配渠道状态：
 *   channelStatus —— 自己就是渠道 primary_model 且状态明确（模型级匹配）
 *   channelSiblingStatus —— 自己不是主模型、但同站点同分组里有一个主模型正被渠道判
 *     error → 「可能不可用」；判 degraded / warning → 「可能降级」。
 *     两种情况都不写 channelStatus、不触发准入失败。
 * 同组同时有 error 和 degraded 时取更严重的 error；分组级记录（match='group'）
 * 不参与推导同组提示，避免把不清楚的组级汇总扩散给所有模型。
 */
const CHANNEL_DEGRADED_STATUSES = new Set(['degraded', 'warning'])
function channelStatusAssignments(offers = []) {
  const own = new Map()
  const affectedGroups = new Map()
  const noteAffected = (key, status, severity) => {
    const prev = affectedGroups.get(key)
    if (!prev || severity > prev.severity) affectedGroups.set(key, { status, severity })
  }
  for (const offer of offers) {
    if (!offer?.id) continue
    const status = channelStatusForOffer(channelMetricsStore, offer)
    own.set(offer.id, status)
    if (!status || status.match !== 'model' || !channelNorm(offer.group)) continue
    const raw = String(status.status || '').toLowerCase()
    const key = `${offer.providerId}\u0001${channelNorm(offer.group)}`
    if (CHANNEL_BLOCK_STATUSES.has(raw)) noteAffected(key, status, 2)
    else if (CHANNEL_DEGRADED_STATUSES.has(raw)) noteAffected(key, status, 1)
  }
  const out = new Map()
  for (const offer of offers) {
    if (!offer?.id) continue
    const channelStatus = own.get(offer.id) || null
    let channelSiblingStatus = null
    if (!channelStatus && channelNorm(offer.group)) {
      const source = affectedGroups.get(`${offer.providerId}\u0001${channelNorm(offer.group)}`)?.status
      if (source && channelNorm(source.model) !== channelNorm(offer.upstreamName || offer.modelKey)) {
        const primaryStatus = String(source.status || '').toLowerCase()
        const degraded = CHANNEL_DEGRADED_STATUSES.has(primaryStatus)
        channelSiblingStatus = {
          status: degraded ? 'possible-degraded' : 'possible-unavailable',
          primaryStatus,
          model: source.model || '',
          group: source.group || '',
          channelName: source.channelName || '',
          channelId: source.channelId ?? null,
          providerId: offer.providerId,
          availability: source.availability ?? null,
          availability1h: source.availability1h ?? null,
          timeline: source.timeline || null,
          updatedAt: source.updatedAt || null,
          source: 'channel',
          sibling: true,
        }
      }
    }
    out.set(offer.id, { channelStatus, channelSiblingStatus })
  }
  return out
}
export function __testChannelStatusAssignments(offers = []) {
  return channelStatusAssignments(offers)
}

async function buildChannelLocalGroupUsage(days) {
  // 用本地真实用量给渠道状态做第二行提示。站点监控接口没给缓存/速度时，
  // 不能凭空编一个；但「这个站这个分组最近有没有真实流量」是本地台账能回答的。
  const localUsage = await usageSummary({ days }).catch(() => ({ byGroup: {} }))
  const localGroupUsage = new Map()
  for (const row of Object.values(localUsage.byGroup || {})) {
    if (!row?.providerId) continue
    localGroupUsage.set(`${row.providerId}\u0001${String(row.group || '')}`, row)
  }
  return localGroupUsage
}

/** 拉一个 Sub2API 站点的渠道状态并写进缓存 + 指标内存表；同一个 provider+days 并发合流。 */
async function refreshProviderChannelStatus(provider, { days, localGroupUsage }) {
  const cacheKey = `${provider.id}:${days}`
  const inflight = channelStatusInflight.get(cacheKey)
  if (inflight) return inflight
  const job = (async () => {
    try {
      let token = await inv.ensureAdminToken(provider.id)
      // Rapid 这类站的缓存率/首字不在 /channel-monitors 里，而在公开静态快照；
      // 与基础监控并发拉，失败静默回落，不拖慢也不影响主接口。
      const snapshotPromise = providers.fetchChannelMetricSnapshot
        ? providers.fetchChannelMetricSnapshot({ baseUrl: provider.baseUrl }).catch(() => null)
        : Promise.resolve(null)
      let items
      try {
        items = await providers.fetchChannelMonitors({ baseUrl: provider.baseUrl, adminToken: token })
      } catch (error) {
        if (!/40[13]/.test(String(error?.message || ''))) throw error
        const relogin = await inv.autoRelogin(provider.id)
        if (!relogin.ok) throw error
        token = relogin.token
        items = await providers.fetchChannelMonitors({ baseUrl: provider.baseUrl, adminToken: token })
      }
      // yyds 等 V3 站的基础 /channel-monitors 可能是空数组，真实指标在
      // channel-monitor-v2/matrix 里；只在基础为空时补拉一次，老站不受影响。
      if (items.length === 0 && providers.fetchChannelMonitorMatrix) {
        try {
          const matrix = await providers.fetchChannelMonitorMatrix({
            baseUrl: provider.baseUrl,
            adminToken: token,
            range: channelMatrixRange(days),
          })
          if (matrix.items.length > 0) {
            items = matrix.items.map(matrixItemToMonitor)
          }
        } catch {
          /* 站点没有 V3 矩阵接口：保留空结果，由调用方显示站点没给数据 */
        }
      }
      const snapshot = await snapshotPromise
      const snapshotMap =
        snapshot && channelSnapshotFresh(snapshot)
          ? new Map(
              snapshot.channels
                .filter((channel) => channel && channel.id !== undefined && channel.id !== null)
                .map((channel) => [String(channel.id), channel]),
            )
          : new Map()
      const fetchedAt = new Date().toISOString()
      const data = {
        providerId: provider.id,
        providerName: provider.name,
        kind: provider.kind,
        ok: true,
        fetchedAt,
        snapshotAt: snapshot && snapshotMap.size > 0 ? snapshot.generated_at || null : null,
        items: items.map((item) => {
          const baseRow = normalizeChannelMonitor(item)
          const snapshotRow = snapshotMap.get(String(baseRow.id))
          const row = snapshotRow ? applySnapshotMetrics(baseRow, snapshotRow, snapshot) : baseRow
          const group = String(row.group || item?.group_name || '')
          const local = localGroupUsage.get(`${provider.id}\u0001${group}`)
          row.hasLocalUsage = Boolean(local && local.requests > 0)
          if (!row.rawUsagePresent && local) {
            row.localCacheHitRate = channelNum(local.cacheHitRate)
            row.localOutputTps = channelNum(local.avgTps)
            row.localRequests = Number(local.requests) || 0
          }
          return row
        }),
      }
      channelStatusCache.set(cacheKey, { at: Date.now(), data })
      channelMetricsStore.set(provider.id, { at: Date.now(), items: data.items })
      return data
    } catch (error) {
      // 失败结果也缓存一个 TTL：否则慢站/401 每次页面请求都会重新等一遍超时；
      // 指标内存表保留上一次成功结果，不因一次抓取失败清空已展示的渠道状态
      const data = {
        providerId: provider.id,
        providerName: provider.name,
        kind: provider.kind,
        ok: false,
        error: String(error?.message || error),
        fetchedAt: new Date().toISOString(),
        items: [],
      }
      channelStatusCache.set(cacheKey, { at: Date.now(), data })
      return data
    }
  })().finally(() => {
    channelStatusInflight.delete(cacheKey)
  })
  channelStatusInflight.set(cacheKey, job)
  return job
}

/**
 * 后台定时刷新所有在役 Sub2API 站点的渠道状态，让页面进入时直接有最新数据。
 * 只读站点后台接口，不写库；失败只记日志，不影响其它站点。
 */
export async function refreshChannelStatusSnapshot({ days = CHANNEL_STATUS_DAYS, logger = console } = {}) {
  const db = await store.readDbCached()
  const targets = db.providers.filter((p) => !p.paused && p.kind === 'sub2api')
  if (targets.length === 0) return { providers: 0 }
  const localGroupUsage = await buildChannelLocalGroupUsage(days)
  await Promise.all(
    targets.map(async (provider) => {
      try {
        const data = await refreshProviderChannelStatus(provider, { days, localGroupUsage })
        if (data?.ok === false) {
          logger.warn?.(`[渠道状态] ${provider.name} 刷新失败：${data.error}`)
        }
      } catch (error) {
        logger.warn?.(`[渠道状态] ${provider.name} 刷新失败：${error?.message || error}`)
      }
    }),
  )
  return { providers: targets.length }
}

/** 启动渠道状态后台轮询：默认每 30 秒刷新一轮，启动后很快先跑一次。返回停止函数。 */
export function startChannelStatusPoller({
  logger = console,
  intervalMs = CHANNEL_STATUS_POLL_MS,
  firstDelayMs = 800,
} = {}) {
  let stopped = false
  let running = false
  const run = async () => {
    if (stopped || running) return
    running = true
    try {
      await refreshChannelStatusSnapshot({ days: CHANNEL_STATUS_DAYS, logger })
    } catch (error) {
      logger.warn?.(`[渠道状态] 定时刷新失败：${error?.message || error}`)
    } finally {
      running = false
    }
  }
  const timer = setInterval(() => void run(), Math.max(5_000, Number(intervalMs) || CHANNEL_STATUS_POLL_MS))
  if (timer && typeof timer.unref === 'function') timer.unref()
  const first = setTimeout(() => void run(), Math.max(0, Number(firstDelayMs) || 0))
  if (first && typeof first.unref === 'function') first.unref()
  return () => {
    stopped = true
    clearInterval(timer)
    clearTimeout(first)
  }
}

route('GET', /^\/api\/channels\/status$/, async (ctx) => {
  const days = Math.min(Math.max(channelNum(ctx.query.get('days')) || 7, 1), 90)
  const only = String(ctx.query.get('providerId') || '')
  const force = ['1', 'true', 'yes'].includes(
    String(ctx.query.get('refresh') || ctx.query.get('force') || '').toLowerCase(),
  )
  const db = await store.readDbCached()
  const targets = db.providers.filter((p) => !p.paused && (!only || p.id === only))
  const localGroupUsage = await buildChannelLocalGroupUsage(days)
  const providersOut = await Promise.all(
    targets.map(async (provider) => {
      if (provider.kind !== 'sub2api') {
        return {
          providerId: provider.id,
          providerName: provider.name,
          kind: provider.kind,
          ok: false,
          unavailable: true,
          error: '这个系别没有渠道监控接口（目前只有 Sub2API 有 /channel-monitors）',
          items: [],
        }
      }
      const cacheKey = `${provider.id}:${days}`
      const cached = channelStatusCache.get(cacheKey)
      const age = cached ? Date.now() - cached.at : Infinity
      if (!force && cached && age < CHANNEL_STATUS_TTL_MS) return cached.data
      if (!force && cached) {
        // 先返回旧快照，后台补新快照；页面下一次 15 秒轮询就会拿到新状态
        void refreshProviderChannelStatus(provider, { days, localGroupUsage }).catch(() => {})
        return { ...cached.data, stale: true }
      }
      const job = refreshProviderChannelStatus(provider, { days, localGroupUsage }).catch((error) => ({
        providerId: provider.id,
        providerName: provider.name,
        kind: provider.kind,
        ok: false,
        error: String(error?.message || error),
        fetchedAt: new Date().toISOString(),
        items: [],
      }))
      if (force) return job
      // 首次没有缓存时最多等 2.5 秒：慢站（连不上或要等 15 秒超时）交给后台继续拉，
      // 先回一个 pending 占位，页面 15 秒后自动拿到真实结果，不让整页卡在「正在读取」
      const slow = new Promise((resolve) => setTimeout(() => resolve(null), 2500))
      const fast = await Promise.race([job, slow])
      if (fast) return fast
      return {
        providerId: provider.id,
        providerName: provider.name,
        kind: provider.kind,
        ok: true,
        pending: true,
        fetchedAt: new Date().toISOString(),
        items: [],
      }
    }),
  )
  providersOut.sort((a, b) => String(a.providerName).localeCompare(String(b.providerName)))
  const fetchTimes = providersOut
    .filter((p) => !p.pending)
    .map((p) => Date.parse(p.fetchedAt || p.snapshotAt || ''))
    .filter(Number.isFinite)
  const at = fetchTimes.length ? new Date(Math.max(...fetchTimes)).toISOString() : new Date().toISOString()
  return { days, providers: providersOut, at, stale: providersOut.some((p) => Boolean(p.stale)) }
})

route('GET', /^\/api\/monitor$/, async (ctx) => {
  const days = Math.min(Math.max(Number(ctx.query.get('days')) || 7, 1), 90)
  return monitorView(days)
})

route('POST', /^\/api\/monitor\/collect$/, async (ctx) => {
  const providerId = ctx.body?.providerId || null
  const results = await collectProviderSnapshots({ providerId })
  const days = Math.min(Math.max(Number(ctx.body?.days) || 7, 1), 90)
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

/**
 * 自动路由接管范围：决策页分组头上的加号。
 * 不勾 = 默认，全场所有模型都参选；勾选后只在勾选的模型里挑。
 * 开着自动路由时改范围要立刻强制重选一次（不受迟滞约束），
 * 否则「正在使用」可能停在已出局的模型上——与切档位同一套处理。
 */
route('POST', /^\/api\/auto-route\/scope$/, async (ctx) => {
  const modelKey = String(ctx.body?.modelKey || '').trim()
  if (!modelKey) throw new HttpError(400, 'modelKey 必填')
  const enrolled = Boolean(ctx.body?.enrolled)
  await store.mutate(async (db) => {
    const record = normalizeAutoRoute(db.settings.autoRoute)
    const scope = new Set(record.scope)
    if (enrolled) scope.add(modelKey)
    else scope.delete(modelKey)
    record.scope = [...scope]
    db.settings.autoRoute = record
    if (record.enabled) {
      const pick = pickAutoRoute(db, {
        scores: scoresFor(db),
        benchmarks: await bench.readBenchmarks(),
        force: true,
      })
      if (pick) applyAutoRoutePick(db.settings, pick)
    }
  })
  return buildState()
})

/**
 * 缓存亲和档位（借鉴 Magpie 的核心洞察）。
 *
 * 为什么需要它：自动路由原先只看「谁更好」，没算「换人」的代价。而上游
 * prompt 缓存绑在「模型 + 分组 + 账号」上，一换就要全量重算，缓存读取那段
 * 账单（通常占输入 80~95%）直接归零。
 *
 * 档位语义见 core/gateway/affinity.js 的 AFFINITY_LABELS。
 */
route('POST', /^\/api\/auto-route\/affinity$/, async (ctx) => {
  const mode = String(ctx.body?.mode ?? '').trim()
  const allowed = new Set(listAffinityModes().map((m) => m.id))
  if (mode && !allowed.has(mode)) {
    throw new HttpError(400, `不认识的亲和档位：${mode}（可用：${[...allowed].join(' / ')}）`)
  }
  await store.mutate((db) => {
    const record = normalizeAutoRoute(db.settings.autoRoute)
    record.affinity = mode
    db.settings.autoRoute = record
  })
  return buildState()
})

/** 清空对话记录表（面板上的「忘记所有对话」）。档位保留。 */
route('POST', /^\/api\/auto-route\/forget$/, async () => {
  await store.mutate((db) => {
    const record = normalizeAutoRoute(db.settings.autoRoute)
    record.conversations = {}
    db.settings.autoRoute = record
  })
  return buildState()
})

/**
 * 单条供给的显式开关（分组/Key 弹窗里的「已忽略 / 已显示」徽章）。
 *
 * 作用域：请求带上 providerId + group 时，只影响**这一行**（这个站的这个分组里的
 * 这个模型），别的站/别的分组里的同名模型不受影响；不带 providerId 则维持旧行为
 * （全局，对所有站生效）。
 *
 * 绝对语义（shown=true 让它显示 / false 让它忽略），不是 toggle：
 * 「显示」可能是删掉这一行的忽略例外，也可能是新增显示例外（整类被忽略时捞一个
 * 出来），由服务端按现状算，前端不用复制判定规则。
 * 整类忽略（身份键名单）不走这里——那是「忽略模型」管理面板的事。
 */
route('POST', /^\/api\/model-visibility$/, async (ctx) => {
  const name = String(ctx.body?.name || '').trim()
  if (!name) throw new HttpError(400, 'name 必填')
  const shown = Boolean(ctx.body?.shown)
  const providerId = String(ctx.body?.providerId || '').trim()
  const group = String(ctx.body?.group ?? '').trim()
  await store.mutate((db) => {
    if (!db.settings.modelOverrides || typeof db.settings.modelOverrides !== 'object') {
      db.settings.modelOverrides = {}
    }
    const overrides = db.settings.modelOverrides
    const exact = inv.normalizeModelKey(name)
    if (!exact) throw new HttpError(400, '模型名无效')
    if (providerId && !db.providers.some((p) => p.id === providerId)) {
      throw new HttpError(400, `站点不存在：${providerId}`)
    }
    // 键：带 providerId 就是「这一行」专属，否则是全局旧写法
    const key = inv.overrideKey(exact, { providerId, group })
    const scope = providerId ? { providerId, group } : undefined
    const currentlyIgnored = inv.ignoreChecker(db)(exact, scope)
    const own = overrides[key]
    if (shown) {
      if (!currentlyIgnored) throw new HttpError(400, `${name} 本来就是显示状态`)
      // 这一行自己写着「忽略」→ 删掉它即可；否则是被上一层（整类名单/全局例外）
      // 压着的，那就给这一行补一个「显示」例外
      if (own === 'ignored') delete overrides[key]
      else overrides[key] = 'shown'
    } else {
      if (currentlyIgnored) throw new HttpError(400, `${name} 本来就是忽略状态`)
      // 这一行自己写着「显示」→ 删掉即回到上一层；否则给这一行补「忽略」
      if (own === 'shown') delete overrides[key]
      else overrides[key] = 'ignored'
    }
    // 空了就删掉键，别让 {} 一直躺在 settings 里
    if (Object.keys(db.settings.modelOverrides).length === 0) delete db.settings.modelOverrides
  })
  return buildState()
})

route('PUT', /^\/api\/decisions\/([^/]+)\/order$/, async (ctx) => {
  const modelKey = decodeURIComponent(ctx.params[0])
  await inv.setManualOrder(modelKey, ctx.body.order)
  return buildState()
})

// 决策页人工指定 V4.1 Flash 版本：站点没标日期、又知道实际是哪一代时用。
// 支持任意 4 位月日版本（1214 / 1017 / 0910 / 未来新版本），传 version=null 清除回自动判定。
route('PUT', /^\/api\/flash-version$/, async (ctx) => {
  const providerId = String(ctx.body?.providerId || '').trim()
  const modelKey = String(ctx.body?.modelKey || '').trim()
  const group = String(ctx.body?.group || '')
  const raw = ctx.body?.version
  if (!providerId || !modelKey) return { error: 'providerId 与 modelKey 必填' }
  const value = raw === null || raw === undefined || raw === '' ? null : String(raw).trim()
  if (value !== null && !normalizeFlashVersion(value)) {
    return { error: 'version 只能是 4 位月日（如 1214 / 1017 / 0910）或 null（清除）' }
  }
  await store.mutate((db) => {
    const table = db.settings.flashVersionOverrides && typeof db.settings.flashVersionOverrides === 'object'
      ? db.settings.flashVersionOverrides
      : {}
    // 键到分组：同站同模型的不同分组可以是不同版本（北辰：3 个分组，2 个 1017、1 个未标注）
    const key = `${providerId}::${modelKey}::${group}`
    if (value === null) delete table[key]
    else table[key] = value
    // 空表就清掉整个字段，别在 db 里留一个没用的 {}
    db.settings.flashVersionOverrides = Object.keys(table).length > 0 ? table : undefined
    if (db.settings.flashVersionOverrides === undefined) delete db.settings.flashVersionOverrides
  })
  return buildState()
})

// 决策页点选：勾哪条供给为「当前使用」（传空 = 取消勾选）；顺序不动
route('POST', /^\/api\/decisions\/([^/]+)\/pick$/, async (ctx) => {
  const modelKey = decodeURIComponent(ctx.params[0])
  await inv.setPinnedOffer(modelKey, ctx.body.offerId ? String(ctx.body.offerId) : '')
  return buildState()
})

/**
 * 清空所有手动勾选。
 *
 * 勾选按设计可以压过忽略（用户定过：「我单独勾的必须收到流量」），所以
 * 「忽略全部」如果不先清勾选，决策页会留下已勾选的那几条，看起来像忽略没生效。
 */
route('POST', /^\/api\/decisions\/clear-pins$/, async () => {
  await store.mutate((db) => {
    if (db.pinnedOffer) delete db.pinnedOffer
  })
  return buildState()
})

/**
 * 比价分组的手动拖拽顺序：用户拖完的整表顺序落库（身份键数组）。
 * 只存这个数组本身，不改任何价格/评分口径；没拖过的键跟在后面按默认顺序。
 */
route('PUT', /^\/api\/pricing\/order$/, async (ctx) => {
  if (!Array.isArray(ctx.body?.order)) throw new HttpError(400, 'order 必须是数组')
  const order = [...new Set(ctx.body.order.map((key) => String(key || '').trim()).filter(Boolean))]
  if (order.length > 2000) throw new HttpError(400, '分组太多（上限 2000）')
  await store.mutate((db) => {
    if (order.length === 0) delete db.pricingGroupOrder
    else db.pricingGroupOrder = order
  })
  return buildState()
})

// ------------------------------------------------------------- 模型名合并

/**
 * 合并：把一批名字归到同一个身份（之后的比价/决策/网关清单都当作一个模型）。
 * 入参 names 是**用户看到的原始写法**，服务端只归一存储键，不改 offer。
 */
route('POST', /^\/api\/models\/merge$/, async (ctx) => {
  const names = Array.isArray(ctx.body.names) ? ctx.body.names : []
  if (names.length === 0) throw new HttpError(400, '至少要选两个名字才谈得上合并')
  const target = String(ctx.body.target || '').trim()
  if (!target) throw new HttpError(400, '缺少合并目标（合并后按哪个名字显示）')
  await inv.mergeModelNames(names, target)
  return buildState()
})

/** 拆开：让这条名字自成一档，不再参与规则归一（比如 -highspeed 确实更贵） */
route('POST', /^\/api\/models\/split$/, async (ctx) => {
  const name = String(ctx.body.name || '').trim()
  if (!name) throw new HttpError(400, '缺少模型名')
  await inv.splitModelName(name)
  return buildState()
})

/** 取消一条手动别名，回到自动规则归一 */
route('DELETE', /^\/api\/models\/alias$/, async (ctx) => {
  const name = String(ctx.body?.name || ctx.query?.get('name') || '').trim()
  if (!name) throw new HttpError(400, '缺少模型名')
  await inv.unaliasModelName(name)
  return buildState()
})

/** 清空全部分手别名 */
route('POST', /^\/api\/models\/aliases\/reset$/, async () => {
  const result = await inv.resetModelAliases()
  return { ...(await buildState()), aliasReset: result }
})

// ------------------------------------------------------------------- probes

/**
 * 协议探查的 Key 选择顺序和 probe-runner 保持一致：
 * offer 上绑的 Key → 同站同分组的 Key → 同站任意 Key。
 * 两边各写一份的话，页面显示「有 Key」、真正探测却说没有，是最难查的那种不一致。
 */
function credentialForOffer(db, offer) {
  if (offer.credentialId) {
    const exact = db.credentials.find((c) => c.id === offer.credentialId)
    if (exact) return exact
  }
  return (
    db.credentials.find(
      (c) => c.providerId === offer.providerId && (c.group || '') === (offer.group || ''),
    ) ||
    db.credentials.find((c) => c.providerId === offer.providerId) ||
    null
  )
}

/** 协议探查页的级联选择器数据：站点 → 分组 → 模型（带探针状态标签）。 */
function protocolTargets(db) {
  // 完整规则（整类名单 + 单行例外）：单行捞回来的在协议探查页也不能再标「已忽略」
  const isIgnored = inv.ignoreChecker(db)
  // 状态标签和探针页同一份判定：scoresFor + admissionTags，这里只透传，不另判一遍
  const scoreMap = scoresFor(db)
  const maxTtftMs = Number(db.settings.maxTtftMs) || 0
  const allowUntrusted = Boolean(db.settings.allowUntrusted)
  const sites = []

  const providers = [...db.providers].sort(
    (a, b) =>
      (Number(a.sortOrder) || 0) - (Number(b.sortOrder) || 0) ||
      String(a.createdAt || '').localeCompare(String(b.createdAt || '')),
  )

  for (const provider of providers) {
    const groups = new Map()
    for (const offer of db.offers) {
      if (offer.providerId !== provider.id || offer.delistedAt) continue
      const name = String(offer.upstreamName || offer.modelKey || '').trim()
      if (!name) continue
      const groupName = offer.group || ''
      if (!groups.has(groupName)) groups.set(groupName, new Map())
      const models = groups.get(groupName)
      // 同组同名模型只留一条；offerId 指向第一条，探测时按它取 Key
      if (models.has(name)) continue
      // ignored 判定用完整规则（ignoreChecker：整类名单 + 单行例外）；
      // modelKey 字段仍存存储键，它表示「这条供给自己的名字」，前端拿去做别的比对
      const identityOfOffer = inv.modelIdentityKey(offer.modelKey || name, db.settings?.modelAliases || {})
      const modelKey = inv.normalizeModelKey(offer.modelKey || name)
      // 模型当前状况：与探针/比价页同一口径（admissionTags 唯一实现）。
      // 前端拿去画标签，并在状况不佳时提醒「协议测试可能出现偏差」
      const score = scoreMap.get(offer.id)
      let tags = []
      let blocked = null
      let probeStatus = null
      if (score) {
        const tooSlow = isTooSlow(score, maxTtftMs)
        const gateRow = {
          ...score,
          tooSlow,
          allowUntrusted,
          samples: (score.samples || 0) + (score.trafficSamples || 0),
        }
        tags = admissionTags(gateRow)
        blocked = score.blocked || null
        probeStatus = score.status || null
      }
      models.set(name, {
        offerId: offer.id,
        model: name,
        modelKey,
        ignored: isIgnored(name, { providerId: provider.id, group: offer.group }),
        hasKey: Boolean(credentialForOffer(db, offer)),
        tags,
        blocked,
        // 窗口到了但还没被证明恢复时，页面要把原因写出来（「上游账号冷却中 · 等确认恢复」）
        pendingRecovery: score ? score.pendingRecovery || null : null,
        probeStatus,
      })
    }

    const groupList = [...groups.entries()]
      .map(([name, models]) => ({
        name,
        label: name || '（默认分组）',
        hasKey: [...models.values()].some((model) => model.hasKey),
        models: [...models.values()].sort((a, b) => a.model.localeCompare(b.model)),
      }))
      .filter((group) => group.models.length > 0)
      .sort((a, b) => a.name.localeCompare(b.name))

    if (groupList.length === 0) continue
    sites.push({
      id: provider.id,
      name: provider.name,
      baseUrl: provider.baseUrl,
      kind: provider.kind || 'unknown',
      paused: Boolean(provider.paused),
      groups: groupList,
    })
  }

  return sites
}

/** Anthropic 系模型才探 Anthropic Messages：模型名里带 claude / anthropic 才算。 */
/**
 * 以前这里按模型名判断「不是 Claude 就不测 Anthropic」，结果是一大片站
 * 明明把 /messages 翻译得好好的，却永远拿不到 Anthropic 的诊断。
 * 现在四种协议一律都测：探针只花几个小请求，而「这站到底能不能接 Claude Code」
 * 恰恰是最该知道的事。模型名只用来给个提示，不再用来决定测不测。
 */
function looksAnthropic(model) {
  return /claude|anthropic/i.test(String(model || ''))
}

route('GET', /^\/api\/protocol\/targets$/, async () => {
  const db = await store.readDbCached()
  const sites = protocolTargets(db)
  return {
    sites,
    modelCount: sites.reduce(
      (sum, site) => sum + site.groups.reduce((n, group) => n + group.models.length, 0),
      0,
    ),
    at: new Date().toISOString(),
  }
})

route('POST', /^\/api\/protocol\/probe$/, async (ctx) => {
  const body = ctx.body || {}
  let target

  if (body.mode === 'manual') {
    const baseUrl = String(body.baseUrl || '').trim()
    const apiKey = String(body.apiKey || '').trim()
    const model = String(body.model || '').trim()
    if (!baseUrl) throw new HttpError(400, '请填写 API 地址')
    if (!apiKey) throw new HttpError(400, '请填写 API Key')
    if (!model) throw new HttpError(400, '请填写模型名')
    target = {
      mode: 'manual',
      baseUrl: inv.normalizeBaseUrl(baseUrl),
      apiKey,
      model,
      authMode: ['auto', 'bearer', 'x-api-key'].includes(body.authMode) ? body.authMode : 'auto',
      label: `${inv.normalizeBaseUrl(baseUrl)} / ${model}`,
      anthropicSkipped: false,
      nativeAnthropicModel: looksAnthropic(model),
    }
  } else {
    const db = await store.readDb()
    const offer = db.offers.find((row) => row.id === body.offerId)
    if (!offer) throw new HttpError(404, '模型记录不存在，可能已下线或删除')
    const provider = db.providers.find((p) => p.id === offer.providerId)
    if (!provider) throw new HttpError(404, '站点不存在')
    const credential = credentialForOffer(db, offer)
    if (!credential) throw new HttpError(400, '这个分组没有 Key，先去「站点」页加一个')
    const apiKey = await inv.revealSecret(credential.id)
    if (!apiKey) throw new HttpError(400, 'Key 解密失败，可能是 master.key 被替换过')
    target = {
      mode: 'gateway',
      providerId: provider.id,
      providerName: provider.name,
      group: offer.group || '',
      offerId: offer.id,
      baseUrl: provider.baseUrl,
      apiKey,
      model: offer.upstreamName || offer.modelKey,
      authMode: 'auto',
      label: `${provider.name} / ${offer.group || '默认分组'} / ${offer.upstreamName}`,
      anthropicSkipped: false,
      nativeAnthropicModel: looksAnthropic(offer.upstreamName || offer.modelKey),
    }
  }

  // 四种协议一律都测。以前「非 Claude 模型跳过 Anthropic」看着省事，
  // 实际是把「这站能不能接 Claude Code」这条最重要的信息直接抹掉了。
  // 注意：body.mode 一直是「manual / gateway」，检测深度走 body.depth，别混用同一个字段
  const depth = body.depth === 'lite' ? 'lite' : 'full'
  const repeat = Math.min(Math.max(Math.round(Number(body.repeat) || 1), 1), 5)

  const timeoutMs = Math.min(Math.max(Number(body.timeoutMs) || 45000, 5000), 60000)
  // 全量 + 三次要多留点时间，否则跑到后面几项会被整体超时截断成「未测」
  const fullBudget = depth === 'full' ? (repeat >= 3 ? 900000 : 600000) : 300000
  const overallTimeoutMs = Math.min(
    Math.max(Number(body.overallTimeoutMs) || fullBudget, 20000),
    Math.max(fullBudget, 900000),
  )
  const options = {
    baseUrl: target.baseUrl,
    apiKey: target.apiKey,
    model: target.model,
    authMode: target.authMode,
    mode: depth,
    repeat,
    timeoutMs,
    overallTimeoutMs,
  }

  // 测试 / 脚本走 ?format=json 一次拿完整结果；浏览器走 NDJSON 实时看进度
  const wantJson =
    ctx.query.get('format') === 'json' ||
    String(ctx.req.headers.accept || '').toLowerCase().includes('application/json')

  // 探完落一条记录（同一目标只留最新）。badStatus 从 targets 同一口徃的标签来，
  // 记录页要提醒「当时这个模型状况就不佳，红圆可能是状态问题不是协议问题」
  const saveRecord = async (result) => {
    const db = await store.readDb()
    const entry = protocolTargets(db)
      .flatMap((site) => site.groups.flatMap((group) => group.models))
      .find((model) => model.offerId === target.offerId)
    const statusTags = entry ? entry.tags || [] : []
    const badStatus = statusTags.some((kind) => kind !== 'ok' && kind !== 'fallback')
    const record = buildProtocolRecord({ result, target, statusTags, badStatus })
    await store.mutate((db2) => saveProtocolRecord(db2, record))
    return record
  }

  if (wantJson) {
    const result = await probeProtocols(options)
    const record = await saveRecord(result)
    return { ...result, target: { ...result.target, ...target, apiKey: undefined }, recordId: record.id }
  }

  ctx.res.writeHead(200, {
    'Content-Type': 'application/x-ndjson; charset=utf-8',
    'Cache-Control': 'no-store',
    Connection: 'keep-alive',
  })
  const controller = new AbortController()
  const send = (event) => {
    if (ctx.res.writableEnded || ctx.res.destroyed) return
    ctx.res.write(`${JSON.stringify(event)}\n`)
  }
  // 浏览器关页面 / 点停止：把还在飞的探测请求一起取消
  ctx.res.on('close', () => controller.abort())

  try {
    // onProgress 也会发 type:'result'（无 recordId 的原始结果），滤掉避免前端收到两份；
    // 真正的最终结果由下面显式 send（带 recordId）
    const result = await probeProtocols({
      ...options,
      signal: controller.signal,
      onProgress: (event) => {
        if (event.type !== 'result') send(event)
      },
    })
    let recordId = null
    try {
      const record = await saveRecord(result)
      recordId = record.id
    } catch (error) {
      // 记录写盘失败不该吞掉探查结果，只在流里提醒一句
      send({ type: 'record-error', error: error?.message || String(error) })
    }
    send({ type: 'result', result: { ...result, target: { ...result.target, ...target, apiKey: undefined }, recordId } })
    send({ type: 'done' })
  } catch (error) {
    send({ type: 'error', error: error?.message || String(error) })
  } finally {
    if (!ctx.res.writableEnded) ctx.res.end()
  }
  return undefined
})

// ------------------------------------------------------------- 协议记录

import { summarizeKeyCapabilities } from '../core/probe/key-capabilities.js'

/** 旧记录没有 summary.keyCapabilities：按已存的能力明细现算一份，不写库（读时补全） */
function protocolSummaryWithKeyCaps(row) {
  const summary = row?.summary || null
  if (!summary || summary.keyCapabilities) return summary
  return { ...summary, keyCapabilities: summarizeKeyCapabilities(row.protocols || {}) }
}

route('GET', /^\/api\/protocol\/records$/, async () => {
  // 开了「按天自动清理」就顺手清一次（惰性执行：读记录页时才清，不用定时器）
  const retention = Number((await store.readDb()).settings.protocolRecordMaxAgeDays) || 0
  let pruned = 0
  if (retention > 0) {
    await store.mutate((db) => {
      pruned = pruneProtocolRecords(db, retention)
    })
  }
  const db = await store.readDbCached()
  const list = db.protocolProbes || []
  // 列表视图裁掉能力明细：那是点开单条详情才要的
  return {
    records: [...list]
      .sort((a, b) => String(b.ts || '').localeCompare(String(a.ts || '')))
      .map((row) => ({
        id: row.id,
        ts: row.ts,
        durationMs: row.durationMs,
        probeBy: row.probeBy || row.mode || 'gateway',
        mode: row.mode || 'full',
        repeat: row.repeat || 1,
        advice: row.advice || null,
        label: row.label,
        baseUrl: row.baseUrl,
        model: row.model,
        skippedProtocols: row.skippedProtocols || [],
        statusTags: row.statusTags || [],
        badStatus: Boolean(row.badStatus),
        summary: protocolSummaryWithKeyCaps(row),
        protocols: Object.fromEntries(
          Object.entries(row.protocols || {}).map(([id, protocol]) => [
            id,
            {
              surface: protocol.surface,
              real: protocol.real,
              verdict: protocol.verdict || null,
              summary: protocol.summary,
            },
          ]),
        ),
      })),
    total: list.length,
    pruned,
    retentionDays: retention,
  }
})

/** 自动清理开关：days=0 关闭；1~365 按天清理。 */
route('PATCH', /^\/api\/protocol\/records\/retention$/, async (ctx) => {
  const days = Math.round(Number(ctx.body.days) || 0)
  if (days < 0 || days > 365) throw new HttpError(400, '清理天数必须是 0~365（0 = 关闭自动清理）')
  let pruned = 0
  await store.mutate((db) => {
    db.settings.protocolRecordMaxAgeDays = days
    pruned = pruneProtocolRecords(db, days)
  })
  return { ok: true, retentionDays: days, pruned }
})

route('GET', /^\/api\/protocol\/records\/([\w-]+)$/, async (ctx) => {
  const db = await store.readDbCached()
  const record = (db.protocolProbes || []).find((row) => row.id === ctx.params[0])
  if (!record) throw new HttpError(404, '记录不存在（可能已被清空）')
  return { record: { ...record, summary: protocolSummaryWithKeyCaps(record) } }
})

route('DELETE', /^\/api\/protocol\/records\/([\w-]+)$/, async (ctx) => {
  let removed = 0
  await store.mutate((db) => {
    removed = removeProtocolRecord(db, ctx.params[0])
  })
  if (!removed) throw new HttpError(404, '记录不存在')
  return { ok: true, removed }
})

route('DELETE', /^\/api\/protocol\/records$/, async () => {
  let removed = 0
  await store.mutate((db) => {
    removed = clearProtocolRecords(db)
  })
  return { ok: true, removed }
})

// 探测进度按 job 推给前端：一次手动探测可能跑几十秒到几分钟，
// 让按钮转两下就停等于没告诉用户发生了什么。job 只活在内存里，
// 前端在发 POST 前先接上 SSE，完成时拿 done 事件里的 state 重画页面。
const probeJobs = new Map()
let probeJobSeq = 0

route('GET', /^\/api\/probes\/stream\/([\w-]+)$/, async (ctx) => {
  const { req, res } = ctx
  const id = ctx.params[0]
  const job = probeJobs.get(id)
  if (!job) throw new HttpError(404, '探测任务不存在或已结束')
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  })
  res.write('retry: 2000\n\n')
  const send = (event) => {
    if (res.writableEnded) return
    // 同时写具名事件和无名 data 帧：具名便于前端按 type 绑定，
    // 无名让 EventSource.onmessage 也能接到，少一条就可能永远等不到结果。
    res.write(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
    res.write(`data: ${JSON.stringify(event)}\n\n`)
  }
  const heartbeat = setInterval(() => {
    if (res.writableEnded) return
    try { res.write(': ping\n\n') } catch { /* 连接已断 */ }
  }, 15_000)
  heartbeat.unref?.()
  const cleanup = () => {
    clearInterval(heartbeat)
    job.subscribers.delete(subscriber)
  }
  // 推完 close 就把这条 SSE 响应结束掉：之前一直挂着不 end，EventSource 就一直重连，
  // 晚连上来的客户端也永远收不到收尾。
  const closeStream = () => {
    try { send({ type: 'close' }) } catch { /* 已断 */ }
    cleanup()
    try { if (!res.writableEnded) res.end() } catch { /* 已断 */ }
  }
  const subscriber = (event) => {
    if (event && event.type === 'close') closeStream()
    else send(event)
  }
  for (const event of job.events) send(event)
  job.subscribers.add(subscriber)
  req.on('close', cleanup)
  res.on('close', cleanup)
  // 连上来时任务已经收了尾（done 也早就在 job.events 里重放过了）：立刻结束，不留空连接
  if (job.done) closeStream()
  return undefined
})

route('POST', /^\/api\/probes\/run$/, async (ctx) => {
  const limit = Math.min(Number(ctx.body.limit) || 5, 20)
  // lite / cache 由界面显式指定，后端不再自己猜：
  //   批量探测（探测全部）由用户在 Lite / 全量 之间选——Lite 只发 2 发，省一半钱；
  //   单条探测（行内的「探测」）不传 lite，走默认全量 4 发（用户点名要的就是完整证据）；
  //   cache 默认 'always'（手动=每次都测缓存），只有界面要按保质期补测时才传 'auto'。
  if (!ctx.body.asyncJob) {
    const results = await runProbes({
      providerId: ctx.body.providerId,
      offerId: ctx.body.offerId,
      offerIds: ctx.body.offerIds,
      limit,
      lite: Boolean(ctx.body.lite),
      cache: ctx.body.cache === 'auto' ? 'auto' : 'always',
      manual: true,
    })
    if (results.length === 0) {
      throw new HttpError(400, '没有可探测的目标：需要该站至少一个 Key，并已同步模型列表')
    }
    return { ...(await buildState()), probeResults: results }
  }
  const id = `probe-${Date.now().toString(36)}-${++probeJobSeq}`
  const job = { events: [], subscribers: new Set(), done: false }
  probeJobs.set(id, job)
  const emit = (event) => {
    job.events.push(event)
    for (const send of job.subscribers) send(event)
  }
  emit({ type: 'start', jobId: id, lite: Boolean(ctx.body.lite), at: new Date().toISOString() })
  // 不 await：立即把 jobId 交给前端，探测在后台继续；进度和结果都走 SSE。
  void (async () => {
    try {
      const results = await runProbes({
        providerId: ctx.body.providerId,
        offerId: ctx.body.offerId,
        offerIds: ctx.body.offerIds,
        limit,
        lite: Boolean(ctx.body.lite),
        cache: ctx.body.cache === 'auto' ? 'auto' : 'always',
        onProgress: emit,
        manual: true,
      })
      const stateNow = await buildState()
      emit({
        type: 'done',
        jobId: id,
        ok: true,
        total: results?.length || 0,
        results: results || [],
        state: stateNow,
        at: new Date().toISOString(),
      })
    } catch (error) {
      emit({ type: 'done', jobId: id, ok: false, error: error?.message || String(error), at: new Date().toISOString() })
    } finally {
      job.done = true
      // 保留 10 分钟：晚到的 SSE 连接还能拿到结果；之后清掉防内存泄漏
      setTimeout(() => probeJobs.delete(id), 10 * 60_000).unref?.()
      for (const send of job.subscribers) {
        try { send({ type: 'close' }) } catch { /* 连接已断 */ }
      }
    }
  })()
  return { jobId: id }
})

// ── 价格校准探针（2026-11-12）────────────────────────────────────
//
// 只做一件事：验证「站点页面标价」与「站点实际记账」是否一致。
// 与质量探针（/api/probes/run）分工不同，成本也差一个量级（约 ¥0.0001/供给）。
//
// **铁律：绝不自动触发。** 没有定时器、没有启动钩子、不在 drift 判定里自动调用。
// 站点可能导进来几百个模型，自动跑一次就是几百次上游请求——钱不是问题
// （几百次约几毛），限流和封号风险才是。用户明确要求手动控制。
// ── 站点账单反推价（比价页「站点自报价」对照用）────────────────────
//
// 只读：把 db.ledger 里站点自己的计费明细摊成「站点 × 分组 × 模型」一行，附采集状态。
// **不写任何价格**——写库必须走 PATCH /api/offers/:id（用户显式点）。
// collection 里的 stale/status 是回答「账单已 N 天没拉到」的唯一依据：
// db.ledgerSyncedAt 只证明调度器跑过，不证明拉到了（全站 401 时它照样每 10 分钟刷新）。
route('GET', /^\/api\/price-calibrate\/derived$/, async (ctx) => {
  const db = await store.readDbCached()
  const days = Math.max(1, Math.min(60, Number(ctx.query.get('days')) || 7))
  const providerId = String(ctx.query.get('providerId') || '').trim() || null
  const derived = deriveLedgerPricing(db, { days, providerId })
  return { ok: true, ...derived, syncedAt: db.ledgerSyncedAt || null }
})

route('POST', /^\/api\/price-calibrate\/preview$/, async (ctx) => {
  const db = await store.readDbCached()
  const offers = (db.offers || []).filter((o) => !o.delistedAt)
  // 前端只传布尔「只校验已有预警的」：预警名单要在后端展开成 offer id。
  // 直接传 true 会进 pickCalibrationTargets 的 new Set(true)（不可迭代），接口 500。
  const rawDrift = ctx.body.onlyDrifted
  const onlyDrifted = Array.isArray(rawDrift) ? rawDrift : rawDrift ? driftedOfferIds(db, { days: 7 }) : null
  const targets = pcProbe.pickCalibrationTargets(offers, {
    providerIds: ctx.body.providerIds,
    modelKeys: ctx.body.modelKeys,
    onlyDrifted,
    ignoredIds: db.settings?.ignoredModels || [],
  })
  return {
    cost: pc.estimateCalibrationCost(targets),
    // 勾了「只校验已有预警的」时把预警口径一起回：近几天、名单里多少条
    warning: rawDrift
      ? { days: 7, offers: Array.isArray(onlyDrifted) ? onlyDrifted.length : onlyDrifted.size }
      : null,
    targets: targets.map((o) => ({
      offerId: o.id,
      providerId: o.providerId,
      providerName: (db.providers || []).find((p) => p.id === o.providerId)?.name || null,
      group: o.group || '',
      upstreamName: o.upstreamName,
    })),
  }
})

route('POST', /^\/api\/price-calibrate\/run$/, async (ctx) => {
  const db = await store.readDb()
  const rawDrift = ctx.body.onlyDrifted
  // 与 preview 同一口径：布尔 → 近 7 天调价预警名单，数组原样尊重
  const onlyDrifted = Array.isArray(rawDrift) ? rawDrift : rawDrift ? driftedOfferIds(db, { days: 7 }) : null
  // settleMs 允许界面调小（测试或用户不想等），默认由执行器控制
  const result = await pc.calibratePrices(db, {
    providerIds: ctx.body.providerIds,
    modelKeys: ctx.body.modelKeys,
    onlyDrifted,
    offerIds: ctx.body.offerIds,
    settleMs: Number.isFinite(Number(ctx.body.settleMs)) ? Number(ctx.body.settleMs) : undefined,
  })
  return result
})

// 校准请求发完后，账单要过几秒才更新。前端拿到 run 的结果后调这个判定。
route('POST', /^\/api\/price-calibrate\/judge$/, async (ctx) => {
  const db = await store.readDb()
  const providerId = ctx.body.providerId || null
  const rows = []
  for (const [pid, days] of Object.entries(db.ledger || {})) {
    if (providerId && pid !== providerId) continue
    const list = Object.values(days || {}).sort((a, b) => String(b.day).localeCompare(String(a.day)))
    for (const r of list[0]?.rows || []) rows.push(r)
  }
  const fx = Number(fxLib.ensureFx(db.settings || {}).rates?.CNY) || null
  const results = pc.judgeCalibrationResults(ctx.body.results || [], rows, fx)
  return { results, at: new Date().toISOString() }
})

// 批量修复校准发现的问题（2026-11-12）。
//
// **只修有问题的**：verdict 为 mismatch / currency 的才动，ok / unknown 一律不碰。
// 这是用户明确要求的——「一致」的条目本来就对，覆盖它等于用一次带噪测量
// 去替换一个好数据，反而更糟。
//
// 两阶段设计（预览 → 应用），因为这是**写操作**：
//   1. preview：算出每条要改成什么，返回 diff 清单，零写入
//   2. apply：带 confirm=true 才真写
//
// 写的时候有个坑必须处理：`bench.setBenchmark` 是**整条覆盖**（见 core/probe/benchmark.js:89），
// 没传的字段会被清空。所以必须先读出原条目的 offPeakIn/offPeakOut/display 再合并，
// 否则修一次价会顺手把峰谷价抹掉。
route('POST', /^\/api\/price-calibrate\/fix-preview$/, async (ctx) => {
  const db = await store.readDbCached()
  const benchmarks = await bench.readBenchmarks()
  const fx = Number(fxLib.ensureFx(db.settings || {}).rates?.CNY) || null
  const results = ctx.body.results || []
  const fixes = pcProbe.planBenchmarkFixes(results, benchmarks, db, fx)
  return { fixes, count: fixes.length }
})

route('POST', /^\/api\/price-calibrate\/fix-apply$/, async (ctx) => {
  const db = await store.readDb()
  const benchmarks = await bench.readBenchmarks()
  const fx = Number(fxLib.ensureFx(db.settings || {}).rates?.CNY) || null
  const results = ctx.body.results || []
  const fixes = pcProbe.planBenchmarkFixes(results, benchmarks, db, fx)
  // 零写入预览：不带 confirm 就只返回计划
  if (ctx.body.confirm !== true) return { applied: 0, fixes, dryRun: true }

  const applied = []
  for (const f of fixes) {
    if (!f.modelKey) continue
    const prev = benchmarks[f.modelKey] || {}
    // 整条覆盖：把原条目其余字段原样带上，别让改价顺手抹掉峰谷价与来源
    const next = {
      display: prev.display || f.modelKey,
      in: f.nextIn !== null && f.nextIn !== undefined ? f.nextIn : prev.in,
      out: f.nextOut !== null && f.nextOut !== undefined ? f.nextOut : prev.out,
      offPeakIn: prev.offPeakIn ?? null,
      offPeakOut: prev.offPeakOut ?? null,
      currency: f.nextCurrency || prev.currency || 'USD',
      source: 'calibration',
    }
    await bench.setBenchmark(f.modelKey, next)
    applied.push({ modelKey: f.modelKey, ...next })
  }
  return { applied: applied.length, fixes, state: await buildState({ light: true }) }
})

// 数据比价：单独一个接口，不塞进 /api/state。
//
// 全站口径有 99 个模型、约 165KB，而 /api/state 已经接近 1MB 且 15 秒轮询一次——
// 塞进去等于每 15 秒重算并传输一份没人看的全量表。按需拉，切到这一页才请求。
//
// scope 两个口径都从 core/pricing/price-board.js#offersForScope 取，和决策页/网关
// 共用同一份在役判定，不在这里另写一遍过滤。
route('GET', /^\/api\/price-board$/, async (ctx) => {
  const db = await store.readDbCached()
  const benchmarks = await bench.readBenchmarks()
  const scope = normalizePriceBoardScope(ctx.query.get('scope'))
  const offers = offersForScope(db, scope)
  const scoreMap = scoresFor(db)
  const ledgerIndex = buildLedgerIndex(db)
  const boards = buildPriceBoard(offers, db.settings, benchmarks, scoreMap, {
    providers: db.providers,
    aliases: db.settings?.modelAliases || {},
    ledgerIndex,
  })
  // 「手动对比」可选项。三类对象，价格口径全部在后端算好：
  //   model   每个模型在全部站点里的最低价（取 boards 已算好的 rankPrice）
  //   site    每个站的所有模型最低价汇总（用于「模型 vs 某站」）
  //   official 基准价表的原厂有效成本（officialCost 已含汇率，前端不再碰汇率）
  // 前端只做展示与筛选，绝不自己乘 6.69 —— 汇率口径只留 officialCost 一处。
  const compareOptions = {
    models: boards.map((b) => ({
      key: b.modelKey,
      label: b.display || b.modelKey,
      price: b.cheapest?.rankPrice ?? null,
    })).filter((x) => x.price !== null),
    sites: (db.providers || []).map((p) => ({ id: p.id, label: p.name })),
    officials: Object.entries(benchmarks || {}).map(([key, e]) => {
      const oc = pricing.officialCost(e, db.settings)
      return {
        key,
        label: e.display || key,
        currency: e.currency || 'USD',
        price: oc && oc.blendedCnyPerMtok !== null ? oc.blendedCnyPerMtok : null,
      }
    }).filter((x) => x.price !== null),
  }
  // 手动对比：前端把选中的 token 传回来，后端用同一套口径算好返回。
  // 前端不做任何价格计算，避免汇率/倍率口径散落两处。
  const cmpTokens = (ctx.query.get('compare') || '').split(',').filter(Boolean)
  const cmpBase = ctx.query.get('compareBase') || null
  const compare = buildPriceCompare(compareOptions, boards, { base: cmpBase, tokens: cmpTokens })
  return {
    scope,
    scopes: [
      { id: 'all', label: '全站' },
      { id: 'routed', label: '只统计参与智能决策的' },
    ],
    summary: priceBoardSummary(boards),
    boards,
    compareOptions,
    compare,
    // 未定价供给：算不出价格的（站点没给价 + 基准价表也没这个模型）。
    // 必须下发——否则用户看到比价表「少了几个模型」却不知道为什么。
    unpriced: boards.unpriced || [],
    unpricedCount: (boards.unpriced || []).length,
    offerCount: offers.length,
  }
})

// 探针花费：单独一个接口，不塞进 /api/state。界面每半小时拉一次，而 /api/state
// 是 15 秒一轮的轮询——放进去就变成每 15 秒刷一次，不是想要的口径。
route('GET', /^\/api\/probes\/spend$/, async () => {
  const db = await store.readDb()
  const data = await readProbeSpend()
  return { probeSpend: buildProbeSpendView(data, { providers: db.providers, settings: db.settings }) }
})

// 清空探针花费统计（卡片右上角的小垃圾桶）。只是把账本归零并重置统计起点，
// 不影响 db.probes 里已经存下来的探测结果。
route('DELETE', /^\/api\/probes\/spend$/, async () => {
  await clearProbeSpend()
  const db = await store.readDb()
  const data = await readProbeSpend()
  return { probeSpend: buildProbeSpendView(data, { providers: db.providers, settings: db.settings }) }
})

route('GET', /^\/api\/probes\/history$/, async (ctx) => {
  const db = await store.readDb()
  const offerId = ctx.query.get('offerId')
  const list = offerId ? db.probes.filter((r) => r.offerId === offerId) : db.probes
  return { probes: list.slice(-200).reverse() }
})

// ------------------------------------------------------------------- offers

route('PATCH', /^\/api\/offers\/([\w-]+)$/, async (ctx) => {
  const benchmarks = await bench.readBenchmarks()
  await store.mutate((db) => {
    const offer = db.offers.find((o) => o.id === ctx.params[0])
    if (!offer) throw new HttpError(404, '模型记录不存在')
    const b = ctx.body
    const prevMode = offer.pricingMode === 'ratio' ? 'ratio' : 'manual'
    // 只填倍率时就当「要用倍率」：未定价那张表里三个框都能填，
    // 只填倍率必须真的生效。否则 ratio 写进去了、模式还停在 manual，
    // 实际价永远是空——看着就像「倍率根本没参与计算」。
    const impliesRatio =
      b.pricingMode === undefined && b.ratio !== undefined && b.ratio !== null && b.ratio !== ''
    const nextMode =
      b.pricingMode !== undefined
        ? b.pricingMode === 'ratio'
          ? 'ratio'
          : 'manual'
        : impliesRatio
          ? 'ratio'
          : prevMode
    const switchingToManual = nextMode === 'manual' && prevMode !== 'manual'
    const switchingToRatio = nextMode === 'ratio' && prevMode !== 'ratio'
    if (b.pricingMode !== undefined || impliesRatio) {
      offer.pricingMode = nextMode
    }
    // 价格模式中的数字是最终价，任何进入倍率模式的入口都必须先用旧倍率还原。
    // 必须在写新 ratio 之前执行；显式传入的新价格已经属于新口径，不再换算。
    const touchedPrices = b.inPrice !== undefined || b.outPrice !== undefined
    if (switchingToRatio && offer.priceUnit !== 'per_call' && !touchedPrices) {
      const nextRatio = b.ratio === undefined ? offer.ratio : nonNegative(b.ratio, '分组倍率')
      inv.priceToRatioMode(offer, nextRatio)
    }
    if (b.ratio !== undefined) {
      const nextRatio = nonNegative(b.ratio, '分组倍率')
      offer.ratio = nextRatio
      // 单条手改倍率要和分组改倍率同一口径：改成和站点值一致才算「跟随站点」，
      // 否则记成 custom——监控自动同步价格时只动 site，不能把手改的倍率冲掉
      offer.ratioSource =
        nextRatio === null ? null : nextRatio === offer.siteRatio ? 'site' : 'custom'
    }
    if (b.benchmarkKey !== undefined) offer.benchmarkKey = b.benchmarkKey || null
    if (b.inPrice !== undefined) offer.inPrice = nonNegative(b.inPrice, '输入单价')
    if (b.outPrice !== undefined) offer.outPrice = nonNegative(b.outPrice, '输出单价')
    // 币种：用户改了才记成手选（currencySource='custom'），同步就不会再覆盖它。
    // 值没变不算表态——界面点一下下拉又选回原值不该把这一行冻住。
    // 认三个：USD / CNY / RUSD（真实美元，真按美元计价的站用）
    if (b.currency !== undefined) {
      const next = b.currency === 'CNY' || b.currency === 'RUSD' ? b.currency : 'USD'
      if (next !== offer.currency) {
        offer.currency = next
        offer.currencySource = 'custom'
      }
    }
    // 想重新跟随站点：清掉手选标记，下次同步按站方声明落价
    if (b.currencySource !== undefined) {
      if (b.currencySource === 'custom') offer.currencySource = 'custom'
      else delete offer.currencySource
    }
    if (b.priceUnit !== undefined) {
      offer.priceUnit = pricing.PRICE_UNITS.includes(b.priceUnit) ? b.priceUnit : 'per_mtok'
    }
    // 倍率模式定义在 token 口径上（基准价 × 倍率 = 每百万 token 价）——
    // 切到 ratio 时按次的单位自动回 per_mtok，避免出现 per_call + ratio 的死角
    if (offer.pricingMode === 'ratio' && offer.priceUnit === 'per_call') {
      offer.priceUnit = 'per_mtok'
    }
    if (b.group !== undefined) {
      const name = inv.normalizeGroup(b.group)
      const clash = db.offers.some(
        (o) =>
          o.id !== offer.id &&
          o.providerId === offer.providerId &&
          inv.normalizeGroup(o.group) === name &&
          o.upstreamName === offer.upstreamName,
      )
      if (clash) throw new HttpError(400, `该站「${name || '默认'}」分组下已经有同名模型了`)
      offer.group = name
    }
    // 两种模式的输入框含义不同：
    //   倍率模式 —— 输入框是「原价」，实际价 = 原价 × 倍率
    //   价格模式 —— 输入框是「最终价」
    // 所以切模式必须做一次换算，把价格守住，否则切一下价格就跳一个数量级。
    // per_call 除外：按次的单价与 token 折算价是两回事，用户传什么就用什么
    const ratioOf = Number(offer.ratio)
    const hasRatio = Number.isFinite(ratioOf) && ratioOf > 0
    const round3 = (v) => (v === null || v === undefined ? null : Math.round(v * 1000) / 1000)
    // 用户在同一次请求里显式传了价：那就是新口径下的价，别再换算（否则会被多除一次）
    if (switchingToManual && offer.priceUnit !== 'per_call' && hasRatio && !touchedPrices) {
      if (offer.inPrice != null || offer.outPrice != null) {
        offer.inPrice = round3(offer.inPrice == null ? null : Number(offer.inPrice) * ratioOf)
        offer.outPrice = round3(offer.outPrice == null ? null : Number(offer.outPrice) * ratioOf)
      } else {
        // 输入框本来就空着（历史数据靠基准价算的）：把折算价直接种进去
        const asRatio = pricing.resolveOfferPrice({ ...offer, pricingMode: 'ratio' }, benchmarks)
        if (asRatio && asRatio.source === 'ratio') {
          offer.inPrice = asRatio.inPrice
          offer.outPrice = asRatio.outPrice
          offer.currency = asRatio.currency
          offer.priceUnit = 'per_mtok'
        }
      }
      // 倍率保留：价格模式下 resolveOfferPrice 不看它（pricingMode 是权威），
      // 但切回倍率模式时靠它换算，丢了就得让用户重填
    }
    // 上游协议：'auto' 交回自动判定（清掉学习结果），其余是人为钉死。
    // 这是给「自动学习猜错了」留的出口 —— 没有它，判错一次就再也回不来。
    if (b.upstreamProtocol !== undefined) {
      const mode = String(b.upstreamProtocol || 'auto').trim()
      if (!['auto', 'chat', 'anthropic', 'responses', 'gemini'].includes(mode)) {
        throw new HttpError(400, '上游协议只能是 auto / chat / anthropic / responses / gemini')
      }
      if (mode === 'auto') {
        delete offer.upstreamProtocol
        forgetUpstreamProtocol(db, {
          providerId: offer.providerId,
          group: offer.group || '',
          model: offer.upstreamName || offer.modelKey,
        })
      } else {
        offer.upstreamProtocol = mode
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

route('DELETE', /^\/api\/offers\/([\w-]+)$/, async (ctx) => {
  await inv.deleteOffer(ctx.params[0])
  return buildState()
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

route('PATCH', /^\/api\/free\/accounts\/([\w-]+)$/, async (ctx) => {
  await platforms.updateAccount(ctx.params[0], ctx.body || {})
  return buildState()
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
        await refreshAccountQuota(connector, created || target)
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

route('GET', /^\/api\/free\/ledger$/, async (ctx) => {
  const accountId = ctx.query?.get('accountId') || null
  return { ledger: await platforms.listLedger({ accountId, limit: 100 }) }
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
  await bench.setBenchmark(modelKey, entry)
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
 * 从 OpenRouter 拉最新官方美元价，补/刷新站内出现过的模型。
 * 只补空缺或刷新自家自动来源，不覆盖手填与站内导入；币种写 RUSD（真实美元）。
 */
route('POST', /^\/api\/benchmarks\/sync-reference$/, async () => {
  const db = await store.readDbCached()
  const keys = [
    ...new Set([
      ...db.offers.map((offer) => offer.modelKey || offer.upstreamName),
      ...Object.keys(await bench.readBenchmarks()),
    ]),
  ]
  const result = await syncReferenceBenchmarks(keys)
  return { ...(await buildState()), syncReferenceResult: result }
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

  const adminToken = await inv.ensureAdminToken(provider.id)
  const pricing = await providers.fetchProviderPricing({ baseUrl: provider.baseUrl, adminToken })

  // 读-改-写走 benchmark.js 的串行队列，与手动改价 / 载入参考价 / 从站导入互斥，
  // 并发到达时不再互相覆盖
  const result = await bench.mutateBenchmarks((table) => {
    const added = []
    let skipped = 0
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
      table[modelKey] = {
        display: model.name,
        in: model.inPrice,
        out: model.outPrice,
        offPeakIn: null,
        offPeakOut: null,
        currency: 'CNY',
        source: `${pricing.source}:${provider.id}`,
        updatedAt: new Date().toISOString(),
      }
      added.push({ modelKey, in: model.inPrice, out: model.outPrice })
    }
    return { added, skipped }
  })

  return {
    ...(await buildState()),
    plazaBenchResult: {
      added: result.added.length,
      skipped: result.skipped,
      total: pricing.models.length,
      source: pricing.source,
      items: result.added,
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

// ---------------------------------------------------------------- 故障转移接口
// 给未来的故障监控系统接：真实运行中探测到影响服务的故障 / 异常，就推一条过来。
// 证据等级高于探针（探针是抽样体检，运行现场才是真病），上报即故障转移。

/**
 * 故障上报（外部监控系统 → 本网关）。
 *
 *   Authorization: Bearer <failoverToken>（settings.failoverToken，daemon 启动时
 *   自动生成，UI 可查；监控系统接入时配一次即可）
 *
 * body：
 *   offerId    供给级上报：某个站的某条供给出了问题（推荐，最精确）
 *   modelKey   模型级上报：这个模型本身坏了（哪家接都一样），命中全部同款供给。
 *              两者都给也行；都不给 = 不知道坏的是谁，拒收（400）
 *   kind       故障类型（自由文本，如 timeout / 5xx / empty-response）
 *   message    人话描述，决策页的故障转移徽标悬浮时看
 *   holdMinutes 保持期（分钟，可选）：期内剔除，到期自动恢复参选。缺省 10 分钟，
 *              上限 24 小时——监控系统有自己的重试节奏时按它的填
 *
 * 返回落盘后的记录；同时若自动路由开着，会立刻按新口径重选一次（含落盘）。
 */
route('POST', /^\/api\/failover\/report$/, async (ctx) => {
  // 令牌只认 Authorization 头：URL 带 token 会被访问日志 / 浏览器历史留下来
  const auth = String(ctx.req.headers.authorization || '')
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  const expected = (await store.readDb()).settings.failoverToken
  if (!expected || token !== expected) {
    throw new HttpError(401, '故障上报令牌无效：Authorization: Bearer <failoverToken>，令牌见智能决策页')
  }
  const { offerId, modelKey, kind, message, holdMinutes } = ctx.body || {}
  if (!offerId && !modelKey) {
    throw new HttpError(400, '故障上报必须带 offerId（供给级）或 modelKey（模型级）至少一个')
  }
  const holdMs = holdMinutes !== undefined ? Number(holdMinutes) * 60_000 : FAULT_HOLD_MS
  const record = await store.mutate((db) => {
    // 核对目标真实存在：监控打错名字时不报错不落库，返回 404 让它修配置
    const offers = inv.routeableOffers(db)
    if (offerId && !offers.some((o) => o.id === offerId)) {
      throw new HttpError(404, `offerId 不存在或不在役：${offerId}`)
    }
    if (modelKey && !offers.some((o) => o.modelKey === modelKey)) {
      throw new HttpError(404, `modelKey 不存在或不在役：${modelKey}`)
    }
    const entry = normalizeFailover(db.failover)
    const saved = addFaultReport(entry, { offerId, modelKey, kind, message, holdMs })
    db.failover = entry
    return saved
  })
  // 上报即重选：不用等下一个请求才发现现役病了（重选含落盘）。
  // 去重续期的重复上报不重选：故障还挂在同一作用域上，重选一万次结论都一样，
  // 每次却要整库重写一遍——单站宕机会被放大成全机写盘风暴（级联修复 2026-11-08）
  const pick = record.deduped ? null : await repickAfterFailoverChange()
  return { ok: true, report: record, repick: pick }
})

/** 故障上报 / 解除后立刻重选一次自动路由（接管中才有效；失败不影响上报本身） */
async function repickAfterFailoverChange() {
  const db = await store.readDb()
  if (!normalizeAutoRoute(db.settings.autoRoute).enabled) return null
  try {
    const scores = scoresFor(db)
    const benchmarks = await bench.readBenchmarks()
    const pick = pickAutoRoute(db, { scores, benchmarks })
    if (pick?.switched) {
      await store.mutate((latest) => {
        applyAutoRoutePick(latest.settings, pick)
      })
    }
    return pick
  } catch (error) {
    console.error('[failover] 上报后重选失败:', error.message)
    return null
  }
}

/** 活跃 + 最近上报清单（监控系统对账用） */
route('GET', /^\/api\/failover\/reports$/, async () => {
  const db = await store.readDb()
  expireFaultReports(db.failover)
  return {
    token: db.settings.failoverToken,
    holdMs: FAULT_HOLD_MS,
    active: activeReports(db.failover),
    reports: (db.failover?.reports || []).slice(-50).reverse(),
  }
})

/** 人工解除：监控系统确认修好了（或误报），不必等保持期走完。body 带 id / offerId / modelKey 任一 */
route('POST', /^\/api\/failover\/clear$/, async (ctx) => {
  const auth = String(ctx.req.headers.authorization || '')
  const token = auth.startsWith('Bearer ') ? auth.slice(7).trim() : ''
  const expected = (await store.readDb()).settings.failoverToken
  if (!expected || token !== expected) {
    throw new HttpError(401, '故障上报令牌无效：Authorization: Bearer <failoverToken>，令牌见智能决策页')
  }
  const { id, offerId, modelKey } = ctx.body || {}
  if (!id && !offerId && !modelKey) {
    throw new HttpError(400, '解除必须带 id / offerId / modelKey 至少一个')
  }
  await store.mutate((db) => {
    const entry = normalizeFailover(db.failover)
    clearFaultReports(entry, { id, offerId, modelKey })
    db.failover = entry
  })
  const pick = await repickAfterFailoverChange()
  return { ok: true, repick: pick }
})

/**
 * 用量区间参数：自定义起止（from / to）优先，否则走 days。
 * 只接受 YYYY-MM-DD，其他格式一律当没传——宁可回自然区间，也不要拿个
 * 解析失败的怪日期去查库然后凭空得一个空结果。
 */
function usageRangeParams(ctx) {
  const pick = (key) => {
    const raw = String(ctx.query.get(key) || '').trim()
    return /^\d{4}-\d{2}-\d{2}$/.test(raw) ? raw : null
  }
  const from = pick('from')
  const to = pick('to')
  return from && to ? { from, to } : { from: null, to: null }
}

/**
 * 用量汇总。两种区间写法：
 *   ?days=30                          最近 30 天（含今天）
 *   ?from=2026-10-01&to=2026-10-20    自定义起止（本地日期，两端都含）
 */
/**
 * 活跃请求（内存态）：此刻网关正在处理的请求，不落盘、不含请求正文与 Key。
 * 与 /api/usage/detail（已完成请求的历史账）互补，插件面板两边都读。
 */
route('GET', /^\/api\/active$/, async () => {
  const rows = listActive()
  return { rows, count: rows.length, at: new Date().toISOString() }
})

route('GET', /^\/api\/usage$/, async (ctx) => {
  const days = Math.min(Math.max(Number(ctx.query.get('days')) || 30, 1), 365)
  const { from, to } = usageRangeParams(ctx)
  // 模型名归一：同一个模型在不同站写法不一，用量表里不该出现两行
  const db = await store.readDb()
  const usage = await usageSummary({
    days,
    from,
    to,
    resolveModel: (name) => inv.modelIdentityKey(name, db.settings?.modelAliases || {}),
  })
  // 费用是估算（站点标价 × token），和总量同一批桶算，筛范围时不会各说各话
  return { usage, cost: usageCosts(usage, db, await bench.readBenchmarks()) }
})

/** 供给索引：按「站点+分组+模型身份键」找最贴近的那条，算用量费用用 */
function usageOfferIndex(db) {
  const aliases = db.settings?.modelAliases || {}
  const identity = (name) => inv.modelIdentityKey(String(name || ''), aliases)
  const byKey = new Map()
  const byProviderModel = new Map()
  const byModel = new Map()
  for (const offer of db.offers || []) {
    if (!offer || offer.delistedAt) continue
    const model = identity(offer.modelKey || offer.upstreamName)
    const group = offer.group || ''
    byKey.set(`${offer.providerId}||${group}||${model}`, offer)
    const pm = `${offer.providerId}||${model}`
    if (!byProviderModel.has(pm)) byProviderModel.set(pm, offer)
    if (!byModel.has(model)) byModel.set(model, offer)
  }
  return { byKey, byProviderModel, byModel, identity }
}

/** 一行 token 用量按供给价折成人民币；返回 { actual, standard }，算不出就是 null */
function usageRowCost(row, offer, settings, benchmarks) {
  const cost = pricing.offerCost(offer, settings, benchmarks)
  if (cost?.perCall) {
    const per = Number(cost.callPriceCny)
    return { actual: Number.isFinite(per) ? per * (Number(row.requests) || 1) : null, standard: null }
  }
  const inP = cost?.inCnyPerMtok
  const outP = cost?.outCnyPerMtok
  if (inP === null || inP === undefined) {
    if (outP === null || outP === undefined) return { actual: null, standard: null }
  }
  const readP = cost?.cacheReadCnyPerMtok ?? inP ?? 0
  const writeP = cost?.cacheWriteCnyPerMtok ?? inP ?? 0
  const actual =
    ((Number(row.input) || 0) * (inP || 0) +
      (Number(row.output) || 0) * (outP || 0) +
      (Number(row.cached) || 0) * readP +
      (Number(row.cacheCreation) || 0) * writeP) /
    1e6
  const entry = benchmarks ? bench.benchmarkEntry(benchmarks, offer.modelKey || offer.upstreamName) : null
  const official = pricing.officialCost(entry, settings)
  // 标准成本：官方输入/输出价 × token；缓存读按官方输入价的 10% 估（基准价表没有
  // 缓存价字段，不估的话会把 8 亿缓存 token 全按输入价算，标准成本虚高几十倍）
  const fx = Number(ensureFx(settings).rates?.CNY) || 6.7
  const toCny = (value) => (value === null || value === undefined ? null : Number(value) * (official?.currency === 'RUSD' ? fx : 1))
  const inCny = official ? toCny(official.in) : null
  const outCny = official ? toCny(official.out) : null
  const standard = official && (inCny !== null || outCny !== null)
    ? ((Number(row.input) || 0) * (inCny || 0) +
        (Number(row.output) || 0) * (outCny || 0) +
        (Number(row.cached) || 0) * (inCny || 0) * 0.1) /
      1e6
    : null
  return { actual, standard }
}

function usageCosts(summary, db, benchmarks) {
  const index = usageOfferIndex(db)
  const total = { actual: 0, standard: 0, pricedRequests: 0 }
  const byModel = {}
  const byGroup = {}
  const bump = (map, key, cost, requests) => {
    if (!map[key]) map[key] = { actual: 0, standard: 0, pricedRequests: 0 }
    if (cost.actual !== null) {
      map[key].actual += cost.actual
      map[key].pricedRequests += requests || 0
    }
    if (cost.standard !== null) map[key].standard += cost.standard
  }
  for (const bucket of summary.buckets || []) {
    const row = bucket.row || {}
    const model = index.identity(bucket.model)
    const offer =
      index.byKey.get(`${bucket.providerId}||${bucket.group || ''}||${model}`) ||
      index.byProviderModel.get(`${bucket.providerId}||${model}`) ||
      index.byModel.get(model)
    if (!offer) continue
    const cost = usageRowCost(row, offer, db.settings || {}, benchmarks)
    if (cost.actual === null && cost.standard === null) continue
    if (cost.actual !== null) total.actual += cost.actual
    if (cost.standard !== null) total.standard += cost.standard
    if (cost.actual !== null) total.pricedRequests += Number(row.requests) || 0
    bump(byModel, model, cost, row.requests)
    bump(byGroup, `${bucket.providerId}||${bucket.group || ''}`, cost, row.requests)
  }
  return { total, byModel, byGroup }
}

/**
 * 详细用量。三个数字各来自**明确写在这里**的三个地方，口径不许混：
 *
 *   totals   —— usage.json 全量聚合：这段时间真的花了多少（不受日志/明细条数限制）
 *   subtotal —— 同一份全量聚合按「站点 / 分组 / 模型」过滤后求和。**不是**把
 *               明细行加起来——明细有保留期和条数上限，拿它求和必然和 totals 对不上，
 *               那正是「上面 20 条、下面 182 条」的来历
 *   requests —— 逐条账本（usage-detail/，保留 30 天）：只负责「每一条长什么样」
 *
 * 账本里没有（还没开始记 / 过期了）就退回决策日志（最近 500 条），并如实标注来源。
 */
route('GET', /^\/api\/usage\/detail$/, async (ctx) => {
  const days = Math.min(Math.max(Number(ctx.query.get('days')) || 7, 1), 90)
  const limit = Math.min(Math.max(Number(ctx.query.get('limit')) || 200, 1), 10000)
  const { from, to } = usageRangeParams(ctx)
  // 与 /api/usage 同一口径（模型身份键归一），否则同一模型两种写法会在两个接口里各算一行
  const dbForAliases = await store.readDb()
  const summary = await usageSummary({
    days,
    from,
    to,
    resolveModel: (name) => inv.modelIdentityKey(name, dbForAliases.settings?.modelAliases || {}),
  })

  // 筛选：站点 / 分组（带 providerId，同名分组到处都是）/ 模型
  const filter = {
    providerId: String(ctx.query.get('providerId') || ''),
    group: ctx.query.get('group')
      ? {
          providerId: String(ctx.query.get('groupProviderId') || ''),
          name: String(ctx.query.get('group')),
        }
      : null,
    model: String(ctx.query.get('model') || ''),
  }

  // 小计与下拉选项都从全量聚合算：这样「筛出来的」永远等于「这段时间真的花了多少」
  const subtotal = sumBuckets(summary.buckets, filter)
  const facets = facetOptions(summary.buckets, filter)

  const clearedMs = summary.clearedAt ? Date.parse(summary.clearedAt) : null
  const floorMs = Number.isFinite(clearedMs) ? clearedMs : null

  // 明细：优先逐条账本（保留期内都查得到），没有就退回决策日志
  const rangeDays = (summary.days || []).slice(-DETAIL_RETENTION_DAYS)
  let source = 'ledger'
  let rawRows = await readDetail(rangeDays)
  if (!rawRows.length) {
    source = 'log'
    rawRows = await inv.listRouting(500)
  }

  const matched = []
  let scanned = 0
  let clearedDropped = 0
  let missingUsage = 0
  for (const raw of rawRows) {
    const row = detailRow(raw)
    if (!row) continue
    scanned += 1
    // 清空水位线：清空前的请求不再计入（汇总与明细同时遵守）
    if (floorMs !== null && row.tsMs < floorMs) {
      clearedDropped += 1
      continue
    }
    if (filter.providerId && row.providerId !== filter.providerId) continue
    if (
      filter.group &&
      (row.providerId !== filter.group.providerId || (row.group || '') !== filter.group.name)
    ) {
      continue
    }
    // 桶里的模型名是身份键（同一模型的两种写法合成一行），明细行是原始写法，
    // 比对前必须过同一份归一函数——否则按模型筛会「选得到、筛出 0 条」
    if (filter.model) {
      const rowModel = inv.modelIdentityKey(row.model, dbForAliases.settings?.modelAliases || {})
      if (rowModel !== filter.model) continue
    }
    if (row.prompt === null) missingUsage += 1
    matched.push(row)
  }
  matched.sort((a, b) => b.tsMs - a.tsMs)

  // 逐条明细补费用（估算）与端点/趋势聚合。费用用全量 offers 算，
  // 包括已被忽略的模型——历史请求确实发生过，不能因为现在忽略就消失。
  const costIndex = usageOfferIndex(dbForAliases)
  const usageBench = await bench.readBenchmarks()
  const byEndpoint = new Map()
  const trend = new Map()
  const detailCost = { actual: 0, standard: 0 }
  const addAgg = (map, key, row) => {
    if (!map.has(key)) {
      map.set(key, { key, requests: 0, input: 0, output: 0, cached: 0, cacheCreation: 0, costCny: 0, standardCny: 0 })
    }
    const item = map.get(key)
    item.requests += 1
    item.input += Number(row.input) || 0
    item.output += Number(row.output) || 0
    item.cached += Number(row.cached) || 0
    item.cacheCreation += Number(row.cacheCreation) || 0
    item.costCny += Number(row.costCny) || 0
    item.standardCny += Number(row.standardCny) || 0
  }
  for (const row of matched) {
    const model = costIndex.identity(row.model)
    const offer =
      costIndex.byKey.get(`${row.providerId || ''}||${row.group || ''}||${model}`) ||
      costIndex.byProviderModel.get(`${row.providerId || ''}||${model}`) ||
      costIndex.byModel.get(model)
    if (offer) {
      const cost = usageRowCost(row, offer, dbForAliases.settings || {}, usageBench)
      row.costCny = cost.actual
      row.standardCny = cost.standard
      row.billingMode = row.billingMode || (offer.priceUnit === 'per_call' ? 'per_call' : 'token')
      if (cost.actual !== null) detailCost.actual += cost.actual
      if (cost.standard !== null) detailCost.standard += cost.standard
    }
    addAgg(byEndpoint, row.endpoint || '未知', row)
    // 24 小时内按小时看，长区间按天看——和截图里的「粒度」一致
    const bucketKey = days <= 2 ? row.ts.slice(0, 13) : row.ts.slice(0, 10)
    addAgg(trend, bucketKey, row)
  }
  for (const item of [...byEndpoint.values(), ...trend.values()]) {
    const denom = item.input + item.cached + item.cacheCreation
    item.cacheHitRate = denom > 0 ? (item.cached / denom) * 100 : null
  }

  return {
    days,
    totals: summary.totals,
    subtotal,
    filter,
    facets,
    requests: matched.slice(0, limit),
    cost: detailCost,
    byEndpoint: [...byEndpoint.values()].sort((a, b) => b.requests - a.requests),
    trend: [...trend.values()].sort((a, b) => a.key.localeCompare(b.key)),
    window: {
      source,
      available: matched.length,
      shown: Math.min(matched.length, limit),
      capped: matched.length > limit,
      scanned,
      missingUsage,
      // 账本保留天数：过期之后那几天只剩汇总
      retentionDays: DETAIL_RETENTION_DAYS,
      ledgerDays: (await listDetailDays()).slice(-DETAIL_RETENTION_DAYS),
      // 清空水位线：前端据此说明「明细从什么时候开始算」
      clearedAt: summary.clearedAt || null,
      clearedDropped,
      logLimit: source === 'log' ? 500 : null,
    },
  }
})

route('POST', /^\/api\/usage\/reset$/, async () => {
  await resetUsage()
  return buildState()
})

// ---------------------------------------------------------------- DSH 用量回写（C 棒，只增不改）
//
// 向后兼容新增：插件 Host 把 DSH `llm/stream` 观测到的用量送进来，让 ManageAPI
// 的「今日用量」覆盖没走本网关的渠道。既有 109 条路由、usage/reset 口径、
// ignoredModels 全局语义一律不动。
//
// 单写者：只调 core/ledger/usage.js#recordUsage（写 usage.json，进程内串行），不碰 db.json，
// 不与插件 Host 并发写同一份数据文件；插件侧也不直接 import core/store。
//
// 去重兜底：走本网关的请求，网关已在 handleChatCompletions 里 recordUsage 记过一次；
// 朋友 Host 侧 lib/ingest.js 会跳过 provider === 'manage-api' / 'manage-api/*'，
// daemon 侧再判一次，任一侧改动都不会造成同一笔账记两遍。

/** 交给下一棒的入参白名单（与朋友 lib/ingest.js 的 payload 一一对应）。 */
export const INGEST_USAGE_KEYS = Object.freeze([
  'provider', 'model', 'inputTokens', 'outputTokens', 'cachedTokens',
  'cacheCreationTokens', 'latencyMs', 'ttftMs', 'ok', 'ts',
])

/** 网关已记一次的判据（daemon 侧独立兜底，与朋友 Host 侧同口径）。 */
export function isGatewayRecordedProvider(provider) {
  const name = String(provider ?? '').trim()
  return name === 'manage-api' || name.startsWith('manage-api/')
}

/** 只接受明确字段；返回可直接交给 recordUsage 的 entry，错误抛 HttpError(400)。 */
export function normalizeIngestUsagePayload(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new HttpError(400, 'ingest payload 必须是 JSON 对象')
  }
  for (const key of Object.keys(body)) {
    if (!INGEST_USAGE_KEYS.includes(key)) throw new HttpError(400, `ingest 不接受字段：${key}`)
  }
  const provider = typeof body.provider === 'string' ? body.provider.trim() : ''
  const model = typeof body.model === 'string' ? body.model.trim() : ''
  if (!provider || provider.length > 128) throw new HttpError(400, 'ingest 缺少合法的 provider')
  if (!model || model.length > 256) throw new HttpError(400, 'ingest 缺少合法的 model')

  const number = (value, field) => {
    if (value === undefined || value === null || value === '') return undefined
    const n = Number(value)
    if (!Number.isFinite(n) || n < 0 || n > 1e12) throw new HttpError(400, `ingest ${field} 必须是非负有限数`)
    return Math.round(n)
  }
  const inputTokens = number(body.inputTokens, 'inputTokens')
  const outputTokens = number(body.outputTokens, 'outputTokens')
  // 没有输入/输出 token 的调用不构成一笔账：明确拒绝，不静默伪成功。
  if (!inputTokens && !outputTokens) throw new HttpError(400, 'ingest 缺少 inputTokens / outputTokens')

  let ts = undefined
  if (body.ts !== undefined && body.ts !== null && body.ts !== '') {
    if (typeof body.ts !== 'string' || !Number.isFinite(Date.parse(body.ts))) {
      throw new HttpError(400, 'ingest ts 必须是 ISO 时间字符串')
    }
    ts = new Date(body.ts).toISOString()
  }
  if (body.ok !== undefined && typeof body.ok !== 'boolean') throw new HttpError(400, 'ingest ok 必须是布尔值')

  return {
    provider,
    model,
    entry: {
      keyId: '-',                       // DSH 调用不经网关 Key 鉴权
      providerId: `dsh:${provider}`,    // 不与 ManageAPI 站点 id 冲突，用量页按站点能分辨
      group: 'dsh',
      model,
      inputTokens,
      outputTokens,
      cachedTokens: number(body.cachedTokens, 'cachedTokens'),
      cacheCreationTokens: number(body.cacheCreationTokens, 'cacheCreationTokens'),
      latencyMs: number(body.latencyMs, 'latencyMs'),
      ttftMs: number(body.ttftMs, 'ttftMs'),
      ok: body.ok === false ? false : true,
      ts,
    },
  }
}

/**
 * ingest 去重器（进程内，窗口默认 24 小时）。
 *
 * 实测 12-08 / 12-09 分别有 24.5% / 27.8% 的 ingest 是同一笔重复上报，
 * 当日 token 合计因此虚高约 28%（面板上的「今日 N 亿 token」跟着虚胖）。
 * 窗口可配：settings.ingestDedupeHours，或环境变量 MANAGE_API_INGEST_DEDUPE_HOURS。
 * 只做进程内判重，不落盘：重启后窗口清空，最多让重启前几分钟的重复漏过一次，
 * 不引入新文件、也不影响「一条账只写一次」的既有约束。
 */
let ingestDeduperCache = null
let ingestDeduperHours = null
async function ingestDeduper() {
  let hours = resolveDedupeHours(process.env.MANAGE_API_INGEST_DEDUPE_HOURS)
  try {
    const db = await store.readDb()
    if (db?.settings?.ingestDedupeHours !== undefined) {
      hours = resolveDedupeHours(db.settings.ingestDedupeHours)
    }
  } catch {
    // 读库失败就按环境变量/默认值跑：去重是兜底保护，不能因为它挂了拒收用量
  }
  if (!ingestDeduperCache || ingestDeduperHours !== hours) {
    ingestDeduperCache = createIngestDeduper({ windowHours: hours })
    ingestDeduperHours = hours
  }
  return ingestDeduperCache
}

route('POST', /^\/api\/ingest\/usage$/, async (ctx) => {
  const { provider, entry } = normalizeIngestUsagePayload(ctx.body)
  if (isGatewayRecordedProvider(provider)) {
    // 网关已经记过这一单：不写盘，明确回 recorded:false，别让调用方以为失败。
    return {
      ok: true,
      recorded: false,
      reason: 'gateway-already-recorded',
      source: 'dsh-ingest',
    }
  }
  // 同一笔账被报两次：整条丢掉（聚合与明细都不写），明确回 deduped:true。
  // 判据是 provider + model + ts + 三个 token 数的完全签名；ts 不同就是两笔，
  // 真实的并发请求不会被误杀（见 daemon/ingest-dedupe.js）。
  const deduper = await ingestDeduper()
  if (deduper.seen(ingestSignature({ ...entry, provider }))) {
    return {
      ok: true,
      recorded: false,
      deduped: true,
      windowHours: deduper.windowHours,
      source: 'dsh-ingest',
    }
  }
  // ingest 的 inputTokens 是 Host 上报的 **prompt 原值**，所以「cached > input」
  // 在这条路径上确实是脏数据（实测单条 3506 → 369152，105 倍），按原值截断后再落库。
  // 不放到 recordUsage 里做：那一层的 inputTokens 是净值，cached > 净值是合法的。
  const cacheRead = sanitizeCachedTokens(entry.inputTokens, entry.cachedTokens)
  await recordUsage(
    cacheRead.suspicious
      ? { ...entry, cachedTokens: cacheRead.cached, cachedSuspicious: true }
      : entry,
  )
  // 逐条明细也要留一份：这条路径（朋友 Host 的 magpie 等外部上报）原先只写聚合，
  // 于是 usage.json 天天在长、usage-detail/ 却停在 12-05，任何「逐笔」问题都没数据源。
  // 记成交互日志的形状，标 source='ingest' 与网关自己的记录分开。
  void appendDetail([
    {
      ts: entry.ts || new Date().toISOString(),
      model: entry.model,
      providerName: provider,
      outcome: entry.ok === false ? 'error' : 'ok',
      ttftMs: entry.ttftMs ?? null,
      latencyMs: entry.latencyMs ?? null,
      usage: (() => {
        // 缓存读用上面同一份截断结果（不再算第二遍）：进聚合的值和进明细的值必须一致，
        // 否则「汇总说 3506、点开明细看到 369152」又是一处口径打架。
        // 原值留 cachedReported，事后能查到是哪条报的（见 core/ledger/cache-sanity.js）
        const usage = {
          input: entry.inputTokens ?? null,
          output: entry.outputTokens ?? null,
          cached: entry.cachedTokens === undefined ? null : cacheRead.cached,
          cacheCreation: entry.cacheCreationTokens ?? null,
        }
        if (cacheRead.suspicious) {
          usage.cachedReported = cacheRead.reported
          usage.cachedSuspicious = true
        }
        return usage
      })(),
      source: 'ingest',
      keyName: null,
      keyId: null,
      providerId: null,
      chosenProviderId: null,
      chosenProviderName: provider,
      chosenGroup: '',
      attempts: 1,
      failures: [],
    },
  ])
  return { ok: true, recorded: true, source: 'dsh-ingest' }
})

route('PATCH', /^\/api\/gateway$/, async (ctx) => {
  if (ctx.body.enabled !== undefined) await inv.setGatewayEnabled(ctx.body.enabled)
  return buildState()
})

// 「对外输出」范围：全局一份，只影响 /v1/models 展示
route('PUT', /^\/api\/gateway\/expose$/, async (ctx) => {
  await inv.setGatewayExpose(ctx.body)
  return buildState()
})

route('GET', /^\/api\/detail-health$/, async () => {
  if (!detailHealthCache) detailHealthCache = await checkDetailHealth()
  // 顺路透出去重统计：deduped 一直在涨就说明上游还在重复上报，可以据此去查上报端
  return { ...detailHealthCache, ingestDedupe: ingestDeduperCache ? ingestDeduperCache.stats() : null }
})

route('GET', /^\/api\/gateway\/routing$/, async (ctx) => {
  const limit = Math.min(Number(ctx.query.get('limit')) || 50, 200)
  return { routing: await inv.listRouting(limit) }
})

// ------------------------------------------------------- 异常诊断 · 空回合守卫

/**
 * 诊断引擎：账本信号 → 说人话的结论（规则在 core/fault/diagnosis.js、core/fault/anomaly.js）。
 *
 * 和上面 /api/diagnostics（空回合守卫的页面数据）是两个视角：
 *   本接口回答「现在哪里不对劲、哪层问题、你该做什么」
 *   /api/diagnostics 回答「空回合守卫自己干了什么」
 * 两边数据源有重叠（都读 errorbook / offerStats），但结论不重复：
 * 空回合守卫的「救回来了」只进它自己的记录，不在这里变成告警。
 */
route('GET', /^\/api\/diagnosis$/, async () => {
  const db = await store.readDb()
  const providerName = new Map((db.providers || []).map((p) => [p.id, p.name]))
  const offerMeta = new Map()
  for (const o of db.offers || []) {
    offerMeta.set(o.id, {
      label: `${providerName.get(o.providerId) || '?'} · ${o.modelKey || o.upstreamName || '?'}`,
      modelKey: o.modelKey || o.upstreamName || null,
      providerName: providerName.get(o.providerId) || null,
      providerId: o.providerId || null,
    })
  }
  const scoreMap = scoresFor(db)
  return diag.diagnose({
    errorbook: db.errorbook || {},
    offerStats: db.offerStats || {},
    providers: db.providers || [],
    monitorBalance: db.monitor?.balance || [],
    offerMeta,
    scores: Object.fromEntries([...scoreMap].map(([id, s]) => [id, { status: s.status, routable: s.routable }])),
    // 出口自检：诊断引擎据此产出 layer='network' 的结论，
    // 也就是「这批失败不是站点的账」。没有这一项，诊断页就只能按站点故障建议
    egress: db.egress || null,
  })
})

/** 账本查询：错误指纹 + 供给表现小时桶（调试数据面板用） */
route('GET', /^\/api\/diagnosis\/ledger$/, async (ctx) => {
  const db = await store.readDb()
  const hours = Number(ctx.query.get('hours'))
  const kind = ctx.query.get('kind') || null

  const book = Object.values(db.errorbook || {})
    .filter((e) => (kind ? e.kind === kind : true))
    .sort((a, b) => String(b.lastAt).localeCompare(String(a.lastAt)))

  let stats = Object.values(db.offerStats || {})
  if (Number.isFinite(hours) && hours > 0) {
    const cutoff = new Date(Date.now() - hours * 3600000)
    const cutoffKey = `${cutoff.getUTCFullYear()}-${String(cutoff.getUTCMonth() + 1).padStart(2, '0')}-${String(cutoff.getUTCDate()).padStart(2, '0')}T${String(cutoff.getUTCHours()).padStart(2, '0')}`
    stats = stats.filter((b) => String(b.hour).slice(0, 13) >= cutoffKey)
  }
  stats.sort((a, b) => String(b.hour).localeCompare(String(a.hour)))

  return {
    errorbook: book,
    offerStats: stats,
    totals: {
      fingerprints: book.length,
      errorCount: book.reduce((a, e) => a + e.count, 0),
      buckets: stats.length,
      diagnosed: book.filter((e) => e.lastDiagnosis).length,
    },
  }
})

/** 长期评价：小时桶升维成「站点 / 模型 / 分组」三个维度的长期表现（按需拉取，不进 15 秒轮询） */
route('GET', /^\/api\/diagnosis\/longterm$/, async () => {
  const db = await store.readDb()
  const providerName = new Map((db.providers || []).map((p) => [p.id, p.name]))
  const offerMeta = new Map(
    (db.offers || []).map((o) => [
      o.id,
      {
        label: `${providerName.get(o.providerId) || '?'} · ${o.group || '默认'} · ${o.modelKey || o.upstreamName || '?'}`,
        modelKey: o.modelKey || o.upstreamName || null,
        providerId: o.providerId || null,
        providerName: providerName.get(o.providerId) || null,
        group: o.group || '',
      },
    ]),
  )
  return { generatedAt: new Date().toISOString(), ...aggregateLongTerm(db.offerStats || {}, offerMeta) }
})

 /** 一键体检：用户亲手点才跑（会真的打上游、花 token，不做定时） */
route('POST', /^\/api\/diagnosis\/checkup$/, async (ctx) => {
  const body = ctx.body || {}
  return runCheckup({
    modelKey: body.modelKey || null,
    offerIds: Array.isArray(body.offerIds) ? body.offerIds : null,
  })
})

/** 诊断页的全部数据：开关、档位表、发生记录、当前改道 */
route('GET', /^\/api\/diagnostics$/, async () => {
  const db = await store.readDb()
  ensureEmptyEvents(db)
  ensureDetours(db)
  const guard = normalizeEmptyGuard(db.settings.emptyGuard)
  const events = [...(db.emptyTurns || [])].reverse()
  return {
    guard,
    tiers: RETRY_TIERS.map((tier) => ({
      key: tier.key,
      label: tier.label,
      retries: tier.retries,
      waitMs: tier.waitMs,
      maxMs: Number.isFinite(tier.maxMs) ? tier.maxMs : null,
    })),
    summary: summarizeEmptyEvents(db.emptyTurns || []),
    events,
    // 当前生效的改道：原站 → 现用站、从什么时候开始、下次什么时候复检
    detours: [...activeDetours(db).values()],
    recheckMinutes: Math.round(DETOUR_RECHECK_MS / 60000),
    // 故障信号：几条在生效、有没有人接（自动路由订阅了就 >0）
    faults: {
      summary: summarizeFaultSignals(db),
      active: [...combineWithDetours(db, activeFaultSignals(db)).values()],
    },
  }
})

/** 开关与模式：只改这两个字段，不和 settings 里其它开关混在一起校 */
route('PATCH', /^\/api\/diagnostics$/, async (ctx) => {
  const { enabled, mode } = ctx.body || {}
  if (mode !== undefined && !['same', 'switch'].includes(String(mode))) {
    throw new HttpError(400, '补问模式只能是 same（同站）或 switch（换一家）')
  }
  await store.mutate((db) => {
    const current = normalizeEmptyGuard(db.settings.emptyGuard)
    db.settings.emptyGuard = {
      enabled: enabled === undefined ? current.enabled : Boolean(enabled),
      mode: mode === undefined ? current.mode : String(mode),
    }
  })
  return { ok: true }
})

/**
 * 故障信号接口（给自动路由 / 外部消费方读）。
 *
 * 两种取用方式都在这里落地：
 *   GET 拉快照 —— active 的故障，已把「临时改道」并进来，key 是 offerId
 *   POST 订阅   —— 不，进程内用 subscribeFaults()，不要走 HTTP（见文件头）
 *
 * 这个接口给「人」和「外部进程」看：界面要显示有几条在生效，
 * 别的进程（非本机同进程的模块）要拿当前故障清单也只能走这里。
 */
route('GET', /^\/api\/faults$/, async (ctx) => {
  const db = await store.readDb()
  const snapshot = combineWithDetours(db, activeFaultSignals(db))
  // 上报事件账（截流/已报/上报失败）。和上面的 faultSignals 是两个层次：
  //   faultSignals —— 诊断发现的「这家现在不行」（影响路由选站）
  //   faultEvents  —— 我们向外报告的动作与结果（影响自动路由换人）
  // 放同一接口是因为页面上它们就是一张卡的两半，分开取反而容易漏读
  const events = (db.faultEvents || []).slice(-80).reverse()
  return {
    // 生效中的故障：自动路由挑优时按 offerId 过滤即可
    active: [...snapshot.values()],
    summary: summarizeFaultSignals(db),
    // 订阅者数量：0 表示「现在没有人在接信号」，界面要提示出来，
    // 否则用户会以为自动路由已经知道这件事了，其实没人听
    subscribers: faultSubscriberCount(),
    history: (db.faultSignals || []).slice(-50).reverse(),
    // ---- 上报通道（自动路由的故障转移）
    // url 回解析后的实际地址：空表示「跟着本进程端口走」，界面要能看见它到底打哪
    config: {
      ...faultReporter.normalizeFaultReport(db.settings?.faultReport),
      url: faultReporter.resolveReportUrl(db),
    },
    // 令牌只回是否就绪，不回明文（这个页面不需要看令牌）
    tokenReady: Boolean(faultReporter.resolveToken(db)),
    autoRouteTokenPresent:
      typeof db.settings?.failoverToken === 'string' && Boolean(db.settings.failoverToken),
    events,
    stats: {
      observed: events.length,
      absorbed: events.filter((e) => e.status === 'absorbed').length,
      // 客户端自己断开的：单独一个计数，不计入「已截流」（那不是我们截的）
      ignored: events.filter((e) => e.status === 'ignored').length,
      // 我方缺陷：也不是「已截流」——它是要修代码的，界面上必须自成一类
      local: events.filter((e) => e.status === 'local').length,
      sent: events.filter((e) => e.status === 'sent').length,
      failed: events.filter((e) => e.status === 'failed').length,
      skipped: events.filter((e) => e.status === 'skipped').length,
    },
  }
})

/** 上报通道配置：开关 / 地址 / 令牌（默认复用本库的 failoverToken，不用手抄） */
route('PATCH', /^\/api\/faults\/config$/, async (ctx) => {
  const body = ctx.body || {}
  await store.mutate((db) => {
    const cur = faultReporter.normalizeFaultReport(db.settings.faultReport)
    db.settings.faultReport = faultReporter.normalizeFaultReport({
      ...cur,
      enabled: body.enabled === undefined ? cur.enabled : Boolean(body.enabled),
      url: body.url === undefined ? cur.url : String(body.url),
      token: body.token === undefined ? cur.token : String(body.token),
      useOwnToken: body.useOwnToken === undefined ? cur.useOwnToken : Boolean(body.useOwnToken),
    })
  })
  return { ok: true }
})

/** 手动试一下上报通不通（用户点「测试上报通道」）：真发一条，但不影响任何供给 */
route('POST', /^\/api\/faults\/test$/, async () => {
  const db = await store.readDb()
  // 挑一条在役供给当目标：自动路由拒收「没有目标的报表」，所以测试必须带真的
  const offer = inv.routeableOffers(db)[0] || null
  if (!offer) {
    return { ok: false, skipped: '没有可测试的供给（先去站点页同步一个站）' }
  }
  const result = await faultReporter.reportFault({
    offerId: offer.id,
    modelKey: offer.modelKey || null,
    kind: 'connectivity-test',
    message: '来自 ManageAPI 诊断系统的连通性测试（可忽略，1 分钟后自动失效）',
    holdMinutes: 1,
    impact: { impact: 'none', reason: '连通性测试' },
  })
  return {
    ...result,
    hint: result.ok
      ? '上报通道畅通'
      : result.skipped
        ? `没发出去：${result.skipped}`
        : `上报失败：${result.error}`,
  }
})

/** 手动清掉某条供给的故障（排查时用：确认它好了就把标记摘掉） */
route('DELETE', /^\/api\/faults\/([\w-]+)$/, async (ctx) => {
  const key = ctx.params[0]
  const db = await store.readDb()
  const hit = (db.faultSignals || []).find(
    (signal) => signal.id === key || signal.scope?.offerId === key || signal.scope?.providerId === key,
  )
  if (!hit) throw new HttpError(404, '没有这条故障信号')
  await inv.clearFaults(
    hit.scope?.offerId ? { offerId: hit.scope.offerId } : { providerId: hit.scope?.providerId },
  )
  publishFault(
    buildFaultSignal({
      kind: 'empty-turn',
      level: 'notice',
      active: false,
      scope: hit.scope,
      reason: '手动清除',
    }),
  )
  return { ok: true }
})

/** 清空发生记录（只清记录，不动开关与改道） */
route('DELETE', /^\/api\/diagnostics\/events$/, async () => {
  const removed = await inv.clearEmptyEventsLog()
  return { ok: true, removed }
})

// ------------------------------------------------------------ 出口自检与重新累积

/**
 * 出口自检：跑一轮「和上游无关的对照探测」，把结果落进 db.egress。
 *
 * 刻意不做成自动每 N 分钟跑：它要发真实网络请求（虽然零 token），
 * 而用户在用代理时多跑一次就可能多一条代理日志。触发时机只有两个——
 * 用户手动点，以及调度器在「检测到跨站网络失败」时按冷却间隔自补一轮（见 scheduler）。
 */
route('POST', /^\/api\/egress\/probe$/, async () => {
  const record = await probeEgress()
  await store.mutate((db) => {
    if (!db.egress || typeof db.egress !== 'object') db.egress = { latest: null, history: [] }
    db.egress.latest = record
    const history = Array.isArray(db.egress.history) ? db.egress.history : []
    history.push(record)
    // 只留最近 50 轮：它是归因证据，不是监控时序库
    db.egress.history = history.slice(-50)
    return db
  })
  return { egress: record, verdict: judgeEgress(record), layer: worstEgressLayer(record) }
})

/**
 * 当前出口结论 + 与最近失败的对账。
 * 前端状态条和诊断页都读这一份，避免两处各算一遍。
 */
route('GET', /^\/api\/egress$/, async () => {
  const db = await store.readDbCached()
  const latest = db.egress?.latest || null
  const verdict = judgeEgress(latest)
  // 用「最近 10 分钟内的真实失败」当对账对象：更早的失败和当前出口状态无关
  const since = Date.now() - 10 * 60_000
  const failures = (db.routing || [])
    .filter((r) => Date.parse(r.ts || '') >= since)
    .flatMap((r) => (r.failures || []).map((f) => ({ ...f, ts: r.ts })))
  return {
    latest,
    history: (db.egress?.history || []).slice(-20).reverse(),
    verdict,
    layer: worstEgressLayer(latest),
    attribution: attributeFailures({ record: latest, failures }),
    recentFailures: failures.length,
    targets: latest?.targets || [],
  }
})

/**
 * 重新累积：清掉负面证据。
 *
 * dryRun 默认 true —— 动评分就是动派活，先看清单。
 * 前端第一次点只拿预览，确认后才真正落盘。这样误点一次不会改变派活。
 */
route('POST', /^\/api\/evidence\/reset$/, async (ctx) => {
  const offerIds = Array.isArray(ctx.body.offerIds) ? ctx.body.offerIds.filter((x) => typeof x === 'string') : []
  const dryRun = ctx.body.dryRun !== false
  const reason = typeof ctx.body.reason === 'string' && ctx.body.reason ? ctx.body.reason.slice(0, 120) : 'manual'
  // 默认不动探针证据：见 core/fault/evidence-reset.js 文件头第 1 条
  const includeProbes = ctx.body.includeProbes === true

  if (dryRun) {
    const db = await store.readDbCached()
    return { dryRun: true, ...previewReset(db, { offerIds }) }
  }

  const result = await store.mutate((db) => {
    const meta = new Map()
    const providerName = new Map((db.providers || []).map((p) => [p.id, p.name]))
    for (const o of db.offers || []) {
      meta.set(o.id, `${providerName.get(o.providerId) || '?'} · ${o.modelKey || o.upstreamName || '?'}`)
    }
    const out = resetNegativeEvidence(db, { offerIds, reason, includeProbes })
    // 把「清的是谁」一起记进历史，方便日后回看「那次重置到底清了哪几条」
    if (!Array.isArray(db.evidenceResetLog)) db.evidenceResetLog = []
    db.evidenceResetLog.push({
      at: out.at,
      reason,
      offers: out.offers,
      labels: out.offers.map((id) => meta.get(id) || id),
      cleared: out.cleared,
    })
    if (db.evidenceResetLog.length > 50) db.evidenceResetLog = db.evidenceResetLog.slice(-50)
    return out
  })
  return { dryRun: false, ...result, state: await buildState() }
})

/** 撤销一次重置（把界线删掉，旧证据全部回来）：这是它「可回滚」的实现 */
route('DELETE', /^\/api\/evidence\/reset$/, async (ctx) => {
  const offerIds = Array.isArray(ctx.body.offerIds) ? ctx.body.offerIds.filter((x) => typeof x === 'string') : []
  const removed = await store.mutate((db) => {
    if (!db.evidenceReset || typeof db.evidenceReset !== 'object') return []
    const ids = offerIds.length > 0 ? offerIds : Object.keys(db.evidenceReset)
    const gone = []
    for (const id of ids) {
      if (db.evidenceReset[id]) {
        delete db.evidenceReset[id]
        gone.push(id)
      }
    }
    return gone
  })
  return { ok: true, restored: removed, state: await buildState() }
})

/** 手动解除一条改道（不想等 20 分钟自动复检时用） */
route('DELETE', /^\/api\/diagnostics\/detours\/([\w-]+)$/, async (ctx) => {
  const row = await inv.resolveEmptyDetour(ctx.params[0], { reason: 'manual' })
  if (!row) throw new HttpError(404, '没有这条改道，或已经解除了')
  return { ok: true }
})

// ------------------------------------------------------------------ 导出

route('GET', /^\/api\/export\/backup$/, async () => {
  const db = await store.readDb()
  return {
    exportedAt: new Date().toISOString(),
    note: '凭据为密文，需同一份 master.key 才能还原',
    db: {
      ...db,
      credentials: db.credentials.map((c) => ({ ...c, secret: '[encrypted]' })),
    },
  }
})

// 明细健康自检：逻辑在 daemon/detail-health.js（那边可以单独测，不必拉起整个 daemon）。
// 背景：2026-12-05 ~ 12-09 聚合天天在长、明细停在 12-05 且没有任何报错日志——
// 因为真实流量走 /api/usage/ingest，那条路原先只写聚合。现在 ingest 也写明细，
// 这条自检负责「哪天又断了要能自己喊出来」。



let detailHealthCache = null

// 启动即查一次，之后每小时一次：聚合在写、明细不动，必须能自己喊出来
checkDetailHealth().then((h) => { detailHealthCache = h }).catch(() => {})
if (!globalThis.__detailHealthTimer) {
  globalThis.__detailHealthTimer = setInterval(() => {
    checkDetailHealth().then((h) => { detailHealthCache = h }).catch(() => {})
  }, 3600000)
  globalThis.__detailHealthTimer.unref?.()
}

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
  // 顺手写一份逐条明细账本（去掉候选详情，约 300 字节/条）。
  // 和决策日志并行：日志是「最近发生了什么」的调试窗口（500 条），
  // 账本是「每一条花了多少」的账（保留 30 天），用途不同别混着用
  void appendDetail(batch)
  return inv.recordRoutingBatch(batch).catch((error) => {
    // 写失败把本批塞回队头，下个 2 秒周期重试——决策日志是排查依据，
    // 静默丢弃等于让「为什么选了它」永远查不到。失败路径必须自己把
    // 定时器重新布上：没有新请求进来时 queueRouting 不会再排定时，
    // 不重排的话这批数据就一直躺在内存里（流量一停就等于丢了）
    console.error('[网关] 决策日志写盘失败，已回队重试：', error)
    routingBuffer.unshift(...batch)
    if (!routingTimer) routingTimer = setTimeout(flushRouting, 2000)
  })
}

function queueRouting(entry) {
  // 时间戳在入队时定，不在落盘时定：一批 flush 的多条请求本来不同时刻完成，
  // 用 flush 时间会让它们看起来完全同时发生（排查时误判成并发）
  routingBuffer.push({ ...entry, ts: entry.ts || new Date().toISOString() })
  if (routingBuffer.length >= 200) flushRouting() // 上游一直失败时别把内存堆爆
  if (!routingTimer) routingTimer = setTimeout(flushRouting, 2000)
}

// 空回合记录也攒批写：理由同决策日志，尽量不让一个请求带两次整库重写。
// 异常事件本来就少，2 秒延迟完全够用
const emptyBuffer = []
let emptyTimer = null

function flushEmpty() {
  if (emptyTimer) {
    clearTimeout(emptyTimer)
    emptyTimer = null
  }
  if (!emptyBuffer.length) return
  const batch = emptyBuffer.splice(0, emptyBuffer.length)
  inv.recordEmptyBatch(batch).catch((error) => {
    console.error('[网关] 空回合记录写盘失败：', error)
    emptyBuffer.unshift(...batch)
    // 失败后自己重新排定时：没有新事件进来时没人再排，不重排这批就丢在内存里
    if (!emptyTimer) {
      emptyTimer = setTimeout(flushEmpty, 2000)
      emptyTimer.unref?.()
    }
  })
}

function queueEmptyEvent(event) {
  if (!event) return
  emptyBuffer.push(event)
  if (!emptyTimer) {
    emptyTimer = setTimeout(flushEmpty, 2000)
    emptyTimer.unref?.()
  }
}

// 故障信号也攒批写（理由同上）。区别是它还要**广播**给订阅者（自动路由）
const faultBuffer = []
let faultTimer = null

function flushFault() {
  if (faultTimer) {
    clearTimeout(faultTimer)
    faultTimer = null
  }
  if (!faultBuffer.length) return
  const batch = faultBuffer.splice(0, faultBuffer.length)
  // 信号落库和故障账（failover ledger，路由据此剔除）放进**同一个** mutate：
  // 以前故障账是每条信号一个独立 mutate（readDb + 整库重写），站宕机时每个
  // 失败请求都广播一条 degraded 信号，等于每秒把 1MB 的 db.json 重写 N 遍
  // ——单站故障放大成全机 IO 风暴（级联修复 2026-11-08）。notice 级不进故障账。
  store
    .mutate((db) => {
      for (const signal of batch) recordFaultSignal(db, signal)
      for (const signal of batch) {
        if (signal.level && signal.level !== 'notice') applyFaultToFailover(db, signal)
      }
    })
    .catch((error) => {
      console.error('[网关] 故障信号写盘失败：', error)
      faultBuffer.unshift(...batch)
      // 同决策日志：失败后自己重新排定时，别让信号只活在内存里
      if (!faultTimer) {
        faultTimer = setTimeout(flushFault, 2000)
        faultTimer.unref?.()
      }
    })
}

function queueFaultSignal(signal) {
  if (!signal) return
  faultBuffer.push(signal)
  if (!faultTimer) {
    faultTimer = setTimeout(flushFault, 2000)
    faultTimer.unref?.()
  }
  // 广播是同步的：订阅方（自动路由）要能立刻生效，不能等落盘。
  // notice 级不广播——见 core/fault/fault-signal.js 文件头，救回来的事不打扰路由
  if (signal.level !== 'notice') publishFault(signal)

  // 同时写进自动路由那边的故障账（core/gateway/failover.js）：那是路由排序和自动路由
  // 「不把它当最优」实际消费的那一份。只发信号不写账的话，自动路由即使订阅了
  // 也得自己再存一份——两边各存一份必然会漂，所以收口在这一处。
  // 这里做的是异步写，失败只记日志：诊断是旁路，不能拦这一单请求
  store
    .mutate((latestDb) => {
      applyFaultToFailover(latestDb, signal)
    })
    .catch((error) => console.error('[故障信号] 写故障账失败：', error.message))
}

/**
 * 一次空回合结束后，判断「这事要不要告诉路由」。
 *
 * 三档判定全在 core/fault/fault-signal.js#judgeEmptyFault，这里只负责凑事实、发信号。
 *
 * @param {object} input
 *   provider / offer   出问题的供给
 *   model             客户端请求的模型名
 *   recovered         这一轮最后有没有救回来
 *   hadFallback       有没有别家可换
 *   detail            附加事实（记进信号，方便排查）
 */
function reportEmptyFault({ candidate, model, recovered, hadFallback = true, detail = {} }) {
  if (!candidate?.provider) return
  // 5 分钟窗口内的命中次数：进程内滑动窗口，见 emptyHitWindow
  const hits = countEmptyHits({
    providerId: candidate.provider.id,
    modelKey: inv.normalizeModelKey(model),
  })
  let verdict = judgeEmptyFault({ hits, recovered, hadFallback })

  // ---- 跨站同簇防护：升级成 faulty（avoid 30 分钟）之前先看是不是大家一起空的
  //
  // 空回合按 providerId + modelKey 聚合，3 次就升级。但本机各站规模极不均衡
  // （秋 160 条供给、绿萝 159 条），抖动期间热门模型连续空 3 次太容易，一升级
  // 就 avoid 半小时，还会经 modelKey 影响别站。判定逻辑在
  // core/fault/fault-signal.js#dampenFaultByCluster（纯函数，可单测）。
  let clusterNote = null
  if (verdict.level === 'faulty') {
    const dampened = dampenFaultByCluster(
      verdict,
      countOtherProviderEmptyHits({ providerId: candidate.provider.id }),
    )
    verdict = dampened.verdict
    clusterNote = dampened.clusterNote
  }

  const scope = {
    providerId: candidate.provider.id,
    providerName: candidate.provider.name,
    offerId: candidate.offer?.id ?? null,
    modelKey: inv.normalizeModelKey(model),
    model,
  }
  const signal = buildFaultSignal({
    kind: 'empty-turn',
    level: verdict.level,
    scope,
    reason: verdict.reason,
    suggested: verdict.suggested,
    hits,
    // notice 也建信号：诊断页要看得见「发生过但没影响你」。
    // 它不会广播（publishFault 里按 level 拦），只是落库留痕
    detail: { ...detail, windowMs: FAULT_WINDOW_MS, recovered, ...(clusterNote ? { clusterNote } : {}) },
  })
  queueFaultSignal(signal)
  return verdict.broadcast ? signal : null
}

/**
 * 「最近 5 分钟内，这条供给空了几次」的滑动窗口。
 *
 * 为什么放内存而不是查库：这是热路径上的判断，查库要么读盘要么多一次聚合；
 * 而且进程重启后窗口本来就该清空——重启前的「连续 3 次」说明不了重启后还会继续。
 * 上限 500 条，超出丢最旧的，一个永远涨不上去的环形缓冲。
 */
const emptyHitWindow = []
const EMPTY_HIT_WINDOW_MAX = 500

function countEmptyHits({ providerId = null, modelKey = null, now = Date.now() } = {}) {
  const since = now - FAULT_WINDOW_MS
  let hits = 0
  for (const hit of emptyHitWindow) {
    if (hit.at < since) continue
    if (hit.providerId !== providerId) continue
    if (modelKey && hit.modelKey && hit.modelKey !== modelKey) continue
    hits += 1
  }
  return hits + 1 // 含本次
}

/**
 * 窗口内「别的站」也空了几次。
 *
 * 用途：空回合升级成 faulty（avoid，30 分钟）之前先问一句——是不是大家一起空的？
 * 如果是，那是本机链路/上游网络的问题，不是这一家的病。
 *
 * 为什么需要：空回合守卫按 providerId + modelKey 聚合，`FAULT_HITS_FOR_FAULTY = 3`
 * 就升级。而本机各站规模极不均衡（秋 160 条供给、绿萝 159 条），一个站上的热门
 * 模型在抖动期间连续空 3 次非常容易，一升级就 avoid 30 分钟，还会经 modelKey
 * 影响别的站。实测本机 deepseek-v4.1-flash 一次命中跨 5 个站。
 *
 * @returns {number} 窗口内其它站（providerId 不同）的命中次数
 */
function countOtherProviderEmptyHits({ providerId = null, now = Date.now() } = {}) {
  const since = now - FAULT_WINDOW_MS
  const others = new Set()
  for (const hit of emptyHitWindow) {
    if (hit.at < since) continue
    if (!hit.providerId || hit.providerId === providerId) continue
    others.add(hit.providerId)
  }
  return others.size
}

/** 记一次空回合命中（补问成功、本地重建都算——它确实是空回合） */
function noteEmptyHit({ providerId = null, modelKey = null }) {
  const now = Date.now()
  emptyHitWindow.push({ at: now, providerId, modelKey })
  // 顺手把过期的剪掉，窗口不涨
  const since = now - FAULT_WINDOW_MS
  while (emptyHitWindow.length > 0 && emptyHitWindow[0].at < since) emptyHitWindow.shift()
  while (emptyHitWindow.length > EMPTY_HIT_WINDOW_MAX) emptyHitWindow.shift()
}

// 真实流量计数先攒内存，每 5 秒刷一次盘——每个请求都重写 db.json 太重
const trafficBuffer = new Map()
let trafficTimer = null

// ------------------------------------------------------------ 实时活动流
//
// 给「路由页」做实时可视化用（对标 Magpie 那个动态线路图）：
// 每单进来 → 选路 → 派给谁 → 成功/失败，都往这里推一帧，前端走 SSE 订阅。
//
// 为什么放内存、不写 db：
//   1. 这是**瞬态**数据，只有「正在发生」有意义，历史在 routing / faultEvents 里
//   2. 每单都写 db.json 会把这个网关自己变成瓶颈（7MB 文件）
//   3. 环形缓冲天然限内存，进程重启就清空——正是想要的语义
//
// 为什么用下标而不是时间戳做游标：同一毫秒可能有多帧（并发请求），
// 用 ts 去重会丢帧。seq 单调递增，客户端记它就行。
const ACTIVITY_MAX = 200
const activityLog = []
let activitySeq = 0
/** 已连接的 SSE 订阅者：调用 send(帧) */
const activitySubscribers = new Set()

/**
 * 推一帧活动。
 * @param {object} frame  {phase, ...}
 *   phase: 'recv'      收到客户端请求
 *          'pick'      选路完成（自动路由/候选确定）
 *          'attempt'   正在尝试某个供给
 *          'ok'        成功完成
 *          'fail'      该供给失败，准备换下一个
 *          'done'      整单结束（不论成败）
 */
function pushActivity(frame) {
  activitySeq += 1
  const entry = { seq: activitySeq, at: new Date().toISOString(), ...frame }
  activityLog.push(entry)
  if (activityLog.length > ACTIVITY_MAX) activityLog.splice(0, activityLog.length - ACTIVITY_MAX)
  for (const send of activitySubscribers) {
    try {
      send(entry)
    } catch {
      // 订阅者已经走了：下面的 close 处理器会摘掉，这里不打断主流程
    }
  }
}

/**
 * 「勾选派不到」的日志限流：同一件事（模型 + 勾选 id + 原因）10 分钟只打一行。
 *
 * 为什么必须限流：勾选的供给一旦被忽略 / 站点暂停 / 删掉，它就不在候选里，
 * 于是**每一单**都会走到「未应用（pin-not-in-chain）」这条分支。真实日志里
 * 这样刷了 1665 行（占全文 8%），把真正有用的行全冲走了，而「勾了却派不到」
 * 本来应该是个显眼的异常，不是背景噪音。
 *
 * 只在进程内存里记：重启后重新打一行正是想要的语义（重启本身值得重新报一次）。
 */
const pinSkipLogAt = new Map()
const PIN_SKIP_LOG_INTERVAL_MS = 10 * 60_000
function shouldLogPinSkip(model, offerId, reason) {
  const key = `${model}|${offerId || '-'}|${reason}`
  const now = Date.now()
  const last = pinSkipLogAt.get(key) || 0
  if (now - last < PIN_SKIP_LOG_INTERVAL_MS) return false
  pinSkipLogAt.set(key, now)
  // 键会随模型/勾选变化增长，但一次改动最多几十条；超上限就整表清掉（不保留过期项）
  if (pinSkipLogAt.size > 500) pinSkipLogAt.clear()
  return true
}

/**
 * 「锁定转移生效」的日志限流：稳态下每一单都会打一行完全相同的记录。
 *
 * 为什么必须限流：勾选长期有效时 lockFailover.applied 每单都成立，日志里
 * 同一句会重复成千上万次（生产实测单句重复 1549 次，这类行共 2100+ 行）。
 * 排查时真正要看的「它什么时候换了链、为什么」全被压在噪音下面。
 *
 * 键里带上链长与档位：勾选那条失败后转移、候选增删、档位切换都会改变结果，
 * 那正是需要重新记一笔的时刻，不会被限流吞掉。
 */
const lockAppliedLogAt = new Map()
function shouldLogLockApplied(model, lockFailover, chainLength) {
  const key = `${model}|${lockFailover.mode}|${lockFailover.scope || '-'}|${chainLength}`
  const now = Date.now()
  const last = lockAppliedLogAt.get(key) || 0
  if (now - last < PIN_SKIP_LOG_INTERVAL_MS) return false
  lockAppliedLogAt.set(key, now)
  if (lockAppliedLogAt.size > 500) lockAppliedLogAt.clear()
  return true
}

/** 已结束的整单活动（前端首屏要能画出「最近发生了什么」） */
function recentActivity(limit = 60) {
  return activityLog.slice(-limit)
}

/**
 * 最近窗口内的真实流量失败（含 providerId），给跨站同簇判定用。
 * 只保留 10 分钟、最多 50 条：判定只需要「别的站最近也网络失败过吗」这一个信号，
 * 没必要留全量。放内存，进程重启就清空——正是想要的语义。
 */
const recentTrafficFailures = []
const RECENT_TRAFFIC_FAILURE_MAX = 50
const RECENT_TRAFFIC_FAILURE_WINDOW_MS = 10 * 60 * 1000
/**
 * 「这一批」的时间宽度。真实流量不像探针那样有明确的轮次，请求是连续到达的，
 * 所以批次只能按时间切：最近 15 秒内的失败算同一批。抖动通常持续几秒到几十秒，
 * 这个窗口足够把「同一时刻跨站一起挂」收进同一批，又不会把半小时前的孤立故障
 * 硬凑成一簇。
 */
const TRAFFIC_BATCH_WINDOW_MS = 15 * 1000

function bufferTraffic(offerId, ok, error, quality, providerId = null, meta = null) {
  if (!offerId) return
  // 可观测性计数：定长环形缓冲，O(1)，内部已吞掉所有异常。
  // 放最前面是因为它和「记不记流量账」无关——网关自己的 bug 也要能看到。
  recordAttempt({
    providerId,
    modelKey: meta?.modelKey || '',
    ok,
    status: meta?.status,
    latencyMs: meta?.latencyMs,
    error,
  })
  const entry = trafficBuffer.get(offerId) || { ok: 0, fail: 0, kinds: {}, quality: { samples: 0, bad: 0 } }
  // 「哪类失败算站点的账」只有一份口径：core/fault/failure.js#trafficDelta。
  // 网关自己的 bug / 本机网络既不计 fail 也不给冷却（见该函数注释与事故记录）。
  const delta = trafficDelta(ok, error)

  // ---- 跨站同簇防护（与探针侧共用 core/fault/failure.js#looksLikeLocalNetworkOutage）
  //
  // 为什么真实流量也需要这一层：2026-11-07 现场，本机链路抖动时秋 145 次
  // ECONNRESET、北辰 48 次、绿萝 42 次在同一分钟内涌进流量账，每条都被记成
  // 「站点故障」。探针侧修好之后，只要真实流量继续这么记，可用率照样被写到 0，
  // 界面照样显示「站点完全不可用」——用户的观感一点没变。
  //
  // 单条请求没法自己判断责任，所以这里的做法是：先把它记进「最近失败」窗口，
  // 再看这一小批（本次刷盘周期内的失败）是不是和别的站同时网络失败。
  // 判成抖动时**不计 fail**（记 localDefects），跟本地缺陷同等待遇。
  if (!ok && delta.fail > 0) {
    const nowMs = Date.now()
    recentTrafficFailures.push({ providerId, error: String(error || ''), ts: nowMs })
    while (
      recentTrafficFailures.length > RECENT_TRAFFIC_FAILURE_MAX ||
      (recentTrafficFailures.length > 0 &&
        nowMs - recentTrafficFailures[0].ts > RECENT_TRAFFIC_FAILURE_WINDOW_MS)
    ) {
      recentTrafficFailures.shift()
    }
    // 这一批 = 最近 15 秒内的失败（含本次）。真实流量是连续到达的，
    // 只能按时间切批次；同簇判定看的是「这一批里跨了几个站」。
    const batch = recentTrafficFailures.filter((r) => nowMs - r.ts <= TRAFFIC_BATCH_WINDOW_MS)
    if (looksLikeLocalNetworkOutage({ failures: batch, peers: recentTrafficFailures, now: nowMs })) {
      delta.fail -= 1
      delta.localDefects += 1
    }
  }

  entry.ok += delta.ok
  entry.fail += delta.fail
  if (delta.localDefects) entry.localDefects = (entry.localDefects || 0) + delta.localDefects
  for (const [kind, count] of Object.entries(delta.kinds)) {
    entry.kinds[kind] = (entry.kinds[kind] || 0) + count
  }
  // 真实响应的质量信号（空回答/计费虚报）：探针之外的第二类完整性证据
  if (quality) {
    entry.quality = entry.quality || { samples: 0, bad: 0 }
    entry.quality.samples += 1
    if (quality.bad) entry.quality.bad += 1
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
      // 我方缺陷计数也要跟着回队，否则一次写盘失败就把它吃掉，
      // 诊断页上的「这单怪网关自己」凭空少一截
      if (entry.localDefects) current.localDefects = (current.localDefects || 0) + entry.localDefects
      for (const [kind, count] of Object.entries(entry.kinds || {})) {
        current.kinds[kind] = (current.kinds[kind] || 0) + count
      }
      if (entry.quality) {
        current.quality = current.quality || { samples: 0, bad: 0 }
        current.quality.samples += entry.quality.samples || 0
        current.quality.bad += entry.quality.bad || 0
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
    if (emptyTimer) {
      clearTimeout(emptyTimer)
      emptyTimer = null
    }
    if (emptyBuffer.length > 0) {
      const batch = emptyBuffer.splice(0, emptyBuffer.length)
      await inv.recordEmptyBatch(batch)
    }
    if (faultTimer) {
      clearTimeout(faultTimer)
      faultTimer = null
    }
    if (faultBuffer.length > 0) {
      const batch = faultBuffer.splice(0, faultBuffer.length)
      // 与 flushFault 同口径：信号 + 故障账一个 mutate，退出前不丢路由侧的剔除状态
      await store.mutate((db) => {
        for (const signal of batch) recordFaultSignal(db, signal)
        for (const signal of batch) {
          if (signal.level && signal.level !== 'notice') applyFaultToFailover(db, signal)
        }
      })
    }
  } catch (error) {
    console.error('[网关] 退出前落盘失败：', error)
  }
}

function openaiError(res, status, message, type = 'invalid_request_error', extra = null) {
  if (res.writableEnded) return
  // 头已经发出去了（流式已提交、吐过字节）就不能再改状态码：writeHead 会抛
  // ERR_HTTP_HEADERS_SENT。以前只判 writableEnded，靠「上游路径恰好都 res.end() 了」
  // 兜住，不是真守住。此时唯一正确的收尾是把连接掐断，让客户端看到中断而不是挂住。
  if (res.headersSent) {
    try {
      res.destroy()
    } catch {
      /* 连接可能已经没了 */
    }
    return
  }
  // extra：结构化补充（例如上游原文 upstream）。放在 error 内、与 message 同级，
  // 客户端不认也无害；认的可以取到「哪个站、什么状态码、原文是什么」。
  const body = JSON.stringify({ error: { message, type, code: status, ...(extra && typeof extra === 'object' ? extra : {}) } })
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(body)
}

/**
 * 「钉住的站点这一单用不了」——只此一处写法，三种情形（站点没这条供给 / 站内供给全部
 * 准入不过 / 钉住的供给被冷却或余额硬踢出链）共用，免得三处文案各长各的。
 *
 * 语义固定：**不回退到别的站**。用户点的是「模型 · 站点」，偷偷换站等于让他以为在
 * 用A站、实际跑的是B站——用量、质感和账单全都对不上，而且没人会想到去查这件事。
 *
 * 503 而不是 400：请求本身没问题，是上游这家此刻不能用，客户端可以原样重试。
 */
function pinUnavailable(res, pinProvider, detail = '') {
  const suffix = detail ? `：${detail}` : ''
  return openaiError(
    res,
    503,
    `被钉住的站点当前不可用（pin_provider=${pinProvider}）${suffix}。` +
      '这一单只走这家，不会自动换到别的站；换站等于让你以为在用这家，实际跑的是别家。' +
      '可选：稍后重试、去面板「智能决策」看这家为什么不能用，或改用裸模型名走智能决策。',
    'pin_unavailable',
  )
}

function authorizeGateway(req, db) {
  const gateway = db.settings.gateway
  if (!Array.isArray(gateway?.keys)) return { ok: false, status: 503, message: '网关尚未初始化' }
  if (!gateway.enabled) return { ok: false, status: 503, message: '网关已在设置中关闭' }
  // 网关 Key 的三种带法：
  //   Authorization: Bearer <key>   —— OpenAI 系客户端、ANTHROPIC_AUTH_TOKEN
  //   x-api-key: <key>              —— Anthropic 官方 SDK / Claude Code 的原生写法
  //   ?key= / ?api_key=             —— 少数只认 query 的老客户端（Gemini 一脉）
  // 以前只认 Bearer，Claude Code 直连过来会被判成「没带 Key」，而提示里写着
  // 「请在 Authorization 头里写 Bearer」，等于把人往错误方向引。
  const header = String(req.headers.authorization || '')
  const bearer = header.replace(/^Bearer\s+/i, '').trim()
  let token = bearer
  if (!token) token = String(req.headers['x-api-key'] || '').trim()
  // Gemini 系客户端（@google/genai 等）用 x-goog-api-key 头；官方 SDK 只认这个
  if (!token) token = String(req.headers['x-goog-api-key'] || '').trim()
  if (!token) {
    try {
      const query = new URL(req.url, 'http://127.0.0.1').searchParams
      token = String(query.get('key') || query.get('api_key') || '').trim()
    } catch {
      token = ''
    }
  }
  // 这些错误都是「客户端 → 网关」这一段的问题，和上游中转站无关。
  // 一定把段位说出来：否则用户看到「API Key 无效」会去中转站那边找，白费半天。
  if (!token) {
    return {
      ok: false,
      status: 401,
      message: '[客户端→网关] 没带 Key：请在 Authorization 头里写 Bearer <网关 Key>，' +
        'Anthropic 系客户端（Claude Code / Anthropic SDK）也可以写在 x-api-key 头里，' +
        'Gemini 系客户端（Gemini SDK / CLI）用 x-goog-api-key 头或 ?key=。' +
        '网关 Key 在 面板 → 网关 里，和中转站的 Key 不是同一个。',
    }
  }
  const keyRecord = gateway.keys.find((k) => k.key === token)
  if (!keyRecord) {
    return {
      ok: false,
      status: 401,
      message: `[客户端→网关] 这个 Key 不是本网关签发的（收到 ${token.slice(0, 12)}…）。` +
        '排查：①是不是还在用另一台机器/旧版本导出的 Key？②面板 → 网关 里那把现在是否已轮换？' +
        '注意这一段和中转站无关，中转站 Key 不用改。',
    }
  }
  if (!keyRecord.enabled) {
    return {
      ok: false,
      status: 403,
      message: `[客户端→网关] Key「${keyRecord.name}」已被禁用。去 面板 → 网关 启用它，或换一把。`,
    }
  }
  return { ok: true, keyRecord }
}

/**
 * 一次上游尝试：发请求、读流、把正文/工具调用写给客户端，但**不收尾**。
 *
 * 收尾为什么留给调用方：空回合守卫要能在「这一轮其实什么都没说」时反悔，而
 * finish_reason / `[DONE]` / response.completed 一旦发给客户端，这一轮就算结束了，
 * 后面补的回答会被当成多余的东西丢掉。所以终端块先扣在手里（terminal），
 * 由 forwardToUpstream 判完再决定发不发。
 *
 * resume=true 表示这是一次「接在前一次后面」的补问：响应头早就发出去了，
 * 所以不再 writeHead，并且这次产生的思考增量必须丢掉（否则客户端会看到
 * 两段一模一样的思考，比空回合更让人看不懂）。
 */
/**
 * 上游不认 reasoning 参数时的剥字段重试（用户口径：「我们不用管上游有没有，
 * 只要保证把下游的请求正确转发出去」——插件侧现在无条件声明 low/medium/high/max，
 * 下游选了就会带 reasoning_effort，而不少中转站/上游根本没过这个字段，直接 400）。
 *
 * 只在 400/422 且错误体提到 reasoning/effort 时才动，且只剥这一项、只重试一次、
 * 复用同一个站点与 Key（绝不因重试换站）。
 */
function looksLikeReasoningRejection(status, text) {
  if (status !== 400 && status !== 422) return false
  const lower = String(text || '').toLowerCase()
  if (!lower) return false
  const mentionsReasoning = /reasoning|effort|thinking/.test(lower)
  if (!mentionsReasoning) return false
  return /unsupported|unknown|unrecognized|invalid|not\s+support|不支持|未知|无效|额外|extra/.test(lower)
}

/** 这个请求体里到底带没带推理字段（没带就别重试，白费一次） */
function hasReasoningField(body) {
  if (!body || typeof body !== 'object') return false
  if (body.reasoning_effort !== undefined) return true
  if (body.reasoning && typeof body.reasoning === 'object' && body.reasoning.effort !== undefined) return true
  return false
}

/** 只剥推理参数，其它一个字段都不动 */
function stripReasoningFields(body) {
  const next = { ...body }
  delete next.reasoning_effort
  if (next.reasoning && typeof next.reasoning === 'object') {
    const rest = { ...next.reasoning }
    delete rest.effort
    if (Object.keys(rest).length === 0) delete next.reasoning
    else next.reasoning = rest
  }
  return next
}

async function reasoningFallbackEnabled() {
  try {
    const db = await store.readDb()
    return !(db.settings && db.settings.reasoningPassthroughFallback === false)
  } catch { return true }
}

async function streamAttempt({
  candidate,
  body,
  res,
  attemptIndex,
  pool = 'paid',
  clientSignal = null,
  protocol = 'chat',
  resume = false,
  // 客户端协议（chat/responses/anthropic）与**上游协议**是两件事：
  // 客户端说 Anthropic 时内部已翻成 Chat，上游仍可能是原生 /messages。
  // upstream 由 core/gateway/upstream-protocol.js#resolveUpstreamProtocol 判定后传进来。
  upstream = null,
  // 组级「迟迟不出字」：见到第一个内容字节之前的最长等待。
  // 0 = 一直等（不做首字超时，退回原来的空闲超时）。
  firstTokenMs = 0,
}) {
  const apiKey = await inv.revealSecret(candidate.credential.id)
  if (!apiKey) return { error: 'Key 解密失败', committed: resume }

  const isResponses = protocol === 'responses'
  const isStream = body.stream === true
  // usage 的「客户端是否要」只对 Chat 有意义：Responses 的 usage 内含在
  // response.completed 事件里，没法单独关掉，也不需要 include 参数
  const clientWantsUsage = Boolean(body.stream_options?.include_usage)

  // 上游协议：clientProtocol 只决定「网关怎么和客户端说话」，这里才是「怎么和上游说话」。
  // 两者相等是常态（chat→chat），但 anthropic 客户端可能打的是只有原生 /messages 的站。
  const upstreamProtocol = upstream && upstream.protocol ? upstream.protocol : 'chat'
  const useNativeAnthropic = upstreamProtocol === 'anthropic'
  // 站只认 /responses，而客户端是 chat/anthropic：请求要翻成 Responses 形状。
  // 客户端本身就是 responses 时不翻（直通，改造前行为不变）。
  const useNativeResponses = upstreamProtocol === 'responses' && protocol !== 'responses'

  const upstreamBody = useNativeAnthropic
    // 原生 /messages：形状完全是 Anthropic 的，不能带 stream_options / max_tokens 这些 Chat 字段
    ? chatToAnthropicRequest(body, { model: candidate.offer.upstreamName })
    : useNativeResponses
      ? chatToResponsesRequest(body, { model: candidate.offer.upstreamName })
      : { ...body, model: candidate.offer.upstreamName }
  // 客户端没要求 usage 时也让它返回——网关自己统计用，转发时再把那个 chunk 滤掉。
  // 原生 Anthropic 不需要这一步：它的 usage 固定在 message_start / message_delta 里。
  if (!useNativeAnthropic && !useNativeResponses && isStream && !isResponses && !clientWantsUsage) {
    upstreamBody.stream_options = { ...(body.stream_options || {}), include_usage: true }
  }

  // 鉴权头：原生 Anthropic 认 x-api-key（真官方 API 只认这个），中转站两种都有人认，
  // 所以两个都带（与 core/probe/protocol-probe.js#authHeaders 同口径，不另发明一套）。
  const upstreamHeaders = useNativeAnthropic
    ? {
        'Content-Type': 'application/json',
        Accept: isStream ? 'text/event-stream' : 'application/json',
        'x-api-key': apiKey,
        Authorization: `Bearer ${apiKey}`,
        'anthropic-version': '2023-06-01',
      }
    : {
        'Content-Type': 'application/json',
        Accept: isStream ? 'text/event-stream' : 'application/json',
        Authorization: `Bearer ${apiKey}`,
      }

  const controller = new AbortController()
  const startedAt = Date.now()
  // 分段计时：own（我们的开销）vs wait（等上游）vs head（首包）vs flow（生成）
  // 用户说「慢」时必须能回答慢在哪，只有一个总耗时数字什么判断都做不了
  const phase = new PhaseTimer()
  phase.mark('dispatch')

  // 超时口径是「空闲」而不是「总时长」：长回答连续有字节就不该被杀掉，
  // 只有连续 STREAM_IDLE_MS 没收到任何东西才当上游卡死。
  let timer = null
  let idleTimedOut = false
  let timerWindowMs = 0
  const armTimer = (ms) => {
    if (timer) clearTimeout(timer)
    timerWindowMs = ms
    timer = setTimeout(() => {
      idleTimedOut = true
      controller.abort()
    }, ms)
  }
  // 首字前：用组级「迟迟不出字」；还没见到内容就用它当上限（比 120s 空闲短）。
  // 见到第一个内容字节后换成原来的空闲超时——长回答不该被首字门槛杀掉。
  let sawFirstContent = false
  const firstTokenWait = Number(firstTokenMs) > 0 ? Number(firstTokenMs) : STREAM_IDLE_MS
  const touch = (ms = STREAM_IDLE_MS) => armTimer(sawFirstContent ? ms : firstTokenWait)
  // 非流式请求从「发出请求」到「拿到完整 JSON」之间**没有任何字节可 touch**：
  // 上游在 resp.json() 里慢慢生成时，计时器一直停在首个窗口上。于是长回答、
  // 大 max_tokens、带 reasoning 的模型只要超过首个窗口（组级默认 60s），
  // 就会在读体阶段被 abort，报成「首字超时」并计入站点失败。
  // 非流式本来就应该按「总时长」判，而不是按首字——首字对它没有意义。
  armTimer(isStream ? firstTokenWait : STREAM_IDLE_MS)

  // 客户端先走了就别再喂上游：否则对面继续生成，白烧额度还占着连接
  const onClientGone = () => {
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

  let upstreamRes
  try {
    upstreamRes = await fetch(
      `${candidate.provider.baseUrl.replace(/\/+$/, '')}${upstreamPathFor(upstreamProtocol)}`,
      {
        method: 'POST',
        headers: upstreamHeaders,
        body: JSON.stringify(upstreamBody),
        signal: controller.signal,
      },
    )
  } catch (error) {
    cleanup()
    // 空闲超时和客户端断开都是 AbortError，但成因完全不同：前者是站卡死（要记账），
    // 后者不是站的错（上层按 clientSignal 排除）。错误文本必须能区分，否则
    // 路由日志里只剩一句 This operation was aborted，排查时看不出所以然
    if (idleTimedOut) {
      // 说真话：文案里的秒数必须和实际用的窗口一致。以前硬写 STREAM_IDLE_MS/1000
      // （120 秒），而实际触发的是 firstTokenWait（组级 60 秒），排查时对不上号。
      return { committed: resume, error: `上游 ${Math.round(timerWindowMs / 1000)} 秒无响应（超时）` }
    }
    // 错误文本里必须带**目标地址**：core/fault/failure.js#isLocalDefect 靠
// 「连接错误码 + 是否连本机(loopback)」判责任层，原来这里只有一句
// 「连接失败：fetch failed」，既没有错误码也没有主机名——连本机中转站失败
// 也就判不出来，会被当成站点故障记进可用率。fetch 的失败原因通常在 error.cause 里。
    const cause = error?.cause?.code || error?.code || error?.message || 'unknown'
    const target = `${candidate.provider.baseUrl.replace(/\/+$/, '')}${upstreamPathFor(upstreamProtocol)}`
    return { committed: resume, error: `连接失败（${cause}）：${target}` }
  }

  // 收到响应头了：wait 段到此结束
  phase.mark('headers')

  if (!upstreamRes.ok) {
    let text = await upstreamRes.text().catch(() => '')
    // 上游不认推理参数（400/422 + 报错提到 reasoning/effort）→ 剥掉重试一次。
    // 只动这一个字段、只重试一次、复用同一站点与 Key（绝不换站）。
    if (hasReasoningField(upstreamBody) && looksLikeReasoningRejection(upstreamRes.status, text)
      && await reasoningFallbackEnabled()) {
      const retryBody = stripReasoningFields(upstreamBody)
      console.log(`[转发] 上游不认 reasoning_effort，已剥掉重试（HTTP ${upstreamRes.status}）`)
      const retryController = new AbortController()
      // 沿用同一个 abort 语义：客户端走了/空闲超时照样能掐断这次重试
      const onRetryAbort = () => { if (!retryController.signal.aborted) retryController.abort() }
      if (controller.signal.aborted) onRetryAbort()
      else controller.signal.addEventListener('abort', onRetryAbort, { once: true })
      try {
        upstreamRes = await fetch(
          `${candidate.provider.baseUrl.replace(/\/+$/, '')}${upstreamPathFor(upstreamProtocol)}`,
          {
            method: 'POST',
            headers: upstreamHeaders,
            body: JSON.stringify(retryBody),
            signal: retryController.signal,
          },
        )
      } catch (error) {
        cleanup()
        const cause = error?.cause?.code || error?.code || error?.message || 'unknown'
        return { committed: resume, error: `连接失败（${cause}）：${candidate.provider.baseUrl}（剥掉 reasoning 后重试）` }
      } finally {
        controller.signal.removeEventListener('abort', onRetryAbort)
      }
      // 重试仍失败：按第二次的原文返回，不吞错
      if (!upstreamRes.ok) {
        const retryText = await upstreamRes.text().catch(() => '')
        cleanup()
        return { committed: resume, error: `HTTP ${upstreamRes.status} ${retryText.slice(0, 500).replace(/\s+/g, ' ')}` }
      }
      phase.mark('headers')
      text = ''
    }
    if (!upstreamRes.ok) {
      cleanup()
      return { committed: resume, error: `HTTP ${upstreamRes.status} ${text.slice(0, 500).replace(/\s+/g, ' ')}` }
    }
  }

  if (!isStream) {
    // 非流式读体：按「每一块数据重置空闲计时」来读，而不是交给 `res.json()`
    // 一次性等到底。
    //
    // 为什么不能直接用 `.json()`：它内部把整个响应体读完才返回，期间我们的计时器
    // 没有任何 touch 点，只能靠初始的那个窗口当**总时长硬限**。于是
    //   · 上游边生成边下发（很多中转站会先发 chunked 的 JSON 前缀），明明有字节在流动，
    //     超过 120 秒仍然被 abort，还报成「首字超时」
    //   · 长推理 / 大 max_tokens 的正常请求被当成站点故障记分
    // 现在是「读完每一块就 touch 一次」：只要有字节持续到达就不杀，真卡死
    // （连续空闲超窗口）才 abort——与流式同一套语义。
    let payload
    try {
      // 非流式的续命点必须把窗口切到 STREAM_IDLE_MS（120s），而不是沿用
      // `touch()` 的首字窗口（组级默认 60s）。差别是实质的：
      // 非流式中转站常常「一字不发地先攒完整回答」，此时首个 120s 是等它开口；
      // 一旦开始下发字节，就不该再用首字门槛卡它——那是「迟迟不出字」的线，
      // 不是「出字出到一半太慢」的线。以前这里传的是通用 touch，第一个 chunk
      // 到达后窗口反而从 120s 缩回 60s，长回答被半途杀掉。
      const text = await readUpstreamText(upstreamRes, {
        touch: () => {
          sawFirstContent = true
          armTimer(STREAM_IDLE_MS)
        },
      })
      cleanup()
      try {
        payload = text.trim() ? JSON.parse(text) : {}
      } catch {
        return { committed: resume, error: '上游返回的不是 JSON' }
      }
    } catch (error) {
      cleanup()
      if (idleTimedOut) {
        return { committed: resume, error: `上游 ${Math.round(timerWindowMs / 1000)} 秒无响应（超时）` }
      }
      // 读体阶段被客户端取消，或连接半途断掉——两种成因分开写，否则日志里
      // 只剩一句 This operation was aborted 看不出所以然
      if (clientSignal?.aborted) return { committed: resume, error: '客户端已断开' }
      return { committed: resume, error: `上游读体中断：${error.message}` }
    }
    // 上游说 Anthropic、内部只认 Chat：这里把 message 形状翻成 chat.completion，
    // 之后 extractNonStream / 空回合守卫 / 工具重建 / 计费一律照旧（它们只认 Chat）。
    // 判定用 looksLikeAnthropicMessage 而不是「只要 useNativeAnthropic 就翻」：
    // 上游可能返回 Anthropic 形状的 error 对象，那种要原样交给下游判失败。
    if (useNativeAnthropic && looksLikeAnthropicMessage(payload)) {
      payload = anthropicMessageToChat(payload, { model: candidate.offer.upstreamName })
    }
    // Responses 上游 → chat 客户端：非流式响应翻成 chat.completion，后面全部照旧
    if (useNativeResponses && looksLikeResponsesOutput(payload)) {
      payload = responsesMessageToChat(payload, { model: candidate.offer.upstreamName })
    }
    // 协议差异收在 wire.js 里：Responses 的 error / status:"failed" /
    // usage 字段改名都在那边处理，这里只消费归一化结果
    const extracted = extractNonStream(protocol, payload)
    if (extracted.error) return { committed: resume, error: extracted.error }
    phase.mark('done')
    const netNonStream = phase.finish()
    return {
      payload,
      net: netNonStream,
      netDiag: diagnosePhases(netNonStream),
      committed: resume,
      usage: extracted.usage || null,
      ttftMs: null,
      realCheck: extracted.realCheck,
      // 非流式由调用方决定要不要落盘（可能要重试）
      needsWrite: !resume,
    }
  }

  const headers = {
    'X-ManageAPI-Provider': encodeURIComponent(candidate.provider.name),
    // 实际服务的上游模型名（自动路由接管时客户端发的是 AutoThink，
    // 真实模型只能从这里和路由日志看）
    'X-ManageAPI-Model': encodeURIComponent(candidate.offer.upstreamName),
    'X-ManageAPI-Attempts': String(attemptIndex + 1),
    'X-ManageAPI-Quality': candidate.quality === null ? 'unknown' : candidate.quality.toFixed(2),
    // 这次到底是免费池、付费池，还是免费池不够用后回落到的付费池——
    // 回落是显式开关（settings.allowPaidFallback），但客户端仍应能看出来
    'X-ManageAPI-Pool': pool || 'paid',
  }

  // 流式同理：上游的 Anthropic SSE 先包成「Chat SSE 字节流」再交给原来的读取循环。
  // 这样终端块判定、工具重建、usage 归集、客户端侧翻译全都不用改一行。
  // 必须锚定在 streamAttempt 的这处（`let committed = resume` 紧随其后），
  // 别改到 readUpstreamText 那个独立函数里——那里拿不到 useNativeAnthropic。
  const upstreamStream = useNativeAnthropic
    ? anthropicUpstreamToChatStream(upstreamRes.body, { model: candidate.offer.upstreamName })
    : useNativeResponses
      ? responsesUpstreamToChatStream(upstreamRes.body, { model: candidate.offer.upstreamName })
      : upstreamRes.body
  const reader = upstreamStream.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let committed = resume
  let ttftMs = null
  // 这一次尝试的「流级失败原因」。
  //
  // 为什么不能只靠 catch 分支置它：上游把错误写在流里（`data: {"error":...}` /
  // `response.failed` / 坏帧）然后**正常关掉连接**，全程不会抛异常。以前这种
  // 情况在 committed 之后被原样转发、返回一个干净的 outcome —— 网关记成功、
  // 客户端却拿到了报错，诊断页里一片空白（2026-10-29 的真实现场）。
  // 现在只要这一轮被判定为「交付不完整」，就必须在 outcome 里留下痕迹。
  let streamError = null
  // 质量信号与 usage 都交给检查器累积：两种协议的增量事件形状差得太远，
  // 在这里分叉写两套变量只会让后面每个字段都要判断一次协议
  const inspector = createStreamInspector(protocol, { clientWantsUsage })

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
    // 首个内容字节到达：head 段到此结束
    phase.mark('firstByte')
  }

  // 提交前攒下的生命周期事件（Responses 的 response.created 等）。
  // 它们在 commit 时按原顺序补发，但在此之前不影响「能否换站」的判断
  const heldChunks = []
  // 终端块（finish_reason / [DONE] / response.completed）先扣住，见函数头注释
  const terminal = []

  const push = async (chunk) => {
    // 客户端已经断开时 res.write 会静默失败，drain 也不会再来——直接抛，让上层收尾
    if (res.destroyed || res.writableEnded) throw new Error('客户端已断开')
    if (!res.write(chunk)) await once(res, 'drain')
  }

  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      // 收到第一个字节就算「已经开口了」：从这里起改用空闲超时。
      // 注意判的是「任何字节」而不是「正文」——思考/工具调用的帧也该算开口，
      // 否则一个先思考 90 秒的模型会被首字门槛误杀。
      sawFirstContent = true
      touch()
      buffer += decoder.decode(value, { stream: true })

      let boundary
      while ((boundary = buffer.indexOf('\n\n')) !== -1) {
        const raw = buffer.slice(0, boundary + 2)
        buffer = buffer.slice(boundary + 2)

        const dataLine = raw.split('\n').find((line) => line.trim().startsWith('data:'))
        const payloadText = dataLine ? dataLine.trim().slice(5).trim() : ''
        // 帧分类收在 wire.js#dataLineKind：解析失败不再一律当心跳放行
        const kind = dataLineKind(payloadText)
        let parsed = null
        if (kind === 'json') parsed = JSON.parse(payloadText)

        // 坏帧：上游把 JSON 写坏了（连接断在半截 / 编码错）。
        // 转发给客户端 = 客户端的 JSON.parse 直接抛，整轮回答作废（现场就是
        // 「malformed server-sent event JSON」）。所以它一律算流级失败：
        //   - 还没提交 → 静默换站（客户端无感）
        //   - 已提交   → 停下来如实收尾，并把原因记进 outcome
        if (kind === 'malformed') {
          streamError = malformedFrameError(payloadText)
          await reader.cancel().catch(() => {})
          if (!committed) {
            cleanup()
            return { committed: false, error: streamError, terminal }
          }
          // 剩下的残渣不能再往客户端倒：这一轮已经定为失败了
          buffer = ''
          break
        }

        const inspected = inspector.inspect(parsed)

        // 失败要在 commit 之前拦下：Responses 的 response.failed 是 200 流里的
        // 事件，Chat 的错误可能只是一个顶层 error 字段。两种都归到这里，
        // 才能保住「未提交就能静默换站」这个核心能力
        if (inspected.error) {
          // 已提交之后的错误帧：客户端必须要知道这一轮完了（吞掉它客户端会一直
          // 等下去），所以原样转给它；但网关不能把这单记成成功——它没交付完。
          if (committed) {
            streamError = inspected.error
            if (!res.destroyed && !res.writableEnded) {
              try {
                res.write(raw)
              } catch {
                /* 客户端已经走了，交给上层按 client-abort 排除 */
              }
            }
            await reader.cancel().catch(() => {})
            buffer = ''
            break
          }
          await reader.cancel().catch(() => {})
          cleanup()
          return { committed: false, error: inspected.error, terminal }
        }
        if (inspected.drop) continue

        // 终端块扣在手里：这一轮是不是空的，要等流结束才判得出来
        if (isTerminalChunk(protocol, parsed, payloadText)) {
          terminal.push(raw)
          continue
        }

        // 生命周期事件（response.created / in_progress）先攒着不发给客户端。
        //
        // 为什么要攒：Responses 的第一个事件永远是纯生命周期事件，没有任何
        // 正文。如果见到它就 commit，而真正的失败（response.failed）恰恰是
        // 第二个事件，那错误就会变成「已提交的流」直接透传——换站能力静默失效。
        // 攒起来既不丢事件（commit 时按原顺序补发），又拖到「真有内容」才关窗。
        if (!committed && inspected.hold) {
          heldChunks.push(raw)
          continue
        }

        // 补问时丢掉思考增量：第一次尝试的思考已经流给客户端了，再来一遍是重复
        const forwarded = resume ? rewriteAppendedChunk(protocol, raw, parsed) : raw
        if (forwarded === null) continue

        commit()
        if (heldChunks.length > 0) {
          const held = heldChunks.join('')
          heldChunks.length = 0
          await push(held)
        }
        await push(forwarded)
      }

      // 非标准上游可能不用 \n\n 分隔，攒太多就整块放行
      if (buffer.length > 8192) {
        commit()
        await push(buffer)
        buffer = ''
      }
    }

    // 流结束了，但 buffer 里还剩下没被 \n\n 收尾的东西：
    //   - 心跳/纯文本尾巴 → 照旧放行
    //   - 半截 JSON 帧     → 上游死在帧中间（现场那次 malformed JSON 就是这种）。
    //     以前这块被整块 push 给客户端，等于把坏数据当正常交付，现在扣下并记失败。
    if (buffer) {
      const dataLine = buffer.split('\n').find((line) => line.trim().startsWith('data:'))
      const payloadText = dataLine ? dataLine.trim().slice(5).trim() : ''
      if (dataLineKind(payloadText) === 'malformed') {
        streamError = truncatedFrameError(payloadText)
        buffer = ''
      } else {
        commit()
        if (heldChunks.length > 0) {
          const held = heldChunks.join('')
          heldChunks.length = 0
          await push(held)
        }
        await push(buffer)
        buffer = ''
      }
    }

    cleanup()
    phase.mark('done')
    const { usage, contentChars, textChars, reasoningChars, hasToolCalls, finishReason, textTail, webSearchUsed } = inspector.state
    const net = phase.finish()
    return {
      committed,
      firstTokenSent: sawFirstContent,
      usage: usage || null,
      ttftMs,
      net,
      netDiag: diagnosePhases(net),
      terminal,
      // 只有「已提交且没交付完」才带 streamError；未提交的失败走上面的 error 分支
      streamError: streamError || null,
      realCheck: {
        contentChars,
        textChars,
        reasoningChars,
        textTail,
        hasToolCalls,
        finishReason,
        promptTokens: usage?.prompt_tokens ?? null,
        webSearchUsed: Boolean(webSearchUsed),
      },
    }
  } catch (error) {
    await reader.cancel().catch(() => {})
    cleanup()
    const { usage, contentChars, textChars, reasoningChars, hasToolCalls, finishReason, textTail, webSearchUsed } = inspector.state
    // 客户端自己取消的请求不是站的错，也不是断流。
    //
    // 这里**保留原始错误文本**，只用 clientAbort 这个标记区分——因为
    // core/fault/fault-triage.js#classifyOutcome 是「信号 + 文本」双证据判定的：
    // 只看信号的话，「站方卡死超时之后客户端恰好也取消」会被算成客户端走了。
    // 判定完之后由调用方决定要不要把文本写进决策日志（客户端取消不写，
    // 免得它进错误指纹账本，把站方账本染上用户自己的中断）。
    const clientGone = Boolean(clientSignal?.aborted)
    const reason = idleTimedOut
      ? `上游流中断（${STREAM_IDLE_MS / 1000} 秒无数据）`
      : error.message
    phase.mark('done')
    const net = phase.finish()
    return {
      committed,
      firstTokenSent: sawFirstContent,
      usage: usage || null,
      ttftMs,
      net,
      netDiag: diagnosePhases(net),
      terminal,
      clientAbort: clientGone,
      streamError: reason,
      realCheck: {
        contentChars,
        textChars,
        reasoningChars,
        textTail,
        hasToolCalls,
        finishReason,
        promptTokens: usage?.prompt_tokens ?? null,
        webSearchUsed: Boolean(webSearchUsed),
      },
    }
  }
}

/**
 * 补问成本估算要的「这家站、这个模型有多快」。
 *
 * 首字用探针/流量测出来的 ttftMs（评分里就有）；生成速度用最近 7 天的真实
 * 用量（usage.json 里按「总耗时 − 首字」算出的 tok/s，见 core/ledger/usage.js）。
 * 两个都拿不到就返回 null，由 estimateRetryCost 用兜底值——宁可估慢一点。
 */
async function speedFor(candidate) {
  const ttftMs = Number(candidate?.ttftMs) || null
  let tps = null
  try {
    const summary = await usageSummary({ days: 7 })
    const row = summary?.byProvider?.[candidate.provider.id]
    if (row && Number(row.avgTps) > 0) tps = Number(row.avgTps)
  } catch {
    /* 用量文件读不出来就按兜底速度估，不影响主流程 */
  }
  return { ttftMs, tps }
}

/**
 * 把请求转给某个候选站，并在「空回合」时按档位自动补问一次。
 *
 * 空回合守卫的完整链路：
 *   1. 一次尝试没吐出任何正文和工具调用（或中途断流且还没吐出东西）
 *   2. 按这一轮的思考量 + 该站实测速度，估算「再问一遍要多久」
 *   3. 越贵补得越少（RETRY_TIERS）；同一个站 5 分钟内已经空过 2 次就不再问它
 *   4. mode='same' 就同站再问；mode='switch' 就换一家最像的（价格、速度最近）
 *   5. 每次空回合都落一条记录，界面上能看到「发生过、怎么处置的」
 *
 * 所有判断都收在 core/gateway/empty-guard.js，这里只负责按计划执行。
 *
 * retryPolicy 是新加的整单预算：暂态错误先在同一条供给上重试两次，再交回
 * 上层换站；确定修不好的错误（Key 无效 / 分组没这个模型）直接换站。
 * 它和空回合守卫的补问完全分开——空回合可能是「模型没说错但没答」，且已经
 * 有按耗时分档的计划；这里只管明确的 error。首字/正文一旦提交，本函数只
 * 收尾，绝不重发或切站。
 */
async function forwardToUpstream({
  candidate,
  body,
  res,
  attemptIndex,
  pool = 'paid',
  clientSignal = null,
  protocol = 'chat',
  hooks = null,
  // 本单生效的路由目标（组级首字超时等）。它由 handleChatCompletions 算出来，
  // 必须显式传进来：这个函数是模块级的，拿不到那里的局部变量——2026-11-03 线上
  // 就是漏传导致每次转发都抛 ReferenceError（routeTarget is not defined），
  // 表现为「全部供给 1ms 内失败、502」，而站点后台一切正常。
  routeTarget = null,
  // 网关 settings：上游协议判定要读 settings.upstreamProtocols（学习表）。
  // 显式传入而不是从模块作用域偷：这个函数是模块级的，拿不到 handleChatCompletions 的局部 db。
  settings = null,
  // 整单重试预算，由 handleChatCompletions 持有；每站重试都从这里扣。
  retryPolicy = null,
}) {
  const requestHasTools = Array.isArray(body?.tools) && body.tools.length > 0
  let current = candidate
  let resume = false
  let tries = 0
  let retriedSameOffer = false
  let retriesUsed = 0

  // 保底：不论走哪条分支，最后都要把收尾块发出去（否则客户端会一直等）
  const finish = (outcome) => {
    if (outcome.terminal?.length && !res.writableEnded) {
      for (const raw of outcome.terminal) {
        try {
          res.write(raw)
        } catch {
          break
        }
      }
    }
    if (!res.writableEnded) res.end()
    return outcome
  }

  while (true) {
    tries += 1
    const attemptStarted = Date.now()
    // 实时活动：这一轮要打谁（路由图据此点亮线路）
    pushActivity({
      phase: 'attempt',
      attempt: attemptIndex + 1,
      tries,
      model: current.offer.upstreamName || current.offer.modelKey,
      provider: current.provider.name,
      providerId: current.provider.id,
      offerId: current.offer.id,
      pool: pool || 'paid',
    })
    // 每条候选单独判定上游协议：同一次请求里，A 供给可能走 /chat/completions、
    // B 供给可能走原生 /messages（取决于各自的 station/分组支持什么）。
    const upstream = resolveUpstreamProtocol(current, settings, { clientProtocol: protocol })
    const outcome = await streamAttempt({
      candidate: current,
      body,
      res,
      attemptIndex,
      pool,
      clientSignal,
      protocol,
      upstream,
      resume,
      // 组级「迟迟不出字」；没有组时用全局默认 60s（与 Magpie 一致）
      firstTokenMs: routeTarget?.firstTokenMs || 60_000,
    })
    // 实时活动：这一轮的结果（成功 / 失败原因）
    pushActivity({
      phase: outcome.error ? 'fail' : 'ok',
      attempt: attemptIndex + 1,
      tries,
      model: current.offer.upstreamName || current.offer.modelKey,
      provider: current.provider.name,
      providerId: current.provider.id,
      offerId: current.offer.id,
      ms: Date.now() - attemptStarted,
      committed: Boolean(outcome.committed),
      error: outcome.error ? String(outcome.error).slice(0, 160) : null,
    })

    // 连接层/HTTP 层失败：不 commit 的先按失败类型决定同站重试还是换站；
    // 已 commit 的只能收尾（首字/正文已给客户端，重发会输出两段）。
    if (outcome.error) {
      const action = gatewayFailureAction(classifyFailure(outcome.error), {
        committed: outcome.committed,
        firstTokenSent: outcome.firstTokenSent === true,
      })
      if (action !== 'keep' && !res.writableEnded) {
        const retryable = action === 'retry-then-switch'
        // 每条供给最多额外 2 次；整单共享预算（默认 5 次），不能每站都吃满。
        if (retryable && retriesUsed < 2 && retryPolicy && retryPolicy.consume() > 0) {
          retriesUsed += 1
          retriedSameOffer = true
          await new Promise((resolve) => setTimeout(resolve, 250))
          continue
        }
        // 确定失败（Key 无效 / 分组没模型）直接交回；暂态达到上限后也交给上层
        // 换下一家同模型候选，所有重试都在错误交回客户端之前完成。
        return { ...outcome, retriedSameOffer }
      }
      // 不发客户端、不记上层失败：本地补充重试（reasoning 字段剥除、协议学习）
      // 仍按原来的流程处理。
      // 自动学习：Anthropic 系模型走 chat 打不通时，记下「这条路该换原生 /messages」，
      // 下次同一供给直接走对的路。只在失败形态确实像「站不认这条路」时记——
      // 429 限流 / 401 鉴权换协议也没用，记下来反而会把正常站带偏（见 shouldLearnNativeAnthropic）。
      //
      // 一定要 await 落盘：这条学习结果就是下一次请求的行为依据，
      // fire-and-forget 会在「连试两次」的场景里丢掉第一次的结论。
      if (settings && shouldLearnNativeAnthropic({
        model: current.offer.upstreamName || current.offer.modelKey,
        protocol: upstream && upstream.protocol ? upstream.protocol : 'chat',
        error: outcome.error,
      })) {
        try {
          await store.mutate((db) => {
            learnUpstreamProtocol(db, {
              providerId: current.provider.id,
              group: current.offer.group || current.credential?.group,
              model: current.offer.upstreamName || current.offer.modelKey,
              mode: 'anthropic',
              note: `自动学习：走 /chat/completions 失败（${String(outcome.error).slice(0, 80)}），下次改走原生 /messages`,
            })
          })
        } catch { /* 学习失败不影响本次请求的失败结论 */ }
      }
      // 上面「先重试再切」分支处理过的错误已经 return，不会被重复记账。
      return finish(outcome)
    }

    // 非流式：内容已经完整拿到，直接落盘（重试只在流式里做——非流式一次就
    // 拿到全部内容，判空后重发的成本比流式高得多，而且这种病是流式专属）
    if (outcome.needsWrite) {
      res.writeHead(200, {
        'Content-Type': 'application/json; charset=utf-8',
        'X-ManageAPI-Provider': encodeURIComponent(current.provider.name),
        'X-ManageAPI-Model': encodeURIComponent(current.offer.upstreamName),
        'X-ManageAPI-Attempts': String(attemptIndex + 1),
        'X-ManageAPI-Pool': pool || 'paid',
      })
      res.end(JSON.stringify(outcome.payload))
      if (hooks?.onEmpty && judgeEmptyTurn({ ...outcome.realCheck, requestHasTools }).empty) {
        hooks.onEmpty({
          candidate: current,
          facts: { ...outcome.realCheck, requestHasTools },
          action: 'off',
          attempts: tries,
          wastedMs: Date.now() - attemptStarted,
          usage: outcome.usage,
        })
      }
      // 已经 writeHead + end 了，这一单就算交付给客户端了。
      // 不标 committed 的话外层会把「成功」当失败、继续推进下一个候选，
      // 第二个候选写头时抛 Cannot write headers，客户端却早就拿到了正文——
      // 结果就是路由日志记整单失败、供给被记假失败、还白打一整条候选链。
      return { ...outcome, needsWrite: false, committed: true }
    }

    // 这次到底有没有真的吐出东西（正文 / 工具调用）。只有「什么都没吐」才允许补问：
    // 已经说了一半再重来会让客户端读到两段重复的话
    const facts = { ...outcome.realCheck, requestHasTools }
    const forwardedContent = (outcome.realCheck?.textChars || 0) > 0 || Boolean(outcome.realCheck?.hasToolCalls)
    const verdict = judgeEmptyTurn(facts)
    const broken = Boolean(outcome.streamError)

    // 先试「本地重建」：上游只是把工具调用标记漏进了正文/思考，那玩意儿就在
    // 我们手里，自己拼回去就行——零延迟、零成本，比再问模型一遍好得多。
    //
    // 触发条件只看三件事：带了 tools、上游没回 tool_calls、文本里认得出标记。
    // **不看正文空不空**——标记漏进正文时正文当然不空，那时更需要重建；
    // 「正文必须为空」是补问的限制（怕话说到一半重来），重建不适用，
    // 它是把收尾换成 tool_calls，而不是往已有内容后面追加
    if (requestHasTools && !outcome.realCheck?.hasToolCalls) {
      const allowedToolNames = (Array.isArray(body?.tools) ? body.tools : [])
        .map((tool) => tool?.function?.name || tool?.name)
        .filter(Boolean)
      const repair = repairToolCalls(outcome.realCheck?.textTail || '', { allowedToolNames })
      if (repair.calls.length > 0) {
        // Responses 的收尾事件要带上补齐后的 output，从扣住的终端块里取原文
        let terminalEvent = null
        if (protocol === 'responses') {
          for (const raw of outcome.terminal || []) {
            const line = raw.split(/\r?\n/).find((l) => l.trim().startsWith('data:'))
            if (!line) continue
            try {
              const parsed = JSON.parse(line.trim().slice(5).trim())
              if (parsed?.type === 'response.completed') terminalEvent = parsed
            } catch {
              /* 不是 JSON 就算了，下面会自己造一个最小的收尾 */
            }
          }
        }
        const chunks = buildRepairChunks(protocol, repair.calls, { terminal: terminalEvent })
        if (chunks.length > 0) {
          // 扣住的终端块作废：它说的是 stop，我们要发的是 tool_calls
          outcome.terminal = []
          if (!res.writableEnded) {
            for (const chunk of chunks) {
              try {
                res.write(chunk)
              } catch {
                break
              }
            }
          }
          hooks?.onRepaired?.({
            candidate: current,
            facts,
            format: repair.format,
            calls: repair.calls,
            attempts: tries,
            wastedMs: Date.now() - attemptStarted,
            usage: outcome.usage,
          })
          const repaired = {
            ...outcome,
            committed: true,
            terminal: [],
            realCheck: { ...outcome.realCheck, hasToolCalls: true },
          }
          if (!res.writableEnded) res.end()
          return repaired
        }
      }
      // 认出了标记但解析不了：记一笔，让用户知道「这种方言还不支持」，
      // 然后照常走补问——不猜、不瞎拼
      if (repair.sawMarker) {
        hooks?.onRepairFailed?.({
          candidate: current,
          facts,
          rejected: repair.rejected,
          attempts: tries,
        })
      }
    }


    // 补问之后拿到内容了：告诉调用方「刚才那些空回合已经救回来了」
    if ((forwardedContent || (tries > 1 && !verdict.empty)) && tries > 1) {
      hooks?.onRecovered?.({ by: current.provider.name, candidate: current })
    }

    // 正常结束（有内容，或本来就不是空回合）：收尾
    if (!verdict.empty || forwardedContent) {
      if (broken) {
        // 断流但已经吐过正文：无从补救，只能如实收尾并让上层记一次失败
        return finish({ ...outcome, streamError: outcome.streamError })
      }
      return finish(outcome)
    }

    // ---- 到这里：这一轮等于什么都没说（断流也算，只要还没吐过东西）----

    const plan = hooks?.plan
      ? await hooks.plan({ facts, candidate: current, attemptStarted, tries, broken })
      : { retries: 0, waitMs: 0, reason: 'disabled' }

    const canRetry = plan.retries > 0 && tries <= plan.retries && !clientSignal?.aborted
    const nextCandidate = canRetry && hooks?.pickFallback ? hooks.pickFallback(current) : null

    // 不补问（守卫关着 / 这活太贵 / 没别家可换）：如实收尾并记账
    if (!canRetry || (plan.reason !== 'same' && !nextCandidate)) {
      if (!outcome.committed) {
        // 一个字节都没发出去：交回上层走普通的「换站」流程，客户端看不到这次废调用
        return {
          ...outcome,
          emptyTurn: true,
          error: broken
            ? `空回合：${outcome.streamError}，且没有正文与工具调用`
            : '空回合：上游没有返回正文，也没有工具调用',
        }
      }
      hooks?.onEmpty?.({
        candidate: current,
        facts,
        action: plan.retries > 0 && !nextCandidate ? 'no-retry' : plan.reason === 'disabled' ? 'off' : 'gave-up',
        attempts: tries,
        wastedMs: Date.now() - attemptStarted,
        usage: outcome.usage,
      })
      return finish(outcome)
    }

    // ---- 补问 ----
    const target = plan.reason === 'same' ? current : nextCandidate
    hooks?.onEmpty?.({
      candidate: current,
      facts,
      action: plan.reason === 'same' ? 'retry-same' : 'retry-switch',
      attempts: tries,
      wastedMs: Date.now() - attemptStarted,
      usage: outcome.usage,
      retryTo: target?.provider?.name || '',
      plan,
    })
    // 换站才建改道账：同站补问是「临时问一句」，不改路由
    if (plan.reason === 'switch' && hooks?.onDetour) {
      hooks.onDetour({ from: current, to: target, plan })
    }
    current = target || current
    // 流已经提交过，第二次就是「接着往后写」——思考要过滤，收尾沿用上一次的位置
    resume = Boolean(outcome.committed)
    // 上一次扣着的收尾块作废（这一轮还没结束）
    if (plan.waitMs > 0) {
      // 补问也要有上限：太慢的站不能无限等，见 RETRY_TIERS 的 waitMs
      setTimeout(() => {
        if (!res.writableEnded) {
          try {
            res.end()
          } catch {
            /* 已经断了 */
          }
        }
      }, plan.waitMs).unref?.()
    }
  }
}
/**
 * 故障研判 + 上报（网关请求结束后异步跑，绝不阻塞用户）。
 *
 * 三道门：
 *   1. assessRequestImpact —— 用户到底受没受影响（无感的不许上报）
 *   2. shouldEscalate     —— 降质要攒够次数、且冷却期内不重复
 *   3. reportFault         —— 推给自动路由，失败只记账不抛错
 *
 * 和空回合守卫的关系（两边不重复干活）：
 *   空回合守卫负责「这一轮空了，能不能自己救回来」（本地重建 / 补问 / 改道）；
 *   救回来了它只落 notice，不进路由视野（见 core/fault/fault-signal.js 的规矩）。
 *   本函数只处理「守卫没教回来 / 本来就不是空回合」的其余失败：断流、全候选失败。
 *   也就是：能救的它救，救不了的才轮到上报自动路由。
 */
async function handleFaultSignals({
  offerId = null,
  modelKey = null,
  attemptCount = 1,
  outcome = 'ok',
  deliveredChars = 0,
  degradation = null,
  streamError = null,
  failures = [],
  localDefect = null,
} = {}) {
  const impact = assessRequestImpact({
    outcome,
    attempts: attemptCount,
    deliveredChars,
    degradation,
    localDefect,
    failures,
  })

  // 客户端自己断开的：既不算故障，也不能当作「无感截流」白白吞掉——
  // 用户会看到「断流」字样却不知道是谁掐的。记一条 status='ignored' 的账，
  // 措辞就是人话：客户端主动断开请求，不予处理。
  //
  // 这里必须做聚合：客户端取消是家常便饭（agent 到点取消、用户按 Esc），
  // 每次都新写一条会把事件账刷满，真正值得看的故障反而被挤出去。
  // 同一供给 10 分钟内只留一条，后面的只加 hits。
  if (outcome === OUTCOME.CLIENT_ABORTED) {
    const explained = explainStreamError(streamError, { clientAborted: true })
    await faultReporter
      .recordFaultEvent(
        {
          offerId,
          modelKey,
          kind: 'client-aborted',
          impact: IMPACT.NONE,
          impactReason: explained.reason,
          status: 'ignored',
          message: '客户端主动断开请求，不予处理',
          detail: `${explained.reason}：${explained.detail}`,
          todo: explained.todo,
          attempts: attemptCount,
          deliveredChars,
        },
        { dedupeMs: CLIENT_ABORT_EVENT_DEDUPE_MS },
      )
      .catch(() => {})
    return
  }

  // 我方缺陷（网关自身 bug / 本机网络不通）：绝不能当作站点故障去剔除供给。
  // 但也不能静默吞掉——用户看到 502 却查不到任何线索，只能反复试错。
  // 记一笔 status='local' 的账（不是 'absorbed'：界面上「已截流」是善意的，
  // 我方缺陷必须显眼），然后直接返回，不进 shouldEscalate。
  if (impact.local) {
    await faultReporter
      .recordFaultEvent({
        offerId,
        modelKey,
        kind: 'local-defect',
        impact: IMPACT.NONE,
        impactReason: impact.reason,
        status: 'local',
        message: impact.reason,
        detail: impact.detail,
        todo: impact.todo,
        mixed: Boolean(impact.mixed),
        attempts: attemptCount,
        deliveredChars,
      })
      .catch(() => {})
    return
  }

  // 用户完全无感且没换过站：什么都不记（不然每单都写库）
  if (impact.impact === IMPACT.NONE && attemptCount <= 1) return

  // 站方断流要说清「谁掐的」（空闲超时 / 连接被断），别只甩一句「断流」——
  // 用户看到结论时得能知道后续该查什么
  const explained = outcome === OUTCOME.STREAM_BROKEN ? explainStreamError(streamError) : null

  try {
    const db = await store.readDb()
    const history = (db.faultEvents || [])
      .filter((e) => e.offerId === offerId && e.impact && e.status !== 'sent')
      .slice(-20)

    const { escalate, reason } = shouldEscalate({
      impact,
      history,
      alreadyReported: faultReporter.recentlyReported(db.faultEvents || [], {
        offerId,
        modelKey,
        kind: faultKindOf(impact),
      }),
    })

    if (!escalate) {
      // 截流/未达门槛：只记一笔（诊断页能看到「截了多少次、为什么没报」）
      await faultReporter.recordFaultEvent({
        offerId,
        modelKey,
        kind: faultKindOf(impact),
        impact: impact.impact,
        impactReason: impact.reason,
        status: 'absorbed',
        detail: `${reason}${explained ? ` · ${explained.reason}：${explained.detail}` : ''}${streamError ? ` · ${String(streamError).slice(0, 80)}` : ''}`,
        todo: explained?.todo || null,
        attempts: attemptCount,
        deliveredChars,
      })
      return
    }

    await faultReporter.reportFault({
      offerId,
      modelKey,
      kind: faultKindOf(impact),
      message: `${explained ? `${explained.reason}——` : ''}${impact.reason || '故障'}：${impact.detail || ''}${reason ? `（${reason}）` : ''}`.slice(0, 200),
      holdMinutes: holdMinutesFor(impact),
      impact,
    })
  } catch {
    // 故障处理链自身出错绝不能影响用户请求——静默吞掉（事件账里无记录）
  }
}

/**
 * 网关请求的展示元信息：端点、客户端 IP、推理强度。
 * 只用于账本/明细展示，不参与路由、计费与鉴权。
 */
function reasoningEffortOf(body) {
  const raw = body?.reasoning_effort ?? body?.reasoning?.effort ?? body?.thinking?.effort
  if (typeof raw === 'string' && raw.trim()) return raw.trim().toLowerCase()
  const budget = Number(body?.thinking?.budget_tokens)
  if (Number.isFinite(budget) && budget > 0) return budget >= 8000 ? 'high' : budget >= 2000 ? 'medium' : 'low'
  return null
}

function gatewayRequestMeta(req, body) {
  let endpoint = ''
  try {
    endpoint = new URL(String(req?.url || ''), 'http://local').pathname
  } catch {
    endpoint = String(req?.url || '').split('?')[0]
  }
  const forwarded = String(req?.headers?.['x-forwarded-for'] || '').split(',')[0].trim()
  const clientIp = (forwarded || req?.socket?.remoteAddress || '').replace(/^::ffff:/, '')
  return { endpoint: endpoint || null, clientIp: clientIp || null, reasoningEffort: reasoningEffortOf(body) }
}

/** Gemini 形状的错误响应（Google SDK 认 error.status 枚举名，不能给 OpenAI 形状）。 */
function geminiError(res, status, message) {
  return json(res, status, geminiErrorPayload(status, message))
}

/**
 * Gemini 原生协议纯透传。
 *
 * 链路：客户端（Gemini SDK / Gemini CLI）说 /v1beta/models/{model}:generateContent
 * → 网关鉴权 + 选站（与 chat 入口同一套路由/评分/准入/兜底阶梯）
 * → 原样把请求体发给「上游协议 = gemini」的候选站（只把路径里的模型名换成上游真实名）
 * → 把上游响应字节原样写回客户端；只旁路解析 usageMetadata 用于记账。
 *
 * 不做任何方言翻译：请求体一字不改、响应一字不改。上游是 Chat 的站这里跳过
 * （若以后要做 Gemini ↔ Chat 翻译，是另一条转换链路，不在这个函数里）。
 */
async function handleGeminiPassthrough(req, res, db, keyRecord, { isFreeEntry = false, route, url }) {
  const { model: requestedModel, action, stream } = route
  const altSse = Boolean(url && url.searchParams.get('alt') === 'sse')
  const rawBuf = await readRawBody(req, { maxBytes: MAX_GATEWAY_BODY })
  let body = null
  try {
    body = JSON.parse(rawBuf.toString('utf8'))
  } catch {
    body = null
  }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return geminiError(res, 400, '请求体必须是 JSON 对象')
  }
  if (action === 'countTokens') {
    // 本地估：不花上游 Token；响应形状 { totalTokens }
    return json(res, 200, { totalTokens: estimateGeminiTokens(body) })
  }
  if (!Array.isArray(body.contents) || body.contents.length === 0) {
    return geminiError(res, 400, 'contents 必须是非空数组')
  }

  const webSearchDeclared = searchDeclaredInRequest('gemini', body)
  const visionRequested = requestHasImage(body)
  const longRequest = isLongRequest(rawBuf.length)
  const streamRequested = Boolean(stream)
  const parsed = resolvePool({ pathname: '', model: requestedModel })
  const isFree = isFreeEntry || parsed.isFree
  const model = parsed.model
  if (keyRecord?.monthlyTokenLimit) {
    const used = await tokensUsedByKey(keyRecord.id, localMonthStart())
    if (used >= keyRecord.monthlyTokenLimit) {
      return geminiError(res, 429, 'Key「' + keyRecord.name + '」本月已用 ' + used + ' token，达到上限 ' + keyRecord.monthlyTokenLimit)
    }
  }

  const benchmarks = await bench.readBenchmarks()
  const scores = scoresFor(db)
  const split = splitOffers(inv.routeableOffers(db), benchmarks)
  if (inv.gatewayKeyManualActive(keyRecord)) {
    const allowedOffers = isFree
      ? []
      : inv.gatewayOffersForKey(
          split.paid,
          keyRecord.modelAccess,
          pricing.rankByModel(split.paid, db.settings, benchmarks).ranked.map((group) => group.modelKey),
          db.settings.modelAliases,
        )
    const allowedModels = new Set(listPublicModels({ offers: allowedOffers, scores, settings: db.settings }).map((m) => m.id))
    if (!allowedModels.has(inv.modelIdentityKey(requestedModel, db.settings.modelAliases))) {
      return geminiError(res, 403, 'Key「' + keyRecord.name + '」未开放模型 ' + requestedModel)
    }
  }

  // 钉住站点（x-manageapi-pin-provider 头，与 chat 入口同语义）：只走这一家，不回退
  const headerPin = String(req.headers['x-manageapi-pin-provider'] || '').trim()
  if (headerPin && !/^[A-Za-z0-9_-]{1,64}$/.test(headerPin)) {
    return geminiError(res, 400, 'x-manageapi-pin-provider 不合法：' + headerPin.slice(0, 40))
  }
  if (headerPin && !(db.providers || []).some((p) => p && String(p.id) === headerPin)) {
    return geminiError(res, 400, 'x-manageapi-pin-provider 指向的站点不存在：' + headerPin)
  }

  const routeTarget = isFree
    ? null
    : routingTargetOf(db.settings.routeGroups, normalizeAutoRoute(db.settings.autoRoute), db.settings)
  const manualOrder = inv.manualOrderOf(db, model)
  const isFaulted = faultMatcher(db.failover)
  ensureDetours(db)
  const detours = activeDetours(db)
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
      isFaulted,
      detours,
    })

  let pool = isFree ? 'free' : 'paid'
  let candidates
  if (isFree) {
    const freeRows = rankFreePool({
      offers: split.free,
      scores,
      benchmarks,
      depletedProviderIds: new Set(db.providers.filter(inv.balanceDepleted).map((p) => p.id)),
      crossPane: db.settings.freeCrossPane || 'remaining',
    })
    candidates = pick(freeRows.filter((row) => !row.gate).map((row) => row.offer))
    if (candidates.length === 0) return geminiError(res, 402, '免费池里的 ' + model + ' 现在没有可用供给')
  } else {
    candidates = pick(split.paid)
    if (candidates.length === 0) {
      return geminiError(res, 404, '[网关→中转站] 网关里没有可用的 ' + model + '（不是你的客户端 Key 有问题）')
    }
  }
  const allCandidates = candidates
  const maxOut = Number(body?.generationConfig?.maxOutputTokens ?? body?.generation_config?.max_output_tokens) || null
  const routeCtx = buildRoutingContext(db, { maxTokens: maxOut })
  const orderRank =
    Array.isArray(manualOrder) && manualOrder.length > 0
      ? new Map(manualOrder.map((id, index) => [String(id), index]))
      : null
  const pinnedOfferId = inv.pinnedOfferIdOf(db, model)
  const decision = decideRoute(candidates, routeCtx, {
    tried: new Set(),
    maxPerTier: 4,
    orderRank,
    decisionMode: routeTarget?.decisionMode || db.settings.decisionMode,
    pinnedOfferId,
  })
  candidates = decision.chain
  if (candidates.length === 0) {
    const failure = admissionFailure(allCandidates, { model, maxTtftMs: Number(db.settings.maxTtftMs) || 0 })
    return geminiError(res, failure.status || 503, failure.message || failure.detail || '没有可用供给')
  }
  candidates = applyPinnedChoice(candidates, pinnedOfferId).candidates
  candidates = applyLockFailover(candidates, {
    mode: db.settings?.lockFailover,
    pinnedOfferId,
    routeGroups: db.settings?.routeGroups,
    autoRoute: db.settings?.autoRoute,
    settings: db.settings,
  }).chain
  if (headerPin) {
    candidates = candidates.filter((c) => c && c.provider && String(c.provider.id) === headerPin)
    if (candidates.length === 0) return geminiError(res, 503, '钉住的站点 ' + headerPin + ' 没有可用供给')
  }
  // 纯透传只接受上游协议为 gemini 的候选；显式/学习标成 chat/anthropic/responses 的跳过
  const eligible = []
  for (const candidate of candidates) {
    const upstream = resolveUpstreamProtocol(candidate, db.settings, { clientProtocol: 'gemini' })
    if (upstream.protocol === 'gemini') eligible.push(candidate)
  }
  if (eligible.length === 0) {
    return geminiError(
      res,
      400,
      '模型 ' + model + ' 的候选供给上游协议都不是 gemini（纯透传只支持 Gemini 上游；上游是 OpenAI Chat 的站暂不翻译）',
    )
  }

  const requestMeta = gatewayRequestMeta(req, body)
  pushActivity({
    phase: 'recv',
    client: keyRecord?.name || 'unknown',
    keyId: keyRecord?.id || null,
    model: requestedModel,
    pool,
    stream: Boolean(stream),
    protocol: 'gemini',
  })
  if (res.__maTrack) {
    res.__maTrack.update({
      phase: 'dispatching',
      providerId: eligible[0]?.provider?.id ?? null,
      providerName: eligible[0]?.provider?.name ?? null,
      group: eligible[0]?.offer?.group ?? null,
      model,
      stream: Boolean(stream),
    })
  }

  const clientAbort = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) clientAbort.abort()
  })
  const started = Date.now()
  const failures = []
  let lastError = ''

  for (let index = 0; index < eligible.length; index += 1) {
    const candidate = eligible[index]
    if (clientAbort.signal.aborted) return
    const offer = candidate.offer
    const provider = candidate.provider
    const upstreamModel = offer.upstreamName || offer.modelKey
    const offerId = offer.id
    const attemptStarted = Date.now()
    pushActivity({
      phase: 'attempt',
      attempt: index + 1,
      tries: index + 1,
      model: upstreamModel,
      provider: provider.name,
      providerId: provider.id,
      offerId,
      pool,
    })
    const apiKey = await inv.revealSecret(candidate.credential.id)
    if (!apiKey) {
      const msg = 'Key 解密失败'
      failures.push({ offerId, provider: provider.name, error: msg })
      lastError = msg
      bufferTraffic(offerId, false, msg, null, provider.id, { modelKey: offer.modelKey, latencyMs: 0 })
      continue
    }
    const targetUrl = geminiUpstreamUrl(provider.baseUrl, upstreamModel, action, { altSse })
    const controller = new AbortController()
    const onClientAbort = () => {
      if (!controller.signal.aborted) controller.abort()
    }
    if (clientAbort.signal.aborted) onClientAbort()
    else clientAbort.signal.addEventListener('abort', onClientAbort, { once: true })
    let idleTimer = null
    let timedOut = false
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, STREAM_IDLE_MS)
      idleTimer.unref?.()
    }
    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = null
      clientAbort.signal.removeEventListener('abort', onClientAbort)
    }
    armIdle()
    let upstreamRes = null
    try {
      upstreamRes = await fetch(targetUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: stream && altSse ? 'text/event-stream' : 'application/json',
          'x-goog-api-key': apiKey,
          Authorization: 'Bearer ' + apiKey,
        },
        body: rawBuf,
        signal: controller.signal,
      })
    } catch (error) {
      cleanup()
      const cause = error?.cause?.code || error?.code || error?.message || 'unknown'
      const msg = timedOut
        ? '上游 ' + Math.round(STREAM_IDLE_MS / 1000) + ' 秒无响应（超时）'
        : '连接失败（' + cause + '）：' + targetUrl
      failures.push({ offerId, provider: provider.name, error: msg })
      lastError = msg
      bufferTraffic(offerId, false, msg, null, provider.id, { modelKey: offer.modelKey, latencyMs: Date.now() - attemptStarted })
      pushActivity({ phase: 'fail', attempt: index + 1, tries: index + 1, provider: provider.name, providerId: provider.id, offerId, pool, error: msg })
      continue
    }
    if (!upstreamRes.ok) {
      const errText = await upstreamRes.text().catch(() => '')
      cleanup()
      const msg = 'HTTP ' + upstreamRes.status + ' ' + errText.slice(0, 500)
      failures.push({ offerId, provider: provider.name, error: msg })
      lastError = msg
      bufferTraffic(offerId, false, msg, null, provider.id, { modelKey: offer.modelKey, latencyMs: Date.now() - attemptStarted })
      pushActivity({ phase: 'fail', attempt: index + 1, tries: index + 1, provider: provider.name, providerId: provider.id, offerId, pool, error: msg })
      continue
    }
    // 上游 2xx：从这里开始提交给客户端；流式之后出错只能收尾，不能再换站
    const upstreamType = upstreamRes.headers.get('content-type')
    res.writeHead(200, {
      'Content-Type': upstreamType || (stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8'),
      'Cache-Control': 'no-cache',
      'X-ManageAPI-Provider': encodeURIComponent(provider.name),
      'X-ManageAPI-Model': encodeURIComponent(upstreamModel),
      'X-ManageAPI-Attempts': String(index + 1),
      'X-ManageAPI-Pool': pool,
    })
    const collector = createGeminiUsageCollector()
    let streamError = null
    let firstByteAt = null
    try {
      if (stream && upstreamRes.body) {
        const reader = upstreamRes.body.getReader()
        const decoder = new TextDecoder()
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          armIdle()
          if (firstByteAt === null) firstByteAt = Date.now()
          if (value && value.length) {
            const chunk = Buffer.from(value)
            res.write(chunk)
            collector.feed(decoder.decode(chunk, { stream: true }))
          }
        }
        collector.feed(decoder.decode())
      } else {
        const buf = Buffer.from(await upstreamRes.arrayBuffer())
        if (firstByteAt === null) firstByteAt = Date.now()
        collector.feed(buf.toString('utf8'))
        res.end(buf)
      }
    } catch (error) {
      streamError = timedOut ? '上游流中断：空闲超时' : '上游流中断：' + (error?.message || String(error))
    } finally {
      cleanup()
    }
    if (!res.writableEnded) res.end()
    const latencyMs = Date.now() - started
    const ttftMs = firstByteAt ? firstByteAt - started : null
    const chatUsage = geminiUsageToChat(collector.finish())
    const numbers = usageNumbers(chatUsage)
    const webSearch = collector.searchUsed()
    const clientAborted = clientAbort.signal.aborted
    const outcome = clientAborted ? OUTCOME.CLIENT_ABORTED : streamError ? OUTCOME.STREAM_BROKEN : OUTCOME.OK
    const capabilityFlags =
      outcome === OUTCOME.OK
        ? {
            toolCalls: collector.toolsUsed(),
            thinking: collector.thinkingUsed(),
            vision: visionRequested,
            streamed: streamRequested,
            longContext: longRequest,
          }
        : {}
    queueRouting({
      model,
      pool,
      ...requestMeta,
      keyId: keyRecord?.id ?? null,
      keyName: keyRecord?.name ?? null,
      chosenOfferId: offerId,
      offerId,
      billingMode: offer.priceUnit === 'per_call' ? 'per_call' : 'token',
      chosenProviderId: offer.providerId,
      chosenProviderName: provider.name,
      upstreamModel,
      chosenGroup: offer.group || '',
      lastResort: Boolean(candidate.lastResort),
      attempts: index + 1,
      outcome,
      webSearch,
      webSearchDeclared,
      ...capabilityFlags,
      clientAborted,
      streamError,
      latencyMs,
      ttftMs,
      protocol: 'gemini',
      stream: Boolean(stream),
      usage: chatUsage || null,
      candidates: explain(allCandidates),
      failures,
    })
    await recordUsage({
      keyId: keyRecord?.id ?? '-',
      providerId: offer.providerId,
      group: offer.group || '',
      model: offer.modelKey || upstreamModel,
      inputTokens: numbers?.input,
      outputTokens: numbers?.output,
      cachedTokens: numbers?.cached,
      cacheCreationTokens: numbers?.cacheCreation,
      reasoningTokens: numbers?.reasoning,
      latencyMs,
      ttftMs,
      webSearch,
      webSearchDeclared,
      ...capabilityFlags,
      ok: outcome === OUTCOME.OK ? true : outcome === OUTCOME.CLIENT_ABORTED ? 'client-aborted' : false,
    })
    if (!clientAborted) {
      bufferTraffic(offerId, outcome === OUTCOME.OK, streamError || null, null, provider.id, { modelKey: offer.modelKey, latencyMs })
    }
    pushActivity({
      phase: streamError ? 'fail' : 'ok',
      attempt: index + 1,
      tries: index + 1,
      provider: provider.name,
      providerId: provider.id,
      offerId,
      pool,
      ms: Date.now() - attemptStarted,
      error: streamError || null,
    })
    return
  }

  // 所有可透传候选都失败：合并成一条 Gemini 错误交还给客户端
  pushActivity({ phase: 'fail', model, error: lastError || '全部候选失败' })
  const detail = failures.map((f) => f.provider + ': ' + f.error).join('；') || lastError
  return geminiError(res, 502, '[网关→中转站] 全部供给失败：' + detail.slice(0, 600))
}

/**
 * Anthropic Messages 原生协议纯透传（客户端 /v1/messages → 上游原生 /messages）。
 *
 * 与 Gemini 透传同一套路：路由/准入/兜底由 handleChatCompletions 先算好，
 * 这里只按候选链依次把原始 Anthropic 请求（只把 model 换成上游真实名）发到
 * 上游 /messages，把响应字节原样写回；旁路解析 usage 记账。
 * handleChatCompletions 已经装过 anthropic 出口 sink——这里置
 * res.__anthropicPassthrough，让 sink 的 writeHead/write/end 直接走原生实现，
 * 不再把返回的 Anthropic 事件翻成 Chat 再翻回来。
 */
async function forwardAnthropicNativePassthrough({
  req, res, db, keyRecord, chain, allCandidates, model, pool, rawAnthropicBody, stream, requestMeta, rawLength = 0,
}) {
  res.__anthropicPassthrough = true
  const webSearchDeclared = searchDeclaredInRequest('anthropic', rawAnthropicBody)
  const visionRequested = requestHasImage(rawAnthropicBody)
  const longRequest = isLongRequest(rawLength || JSON.stringify(rawAnthropicBody || {}).length)
  const streamRequested = Boolean(stream)
  const clientVersion = String(req.headers['anthropic-version'] || '').trim()
  const clientBeta = String(req.headers['anthropic-beta'] || '').trim()
  const clientAbort = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) clientAbort.abort()
  })
  const started = Date.now()
  const failures = []
  let lastError = ''

  for (let index = 0; index < chain.length; index += 1) {
    const candidate = chain[index]
    if (clientAbort.signal.aborted) return
    const offer = candidate.offer
    const provider = candidate.provider
    const upstreamModel = offer.upstreamName || offer.modelKey
    const offerId = offer.id
    const attemptStarted = Date.now()
    pushActivity({
      phase: 'attempt',
      attempt: index + 1,
      tries: index + 1,
      model: upstreamModel,
      provider: provider.name,
      providerId: provider.id,
      offerId,
      pool,
    })
    const apiKey = await inv.revealSecret(candidate.credential.id)
    if (!apiKey) {
      const msg = 'Key 解密失败'
      failures.push({ offerId, provider: provider.name, error: msg })
      lastError = msg
      bufferTraffic(offerId, false, msg, null, provider.id, { modelKey: offer.modelKey, latencyMs: 0 })
      continue
    }
    const targetUrl = String(provider.baseUrl || '').replace(/\/+$/, '') + ANTHROPIC_MESSAGES_PATH
    const bodyText = buildAnthropicUpstreamBody(rawAnthropicBody, upstreamModel)
    const headers = {
      'Content-Type': 'application/json',
      Accept: stream ? 'text/event-stream' : 'application/json',
      'x-api-key': apiKey,
      Authorization: 'Bearer ' + apiKey,
      'anthropic-version': clientVersion || '2023-06-01',
    }
    if (clientBeta) headers['anthropic-beta'] = clientBeta
    const controller = new AbortController()
    const onClientAbort = () => {
      if (!controller.signal.aborted) controller.abort()
    }
    if (clientAbort.signal.aborted) onClientAbort()
    else clientAbort.signal.addEventListener('abort', onClientAbort, { once: true })
    let idleTimer = null
    let timedOut = false
    const armIdle = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = setTimeout(() => {
        timedOut = true
        controller.abort()
      }, STREAM_IDLE_MS)
      idleTimer.unref?.()
    }
    const cleanup = () => {
      if (idleTimer) clearTimeout(idleTimer)
      idleTimer = null
      clientAbort.signal.removeEventListener('abort', onClientAbort)
    }
    armIdle()
    let upstreamRes = null
    try {
      upstreamRes = await fetch(targetUrl, {
        method: 'POST',
        headers,
        body: bodyText,
        signal: controller.signal,
      })
    } catch (error) {
      cleanup()
      const cause = error?.cause?.code || error?.code || error?.message || 'unknown'
      const msg = timedOut
        ? '上游 ' + Math.round(STREAM_IDLE_MS / 1000) + ' 秒无响应（超时）'
        : '连接失败（' + cause + '）：' + targetUrl
      failures.push({ offerId, provider: provider.name, error: msg })
      lastError = msg
      bufferTraffic(offerId, false, msg, null, provider.id, { modelKey: offer.modelKey, latencyMs: Date.now() - attemptStarted })
      pushActivity({ phase: 'fail', attempt: index + 1, tries: index + 1, provider: provider.name, providerId: provider.id, offerId, pool, error: msg })
      continue
    }
    if (!upstreamRes.ok) {
      const errText = await upstreamRes.text().catch(() => '')
      cleanup()
      const msg = 'HTTP ' + upstreamRes.status + ' ' + errText.slice(0, 500)
      failures.push({ offerId, provider: provider.name, error: msg })
      lastError = msg
      bufferTraffic(offerId, false, msg, null, provider.id, { modelKey: offer.modelKey, latencyMs: Date.now() - attemptStarted })
      pushActivity({ phase: 'fail', attempt: index + 1, tries: index + 1, provider: provider.name, providerId: provider.id, offerId, pool, error: msg })
      continue
    }
    const upstreamType = upstreamRes.headers.get('content-type')
    res.writeHead(200, {
      'Content-Type': upstreamType || (stream ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8'),
      'Cache-Control': 'no-cache',
      'X-ManageAPI-Provider': encodeURIComponent(provider.name),
      'X-ManageAPI-Model': encodeURIComponent(upstreamModel),
      'X-ManageAPI-Attempts': String(index + 1),
      'X-ManageAPI-Pool': pool,
    })
    const collector = createAnthropicUsageCollector()
    let streamError = null
    let firstByteAt = null
    try {
      if (stream && upstreamRes.body) {
        const reader = upstreamRes.body.getReader()
        const decoder = new TextDecoder()
        while (true) {
          const { value, done } = await reader.read()
          if (done) break
          armIdle()
          if (firstByteAt === null) firstByteAt = Date.now()
          if (value && value.length) {
            const chunk = Buffer.from(value)
            res.write(chunk)
            collector.feed(decoder.decode(chunk, { stream: true }))
          }
        }
        collector.feed(decoder.decode())
      } else {
        const buf = Buffer.from(await upstreamRes.arrayBuffer())
        if (firstByteAt === null) firstByteAt = Date.now()
        collector.feed(buf.toString('utf8'))
        res.end(buf)
      }
    } catch (error) {
      streamError = timedOut ? '上游流中断：空闲超时' : '上游流中断：' + (error?.message || String(error))
    } finally {
      cleanup()
    }
    if (!res.writableEnded) res.end()
    const latencyMs = Date.now() - started
    const ttftMs = firstByteAt ? firstByteAt - started : null
    const rawUsage = collector.finish()
    const numbers = usageNumbers(rawUsage)
    const webSearch = collector.searchUsed()
    const clientAborted = clientAbort.signal.aborted
    const outcome = clientAborted ? OUTCOME.CLIENT_ABORTED : streamError ? OUTCOME.STREAM_BROKEN : OUTCOME.OK
    const capabilityFlags =
      outcome === OUTCOME.OK
        ? {
            toolCalls: collector.toolsUsed(),
            thinking: collector.thinkingUsed(),
            vision: visionRequested,
            streamed: streamRequested,
            longContext: longRequest,
          }
        : {}
    queueRouting({
      model,
      pool,
      ...requestMeta,
      keyId: keyRecord?.id ?? null,
      keyName: keyRecord?.name ?? null,
      chosenOfferId: offerId,
      offerId,
      billingMode: offer.priceUnit === 'per_call' ? 'per_call' : 'token',
      chosenProviderId: offer.providerId,
      chosenProviderName: provider.name,
      upstreamModel,
      chosenGroup: offer.group || '',
      lastResort: Boolean(candidate.lastResort),
      attempts: index + 1,
      outcome,
      webSearch,
      webSearchDeclared,
      ...capabilityFlags,
      clientAborted,
      streamError,
      latencyMs,
      ttftMs,
      protocol: 'anthropic',
      stream: Boolean(stream),
      usage: rawUsage || null,
      candidates: explain(allCandidates),
      failures,
    })
    await recordUsage({
      keyId: keyRecord?.id ?? '-',
      providerId: offer.providerId,
      group: offer.group || '',
      model: offer.modelKey || upstreamModel,
      inputTokens: numbers?.input,
      outputTokens: numbers?.output,
      cachedTokens: numbers?.cached,
      cacheCreationTokens: numbers?.cacheCreation,
      reasoningTokens: numbers?.reasoning,
      latencyMs,
      ttftMs,
      webSearch,
      webSearchDeclared,
      ...capabilityFlags,
      ok: outcome === OUTCOME.OK ? true : outcome === OUTCOME.CLIENT_ABORTED ? 'client-aborted' : false,
    })
    if (!clientAborted) {
      bufferTraffic(offerId, outcome === OUTCOME.OK, streamError || null, null, provider.id, { modelKey: offer.modelKey, latencyMs })
    }
    pushActivity({
      phase: streamError ? 'fail' : 'ok',
      attempt: index + 1,
      tries: index + 1,
      provider: provider.name,
      providerId: provider.id,
      offerId,
      pool,
      ms: Date.now() - attemptStarted,
      error: streamError || null,
    })
    return
  }

  pushActivity({ phase: 'fail', model, error: lastError || '全部候选失败' })
  const detail = failures.map((f) => f.provider + ': ' + f.error).join('；') || lastError
  res.writeHead(502, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(anthropicErrorBody(502, '[网关→中转站] 全部供给失败：' + detail.slice(0, 600), 'api_error'))
}

async function handleChatCompletions(req, res, db, keyRecord, isFreeEntry = false, protocol = 'chat') {
  // Anthropic 入口：客户端发来的是 /v1/messages 的形状（system 顶层、content 块数组、
  // tool_use/tool_result），而路由、评分、计费、空回合守卫、工具调用本地重建全都只认
  // Chat 形状。所以在这里**一次**翻成 Chat，之后整条链路与 /v1/chat/completions 完全一致。
  //
  // 出口方向由 attachAnthropicSink 接管（就地替换 writeHead/write/end），
  // 见 core/gateway/anthropic-wire.js 头注释：写响应的位置有十几处，逐处加 if 必然漏一处。
  const isAnthropic = protocol === 'anthropic'
  let anthropicSink = null
  if (isAnthropic) {
    // 先把出口装上，再翻译请求：这样连「请求本身不合法」的 400 也是 Anthropic 信封，
    // 客户端（Anthropic SDK）才认得出 error.type，而不是拿一个 OpenAI 形状的报错
    anthropicSink = attachAnthropicSink(res)
  }
  const rawInput = await readBodyWithRaw(req, { maxBytes: MAX_GATEWAY_BODY })
  let body = rawInput.value
  // 原始请求体（翻译前）：Anthropic 原生透传要用它只改 model 就原样发出
  const rawOriginalBody = rawInput.value
  const requestMeta = gatewayRequestMeta(req, body)
  // 联网搜索：请求有没有声明服务端搜索工具（响应是否真执行另算）
  const webSearchDeclared = searchDeclaredInRequest(protocol, rawOriginalBody)
  const visionRequested = requestHasImage(rawOriginalBody)
  const longRequest = isLongRequest(rawInput.raw.length)
  const streamRequested = rawOriginalBody?.stream === true

  // 「模型 × 站点」的模型名后缀：静态配置块里的条目是 `<真实模型名>:<站点短码>`。
  // 那条 provider 由宿主官方路由直连网关、不经过插件，所以**网关自己认后缀**：
  //   - 末尾 `:<slug>` 命中已知 provider.slug → 剥离并按该站钉住（等价 pin 头，绝不换站）
  //   - 冒号前 base 是已知模型、尾巴却不是任何短码 → 400（不许静默当普通名透传）
  //   - 整串本身就是合法上游模型名（冒号属于名字）→ 原样透传
  //   - 头与后缀矛盾 → 400（不猜）；不带后缀 → 与改动前逐字节一致
  //   - 交给上游的 model 必须是剥掉后缀的真实名字，后缀绝不外传
  const headerPin = String(req.headers['x-manageapi-pin-provider'] || '').trim()
  let suffixPin = ''
  const requestedModelName = String(body?.model || '')
  if (requestedModelName.includes(':')) {
    const aliases = db?.settings?.modelAliases
    const identityOf = (name) => inv.modelIdentityKey(name, aliases)
    const isKnownModelName = (name) => {
      const key = identityOf(name)
      const rows = Array.isArray(db?.offers) ? db.offers : []
      return rows.some(
        (o) => o && (String(o.upstreamName) === name || identityOf(o.modelKey || o.upstreamName) === key),
      )
    }
    if (!isKnownModelName(requestedModelName)) {
      const cut = requestedModelName.lastIndexOf(':')
      const base = requestedModelName.slice(0, cut)
      const token = requestedModelName.slice(cut + 1).trim().toLowerCase()
      const knownProviders = Array.isArray(db?.providers) ? db.providers : []
      const slugHit = token ? knownProviders.find((p) => p && inv.providerSlugOf(p) === token) : null
      if (!base) {
        // 空 base：`:qiu` 这种。它是协议层的形状错误，不该落成「网关里没有可用模型」的 404。
        return openaiError(res, 400, `模型名无效：后缀「:${token}」前面缺少真实模型名（model=${requestedModelName}）`, 'invalid_request_error')
      }
      if (slugHit) {
        suffixPin = String(slugHit.id)
        if (headerPin && headerPin !== suffixPin) {
          return openaiError(
            res,
            400,
            `x-manageapi-pin-provider=${headerPin} 与模型名后缀「:${token}」指向的站点 ${suffixPin} 不一致，已拒绝（不猜）`,
            'invalid_request_error',
          )
        }
        body = { ...body, model: base }
      } else if (isKnownModelName(base)) {
        return openaiError(
          res,
          400,
          `模型名后缀「:${token}」对应的站点短码不存在（model=${requestedModelName}）。请用 /v1/models 里 id 给出的后缀；已拒绝静默退化为不钉住`,
          'invalid_request_error',
        )
      } else {
        // 多冒号：`已知模型:已知短码:多余内容` —— 明显是拼错了，给 400 比让上游 404 清楚
        const firstColon = requestedModelName.indexOf(':')
        const head = requestedModelName.slice(0, firstColon)
        const middle = requestedModelName.slice(firstColon + 1, cut).trim().toLowerCase()
        const middleIsSlug = middle && knownProviders.some((p) => p && inv.providerSlugOf(p) === middle)
        if (firstColon > 0 && head && isKnownModelName(head) && middleIsSlug) {
          return openaiError(
            res,
            400,
            `模型名无效：短码「:${middle}」后面还有多余内容（model=${requestedModelName}）`,
            'invalid_request_error',
          )
        }
        // 其余：当作普通的未知模型名原样透传（与改动前一致，不误伤真实模型名）
      }
    }
  }
  if (isAnthropic) {
    const wantsThinking = Boolean(body?.thinking)
    try {
      body = anthropicToChat(body)
    } catch (error) {
      return openaiError(res, 400, error.message || '请求体不符合 Anthropic Messages 协议')
    }
    // 模型名要等解析完才有；inputTokensHint 只用于流式 message_start 里的
    // input_tokens 初值（真值在 message_delta 里由 usage 覆盖）
    anthropicSink.configure({
      model: body.model,
      inputTokensHint: estimateRequestTokens(body),
      emitThinking: wantsThinking,
    })
  }
  // 钉住站点：客户端（DSH 插件 / 静态块模型名后缀）表示这一单只走该站。
  // 后缀已在读 body 时解析成 suffixPin；头优先、后缀次之，两者矛盾已在上面拒掉。
  // 严格语义：钉住之后**绝不回退到别的站**——那会让你以为在用A站，实际跑的是B站。
  const pinProvider = headerPin || suffixPin
  if (pinProvider && !/^[A-Za-z0-9_-]{1,64}$/.test(pinProvider)) {
    return openaiError(res, 400, `x-manageapi-pin-provider 不合法：${pinProvider.slice(0, 40)}`, 'invalid_request_error')
  }
  // 未知 providerId 是**客户端拼错了**，不是站点不可用：回 400，别让它看起来像一次真实的
  // 「钉住的站挂了」——那会把人引去充值/查网络，方向一开始就错。
  if (pinProvider) {
    const known = (db.providers || []).some((p) => p && String(p.id) === pinProvider)
    if (!known) {
      return openaiError(
        res,
        400,
        `x-manageapi-pin-provider 指向的站点不存在：${pinProvider}。请用 /v1/models 里 providerIds 给出的 id，不要自己拼站名`,
        'invalid_request_error',
      )
    }
  }

  // 客户端关闭连接时立刻取消上游请求：否则上游会继续生成，白烧额度还占着连接。
  // res 随请求销毁，监听器跟着回收，不需要手动摘。
  const clientAbort = new AbortController()
  res.on('close', () => {
    if (!res.writableFinished) clientAbort.abort()
  })
  const rawModel = body?.model
  if (!rawModel) return openaiError(res, 400, '请求体缺少 model 字段')
  // 协议级校验：形状不对的请求在**本地**就拒掉，一条上游都不试。
  //
  // 为什么必须在派活之前：网关的候选链是「挨个试，全灭才报错」。一个缺 messages
  // 的请求发进来，每个候选都会因为上游回 400 而失败，最后聚合成一个 502；
  // 更糟的是这些 400 会被记进供给的流量账（见 core/fault/failure.js#trafficDelta 的
  // countsAsOutage 兜底分支），一次客户端笔误就能把若干条正常供给的可用率拉低。
  // 用户的请求写错了，代价不该由站点承担。
  //
  // 校验只认「结构性问题」——字段缺失、类型不对。不猜语义（消息内容长短、
  // 参数取值范围），那些交给上游判断：这里多做一步就可能拒掉上游本来接受的请求。
  const invalid = validateGatewayRequest(body, protocol)
  if (invalid) return openaiError(res, 400, invalid, 'invalid_request_error')
  // 两条路都能进免费池：入口路径（/free/v1）或模型名带 free/ 前缀。
  // 前缀必须在这里判——body 是在这个函数里才读出来的，调用方看不到 model。
  const parsed = resolvePool({ pathname: '', model: rawModel })
  const isFree = isFreeEntry || parsed.isFree
  // 实时活动：一次请求从这里开始。带 stream 标记，路由图据此区分流式/非流式
  const activityStarted = Date.now()
  pushActivity({
    phase: 'recv',
    client: keyRecord?.name || 'unknown',
    keyId: keyRecord?.id || null,
    model: rawModel,
    pool: isFree ? 'free' : 'paid',
    stream: Boolean(body?.stream),
    protocol,
  })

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
  const scores = scoresFor(db)
  // 免费池只在自己的供给里选；付费池永远看不到免费项。
  // 默认两边互不回落（免费用不了就明确报错，别偷偷扣钱），
  // 只有 settings.allowPaidFallback 显式打开时才允许「免费不够用 → 付费顶上」。
  const split = splitOffers(inv.routeableOffers(db), benchmarks)
  if (inv.gatewayKeyManualActive(keyRecord) || inv.gatewayKeyOptionalSmartActive(keyRecord)) {
    const allowedOffers = isFree
      ? []
      : inv.gatewayOffersForSmartKey(
          split.paid,
          keyRecord,
          pricing.rankByModel(split.paid, db.settings, benchmarks).ranked.map((group) => group.modelKey),
          db.settings.modelAliases,
        )
    const allowedModels = new Set(listPublicModels({ offers: allowedOffers, scores, settings: db.settings }).map((m) => m.id))
    if (!allowedModels.has(inv.modelIdentityKey(rawModel, db.settings.modelAliases))) {
      return openaiError(res, 403, `Key「${keyRecord.name}」未开放模型 ${rawModel}`, 'model_not_allowed')
    }
  }

  // ------------------------------------------------------------ 客户端拨开关
  //
  // 模型清单里常驻一个虚拟模型 AutoThink（见 handleProxy 的 /v1/models）：
  //   点 AutoThink → 请求接管：打开自动路由，并立刻按当前档位挑一次
  //   点别的模型 → 不再接管：关掉自动路由，就按这个模型派活
  // 这样在本机换模型不必反复改 Key / 改 base_url（2026-10-29 用户需求）。
  //
  // 三件必须当场决定的事：
  //   1. 清单里真的有同名真供给时，虚拟模型让开——不能把用户的站遮住
  //   2. 关掉接管同时把当前模型钉住（settings.pinnedModelKey）：客户端行为只负责
  //      「拨开关」，不该因为开关一关就丢掉手动排序、把刚点的那行又挪走
  //   3. 免费入口一律不接管：把免费请求偷偷改派到付费模型等于静默扣钱
  const requestedIdentity = inv.modelIdentityKey(rawModel, db.settings?.modelAliases)
  // 「点的是虚拟 AutoThink」 vs 「碰巧有真模型叫这个名字」：后者优先给真供给。
  // 判定只有一份（core/gateway/auto-route.js#autoThinkIntent，网关与测试共用）；
  // isAutoThinkModel 放前面短路，普通模型名不要为了一次名字检查重建整个供给数组
  const wantsAuto =
    !isFree &&
    AUTO_ROUTE_CLIENT_SWITCH &&
    isAutoThinkModel(parsed.model) &&
    autoThinkIntent(parsed.model, [...split.paid, ...split.free]) === 'virtual'
  let clientToggled = null // 这一单顺带把开关拨成了什么（落盘后写进路由日志）
  if (!isFree) {
    const record = normalizeAutoRoute(db.settings.autoRoute)
    if (wantsAuto && !record.enabled) {
      // 热路径拿的是共享缓存对象，不能写——开关也走 mutate，与界面开关同一条路。
      // 切回接管时清掉「客户端钉住的模型」：钉住是关接管时留下的现场，留着没用
      await store.mutate((latest) => {
        enableAutoRoute(latest.settings)
        latest.settings.pinnedModelKey = null
      })
      // 重新读一份：下面的 pickAutoRoute 要用最新记录（enabled / scope），
      // 不能用切换前那份缓存的。scores / split 只依赖探针与供给，不用重算
      db = await store.readDb()
      clientToggled = 'on'
    } else if (!wantsAuto && record.enabled) {
      // 客户端换模型了：不再接管，就按它要的那个派活。
      // 同时钉住这个模型：客户端行为只负责「拨开关」，不该顺带改变派的谁
      await store.mutate((latest) => {
        disableAutoRoute(latest.settings)
        latest.settings.pinnedModelKey = requestedIdentity || null
      })
      db = await store.readDb()
      clientToggled = 'off'
    }
  }

  // 自动路由接管：开关开着且不是免费入口时，无视客户端要的模型，
  // 改派当前决策档位下全场最优的那个（口径与迟滞规则见 core/gateway/auto-route.js）。
  // 免费入口不接管：把免费请求偷偷改派到付费模型等于静默扣钱。
  // 全场连一个能登场的模型都没有时不动（pick 为 null），按原模型走正常报错，
  // admissionFailure 的人话文案比这里现编的准。
  let autoRoutePick = null
  let model = parsed.model
  // 本单生效的路由目标（组级设置：首字超时、全忙冷却、会话保持…）。
  // 免费入口不受组影响（组只管付费池，避免「免费请求被组规则改道」）。
  const routeTarget = isFree
    ? null
    : routingTargetOf(db.settings.routeGroups, normalizeAutoRoute(db.settings.autoRoute), db.settings)
  // 缓存亲和：算这段对话的指纹，并判断这一单是不是「同一个 turn 内的后续」
  // （判据：消息里已经有 assistant/tool 往返 —— 工具结果回传时客户端会带上它们，
  //  用户重新开口时又是一串新的 user 消息开头）。拿不到指纹就不做亲和，
  //  行为与旧版完全一致。
  const conversationKey = isFree
    ? null
    : conversationFingerprint({
        keyId: keyRecord?.id ?? '-',
        messages: Array.isArray(body?.messages) ? body.messages : [],
      })
  const withinTurn = Array.isArray(body?.messages)
    && body.messages.slice(-1)[0]?.role === 'tool'
  if (!isFree && normalizeAutoRoute(db.settings.autoRoute).enabled) {
    // 自动路由正在接真实流量：记活跃，驱动探针轮巡（daemon/autoprobe.js）。
    // 就算这单最终没挑到模型也算了——外部请求进来了就是「开始起作用」
    setAutoProbeActivity()
    // 漂移降级名单也要递给热路径重挑：探针说最优但真实负载已漂移的站不能选回来
    autoRoutePick = pickAutoRoute(db, {
      scores,
      benchmarks,
      driftDemoted: driftDemotedSet(),
      // 缓存亲和：宁可不用最优，也不废掉上游缓存（借鉴 Magpie）
      fingerprint: conversationKey,
      withinTurn,
    })
    if (autoRoutePick) {
      model = autoRoutePick.modelKey
      // 实时活动：自动路由的决策（路由图要显示「为什么派给它」）
      pushActivity({
        phase: 'pick',
        mode: 'auto',
        requested: rawModel,
        picked: autoRoutePick.modelKey,
        provider: autoRoutePick.row?.provider?.name || null,
        offerId: autoRoutePick.row?.offer?.id || null,
        reason: autoRoutePick.reason,
        switched: Boolean(autoRoutePick.switched),
        switchedFrom: autoRoutePick.switched ? autoRoutePick.fromModelKey || null : null,
        basis: autoRoutePick.row ? autoRoutePick.row.speedBasis || null : null,
      })
      // 换了模型才落盘：热路径拿到的是共享缓存对象，不能写；
      // mutate 失败只影响「正在使用」的显示，不能拦住这一单，所以只记日志
      if (autoRoutePick.switched) {
        store
          .mutate((latest) => {
            applyAutoRoutePick(latest.settings, autoRoutePick)
          })
          .catch((error) => console.error('[auto-route] 落盘失败:', error.message))
      }
    }
  }

  // 手动排序键是身份键（合并后一组共用一个键）。自动路由接管后 model 可能已被改派，
  // 所以要在接管之后再取；老数据里可能还存着 normalizeModelKey 时代的键，兜一次
  const manualOrder = inv.manualOrderOf(db, model)
  // 外部监控上报的真实故障：降级不拉黑（探针准入不受影响），但自动路由不把它当最优
  const isFaulted = faultMatcher(db.failover)
  // 临时改道的站：空回合守卫把它挂起了，流量应该已经走别家。
  // 和上面的 isFaulted 是两条独立证据来源（外部上报 vs 本机自己抓到的），
  // 两者都成立时按更严重的处理——这里各传各的，判定在 selectCandidates 里合并
  ensureDetours(db)
  const detours = activeDetours(db)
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
      isFaulted,
      detours,
    })

  // 免费池先过闸门（额度 / 指纹 / 截断 / 过期），过了才交给路由排序。
  // 闸门是硬排除——免费成本恒为 0，不能靠「便宜但烂」的加权把它排下去。
  const freeRows = isFree
    ? rankFreePool({
        offers: split.free,
        scores,
        benchmarks,
        depletedProviderIds: new Set(db.providers.filter(inv.balanceDepleted).map((p) => p.id)),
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
      const available = listPublicModels({ offers: split.free, scores, settings: db.settings }).map((m) => m.id)
      return openaiError(
        res,
        404,
        `免费池里没有 ${model}。免费模型：${available.slice(0, 20).join(', ') || '（无，去「免费」页看看）'}`,
        'model_not_in_free_pool',
      )
    }
  }

  if (candidates.length === 0) {
    const available = listPublicModels({ offers: split.paid, scores, settings: db.settings }).map((m) => m.id)
    // 这一段是「网关 → 中转站」的问题：网关自己的库里没有这个模型的可路由供给。
    // 要先说清「不是客户端 Key 的问题」，否则用户会去改客户端的 Key，越改越乱。
    return openaiError(
      res,
      404,
      `[网关→中转站] 网关里没有可用的 ${model}（不是你的客户端 Key 有问题）。` +
        `网关当前已同步的模型：${available.slice(0, 20).join(', ') || '（一个都没有，先去面板同步模型列表）'}。` +
        '排查：①面板里这个模型的站点是否还有可用 Key/额度？②站点同步是否成功？' +
        '③若你刚删过数据，需要重新同步模型列表。',
      'model_not_found',
    )
  }

  // 准入门禁：慢速 / 可疑 / 不稳定 / 没有可信样本一律不登場。
  // 评分过期和未探测的仍然放行（真实调用本身就是证据），只是排在健康供给之后兜底。
  // 这里必须用 admissionOf 而不是 routable：两套口径分别长会直接导致
  // 「决策页说没有可用供给，网关却偷偷拿最差的去试」
  const allCandidates = candidates
  // 候选链 = 兜底阶梯（见 core/gateway/route-orchestrator.js#decideRoute）。
  //
  // 这一段的语义在 2026-10-31 改过，原因是一次真实故障：
  //   旧逻辑「准入通过 + 只收慢速兜底」在**供给没有探针数据**时会返回空链，
  //   客户端直接收到 400。而本机库 357 个供给里 200 个（56%）没有探针记录 ——
  //   也就是说「一个模型看似有几十条供给，实际一条都不敢用」。
  //   更糟的是探针集体失败时（网络抖动/上游限流），所有供给同时变 no-evidence，
  //   整条链路瞬间全崩、哪个都用不了。
  //
  // 新逻辑：排序回答「谁最好」，阶梯回答「实在没有好的，次好的也行」。
  //   · 准入通过 → 首选
  //   · 慢 / 无证据 / 降级 / 冷却已过 → 按成功率排进阶梯，仍会被尝试
  //   · 只有余额为 0 和本次已试过 → 硬排除（试了必然白等 / 死循环）
  //   · 阶梯空了还有 rescueFromEmpty 强制兜底
  // **只有当「连余额不为 0 的供给都不存在」时才会报错** —— 那是真的没得选。
  // max_tokens 传给编排层：短回答看首字、长回答看吐字，
  // 同一个站在两种场景下的最优顺序可能完全不同（见 core/model/speed-model.js#estimateTotalWait）
  const routeCtx = buildRoutingContext(db, { maxTokens: body?.max_tokens ?? null })
  // 手动顺序（offerId → 名次）传给 decideRoute：拖过的顺序在网关派活时同样是
  // 第一排序键（契约「勾选 > 拖的先后 > 自动排序」，见 core/gateway/route-orchestrator.js）
  const orderRank =
    Array.isArray(manualOrder) && manualOrder.length > 0
      ? new Map(manualOrder.map((id, index) => [String(id), index]))
      : null
  // 人工勾选（决策页点选）的那条供给。
  //
  // 取在这里而不是排在 decideRoute 之后：勾选那条如果是 blocked（真实流量失败率
  // 过高 / 限流冷却），兜底阶梯会把它当硬失败踢出链，之后的 applyPinnedChoice
  // 就找不到它、静默回退到自动排序的第一名——页面写「当前选 007」、网关派 0055
  // 的现场就是这么来的（2026-11-12）。把勾选交给 decideRoute，它保证勾选在链首。
  //
  // 查找口径与页面共用 inv.pinnedOfferIdOf（身份键 → 存储键 → 原样键），
  // 这里以前自己拼一份，和页面那份迟早漂移。
  const pinnedOfferId = inv.pinnedOfferIdOf(db, model)
  // 决策侧重显式传：路由组配了自己的算法档就用组里的，否则用全局设置。
  // 组的档位在 routingTargetOf 里已经是归一化过的（缺失时是 null）。
  const decision = decideRoute(candidates, routeCtx, {
    tried: new Set(),
    maxPerTier: 4,
    orderRank,
    decisionMode: routeTarget?.decisionMode || db.settings.decisionMode,
    pinnedOfferId,
  })
  // 活跃请求面板：决策出来了就能告诉界面「这一单准备派给谁」。
  // 之后每次重试由调用方继续 update；请求结束由 res.on('close') 自动摘除。
  const firstTry = decision.chain?.[0] || null
  if (res.__maTrack) {
    res.__maTrack.update({
      phase: 'dispatching',
      providerId: firstTry?.offer?.providerId ?? null,
      providerName: firstTry?.provider?.name ?? null,
      group: firstTry?.offer?.group ?? null,
      model,
      // body 此刻已解析完，stream 标志取真实值（注册时还没读 body，只能是 null）
      stream: body?.stream === true,
    })
  }
  if (decision.chain.length === 0) {
    // 钉住站点时，报错必须点名「是这一家不能用」，而不是笼统的「没有可用供给」——
    // 后者会让人以为整组都挂了，跑去别处找原因。语义仍是**不回退**：这一单就失败。
    if (pinProvider) {
      const pinnedRows = candidates.filter((c) => c && c.provider && String(c.provider.id) === pinProvider)
      const detail = pinnedRows.length
        ? admissionFailure(pinnedRows, { model, maxTtftMs: Number(db.settings.maxTtftMs) || 0 }).detail
        : '这家没有该模型的可路由供给（未同步 / 被忽略 / 站点已停用）'
      return pinUnavailable(res, pinProvider, detail)
    }
    // 报错文案在 core/gateway/router.js：决策页要能显示同一句话，两处各写一遍必然漂移
    const failure = admissionFailure(candidates, {
      model,
      maxTtftMs: Number(db.settings.maxTtftMs) || 0,
    })
    // 免费池沿用 402：对客户端来说「这个池子空了」和网关权限问题不是一回事
    if (isFree) {
      return openaiError(res, 402, `免费池里的 ${model} 现在都不能用：${failure.detail}`, 'free_pool_exhausted')
    }
    return openaiError(res, failure.status, failure.message, failure.type)
  }
  candidates = decision.chain
  // 实时活动：非接管路径的选路结果。路由图要显示「这一单排了几条、先打谁」
  pushActivity({
    phase: 'pick',
    mode: 'direct',
    requested: rawModel,
    picked: model,
    candidates: candidates.length,
    provider: candidates[0]?.provider?.name || null,
    offerId: candidates[0]?.offer?.id || null,
    reason: 'direct',
    basis: candidates[0]?.speedBasis || null,
  })
  // 人工勾选 > 一切自动排序：decideRoute 已经把勾选那条放在链首（哪怕准入没放行，
  // 见 core/gateway/route-orchestrator.js 的「人工勾选不许被阶梯吃掉」）。这里再调一次
  // applyPinnedChoice 只是幂等的兜底——决策页「当前选」与网关首选吃同一份口径
  // （core/gateway/router.js#applyPinnedChoice），万一上游链路有人先重排过也不会漏。
  candidates = applyPinnedChoice(candidates, pinnedOfferId).candidates
  // 锁定失败后转移：勾选那条已经顶到第一了，这一步决定「它挂了之后还剩谁、按什么排」。
  // 默认档 'none' = 链只剩这一条，失败直接把上游错误交出去，绝不偷偷换站。
  // 没勾选的请求 applied=false，链原样，行为与改动前完全一致。
  const lockFailover = applyLockFailover(candidates, {
    mode: db.settings?.lockFailover,
    pinnedOfferId,
    routeGroups: db.settings?.routeGroups,
    autoRoute: db.settings?.autoRoute,
    settings: db.settings,
  })
  candidates = lockFailover.chain

  // 钉住站点：只保留这一家的供给；一条都没有就报错，**不回退**
  if (pinProvider) {
    const pinned = candidates.filter((c) => c && c.provider && String(c.provider.id) === pinProvider)
    if (pinned.length === 0) {
      const detail = admissionFailure(
        candidates.filter((c) => c && c.offer && String(c.offer.providerId) === pinProvider),
        { model, maxTtftMs: Number(db.settings.maxTtftMs) || 0 },
      ).detail
      return pinUnavailable(res, pinProvider, detail)
    }
    candidates = pinned
  }

  if (lockFailover.applied) {
    // 只在真的改了链的时候记一行：排查「为什么这单没换站」时，
    // 日志里必须能直接看到是哪个档位把它锁住的。
    //
    // 但「勾了 → 生效」是**稳态**：一旦勾选长期有效，每一单都会打一行，内容完全相同。
    // 生产日志实测 2100+ 行这种行（其中同一句重复 1549 次），把探测/采集/报错全冲走。
    // 限流口径：同模型 + 同档位 + 同链长 10 分钟一行；链长变了（勾选失败后转移、
    // 候选增删）说明情况真的变了，会立刻重新打一行。
    if (shouldLogLockApplied(model, lockFailover, candidates.length)) {
      console.log(
        `[锁定转移] ${model} 锁定 ${pinnedOfferId} · 档位 ${lockFailover.mode}` +
          ` · 尝试链 ${candidates.length} 条${lockFailover.scope ? ` · 范围 ${lockFailover.scope}` : ''}` +
          `${lockFailover.metric ? ` · 指标 ${lockFailover.metric}` : ''}`,
      )
    }
  } else if (lockFailover.skipped) {
    // 没勾选是常态（不刷屏），其余跳过原因才是要查的
    if (lockFailover.skipped !== 'no-pin') {
      // 但「勾了却派不到」会**每单**都发生：勾选的供给被忽略 / 站点暂停 / 已删除时，
      // 它根本不在候选里，这条分支就永远命中。真实日志里这么刷了 1665 行，
      // 把有用的行全冲走了。按「模型 + 勾选 id + 原因」限流：同一件事 10 分钟一行。
      if (shouldLogPinSkip(model, pinnedOfferId, lockFailover.skipped)) {
        const state = inv.pinnedOfferStateOf(db, model)
        console.log(
          `[锁定转移] ${model} 未应用（${lockFailover.skipped}）` +
            `${pinnedOfferId ? ` · 勾选 ${pinnedOfferId}` : ''}${state?.text ? ` · ${state.text}` : ''}`,
        )
      }
    }
  }

  // Anthropic 客户端 + 链首供给的上游协议是原生 anthropic（/messages）：
  // 走纯透传（请求体只改 model、响应字节原样回），不再「翻成 Chat 再翻回 Anthropic」。
  // 链首不是 anthropic 上游时保持原来的翻译路径不变；透传分支只尝试链里的
  // anthropic 上游候选（chat 上游需要翻译，不在纯透传里混用）。
  if (protocol === 'anthropic' && rawOriginalBody && typeof rawOriginalBody === 'object') {
    const upstreamProtocolOf = (c) =>
      resolveUpstreamProtocol(c, db.settings, { clientProtocol: 'anthropic' }).protocol
    if (candidates.length > 0 && upstreamProtocolOf(candidates[0]) === 'anthropic') {
      const nativeChain = candidates.filter((c) => upstreamProtocolOf(c) === 'anthropic')
      return forwardAnthropicNativePassthrough({
        req,
        res,
        db,
        keyRecord,
        chain: nativeChain,
        allCandidates,
        model,
        pool,
        rawAnthropicBody: rawOriginalBody,
        stream: rawOriginalBody.stream === true,
        requestMeta,
        rawLength: rawInput.raw.length,
      })
    }
  }

  const started = Date.now()
  const failures = []
  // 请求规模估算（只用于「计费是否明显虚报」的量级判断，不追求精确）
  const requestTokens = estimateRequestTokens(body)
  // 本次请求碰到的空回合（可能多条）：补问成功了要把它们改成「救回来了」，
  // 所以先攒着不立即落盘（见 hooks.onEmpty 与 hooks.onRecovered）
  const pendingEmpties = []

  // ---- 空回合守卫 ----
  // 配置与判定口径全部收在 core/gateway/empty-guard.js：这里只组装三个回调，
  // 回答「这次补问贵不贵」「补问打哪家」「怎么记账」。
  const emptyGuard = normalizeEmptyGuard(db.settings.emptyGuard)
  const recentEmpties = db.emptyTurns || []

  // 失败范围决定下一步还试不试：
  //   provider   这家整体不行 → 跳过这家其余供给
  //   credential 这把 Key 废了 → 跳过同凭证的其余供给（别拿同一把坏钥匙撞第二遍）
  //   request    这一单本身不成立 → 直接原话回 4xx，换多少家都一样
  //   model/transient → 不额外跳过，按原有冷却/退避走
  const skippedProviders = new Set()
  const skippedCredentials = new Set()
  let requestScopedError = null
  // 整单重试预算：暂态错误同站最多额外 2 次，全单最多 5 次尝试。
  // 单位不是「每站 5 次」——那会让客户端在 Claude Code / Codex 自己重试前等太久。
  let retryBudget = 2
  const retryPolicy = {
    consume() {
      if (retryBudget <= 0) return 0
      retryBudget -= 1
      return retryBudget + 1
    },
  }

  /**
   * 一次失败之后，下一跳要不要跳过什么。
   * 口径只有一份（core/fault/failure.js#failureScope），这里只负责执行。
   */
  const noteFailureScope = (message, candidate, { retriedSameOffer = false } = {}) => {
    const failure = classifyFailure(message)
    // Key 无效 / 没权限、分组没这个模型：这两类当场修不好，直接换下一站。
    // 同凭证的其它供给也跳过（同一把坏 Key 换分组仍无效）；不同 Key 的供给照试。
    // 欠费（用户可能立刻充值）与限流（等冷却）保持原处理，不做网关重试也不切站。
    if (failure.kind === 'credential' || failure.kind === 'model-missing') {
      if (candidate?.offer?.credentialId) skippedCredentials.add(candidate.offer.credentialId)
      if (candidate?.provider?.id) skippedProviders.add(candidate.provider.id)
      return
    }
    // 同一条供给的暂态重试已经用完才跳过这家；首次失败仍给同模型下一站机会。
    if (retriedSameOffer && failure.countsAsOutage && candidate?.provider?.id) {
      skippedProviders.add(candidate.provider.id)
      return
    }
    const target = skipTargetOf(failure.scope, candidate)
    if (!target) return
    if (target.request) { requestScopedError = message; return }
    if (target.credentialId) skippedCredentials.add(target.credentialId)
    else if (target.providerId) skippedProviders.add(target.providerId)
  }

  // 空回合守卫踩过的站，也要当成「这一单已经试过」带到后面，不能被普通候选链再试一遍。
  const markGuardFallback = (from, to) => {
    if (!to) return
    if (from?.provider?.id) skippedProviders.add(from.provider.id)
    const at = candidates.indexOf(to)
    if (at > cursor) cursor = at
  }

  // 候选推进改成显式游标：守卫换站补问也要往前走同一根游标，
  // 否则外层循环会把已经试过的站再试一遍
  let cursor = 0

  while (cursor < candidates.length) {
    const index = cursor
    const candidate = candidates[index]
    // 客户端已断开就别再换站：后面的候选会立刻因 aborted 失败，
    // 把「根本没发出去的请求」记成它们的失败，污染可用率评分
    if (clientAbort.signal.aborted) return
    // 熔断优先于失败作用域：这一站在熔断期时，一个请求都不发（连作用域判断都省了）。
    // 作用域管「这一单跳过谁」，熔断管「这段时间这个站整体不参与」。
    if (!circuit.circuitDecision(candidate.provider.id).allowed) {
      cursor += 1
      continue
    }
    // 前面那次失败已经指名「这家不行」或「这把钥匙不行」：别再撞同一处
    if (skippedProviders.has(candidate.provider.id)) { cursor += 1; continue }
    if (candidate.offer.credentialId && skippedCredentials.has(candidate.offer.credentialId)) { cursor += 1; continue }
    const attemptStarted = Date.now()
    try {
      const result = await forwardToUpstream({
        candidate,
        body,
        res,
        attemptIndex: index,
        pool,
        clientSignal: clientAbort.signal,
        protocol,
        routeTarget,
        settings: db.settings,
        retryPolicy,
        hooks: {
          // 估算这次补问要多久 → 查档位 → 越贵补得越少（RETRY_TIERS）
          plan: async ({ facts, candidate: current }) => {
            if (!emptyGuard.enabled) return { retries: 0, waitMs: 0, reason: 'disabled' }
            const speed = await speedFor(current)
            const cost = estimateRetryCost({
              reasoningChars: facts.reasoningChars,
              textChars: facts.textChars,
              ttftMs: speed.ttftMs,
              tps: speed.tps,
            })
            // 这个站空回复是否已经多到「严重影响生产效率」：看累计空耗时长，不看次数。
            // 大上下文里一次白等可能就是一分钟（还要再补问一遍），轻请求空十次也
            // 不疼——按时间算才能両边都对（门槛见 empty-guard.js 的 EMPTY_DETOUR_*）。
            // 没到门槛就继续本地补全/同站补问，只在决策页标「空回复」给人看。
            // 用户显式选了「换一家」模式不受此限——那是他自己的取舍
            const wastedMs = emptyWastedMs(recentEmpties, {
              providerId: current.provider.id,
              model,
              windowMs: EMPTY_DETOUR_WINDOW_MS,
            })
            const stale = wastedMs >= EMPTY_DETOUR_WASTED_MS
            const base = planEmptyRetry({ estimatedMs: cost.estimatedMs, staleProvider: stale })
            // 用户选了「换一家」，或者这站已经连着空——都换成换站模式
            const reason = emptyGuard.mode === 'switch' || stale ? 'switch' : 'same'
            return { ...base, reason, retries: Math.max(reason === 'switch' ? 1 : 0, base.retries), estimatedMs: cost.estimatedMs }
          },
          // 换一家：在已经过了准入的候选里，挑价格与速度最接近的（见 empty-guard）
          pickFallback: (current) => {
            const closest = pickClosestCandidate(candidates, {
              offerId: current.offer.id,
              priceUsd: current.priceUsd,
              ttftMs: current.ttftMs,
            })
            if (!closest) return null
            markGuardFallback(current, closest)
            return closest
          },
          // 每次空回合都落一条：不管救回来没有，用户都要能回头看
          onEmpty: (info) => {
            const event = buildEmptyEvent({
              model,
              protocol,
              stream: body.stream === true,
              facts: info.facts,
              providerId: info.candidate.provider.id,
              providerName: info.candidate.provider.name,
              offerId: info.candidate.offer.id,
              group: info.candidate.offer.group || '',
              action: info.action,
              recovered: false,
              attempts: info.attempts,
              wastedMs: info.wastedMs,
              usage: info.usage,
            })
            // 还在尝试补问的先挂着：成功后要标「救回来了」
            if (info.action === 'retry-same' || info.action === 'retry-switch') {
              pendingEmpties.push(event)
              return
            }
            queueEmptyEvent(event)
            // 只有「真的没救回来」才升级成故障信号：
            //   off       守卫关着 → 客户端确实断了一轮，算 degraded
            //   gave-up   补问也空 → degraded
            //   no-retry  没别家可换 → degraded
            //   retry-*   还在试，等 onRecovered 定性，这里不发
            if (info.action === 'off' || info.action === 'gave-up' || info.action === 'no-retry') {
              noteEmptyHit({
                providerId: info.candidate.provider.id,
                modelKey: inv.normalizeModelKey(model),
              })
              reportEmptyFault({
                candidate: info.candidate,
                model,
                recovered: false,
                hadFallback: info.action !== 'no-retry',
                detail: { action: info.action },
              })
            }
          },
          // 本地重建成功：不用问模型，标记就在我们手里。记一条 action=repaired
          onRepaired: (info) => {
            queueEmptyEvent(
              buildEmptyEvent({
                model,
                protocol,
                stream: body.stream === true,
                facts: info.facts,
                providerId: info.candidate.provider.id,
                providerName: info.candidate.provider.name,
                offerId: info.candidate.offer.id,
                group: info.candidate.offer.group || '',
                action: 'repaired-local',
                recovered: true,
                recoveredBy: `${info.format}（本地解析）`,
                attempts: info.attempts,
                wastedMs: info.wastedMs,
                usage: info.usage,
              }),
            )
            noteEmptyHit({ providerId: info.candidate.provider.id, modelKey: inv.normalizeModelKey(model) })
            reportEmptyFault({
              candidate: info.candidate,
              model,
              recovered: true,
              detail: { action: 'repaired-local', format: info.format },
            })
          },
          // 认出了标记但解析不了：记一笔「这种方言还不支持」，然后走补问
          onRepairFailed: (info) => {
            queueEmptyEvent(
              buildEmptyEvent({
                model,
                protocol,
                stream: body.stream === true,
                facts: info.facts,
                providerId: info.candidate.provider.id,
                providerName: info.candidate.provider.name,
                offerId: info.candidate.offer.id,
                group: info.candidate.offer.group || '',
                action: 'repair-failed',
                recovered: false,
                recoveredBy: '',
                attempts: info.attempts,
                note: info.rejected || 'unknown-format',
              }),
            )
          },
          // 补问成功：把刚才那几条挂着的标成已救回，再落盘
          onRecovered: ({ by, candidate: recoveredFrom }) => {
            if (recoveredFrom) {
              noteEmptyHit({
                providerId: recoveredFrom.provider.id,
                modelKey: inv.normalizeModelKey(model),
              })
              reportEmptyFault({
                candidate: recoveredFrom,
                model,
                recovered: true,
                detail: { action: 'retry', recoveredBy: by || '' },
              })
            }
            for (const event of pendingEmpties.splice(0, pendingEmpties.length)) {
              event.recovered = true
              event.recoveredBy = by || ''
              queueEmptyEvent(event)
            }
          },
          // 换站成功才建改道账：之后 20 分钟内流量先走别家，后台自动复检原站
          onDetour: ({ from, to }) => {
            if (!to) return
            void inv
              .recordEmptyDetour({
                modelKey: inv.normalizeModelKey(model),
                model,
                offerId: from.offer.id,
                providerId: from.provider.id,
                providerName: from.provider.name,
                group: from.offer.group || '',
                replacedByOfferId: to.offer.id,
                replacedByProviderId: to.provider.id,
                replacedByProviderName: to.provider.name,
                reason: 'empty-turn',
                recheckMs: DETOUR_RECHECK_MS,
              })
              .catch(() => {})
          },
        },
      })
      if (result.committed) {
        const latencyMs = Date.now() - started
        // 这次到底是「站方断流」还是「客户端自己走了」：口径只在 fault-triage 算一次。
        // 客户端信号已 abort + 错误文本是取消瀑布 → 算客户端；否则算站方断流。
        // 不分开的话，客户端每超时一次就凭空给站方添一次断流（真实库 13 条里 8 条如此）
        const outcome = classifyOutcome({
          streamError: result.streamError,
          clientAborted: Boolean(result.clientAbort) || clientAbort.signal.aborted,
        })
        // 客户端自己取消的 token 照计（钱真花了），但不算供给的坏账
        const clientAborted = outcome === OUTCOME.CLIENT_ABORTED
        const webSearch = Boolean(result.realCheck?.webSearchUsed)
        const capabilityFlags =
          outcome === OUTCOME.OK
            ? {
                toolCalls: Boolean(result.realCheck?.hasToolCalls),
                thinking: Number(result.realCheck?.reasoningChars) > 0,
                vision: visionRequested,
                streamed: streamRequested,
                longContext: longRequest,
              }
            : {}
        if (clientAborted) {
          // 速度样本不吃取消：被掐掉的请求 ttft/latency 不是这家站的真实速度
          const numbers = usageNumbers(result.usage)
          queueRouting({
            model,
            pool,
    ...requestMeta,
            autoRoute: autoRoutePick ? { reason: autoRoutePick.reason } : null,
            keyId: keyRecord?.id ?? null,
            keyName: keyRecord?.name ?? null,
            chosenOfferId: candidate.offer.id,
            offerId: candidate.offer.id,
            billingMode: candidate.offer.priceUnit === 'per_call' ? 'per_call' : 'token',
            chosenProviderId: candidate.offer.providerId,
            chosenProviderName: candidate.provider.name,
            upstreamModel: candidate.offer.upstreamName,
            chosenGroup: candidate.offer.group || '',
            lastResort: Boolean(candidate.lastResort),
            attempts: index + 1,
            outcome,
            webSearch,
            webSearchDeclared,
            ...capabilityFlags,
            clientAborted: true,
            streamError: null,
            latencyMs,
            ttftMs: result.ttftMs ?? null,
            // 耗时细分：own（网关自身）/ wait（等上游）/ head（首包）/ flow（生成）
            // 让「为什么慢」这个问题能定位到具体一段，而不是只有一个总耗时
            net: result.net ?? null,
            netDiag: result.netDiag || '',
            protocol,
            stream: body.stream === true,
            usage: result.usage || null,
            candidates: explain(allCandidates),
            failures,
          })
          await recordUsage({
            keyId: keyRecord?.id ?? '-',
            providerId: candidate.offer.providerId,
            group: candidate.offer.group || '',
            model: candidate.offer.modelKey || candidate.offer.upstreamName,
            inputTokens: numbers?.input,
            outputTokens: numbers?.output,
            cachedTokens: numbers?.cached,
            cacheCreationTokens: numbers?.cacheCreation,
            reasoningTokens: numbers?.reasoning,
            latencyMs,
            ttftMs: result.ttftMs,
            webSearch,
            webSearchDeclared,
            ...capabilityFlags,
            // 客户端自己关掉的请求：没拿到完整结果，但这不是站的错。
            // usage 账上不能标成功（那是自欺），也不会进可用率；
            // 同样不能标 false（那会进 errors，把用户的 Esc 算成站点故障）
            ok: 'client-aborted',
          })
          // 故障事件账：记一条 status='ignored'（聚合用），绝不上报自动路由
          void handleFaultSignals({
            offerId: candidate.offer.id,
            modelKey: candidate.offer.modelKey || null,
            attemptCount: index + 1,
            outcome,
            deliveredChars: result.realCheck?.textChars || 0,
            streamError: result.streamError || null,
          })
          return
        }
        // 真实价速比样本：首字 + 原始 usage 顺路进快窗口（成本换算在监视器 tick 里做，
        // 热路径只 push，见 daemon/drift-watcher.js）
        setDriftSample(candidate.offer.id, { ttftMs: result.ttftMs, latencyMs, usage: result.usage })
        // 上游 usage → 网关口径（净值 / 缓存读 / 缓存写 / 思考）：只在 wire.js 算一次，
        // 记账、决策日志、详细用量页全部吃这一份，否则三处各写一份取值顺序必然漂移
        const numbers = usageNumbers(result.usage)
        queueRouting({
          model,
          pool,
    ...requestMeta,
          // 接管标记：路由日志里能看出这一单是被自动路由改派的，
          // 而不是客户端真的点名了这个模型；clientToggled 记下客户端这一单
          // 顺带把开关拨成了什么（on/off），排查「谁把我的自动路由关了」时用
          autoRoute: autoRoutePick
            ? { reason: autoRoutePick.reason, clientToggled }
            : clientToggled
              ? { reason: 'client-toggle', clientToggled }
              : null,
          keyId: keyRecord?.id ?? null,
          keyName: keyRecord?.name ?? null,
          chosenOfferId: candidate.offer.id,
          offerId: candidate.offer.id,
          billingMode: candidate.offer.priceUnit === 'per_call' ? 'per_call' : 'token',
          chosenProviderId: candidate.offer.providerId,
          chosenProviderName: candidate.provider.name,
          upstreamModel: candidate.offer.upstreamName,
          chosenGroup: candidate.offer.group || '',
          // 这一单是不是走了「绝境兜底」（准入没过但慢速可用）。
          // 排查时能区分「正常选站」与「实在没人了才用慢站」。
          lastResort: Boolean(candidate.lastResort),
          attempts: index + 1,
          outcome,
          webSearch,
          webSearchDeclared,
          ...capabilityFlags,
          // 客户端自己断开的：单列一个标记，排查时不用再从错误文本里猜（断流率不吃它）
          clientAborted: clientAborted,
          // 断流的具体成因（空闲超时 / 连接被断 / 坏帧 / 半截帧）：
          // 只存 outcome 不存原因，事后看日志就只知道「断流了」却不知道为什么。
          // core/model/inventory.js#recordRoutingBatch 与 core/ledger/offer-stats.js 都靠它
          // 才能把原因沉淀进错误账本（以前只有 handleFaultSignals 带了它）。
          streamError: result.streamError || null,
          latencyMs,
          ttftMs: result.ttftMs ?? null,
          // 耗时细分（失败也记）：断流时「卡在 wait 还是 flow」是定位关键
          net: result.net ?? null,
          netDiag: result.netDiag || '',
          // 协议 / 是否流式：详细用量页要能解释「为什么这条没有首字/没有速度」
          protocol,
          // 断流的具体成因（空闲超时 / 连接被断 / 客户端取消）：
          // 只存 outcome 不存原因，事后看日志就只知道「断流了」却不知道为什么
          streamError: result.streamError || null,
          stream: body.stream === true,
          usage: result.usage || null,
          candidates: explain(allCandidates),
          failures,
        })
        await recordUsage({
          keyId: keyRecord?.id ?? '-',
          providerId: candidate.offer.providerId,
          // 分组进聚合键：详细用量的「按分组」小计要从全量聚合算，不从日志窗口算
          group: candidate.offer.group || '',
          model: candidate.offer.modelKey || candidate.offer.upstreamName,
          inputTokens: numbers?.input,
          outputTokens: numbers?.output,
          cachedTokens: numbers?.cached,
          cacheCreationTokens: numbers?.cacheCreation,
          reasoningTokens: numbers?.reasoning,
          latencyMs,
          ttftMs: result.ttftMs,
          webSearch,
          webSearchDeclared,
          ...capabilityFlags,
          // 客户端自己关掉的请求：没拿到完整结果，但这不是站的错。
          // usage 账上不能标成功（那是自欺），也不会进可用率（bufferTraffic 跳过）；
          // 但也不能标 false ——那是「站方没服务好」，会进 errors。
          // 三态交给 core/ledger/usage.js#recordUsage 分栏（clientAborts 单列）。
          ok:
            outcome === OUTCOME.OK
              ? true
              : outcome === OUTCOME.CLIENT_ABORTED
                ? 'client-aborted'
                : false,
        })
        // 缓存亲和：记下「这段对话这一轮是谁服务的」，供下一轮判断要不要钉住。
        // 只在真正成功时记 —— 失败的请求没有缓存可言，记了反而会让下一轮
        // 钉在一个坏供给上。落盘失败不影响这一单（只记日志）。
        if (outcome === OUTCOME.OK && conversationKey) {
          const rec = recordFrom({
            pick: {
              offerId: candidate.offer.id,
              providerId: candidate.offer.providerId,
              providerName: candidate.offer.provider?.name ?? null,
              upstreamName: candidate.offer.upstreamName,
              modelKey: candidate.offer.modelKey || null,
              group: candidate.offer.group || '',
            },
            usage: { cachedTokens: numbers?.cached, inputTokens: numbers?.input },
          })
          if (rec) {
            store
              .mutate((latest) => { recordAffinity(latest.settings, conversationKey, rec) })
              .catch((error) => console.error('[affinity] 落盘失败:', error.message))
          }
        }
        // 客户端自己断开的：不进流量统计。它既不是站的成功，也不是站的失败，
        // 拿它去算可用率等于让用户的手动中断拖累站点评分
        if (outcome !== OUTCOME.CLIENT_ABORTED) {
          // 成功即复位：熔断器只认「连续失败」，一次成功就把计数清零
          if (!result.streamError) circuit.recordSuccess(candidate.provider.id)
          bufferTraffic(
            candidate.offer.id,
            !result.streamError,
            result.streamError,
            // 只有成功响应才谈得上「空回答/计费虚报」；断流已经算失败了
            result.streamError || !result.realCheck
              ? null
              : checkRealResponse({ ...result.realCheck, requestTokens }),
            // providerId：跨站同簇判定要知道这条失败属于哪个站
            candidate.provider.id,
            // 可观测性：模型维度与本次耗时（成功也算延迟，失败只看卡了多久）
            { modelKey: candidate.offer.modelKey, latencyMs: Date.now() - attemptStarted },
          )
        }
        // 计费核对样本：本地估算的请求 token vs 上游上报的 prompt_tokens。
        // 这是唯一不依赖站点自报数字的独立证据，虚报时两者会明显背离。
        // 只抽样记录（每 N 次一条），避免把 usage 文件撑大
        if (!result.streamError && result.usage?.prompt_tokens) {
          await inv
            .recordBillingSample(candidate.offer.id, {
              providerId: candidate.offer.providerId,
              modelKey: candidate.offer.modelKey || null,
              localTokens: requestTokens,
              reportedPrompt: Number(result.usage.prompt_tokens) || null,
              // 与 usage 记账同一份归一化结果（上游别名很多，别在这里另写一遍）
              reportedCached: numbers?.cached ?? 0,
            })
            .catch(() => {})
        }
        // 免费池的额度必须跟着真实调用扣：以前只有手动填的接口能改 freeQuota，
        // 于是「额度用尽」永远判不出来，网关会一直往一个已经空了的池子里发请求。
        if (pool === 'free') {
          const tokens =
            (Number(result.usage?.prompt_tokens) || 0) + (Number(result.usage?.completion_tokens) || 0)
          await inv.consumeFreeQuota(candidate.offer.id, { tokens, requests: 1 }).catch(() => {})
        }
        // 故障研判：判定用户到底受没受影响，真影响才上报自动路由。
        // 不 await：用户已经拿到响应了，绝不能让它等故障处理。
        //
        // 注意与空回合守卫的分工：「这一轮空了但救回来了」由守卫自己落 notice，
        // 不进路由视野；这里只看剩下的——换站次数（截流了几次）与断流吐了多少字。
        void handleFaultSignals({
          offerId: candidate.offer.id,
          modelKey: candidate.offer.modelKey || null,
          attemptCount: index + 1,
          outcome,
          deliveredChars: result.realCheck?.textChars || 0,
          streamError: result.streamError || null,
        })
        return
      }
      // 客户端断开导致的失败不是站的错，不进失败名单、不计流量
      if (clientAbort.signal.aborted) return
      failures.push({
        providerName: candidate.provider.name,
        offerId: candidate.offer.id,
        error: result.error,
        ms: Date.now() - attemptStarted,
      })
      bufferTraffic(candidate.offer.id, false, result.error, null, candidate.provider.id, { modelKey: candidate.offer.modelKey, latencyMs: Date.now() - attemptStarted })
      // 熔断计数：只有「这家自己的问题」才算（request / transient / model 不拉黑整站）
      circuit.recordFailure(candidate.provider.id, { scope: classifyFailure(result.error).scope })
      noteFailureScope(result.error, candidate, { retriedSameOffer: result.retriedSameOffer === true })
      if (requestScopedError) break
    } catch (error) {
      if (clientAbort.signal.aborted) return
      failures.push({
        providerName: candidate.provider.name,
        offerId: candidate.offer.id,
        error: error.message || String(error),
        ms: Date.now() - attemptStarted,
      })
      bufferTraffic(candidate.offer.id, false, error.message || String(error), null, candidate.provider.id, { modelKey: candidate.offer.modelKey, latencyMs: Date.now() - attemptStarted })
      circuit.recordFailure(candidate.provider.id, { scope: classifyFailure(error.message || String(error)).scope })
      noteFailureScope(error.message || String(error), candidate, { retriedSameOffer: false })
      if (requestScopedError) break
    }
    // 游标手动推进：补问可能已经把 cursor 推到后面那家（pickFallback），
    // 再 ++ 一次就自然跳过已经用过的候选
    cursor += 1
  }

  // 这一单本身不成立（上下文超了、参数错、单次预算被打回）：换多少家结果都一样。
  // 把上游原话交回去，状态码 400 —— 以前这种会走完所有候选再报 502「上游全挂」，
  // 用户被引去充值/换站，而真正该做的是缩上下文。
  if (requestScopedError) {
    return openaiError(
      res,
      400,
      `请求本身不成立：${requestScopedError}`,
      'invalid_request_error',
    )
  }

  // ── 成员全都忙：等一会再整轮重试一次 ──────────────────────────────
  //
  // Magpie 原文：「每个成员都失败时，智能体立刻拿到最后一个的错误。」
  // 也就是「关闭」（allBusyMs=0）时**立刻报错**，这是默认行为；
  // 只有显式设了等待时长，才在报错前多试一轮——否则用户点了「关闭」
  // 却还要等一分钟，那比直接报错更糟。
  //
  // 为什么只重试一轮而不是循环：整轮全灭通常意味着上游集体故障或本地网络问题，
  // 反复重试只会把客户端拖到超时。等一次、试一次，够了。
  if (
    routeTarget?.allBusyMs > 0 &&
    failures.length >= candidates.length &&
    candidates.length > 0 &&
    !clientAbort.signal.aborted
  ) {
    pushActivity({
      phase: 'pause',
      reason: 'all-busy',
      ms: routeTarget.allBusyMs,
      model,
    })
    console.error(`[网关] 全部 ${candidates.length} 个成员都失败，按组设置等待 ${routeTarget.allBusyMs}ms 后重试一轮`)
    await new Promise((r) => setTimeout(r, routeTarget.allBusyMs))
    if (clientAbort.signal.aborted) return
    // 整轮重试：游标归零，失败名单保留（诊断页要看第一次的失败原因）
    //
    // 跳过集合必须清零：这一轮本身就是「等过了再试所有人」，把上一轮的
    // 「这家不行、那把钥匙不行」带进来，等于等完一分钟谁也不试（实测整轮
    // 重试变成空转，直接 502）。跳过只在**同一轮**内有效。
    skippedProviders.clear()
    skippedCredentials.clear()
    cursor = 0
    while (cursor < candidates.length) {
      const index = cursor
      const candidate = candidates[index]
      if (clientAbort.signal.aborted) return
      if (skippedProviders.has(candidate.provider.id)) { cursor += 1; continue }
      if (candidate.offer.credentialId && skippedCredentials.has(candidate.offer.credentialId)) { cursor += 1; continue }
      try {
        const result = await forwardToUpstream({
          candidate,
          body,
          res,
          attemptIndex: index,
          pool,
          clientSignal: clientAbort.signal,
          protocol,
          routeTarget,
          settings: db.settings,
          hooks: {},
        })
        if (result.ok) {
          void handleFaultSignals({
            offerId: candidate.offer.id,
            modelKey: candidate.offer.modelKey || null,
            attemptCount: index + 1,
            outcome: result.outcome,
            deliveredChars: result.realCheck?.textChars || 0,
            streamError: result.streamError || null,
          })
          return
        }
        bufferTraffic(candidate.offer.id, false, result.error, null, candidate.provider.id, { modelKey: candidate.offer.modelKey, latencyMs: Date.now() - attemptStarted })
        circuit.recordFailure(candidate.provider.id, { scope: classifyFailure(result.error).scope })
      } catch {
        /* 第二轮失败不再扩写失败名单：诊断页已经有第一轮的完整原因 */
      }
      cursor += 1
    }
  }

  queueRouting({
    model,
    pool,
    ...requestMeta,
    // 整单失败也要记「被自动路由改派过」：否则排查时分不清客户端真的点名了这个模型，
    // 还是冠军被带崩后连带全灭
    autoRoute: autoRoutePick
      ? { reason: autoRoutePick.reason, clientToggled }
      : clientToggled
        ? { reason: 'client-toggle', clientToggled }
        : null,
    keyId: keyRecord?.id ?? null,
    keyName: keyRecord?.name ?? null,
    chosenOfferId: null,
    attempts: candidates.length,
    outcome: 'failed',
    webSearch: false,
    webSearchDeclared,
    latencyMs: Date.now() - started,
    candidates: explain(allCandidates),
    failures,
  })
  await recordUsage({
    keyId: keyRecord?.id ?? '-',
    providerId: '-',
    model,
    webSearch: false,
    webSearchDeclared,
    latencyMs: Date.now() - started,
    ok: false,
  })
  // 故障截流：用户看到的必须是一句中性人话，而不是内部分站报错
  // （「所有候选站都失败了：绿萝: HTTP 403 insufficient balance | 秋: 429…」）。
  // 真实原因全在决策日志 + 错误账本里，排查时一样查得到，但用户端不该被
  // 这类内部信息干扰——尤其是客户端会把整串原文贴给模型或展示给用户时。
  //
  // 和空回合守卫的关系：能走到这里说明守卫也没救回来（它会把没提交的空回合
  // 交回上层换站，全部换完才落这里）。所以这里是「真的没拿到东西」，
  // 够得上上报自动路由的级别。
  const localOnly = isLocalOnlyFailure(failures)
  void handleFaultSignals({
    offerId: failures[0]?.offerId || null,
    modelKey: candidates[0]?.offer?.modelKey || null,
    attemptCount: failures.length,
    outcome: 'failed',
    failures,
    localDefect: localOnly ? true : null,
  })
  // 全是我方缺陷时不能再说「故障在中转站侧」——那是把用户往错误的方向推，
  // 让他去充值/换站，而真正要修的是网关自己。
  if (localOnly) {
    return openaiError(
      res,
      502,
      `[网关自身] 这一单在网关内部就失败了（试了 ${failures.length} 个供给，没有一条真的发到站点）。` +
        '不是站点的问题，充值/换站都不会好；明细见 面板 → 智能决策 页与错误账本里「网关自身缺陷」的条目。',
      'server_error',
    )
  }
  // 全是「这把钥匙被拒 / 额度耗尽」时，别再笼统说「上游全挂」：
  // 这类失败换一家同凭证的供给也没用，客户端该看到的是「站点侧凭据问题」。
  const allCredential =
    failures.length > 0 && failures.every((f) => classifyFailure(f.error).kind === 'credential')
  // 上游原文：人话判断保留，末尾附一条最有代表性的站点原话 + 结构化字段。
  // 余额不足那种 402 里带着「当前 0.02 / 需 0.03」，那才是用户要的信息。
  const digest = upstreamDigest(failures, { isLocal: (text) => isLocalDefect(text) })
  const suffix = digestSuffix(digest)
  const upstreamExtra = digest ? { upstream: digest } : null
  if (allCredential) {
    return openaiError(
      res,
      502,
      `[网关→中转站] 上游全部拒绝了这个站点侧的凭据（共试了 ${failures.length} 个供给）。` +
        '这是站点那边 Key 失效/被禁用，不是你客户端的 Key 有问题；到 面板 → 站点 页换一把 Key。' +
        `明细见 面板 → 智能决策 页与错误账本。${suffix}`,
      'upstream_auth_failed',
      upstreamExtra,
    )
  }
  return openaiError(
    res,
    502,
    `[网关→中转站] 上游全部失败（共试了 ${failures.length} 个供给）。${classifyFailures(failures)}` +
      `这一段的故障在中转站侧，改客户端 Key 没用。明细见 面板 → 智能决策 页与错误账本。${suffix}`,
    'upstream_error',
    upstreamExtra,
  )
}

/**
 * 把一串上游失败归类成「人话」，让用户一眼看出该去哪边修。
 *
 * 为什么需要：原来这里只有一句「上游暂时不可用」，用户分不清是
 *   - 中转站限速（等一会儿就好）
 *   - 中转站余额/quota 用完（要去充值）
 *   - 中转站 Key 失效（要去换 Key）
 *   - 网络不通（查代理/DNS）
 * 这四类处理方式完全不同，含糊话会把用户引到错误的方向。
 *
 * 责任层优先：本地缺陷（连本机失败 / 网关自身报错）先在调用方被摘出去，
 * 剩下的才按站点错误归类。这里再挡一道——万一混进了我方文本，也绝不
 * 归到「网络不通：查代理、DNS」那种让人去动站点的建议里。
 *
 * @param {{error?: string}[]} failures
 * @returns {string}
 */
function classifyFailures(failures) {
  const textOf = (f) => String(f?.error || '')
  const siteFailures = failures.filter((f) => !isLocalDefect(textOf(f)))
  const localCount = failures.length - siteFailures.length
  const buckets = [
    { key: '限速', test: /429|rate.?limit|too many requests|throttl/i, advice: '被中转站限速，稍后重试或分流到别的站' },
    { key: '余额/quota', test: /402|insufficient|quota|balance|余额|额度|欠费/i, advice: '中转站余额或额度不足，去对应站点充值' },
    { key: '中转站鉴权', test: /401|403|unauthorized|invalid.?key|forbidden|invalid.?token/i, advice: '中转站的 Key 失效或无权限，去面板对应站点换 Key' },
    { key: '超时/断流', test: /timeout|timed? ?out|ECONNRESET|socket hang up|aborted|first token/i, advice: '中转站超时或断流，可能是网络或对方负载高' },
    { key: '网络不通', test: /ENOTFOUND|ECONNREFUSED|EAI_AGAIN|getaddrinfo|connect/i, advice: '连不上中转站：查代理、DNS 或站点地址是否写错' },
  ]
  const hits = []
  for (const b of buckets) {
    const n = siteFailures.filter((f) => b.test.test(textOf(f))).length
    if (n) hits.push(`${b.key} ${n} 个（${b.advice}）`)
  }
  if (localCount) {
    hits.push(`网关自身 ${localCount} 个（这一单在网关内部就失败了，和站点无关——要修的是网关代码或本机网络）`)
  }
  if (!hits.length) return '未识别的上游错误，请查看错误账本明细。'
  return hits.join('；') + '。'
}

async function handleProxy(req, res, url) {
  let pathname = url.pathname.replace(/\/+$/, '') || '/'
  // /free/v1/... 是免费池专用入口：整条路径剥掉 /free，剩下的按普通网关处理
  const isFreeEntry = pathname === FREE_BASE_PATH || pathname.startsWith(`${FREE_BASE_PATH}/`)
  if (isFreeEntry) pathname = pathname.slice(FREE_BASE_PATH.length) || '/'

  // Anthropic 入口的出口翻译必须**在鉴权之前**装上：鉴权失败、路径不存在这些
  // 都发生在 handleChatCompletions 之外，装晚了客户端（Anthropic SDK）拿到的
  // 就是一个 OpenAI 形状的报错，它认不出 error.type，只会显示「unknown error」。
  // attachAnthropicSink 是幂等的，handleChatCompletions 里再调一次只是取回同一个控制器。
  const isAnthropicPath = pathname === '/v1/messages' || pathname.startsWith('/v1/messages/')
  if (isAnthropicPath) attachAnthropicSink(res)

  // 网关热路径用带缓存的读：db.json 已到 1MB，每请求解析一遍要 15ms 左右。
  // 注意：这里返回的对象是共享的，下游只读不改（写操作一律走 mutate）。
  let db = await store.readDbCached()

  const auth = authorizeGateway(req, db)
  if (!auth.ok) return openaiError(res, auth.status, auth.message, 'authentication_error')

  if (pathname === '/v1/models') {
    const scores = scoresFor(db)
    const benchmarks = await bench.readBenchmarks()
    const split = splitOffers(inv.routeableOffers(db), benchmarks)
    // 模型元数据（显示名 / 上下文 / 最大输出 / 输入模态）：DS Bot 的「发现模型」
    // 会读 name 与 input_modalities 回填模型列表。
    // 取值优先级：models.dev 官方目录（model-capabilities.json）> 站点自报 > 不写。
    // 拿不到就**一个字段都不写**——编一个数字比不写更糟（客户端会照着它发超长请求）。
    const metaCtx = {
      displayNames: displayNamesOf([...split.paid, ...split.free]),
      visionModels: collectVisionModels(db),
      modelFacts: collectModelFacts(db),
      // 手动覆盖最优先（用户改过的就是事实），读时清洗，坏值不影响出清单
      modelOverrides: sanitizeModelOverrides(db.settings.modelOverrides),
    }
    const shape = (m, ownedBy, prefix = '') => shapeModelEntry(m, { ownedBy, prefix, metaCtx })

    if (isFreeEntry) {
      const models = inv.gatewayKeyManualActive(auth.keyRecord)
        ? []
        : listPublicModels({
            offers: inv.filterOffersByExpose(split.free, db.settings.gateway?.expose, {
              aliases: db.settings.modelAliases,
              gatewayKeys: db.settings.gateway?.keys || [],
              knownProviderIds: (db.providers || []).map((p2) => p2.id),
              knownGroups: (db.offers || []).map((o) => `${o.providerId}::${o.group ?? ''}`),
              knownModelKeys: (db.offers || []).map((o) => inv.modelIdentityKey(o.modelKey || o.upstreamName, db.settings.modelAliases)),
            }),
            scores,
            settings: db.settings,
            providers: db.providers,
          })
      return json(res, 200, {
        object: 'list',
        data: models.map((m) => shape(m, 'manage-api-free')),
      })
    }

    // 付费入口的清单：**全场模型一直全部列出**，AutoThink 永远排在最前。
    //
    // 为什么不再「接管时只出 AutoThink」：那是 2026-10-28 第一版的做法，
    // 结果客户端下拉里只剩一个名字，想临时用另一家模型就得去改配置。现在反过来——
    // 清单不变，客户端点 AutoThink 就等于打开接管，点任何别的模型就等于关掉接管
    // 改派到那一个（详见 handleChatCompletions 里的 protocol 前处理）。
    // 免费入口不接管（把免费请求改派到付费模型等于静默扣钱），/free/v1/models 照旧。
    //
    // 2026-10-30 起 AutoThink 暂时从清单里拿掉（AUTO_ROUTE_CLIENT_SWITCH）：
    // 接管会在模型间反复切，模型的 KV 缓存绑在模型+分组上，每切一次上下文就要
    // 重算一遍，缓存命中率暴跌。开关与判定一行未删，改那个常量就能回来。
    // 智能决策模式下，name 带「当前站名 · 型号」：先按和决策页同一套口径找当前供给，
    // 只传给 listPublicModels 决定 name。id / providerIds / 上游请求名都不受影响。
    let smartDisplayOfferIds = null
    try {
      const rankedForNames = pricing.rankByModel(split.paid, db.settings, benchmarks).ranked
      const routeCtxForNames = buildRoutingContext(db)
      const decisionModeForNames = normalizeDecisionMode(
        routingTargetOf(db.settings.routeGroups, normalizeAutoRoute(db.settings.autoRoute), db.settings)?.decisionMode
          || db.settings.decisionMode,
      )
      ensureDetours(db)
      const detoursForNames = activeDetours(db)
      const faultedForNames = faultMatcher(db.failover)
      const safeIds = new Set(split.paid.map((offer) => offer.id))
      smartDisplayOfferIds = new Set()
      for (const group of rankedForNames) {
        const model = group.rows[0]?.upstreamName || group.modelKey
        const candidates = selectCandidates({
          offers: split.paid.filter((offer) => safeIds.has(offer.id)),
          providers: db.providers,
          credentials: db.credentials,
          scores,
          benchmarks,
          settings: db.settings,
          model,
          order: inv.manualOrderOf(db, model) || inv.manualOrderOf(db, group.modelKey),
          isFaulted: faultedForNames,
          detours: detoursForNames,
        })
        const decision = decideRoute(candidates, routeCtxForNames, {
          tried: new Set(),
          maxPerTier: 4,
          decisionMode: decisionModeForNames,
          pinnedOfferId: inv.pinnedOfferIdOf(db, model),
        })
        const winnerId = decision?.chain?.[0]?.offer?.id
        if (winnerId && safeIds.has(winnerId)) smartDisplayOfferIds.add(winnerId)
      }
    } catch {
      // 显示名是锦上添花：算不出来就退回不带站名，绝不影响 /v1/models 可用性。
      smartDisplayOfferIds = null
    }
    const decisionModelIds = pricing.rankByModel(split.paid, db.settings, benchmarks).ranked.map((group) => group.modelKey)
    const keyRestricted = inv.gatewayKeyManualActive(auth.keyRecord) || inv.gatewayKeyOptionalSmartActive(auth.keyRecord)
    const paidOffers = inv.gatewayOffersForSmartKey(split.paid, auth.keyRecord, decisionModelIds, db.settings.modelAliases)
    // 全局「对外输出」范围：只过滤 /v1/models 展示，不改路由/鉴权/计费/上游。
    // mode:'all' 时 filterOffersByExpose 原样返回，行为与改动前逐字节一致。
    const exposeCtx = {
      aliases: db.settings.modelAliases,
      gatewayKeys: db.settings.gateway?.keys || [],
      knownProviderIds: (db.providers || []).map((p2) => p2.id),
      knownGroups: (db.offers || []).map((o) => `${o.providerId}::${o.group ?? ''}`),
      knownModelKeys: (db.offers || []).map((o) => inv.modelIdentityKey(o.modelKey || o.upstreamName, db.settings.modelAliases)),
    }
    const exposePaidOffers = inv.filterOffersByExpose(paidOffers, db.settings.gateway?.expose, exposeCtx)
    const paidModels = listPublicModels({
      offers: exposePaidOffers,
      scores,
      settings: db.settings,
      providers: db.providers,
      selectedOfferIds: keyRestricted ? null : smartDisplayOfferIds,
    })
    const freeModels = keyRestricted
      ? []
      : listPublicModels({
          offers: inv.filterOffersByExpose(split.free, db.settings.gateway?.expose, exposeCtx),
          scores,
          settings: db.settings,
          providers: db.providers,
        })
    const record = normalizeAutoRoute(db.settings.autoRoute)
    // AutoThink 背后的规模：接管中直接报现役那条，没接管时报全场合计，
    // 客户端下拉里就能看出这个虚拟模型背后有多少家能接
    const current = record.enabled
      ? paidModels.find((m) => m.id === (record.modelKey || ''))
      : null
    const providers = current ? current.providers : paidModels.reduce((n, m) => n + m.providers, 0)
    const healthy = current ? current.healthy : paidModels.reduce((n, m) => n + m.healthy, 0)
    const virtualSwitch = AUTO_ROUTE_CLIENT_SWITCH && !keyRestricted
      ? [
          {
            id: AUTO_THINK_MODEL,
            object: 'model',
            created: Math.floor(Date.now() / 1000),
            owned_by: 'manage-api',
            providers,
            healthy,
            // 非标准字段：有的客户端会把它显示在模型名旁边（不认也无害）
            description: record.enabled
              ? '自动路由接管中：网关按当前档位挑全场最优'
              : '自动路由：选中即交给网关挑最优；选别的模型即关闭',
          },
        ]
      : []
    return json(res, 200, {
      object: 'list',
      data: [
        ...virtualSwitch,
        ...paidModels.map((m) => shape(m, 'manage-api')),
        ...freeModels.map((m) => shape(m, 'manage-api-free', FREE_PREFIX)),
      ],
    })
  }

  // Gemini 原生协议纯透传：/v1beta/models 列表 + /v1beta/models/{model}:action。
  // 入口与 chat/responses/anthropic 三条分开，是因为 Gemini 把模型名和动作写在路径里。
  if (pathname === '/v1beta/models') {
    const scores = scoresFor(db)
    const benchmarks = await bench.readBenchmarks()
    const split = splitOffers(inv.routeableOffers(db), benchmarks)
    let offersOut = split.paid
    if (inv.gatewayKeyManualActive(auth.keyRecord)) {
      offersOut = inv.gatewayOffersForKey(
        split.paid,
        auth.keyRecord.modelAccess,
        pricing.rankByModel(split.paid, db.settings, benchmarks).ranked.map((group) => group.modelKey),
        db.settings.modelAliases,
      )
    }
    const paidModels = listPublicModels({ offers: offersOut, scores, settings: db.settings, providers: db.providers })
    return json(res, 200, geminiModelsResponse(paidModels))
  }
  const geminiRoute = parseGeminiModelPath(pathname)
  if (geminiRoute) {
    if (geminiRoute.error) return json(res, 400, geminiErrorPayload(400, geminiRoute.error))
    res.__maTrack = trackActive(
      { protocol: 'gemini', keyName: auth?.keyRecord?.name ?? null, phase: 'routing' },
      res,
    )
    return handleGeminiPassthrough(req, res, db, auth.keyRecord, { isFreeEntry, route: geminiRoute, url })
  }

  // 三种协议的路径都在这里落地。协议只影响「往上游打哪个路径」和
  // 「怎么解析回来的东西」，路由、评分、计费、免费池这一整套完全不看协议。
  // anthropic 额外多一步出入口翻译（见 core/gateway/anthropic-wire.js）。
  const protocol = protocolForPath(pathname)
  if (protocol) {
    // 活跃请求追踪：在这里注册一处，靠 res.on('close') 自动摘除，
    // 覆盖 handleChatCompletions 里所有 return 分支（那函数有十几个出口）。
    // 请求正文此时还没读，model 先留空，决策出来后由内部 update 补上。
    res.__maTrack = trackActive({
      protocol,
      keyName: auth?.keyRecord?.name ?? null,
      phase: 'routing',
    }, res)
    return handleChatCompletions(req, res, db, auth.keyRecord, isFreeEntry, protocol)
  }

  // Claude Code / Anthropic SDK 会先打 /v1/messages/count_tokens 估上下文长度。
  // 这不是推理请求，本地按同一套字符启发式估算就够（core/fault/quality-signals.js），
  // 打上游反而白烧一次调用、还可能被站点的限流算进去。
  if (pathname === '/v1/messages/count_tokens') {
    const raw = await readBody(req, { maxBytes: MAX_GATEWAY_BODY })
    let chat = null
    try {
      // count_tokens 本来就不带 max_tokens（它只数输入），不能按 Messages 的必填规则拒
      chat = anthropicToChat(raw, { requireMaxTokens: false })
    } catch (error) {
      return json(res, 400, {
        type: 'error',
        error: { type: 'invalid_request_error', message: error.message || '请求体不符合 Anthropic Messages 协议' },
      })
    }
    return json(res, 200, { input_tokens: estimateRequestTokens(chat) })
  }

  return openaiError(
    res,
    404,
    `暂不支持 ${pathname}，目前只代理 /v1/chat/completions、/v1/responses、/v1/messages、/v1beta/models/{model}:generateContent|streamGenerateContent 与 /v1/models`,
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
    let data = await readFile(target)
    // 入口 HTML 里的 /app.js、/style.css 统一挂构建戳：SPA 只在加载时取一次代码，
    // 没有版本号时长开的标签页会一直跑旧模块图（详见 daemon/build-stamp.js）
    let stamp = null
    if (rel === 'index.html') {
      stamp = buildStamp(WEB_DIR)
      data = injectBuildStamp(data.toString('utf8'), stamp)
    }
    res.writeHead(200, {
      'Content-Type': MIME[extname(target).toLowerCase()] || 'application/octet-stream',
      'Cache-Control': 'no-cache',
      ...(stamp ? { 'X-Build': stamp } : {}),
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
// 本机自定义域名也按「本机」对待。
//
// 域名解析到 127.0.0.1 时，浏览器发来的 Host 就是域名本身，不在下面这张表里
// 就会被当成「外人」拦掉（见 hostIsLocal 的 403）。所以留一个环境变量口子，
// 不配时行为与原来完全一致 —— 不改变任何现有部署的语义。
//
//   MANAGE_API_LOCAL_HOSTS=manage-api.com,manage-api.test
const LOCAL_HOSTS = new Set([
  '127.0.0.1', 'localhost', '[::1]', '::1',
  ...String(process.env.MANAGE_API_LOCAL_HOSTS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean),
])

function hostIsLocal(req) {
  const raw = String(req.headers.host || '').trim().toLowerCase()
  if (!raw) return true // HTTP/1.0 无 Host 的本地调试请求，放行
  const name = raw.startsWith('[') ? raw.slice(0, raw.indexOf(']') + 1) : raw.split(':')[0]
  return LOCAL_HOSTS.has(name)
}

/**
 * 连接对端是不是本机回环。
 *
 * 为什么不能只靠 Host 头：Host 是客户端自己填的，局域网里任何人
 * `curl -H 'Host: 127.0.0.1' http://192.168.1.9:4319/api/state` 一秒就绕过去了。
 * Host 校验只能区分「浏览器以为自己在跟谁说话」，挡不住拿 curl 的人。
 * 真正来自网络层、伪造不了的证据只有 socket 上的对端地址。
 */
export function isLoopbackPeer(address) {
  const raw = String(address || '').trim().toLowerCase()
  if (!raw) return false
  if (raw.startsWith('127.')) return true
  if (raw === '::1' || raw === '0:0:0:0:0:0:0:1') return true
  if (raw.startsWith('::ffff:127.')) return true
  return false
}

/**
 * 私有网段对端：RFC1918 + 链路本地 + CGNAT（Tailscale 一类的自有覆盖网）
 * + IPv6 ULA / link-local。
 *
 * 局域网入口只接受这些来源：万一哪天有人在路由器上把端口转发到了公网，
 * 也不至于当场变成一个「全世界都能花你余额」的开放代理。
 */
export function isPrivatePeer(address) {
  const raw = String(address || '').trim().toLowerCase()
  if (!raw) return false
  if (isLoopbackPeer(raw)) return true
  const v4 = raw.startsWith('::ffff:') ? raw.slice(7) : raw
  if (/^\d+\.\d+\.\d+\.\d+$/.test(v4)) {
    const [a, b] = v4.split('.').map(Number)
    if (a === 10) return true
    if (a === 192 && b === 168) return true
    if (a === 172 && b >= 16 && b <= 31) return true
    if (a === 169 && b === 254) return true // Windows 拿不到 DHCP 时的自分配地址
    if (a === 100 && b >= 64 && b <= 127) return true // CGNAT / 自有覆盖网
    return false
  }
  if (raw.startsWith('fc') || raw.startsWith('fd')) return true // IPv6 ULA fc00::/7
  if (/^fe[89ab]/.test(raw)) return true // IPv6 链路本地 fe80::/10
  return false
}

/**
 * 网关入口路径：`/v1` 与免费池的 `/free` 前缀。
 * 这两处判定必须同一口径，所以收成一个函数，别在两处各写一遍。
 */
export function isGatewayPath(pathname) {
  return (
    pathname === '/v1' ||
    pathname.startsWith('/v1/') ||
    pathname === '/v1beta' ||
    pathname.startsWith('/v1beta/') ||
    pathname === FREE_BASE_PATH ||
    pathname.startsWith(`${FREE_BASE_PATH}/`)
  )
}

// ------------------------------------------------------------ 局域网面板令牌

/**
 * 局域网访问面板的令牌。
 *
 * 为什么是「令牌 + cookie」而不是账号密码：这是个本地自用工具，没有用户体系；
 * 要的只是「拿到一个长随机串才能开面板」。令牌存在 db.json 的 settings 里
 * （靠文件权限 0600 保护），面板里能看到、能重置。
 */
export function newPanelToken() {
  return `mapi-lan-${randomBytes(16).toString('hex')}`
}

const PANEL_COOKIE = 'mapi_lan'
/** 令牌有效期：7 天。局域网里明文 HTTP，cookie 本来就只该短命 */
const PANEL_COOKIE_MAX_AGE = 7 * 24 * 60 * 60

function readCookie(req, name) {
  const raw = String(req.headers.cookie || '')
  for (const part of raw.split(';')) {
    const index = part.indexOf('=')
    if (index === -1) continue
    if (part.slice(0, index).trim() !== name) continue
    return decodeURIComponent(part.slice(index + 1).trim())
  }
  return ''
}

/**
 * 请求里携带的令牌对不对。四个来源，按可信度排序：
 *   显式传入（登录时把 body 里的令牌递进来）
 *   Authorization: Bearer <token>   —— 脚本 / curl
 *   X-Panel-Token: <token>          —— 反代或插件
 *   Cookie: mapi_lan=<token>        —— 浏览器（由 ?token= 或登录页种下）
 */
function panelTokenOk(req, panel, explicit = '') {
  const expected = String(panel?.token || '')
  if (!expected) return false
  const given =
    String(explicit || '').trim() ||
    String(req.headers['x-panel-token'] || '').trim() ||
    String(req.headers.authorization || '')
      .replace(/^Bearer\s+/i, '')
      .trim() ||
    readCookie(req, PANEL_COOKIE)
  if (!given) return false
  // 长度不同直接否：timingSafeEqual 长度不等会抛异常
  const a = Buffer.from(given)
  const b = Buffer.from(expected)
  if (a.length !== b.length) return false
  return timingSafeEqual(a, b)
}

function panelCookie(token) {
  return `${PANEL_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${PANEL_COOKIE_MAX_AGE}`
}

function clearPanelCookie() {
  return `${PANEL_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
}

function wantsHtml(req) {
  return String(req.headers.accept || '').includes('text/html')
}

/** 没带令牌 / 令牌不对时的登录页：纯内联，不依赖任何静态资源 */
function sendLanLoginPage(res, { failed = false } = {}) {
  const html = `<!doctype html><html lang="zh"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ManageAPI · 局域网访问</title>
<style>
  :root{color-scheme:light dark}
  body{margin:0;min-height:100vh;display:flex;align-items:center;justify-content:center;
    font:15px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif;background:#f6f7f9;color:#1c1f23}
  @media (prefers-color-scheme:dark){body{background:#14171a;color:#e6e9ec}}
  form{width:min(420px,88vw);background:rgba(127,127,127,.08);border-radius:14px;padding:26px 24px}
  h1{font-size:17px;margin:0 0 6px}
  p{margin:0 0 16px;font-size:13px;opacity:.72}
  input{width:100%;box-sizing:border-box;padding:10px 12px;border-radius:9px;border:1px solid rgba(127,127,127,.4);
    background:transparent;color:inherit;font:inherit}
  button{margin-top:12px;width:100%;padding:10px;border:0;border-radius:9px;background:#3a7afe;color:#fff;
    font:inherit;font-weight:500;cursor:pointer}
  .err{margin-top:10px;font-size:13px;color:#d9534f}
  code{font-family:ui-monospace,Menlo,Consolas,monospace;font-size:12.5px}
</style></head><body>
<form id="f"><h1>需要局域网访问令牌</h1>
<p>面板默认只在本机可开。要在这台设备上管理，请粘贴在面板「网关 → 局域网访问」里看到的令牌。
（仅限局域网使用；公网部署请务必关闭局域网访问）</p>
<input id="t" placeholder="mapi-lan-..." autocomplete="off" autocapitalize="off" spellcheck="false" autofocus>
<button type="submit">进入面板</button>
${failed ? '<div class="err">令牌不对，请重新核对。</div>' : ''}
</form>
<script>
document.getElementById('f').addEventListener('submit', async (event) => {
  event.preventDefault()
  const token = document.getElementById('t').value.trim()
  if (!token) return
  const res = await fetch('/api/lan/login', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ token }),
  }).catch(() => null)
  if (res && res.ok) location.replace('/')
  else location.replace('/?token=' + encodeURIComponent(token))
})
// ?token= 已经验过但仍被挡回来，说明是错的令牌
if (location.search.includes('token=')) {
  document.body.insertAdjacentHTML('beforeend', '<div class="err">令牌已失效，请重新粘贴。</div>')
}
</script></body></html>`
  const body = Buffer.from(html, 'utf8')
  res.writeHead(401, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  })
  res.end(body)
}

/**
 * 自动路由活跃探针（daemon/autoprobe.js）的注入点：index.js 启动时把实例挂进来，
 * 网关热路径在自动路由接单时调 setAutoProbeActivity() 记活跃。
 * 用注入而不是 server.js 自建：探针轮巡和调度器要共用同一个实例（同一个节奏状态）。
 */
let autoProbeHook = null
export function setAutoProbe(hook) {
  autoProbeHook = hook
}
function setAutoProbeActivity() {
  try {
    autoProbeHook?.noteActivity()
  } catch {
    /* 活跃标记失败绝不影响这一单 */
  }
}

/**
 * 真实价速比漂移监视器（daemon/drift-watcher.js）的注入点：index.js 启动时挂进来。
 * 网关热路径每单提交成功后记一个真实样本（首字 + usage），热路径只 push 不算钱；
 * 决策页的接管状态区读 snapshot 展示实时分/基线/漂移。
 */
let driftWatcherHook = null
export function setDriftWatcher(hook) {
  driftWatcherHook = hook
}

/**
 * 局域网监听器（daemon/lan.js）的注入点。
 * 开关在 `settings.lanPanel` 里，改完设置立刻生效，不用重启进程——
 * 所以网络监听器的生杀必须由 daemon 侧（index.js）拿得住，server 只负责调用。
 */
let lanHook = null
export function setLanHook(hook) {
  lanHook = hook
}
function setDriftSample(offerId, sample) {
  try {
    driftWatcherHook?.record(offerId, sample)
  } catch {
    /* 记样本失败绝不影响这一单 */
  }
}
/** 漂移降级名单（本轮周期内不当「最优」的供给）：网关重挑时也必须绕开它们，
 * 否则热路径会把探针分最好但真实负载已漂移的站又选回来，和监视器来回震荡 */
function driftDemotedSet() {
  try {
    const list = driftWatcherHook?.demotedList?.()
    return list && list.length > 0 ? new Set(list) : null
  } catch {
    return null
  }
}

export function createAppServer(options = {}) {
  const gatewayOnly = options.mode === 'lan'
  return createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    const pathname = url.pathname
    // method 必须在 try 外声明：catch 里要用它记日志，写在 try 里会变成 ReferenceError
    const method = req.method === 'HEAD' ? 'GET' : req.method

    if (gatewayOnly) {
      // 局域网入口：网关照旧（只认网关 Key），面板要靠令牌换进来。
      //
      // 为什么不「先校验 Host 再按路径放行」：那是第二份口径，而且挡不住 curl。
      // 真正的边界是「这个 socket 绑在哪张网卡上」——客户端伪造不了。
      if (!isPrivatePeer(req.socket.remoteAddress)) {
        res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Forbidden: 局域网入口只接受局域网地址')
        return
      }
      if (isGatewayPath(pathname)) {
        try {
          await handleProxy(req, res, url)
        } catch (error) {
          if (!res.writableEnded) openaiError(res, 500, error.message || String(error), 'server_error')
        }
        return
      }

      // 面板与 /api：开关关着时，这张网卡上连路由都不存在（404 而不是 403：
      // 403 等于告诉对方「这里有接口，只是不让你进」）
      const panel = (await store.readDbCached()).settings?.lanPanel
      if (!panel?.enabled) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Not Found')
        return
      }

      // 登录 / 登出必须排在令牌校验之前，否则永远进不了门
      if (method === 'POST' && (pathname === '/api/lan/login' || pathname === '/api/lan/logout')) {
        const type = String(req.headers['content-type'] || '').toLowerCase()
        if (!type.startsWith('application/json')) {
          json(res, 415, { error: '请求体必须是 application/json' })
          return
        }
        const headers = { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }
        if (pathname === '/api/lan/logout') {
          res.writeHead(200, { ...headers, 'Set-Cookie': clearPanelCookie() })
          res.end('{"ok":true}')
          return
        }
        const body = await readBody(req)
        if (!panelTokenOk(req, panel, body?.token)) {
          json(res, 401, { error: '令牌不对，请重新核对' })
          return
        }
        res.writeHead(200, { ...headers, 'Set-Cookie': panelCookie(panel.token) })
        res.end('{"ok":true}')
        return
      }

      // 链接里带 ?token=：验过就种 cookie 再跳回同路径，顺手把 URL 里的令牌抹掉
      const queryToken = url.searchParams.get('token')
      if (queryToken && method === 'GET') {
        if (!panelTokenOk(req, panel, queryToken)) {
          sendLanLoginPage(res, { failed: true })
          return
        }
        res.writeHead(302, {
          Location: pathname || '/',
          'Set-Cookie': panelCookie(panel.token),
          'Cache-Control': 'no-store',
        })
        res.end()
        return
      }

      if (!panelTokenOk(req, panel)) {
        // 浏览器要页面，脚本要 JSON：按 Accept 分，别让 curl 拿一页 HTML
        if (method === 'GET' && wantsHtml(req)) {
          sendLanLoginPage(res)
          return
        }
        json(res, 401, { error: '需要局域网访问令牌（面板 → 网关 → 局域网访问）' })
        return
      }
      // 令牌过了，下面和本机模式走同一段
    } else if (!hostIsLocal(req)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      res.end('Forbidden: 只接受 127.0.0.1 / localhost 访问')
      return
    }

    if (isGatewayPath(pathname)) {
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
        // 审计：所有写操作都记一条。挂在这里而不是每个路由各写一份——
        // 路由几十条，逐个挂必然漏，以后新增的写操作还会静默不记账。
        const auditStarted = Date.now()
        let result
        try {
          result = await r.handler({
            body,
            params: match.slice(1),
            query: url.searchParams,
            req,
            res,
          })
        } catch (error) {
          recordAuditFromRequest({ req, method, pathname, body, error, ms: Date.now() - auditStarted })
          throw error
        }
        recordAuditFromRequest({ req, method, pathname, body, ms: Date.now() - auditStarted })
        // 两条都可能：普通 handler 已经 json 完（writableEnded），
        // 或者它自己写了一个**长连接**（SSE：headers 已发但连接还在，
        // 此时再 json 就是 ERR_HTTP_HEADERS_SENT，会把整个守护进程拖崩）。
        if (res.writableEnded || res.headersSent) return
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
