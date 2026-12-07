/**
 * 用量统计：按天 × Key × 站点 × 模型 聚合。
 *
 * 独立于 db.json 存（usage.json），因为它是唯一会持续增长的数据，
 * 混在主文件里会让每次写配置都变慢。
 *
 * 聚合而非明细：个人用量一天几百次请求，按维度聚合后文件一年也就几十 KB。
 */
import { join } from 'node:path'
import { readFile, mkdir } from 'node:fs/promises'
import { dataDir } from './store.js'
import { writeJsonAtomic } from './fsx.js'
// 本地日期键的唯一实现在 dates.js；这里 re-export 供既有调用方（monitor.js 等）继续使用
import { localDayKey, localMonthStart } from './dates.js'
export { localDayKey, localMonthStart }

let cache = null
let writeChain = Promise.resolve()

function filePath() {
  return join(dataDir(), 'usage.json')
}

function emptyRow() {
  return {
    requests: 0,
    errors: 0,
    input: 0,
    output: 0,
    cached: 0,
    // 缓存写入（站点按 cache_creation 单独计费，通常是输入价的 1.25 倍）。
    // 之前完全没记，这部分花费一直按 0 算——累计能到几万 token
    cacheCreation: 0,
    // 1 = 这一行的 input 里包含缓存（老数据）；新记录 input 是净值，不写这个字段
    inputIncludesCached: 0,
    latencySum: 0,
    latencyCount: 0,
    ttftSum: 0,
    ttftCount: 0,
  }
}

export async function readUsage() {
  if (cache) return cache
  try {
    const raw = JSON.parse(await readFile(filePath(), 'utf8'))
    cache = { version: 1, days: raw?.days && typeof raw.days === 'object' ? raw.days : {} }
  } catch {
    cache = { version: 1, days: {} }
  }
  return cache
}

async function flush() {
  const data = await readUsage()
  await mkdir(dataDir(), { recursive: true })
  await writeJsonAtomic(filePath(), data)
}

/**
 * 解析用量复合键 `keyId|providerId|model`。
 * model 排最后且模型名本身可能含 `|`——前两段是内部生成的 id（不含 |），
 * 剩余段重新 join 才能还原。usage 汇总、监控花费、用量核对三处共用这一份。
 */
export function parseUsageComposite(composite) {
  const [keyId, providerId, ...modelParts] = String(composite).split('|')
  return { keyId, providerId, model: modelParts.join('|') }
}

function todayKey(iso) {
  return localDayKey(iso ? new Date(iso) : new Date())
}

/**
 * 记一次请求。写入串行化，避免并发请求互相覆盖。
 * @param {{keyId:string, providerId:string, model:string, inputTokens?:number,
 *          outputTokens?:number, cachedTokens?:number, cacheCreationTokens?:number,
 *          latencyMs?:number, ttftMs?:number, ok?:boolean, ts?:string}} entry
 */
export async function recordUsage(entry) {
  const data = await readUsage()
  const day = todayKey(entry.ts)
  if (!data.days[day]) data.days[day] = {}
  const bucket = data.days[day]
  const composite = `${entry.keyId || '-'}|${entry.providerId || '-'}|${entry.model || '-'}`
  const row = bucket[composite] || emptyRow()

  row.requests += 1
  if (entry.ok === false) row.errors += 1
  // input 存**净值**（不含缓存读/写）：站点计费把「新读」「命中缓存」「写入缓存」
  // 当成三个独立项，混在一个字段里再做减法还原，边界一定会漂。
  // 老数据没有 inputIncludesCached 标记，花费算法仍按「input 含缓存」还原
  const rawInput = Number(entry.inputTokens) || 0
  const cached = Number(entry.cachedTokens) || 0
  const cacheCreation = Number(entry.cacheCreationTokens) || 0
  row.input += Math.max(0, rawInput - cached - cacheCreation)
  row.output += Number(entry.outputTokens) || 0
  row.cached += cached
  row.cacheCreation += cacheCreation
  if (Number.isFinite(entry.latencyMs)) {
    row.latencySum += entry.latencyMs
    row.latencyCount += 1
  }
  if (Number.isFinite(entry.ttftMs)) {
    row.ttftSum += entry.ttftMs
    row.ttftCount += 1
  }
  bucket[composite] = row

  writeChain = writeChain.then(flush).catch(() => {})
  return writeChain
}

/** 最近 n 天的日期键（本地日），从旧到新。 */
function recentDays(count) {
  const days = []
  const now = new Date()
  for (let i = count - 1; i >= 0; i -= 1) {
    days.push(localDayKey(new Date(now.getTime() - i * 86400000)))
  }
  return days
}

function addRow(target, row) {
  target.requests += row.requests
  target.errors += row.errors
  target.input += row.input
  target.output += row.output
  target.cached += row.cached
  // 缓存写入此前漏加：byModel/byDay 等汇总行的 cacheCreation 恒 0，
  // 一旦有展示方读汇总（而不是原始 days）就会少算一笔缓存写费用
  target.cacheCreation += row.cacheCreation || 0
  target.latencySum += row.latencySum
  target.latencyCount += row.latencyCount
  target.ttftSum += row.ttftSum
  target.ttftCount += row.ttftCount
}

function finalize(row) {
  return {
    ...row,
    avgLatencyMs: row.latencyCount ? Math.round(row.latencySum / row.latencyCount) : null,
    avgTtftMs: row.ttftCount ? Math.round(row.ttftSum / row.ttftCount) : null,
  }
}

/**
 * 汇总最近 N 天。返回按天、按 Key、按站点、按模型的四个切面。
 */
/** 插件推送里「这台网关自己」的 providerId 形态：manage-api、dsh-manage-api、manageapi… */
const GATEWAY_ALIAS_RE = /^(?:dsh[-_])?manage[-_]?api(?:\/|$)/i

/** 用量复合键的分隔符 */
/**
 * 用量汇总。
 *
 * source：
 *   'gateway'（默认）—— 只算走 ManageAPI 网关的请求，网页端的口径
 *   'dsh'            —— 只算 DSH 插件推来的「直连渠道」用量（没走网关）
 *   'all'            —— 两者相加
 *
 * 为什么分开：这是网关的控制台，「按站点」表是拿来比站点单价与可用性的；
 * DSH 直连渠道没有供给、没有价格，混进来既不参与比价，还会让人误以为
 * 凭空多了几个站。插件端要看自己的出口，用 source=dsh 单独取。
 */
export async function usageSummary({ days = 30, source = 'gateway', sinceDay = null } = {}) {
  const data = await readUsage()
  // sinceDay（YYYY-MM-DD）用于「本周 / 本月」这种自然周期：先取最近 days 天，
  // 再把窗口之前的日期剔掉。不直接用「最近 N 天」是因为周一/月初不是固定回看长度。
  const range = recentDays(Math.max(1, Number(days) || 1)).filter((day) => !sinceDay || day >= sinceDay)
  const rangeSet = new Set(range)

  const totals = emptyRow()
  const byKey = {}
  const byProvider = {}
  const byModel = {}
  const byDay = {}

  for (const [day, bucket] of Object.entries(data.days)) {
    if (!rangeSet.has(day)) continue
    const dayTotal = byDay[day] || emptyRow()
    for (const [composite, row] of Object.entries(bucket)) {
      // 复合键 keyId|providerId|model，model 可能含 |——统一走 parseUsageComposite
      const { keyId, providerId, model } = parseUsageComposite(composite)
      const fromPluginKey = keyId === 'dsh-plugin' || String(providerId).startsWith('dsh:')
      // 插件把「走网关」的调用也推过一次，键名是 dsh:<这台网关的名字>，
      // 那是网关自己已经记过的行，两个口径里都不能再算一遍。
      const gatewayAlias = fromPluginKey && GATEWAY_ALIAS_RE.test(String(providerId).replace(/^dsh:/, ''))
      const fromPlugin = fromPluginKey && !gatewayAlias
      if (gatewayAlias) continue
      if (source === 'gateway' && fromPlugin) continue
      if (source === 'dsh' && !fromPlugin) continue
      addRow(totals, row)
      addRow(dayTotal, row)
      if (!byKey[keyId]) byKey[keyId] = emptyRow()
      addRow(byKey[keyId], row)
      if (!byProvider[providerId]) byProvider[providerId] = emptyRow()
      addRow(byProvider[providerId], row)
      if (!byModel[model]) byModel[model] = emptyRow()
      addRow(byModel[model], row)
    }
    byDay[day] = dayTotal
  }

  const finalizeMap = (map) =>
    Object.fromEntries(Object.entries(map).map(([k, v]) => [k, finalize(v)]))

  return {
    days: range,
    totals: finalize(totals),
    byKey: finalizeMap(byKey),
    byProvider: finalizeMap(byProvider),
    byModel: finalizeMap(byModel),
    byDay: Object.fromEntries(
      range.map((day) => [day, finalize(byDay[day] || emptyRow())]),
    ),
  }
}

/**
 * 某一天某把 Key 已用 token（用于月度限额判断）。
 *
 * 口径：**计费口径的总量**，不是「净值输入 + 输出」。
 *   recordUsage 存的 row.input 是净值（已扣掉 cached / cacheCreation，见那里的注释），
 *   只加 input + output 会让重度命中缓存的 Key 低报一个量级（实测 95% 命中的长前缀
 *   能低报 90% 以上）——限额形同虚设，缓存用得越多越「白嫖」。
 *   缓存读与缓存写同样是这次请求处理过的 token，限额必须一起算。
 *
 * 老数据兼容：老行 input 里**含**缓存（那时还没有 inputIncludesCached 字段），
 *   再加一遍就是重复计数。判据与 core/monitor.js 的花费算法保持一致：
 *   没有 inputIncludesCached 字段 = 老行。cacheCreation 字段老行也可能有，
 *   它从来不在 input 里，一律另加。
 */
export async function tokensUsedByKey(keyId, sinceDay) {
  const data = await readUsage()
  let total = 0
  for (const [day, bucket] of Object.entries(data.days)) {
    if (day < sinceDay) continue
    for (const [composite, row] of Object.entries(bucket)) {
      if (!composite.startsWith(`${keyId}|`)) continue
      const netInput = Number(row.input) || 0
      const cached = Number(row.cached) || 0
      const cacheCreation = Number(row.cacheCreation) || 0
      // 老行（没有 inputIncludesCached）：input 已含缓存，再加一遍就是重复计数；
      // cacheCreation 是后加的字段，老行里恒为空，这里照样加（为 0 不影响）
      const legacyInput = row.inputIncludesCached === undefined
      const grossInput = legacyInput ? netInput + cacheCreation : netInput + cached + cacheCreation
      total += grossInput + (Number(row.output) || 0)
    }
  }
  return total
}
