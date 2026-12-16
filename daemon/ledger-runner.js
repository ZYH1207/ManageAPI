/**
 * 站点账单同步：把各站自己的走账清单拉回来落进 db.ledger。
 *
 * 定位是**权威数据源**，不是又一份估算。网关侧算价有三个修不掉的误差
 * （缺 usage 26%、cached_tokens 不稳、缓存读价压根不进比价公式），
 * 站点账单没有这些问题——它自己按分项记账。所以这里的口径是：
 *   有账单 → 用账单；没账单 → 才回落到网关估算。
 *
 * 调度策略与 monitor 的 siteSpend 一致：
 *   - 今天每次采都覆盖（当天累计值在增长）
 *   - 最近 N 天只在缺记录时回填（重拉历史是白花的往返）
 *   - 读不到账单不算失败：站可能没开 usage 接口，或令牌只够读余额
 *
 * 与 monitor 的区别：monitor 只存「当天花了多少钱」这一个数，供余额/告警用；
 * 这里存**逐分组逐模型的分项明细**，供比价、台账校验、真实单价反推用。
 */

import * as store from '../core/store/store.js'
import * as providers from '../core/model/providers.js'
import {
  fetchLedgerItems,
  aggregateLedgerItems,
  applyLedgerDay,
  listLedgerDays,
  diffLedgerAgainstOffers,
  cheapestByPaid,
  healResidualPricesFromLedger,
} from '../core/ledger/site-ledger.js'
import {
  ownTails,
  matchOwnTokenIds,
  resolveKeyFilter,
  splitByKeyFilter,
  mergeUnknownIds,
  pruneUnknownIds,
  keyFilterAlert,
  ownershipOf,
} from '../core/ledger/key-filter.js'

/** 回填最近几天（今天之外）。7 天够覆盖「本周」口径，再多只是徒增往返 */
export const BACKFILL_DAYS = 6

const pad = (n) => String(n).padStart(2, '0')
const dayKey = (d) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

/**
 * 同步单个站点的账单。
 *
 * @param {object} provider
 * @param {{adminToken?: string, days?: number, force?: boolean, logger?: object}} options
 *   days —— 回填天数（不含今天）；force —— 连历史天也重拉
 * @returns {Promise<{providerId:string, providerName:string, ok:boolean, days?:object,
 *                    error?:string, groupIndexOk?:boolean}>}
 */
export async function syncProviderLedger(
  provider,
  { adminToken = '', days = BACKFILL_DAYS, force = false, healPrices = false, logger = console } = {},
) {
  const result = { providerId: provider.id, providerName: provider.name, ok: false }
  // 折后价残留的自愈结果（账单是全库唯一能确诊它的依据）
  let healResult = null
  if (!provider?.id) {
    result.error = '站点不存在'
    return result
  }
  if (!adminToken) {
    result.error = '没有管理令牌（站点账单接口要它）'
    return result
  }

  // 分组表读不到不算失败：账单明细里只有 group_id，没有名字就没法按分组名比对台账，
  // 但「每个模型真实花多少钱」这件事照样成立
  let groupIndex = new Map()
  let groupIndexOk = false
  let groupFromCache = false
  let adminError = ''
  let adminHttp = null
  const cachedGroups = provider.groupIndex && typeof provider.groupIndex === 'object' ? provider.groupIndex : null
  try {
    groupIndex = await providers.fetchGroupIndex({ baseUrl: provider.baseUrl, adminToken })
    groupIndexOk = groupIndex.size > 0
  } catch (error) {
    adminError = String(error && error.message ? error.message : error)
    const hit = /HTTP (\d{3})/.exec(adminError)
    adminHttp = hit ? Number(hit[1]) : null
    // 读不到就退回上次成功时的缓存：账单里只有 group_id，没名字就没法和台账对上。
    // 缓存**只在成功时刷新**，失败绝不清空（清空等于把已对齐的历史也一起丢掉）。
    if (cachedGroups && Object.keys(cachedGroups).length > 0) {
      groupIndex = new Map(
        Object.entries(cachedGroups).map(([id, value]) => [Number(id), { id: Number(id), name: String(value?.name || ''), rate: value?.rate ?? null }]),
      )
      groupFromCache = true
    }
    logger.warn?.(`[账单] ${provider.name} 读分组表失败：${adminError}${groupFromCache ? '（已用上次缓存换名）' : ''}`)
  }

  const io = {
    fetchPage: (page, pageSize, day) =>
      providers.fetchUsagePage({
        baseUrl: provider.baseUrl,
        adminToken,
        page,
        pageSize,
        day,
        // 单页 1000 条实测 2 秒上下，给足余量；慢站翻 6 页也就十几秒
        timeoutMs: 25000,
      }),
  }

  const known = (await store.readDb()).ledger?.[provider.id] || {}
  // 属于我们的 api_key_id 白名单：站点明细每条都带它，以前从没用过。
  // 真实案例：pojia 同账号还有别的客户端在用（站点 839 次 vs 我们 337 条），
  // 不按 key 过滤就会把别人的消费算进我们的单价。
  const usageKeys = Array.isArray(provider.usageKeyIds) ? provider.usageKeyIds.map(String) : []
  // 首轮**不能**把当天出现的全部 api_key_id 当自家：同账号常有别的客户端（真实案例
  // pojia 站点 839 次 vs 我们 337 条）。先从站点令牌列表反查本 provider credential
  // 对应的 token id：
  //   - 查得到 → 只用这批 id 过滤 + 学习（顺手清掉以前首轮误学的外部 id）
  //   - 查不到/没有管理令牌 → null：**一条都不学**，也不清空旧名单（清空等于不过滤）
  // 令牌列表同样是一次「管理令牌」调用：它 401 也要算进 adminTokenStatus，
  // 否则「分组表恰好有缓存、令牌列表挂了」时状态会假绿。
  let tokenListError = ''
  let tokenItems = null
  let credTails = []
  if (adminToken) {
    try {
      const listed = await providers.fetchTokenList({
        baseUrl: provider.baseUrl,
        adminToken,
        userId: provider.adminUserId,
      })
      const dbNow = await store.readDb()
      const creds = (dbNow.credentials || []).filter((c) => c.providerId === provider.id)
      const plain = []
      for (const cred of creds) {
        let secretPlain = ''
        try {
          secretPlain = await store.decryptSecret(cred.secret)
        } catch {
          secretPlain = ''
        }
        plain.push({ secretPlain, tail: cred.tail })
      }
      tokenItems = Array.isArray(listed.items) ? listed.items : []
      credTails = plain.map((p) => p.tail).filter(Boolean)
    } catch (error) {
      tokenListError = String(error && error.message ? error.message : error)
      logger.warn?.(`[账单] ${provider.name} 读令牌列表失败，本轮不学习 api_key_id 白名单：${tokenListError}`)
    }
  }
  // ── 三层白名单（口径见 core/ledger/key-filter.js 文件头）──
  // 1) 尾号对齐（每轮刷新，新 Key 自动进集合）2) 缓存兜底 3) 完全对不上就照常写并标 keyFilter:'none'
  const ownTailSet = ownTails(credTails)
  const matched = tokenItems ? matchOwnTokenIds(tokenItems, ownTailSet) : { ids: new Set(), unmatched: [] }
  const keyFilter = resolveKeyFilter({ tokenIds: matched.ids, tokenError: tokenListError, cachedIds: usageKeys })
  // 空名单 = 不过滤（与改造前一致），此时不过滤也不会误伤
  const filterKeys = [...keyFilter.ids]
  const today = new Date()
  const targets = []
  // 今天总是重拉（累计值在长）
  targets.push({ day: dayKey(today), offset: 0, force: true })
  for (let i = 1; i <= days; i += 1) {
    const d = new Date(today)
    d.setDate(d.getDate() - i)
    const key = dayKey(d)
    const knownDay = known[key]
    const knownRows = knownDay && Array.isArray(knownDay.rows) ? knownDay.rows.length : 0
    // 有数据的才跳过；空壳天照样重拉（否则一次夜里采空就永久钉死）
    if (!force && knownRows > 0) continue
    targets.push({ day: key, offset: i, force })
  }

  const synced = {}
  const errors = []
  // 并发拉：逐天串行时 7 天要 7 个往返，慢站会把整轮同步拖到超时
  const settled = await Promise.all(
    targets.map(async ({ day, force: f }) => {
      try {
        const fetched = await fetchLedgerItems(io, { day })
        // 一级按明细自带的 api_key 对象判归属（尾号），判不了才落到 id 白名单
        const split = splitByKeyFilter(fetched.items, filterKeys, { tails: ownTailSet })
        const hadKeyed = (fetched.items || []).some((it) => it && it.api_key_id !== undefined && it.api_key_id !== null)
        // 第三层：白名单非空、明细带 id、却被滤到一个不剩 → **照样写**（空着不写是最差结果），
        // 但这天要标「口径不精确」，界面能提示可能含同账号其它客户端的消费。
        let items = split.accepted
        let keyFilterState = ownTailSet.size > 0 ? 'ownership' : filterKeys.length > 0 ? 'ok' : 'none'
        if (filterKeys.length > 0 && hadKeyed && items.length === 0) {
          items = Array.isArray(fetched.items) ? fetched.items.slice() : []
          keyFilterState = 'none'
        }
        const rows = aggregateLedgerItems(items, groupIndex, {
          groupFromCache,
          // 这里在 store.mutate 之外（逐天抓取阶段），只能用同步开始时的 provider 快照
          ownership: (it) => ownershipOf(it, { tails: ownTailSet, adopted: provider.adoptedKeyTails }),
        })
        return { day, rows, fetched, force: f, unknown: split.unknown, keyFilter: keyFilterState }
      } catch (error) {
        return { day, error: error.message || String(error) }
      }
    }),
  )

  const written = await store.mutate((db) => {
    let count = 0
    const live = db.providers.find((p) => p.id === provider.id)
    // 采集结果必须落库：db.ledgerSyncedAt 只证明「调度器跑过」，不证明「拉到了」。
    // 全站 401 那段时间它照样每 10 分钟刷新，界面因此一直显示「正常」——这条记录就是修它。
    if (live) {
      const errs = settled.filter((it) => it && it.error)
      const mismatched = settled.filter((it) => it && it.mismatch)
      const okDays = settled.filter((it) => it && !it.error && !it.mismatch && Array.isArray(it.rows) && it.rows.length > 0)
      const joined = errs.map((it) => String(it.error || '')).join(' ; ')
      const httpHit = /HTTP (\d{3})/.exec(joined)
      // 管理令牌状态单独落库：API Key 的 tokenStatus 好，不代表账单用的管理令牌有效。
      // 秋就是「Key ok / 管理令牌过期」，账单 12 天没数据却毫无提示。
      // 管理令牌状态由「分组表 + 令牌列表」两条调用共同决定，任一 401 就算失效
      const tokenErrHit = /HTTP (\d{3})/.exec(tokenListError)
      const primaryError = !groupIndexOk && adminError ? adminError : tokenListError
      const primaryHttp = !groupIndexOk && adminHttp !== null ? adminHttp : tokenErrHit ? Number(tokenErrHit[1]) : null
      if (primaryError) {
        live.adminTokenStatus = {
          at: new Date().toISOString(),
          ok: false,
          httpStatus: primaryHttp,
          error: primaryError,
        }
      } else {
        live.adminTokenStatus = { at: new Date().toISOString(), ok: true, httpStatus: null, error: groupIndexOk ? '' : '分组表为空（令牌可用，但站点没返回任何分组）' }
        // 成功才刷新分组名缓存（失败不清空）
        live.groupIndex = Object.fromEntries(
          [...groupIndex].map(([id, value]) => [String(id), { name: value?.name || '', rate: value?.rate ?? null }]),
        )
      }
      // 口径不精确的天（白名单对不上但照常写了）与连续轮数：连续 3 轮要推到界面上，
      // 不许只在 warn 日志里躺尸（旧实现就是这样，账单三天没更新用户毫不知情）。
      // 「口径不精确的天」= 这天里有判不出归属的 Key（或整轮退到不过滤）。
      // 现在归属是两态、不再过滤，所以判据从「过滤空」改成「行上有未归属」。
      const unfilteredDays = settled
        .filter((it) => it && !it.error && (
          it.keyFilter === 'none' ||
          (Array.isArray(it.rows) && it.rows.some((row) => Number(row.unassignedRequests) > 0))
        ))
        .map((it) => it.day)
      const roundsNow = unfilteredDays.length > 0 ? (Number(live.keyFilterMismatchRounds) || 0) + 1 : 0
      live.keyFilterMismatchRounds = roundsNow
      // ── 未归属 Key 清单：按尾号聚合（次数/实扣/时间/涉及模型），供面板展示与「认领」──
      const unassigned = {}
      let totalRequests = 0
      let unassignedRequests = 0
      for (const item of settled) {
        const items = item && item.fetched && Array.isArray(item.fetched.items) ? item.fetched.items : []
        for (const it of items) {
          totalRequests += 1
          const owner = ownershipOf(it, { tails: ownTailSet, adopted: live.adoptedKeyTails })
          if (!owner.known || owner.own) continue
          const tail = owner.tail || 'unknown'
          unassignedRequests += 1
          const row = unassigned[tail] || { tail, name: owner.name || '', requests: 0, actualCost: 0, firstAt: '', lastAt: '', derivedModels: [] }
          row.requests += 1
          row.actualCost += Number(it.actual_cost) || 0
          const at = String(it.created_at || '')
          if (at) {
            if (!row.firstAt || at < row.firstAt) row.firstAt = at
            if (!row.lastAt || at > row.lastAt) row.lastAt = at
          }
          const model = String(it.model || '')
          if (model && !row.derivedModels.includes(model)) row.derivedModels.push(model)
          unassigned[tail] = row
        }
      }
      for (const row of Object.values(unassigned)) row.actualCost = Math.round(row.actualCost * 1e6) / 1e6
      live.unassignedKeys = unassigned

      // ── 未归属占比告警（阈值 settings.unassignedKeyWarnPct，默认 30%）──
      const warnPct = Number((db.settings || {}).unassignedKeyWarnPct)
      const limitPct = Number.isFinite(warnPct) && warnPct > 0 ? warnPct : 30
      const pct = totalRequests > 0 ? Math.round((unassignedRequests / totalRequests) * 1000) / 10 : 0
      const warnings = []
      if (totalRequests > 0 && pct >= limitPct) {
        const top = Object.values(unassigned).sort((a, b) => b.requests - a.requests)[0]
        warnings.push(`${live.name || provider.name} 有 ${pct}% 的消费来自未归属 Key${top ? `（尾号 ${top.tail}，${top.requests} 次）` : ''}，可能不是我们的流量`)
        live.unassignedKeyWarnRounds = (Number(live.unassignedKeyWarnRounds) || 0) + 1
      } else {
        live.unassignedKeyWarnRounds = 0
      }
      live.ledgerStatus = {
        at: new Date().toISOString(),
        ok: errs.length === 0 && mismatched.length === 0,
        daysTried: settled.length,
        daysWithRows: okDays.length,
        rows: okDays.reduce((n, it) => n + it.rows.length, 0),
        lastDay: okDays.map((it) => it.day).sort().slice(-1)[0] || null,
        error: [joined, mismatched.length ? '这些天有未归属的 Key，未按归属过滤（可能含同账号其它客户端消费）' : ''].filter(Boolean).join('; ').slice(0, 600),
        httpStatus: httpHit ? Number(httpHit[1]) : null,
        keyFilterSource: keyFilter.source,
        unfilteredDays,
        warnings: warnings.slice(),
        unassignedPct: pct,
      }
    }
    if (live) {
      // 白名单只由「尾号对齐」产生，每轮刷新；读不到就用缓存（不清空）。
      if (keyFilter.source !== 'none' && keyFilter.ids.size > 0) {
        live.usageKeyIds = [...keyFilter.ids]
        live.usageKeyIdsAt = new Date().toISOString()
      }
      // 未知 id：合并累计（带首次出现时间），一旦进了白名单就从这里摘掉
      const foundUnknown = new Map()
      for (const item of settled) {
        if (!item || !(item.unknown instanceof Map)) continue
        for (const [id, row] of item.unknown.entries()) {
          const hit = foundUnknown.get(id)
          foundUnknown.set(id, { count: (hit ? hit.count : 0) + (row.count || 0) })
        }
      }
      live.usageKeyIdsUnknown = pruneUnknownIds(
        mergeUnknownIds(live.usageKeyIdsUnknown, foundUnknown),
        keyFilter.ids,
      )
      // 连续 2 天超阈值 → 同一个 alert 通道（不新造一套通知）
      const roundAlert = (Number(live.unassignedKeyWarnRounds) || 0) >= 2
        ? `连续 ${live.unassignedKeyWarnRounds} 天有超过 ${limitPct}% 的消费来自未归属 Key，请确认这些 Key 是不是你的`
        : ''
      const alert = [keyFilterAlert(live.keyFilterMismatchRounds || 0, Object.keys(live.usageKeyIdsUnknown || {})), roundAlert].filter(Boolean).join('；')
      if (alert) {
        live.ledgerStatus = {
          ...(live.ledgerStatus || {}),
          error: [live.ledgerStatus && live.ledgerStatus.error, alert].filter(Boolean).join('; ').slice(0, 900),
          alert: true,
        }
      }
    }
    for (const item of settled) {
      if (item.error) {
        errors.push(`${item.day}: ${item.error}`)
        continue
      }
      if (item.mismatch) {
        synced[item.day] = { rows: 0, skipped: 'key-whitelist-mismatch' }
        errors.push(`${item.day}: 白名单与账单 api_key_id 对不上，已跳过（未覆盖、未学习）`)
        continue
      }
      const res = applyLedgerDay(db, provider.id, item.day, item.rows, { force: item.force })
      if (res.written) {
        count += 1
        synced[item.day] = {
          rows: item.rows.length,
          requests: item.rows.reduce((s, r) => s + (Number(r.requests) || 0), 0),
          actualCost: Math.round(item.rows.reduce((s, r) => s + (Number(r.actualCost) || 0), 0) * 1e6) / 1e6,
          // 翻到上限还没拉完：这份聚合不完整，界面要能标出来
          truncated: Boolean(item.fetched?.truncated),
        }
      } else {
        synced[item.day] = { rows: item.rows.length, skipped: res.reason }
      }
    }

    // 顺手治「折后价残留」：账单里有站点真实原价，是全库唯一能确诊它的依据。
    // 只在 healPrices=true 时真改；默认只统计，由调用方（用户点按钮）决定。
    //
    // 逐天往下试，任一天确诊到就治——不能只看最新一天：某个分组可能今天
    // 完全没流量（实测 Ultrafast 组就是这样），只看今天会得出「没有残留」的
    // 假阴性。同一条供给被多天同时确诊时只治一次（按 offerId 去重），
    // 避免后一天的账单把前一天的修正再改回去。
    if (settled.some((s) => !s.error && s.rows.length > 0)) {
      const offers = (db.offers || []).filter((o) => o.providerId === provider.id && !o.delistedAt)
      // 新的在前：价格以最近一天为准，旧账只用来补「今天没流量」的漏
      const days = settled
        .filter((s) => !s.error && s.rows.length > 0)
        .sort((a, b) => String(b.day).localeCompare(String(a.day)))
      const seen = new Set()
      const healed = []
      let checked = 0
      for (const d of days) {
        const res = healResidualPricesFromLedger(offers, d.rows, { dryRun: !healPrices })
        checked = Math.max(checked, res.checked)
        for (const h of res.healed) {
          if (seen.has(h.offerId)) continue
          seen.add(h.offerId)
          healed.push({ ...h, day: d.day })
        }
      }
      healResult = { checked, healed }
    }
    return count
  })

  return {
    ...result,
    ok: errors.length < targets.length,
    groupIndexOk,
    written,
    days: synced,
    ...(healResult ? { priceHeal: healResult } : {}),
    ...(errors.length > 0 ? { error: errors.join('; ') } : {}),
  }
}

/**
 * 同步全部「有管理令牌」的站点。串行——每家要打好几个接口，
 * 并发把 6 家全放出去只会互相抢带宽，慢站拖垮整轮。
 *
 * @returns {Promise<{ok:boolean, providers:Array, at:string}>}
 */
export async function syncAllLedgers({ days = BACKFILL_DAYS, force = false, healPrices = false, logger = console } = {}) {
  const db = await store.readDb()
  const out = []
  for (const provider of db.providers || []) {
    let adminToken = ''
    try {
      adminToken = provider.adminToken ? await store.decryptSecret(provider.adminToken) : ''
    } catch {
      adminToken = ''
    }
    if (!adminToken) {
      out.push({ providerId: provider.id, providerName: provider.name, ok: false, error: '没有管理令牌' })
      continue
    }
    try {
      out.push(await syncProviderLedger(provider, { adminToken, days, force, healPrices, logger }))
    } catch (error) {
      out.push({
        providerId: provider.id,
        providerName: provider.name,
        ok: false,
        error: error.message || String(error),
      })
    }
  }
  return { ok: out.some((r) => r.ok), providers: out, at: new Date().toISOString() }
}

/**
 * 给 /api/state 用的账单视图：把 db.ledger 摊平成前端能直接渲染的形状。
 *
 * 三块内容，各答一个问题：
 *   providers —— 每家最近几天花了多少（顶部合计）
 *   rows      —— 逐「站 × 分组 × 模型」的真实单价（比价用，含 paidPerMtok）
 *   drift     —— 账单反推的原价 vs 台账，差在哪（台账校验用）
 *
 * @param {object} db
 * @param {{days?:number}} options
 */
export function buildLedgerView(db, { days = 7 } = {}) {
  const providers = []
  const rows = []
  const drift = []

  for (const provider of db.providers || []) {
    const list = listLedgerDays(db, provider.id, days)
    if (list.length === 0) {
      providers.push({
        providerId: provider.id,
        providerName: provider.name,
        hasLedger: false,
        days: 0,
        todayActual: null,
        weekActual: null,
        lastAt: null,
      })
      continue
    }
    const todayKeyStr = dayKey(new Date())
    let todayActual = 0
    let weekActual = 0
    let tokens = 0
    let requests = 0
    for (const day of list) {
      const cost = Number(day.actualCost) || 0
      if (day.day === todayKeyStr) todayActual += cost
      weekActual += cost
      tokens += Number(day.tokens) || 0
      requests += Number(day.requests) || 0
      for (const r of day.rows || []) {
        rows.push({ ...r, day: day.day, providerId: provider.id, providerName: provider.name })
      }
    }
    providers.push({
      providerId: provider.id,
      providerName: provider.name,
      hasLedger: true,
      days: list.length,
      todayActual: Math.round(todayActual * 1e6) / 1e6,
      weekActual: Math.round(weekActual * 1e6) / 1e6,
      tokens,
      requests,
      lastAt: list[0].at || null,
    })

    // 台账校验：拿最近一天里这个站出现过的分组去比。
    //
    // 2026-11-12 修：原来只用「最新一天」的账单比对，导致当天没流量的分组
    // 全被报成 group-gone（实测 26 条差异里 20 条是这个误报——用户根本没切走
    // 那些分组，只是今天没用）。
    //
    // 改成：用「窗口期内出现过」的分组做存在性判断，但价格/倍率仍取最新一天的。
    // 判定分两条路径：
    //   - 窗口内出现过 → 正常比对价格与倍率
    //   - 窗口内完全没出现 → 不报 group-gone，只标 idle（今天没流量，无法校验）
    const latest = list[0]
    const seenInWindow = new Set()
    for (const day of list) {
      for (const r of day.rows || []) {
        if (r.group) seenInWindow.add(`${r.group}::${r.model}`)
      }
    }
    const offers = (db.offers || []).filter((o) => o.providerId === provider.id && !o.delistedAt)
    const activeRows = list.flatMap((day) => day.rows || [])
    // 同一 (分组,模型) 只留最新一天的那行，避免多天重复命中
    const latestByKey = new Map()
    for (const day of list) {
      for (const r of day.rows || []) {
        const k = `${r.group || ''}::${r.model}`
        if (!latestByKey.has(k)) latestByKey.set(k, r)
      }
    }
    const activeUnique = [...latestByKey.values()]
    for (const d of diffLedgerAgainstOffers(offers, activeUnique)) {
      drift.push({
        ...d,
        providerId: provider.id,
        providerName: provider.name,
        day: latest.day,
      })
    }
  }

  return {
    providers,
    rows,
    drift,
    // 「同模型谁真的便宜」：按真实实付单价排，跨站合并
    cheapest: Object.fromEntries(
      [...cheapestByPaid(rows)].map(([model, list]) => [
        model,
        list.slice(0, 5).map((r) => ({
          providerId: r.providerId,
          providerName: r.providerName,
          group: r.group,
          // 分组名查不到时（站方删过）用「分组#123」兜底，前端不用判空
          groupLabel: r.group ?? (r.groupId !== null ? `分组#${r.groupId}` : '未知分组'),
          groupId: r.groupId,
          rate: r.rate,
          paidPerMtok: r.paidPerMtok,
          effIn: r.effIn,
          effOut: r.effOut,
          effCacheRead: r.effCacheRead,
          // 合并后的样本量：判断这个结论有多可信（7 天 × 多少 token）
          tokens: r.tokens,
          requests: r.requests,
          days: r.days,
        })),
      ]),
    ),
    at: new Date().toISOString(),
  }
}
