/**
 * 探测执行器：HTTP 路由和定时调度共用同一份逻辑。
 */
import * as store from '../core/store/store.js'
import * as inv from '../core/model/inventory.js'
import * as bench from '../core/probe/benchmark.js'
import { probeModel } from '../core/probe/probe.js'
import { preflight } from '../core/probe/probe-preflight.js'
import { offerCost } from '../core/pricing/pricing.js'
import { usageRowCost } from '../core/probe/monitor.js'
import { recordProbeSpend } from '../core/probe/probe-spend.js'
import { looksLikeLocalNetworkOutage, NETWORK_FAILURE } from '../core/fault/failure.js'

/**
 * 缓存数字的保质期（固定 2 小时，不随定时间隔变）：距上次真测过缓存超过这么久，
 * 下一次探测（定时/轮巡）就升级全量补测。定时间隔 ≥ 2 小时时每轮都过期 →
 * 每轮都全量（缓存跟定时走）；间隔 < 2 小时时平时都 Lite，满 2 小时的那一轮升级
 * ——两种情况是同一条规则的自然结果，不需要分支。手动探测不走这里，永远全量。
 * @param {Array} records 该供给的探针记录（老→新）
 * @returns {boolean} true = 这次探测要带缓存
 */
export const CACHE_TTL_MS = 2 * 60 * 60_000
export function dueForCacheTest(records, now = Date.now()) {
  for (let i = records.length - 1; i >= 0; i--) {
    if (records[i]?.cacheSupported != null) {
      const ts = new Date(records[i].ts).getTime()
      return !(Number.isFinite(ts) && now - ts < CACHE_TTL_MS)
    }
  }
  return true
}

/**
 * cache:'auto' 时单个目标的探测形态：赶上补测缓存就用完整形态（4 发），
 * 没赶上就一律 2 发（指纹+计费、截断）——定时探测（lite=false）和轮巡
 * （lite=true）都走这条规则，只是不赶上的轮次轮巡本来就发 2 发。
 * 手动探测（cache='always'）不走这里，永远 4 发。
 * @returns {{lite:boolean, withCache:boolean}} 传给 probeModel 的形态
 */
export function autoProbeShape(due, lite = false) {
  return due ? { lite: false, withCache: true } : { lite, withCache: false }
}

/**
 * 这个模型名是不是「生成类媒体模型」（生图 / 视频 / 音乐）——例行探针应当跳过。
 *
 * 为什么单独判而不是靠价格或分组：模型名是唯一稳定且不需要额外元数据的信号。
 * 各家命名不一致（gpt-image-*、dall-e-*、flux、sd、midjourney、mj_*、
 * sora、veo、kling、runway、suno、udio…），所以按关键词匹配。
 *
 * 判定**只用于探针目标筛选**，不影响路由、比价、准入——用户仍然可以正常
 * 调用这些模型，只是不再被例行探测反复「真生成」。
 *
 * @param {string} modelKey 模型名（modelKey 或 upstreamName）
 * @returns {boolean}
 */
export function isGenerativeMediaModel(modelKey) {
  const name = String(modelKey || '').toLowerCase()
  if (!name) return false
  return /(^|[-_/.])(image|img|dall-?e|flux|stable-?diffusion|sdxl|midjourney|mj)([-_/.]|$)/.test(name)
    || /(^|[-_/.])(sora|veo|kling|runway|pika|luma|hailuo)([-_/.]|$)/.test(name)
    || /(^|[-_/.])(suno|udio|musicgen|ace-?step)([-_/.]|$)/.test(name)
    || /(image|视频生成|生图|文生图|绘图)/.test(name)
}

/**
 * 网络类失败判据 + 跨站同簇识别：口径唯一实现放在 core/fault/failure.js。
 *
 * 为什么不再各写一份：真实流量侧（bufferTraffic）和探针侧是两条独立的记账路径，
 * 2026-11-07 实测过两边不同步的后果——探针侧认不出中文「超时」（44% 命中），
 * 真实流量侧把秋 145 次 ECONNRESET、北辰 48 次、绿萝 42 次全记成站点故障。
 * 只修一处，另一处照样把可用率写到 0。
 *
 * 这里只做一层薄包装，保留探针侧原有的参数名（failed/recent）。
 * @returns {boolean}
 */
export function localNetworkOutageOf({ failed = [], recent = [], now = Date.now(), clusterWindowMs = 10 * 60 * 1000 } = {}) {
  return looksLikeLocalNetworkOutage({
    failures: failed,
    // 探针记录用 ok:false 表示失败；统一换成 failure 形状
    peers: recent.filter((r) => r?.ok === false),
    now,
    clusterWindowMs,
  })
}

/** 每个站点最多同时探测几条供给。站点是限流的最小单位，跨站互不影响。 */
export const PROBE_PER_PROVIDER_CONCURRENCY = 4

/**
 * 按站点分池执行：同一个 providerId 的供给最多 concurrency 条同时跑，
 * 不同站之间完全并行（没有全局上限）。
 *
 * 抽成纯调度函数，便于单测直接验证「同站限 4、跨站不排队」。
 *
 * @param {Array<{providerId?:string}>} targets
 * @param {number} concurrency
 * @param {(index:number)=>Promise<void>} task
 */
export async function runPerProvider(targets, concurrency, task) {
  const pools = new Map()
  for (let index = 0; index < targets.length; index += 1) {
    const key = targets[index].providerId || `offer:${index}`
    if (!pools.has(key)) pools.set(key, [])
    pools.get(key).push(index)
  }
  await Promise.all(
    [...pools.values()].map(async (indexes) => {
      let cursor = 0
      const worker = async () => {
        while (cursor < indexes.length) {
          const index = indexes[cursor]
          cursor += 1
          await task(index)
        }
      }
      await Promise.all(
        Array.from({ length: Math.min(concurrency, indexes.length) }, () => worker()),
      )
    }),
  )
}

/**
 * @param {{providerId?:string, offerId?:string, offerIds?:string[], limit?:number, lite?:boolean, cache?:'always'|'auto', onProgress?:Function}} options
 *   lite —— 调用方期望的轻量形态（自动路由轮巡用）；cache:'auto' 时若赶上
 *          缓存补测会被升级成完整形态（4 发），见 autoProbeShape
 *   cache —— 'always'（默认，手动探测）每次都测缓存；'auto'（定时探测与
 *           自动路由轮巡）按 dueForCacheTest 补测：缓存数字超过 2 小时过期的
 *           下一次探测升级全量，其余发 2 发
 * @returns {Promise<Array>} 每个目标的探测结果
 */
export async function runProbes({ providerId, offerId, offerIds, limit = 5, lite = false, cache = 'always', onProgress = null, manual = false } = {}) {
  const emit = (event) => {
    if (typeof onProgress !== 'function') return
    try { onProgress(event) } catch { /* 进度回调失败不影响探测 */ }
  }
  const stage = (index) => {
    const offer = targets[index]
    return {
      type: 'stage',
      index: index + 1,
      total: targets.length,
      offerId: offer?.id || null,
      model: offer?.upstreamName || offer?.modelKey || '',
      site: db.providers.find((p) => p.id === offer?.providerId)?.name || '',
      stage: 'preflight',
      message: '连接站点 / 检查 Key',
    }
  }
  const db = await store.readDb()

  // 探针目标与路由/比价同口径：下线、暂停、忽略的都不探（手动指定 offerId 时也拦，避免定时任务漏网）。
  // 过滤规则唯一实现见 inv.routeableOffers——此前这里漏了 delistedAt，下线模型仍被定时探测白烧额度。
  let targets = inv.routeableOffers(db)
  // 生图/多模态生成模型不进例行探针：它们「测一次」就是真生成一张图，
  // 成本比对话模型高三个数量级，而且探针那套指纹/截断判定对图片没有意义。
  //
  // 实测（本机 db，2026-11-07）：生图探针 1488 条里成功仅 67 条（4.5%），
  // 却烧掉 32,995,096 output token —— 单条最高 1,203,821（图片以 base64 塞在
  // output 里返回）。用户看到账单时以为是自己用掉的，其实主要是例行探测。
  //
  // 手动点名（offerId / offerIds）仍然放行：那是用户明确要这一条的证据。
  const routineProbe = !offerId && !(Array.isArray(offerIds) && offerIds.length > 0)
  if (routineProbe) {
    const skippedImage = []
    targets = targets.filter((o) => {
      if (!isGenerativeMediaModel(o.modelKey || o.upstreamName)) return true
      skippedImage.push(o.modelKey || o.upstreamName)
      return false
    })
    if (skippedImage.length > 0) {
      // 只报一次数量，不逐条刷屏：一轮可能几十条
      console.log(
        `[探测] 跳过 ${skippedImage.length} 条生图/生成类供给（例行探针会真出图，成本极高）`,
      )
    }
  }
  // 余额探底的站不撞墙：例行/自愈探测整站跳过（探了也是 403 白撞一个来回）。
  // 点名 offerId / providerId 是用户显式要证据，仍放行
  if (!offerId && !providerId && !offerIds) {
    const depletedIds = new Set(db.providers.filter(inv.balanceDepleted).map((p) => p.id))
    targets = targets.filter((o) => !depletedIds.has(o.providerId))
  }
  if (offerId) targets = targets.filter((o) => o.id === offerId)
  else if (Array.isArray(offerIds) && offerIds.length > 0) {
    const wanted = new Set(offerIds)
    targets = targets.filter((o) => wanted.has(o.id))
  } else if (providerId) targets = targets.filter((o) => o.providerId === providerId)

  const credentialFor = (offer) =>
    (offer.credentialId && db.credentials.find((c) => c.id === offer.credentialId)) ||
    db.credentials.find(
      (c) => c.providerId === offer.providerId && (c.group || '') === (offer.group || ''),
    ) ||
    db.credentials.find((c) => c.providerId === offer.providerId)

  targets = targets.filter((offer) => credentialFor(offer))
  // 前端点名的 offerIds 照单全收：那是用户按筛选条件勾好的清单，截断会让
  // 「探测所选」悄悄少探。限量只管无差别调用（定时轮巡、老版不带筛选的「探测全部」）。
  if (!offerId && !(Array.isArray(offerIds) && offerIds.length > 0)) targets = targets.slice(0, limit)

  // cache:'auto'（定时探测 + 自动路由轮巡）：每条供给按自己的历史决定这次
  // 发 2 发还是 4 发——缓存数字超过 2 小时过期的这一次升级全量
  const shapeByOffer = new Map()
  if (cache === 'auto') {
    const historyByOffer = new Map()
    for (const record of db.probes || []) {
      if (!record.offerId) continue
      if (!historyByOffer.has(record.offerId)) historyByOffer.set(record.offerId, [])
      historyByOffer.get(record.offerId).push(record)
    }
    for (const offer of targets) {
      const due = dueForCacheTest(historyByOffer.get(offer.id) || [])
      shapeByOffer.set(offer.id, autoProbeShape(due, lite))
    }
  }

  // 并发口径：**每个站点 4 路，不设全局上限**。
  // 站点是限流的最小单位——同一个站的多条供给共享账号和 IP 配额，单站开太大
  // 只会互相打出 429；而站与站之间没有共享配额，就没必要让它们排队。
  // 以前是全局 4 路：站多的时候要一波波等，站少的时候 4 路又空着。
  // 现在按 providerId 分池，每个池最多 4 条同时跑，不同站互不等待。
  const results = new Array(targets.length)

  // 探针花费记账：只按**这一轮自己发的请求**的 usage × 该供给自己的价格算，
  // 口径和概览图的花费同一套（monitor.usageRowCost）。绝不拿站点账单差额
  // 当探针花费——那是全站口径，会把同时段的真实流量全算到探针头上。
  const benchmarks = await bench.readBenchmarks().catch(() => ({}))
  const offerById = new Map(targets.map((offer) => [offer.id, offer]))
  const recordSpendOf = async (record) => {
    const spend = record?.spend
    // requests=0 表示一个请求都没拿到响应（连不上 / 解密失败），没有钱可记
    if (!spend || !(spend.requests > 0)) return
    const offer = offerById.get(record.offerId)
    const cny = offer ? usageRowCost(offer, db.settings, benchmarks, spend) : 0
    // 「花了 token 但算不出钱」（没填价 / 倍率模式没基准价）要单独标记，
    // 不能静默当成 0 混进合计——否则总花费会偏低而没人知道
    const cost = offer ? offerCost(offer, db.settings, benchmarks) : null
    const priced = Boolean(
      cost &&
        (cost.perCall
          ? typeof cost.callPriceCny === 'number'
          : cost.inCnyPerMtok !== null || cost.outCnyPerMtok !== null),
    )
    await recordProbeSpend({
      providerId: record.providerId,
      cny,
      requests: spend.requests,
      priced,
    }).catch(() => {})
  }
  const probeOffer = async (index) => {
    const offer = targets[index]
    emit({ ...stage(index), stage: 'start', message: '开始探测' })
    const provider = db.providers.find((p) => p.id === offer.providerId)
    if (!provider) {
      // 每条提前退出的路径都必须发一条 done 阶段：否则前端这一行会一直停在「连接站点 / 检查 Key」
      emit({ ...stage(index), stage: 'done', ok: false, message: '站点不存在' })
      return
    }
    const credential = credentialFor(offer)
    const apiKey = await inv.revealSecret(credential.id)
    if (!apiKey) {
      results[index] = { offerId: offer.id, providerId: offer.providerId, ok: false, error: 'Key 解密失败' }
      emit({ ...stage(index), stage: 'done', ok: false, message: 'Key 解密失败' })
      return
    }
    // L1/L2 预检（零 token）：DNS/TCP/TLS + /models。连不上或 Key 失效就不发
    // 对话请求——那种站既拿不到结论，又要占满 45 秒并发槽（codexpert 站实测
    // 一轮被拖七分钟）。预检通过才进 L3（真花钱的对话探测）
    emit({ ...stage(index), stage: 'preflight', message: '连接站点 / 检查 Key' })
    const pre = await preflight({ baseUrl: provider.baseUrl, apiKey })
    if (!pre.ok) {
      results[index] = {
        offerId: offer.id,
        providerId: offer.providerId,
        ok: false,
        error: `预检未过（${pre.layer}）：${pre.error}`,
        preflight: { layer: pre.layer, ms: pre.ms, modelCount: pre.modelCount },
        // 被打断在预检层 = 这次**没测到可用性**（生成层根本没跑）。
        // 记下来，score.js 才不会把「连不上」当成「站点不可用」算进分母。
        preflightLayer: pre.layer || 'unknown',
        spend: null,
      }
      // 预检失败提前退出也要把这一行收尾（之前漏了：界面一直停在「连接站点 / 检查 Key」，
      // 直到整轮探测结束 3 秒后直接消失，用户以为卡住了）
      emit({ ...stage(index), stage: 'done', ok: false, message: `预检未过（${pre.layer}）：${pre.error}` })
      return
    }
    const shape = shapeByOffer.get(offer.id) || { lite, withCache: true }
    emit({ ...stage(index), stage: 'requests', message: lite ? '发 2 个请求：指纹/计费、截断' : '发 4 个请求：指纹/计费、截断、缓存×2' })
    const record = await probeModel({
      baseUrl: provider.baseUrl,
      apiKey,
      model: offer.upstreamName,
      timeoutMs: db.settings.probeTimeoutMs || 45000,
      ...shape,
      onStep: (step) => emit({
        ...stage(index),
        stage: 'requests',
        step: step.index,
        steps: step.total,
        message: step.label,
      }),
    })
    record.preflight = { layer: null, ms: pre.ms, modelCount: pre.modelCount }
    // 先只收集结果，落盘在批量网络异常判断之后（见下）
    results[index] = { offerId: offer.id, providerId: offer.providerId, ...record }
    emit({ ...stage(index), stage: 'done', ok: Boolean(record.ok), message: record.ok ? '探测完成' : (record.error || '探测失败') })
  }

  // 按站点分池：每条队伍只跑自己站的供给，池内最多 4 条。
  // 这里不再有全局 cursor——不同站同时开始、同时探测。
  await runPerProvider(targets, PROBE_PER_PROVIDER_CONCURRENCY, probeOffer)

  // ---- 批量网络异常防护：本机断网/代理挂了时，一轮探测会「所有站一起失败」。
  // 那不是站点的问题，写进评分会让几十条供给同时变红（真实踩过：代理断线
  // 造成 9 条 fetch failed；2026-11-07 又踩了一次：同一秒内秋/绿萝/北辰
  // 三家毫无关联的站一起 TLS 超时，53 条供给的评分被这些记录接管）。
  const failed = results.filter((r) => r && r.ok === false)
  const localNetworkOutage = localNetworkOutageOf({
    failed,
    recent: db.probes || [],
    now: Date.now(),
  })
  if (localNetworkOutage) {
    return results.filter(Boolean).map((r) => ({ ...r, skipped: 'local-network-outage' }))
  }

  for (const record of results) {
    if (!record) continue
    if (record.error === 'Key 解密失败') continue // 没有真实探测，不写评分
    const { skipped, ...clean } = record
    await inv.recordProbe({
      ...clean,
      // 手动点的探测（Lite / 全量 / 单条）：标出来，评分侧据此「这一轮失败就直接下结论」，
      // 不用凑满 3 个样本（否则点一次只得到「证据不足」，这一轮探测等于白探）
      ...(manual ? { manual: true } : {}),
      modelKey: targets.find((t) => t.id === record.offerId)?.modelKey,
    })
    await recordSpendOf(record)
  }
  return results.filter(Boolean)
}