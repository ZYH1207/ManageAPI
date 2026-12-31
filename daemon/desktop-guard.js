/**
 * 桌面模式（--desktop）的启动前保护与结构化状态消息。
 *
 * 普通 CLI 启动时，db.json 缺失会被 readDb() 当成空库，随后 ensureGatewayKeys()
 * 直接把空库写回去——如果用户的数据其实是「丢了 / 坏了」，这一步就会把最后的恢复
 * 线索覆盖掉。桌面模式在拿锁之后、任何业务写入和启动备份轮转之前先做一次只读检查：
 *   - 新安装（数据目录和备份都为空）→ 放行；
 *   - 已有数据迹象但主库缺失 / 空 / 解析失败 / 高版本 / 有密文缺 master.key
 *     → 暂停初始化，把现场另存一份，报告最近的可用备份候选，由用户或恢复流程处理。
 *
 * 状态行格式（一行一条，独立前缀，供 Rust 壳逐行限长解析）：
 *   MANAGEAPI_READY {"protocol":1,"pid":123,"status":"ready","port":4319,...}
 *   MANAGEAPI_READY {"protocol":1,"pid":123,"status":"blocked","code":"db-corrupt",...}
 */
import { access, copyFile, mkdir, readdir, readFile, stat } from 'node:fs/promises'
import { constants } from 'node:fs'
import { join } from 'node:path'
import { DB_VERSION } from '../core/store.js'

export const READY_PREFIX = 'MANAGEAPI_READY '
export const READY_PROTOCOL = 1
const MAX_LINE = 512

const BACKUP_NAME = /^\d{4}-\d{2}-\d{2}_\d{6}(?:-\d+)?$/
const DATA_MARKERS = [
  'usage.json',
  'benchmark.json',
  'free.json',
  'responses.json',
  'master.key',
  'cache-samples',
  'browser-profiles',
]

async function exists(p) {
  try {
    await access(p, constants.F_OK)
    return true
  } catch {
    return false
  }
}

/** 输出一条结构化状态行；超长时截断 message，保证单行限长。 */
export function emitReady(payload = {}) {
  const line = {
    protocol: READY_PROTOCOL,
    pid: process.pid,
    ts: new Date().toISOString(),
    ...payload,
  }
  let text = READY_PREFIX + JSON.stringify(line)
  if (text.length > MAX_LINE) {
    const trimmed = { ...line, message: String(line.message || '').slice(0, 200) }
    text = READY_PREFIX + JSON.stringify(trimmed)
  }
  console.log(text)
}

/** 递归找形如 {iv,tag,data} 的密文对象（凭据 / 平台令牌都走 encryptSecret）。 */
function hasCiphertext(value, depth = 0) {
  if (!value || typeof value !== 'object' || depth > 6) return false
  if (Array.isArray(value)) return value.some((item) => hasCiphertext(item, depth + 1))
  if (
    typeof value.iv === 'string' &&
    typeof value.tag === 'string' &&
    typeof value.data === 'string' &&
    value.data.length > 0
  ) {
    return true
  }
  return Object.values(value).some((item) => hasCiphertext(item, depth + 1))
}

async function backupCandidates(backupDir) {
  let entries
  try {
    entries = await readdir(backupDir, { withFileTypes: true })
  } catch {
    return []
  }
  const dirs = entries
    .filter((entry) => entry.isDirectory() && BACKUP_NAME.test(entry.name))
    .map((entry) => entry.name)
    .sort()
    .reverse()
  const out = []
  for (const name of dirs) {
    const dir = join(backupDir, name)
    const db = join(dir, 'db.json')
    if (!(await exists(db))) continue
    let usable = false
    try {
      const parsed = JSON.parse(await readFile(db, 'utf8'))
      const version = Number(parsed?.version)
      usable = parsed && typeof parsed === 'object' && !Array.isArray(parsed) && (!Number.isFinite(version) || version <= DB_VERSION)
    } catch {
      usable = false
    }
    const hasKey = await exists(join(dir, 'master.key'))
    out.push({ dir, usable, hasKey })
    if (out.length >= 5) break
  }
  return out
}

/** 把现场另存一份（只复制，不移动、不删除原文件）。 */
async function preserveScene(dataDir, dbFile, reason) {
  if (!(await exists(dbFile))) return null
  try {
    const dir = join(dataDir, 'recovery')
    await mkdir(dir, { recursive: true })
    const stamp = new Date().toISOString().replace(/[:.]/g, '-')
    const target = join(dir, `db.json.${reason}-${stamp}`)
    await copyFile(dbFile, target)
    return target
  } catch {
    return null
  }
}

/**
 * 桌面模式启动前检查（只读 + 异常时另存现场）。
 *
 * @returns {Promise<{ok:true,status:'fresh'|'ok'} | {ok:false,status:'blocked',code:string,message:string,backup?:string,scene?:string}>}
 */
export async function desktopPreflight({ dataDir, backupDir }) {
  const dbFile = join(dataDir, 'db.json')
  const hasDb = await exists(dbFile)
  const backups = await backupCandidates(backupDir)

  const block = async (code, message, { scene = false } = {}) => ({
    ok: false,
    status: 'blocked',
    code,
    message,
    backup: backups.find((b) => b.usable)?.dir || backups[0]?.dir || null,
    scene: scene ? await preserveScene(dataDir, dbFile, code) : null,
  })

  if (!hasDb) {
    const markers = []
    for (const name of DATA_MARKERS) {
      if (await exists(join(dataDir, name))) markers.push(name)
    }
    if (markers.length > 0 || backups.length > 0) {
      return block(
        'db-missing',
        `数据目录里没有 db.json，但发现已有数据迹象（${markers.join(', ') || '备份目录'}）。已暂停初始化，避免空库覆盖历史数据。`,
      )
    }
    return { ok: true, status: 'fresh' }
  }

  let info
  try {
    info = await stat(dbFile)
  } catch (error) {
    return block('db-unreadable', `无法读取数据文件：${error.message}`)
  }
  if (!info.isFile()) {
    return block('db-unreadable', 'db.json 不是普通文件')
  }

  let raw
  try {
    raw = await readFile(dbFile, 'utf8')
  } catch (error) {
    return block('db-unreadable', `无法读取数据文件：${error.message}`)
  }
  if (!raw.trim()) {
    return block('db-empty', 'db.json 是空文件。已暂停初始化并另存现场，请检查备份后再决定是否重建。', { scene: true })
  }

  let parsed
  try {
    parsed = JSON.parse(raw)
  } catch (error) {
    return block('db-corrupt', `db.json 解析失败：${error.message}。已暂停初始化并另存现场。`, { scene: true })
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return block('db-corrupt', 'db.json 结构异常（不是对象）。已暂停初始化并另存现场。', { scene: true })
  }

  const version = Number(parsed.version)
  if (Number.isFinite(version) && version > DB_VERSION) {
    return block(
      'db-newer-version',
      `数据由更新版本的 ManageAPI 写入（version ${parsed.version}，当前支持 ${DB_VERSION}）。已暂停写入，请升级后再试。`,
    )
  }

  if (hasCiphertext(parsed) && !(await exists(join(dataDir, 'master.key')))) {
    return block('missing-master-key', '数据里有加密凭据但缺少 master.key。已暂停初始化，请先从备份恢复 master.key。')
  }

  return { ok: true, status: 'ok' }
}
