/**
 * 准备桌面版打包资源（在 desktop/ 目录内执行）：
 *
 *   node scripts/prepare-resources.mjs [--node <官方 node.exe 路径>]
 *
 * 做的事：
 *   1. 校验 Node 版本 ≥ 20（并可选校验 SHA256：环境变量 MAPI_NODE_SHA256）；
 *   2. 把 node.exe 复制到 binaries/node-x86_64-pc-windows-msvc.exe（externalBin 命名约定）；
 *   3. 把 package.json、daemon/、core/、web/ 复制到 resources/app/；
 *   4. 附带 LICENSE 与 Node 许可证说明。
 *
 * 只做复制/覆盖，不删除任何已有目录；构建产物与临时文件请放在仓库外。
 */
import { cp, mkdir, readFile, stat, copyFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { execFileSync } from 'node:child_process'

const HERE = dirname(fileURLToPath(import.meta.url))
const DESKTOP = resolve(HERE, '..')
const ROOT = resolve(DESKTOP, '..')
const TARGET_TRIPLE = 'x86_64-pc-windows-msvc'

const args = process.argv.slice(2)
const nodeArgIndex = args.indexOf('--node')
const nodeSource = nodeArgIndex >= 0 && args[nodeArgIndex + 1] ? resolve(args[nodeArgIndex + 1]) : process.execPath

function fail(message) {
  console.error(`[prepare-resources] ${message}`)
  process.exit(1)
}

const info = await stat(nodeSource).catch(() => null)
if (!info?.isFile()) fail(`找不到 Node 可执行文件：${nodeSource}`)

let versionText
try {
  versionText = execFileSync(nodeSource, ['--version'], { encoding: 'utf8' }).trim()
} catch (error) {
  fail(`无法运行 ${nodeSource}：${error.message}`)
}
const major = Number(String(versionText).replace(/^v/, '').split('.')[0])
if (!Number.isInteger(major) || major < 20) fail(`需要 Node ≥ 20，实际为 ${versionText}`)
console.log(`Node: ${versionText} (${nodeSource})`)

const expectedSha = process.env.MAPI_NODE_SHA256
if (expectedSha) {
  const hash = createHash('sha256').update(await readFile(nodeSource)).digest('hex')
  if (hash.toLowerCase() !== expectedSha.toLowerCase()) {
    fail(`Node SHA256 不匹配：期望 ${expectedSha}，实际 ${hash}`)
  }
  console.log(`SHA256 校验通过：${hash}`)
} else {
  console.warn('[prepare-resources] 未设置 MAPI_NODE_SHA256：发布构建请锁定官方 Node 的版本与哈希')
}

const binDir = join(DESKTOP, 'binaries')
await mkdir(binDir, { recursive: true })
const nodeTarget = join(binDir, `node-${TARGET_TRIPLE}.exe`)
await copyFile(nodeSource, nodeTarget)
console.log(`已复制 sidecar → ${nodeTarget}`)

const appDir = join(DESKTOP, 'resources', 'app')
await mkdir(appDir, { recursive: true })
for (const name of ['package.json', 'LICENSE']) {
  await copyFile(join(ROOT, name), join(appDir, name))
}
for (const dir of ['daemon', 'core', 'web']) {
  await cp(join(ROOT, dir), join(appDir, dir), { recursive: true, force: true })
}
console.log(`已复制 app 资源 → ${appDir}（package.json、daemon/、core/、web/）`)

// 官方 Node 许可证：随 node.exe 一起分发时附上（存在就复制）
for (const candidate of [
  join(dirname(nodeSource), 'LICENSE'),
  join(dirname(nodeSource), 'LICENSE.md'),
]) {
  const ok = await stat(candidate).catch(() => null)
  if (ok?.isFile()) {
    await copyFile(candidate, join(appDir, 'NODE-LICENSE'))
    console.log(`已附带 Node 许可证 → ${join(appDir, 'NODE-LICENSE')}`)
    break
  }
}

console.log('资源准备完成')
