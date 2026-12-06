/**
 * 浏览器登录态读取/同步的自检。
 *
 * 用 fixture 造一个最小的 Chrome Local Storage 目录（一个 .log 写前日志），
 * 钉住：键格式解析、origin 归一化匹配、令牌字段归一化、不认识的 origin 不误配，
 * 以及「没找到登录态时绝不覆盖现有令牌」这条红线。
 */
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const {
  readStorageEntries, pickTokens, findProviderTokens, toImportSession, normalizeOrigin, providerOrigin,
} = await import(join(root, 'core/browser/chrome-local-storage.js'))

let pass = 0
let fail = 0
const ok = (label, extra) => { pass += 1; console.log(`  ✓ ${label}${extra ? ` — ${extra}` : ''}`) }
const bad = (label, detail) => { fail += 1; console.log(`  ✗ ${label} — ${detail}`) }

function varint(value) {
  const out = []
  let rest = value
  while (rest >= 0x80) { out.push((rest & 0x7f) | 0x80); rest >>>= 7 }
  out.push(rest)
  return Buffer.from(out)
}

/** 造一条 Chrome 格式的 localStorage 记录：`_<origin>\0\1<key>\1<seq8>` = `\1<value>`。 */
function storageKey(origin, key, seq = 1) {
  const seqBuf = Buffer.alloc(8)
  seqBuf.writeUInt32LE(seq, 0)
  return Buffer.concat([
    Buffer.from('_', 'latin1'),
    Buffer.from(origin, 'latin1'),
    Buffer.from([0, 1]),
    Buffer.from(key, 'latin1'),
    Buffer.from([1]),
    seqBuf,
  ])
}

function storageValue(text) {
  return Buffer.concat([Buffer.from([1]), Buffer.from(text, 'latin1')])
}

function writeBatch(entries) {
  const body = []
  const count = Buffer.alloc(4)
  count.writeUInt32LE(entries.length, 0)
  for (const { key, value } of entries) {
    body.push(Buffer.from([1]), varint(key.length), key, varint(value.length), value)
  }
  return Buffer.concat([Buffer.alloc(8), count, ...body])
}

function writeLog(dir, batches) {
  const chunks = []
  for (const payload of batches) {
    const header = Buffer.alloc(7)
    header.writeUInt16LE(payload.length, 4)
    header.writeUInt8(1, 6)
    chunks.push(header, payload)
  }
  writeFileSync(join(dir, '000001.log'), Buffer.concat(chunks))
}

console.log('[1] 解析 fixture')
const home = mkdtempSync(join(tmpdir(), 'mm-browser-'))
const leveldb = join(home, 'Library/Application Support/Google/Chrome/Default/Local Storage/leveldb')
mkdirSync(leveldb, { recursive: true })
writeLog(leveldb, [
  writeBatch([
    { key: storageKey('https://demo.test', 'auth_token', 3), value: storageValue('access-abc-123') },
    { key: storageKey('https://demo.test', 'refresh_token', 4), value: storageValue('refresh-def-456') },
    { key: storageKey('https://demo.test', 'auth_user', 5), value: storageValue('{"id":42}') },
    { key: storageKey('https://demo.test', 'theme', 6), value: storageValue('dark') },
    { key: storageKey('https://other.test', 'auth_token', 7), value: storageValue('someone-else') },
  ]),
])

const entries = readStorageEntries(leveldb)
if (entries.length === 4 && !entries.some((e) => e.key === 'theme')) ok('只收令牌相关键（theme 被过滤）', `${entries.length} 条`)
else bad('只收令牌相关键', JSON.stringify(entries.map((e) => e.key)))

const demo = entries.filter((e) => normalizeOrigin(e.origin) === 'demo.test')
const tokens = pickTokens(demo)
if (tokens && tokens.accessToken === 'access-abc-123' && tokens.refreshToken === 'refresh-def-456') {
  ok('access/refresh 取值正确')
} else bad('access/refresh 取值', JSON.stringify(tokens))

console.log('\n[2] origin 匹配')
const found = findProviderTokens({ siteUrl: 'https://demo.test' }, { homeDir: home })
if (found.found && found.tokens.accessToken === 'access-abc-123' && found.origin === 'demo.test') ok('按 siteUrl 命中', found.browser)
else bad('按 siteUrl 命中', JSON.stringify({ found: found.found, origin: found.origin }))

const missed = findProviderTokens({ siteUrl: 'https://nope.test' }, { homeDir: home })
if (!missed.found && missed.tokens === null) ok('没登录态的站不误配')
else bad('没登录态不误配', JSON.stringify(missed))

const sub = findProviderTokens({ siteUrl: 'https://www.demo.test/v1' }, { homeDir: home })
if (sub.found) ok('www 前缀也能匹配同一站')
else bad('www 匹配', JSON.stringify(sub))

if (providerOrigin({ apiBase: 'http://api.demo.test:8080/v1' }) === 'api.demo.test') ok('apiBase 带端口也能归一化')
else bad('apiBase 归一化', providerOrigin({ apiBase: 'http://api.demo.test:8080/v1' }))

console.log('\n[3] 转成 import-session 的 JSON')
const session = toImportSession(tokens)
if (session && session.access_token === 'access-abc-123' && session.refresh_token === 'refresh-def-456') ok('import-session 字段齐全')
else bad('import-session 字段', JSON.stringify(session))

console.log('\n[4] 源码红线：不带 token 原文、不联网、不写原库')
const { readFileSync } = await import('node:fs')
const syncSrc = readFileSync(join(root, 'core/browser/browser-sync.js'), 'utf8')
if (!/console\.(log|info|warn|error)\([^)]*token/i.test(syncSrc)) ok('同步模块不打印令牌')
else bad('同步模块不打印令牌', '发现可疑日志')
if (!/fetch\(/.test(syncSrc)) ok('同步模块自己不发网络请求（走既有 import 路径）')
else bad('同步模块不发请求', '出现 fetch')
const storageSrc = readFileSync(join(root, 'core/browser/chrome-local-storage.js'), 'utf8')
if (!/writeFileSync|appendFileSync/.test(storageSrc)) ok('存储读取模块不写盘')
else bad('存储读取模块不写盘', '出现写文件')

rmSync(home, { recursive: true, force: true })
assert.ok(pass > 0)
console.log(`\n${fail === 0 ? '全部通过 ✓' : `失败 ${fail} 项 ✗`}（${pass} 项）`)
process.exit(fail === 0 ? 0 : 1)
