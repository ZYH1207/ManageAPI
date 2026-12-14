/**
 * 账单实测价索引：从 `db.ledger` 现算「每个模型、每个站的真实实付单价」。
 *
 * ## 为什么不把单价写进 offer
 *
 * `db.ledger` 的粒度是 **(provider, day, model, group)** 四元组，而 `offer` 是静态行——
 * 一对多。写进 offer 就必须回答「存哪一天、多天怎么合并、多久算过期」，等于在静态行上
 * 放一份**会漂的副本**。本项目头号 bug 类型就是同一口径两处各写一份（审计已经抓到 4 组）。
 * 所以本模块只做「现算」：一个真源 `db.ledger`，零副本。
 *
 * ## 折扣必须按模型算，不能按站
 *
 * 实测 rapid 站同一天：`deepseek-v4.1-flash` 折扣 0.0800，`deepseek-v4.1-flash-1017-cyber`
 * 0.8000——**差 10 倍**。任何「一个站一个系数」的实现都会错一半。所以索引按
 * `identityKey(model)` 建，站点维度只是它下面的一个切片（`byProvider`）。
 *
 * ## 币种为什么不参与
 *
 * 账单的分子分母来自**同一次记账**（分项成本 ÷ token＝原价，actual_cost ÷ total_cost＝折扣），
 * 比值里币种自己消掉了。这正是它比标价可靠的原因：不需要判断「USD 到底是美元还是人民币」。
 * 所以本模块产出的 `discount` 是纯比值，`listedIn`/`in` 都按站点记账单位。
 *
 * ## 只信明细
 *
 * 单价一律从明细行算，绝不用「站点声明的 total」。真实案例：某账户站点侧 839 次、
 * 我们只记 337 条（同账号还有别的客户端在用），拿总数当分母会把别人的消费算到自己头上。
 */

import { identityKey } from '../model/model-name.js'

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}
const round6 = (v) => (v === null || v === undefined ? null : Math.round(v * 1e6) / 1e6)

/** 'YYYY-MM-DD' 的日期减法，返回相差天数（a 晚于 b 为正） */
function daysBetween(a, b) {
  const ta = Date.parse(`${a}T00:00:00Z`)
  const tb = Date.parse(`${b}T00:00:00Z`)
  if (!Number.isFinite(ta) || !Number.isFinite(tb)) return Number.POSITIVE_INFINITY
  return Math.round((ta - tb) / 86400000)
}

/** today 的 'YYYY-MM-DD'（本地时区，与 ledger 的 day 字段同一口径） */
export function dayKeyOf(date = new Date()) {
  const d = date instanceof Date ? date : new Date(date)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/**
 * 从明细里学习「属于我们的 api_key_id」白名单。
 *
 * 站点明细每条带 `api_key_id`（sub2api 系 44 字段里就有，代码里以前从没用过）。
 * 首次采集没有白名单时，把当天出现过的 id 全收下；之后只聚合白名单内的记录，
 * 这样同账号别的客户端（真实案例：pojia 有 502 次外部调用）不会混进我们的价。
 *
 * @param {Array} items 当天明细
 * @param {string[]} known 已知白名单
 * @returns {string[]} 合并后的白名单（只增不删：换 key 时旧 id 还要能读历史）
 */
export function learnUsageKeyIds(items, known = [], allowedIds = undefined) {
  const out = Array.isArray(known) ? known.map(String) : []
  // allowedIds 是调用方「从本 provider credential 反查出来的站点令牌 id」。
  //   undefined → 老调用/测试：按历史行为合并（daemon 生产路径不会用它）
  //   null      → 认不出自家 key（无管理令牌 / 令牌列表读不到）：**一条都不学**，
  //               也不能清空旧名单（清空＝不过滤，反而把外部用量全收进来）
  //   []        → 认了但一把都没匹配上：同样不学、不擦
  //   非空数组  → 权威名单：只保留这批（顺手清掉以前首轮误学进来的外部 id）
  if (allowedIds === null) return out
  if (Array.isArray(allowedIds)) {
    if (allowedIds.length === 0) return out
    return [...new Set(allowedIds.map(String))]
  }
  for (const it of items || []) {
    const id = it && it.api_key_id !== undefined && it.api_key_id !== null ? String(it.api_key_id) : ''
    if (id && !out.includes(id)) out.push(id)
  }
  return out
}

/**
 * 按白名单过滤明细。白名单为空 = 还没学到（首轮），不过滤。
 * @param {Array} items
 * @param {string[]} keys
 */
export function filterByUsageKeys(items, keys) {
  const list = Array.isArray(keys) ? keys.filter(Boolean).map(String) : []
  if (list.length === 0) return Array.isArray(items) ? items.slice() : []
  return (items || []).filter((it) => {
    const id = it && it.api_key_id !== undefined && it.api_key_id !== null ? String(it.api_key_id) : ''
    return !id || list.includes(id) // 没有 api_key_id 的站点（老版本）照收，不然全被过滤掉
  })
}

/**
 * 建索引：`Map<identityKey, 汇总>`。
 *
 * @param {object} db
 * @param {{days?: number, aliases?: object, now?: Date}} options
 *   days：只看最近几天（默认 7）；越界/未来日期的数据会被忽略
 */
export function buildBilledIndex(db, { days = 7, aliases = null, now = new Date() } = {}) {
  const today = dayKeyOf(now)
  const windowDays = Math.max(1, Number(days) || 7)
  const index = new Map()
  // 归一化口径**只写一份**：建索引和查表都用它。以前查表另写 `identityKey(name, {})`，
  // 别名表没带过去，两边口径不一致 → 该命中的命不中（实测覆盖率从 80 掉到 53 的主因）
  const identify = (name) => identityKey(String(name || ''), aliases || {}) || String(name || '')
  Object.defineProperty(index, 'identify', { value: identify, enumerable: false })
  const ledger = db && db.ledger && typeof db.ledger === 'object' ? db.ledger : {}

  for (const [providerId, dayMap] of Object.entries(ledger)) {
    if (!dayMap || typeof dayMap !== 'object') continue
    for (const [day, entry] of Object.entries(dayMap)) {
      const age = daysBetween(today, String(day || ''))
      if (!Number.isFinite(age) || age < 0 || age >= windowDays) continue
      const rows = entry && Array.isArray(entry.rows) ? entry.rows : []
      for (const row of rows) {
        // 非 token 计费（按张生图 / 按次）单价无意义，混进比值会得出假结论
        if (!row || row.billUnit !== 'token') continue
        const model = String(row.model || '').trim()
        if (!model) continue
        const key = identify(model)
        let agg = index.get(key)
        if (!agg) {
          agg = {
            key,
            in: 0, out: 0, cacheRead: 0,
            listedIn: 0, listedOut: 0,
            actualCost: 0, totalCost: 0, requests: 0, tokens: 0,
            days: 0, lastDay: '',
            byProvider: new Map(),
            // token 加权：分子是「单价 × 该分项 token」，分母是**该分项自己的 token 数**。
            // 绝不能拿总 token 当分母——输入/输出/缓存的数量级差好几个数量级
            _wIn: 0, _tIn: 0, _wOut: 0, _tOut: 0, _wCache: 0, _tCache: 0,
            _wListedIn: 0, _tListedIn: 0, _wListedOut: 0, _tListedOut: 0,
          }
          index.set(key, agg)
        }
        const inTok = num(row.inputTokens)
        const outTok = num(row.outputTokens)
        const cacheTok = num(row.cacheReadTokens)
        if (row.effIn !== null && row.effIn !== undefined && inTok > 0) {
          agg._wIn += num(row.effIn) * inTok
          agg._tIn += inTok
        }
        if (row.effOut !== null && row.effOut !== undefined && outTok > 0) {
          agg._wOut += num(row.effOut) * outTok
          agg._tOut += outTok
        }
        if (row.effCacheRead !== null && row.effCacheRead !== undefined && cacheTok > 0) {
          agg._wCache += num(row.effCacheRead) * cacheTok
          agg._tCache += cacheTok
        }
        if (row.baseIn !== null && row.baseIn !== undefined && inTok > 0) {
          agg._wListedIn += num(row.baseIn) * inTok
          agg._tListedIn += inTok
        }
        if (row.baseOut !== null && row.baseOut !== undefined && outTok > 0) {
          agg._wListedOut += num(row.baseOut) * outTok
          agg._tListedOut += outTok
        }

        agg.actualCost += num(row.actualCost)
        agg.totalCost += num(row.totalCost)
        agg.requests += num(row.requests)
        agg.tokens += num(row.totalTokens)
        if (!agg.lastDay || day > agg.lastDay) agg.lastDay = day

        // 站点切片：同一个模型在不同站的折扣可能完全不同（rapid 内部就差 10 倍）
        let site = agg.byProvider.get(providerId)
        if (!site) {
          site = { providerId, in: 0, out: 0, cacheRead: 0, actualCost: 0, totalCost: 0, requests: 0, days: new Set(), byGroup: new Map() }
          agg.byProvider.set(providerId, site)
        }
        site.actualCost += num(row.actualCost)
        site.totalCost += num(row.totalCost)
        site.requests += num(row.requests)
        site.days.add(day)
        if (row.effIn !== null && row.effIn !== undefined && inTok > 0) {
          site._wIn = (site._wIn || 0) + num(row.effIn) * inTok
          site._tIn = (site._tIn || 0) + inTok
        }
        if (row.effOut !== null && row.effOut !== undefined && outTok > 0) {
          site._wOut = (site._wOut || 0) + num(row.effOut) * outTok
          site._tOut = (site._tOut || 0) + outTok
        }
        if (row.effCacheRead !== null && row.effCacheRead !== undefined && cacheTok > 0) {
          site._wCache = (site._wCache || 0) + num(row.effCacheRead) * cacheTok
          site._tCache = (site._tCache || 0) + cacheTok
        }

        // 分组切片：同一模型在不同分组的倍率不同，标价也按分组给。
        // 只按模型聚合会把 A 组的实付价贴到 B 组的供给上——同一模型挂多组时必错。
        const groupName = String(row.group || '').trim()
        if (groupName) {
          let g = site.byGroup.get(groupName)
          if (!g) {
            g = { group: groupName, in: 0, out: 0, cacheRead: 0, actualCost: 0, totalCost: 0, requests: 0, days: new Set(), lastDay: '' }
            site.byGroup.set(groupName, g)
          }
          g.actualCost += num(row.actualCost)
          g.totalCost += num(row.totalCost)
          g.requests += num(row.requests)
          g.days.add(day)
          if (!g.lastDay || day > g.lastDay) g.lastDay = day
          if (row.effIn !== null && row.effIn !== undefined && inTok > 0) {
            g._wIn = (g._wIn || 0) + num(row.effIn) * inTok
            g._tIn = (g._tIn || 0) + inTok
          }
          if (row.effOut !== null && row.effOut !== undefined && outTok > 0) {
            g._wOut = (g._wOut || 0) + num(row.effOut) * outTok
            g._tOut = (g._tOut || 0) + outTok
          }
          if (row.effCacheRead !== null && row.effCacheRead !== undefined && cacheTok > 0) {
            g._wCache = (g._wCache || 0) + num(row.effCacheRead) * cacheTok
            g._tCache = (g._tCache || 0) + cacheTok
          }
        }
      }
    }
  }

  // 收尾：算加权单价、折扣、过期标记
  const ratio = (w, t) => (t > 0 ? round6(w / t) : null)
  for (const agg of index.values()) {
    agg.in = ratio(agg._wIn, agg._tIn)
    agg.out = ratio(agg._wOut, agg._tOut)
    agg.cacheRead = ratio(agg._wCache, agg._tCache)
    agg.listedIn = ratio(agg._wListedIn, agg._tListedIn)
    agg.listedOut = ratio(agg._wListedOut, agg._tListedOut)
    // 折扣优先用「实扣 ÷ 折前」——这是站点自己记的账，比单价比值更直接
    agg.discount = agg.totalCost > 0 ? round6(agg.actualCost / agg.totalCost) : null
    agg.days = agg.lastDay ? daysBetween(today, agg.lastDay) : Number.POSITIVE_INFINITY
    agg.stale = Number.isFinite(agg.days) ? agg.days > 3 : true
    delete agg._wIn; delete agg._tIn; delete agg._wOut; delete agg._tOut
    delete agg._wCache; delete agg._tCache
    delete agg._wListedIn; delete agg._tListedIn; delete agg._wListedOut; delete agg._tListedOut

    for (const site of agg.byProvider.values()) {
      site.in = site._tIn > 0 ? round6(site._wIn / site._tIn) : null
      site.out = site._tOut > 0 ? round6(site._wOut / site._tOut) : null
      site.cacheRead = site._tCache > 0 ? round6(site._wCache / site._tCache) : null
      site.discount = site.totalCost > 0 ? round6(site.actualCost / site.totalCost) : null
      delete site._wIn; delete site._tIn; delete site._wOut; delete site._tOut
      delete site._wCache; delete site._tCache
      for (const g of site.byGroup.values()) {
        g.in = g._tIn > 0 ? round6(g._wIn / g._tIn) : null
        g.out = g._tOut > 0 ? round6(g._wOut / g._tOut) : null
        g.cacheRead = g._tCache > 0 ? round6(g._wCache / g._tCache) : null
        g.discount = g.totalCost > 0 ? round6(g.actualCost / g.totalCost) : null
        delete g._wIn; delete g._tIn; delete g._wOut; delete g._tOut
        delete g._wCache; delete g._tCache
      }
    }
  }
  return index
}

/**
 * 按 offer 取实付价；取不到返回 null（调用方据此保持标价口径，不猜）。
 * @param {Map} index buildBilledIndex 的结果
 * @param {{upstreamName?:string, modelKey?:string, providerId?:string}} offer
 */
export function billedFor(index, offer, { groupAware = false } = {}) {
  if (!index || !offer) return null
  const name = String(offer.upstreamName || offer.modelKey || '').trim()
  if (!name) return null
  // 与建索引同一套归一化（index.identify 里带着 aliases）
  const key = (typeof index.identify === 'function' ? index.identify(name) : identityKey(name, {})) || name
  const hit = index.get(key)
  if (!hit) return null
  // 传了 providerId 就必须只认这个站：站点切片里没有就是没有。
  // **绝不回退到全局那条**——那会把绿萝的实付价贴到秋的供给上（跨站串味）。
  if (offer.providerId) {
    const site = hit.byProvider.get(String(offer.providerId))
    if (!site) return null
    // 分组口径：标价是按分组给的，实付也必须按分组取。
    // 站点没给分组名（byGroup 为空）时才退回站点切片，兼容老站。
    if (groupAware) {
      const group = String(offer.group || '').trim()
      if (group && site.byGroup && site.byGroup.size > 0) {
        const g = site.byGroup.get(group)
        // 这个分组没有该模型的账单 → 就是没有实付证据，不拿别的分组来凑
        if (!g) return null
        return {
          in: g.in,
          out: g.out,
          cacheRead: g.cacheRead,
          discount: g.discount,
          actualCost: round6(g.actualCost),
          totalCost: round6(g.totalCost),
          requests: g.requests,
          days: g.days instanceof Set ? g.days.size : g.days,
          lastDay: g.lastDay || hit.lastDay,
          stale: hit.stale,
          scope: 'provider-group',
        }
      }
    }
    return {
      in: site.in,
      out: site.out,
      cacheRead: site.cacheRead,
      discount: site.discount,
      actualCost: round6(site.actualCost),
      totalCost: round6(site.totalCost),
      requests: site.requests,
      days: site.days instanceof Set ? site.days.size : site.days,
      lastDay: hit.lastDay,
      stale: hit.stale,
      scope: 'provider',
    }
  }
  return {
    in: hit.in,
    out: hit.out,
    cacheRead: hit.cacheRead,
    discount: hit.discount,
    actualCost: round6(hit.actualCost),
    totalCost: round6(hit.totalCost),
    requests: hit.requests,
    days: hit.days,
    lastDay: hit.lastDay,
    stale: hit.stale,
    scope: 'global',
  }
}
