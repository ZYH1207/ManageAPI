/**
 * 审计日志：谁在什么时候改了什么，append-only 落盘。
 *
 * ## 为什么单独一个文件，不塞进 db.json
 *
 * 审计是**只增不改**的账，且量级远大于配置：一次同步就能产生几十条改价。塞进
 * db.json 意味着每次读配置都要反序列化它、每次写配置都要重写整份——热路径直接被
 * 拖慢。所以：**按天一个 JSONL 文件**，`~/.manage-api/audit/audit-YYYY-MM-DD.jsonl`，
 * 一天一行一条；查询按天读、超 90 天自动清。
 *
 * ## 三条硬规矩
 *
 * 1. **写入异步、失败不阻塞**：审计丢一条比请求变慢/变失败严重性低得多。所有写盘
 *    串在一根 promise 链上（保证同一进程内顺序），错误只打到 stderr。
 * 2. **不留明文密钥**：body 里 `key` / `token` / `secret` 这类字段在落盘前就被替换成
 *    `[REDACTED]`。
 * 3. **本模块不判断「该不该审计」**：调用方只对写操作调用它（GET 不记），
 *    这里只负责存与读。
 */

import { appendFile, mkdir, readdir, readFile, unlink } from 'node:fs/promises'
import { dirname, join } from 'node:path'

/** 保留天数：90 天够查一个季度的账，再长意义不大还占盘 */
export const AUDIT_KEEP_DAYS = 90

const SECRET_KEY = /^(key|apiKey|secret|token|adminToken|password|authorization|cookie)$/i

/** 一天一个文件；`day` 是 YYYY-MM-DD（本地时区） */
export function auditFileName(day) {
  return `audit-${day}.jsonl`
}

/** 本地时区的日期串：审计按「人看的日期」分组，用 UTC 会跨夜错位 */
export function localDay(now = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`
}

/** 递归脱敏：任何层级的敏感键都替换掉，避免 Key 进审计文件 */
export function redactAuditPayload(value, depth = 0) {
  if (value === null || value === undefined) return value
  if (depth > 6) return '[deep]'
  if (Array.isArray(value)) return value.slice(0, 50).map((v) => redactAuditPayload(v, depth + 1))
  if (typeof value !== 'object') return value
  const out = {}
  for (const [k, v] of Object.entries(value)) {
    if (SECRET_KEY.test(k)) out[k] = '[REDACTED]'
    else out[k] = redactAuditPayload(v, depth + 1)
  }
  return out
}

// 单进程内串行的写盘链：并发的 appendFile 会交错，顺序也就乱了
let writeChain = Promise.resolve()

/**
 * 追加一条审计（异步、永不抛）。
 *
 * @param {object} entry  {ts?, source, action, target?, payload?, ok?, error?, ms?}
 * @param {{dir:string, now?:Date}} ctx  dir = 审计目录（默认由调用方给 ~/.manage-api/audit）
 */
export function appendAudit(entry, { dir, now = new Date() } = {}) {
  if (!dir) return Promise.resolve(false)
  const record = {
    ts: String(entry?.ts || now.toISOString()),
    source: String(entry?.source || 'panel'),
    action: String(entry?.action || 'unknown'),
    ...(entry?.target && typeof entry.target === 'object' ? { target: entry.target } : {}),
    ...(entry?.payload !== undefined ? { payload: redactAuditPayload(entry.payload) } : {}),
    ok: entry?.ok !== false,
    ...(entry?.error ? { error: String(entry.error).slice(0, 300) } : {}),
    ...(Number.isFinite(entry?.ms) ? { ms: Math.round(Number(entry.ms)) } : {}),
  }
  const line = `${JSON.stringify(record)}\n`
  const file = join(dir, auditFileName(localDay(now)))
  writeChain = writeChain
    .then(async () => {
      await mkdir(dir, { recursive: true })
      await appendFile(file, line, 'utf8')
      return true
    })
    .catch((error) => {
      // 审计写失败不许影响业务：只打一行日志
      console.error('[audit] 写入失败（不影响主流程）：', error && error.message ? error.message : error)
      return false
    })
  return writeChain
}

/** 等所有排队的审计落盘（测试与优雅退出用；业务路径不要 await 它） */
export async function flushAudit() {
  try {
    await writeChain
  } catch {
    /* appendAudit 已经吞过错了 */
  }
}

/**
 * 清理超期文件。只删本模块自己写的 `audit-YYYY-MM-DD.jsonl`，别碰目录里别的东西。
 * @returns {Promise<string[]>} 被删掉的文件名
 */
export async function pruneAudit({ dir, keepDays = AUDIT_KEEP_DAYS, now = new Date() } = {}) {
  if (!dir) return []
  const cutoff = new Date(now.getTime() - keepDays * 24 * 60 * 60 * 1000)
  const cutoffDay = localDay(cutoff)
  let names = []
  try {
    names = await readdir(dir)
  } catch {
    return []
  }
  const removed = []
  for (const name of names) {
    const m = /^audit-(\d{4}-\d{2}-\d{2})\.jsonl$/.exec(name)
    if (!m) continue
    // 日期串可直接字典序比较（ISO 格式）
    if (m[1] >= cutoffDay) continue
    try {
      await unlink(join(dir, name))
      removed.push(name)
    } catch {
      /* 删不掉就算了，下次再试 */
    }
  }
  return removed
}

/**
 * 读审计，**最新在前**。
 *
 * @param {{dir:string, days?:number, providerId?:string, action?:string, limit?:number, now?:Date}} opts
 * @returns {Promise<object[]>}
 */
export async function readAudit({ dir, days = 7, providerId = '', action = '', limit = 200, now = new Date() } = {}) {
  if (!dir) return []
  const span = Math.min(Math.max(Number(days) || 7, 1), AUDIT_KEEP_DAYS)
  const max = Math.min(Math.max(Number(limit) || 200, 1), 2000)
  const wanted = []
  for (let i = 0; i < span; i += 1) {
    wanted.push(auditFileName(localDay(new Date(now.getTime() - i * 24 * 60 * 60 * 1000))))
  }
  const out = []
  for (const name of wanted) {
    let text = ''
    try {
      text = await readFile(join(dir, name), 'utf8')
    } catch {
      continue // 那天没有审计文件很正常
    }
    const lines = text.split('\n')
    // 从后往前读：最新的在前，够 limit 就停
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const line = lines[i].trim()
      if (!line) continue
      let entry
      try {
        entry = JSON.parse(line)
      } catch {
        continue // 半行（进程被 kill）直接跳过，不让一条坏行毁掉整页
      }
      if (providerId && String(entry?.target?.providerId || '') !== providerId) continue
      if (action && String(entry?.action || '') !== action) continue
      out.push(entry)
      if (out.length >= max) return out
    }
  }
  return out
}

/**
 * 把一次 HTTP 写请求翻译成审计条目（纯函数，方便单测）。
 *
 * 为什么用「方法 + 路径」推导、而不是每个路由各写一份：路由有几十条，
 * 逐个挂必然漏，以后新增的写操作还会静默不记账。这里一条兜底，全部覆盖。
 */
export function auditEntryFromRequest({ method, pathname, body, ok = true, error = '', ms = null, now = new Date(), source = '' }) {
  const m = String(method || '').toUpperCase()
  if (m === 'GET' || m === 'HEAD' || m === 'OPTIONS') return null
  const path = String(pathname || '')
  if (!path.startsWith('/api/')) return null
  const action = actionOf(m, path)
  const target = targetOf(path, body)
  return {
    ts: now.toISOString(),
    source: String(source || body?.source || 'panel'),
    action,
    ...(target ? { target } : {}),
    ...(body && typeof body === 'object' && Object.keys(body).length > 0 ? { payload: body } : {}),
    ok: ok !== false,
    ...(error ? { error: String(error) } : {}),
    ...(Number.isFinite(ms) ? { ms } : {}),
  }
}

/** `/api/providers/p_123/balance` → `provider.balance`；`/api/settings` → `settings.update` */
function actionOf(method, pathname) {
  const m = String(method || '').toUpperCase()
  const parts = pathname.replace(/^\/api\//, '').split('/').filter(Boolean)
  if (parts.length === 0) return `${m.toLowerCase()}.root`
  // 第一段可能是复数资源名，统一成单数
  const singular = (seg) => seg.replace(/s$/, '').replace(/ie$/, 'y')
  const resource = singular(parts[0] || '')
  // 第二段是 id（形如 p_xxx / o_xxx / gk_xxx 或路由自己的单词）时往后取动词
  const looksId = (seg) => /^[a-z]{1,3}_[A-Za-z0-9]/.test(seg) || /^\d+$/.test(seg)
  const rest = parts.slice(1).filter((seg) => !looksId(seg))
  const verb = rest.length > 0 ? rest[rest.length - 1] : ''
  const base = verb ? `${resource}.${verb}` : resource
  if (verb) return base
  return m === 'POST' ? `${resource}.create` : m === 'DELETE' ? `${resource}.delete` : `${resource}.update`
}

/** 从路径与 body 里抽目标（站/模型/分组），检索与追责都靠它 */
function targetOf(pathname, body) {
  const parts = pathname.replace(/^\/api\//, '').split('/').filter(Boolean)
  const idSeg = parts.slice(1).find((seg) => /^[a-z]{1,3}_[A-Za-z0-9]/.test(seg))
  const target = {}
  if (idSeg) {
    if (/^p_/.test(idSeg)) target.providerId = idSeg
    else if (/^o_/.test(idSeg)) target.offerId = idSeg
    else if (/^c_/.test(idSeg)) target.credentialId = idSeg
    else if (/^gk_/.test(idSeg)) target.gatewayKeyId = idSeg
  }
  if (body && typeof body === 'object') {
    if (body.providerId) target.providerId = String(body.providerId)
    if (body.modelKey) target.modelKey = String(body.modelKey)
    if (body.group !== undefined && body.group !== null) target.group = String(body.group)
    if (body.offerId) target.offerId = String(body.offerId)
  }
  return Object.keys(target).length > 0 ? target : null
}
