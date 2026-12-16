/**
 * 站点账单反推价：把 `db.ledger` 里站点自己的计费明细，摊成「站点 × 分组 × 模型」一行，
 * 供比价页做**站点自报价对照**。
 *
 * ## 为什么单开一层，而不是把数字塞进 offer
 *
 * 账单是**证据**，offer 是**台账**。证据天天变（站方调倍率、改原价），台账是我们自己
 * 录进来的、要供路由和比价用的稳定值。把账单数字直接写回 offer，就再也分不清
 * 「这个价是站点账单算出来的」还是「用户手填的」——出了问题无从回滚。
 * 所以这里只**产出一份可对照的视图**，写库必须走显式动作（PATCH /api/offers/:id）。
 *
 * ## 字段口径（全部来自 aggregateLedgerItems，别在这里重新算一遍）
 *
 *   baseIn / baseOut  站点真实原价（每百万 token，账单的分项成本 ÷ 分项 token，**不除倍率**）
 *   rate              生效倍率（同一天出现多个 = 站方当天调过价，rateSet 里能看到）
 *   paidPerMtok       实付单价 = actual_cost ÷ 全部 token（把缓存命中这个「用量形状」也吃进去了）
 *   cacheHitRate      cache_read_tokens ÷ input_tokens
 *   samples           请求条数
 *
 * ## 采集状态必须和数字一起给
 *
 * `db.ledgerSyncedAt` 只证明「调度器跑过」，**不证明拉到了数据**（实测：全站 401 时
 * 它照样每 10 分钟刷新）。所以这里同时输出 `collection`：每个站最近一次的
 * ok / 失败原因 / HTTP 状态 / 最新有数据的那天，以及「距今几天没数据」。
 * 界面上「账单已 N 天没拉到」这句话只能由这里来，别用 ledgerSyncedAt 冒充。
 */

/** 少于这么多条请求的合并不下结论（一天 1 条 431 token 的样本推不出任何单价） */
export const MIN_SAMPLES = 3
/** 账单证据超过这么多天没更新就标记 stale（与 price-calibrate 的窗口一致） */
export const STALE_DAYS = 3

const num = (v) => {
  const n = Number(v)
  return Number.isFinite(n) ? n : 0
}

/** 'YYYY-MM-DD' → 距今天数（按 UTC 日界，和 db.ledger 的 day 口径一致） */
export function ageDays(day, now = new Date()) {
  const t = Date.parse(`${String(day || '').slice(0, 10)}T00:00:00Z`)
  if (!Number.isFinite(t)) return null
  const today = Date.parse(`${now.toISOString().slice(0, 10)}T00:00:00Z`)
  return Math.max(0, Math.round((today - t) / 86400000))
}

/** 窗口内的 day 列表（含今天），新的在前 */
export function windowDays(days, now = new Date()) {
  const n = Math.max(1, Number(days) || 7)
  const out = []
  for (let i = 0; i < n; i += 1) {
    const d = new Date(now.getTime() - i * 86400000)
    out.push(d.toISOString().slice(0, 10))
  }
  return out
}

/**
 * 主入口：把账单摊平成对照行。
 *
 * @param {object} db 整库（只读）
 * @param {{providerId?: string|null, days?: number, now?: Date}} options
 * @returns {{rows: Array, collection: Array, window: {from: string, to: string, days: number}}}
 */
export function deriveLedgerPricing(db, options = {}) {
  const opts = options || {}
  const now = opts.now instanceof Date ? opts.now : new Date()
  const days = Math.max(1, Number(opts.days) || 7)
  const wanted = windowDays(days, now)
  const wantedSet = new Set(wanted)
  const providers = new Map((db && db.providers ? db.providers : []).map((p) => [p.id, p]))
  const ledger = (db && db.ledger) || {}
  const onlyProvider = opts.providerId ? String(opts.providerId) : null

  const merged = new Map()
  const collection = []

  // 以 providers 为主遍历：**没有账单的站也要出现在 collection 里**
  // （格子云是 new-api，压根没有 /api/v1/usage，不列出来就变成「看起来没事」）
  const providerIds = new Set([...providers.keys(), ...Object.keys(ledger)])
  for (const providerId of providerIds) {
    if (onlyProvider && providerId !== onlyProvider) continue
    const site = ledger[providerId] || {}
    const provider = providers.get(providerId) || {}
    const allDays = Object.keys(site).sort()
    const daysInWindow = allDays.filter((d) => wantedSet.has(d))
    // 「最近一次真的拉到数据」要看**全部历史**，不能只看窗口：
    // 一个站 11-30 之后就没数据了，窗口只有 7 天时 window 内为空，
    // 但「已经 8 天没拉到」这句话恰恰是最要紧的信息。
    let latestWithRows = null
    let lastAt = ''
    let lastErr = ''
    for (const day of daysInWindow) {
      const bucket = site[day] || {}
      if (String(bucket.at || '') > lastAt) lastAt = String(bucket.at || '')
      for (const row of Array.isArray(bucket.rows) ? bucket.rows : []) {
        const key = `${providerId}||${row.groupId ?? row.group ?? ''}||${row.model}`
        let agg = merged.get(key)
        if (!agg) {
          agg = {
            providerId,
            providerName: provider.name || providerId,
            model: row.model,
            groupId: row.groupId ?? null,
            group: row.group ?? null,
            groupLabel: row.groupLabel || row.group || '默认分组',
            // 计费单位按「有没有 token 计费的行」决定，不能拿第一行说了算：
            // 同一分组同一天可能既有 token 单又有生图单（rapid 12-02 就是这样），
            // 直接把整行判成 image 会让实付单价凭空变 null。
            tokenRows: 0,
            imageRows: 0,
            rate: row.rate ?? null,
            rateSet: [],
            requests: 0,
            tokens: 0,
            actualCost: 0,
            cacheReadTokens: 0,
            inputTokens: 0,
            baseIn: null,
            baseOut: null,
            paidPerMtok: null,
            days: 0,
            from: day,
            to: day,
            latestDay: day,
            latestAt: String(bucket.at || ''),
            // 站点账单自报的首字/耗时与归属标签：取最新那天的那份
            avgFirstTokenMs: null,
            avgDurationMs: null,
            timingSamples: 0,
            apiKeyLabel: null,
          }
          merged.set(key, agg)
        }
        const rowIsToken = !row.billUnit || row.billUnit === 'token'
        if (rowIsToken) agg.tokenRows += 1
        else agg.imageRows += 1
        agg.requests += num(row.requests)
        // 生图/按次计费的行不进 token 单价：量纲不同，混进去会算出「26 元/百万 token」这种假数
        if (!rowIsToken) continue
        // 老账行可能没有 totalTokens（早期聚合没写这个字段）：按分项兜底，别把实付单价算成 null
        const rowTokens = num(row.totalTokens) || (num(row.inputTokens) + num(row.outputTokens) + num(row.cacheReadTokens) + num(row.cacheCreationTokens))
        agg.tokens += rowTokens
        agg.actualCost += num(row.actualCost)
        agg.cacheReadTokens += num(row.cacheReadTokens)
        agg.inputTokens += num(row.inputTokens)
        agg.days += 1
        if (day < agg.from) agg.from = day
        if (day > agg.to) agg.to = day
        // 原价与倍率取「最新那天」的：站方调价后，旧值只代表历史
        if (day >= agg.latestDay) {
          agg.latestDay = day
          agg.latestAt = String(bucket.at || agg.latestAt)
          if (row.baseIn !== null && row.baseIn !== undefined) agg.baseIn = row.baseIn
          if (row.baseOut !== null && row.baseOut !== undefined) agg.baseOut = row.baseOut
          if (row.rate !== null && row.rate !== undefined) agg.rate = row.rate
          if (row.avgFirstTokenMs !== null && row.avgFirstTokenMs !== undefined) agg.avgFirstTokenMs = row.avgFirstTokenMs
          if (row.avgDurationMs !== null && row.avgDurationMs !== undefined) agg.avgDurationMs = row.avgDurationMs
          agg.timingSamples = Number(row.timingSamples) || agg.timingSamples
          if (row.apiKeyLabel) agg.apiKeyLabel = row.apiKeyLabel
        }
        for (const r of Array.isArray(row.rateSet) ? row.rateSet : []) {
          if (!agg.rateSet.includes(r)) agg.rateSet.push(r)
        }
      }
    }
    for (const day of allDays) {
      const rowsAll = site[day] && Array.isArray(site[day].rows) ? site[day].rows : []
      if (rowsAll.length > 0 && (!latestWithRows || day > latestWithRows)) latestWithRows = day
    }
    const staleDays = latestWithRows ? ageDays(latestWithRows, now) : null
    const status = provider.ledgerStatus || null
    collection.push({
      providerId,
      providerName: provider.name || providerId,
      // 采集结果以「站点自己报的状态」为准，没有记录就是 unknown（不是 ok）
      status: status ? (status.ok ? 'ok' : 'failed') : 'unknown',
      lastAttemptAt: status && status.at ? status.at : lastAt || null,
      lastError: status && status.error ? status.error : '',
      httpStatus: status && status.httpStatus ? status.httpStatus : null,
      lastDayWithRows: latestWithRows,
      staleDays,
      stale: staleDays === null || staleDays > STALE_DAYS,
      // 未归属 Key 清单（认领入口的数据源）与占比告警
      unassignedKeys: (provider.unassignedKeys && typeof provider.unassignedKeys === 'object') ? provider.unassignedKeys : {},
      adoptedKeyTails: Array.isArray(provider.adoptedKeyTails) ? provider.adoptedKeyTails.slice() : [],
      unassignedPct: (provider.ledgerStatus && provider.ledgerStatus.unassignedPct) || 0,
      warnings: (provider.ledgerStatus && Array.isArray(provider.ledgerStatus.warnings)) ? provider.ledgerStatus.warnings.slice() : [],
      daysInWindow: daysInWindow.length,
      daysWithRows: daysInWindow.filter((d) => Array.isArray(site[d] && site[d].rows) && site[d].rows.length > 0).length,
    })
  }

  const rows = []
  for (const agg of merged.values()) {
    const tokenBilled = agg.tokenRows > 0 && agg.tokens > 0
    const paidPerMtok = tokenBilled ? Math.round((agg.actualCost / agg.tokens) * 1e6 * 1e6) / 1e6 : null
    // 缓存命中率的分母必须是「输入侧总量」：实测这类站的 input_tokens **不含** cache_read
    // （rapid 12-06：input 911637 / cache_read 13814784），拿 input 当分母会算出 1500% 这种假数。
    const cacheBase = agg.inputTokens + agg.cacheReadTokens
    const cacheHitRate = cacheBase > 0 ? Math.round((agg.cacheReadTokens / cacheBase) * 1e4) / 1e4 : null
    rows.push({
      providerId: agg.providerId,
      providerName: agg.providerName,
      model: agg.model,
      groupId: agg.groupId,
      group: agg.group,
      groupLabel: agg.groupLabel,
      billUnit: tokenBilled ? 'token' : 'image',
      baseIn: agg.baseIn,
      baseOut: agg.baseOut,
      rate: agg.rate,
      rateChanged: agg.rateSet.length > 1,
      rateSet: agg.rateSet.slice().sort((a, b) => a - b),
      paidPerMtok,
      cacheHitRate,
      samples: agg.requests,
      tokens: agg.tokens,
      actualCost: Math.round(agg.actualCost * 1e6) / 1e6,
      window: { from: agg.from, to: agg.to, days: agg.days },
      latestAt: agg.latestAt || null,
      avgFirstTokenMs: agg.avgFirstTokenMs,
      avgDurationMs: agg.avgDurationMs,
      timingSamples: agg.timingSamples,
      apiKeyLabel: agg.apiKeyLabel,
      // 样本不足时不许拿 1 条就下结论：界面据此标「样本不足」
      confidence: agg.requests >= MIN_SAMPLES ? 'ok' : 'low',
    })
  }
  rows.sort((a, b) => (a.providerName || '').localeCompare(b.providerName || '') || (a.model || '').localeCompare(b.model || ''))

  return {
    rows,
    collection,
    window: { from: wanted[wanted.length - 1], to: wanted[0], days },
  }
}

/**
 * 一条账单行 vs 一条台账 offer 的偏差。
 *
 * 只比同站同模型（分组不同不混比：同站不同分组倍率不一样，混起来必然误报）。
 * 任一边没有数就返回 null——不猜、不补。
 */
export function compareWithOffer(row, offer) {
  if (!row || !offer) return null
  if (row.billUnit && row.billUnit !== 'token') return null
  const diffs = []
  const cmp = (label, a, b) => {
    if (a === null || a === undefined || b === null || b === undefined) return
    const base = Math.abs(Number(b))
    if (!Number.isFinite(base) || base === 0) return
    diffs.push({ label, ledger: Number(a), offer: Number(b), pct: ((Number(a) - Number(b)) / base) * 100 })
  }
  cmp('in', row.baseIn, offer.inPrice)
  cmp('out', row.baseOut, offer.outPrice)
  if (diffs.length === 0) return null
  const worst = diffs.slice().sort((a, b) => Math.abs(b.pct) - Math.abs(a.pct))[0]
  return { diffs, worstPct: worst.pct, over: Math.abs(worst.pct) > (Number(row.tolerancePct) || 10) }
}
