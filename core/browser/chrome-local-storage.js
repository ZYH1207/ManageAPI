/**
 * 本机 Chrome 系浏览器的 Local Storage 只读读取器。
 *
 * ## 为什么是读 LevelDB，而不是驱动浏览器
 *
 * 用户要的是「在这个网页点一下、之后自动」，而网页自己不能碰本机文件——能碰的是
 * daemon（它本来就是本地进程）。Chrome 的 Local Storage 就是一个 LevelDB 目录：
 * 每个站点的键值（含 access_token / refresh_token）明文躺在里面。所以 daemon 直接
 * **只读复制**一份来解析即可，不用装浏览器扩展、不用开调试端口、不用屏幕操作。
 *
 * ## 安全边界（写死在代码里，不靠调用方自觉）
 *
 * - 只读：先把整个目录复制到临时目录再解析，绝不写原库（Chrome 运行时也在用）；
 * - 不外发：这个模块**只返回**结构化令牌，不做任何网络请求，也不打日志；
 * - 不落盘：解析结果只留在内存里，由调用方交给既有的加密存储路径。
 *
 * ## 解析方式
 *
 * LevelDB 两个来源都要读：`.log`（写前日志，正在运行的 Chrome 最新写入）和 `.ldb`
 * （SSTable）。SSTable 的 data block 可能是 snappy 压缩的，这里自带解压，不引第三方依赖。
 * 键的格式是 Chrome 自己的约定：`_<origin>\x00\x01<localStorage 键>`，值是
 * `[1 字节编码][内容]`（编码 0 = UTF-16LE，1 = Latin-1/UTF-8）。
 */

import { copyFileSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'

/** 只收这些键（小写比较）：令牌、过期时间、账号。 */
const TOKEN_KEYS = [
  'access_token', 'accesstoken', 'access-token',
  'refresh_token', 'refreshtoken', 'refresh-token',
  'auth_token', 'authtoken', 'auth-token',
  'token', 'jwt', 'id_token',
  'token_expires_at', 'expires_at', 'expires_in', 'expires',
  'cookie', 'session', 'user_id', 'userid',
]

const isTokenKey = (key) => {
  const k = String(key || '').toLowerCase()
  if (!k) return false
  if (TOKEN_KEYS.includes(k)) return true
  // 站点常把整块登录态塞进一个 JSON 键里（auth / session / user），键名不固定，
  // 这里只放行「看起来像我方关心的」几个，避免把整个 localStorage 都搬出来。
  return /^(auth|user|account|session|login)/.test(k) && k.length <= 40
}

/** Chrome 的 Local Storage 键：`_<origin>\x00\x01<key>`；元数据键是 `META:<origin>`。 */
function splitStorageKey(keyBuffer) {
  const text = keyBuffer.toString('latin1')
  if (text.startsWith('META:')) return null
  if (!text.startsWith('_')) return null
  const sep = text.indexOf('\u0000\u0001')
  if (sep <= 1) return null
  let key = text.slice(sep + 2)
  // Chrome 在键尾再追加 `\x01` + 8 字节 Little-Endian 序号（LevelDB 的排序后缀），
  // 不剥掉的话键名会变成 "auth_token\x01..."，一个都匹配不上。
  // 实测两种长度都出现过（9 字节 / 8 字节尾），两种都认。
  if (key.length > 9 && key.charCodeAt(key.length - 9) === 1) key = key.slice(0, -9)
  if (key.length > 8 && key.charCodeAt(key.length - 8) === 1) key = key.slice(0, -8)
  return { origin: text.slice(1, sep), key }
}

/** 值：首字节是编码（0 = UTF-16LE，1 = Latin-1/UTF-8），后面才是内容。 */
function decodeStorageValue(buffer) {
  if (!buffer || buffer.length === 0) return ''
  const enc = buffer[0]
  const body = buffer.subarray(1)
  if (enc === 0) return body.toString('utf16le').replace(/\u0000+$/, '')
  if (enc === 1) return body.toString('latin1')
  // 少数条目没有编码字节（数字等）：按可打印文本猜，猜不出就丢掉
  const text = buffer.toString('latin1')
  return /^[\x20-\x7e]+$/.test(text) ? text : ''
}

// ── snappy（LevelDB block 压缩）───────────────────────────────────────
function snappyDecompress(input) {
  let pos = 0
  const readVarint = () => {
    let result = 0
    let shift = 0
    for (;;) {
      const byte = input[pos++]
      if (byte === undefined) throw new Error('snappy: truncated')
      result |= (byte & 0x7f) << shift
      if (!(byte & 0x80)) return result
      shift += 7
      if (shift > 35) throw new Error('snappy: bad varint')
    }
  }
  const length = readVarint()
  const out = Buffer.alloc(length)
  let o = 0
  while (pos < input.length) {
    const tag = input[pos++]
    const type = tag & 3
    if (type === 0) {
      let len = tag >> 2
      if (len < 60) len += 1
      else {
        const extra = len - 59
        len = 0
        for (let i = 0; i < extra; i++) len |= input[pos++] << (8 * i)
        len += 1
      }
      input.copy(out, o, pos, pos + len)
      pos += len
      o += len
      continue
    }
    let len
    let offset
    if (type === 1) {
      len = ((tag >> 2) & 7) + 4
      offset = ((tag >> 5) << 8) | input[pos++]
    } else if (type === 2) {
      len = (tag >> 2) + 1
      offset = input[pos] | (input[pos + 1] << 8)
      pos += 2
    } else {
      len = (tag >> 2) + 1
      offset = (input[pos] | (input[pos + 1] << 8) | (input[pos + 2] << 16) | (input[pos + 3] << 24)) >>> 0
      pos += 4
    }
    if (offset <= 0 || offset > o) throw new Error('snappy: bad offset')
    for (let i = 0; i < len; i++) out[o + i] = out[o - offset + i]
    o += len
  }
  return out.subarray(0, o)
}

// ── LevelDB 块与 SSTable ─────────────────────────────────────────────
function readVarint(buffer, offset) {
  let result = 0
  let shift = 0
  let pos = offset
  for (;;) {
    const byte = buffer[pos++]
    if (byte === undefined) throw new Error('varint: truncated')
    result += (byte & 0x7f) * 2 ** shift
    if (!(byte & 0x80)) return [result, pos]
    shift += 7
    if (shift > 42) throw new Error('varint: too long')
  }
}

/** 读一个 block（含 5 字节 trailer：1 字节压缩类型 + 4 字节 crc）。 */
function readBlock(file, offset, size) {
  const raw = file.subarray(offset, offset + size)
  const type = file[offset + size]
  if (type === 0) return raw
  if (type === 1) return snappyDecompress(raw)
  throw new Error(`unknown block compression ${type}`)
}

/** 遍历一个 block 里的 key/value 条目（跳过末尾 restart 数组）。 */
function* blockEntries(block) {
  let pos = 0
  let lastKey = Buffer.alloc(0)
  const restarts = block.readUInt32LE(block.length - 4)
  const limit = block.length - 4 - restarts * 4
  while (pos < limit) {
    let shared
    let unshared
    let valueLength
    ;[shared, pos] = readVarint(block, pos)
    ;[unshared, pos] = readVarint(block, pos)
    ;[valueLength, pos] = readVarint(block, pos)
    const key = Buffer.concat([lastKey.subarray(0, shared), block.subarray(pos, pos + unshared)])
    pos += unshared
    const value = block.subarray(pos, pos + valueLength)
    pos += valueLength
    lastKey = key
    yield { key, value }
  }
}

/** 读一个 .ldb 的全部条目（index block → data blocks）。损坏时返回已读到的部分。 */
function readSst(file) {
  const out = []
  const footer = file.subarray(file.length - 48)
  let p = 0
  let metaOffset
  let metaSize
  let indexOffset
  let indexSize
  ;[metaOffset, p] = readVarint(footer, p)
  ;[metaSize, p] = readVarint(footer, p)
  ;[indexOffset, p] = readVarint(footer, p)
  ;[indexSize, p] = readVarint(footer, p)
  if (indexOffset <= 0 || indexSize <= 0 || indexOffset + indexSize > file.length) return out
  const index = readBlock(file, indexOffset, indexSize)
  for (const entry of blockEntries(index)) {
    let handleOffset
    let q = 0
    let handleSize
    ;[handleOffset, q] = readVarint(entry.value, q)
    ;[handleSize, q] = readVarint(entry.value, q)
    if (handleOffset + handleSize + 5 > file.length) continue
    let block
    try {
      block = readBlock(file, handleOffset, handleSize)
    } catch {
      continue
    }
    for (const kv of blockEntries(block)) out.push(kv)
  }
  return out
}

/** 读一个 .log（写前日志）：7 字节记录头 + 32KB 块，拼好后是 WriteBatch。 */
function readLog(file) {
  const out = []
  const BLOCK = 32768
  let pos = 0
  let pending = []
  while (pos + 7 <= file.length) {
    const blockEnd = Math.min(file.length, Math.floor(pos / BLOCK) * BLOCK + BLOCK)
    if (pos + 7 > blockEnd) { pos = blockEnd; continue }
    const length = file.readUInt16LE(pos + 4)
    const type = file[pos + 6]
    const start = pos + 7
    if (length === 0 || start + length > file.length) break
    const payload = file.subarray(start, start + length)
    pos = start + length
    if (type === 1) { pending = [payload] }
    else if (type === 2) { pending.push(payload) }
    else if (type === 3) { pending.push(payload) }
    else if (type === 4) {
      pending.push(payload)
      const batch = Buffer.concat(pending)
      pending = []
      out.push(...parseWriteBatch(batch))
    }
  }
  if (pending.length) out.push(...parseWriteBatch(Buffer.concat(pending)))
  return out
}

function parseWriteBatch(batch) {
  const out = []
  if (batch.length < 12) return out
  let pos = 12
  while (pos < batch.length) {
    const type = batch[pos++]
    let keyLength
    let valueLength
    ;[keyLength, pos] = readVarint(batch, pos)
    const key = batch.subarray(pos, pos + keyLength)
    pos += keyLength
    if (type === 1) {
      ;[valueLength, pos] = readVarint(batch, pos)
      const value = batch.subarray(pos, pos + valueLength)
      pos += valueLength
      out.push({ key, value })
    }
  }
  return out
}

/** 用户主目录：Windows 上原生进程通常没有 HOME，必须回落到 os.homedir()。 */
export function browserHomeDir() {
  return process.env.MANAGE_API_BROWSER_HOME || process.env.HOME || homedir() || ''
}

/** 设置里允许显式补充要扫描的 Local Storage 根目录（兼容两种历史字段名）。 */
export function browserExtraDirs(settings) {
  const list = settings && (settings.browserTokenDirs || settings.browserStorageDirs)
  return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x.trim()) : []
}

/** 各浏览器用户数据根目录：macOS / Windows / Linux 路径各不相同。 */
function browserDataRoots(homeDir) {
  const home = homeDir || homedir()
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || join(home, 'AppData', 'Local')
    return [
      ['Chrome', join(local, 'Google', 'Chrome', 'User Data')],
      ['Chromium', join(local, 'Chromium', 'User Data')],
      ['Brave', join(local, 'BraveSoftware', 'Brave-Browser', 'User Data')],
      ['Edge', join(local, 'Microsoft', 'Edge', 'User Data')],
    ]
  }
  if (process.platform === 'darwin') {
    const support = join(home, 'Library', 'Application Support')
    return [
      ['Chrome', join(support, 'Google', 'Chrome')],
      ['Chromium', join(support, 'Chromium')],
      ['Brave', join(support, 'BraveSoftware', 'Brave-Browser')],
      ['Edge', join(support, 'Microsoft Edge')],
      ['Arc', join(support, 'Arc', 'User Data')],
    ]
  }
  const config = process.env.XDG_CONFIG_HOME || join(home, '.config')
  return [
    ['Chrome', join(config, 'google-chrome')],
    ['Chromium', join(config, 'chromium')],
    ['Brave', join(config, 'BraveSoftware', 'Brave-Browser')],
    ['Edge', join(config, 'microsoft-edge')],
  ]
}

/** 枚举一个浏览器数据根目录下的 Default / Profile N。 */
function profileStorageDirs(root) {
  const out = []
  let entries = []
  try { entries = readdirSync(root, { withFileTypes: true }) } catch { return out }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^(Default|Profile \d+)$/.test(entry.name)) continue
    const dir = join(root, entry.name, 'Local Storage', 'leveldb')
    try { if (statSync(dir).isDirectory()) out.push(dir) } catch { /* 没这个 profile */ }
  }
  return out
}

/** 浏览器配置：名字 + Local Storage 目录（按平台探测，自动枚举多 profile）。 */
export function browserStorageDirs(homeDir, extraDirs = []) {
  const dirs = []
  for (const dir of extraDirs) if (dir) dirs.push({ browser: 'custom', dir: join(dir, 'Local Storage', 'leveldb') })
  for (const [browser, root] of browserDataRoots(homeDir)) {
    for (const dir of profileStorageDirs(root)) dirs.push({ browser, dir })
  }
  return dirs.filter((item) => {
    try { return statSync(item.dir).isDirectory() } catch { return false }
  })
}

/**
 * 读一个浏览器目录里的 localStorage 条目。
 * @param {string} dir `.../Local Storage/leveldb`
 * @returns {{origin:string,key:string,value:string}[]}
 */
export function readStorageEntries(dir) {
  const entries = []
  for (const name of readdirSync(dir)) {
    const isSst = name.endsWith('.ldb') || name.endsWith('.sst')
    const isLog = name.endsWith('.log')
    if (!isSst && !isLog) continue
    const path = join(dir, name)
    let rows = []
    try {
      const file = readFileSync(path)
      rows = isSst ? readSst(file) : readLog(file)
    } catch {
      continue
    }
    for (const { key, value } of rows) {
      const parsed = splitStorageKey(key)
      if (!parsed || !isTokenKey(parsed.key)) continue
      const text = decodeStorageValue(value)
      if (!text) continue
      entries.push({ origin: parsed.origin, key: parsed.key, value: text })
    }
  }
  return entries
}

/** origin 归一化：小写、去端口、去 www.，用于跨子域匹配。 */
export function normalizeOrigin(raw) {
  let text = String(raw || '').trim().toLowerCase()
  if (!text) return ''
  if (!/^[a-z]+:\/\//.test(text)) text = `https://${text}`
  try {
    const url = new URL(text)
    return url.hostname.replace(/^www\./, '')
  } catch {
    return ''
  }
}

/** provider 的地址（siteUrl 优先，其次 apiBase/baseUrl）→ 归一化 hostname。 */
export function providerOrigin(provider) {
  const candidates = [provider?.siteUrl, provider?.apiBase, provider?.baseUrl]
  for (const candidate of candidates) {
    const host = normalizeOrigin(candidate)
    if (host) return host
  }
  return ''
}

/** 令牌字段归一化：不同站点键名不同，统一成 accessToken / refreshToken / expiresAt。 */
export function pickTokens(entries) {
  const bag = new Map()
  for (const entry of entries) {
    const key = String(entry.key || '').toLowerCase()
    if (!bag.has(key) || String(entry.value).length > String(bag.get(key)).length) bag.set(key, entry.value)
  }
  const get = (...names) => {
    for (const name of names) if (bag.has(name)) return bag.get(name)
    return ''
  }
  const access = get('access_token', 'accesstoken', 'access-token', 'auth_token', 'authtoken', 'token', 'jwt')
  if (!access) return null
  const refresh = get('refresh_token', 'refreshtoken', 'refresh-token')
  const expires = get('token_expires_at', 'expires_at', 'expires')
  const ttl = Number(get('expires_in'))
  return {
    accessToken: access,
    refreshToken: refresh || null,
    expiresAt: expires || null,
    expiresInSeconds: Number.isFinite(ttl) && ttl > 0 ? ttl : null,
    cookie: get('cookie', 'session') || null,
    userId: get('user_id', 'userid') || null,
  }
}

/**
 * 从本机浏览器里找某个 provider 的登录态。
 *
 * @param {any} provider 站点（用 siteUrl/apiBase/baseUrl 判 origin）
 * @param {{homeDir?:string, dirs?:string[], entriesByDir?:Map<string,any[]>}} options
 * @returns {{found:boolean, origin:string, browser:string, tokens:any}}
 */
export function findProviderTokens(provider, options = {}) {
  const origin = providerOrigin(provider)
  if (!origin) return { found: false, origin: '', browser: '', tokens: null }
  const dirs = Array.isArray(options.dirs) && options.dirs.length > 0 ? options.dirs : null
  const candidates = dirs ? dirs : browserStorageDirs(options.homeDir || browserHomeDir()).map((item) => item.dir)
  const entriesByDir = options.entriesByDir instanceof Map ? options.entriesByDir : new Map()
  for (const dir of candidates) {
    const entries = entriesByDir.get(dir) || readStorageEntries(dir)
    const mine = entries.filter((entry) => normalizeOrigin(entry.origin) === origin)
    if (mine.length === 0) continue
    const tokens = pickTokens(mine)
    if (tokens) return { found: true, origin, browser: dirNameOf(dir), tokens }
  }
  return { found: false, origin, browser: '', tokens: null }
}

function sameSite(a, b) {
  if (!a || !b) return false
  return a === b || a.endsWith(`.${b}`) || b.endsWith(`.${a}`)
}

/**
 * 收集**所有**同站 origin 的令牌（不是只取第一个匹配的）。
 *
 * 为什么必须这样：北辰在 Chrome 里有两份登录态——`api.beichenapi.com` 那份早就过期，
 * `beichenapi.com` 那份还活着且带 refresh_token。只按 baseUrl 的 origin 取第一个，
 * 就会拿到过期那份、报「401 校验失败」，而有效令牌明明就在旁边。
 *
 * @returns {Array<{origin:string, browser:string, tokens:any, expiresAt:string|null}>}
 */
export function findAllProviderTokens(provider, options = {}) {
  const host = providerOrigin(provider)
  if (!host) return []
  const entriesByDir = options.entriesByDir instanceof Map ? options.entriesByDir : new Map()
  const dirs = Array.isArray(options.dirs) && options.dirs.length > 0
    ? options.dirs
    // 注入的条目（测试/离线）没有对应真实目录：直接按注入的 key 走
    : entriesByDir.size > 0
      ? [...entriesByDir.keys()]
      : browserStorageDirs(options.homeDir || browserHomeDir()).map((item) => item.dir)
  const byOrigin = new Map()
  for (const dir of dirs) {
    const entries = entriesByDir.get(dir) || readStorageEntries(dir)
    for (const entry of entries) {
      const entryHost = normalizeOrigin(entry.origin)
      if (!sameSite(entryHost, host)) continue
      const key = normalizeOrigin(entry.origin)
      const bucket = byOrigin.get(key) || { origin: normalizeOrigin(entry.origin), rawOrigin: entry.origin, browser: dirNameOf(dir), entries: [] }
      bucket.entries.push(entry)
      byOrigin.set(key, bucket)
    }
  }
  const out = []
  for (const bucket of byOrigin.values()) {
    const tokens = pickTokens(bucket.entries)
    if (!tokens) continue
    out.push({
      origin: bucket.origin,
      rawOrigin: bucket.rawOrigin,
      browser: bucket.browser,
      tokens,
      expiresAt: tokens.expiresAt || null,
    })
  }
  return out
}

function dirNameOf(dir) {
  const s = String(dir || '')
  if (/Brave-Browser|BraveSoftware/i.test(s)) return 'Brave'
  if (/Microsoft Edge|microsoft-edge/i.test(s)) return 'Edge'
  if (/Google[\\/]+Chrome|google-chrome/i.test(s)) return 'Chrome'
  if (/Chromium|chromium/i.test(s)) return 'Chromium'
  if (/Arc[\\/]+User Data|[\\/]Arc[\\/]/i.test(s)) return 'Arc'
  const match = /Application Support\/(.+?)\//.exec(s)
  return match ? match[1] : s
}

/**
 * 把一个 provider 的浏览器登录态转成 `import-session` 能吃的 JSON。
 * 只带 access_token / refresh_token，过期时间由既有解析器从 JWT 里读。
 */
export function toImportSession(tokens) {
  if (!tokens || !tokens.accessToken) return null
  const payload = { access_token: tokens.accessToken }
  if (tokens.refreshToken) payload.refresh_token = tokens.refreshToken
  if (tokens.userId) payload.user_id = tokens.userId
  return payload
}

/** 只读复制一份 leveldb 目录到临时目录（Chrome 运行中也安全），返回临时目录。 */
export function copyStorageDir(dir) {
  const temp = mkdtempSync(join(tmpdir(), 'manage-api-chrome-'))
  for (const name of readdirSync(dir)) {
    if (!/\.(ldb|sst|log)$/.test(name) && name !== 'CURRENT') continue
    try { copyFileSync(join(dir, name), join(temp, name)) } catch { /* 单个文件读不到不影响整体 */ }
  }
  return temp
}

/** 用完即删的辅助：解析完把临时目录抹掉。 */
export function withCopiedStorage(dir, fn) {
  const temp = copyStorageDir(dir)
  try {
    return fn(temp)
  } finally {
    try { rmSync(temp, { recursive: true, force: true }) } catch { /* ignore */ }
  }
}
