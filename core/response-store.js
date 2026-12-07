/**
 * Responses API 的会话状态存储。
 *
 * OpenAI Responses 允许客户端只传 `previous_response_id`，由服务端把上一轮的
 * 上下文拼回来。上游只会无状态的 chat/completions，所以网关必须自己记住
 * 「上一轮发给上游的 messages + 这一轮的 assistant 输出」，下一轮再展开。
 *
 * 设计约束：
 * - 有界：条数、总字节、TTL 三重上限，避免长会话把磁盘吃满。
 * - 不拖慢热路径：落盘攒批（默认 1 秒），写失败只告警、不影响已经返回的响应。
 * - 可关闭：MANAGE_API_RESPONSE_STORE=0 时完全退化成无状态。
 *
 * 注意：这里保存的是**明文对话内容**，和 db.json 一样属于本机数据，
 * 不要提交仓库、不要放公共网盘。
 */
import { readFile, mkdir, chmod } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'
import { writeFileAtomic } from './fsx.js'

const MAX_RECORDS = 200
const MAX_TOTAL_BYTES = 64 * 1024 * 1024
const MAX_RECORD_BYTES = 8 * 1024 * 1024
const TTL_MS = 24 * 3600 * 1000
const FLUSH_DELAY_MS = 1000

/** 与 store.js 的 dataDir() 同口径；这里不 import 是为了避开 store→monitor→usage 的循环依赖。 */
function dataDir() {
  return process.env.MANAGE_API_HOME || join(homedir(), '.manage-api')
}

function filePath() {
  return join(dataDir(), 'responses.json')
}

export function responseStoreEnabled() {
  return process.env.MANAGE_API_RESPONSE_STORE !== '0'
}

let records = new Map()
// 每条记录的字节数 / 已序列化 JSON 单独缓存：落盘时直接拼字符串，
// 避免每次保存都把所有历史记录重新 JSON.stringify 一遍（长会话下会阻塞事件循环）
const sizes = new Map()
const serialized = new Map()
let loaded = false
let loading = null
let flushTimer = null
let writeChain = Promise.resolve()
// 最近一次保存的完成信号；退出时等它落盘，避免「刚完成但还没进 Map」的记录丢失
let pendingSave = Promise.resolve()

function byteSize(value) {
  try {
    return Buffer.byteLength(JSON.stringify(value))
  } catch {
    return 0
  }
}

function totalBytes() {
  let total = 0
  for (const size of sizes.values()) total += size
  return total
}

function prune(now = Date.now()) {
  for (const [id, record] of records) {
    if (!record || now - Number(record.savedAt || 0) > TTL_MS) {
      records.delete(id)
      sizes.delete(id)
      serialized.delete(id)
    }
  }
  let total = totalBytes()
  if (records.size <= MAX_RECORDS && total <= MAX_TOTAL_BYTES) return
  const oldestFirst = [...records.entries()].sort(
    (a, b) => Number(a[1]?.savedAt || 0) - Number(b[1]?.savedAt || 0),
  )
  for (const [id] of oldestFirst) {
    if (records.size <= MAX_RECORDS && total <= MAX_TOTAL_BYTES) break
    total -= sizes.get(id) ?? 0
    records.delete(id)
    sizes.delete(id)
    serialized.delete(id)
  }
}

async function load() {
  if (loaded) return
  if (loading) return loading
  loading = (async () => {
    try {
      const raw = JSON.parse(await readFile(filePath(), 'utf8'))
      for (const [id, record] of Object.entries(raw?.records || {})) {
        if (record && typeof record === 'object') {
          const text = JSON.stringify(record)
          records.set(id, record)
          sizes.set(id, Buffer.byteLength(text))
          serialized.set(id, text)
        }
      }
    } catch {
      /* 文件不存在或坏掉：从空存储开始，不阻塞请求 */
    }
    prune()
    loaded = true
  })().finally(() => {
    loading = null
  })
  return loading
}

/** 取一轮已保存的响应；过期/不存在返回 null。 */
export async function getResponse(id) {
  if (!responseStoreEnabled() || !id) return null
  await load()
  const key = String(id)
  const record = records.get(key)
  if (!record) return null
  if (Date.now() - Number(record.savedAt || 0) > TTL_MS) {
    records.delete(key)
    sizes.delete(key)
    serialized.delete(key)
    return null
  }
  return record
}

/** 保存一轮响应（含下一轮续接所需的 messages）。 */
export async function saveResponse(record) {
  if (!responseStoreEnabled() || !record?.id) return
  const task = (async () => {
    await load()
    const stored = { ...record, savedAt: Date.now() }
    const text = JSON.stringify(stored)
    const size = Buffer.byteLength(text)
    // 单条过大（比如带了超长图片 data URL）直接放弃保存，避免拖垮整个存储。
    // 客户端已经拿到 id，下一轮续接会 400，所以至少留一条日志便于排查。
    if (size > MAX_RECORD_BYTES) {
      console.warn(`[responses] 会话记录过大（${size} 字节），已跳过保存：${stored.id}`)
      return
    }
    const key = String(stored.id)
    records.set(key, stored)
    sizes.set(key, size)
    serialized.set(key, text)
    prune()
    scheduleFlush()
  })()
  pendingSave = task.catch(() => {})
  return pendingSave
}

export async function deleteResponse(id) {
  if (!id) return false
  await load()
  const key = String(id)
  const existed = records.delete(key)
  sizes.delete(key)
  serialized.delete(key)
  if (existed) scheduleFlush()
  return existed
}

function scheduleFlush() {
  if (flushTimer) return
  flushTimer = setTimeout(() => {
    flushTimer = null
    flush().catch(() => {})
  }, FLUSH_DELAY_MS)
  if (typeof flushTimer.unref === 'function') flushTimer.unref()
}

async function flush() {
  // 用缓存的单条 JSON 直接拼整份文件，不再对历史记录重复 stringify
  const parts = []
  for (const [id, record] of records) {
    parts.push(`${JSON.stringify(id)}:${serialized.get(id) ?? JSON.stringify(record)}`)
  }
  const text = `{"version":1,"records":{${parts.join(',')}}}`
  const run = async () => {
    await mkdir(dataDir(), { recursive: true, mode: 0o700 })
    await writeFileAtomic(filePath(), text)
    // 里面是明文对话，和 master.key 一样只允许当前用户读
    await chmod(filePath(), 0o600).catch(() => {})
  }
  // 串行化：两次 flush 并发写同一个文件会在 Windows 上撞 rename
  writeChain = writeChain.then(run, run)
  return writeChain
}

/** 退出前/测试里强制落盘。 */
export async function flushResponseStore() {
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  // 等最近一次保存走完 load→写入内存，再判断 loaded；否则刚完成的一轮可能还没进 Map
  await pendingSave
  if (loading) await loading
  if (!loaded) return
  await flush()
}

/** 测试用：清空内存状态（不删磁盘文件）。 */
export function resetResponseStoreForTests() {
  records = new Map()
  sizes.clear()
  serialized.clear()
  loaded = false
  loading = null
  pendingSave = Promise.resolve()
  if (flushTimer) {
    clearTimeout(flushTimer)
    flushTimer = null
  }
  writeChain = Promise.resolve()
}
