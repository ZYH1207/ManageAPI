/**
 * 自动路由（一键接管）：智能决策页的开关，权限在决策侧重之上。
 *
 * 开着的时候，网关不再理会客户端请求里的 model 字段——不管它要什么模型、
 * 换成什么模型，一律改派「当前决策档位下全场最优的那个模型」：
 *   1. 每个模型先取它自己准入通过的最优供给（口径与网关派活完全同一份：
 *      selectCandidates + admissionOf，慢速 / 可疑 / 冷却中照样不登场）
 *   2. 再按 settings.decisionMode 的标量（tierMetricOf）跨模型比，最小者胜
 *   3. 模型归属哪个站、哪个分组一律不管——决策侧重只回答「谁最好」
 *
 * 防抖（迟滞）：新冠军只比现役好一点点时**不换**。反复横跳对用户的干扰
 * （客户端上下文里模型突然变了）远大于那一点收益，所以只有当新模型的
 * 指标比现役好出 SWITCH_GAIN（15%）以上，或者现役的供给全下线了，才切换。
 * 切档（decisionMode 变更）是用户的显式意图，走 force 重选，不受迟滞约束。
 *
 * 故障转移（core/gateway/failover.js）：外部监控上报的真实故障比探针准——被命中的
 * 供给直接失去「最优」资格（哪怕探针说它健康）。现役因此被摘时立刻换人
 * （reason='failover'，不受迟滞约束：真故障不等人），并记住 failoverFrom。
 * 故障到期后供给自动恢复参选；若它仍是全场第一，提回来（reason=
 * 'fault-recovery'，同样不受迟滞约束——重回第一本身就是明确信号）；
 * 若已让位给更好的，回提作废，正常竞争。
 *
 * 边界：只接管付费池。免费入口（/free/v1 或 free/ 前缀）保持原行为——
 * 把免费请求偷偷改派到付费模型等于静默扣钱，这个项目明令禁止。
 *
 * 谁来决定开不开：除了界面上的开关，**客户端也能拨**（2026-10-29 定）。
 * 网关模型清单里常驻一个虚拟模型 AutoThink，其余是全场供给——
 * 客户端点 AutoThink = 请求接管（AUTO_ROUTE 打开且立刻挑一次），
 * 点别的模型 = 不再接管，就按那个模型派活。这样在本机换模型不用反复改 Key。
 * 关掉接管时钉住当前模型（`settings.pinnedModelKey`，见 daemon/server.js）：
 * 客户端行为只负责「拨开关」，不该顺带改变派的谁。
 *
 * 纯函数约定：pickAutoRoute 只读 db、不写 db（网关热路径拿到的是共享缓存对象，
 * 「下游只读不改」），切换结果由调用方决定要不要经 store.mutate 落盘。
 */
import { selectCandidates } from './router.js'
import { normalizeModelKey, modelIdentityKey, routeableOffers, pinnedOfferIdOf, manualOrderOf } from '../model/inventory.js'
import { normalizeDecisionMode, tierMetricOf } from './decision-mode.js'
import { splitOffers } from '../pricing/free.js'
import { faultMatcher } from './failover.js'
import { applyAffinity, readAffinity } from './affinity.js'
import { routingTargetOf } from './route-groups.js'

/** 新模型至少要比现役好这个比例才值得切换（0.15 = 好 15% 以上） */
export const AUTO_ROUTE_SWITCH_GAIN = 0.15

/**
 * 网关模型清单里那个虚拟模型的名字：客户端选中它 = 让网关接管。
 *
 * 为什么是「虚拟模型」而不是一个自定义参数：客户端（Codex / Claude Code / 各类
 * 桌面端）只认模型清单里的 id，改配置要重启、要重登、要重填 Key。清单里摆一个
 * AutoThink 之后，「换 Key / 改 base_url」这件事就不必反复做了——在客户端下拉里
 * 点一下就是拨开关（见 daemon/server.js#handleChatCompletions）。
 */
export const AUTO_THINK_MODEL = 'AutoThink'

/**
 * 客户端能不能通过点名一个虚拟模型来拨自动路由（AutoThink）——**暂时关掉**。
 *
 * 与 daemon/server.js 里的 /v1/models 清单是同一个开关：清单里不露那个虚拟模型，
 * 网关也不认它的点名。两边必须同一份判定，只关一边会得到「清单里看得到、点了没反应」
 * 或「看不见、但手写 model:AutoThink 居然能开」，两种都更让人糊涂。
 *
 * 为什么关（2026-10-30）：接管会在模型之间反复切，而模型的 KV 缓存是绑在
 * 模型+上游分组上的——每换一次，客户端那几十万 token 上下文就要重新算一遍，
 * 缓存命中率暴跌，省下的差价远不够赔变慢与缓存重建。路由逻辑改好后再打开。
 *
 * 只关「客户端拨开关」：面板开关（PATCH /api/settings autoRouteEnabled）、
 * 挑选/迟滞/轮巡/漂移转移全部保留，测试照旧打它们。
 */
export const AUTO_ROUTE_CLIENT_SWITCH = false

/**
 * 这个名字算不算「要接管」。写法宽容一点：AutoThink / auto-think / AUTO THINK
 * 都算——客户端有时自己会做一次归一化，没必要为此报 404。
 *
 * 边界：如果某家站真的有个叫 AutoThink 的模型（极不可能），调用方必须先用
 * 「清单里有没有同名的真供给」把虚拟模型让开，不能把它遮住。
 */
export function isAutoThinkModel(name) {
  const flat = String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[-_\s]+/g, '')
  return flat === AUTO_THINK_MODEL.toLowerCase()
}

/**
 * 一个请求到底算什么：虚拟开关，还是真有这么个模型的点名单。
 *
 * 判定只有一份（网关和测试都走这里）：名字长得像 AutoThink **且** 全场没有
 * 同身份的真供给 → 'virtual'（拨开关）；否则 'real'（当普通模型名走）。
 * 少这一步，某家站真有个 AutoThink 时就会永远点不到它。
 *
 * @param {string} name 客户端请求的 model（已剥掉 free/ 前缀）
 * @param {Array} offers 参与判定的供给（付费 + 免费都要算，真供给优先）
 */
export function autoThinkIntent(name, offers) {
  if (!isAutoThinkModel(name)) return 'real'
  // 比的是同一个宽容判定，不是身份键：身份键不会把 AutoThink 与 auto-think 归到一起
  // （那两条规则只抹版本号与日期，不抹单词间的连接符），拿它比会漏掉变体写法
  const hasReal = (offers || []).some((offer) =>
    isAutoThinkModel(offer.modelKey || offer.upstreamName),
  )
  return hasReal ? 'real' : 'virtual'
}

/** settings.autoRoute 的缺省形状（store.js 的 settings 默认值也引用这一份口径） */
/** 组的「会话保持」→ 缓存亲和的 mode id（同一套语义，两个入口） */
function sessionKeepToAffinity(keep) {
  const key = String(keep || '').trim()
  return ['auto', 'session', 'turn', 'off', 'strict'].includes(key) ? key : 'auto'
}

export function defaultAutoRoute() {
  return { enabled: false, modelKey: null, offerId: null, pickedAt: null, reason: null, failoverFrom: null, scope: [] }
}

/** 任意输入 → 完整形状；字段缺失补默认，多出来的字段丢弃 */
export function normalizeAutoRoute(value) {
  const raw = value && typeof value === 'object' ? value : {}
  return {
    enabled: Boolean(raw.enabled),
    modelKey: typeof raw.modelKey === 'string' && raw.modelKey ? raw.modelKey : null,
    offerId: typeof raw.offerId === 'string' && raw.offerId ? raw.offerId : null,
    pickedAt: typeof raw.pickedAt === 'string' && raw.pickedAt ? raw.pickedAt : null,
    reason: typeof raw.reason === 'string' && raw.reason ? raw.reason : null,
    // 因故障转移让位的模型：故障到期且重回全场第一时提回来（见 pickAutoRoute）
    failoverFrom: typeof raw.failoverFrom === 'string' && raw.failoverFrom ? raw.failoverFrom : null,
    // 接管范围（决策页分组上的加号勾选）：空数组 = 全场所有模型都参选；
    // 非空 = 只在勾选的模型里挑。存的是比价分组键（身份键口径）
    scope: Array.isArray(raw.scope)
      ? [...new Set(raw.scope.filter((key) => typeof key === 'string' && key.trim()))]
      : [],
    // 缓存亲和档位（core/gateway/affinity.js）。空 = 默认档（缓存新鲜就钉住）
    affinity: typeof raw.affinity === 'string' && raw.affinity ? raw.affinity : '',
    // 每段对话上次由谁服务（对话指纹 → 记录）。上限见 AFFINITY_MAX_CONVERSATIONS
    conversations: raw.conversations && typeof raw.conversations === 'object'
      && !Array.isArray(raw.conversations)
      ? raw.conversations
      : {},
  }
}

/** 从 settings 里读亲和档位（空 = 默认档）。 */
function affinityModeOf(settings) {
  const raw = settings?.autoRoute
  return raw && typeof raw === 'object' && typeof raw.affinity === 'string' ? raw.affinity : ''
}

/** 对话记录表的上限。个人使用几十段就够，多了只占 db 体积。 */
export const AFFINITY_MAX_CONVERSATIONS = 200

/**
 * 落一段对话的服务记录（mutate 回调里用）。
 *
 * 为什么要淘汰：db.json 已经是 MB 级，而 conversations 每条几百字节。
 * 不设上限的话，长期使用会慢慢把它撑大。按 `at` 最旧淘汰。
 */
export function recordAffinity(settings, fingerprint, record) {
  if (!fingerprint || !record?.offerId) return null
  const state = normalizeAutoRoute(settings.autoRoute)
  const table = { ...state.conversations, [fingerprint]: record }
  const keys = Object.keys(table)
  if (keys.length > AFFINITY_MAX_CONVERSATIONS) {
    keys.sort((a, b) => Number(table[a]?.at ?? 0) - Number(table[b]?.at ?? 0))
    for (const k of keys.slice(0, keys.length - AFFINITY_MAX_CONVERSATIONS)) delete table[k]
  }
  settings.autoRoute = { ...state, conversations: table }
  return table
}

/**
 * 取一段对话的服务记录。
 * 注意：与 affinity.js 的 readAffinity 不是同一件事 —— 那个读的是
 * 内存里的 settings 快照，这个负责先 normalize。两个名字相近是刻意的：
 * 调用方按「我要从 settings 里读一段对话」来记即可。
 */
export function readConversation(settings, fingerprint) {
  if (!fingerprint) return null
  const state = normalizeAutoRoute(settings?.autoRoute)
  return state.conversations[fingerprint] ?? null
}

/**
 * 全场挑选（纯函数）。
 *
 * @returns {{modelKey, offerId, providerId, providerName, upstreamName, group,
 *            metric, switched, reason} | null}
 *   reason：'initial' 第一次挑选 / 'gain' 新冠军好出迟滞阈值 / 'unavailable'
 *   现役供给全下线被迫换 / 'mode-change' 用户切了档位（force） / 'keep' 现役够好不换
 *   switched=true 时调用方应把结果落盘（modelKey/offerId/pickedAt/reason）；
 *   reason='keep' 时返回的仍是现役（或当前最优的现役）信息，不改记录。
 *   整个池子连一个能登场的模型都没有时返回 null——调用方按原模型走正常
 *   报错流程（admissionFailure 的人话文案比这里能编的都准）。
 */
export function pickAutoRoute(db, {
  scores,
  benchmarks,
  force = false,
  driftDemoted = null,
  // 缓存亲和：这一段对话的指纹，以及它是否还在同一个 turn 内。
  // 不传 fingerprint 时行为与旧版完全一致（不做亲和）—— 保证既有调用方不受影响。
  fingerprint = null,
  withinTurn = false,
} = {}) {
  const settings = db.settings || {}
  const record = normalizeAutoRoute(settings.autoRoute)
  // 范围与档位的唯一来源（2026-11-02 加入路由组）：
  //   有生效组 → 用组的 models + 组的算法档
  //   没有组   → 用旧的 autoRoute.scope + settings.decisionMode
  // 这样老配置继续有效，新功能也不必在判定层留分支。
  const target = routingTargetOf(settings.routeGroups, record, settings)
  const mode = target.decisionMode ? normalizeDecisionMode(target.decisionMode) : normalizeDecisionMode(settings.decisionMode)
  const pools = splitOffers(routeableOffers(db), benchmarks)
  // 「免费优先」：组级开关。默认只看付费池（与旧行为一致），
  // 开了之后免费供给也进候选，且它们的 metric 会被打折让它排前面。
  const paid = target.freeFirst ? [...pools.free, ...pools.paid] : pools.paid
  // 外部监控上报的真实故障：命中即失去「最优」资格（探针的准入判定不受影响）
  const isFaulted = faultMatcher(db.failover)
  // 「最少使用」用的近期已用量：从 offerStats 的最近 N 个小时桶聚合。
  // 为什么限定近期而不是全 30 天：全期总量是历史沉淀，一个站用了两周
  // 会让它永远排最后；「最少使用」要的是「最近谁被用得少」，才谈得上均摊。
  const usedByOffer = (() => {
    if (!target.usedFirst) return null
    const RECENT_HOURS = 24
    const cutoff = new Date(Date.now() - RECENT_HOURS * 3600_000).toISOString().slice(0, 13)
    const acc = new Map()
    for (const [key, v] of Object.entries(db.offerStats || {})) {
      const bar = key.indexOf('|')
      if (bar < 0) continue
      const offerId = key.slice(0, bar)
      const hour = key.slice(bar + 1)
      if (hour < cutoff) continue
      const used = (Number(v?.inputTokens) || 0) + (Number(v?.outputTokens) || 0)
      acc.set(offerId, (acc.get(offerId) || 0) + used)
    }
    return acc
  })()
  const usageForOffer = (offerId) => (usedByOffer ? usedByOffer.get(offerId) || 0 : 0)

  // 接管范围：target.scope=null 表示全场；非空 = 只在其中挑。
  // 范围存的是决策页的分组键（身份键口径），byModel 的键是存储键口径，
  // 两边都过一遍 modelIdentityKey 再比——不然用户勾了「deepseek-4.1-flash」
  // 却勾不住站点写成「deepseek-v4.1-flash」的供给
  const scopeIds = target.scope
    ? new Set(target.scope.map((key) => modelIdentityKey(key, settings.modelAliases) || key))
    : null
  const inScope = (key) =>
    !scopeIds || scopeIds.has(modelIdentityKey(key, settings.modelAliases) || key)

  // 同一个模型的供给只在该模型自己的分片里过一遍 selectCandidates：
  // 每条供给全程只被扫一次，总量 O(供给数)，不会随模型数量平方膨胀
  const byModel = new Map()
  for (const offer of paid) {
    const key = offer.modelKey || normalizeModelKey(offer.upstreamName)
    if (!key) continue
    if (!inScope(key)) continue
    if (!byModel.has(key)) byModel.set(key, [])
    byModel.get(key).push(offer)
  }

  let best = null // { modelKey, row, metric }
  let current = null // 现役模型此刻的最优行
  let currentFaulted = false // 现役模型是因故障被摘（区别于供给下线）
  let failoverBack = null // failoverFrom 的模型故障到期后的最优行
  // 组的成员顺序（「按顺序」「用完再换」要用）：把 byModel 的遍历顺序固定成
  // 用户排的那个顺序。Map 保插入顺序，所以重排 byModel 即可。
  if (target.orderFirst && target.scope) {
    const ordered = new Map()
    for (const key of target.scope) {
      const ident = modelIdentityKey(key, settings.modelAliases) || key
      for (const [k, v] of byModel) {
        if ((modelIdentityKey(k, settings.modelAliases) || k) === ident) {
          ordered.set(k, v)
          break
        }
      }
    }
    // 没被组显式列出的（不该有，但别丢）兜底追加
    for (const [k, v] of byModel) if (!ordered.has(k)) ordered.set(k, v)
    byModel.clear()
    for (const [k, v] of ordered) byModel.set(k, v)
  }

  for (const [modelKey, offers] of byModel) {
    const rows = selectCandidates({
      offers,
      providers: db.providers,
      credentials: db.credentials,
      scores,
      benchmarks,
      settings,
      model: modelKey,
      // 手动顺序只改「先试谁」，不改变准入——和网关派活同一口径
      // 手动顺序与勾选同一口径（inv.manualOrderOf），别自己再拼一份键
      order: manualOrderOf(db, modelKey),
      isFaulted,
    })
    // 「最优」必须同时过准入和无故障：故障转移的供给哪怕探针说健康也不参选。
    // 漂移转移（daemon/drift-watcher.js）降级的供给同理——真实负载下比自己的
    // 基线差出阈值的站，探针分再好也不当「最优」，但准入不受影响（绝境兜底仍可用）
    const winner = rows.find(
      (row) =>
        row.admission?.ok &&
        !row.faulted &&
        !(driftDemoted && driftDemoted.has(row.offer.id)),
    )
    // 手动档：用户在当前模型的候选里勾了某一条供给 → 组内只认它。
    // 这不是「客户端点名」（那是请求里的 model），是面板里的人工指定。
    // 查找走 inv.pinnedOfferIdOf：本文件以前自己拼一份键（身份键 → 原样键），
    // 与页面/网关那份写法不同，勾选在「手动」档里会认不出——同族 bug 的第三处。
    if (target.manualPick) {
      const want = pinnedOfferIdOf(db, modelKey)
      if (want) {
        const hit = rows.find((row) => row.offer.id === want && row.admission?.ok)
        if (hit) {
          // 人工指定**优先于一切**（包括已经算出的冠军）：这就是「手动」的意义。
          // 所以无条件覆盖，不是「只在还没冠军时才设」——后者在遍历顺序上
          // 依赖运气（谁先被扫到谁赢），实测踩到过。
          best = { modelKey, row: hit, metric: tierMetricOf(hit, mode) }
          continue
        }
        // 勾的那条不可用：不硬派它（会直接失败），继续正常竞争
      }
    }

    if (modelKey === record.modelKey) {
      current = winner ? { modelKey, row: winner, metric: tierMetricOf(winner, mode) } : null
      // 有供给、能登场，但全被故障上报摘了 → 是「故障转移」，不是「下线」
      currentFaulted = !winner && rows.some((row) => row.admission?.ok && row.faulted)
    }
    if (record.failoverFrom && modelKey === record.failoverFrom) {
      // 故障到期（到期记录已被 expire 标记，不在这里面）→ 有 winner 就是恢复参选了
      failoverBack = winner ? { modelKey, row: winner, metric: tierMetricOf(winner, mode) } : null
    }
    if (!winner) continue
    let metric = tierMetricOf(winner, mode)
    // 按权重：权重越高越优先。metric 是「越小越好」，所以除以权重。
    // 权重 2 的模型 effective metric 变成一半 → 自然胜出，形成分流比例。
    if (target.weighted) {
      const ident = modelIdentityKey(modelKey, settings.modelAliases) || modelKey
      const w = Number(target.weights?.[ident]) || Number(target.weights?.[modelKey]) || 1
      if (w > 0 && Number.isFinite(metric)) metric = metric / w
    }
    // 最少使用：按「近期已用 token」升序。用得少的 metric 被压低，
    // 自然先上——达到均摊负载的效果，且数据来自本机账本（不依赖站点接口）。
    if (target.usedFirst) {
      const used = usageForOffer(winner.offer.id)
      if (Number.isFinite(metric)) {
        // 把 0..∞ 的用量映射成 1..2 的惩罚因子：用得越多、罚得越重，
        // 但不至于让「用量大但极便宜」的站永远排不上（最多罚一倍）。
        const penalty = 1 + Math.min(1, used / 5_000_000)
        metric = metric * penalty
      }
    }
    // 免费优先：免费供给的 metric 直接打一折，压过同条件下的付费项。
    // 用 0.1 而不是 0：0 会让所有免费项并列第一，反而失去排序。
    if (target.freeFirst && pools.free.includes(winner.offer)) {
      if (Number.isFinite(metric)) metric = metric * 0.1
    }
    // 「按顺序 / 用完再换」：成员顺序就是优先级，第一个能用的直接胜出，
    // 不做跨模型比分数——否则「按顺序」跟「智能」没区别，用户排的顺序白排了。
    if (target.orderFirst) {
      if (!best) best = { modelKey, row: winner, metric }
      continue
    }
    if (!best || metric < best.metric) best = { modelKey, row: winner, metric }
  }

  // 全场没有一个能登场的模型：交回调用方走正常报错，记录原样保留
  if (!best) return null

  // 故障回提：让位的模型故障到期且重回全场第一 → 提回来，不受迟滞约束。
  // 若它已不是第一（让位期间别人更优），回提作废，failoverFrom 清掉，正常竞争
  const recoveredBack = Boolean(
    record.failoverFrom &&
      record.failoverFrom !== record.modelKey &&
      failoverBack &&
      best.modelKey === record.failoverFrom,
  )

  // 现役还在、不是强制重选、也不是故障回提：好得不多就不折腾（迟滞）
  if (current && !force && !recoveredBack) {
    const gainRatio = current.metric > 0 ? (current.metric - best.metric) / current.metric : 1
    if (best.modelKey !== record.modelKey && gainRatio < AUTO_ROUTE_SWITCH_GAIN) {
      best = current
    }
  }

  // 推导切换原因：记录里没有 → 首次；切档（force）→ 用户显式意图；
  // 现役被故障摘掉 → 故障转移；现役模型已无可用供给 → 被迫换；
  // 现役还在但新冠军好出迟滞阈值 → 正常择优。
  // switched 的判定永远以 modelKey 是否变化为准，reason 只是给人看的注脚
  const switched = best.modelKey !== record.modelKey
  // 现役供给被漂移降级（同模型换供给或换模型都算转移）：Watcher 会把 reason
  // 覆写成 drift-failover，这里只负责把「现役没了是因为降级」从 unavailable 区分开
  const currentDemoted = Boolean(driftDemoted && record.offerId && driftDemoted.has(record.offerId))
  let reason = 'keep'
  if (recoveredBack && switched) reason = 'fault-recovery'
  else if (switched) {
    if (!record.modelKey) reason = 'initial'
    else if (force) reason = 'mode-change'
    else if (currentFaulted) reason = 'failover'
    else if (!current && currentDemoted) reason = 'drift-failover'
    else if (!current) reason = 'unavailable'
    else reason = 'gain'
  }
  // failoverFrom 的记账：因故障让位 → 记下让位对象；故障到期但没抢回第一 →
  // 回提作废；重回第一（上面已换过去）→ 记账完成。其余情况原样保留
  let failoverFrom = record.failoverFrom
  if (reason === 'failover') failoverFrom = record.modelKey
  else if (reason === 'fault-recovery' || (failoverFrom && failoverBack)) failoverFrom = null

  // ── 缓存亲和：回答「谁最好」之后，再回答「要不要为了缓存忍一下」 ──
  //
  // 必须在迟滞之后：迟滞管「别乱切」，亲和管「为了缓存可以一直不切」。
  // 顺序是「先算最优，再问亲和是否否决」。
  if (fingerprint) {
    const record = readAffinity(settings, fingerprint)
    const fused = applyAffinity({
      pick: {
        modelKey: best.modelKey,
        offerId: best.row.offer.id,
        providerId: best.row.offer.providerId,
        providerName: best.row.provider?.name ?? null,
        upstreamName: best.row.offer.upstreamName,
        group: best.row.offer.group || '',
        metric: best.metric,
      },
      record,
      // 路由组的「轮流」档强制关闭亲和（Magpie 的 Rotate）：每次重挑。
      // 只影响这一单的判定，不改用户存的 affinity 设置——
      // 否则用户在决策页选的档位会被一次路由组切换静默改掉。
      // 会话保持的优先级：组的 forceOff（轮流）> 组的 sessionKeep > 全局亲和档。
      // sessionKeep 存的是 key（'auto'/'session'/'turn'/'off'/'strict'），
      // 与 affinity 的模式 id 一一对应（见 route-groups.js 的 SESSION_KEEP_OPTIONS）。
      mode: target.forceOff
        ? 'off'
        : target.group?.sessionKeep
          ? sessionKeepToAffinity(target.group.sessionKeep)
          : affinityModeOf(settings),
      withinTurn: target.forceOff ? false : withinTurn,
      now: Date.now(),
    })
    if (fused.held && fused.pick) {
      return {
        modelKey: fused.pick.modelKey,
        offerId: fused.pick.offerId,
        providerId: fused.pick.providerId,
        providerName: fused.pick.providerName,
        upstreamName: fused.pick.upstreamName,
        group: fused.pick.group,
        metric: fused.pick.metric,
        bestOfferId: fused.pick.bestOfferId ?? null,
        heldForCache: true,
        switched: false,
        reason: fused.pick.reason ?? 'cache',
        why: fused.pick.why ?? '',
        failoverFrom,
      }
    }
  }

  return {
    modelKey: best.modelKey,
    offerId: best.row.offer.id,
    providerId: best.row.offer.providerId,
    providerName: best.row.provider?.name ?? null,
    upstreamName: best.row.offer.upstreamName,
    group: best.row.offer.group || '',
    metric: best.metric,
    switched,
    reason,
    failoverFrom,
  }
}

/**
 * 打开接管（mutate 回调里用）：保留已有记录（scope / modelKey / failoverFrom）。
 * 单独一个函数是为了「客户端点名 AutoThink」和 UI 开关走同一条路，不各写一遍。
 */
export function enableAutoRoute(settings) {
  settings.autoRoute = { ...normalizeAutoRoute(settings.autoRoute), enabled: true }
  return settings.autoRoute
}

/**
 * 关闭接管（mutate 回调里用）。
 *
 * 清掉挑选记录（modelKey / offerId / pickedAt / reason / failoverFrom）：那只是
 * 接管期间的临时状态，关了还留着会让人以为它还在生效。
 * **但保留 scope**：接管范围是用户在决策页一个个勾出来的偏好，不是接管结果；
 * 现在客户端切一下模型就会关一次接管（见 daemon/server.js），要是每次顺手
 * 把 scope 抹了，用户勾的范围一天掉八遍。
 */
export function disableAutoRoute(settings) {
  const record = normalizeAutoRoute(settings.autoRoute)
  settings.autoRoute = { ...defaultAutoRoute(), enabled: false, scope: record.scope }
  return settings.autoRoute
}

/** 把挑选结果写回 settings.autoRoute 的落盘形状（mutate 回调里用） */
export function applyAutoRoutePick(settings, pick) {
  const record = normalizeAutoRoute(settings.autoRoute)
  settings.autoRoute = {
    ...record,
    modelKey: pick.modelKey,
    offerId: pick.offerId,
    pickedAt: new Date().toISOString(),
    reason: pick.reason,
    failoverFrom: pick.failoverFrom !== undefined ? pick.failoverFrom : record.failoverFrom,
  }
  return settings.autoRoute
}
