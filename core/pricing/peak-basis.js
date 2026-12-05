/**
 * 判定一条供给的**基准价口径**：它的原价是按官方峰价标、按官方谷价标，还是自己定价。
 *
 * ## 为什么要有这个
 *
 * 中转站在玩文字游戏：有的站把「官方峰价」当基准再乘倍率（峰价 2 × 0.07 = 0.14），
 * 有的站把「官方谷价」当基准（谷价 1 × 0.14 = 0.14）。**倍率看着差一半，实际是同一个价。**
 * 只看倍率的人会以为第一家便宜，其实一分钱没差。所以必须把「基准是峰还是谷」标出来。
 *
 * 注意：`offerCost` 乘完倍率后的有效成本是对的——错的只是那个倍率数字给人的错觉。
 * 本模块**只判定与展示，绝不参与任何计价**。
 *
 * ## 判据（可靠性排序）
 *
 * 1. **账单优先**：`db.ledger[站][天].rows[].baseIn/baseOut` 是站点自己记账的原价，
 *    比页面上的标价可靠。有账单就用账单判。
 * 2. **标价兜底**：没有账单时，用 `offer.inPrice/outPrice`（站点页面标的原价，未乘倍率）。
 * 3. 与官方峰价相等（±3%）→ `peak`；与官方谷价相等（±3%）→ `offpeak`；
 *    都不等 → `custom`（自定价，不是峰谷机制）。
 * 4. 模型没有官方峰谷价（基准价表里没这条 / 这条没有 offPeak 字段）→ `none`，**不标**。
 *
 * 官方数字走全项目同一套归一（`identityKey` + `settings.modelAliases`），另加「最长前缀
 * 归入同族」以兼容 `-1017-cyber` 这类站点自定义后缀。**判定里不许出现任何站名或
 * providerId**——以后接入的新站自动具备这个能力。
 */

import { identityKey } from '../model/model-name.js'

export const BASE_KIND = Object.freeze({
  peak: 'peak',
  offpeak: 'offpeak',
  custom: 'custom',
  none: 'none',
})

/** 判定价是否相等：账单是站点四舍五入后的数，3% 容差够用又不会吞掉真差异 */
export const BASE_TOLERANCE = 0.03

const num = (v) => {
  if (v === null || v === undefined || v === '') return null
  const n = Number(v)
  return Number.isFinite(n) ? n : null
}

const near = (a, b, tolerance = BASE_TOLERANCE) => {
  const x = num(a)
  const y = num(b)
  if (x === null || y === null) return false
  if (y === 0) return Math.abs(x) < 1e-9
  return Math.abs(x - y) / Math.abs(y) <= tolerance
}

/** in/out 两个比：缺哪个就只比另一个（有的站不给输出价） */
function pairMatches(inPrice, outPrice, officialIn, officialOut, tolerance = BASE_TOLERANCE) {
  const inHit = near(inPrice, officialIn, tolerance)
  const outHit = near(outPrice, officialOut, tolerance)
  if (num(inPrice) === null && num(outPrice) === null) return false
  if (num(inPrice) !== null && num(outPrice) !== null) {
    return num(officialIn) === null || num(officialOut) === null ? inHit && outHit : inHit && outHit
  }
  return num(inPrice) !== null ? inHit : outHit
}

/**
 * 官方峰/谷价：按模型名找基准价表里带 offPeak 的那一条。
 * 精确身份 → 最长前缀同族 → null（= 这个模型没有官方峰谷价，不标）。
 */
export function officialPeakOf(modelKey, benchmarks, settings = {}) {
  const table = benchmarks && typeof benchmarks === 'object' ? benchmarks : {}
  const aliases = settings?.modelAliases && typeof settings.modelAliases === 'object' ? settings.modelAliases : null
  const wanted = identityKey(String(modelKey || ''), aliases)
  if (!wanted) return null
  let best = null
  for (const name of Object.keys(table).sort()) {
    const entry = table[name]
    if (!entry || typeof entry !== 'object') continue
    const offIn = num(entry.offPeakIn)
    const offOut = num(entry.offPeakOut)
    if (offIn === null && offOut === null) continue // 这条模型官方没有分时价
    const id = identityKey(name, aliases)
    if (!id) continue
    const exact = id === wanted
    const prefix = !exact && wanted.startsWith(id)
    if (!exact && !prefix) continue
    if (prefix) {
      const boundary = wanted.charAt(id.length)
      if (boundary !== '-' && boundary !== '_' && boundary !== '.') continue
    }
    // 精确命中优先；同为前缀时取最长的那个（更具体的模型）
    if (!best || (exact && !best.exact) || (exact === best.exact && id.length > best.id.length)) {
      best = {
        key: name,
        id,
        exact,
        in: num(entry.in),
        out: num(entry.out),
        offPeakIn: offIn,
        offPeakOut: offOut,
        currency: String(entry.currency || ''),
      }
    }
  }
  return best
}

/**
 * 账单里该供给最近的原价（站点自己记账的口径）。
 * 模型按站点原文粗匹配（账本里的 model 就是站上写法），有分组时优先同分组。
 */
export function ledgerBaseOf(db, offer) {
  const days = db?.ledger?.[offer?.providerId]
  if (!days || typeof days !== 'object') return null
  const norm = (v) => String(v || '').trim().toLowerCase().replace(/\s+/g, '-')
  const want = norm(offer?.modelKey || offer?.upstreamName)
  if (!want) return null
  let fallback = null
  for (const day of Object.keys(days).sort().reverse()) {
    const rows = Array.isArray(days[day]?.rows) ? days[day].rows : []
    for (const row of rows) {
      if (norm(row?.model) !== want) continue
      const baseIn = num(row.baseIn)
      const baseOut = num(row.baseOut)
      if (baseIn === null && baseOut === null) continue
      const hit = { day, baseIn, baseOut, group: row.group || '', model: String(row.model || '') }
      if (offer.group && row.group && String(row.group) === String(offer.group)) return hit
      if (!fallback) fallback = hit
    }
  }
  return fallback
}

/**
 * 核心判定（纯函数）。
 *
 * @returns {{kind:string, source:'ledger'|'listed'|null, listed:{in:number|null,out:number|null},
 *            ledger:{baseIn:number|null,baseOut:number|null,day:string}|null,
 *            official:object|null, conflict:boolean}}
 */
export function judgeBaseBasis({ official = null, listed = {}, ledger = null, tolerance = BASE_TOLERANCE } = {}) {
  const base = {
    listed: { in: num(listed.in), out: num(listed.out) },
    ledger: ledger ? { baseIn: num(ledger.baseIn), baseOut: num(ledger.baseOut), day: ledger.day || null } : null,
    official: official || null,
    conflict: false,
    source: null,
    kind: BASE_KIND.none,
  }
  // 官方没有峰谷价 → 这个模型不适用峰谷，不标（不是「自定」，是「无」）
  if (!official) return base

  const kindOf = (inPrice, outPrice) => {
    if (pairMatches(inPrice, outPrice, official.in, official.out, tolerance)) return BASE_KIND.peak
    if (pairMatches(inPrice, outPrice, official.offPeakIn, official.offPeakOut, tolerance)) return BASE_KIND.offpeak
    return BASE_KIND.custom
  }

  const ledgerKind =
    base.ledger && (base.ledger.baseIn !== null || base.ledger.baseOut !== null)
      ? kindOf(base.ledger.baseIn, base.ledger.baseOut)
      : null
  const listedKind =
    base.listed.in !== null || base.listed.out !== null ? kindOf(base.listed.in, base.listed.out) : null

  // 账单优先：它是站点自己记账的原价，比页面上的标价可靠
  if (ledgerKind) {
    return {
      ...base,
      kind: ledgerKind,
      source: 'ledger',
      // 两套证据给出不同结论时标出来，title 里会写明「以账单为准」
      conflict: Boolean(listedKind && listedKind !== ledgerKind),
    }
  }
  if (listedKind) return { ...base, kind: listedKind, source: 'listed' }
  return base
}

/** 面向调用方的封装：一条供给 → 它的基准价口径。 */
export function baseBasisOf(db, offer, benchmarks) {
  const official = officialPeakOf(offer?.modelKey || offer?.upstreamName || '', benchmarks, db?.settings || {})
  return judgeBaseBasis({
    official,
    listed: { in: offer?.inPrice, out: offer?.outPrice },
    ledger: ledgerBaseOf(db, offer),
  })
}
