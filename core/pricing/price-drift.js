/**
 * 标价变更检测：同步进来的站点价 vs 库里存量的价，变了就记一条。
 *
 * ## 为什么需要
 *
 * 2026-12-05 的审计结论：标价**读取逻辑没错**（158 条可核对记录里 121 条与站点完全一致，
 * 0 例读错字段、0 例把「原价 × 倍率」混存），但 **37/158（23%）的行停在 20~38 天前**：
 *   · 绿萝 倍率 0.32 → 0.30（17 条）
 *   · codexpert 倍率 1.2 → 1.5（13 条）
 *   · rapid 两条单价正好 2 倍（9/27 → 4.5/13.5，站点改成谷时价）
 * 也就是说：**不修读取，要修「变了没人知道」**。这一层就是那个「知道」。
 *
 * ## 三条硬规矩
 *
 * 1. **只记真的变了的**。值相同不写库、不产生记录——否则每轮同步都刷一堆噪音，
 *    用户会直接把这功能关掉。
 * 2. **同一变更不重复记**。判断依据是「这个字段的上一条记录 to 值 == 本次新值」，
 *    而不是「时间窗口内没记过」——站点改回去再改回来，是两次真实变更，该记两条。
 * 3. **记录只追加、不参与任何价格计算**。它是审计线索，不是价格口径；
 *    改价本身仍然写在 offer 上，这里绝不二次影响比价/决策。
 */

/** 参与比对的字段（售价相关，别的字段变了不算价格变更） */
export const PRICE_FIELDS = ['inPrice', 'outPrice', 'ratio']

/** 变更记录保留条数（只留最近的，避免 db 无限膨胀） */
export const PRICE_CHANGES_LIMIT = 2000

const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v))
/** 值比较：数字按数值比（null 与 '' 都当空），其它按字符串 */
function sameValue(a, b) {
  const na = num(a)
  const nb = num(b)
  return na === nb || (na === null && nb === null)
}

/**
 * 比对同一条供给的前后值，返回变化清单。
 * @param {object} before 库里存量（改之前）
 * @param {object} after 即将写入的新值
 * @returns {Array<{field:string, from:any, to:any}>}
 */
export function diffOffer(before, after) {
  const out = []
  for (const field of PRICE_FIELDS) {
    if (!after || !(field in after)) continue
    const from = before ? before[field] : null
    const to = after[field]
    if (sameValue(from, to)) continue
    out.push({ field, from: from === undefined ? null : from, to: to === undefined ? null : to })
  }
  return out
}

/**
 * 把变化写进 db.priceChanges（就地改 db，调用方负责落盘）。
 *
 * @param {object} db
 * @param {{providerId:string, providerName?:string, offer:object, changes:Array, source?:string, at?:string}} input
 * @returns {{written:number, skipped:number}}
 */
export function recordPriceChanges(db, { providerId, providerName = '', offer, changes, source = 'sync', at = null }) {
  if (!Array.isArray(changes) || changes.length === 0) return { written: 0, skipped: 0 }
  if (!Array.isArray(db.priceChanges)) db.priceChanges = []
  const when = at || new Date().toISOString()
  const offerId = offer && offer.id ? String(offer.id) : ''
  let written = 0
  let skipped = 0
  for (const change of changes) {
    // 幂等：该供给该字段的**最后一条**记录如果是同一个新值，就不再记
    let last = null
    for (let i = db.priceChanges.length - 1; i >= 0; i -= 1) {
      const row = db.priceChanges[i]
      if (row && row.offerId === offerId && row.field === change.field) {
        last = row
        break
      }
    }
    if (last && sameValue(last.to, change.to)) {
      skipped += 1
      continue
    }
    db.priceChanges.push({
      id: `pc_${Date.parse(when) || Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      at: when,
      providerId: providerId || (offer && offer.providerId) || '',
      providerName: providerName || '',
      offerId,
      modelKey: (offer && (offer.modelKey || offer.upstreamName)) || '',
      group: (offer && offer.group) || '',
      field: change.field,
      from: change.from === undefined ? null : change.from,
      to: change.to === undefined ? null : change.to,
      source,
    })
    written += 1
  }
  // 只留最近 N 条
  if (db.priceChanges.length > PRICE_CHANGES_LIMIT) {
    db.priceChanges = db.priceChanges.slice(-PRICE_CHANGES_LIMIT)
  }
  return { written, skipped }
}

/**
 * 读最近的变更（只读，供接口与界面用）。新的在前。
 * @param {object} db
 * @param {{days?:number, limit?:number, providerId?:string, now?:Date}} options
 */
export function listPriceChanges(db, { days = 30, limit = 200, providerId = '', now = new Date() } = {}) {
  const rows = Array.isArray(db?.priceChanges) ? db.priceChanges : []
  const since = now.getTime() - Math.max(1, Number(days) || 30) * 86400000
  return rows
    .filter((r) => r && Date.parse(r.at) >= since)
    .filter((r) => !providerId || r.providerId === providerId)
    .sort((a, b) => Date.parse(b.at) - Date.parse(a.at))
    .slice(0, Math.max(1, Number(limit) || 200))
}

/**
 * 近 N 天有调价记录的供给 id 集合。
 *
 * 价格校准的「只校验已有预警的」就是这份名单：预警 = 同步时发现站点标价
 * 和库里旧值不一样（recordPriceChanges 写的记录）。站点刚改过价，正是最该
 * 用账单反推一次的时候；没改过价的供给重测优先级低。
 *
 * 没有任何调价记录时返回空集合——调用方要如实告诉用户「没有预警」，
 * 不能悄悄退化成「校验全部」。
 *
 * @param {object} db
 * @param {{days?:number, providerId?:string, now?:Date}} options
 * @returns {Set<string>}
 */
export function driftedOfferIds(db, { days = 7, providerId = '', now = new Date() } = {}) {
  const out = new Set()
  for (const r of listPriceChanges(db, { days, limit: Number.MAX_SAFE_INTEGER, providerId, now })) {
    if (r && r.offerId) out.add(String(r.offerId))
  }
  return out
}
