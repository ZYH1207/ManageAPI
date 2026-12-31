/**
 * 发布前核对 + 生成安装包清单（阶段 4）：
 *
 *   node scripts/make-release-manifest.mjs --installer <安装包路径> [--out <清单输出路径>]
 *
 * 做的事：
 *   1. 按允许清单核对 resources/app，确保不含 db.json、master.key、Key/用量数据、临时文件；
 *   2. 计算安装包 SHA256；
 *   3. Windows 上调用 Get-AuthenticodeSignature 校验签名与时间戳（未签名则失败退出）；
 *   4. 输出 release-manifest.json（默认写到安装包同目录）。
 *
 * 只读取，不删除/移动任何文件。
 */
import { readdir, readFile, stat, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join, relative, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = resolve(HERE, '..')
const APP_DIR = join(DESKTOP, 'resources', 'app')

const args = process.argv.slice(2)
const arg = (name) => {
  const i = args.indexOf(`--${name}`)
  return i >= 0 ? args[i + 1] : null
}
const installer = arg('installer')
if (!installer) {
  console.error('用法：node scripts/make-release-manifest.mjs --installer <安装包路径> [--out <清单路径>]')
  process.exit(1)
}
const installerPath = resolve(installer)
const installerInfo = await stat(installerPath).catch(() => null)
if (!installerInfo?.isFile()) {
  console.error(`[manifest] 找不到安装包：${installerPath}`)
  process.exit(1)
}

// 1. 资源允许清单核对
const ALLOWED_TOP = new Set(['package.json', 'LICENSE', 'NODE-LICENSE'])
const ALLOWED_DIRS = new Set(['daemon', 'core', 'web'])
const FORBIDDEN = [
  /(^|\/)db\.json$/i,
  /(^|\/)master\.key$/i,
  /(^|\/)usage\.json$/i,
  /(^|\/)free\.json$/i,
  /(^|\/)responses\.json$/i,
  /(^|\/)daemon\.lock$/i,
  /(^|\/)\.tmp-/,
  /(^|\/)cache-samples\//i,
  /(^|\/)browser-profiles\//i,
  /\.(pem|key|p12|pfx)$/i,
]

async function walk(dir) {
  const out = []
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name)
    if (entry.isDirectory()) out.push(...(await walk(full)))
    else out.push(full)
  }
  return out
}

const appInfo = await stat(APP_DIR).catch(() => null)
if (!appInfo?.isDirectory()) {
  console.error('[manifest] 缺少 resources/app，请先运行 prepare-resources.mjs')
  process.exit(1)
}
const problems = []
for (const entry of await readdir(APP_DIR, { withFileTypes: true })) {
  const ok = entry.isDirectory() ? ALLOWED_DIRS.has(entry.name) : ALLOWED_TOP.has(entry.name)
  if (!ok) problems.push(`不在允许清单内：${entry.name}`)
}
for (const file of await walk(APP_DIR)) {
  const rel = relative(APP_DIR, file).replace(/\\/g, '/')
  if (FORBIDDEN.some((re) => re.test(rel))) problems.push(`疑似敏感/临时文件：${rel}`)
}
if (problems.length > 0) {
  console.error('[manifest] 资源核对失败：')
  for (const p of problems) console.error(`  - ${p}`)
  process.exit(1)
}
console.log('[manifest] 资源允许清单核对通过')

// 2. 安装包哈希
const sha256 = createHash('sha256').update(await readFile(installerPath)).digest('hex')
console.log(`[manifest] SHA256 ${sha256}`)

// 3. Authenticode 签名校验（Windows）
let signature = null
if (process.platform === 'win32') {
  try {
    const raw = execFileSync(
      'powershell',
      [
        '-NoProfile',
        '-Command',
        `$s = Get-AuthenticodeSignature -LiteralPath '${installerPath.replace(/'/g, "''")}'; [pscustomobject]@{ Status = $s.Status.ToString(); Subject = $s.SignerCertificate.Subject; Thumbprint = $s.SignerCertificate.Thumbprint; TimeStamper = $s.TimeStamperCertificate.Subject } | ConvertTo-Json -Compress`,
      ],
      { encoding: 'utf8', windowsHide: true },
    ).trim()
    signature = JSON.parse(raw)
  } catch (error) {
    console.error(`[manifest] 无法读取签名状态：${error.message}`)
    process.exit(1)
  }
  if (signature.Status !== 'Valid') {
    console.error(`[manifest] 安装包签名无效（${signature.Status}）；公开分发前必须完成 Authenticode 签名与时间戳`)
    process.exit(1)
  }
  console.log(`[manifest] 签名有效：${signature.Subject}`)
}

const manifest = {
  product: 'ManageAPI',
  version: JSON.parse(await readFile(join(DESKTOP, '..', 'package.json'), 'utf8')).version,
  platform: 'windows-x64',
  installer: {
    file: installerPath.split(/[\\/]/).pop(),
    size: installerInfo.size,
    sha256,
    signature,
  },
  generatedAt: new Date().toISOString(),
}
const outPath = arg('out') ? resolve(arg('out')) : join(dirname(installerPath), 'release-manifest.json')
await writeFile(outPath, JSON.stringify(manifest, null, 2), 'utf8')
console.log(`[manifest] 已写入 ${outPath}`)
