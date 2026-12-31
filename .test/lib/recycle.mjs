/**
 * 测试临时目录清理：按 AGENTS.md 的全局规则，Windows 上不得用 rm -rf / rmSync 永久删除，
 * 一律走回收站助手 D:\AgentData\ops\Send-ToRecycleBin.ps1；助手不可用或失败时保留现场并报告，
 * 不退回强制删除。
 *
 * 只处理系统临时目录（os.tmpdir()）下的路径，其它路径一律不碰。
 * 非 Windows 环境没有回收站助手，按平台常规方式清理自己的临时目录。
 */
import { spawnSync } from 'node:child_process'
import { existsSync, rmSync } from 'node:fs'
import { rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { resolve, sep } from 'node:path'

export const RECYCLE_HELPER =
  process.env.MAPI_RECYCLE_HELPER || 'D:\\AgentData\\ops\\Send-ToRecycleBin.ps1'

const IS_WIN = process.platform === 'win32'

function insideTmp(p) {
  try {
    const root = resolve(tmpdir())
    const full = resolve(p)
    return full === root || full.startsWith(root + sep)
  } catch {
    return false
  }
}

function normalize(paths) {
  const list = (Array.isArray(paths) ? paths : [paths]).filter((p) => typeof p === 'string' && p)
  return [...new Set(list.map((p) => resolve(p)))]
}

function recycleWin(targets, sync) {
  if (!existsSync(RECYCLE_HELPER)) {
    console.warn(
      `[cleanup] 未找到回收站助手，保留 ${targets.length} 个临时目录待手动清理：\n  ${targets.join('\n  ')}`,
    )
    return { recycled: [], kept: targets }
  }
  // 注意：powershell -File 不能把多个空格分隔的参数绑定到 [string[]] 参数，
  // 所以这里用 -Command 传 PowerShell 数组；路径里的单引号按 PS 规则双写转义。
  const quote = (s) => `'${String(s).replace(/'/g, "''")}'`
  const command = `& ${quote(RECYCLE_HELPER)} -Path @(${targets.map(quote).join(',')}) -Quiet`
  const args = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', command]
  const res = spawnSync('powershell', args, { windowsHide: true, encoding: 'utf8', timeout: 120_000 })
  if (res.status === 0) return { recycled: targets, kept: [] }
  console.warn(
    `[cleanup] 回收站助手未全部成功（exit ${res.status}），保留 ${targets.length} 个临时目录待手动清理：\n  ${targets.join('\n  ')}` +
      (res.stderr ? `\n  ${String(res.stderr).trim()}` : ''),
  )
  return { recycled: [], kept: targets }
}

/**
 * 清理一批临时目录（同步版，用于 process.on('exit') 等不能 await 的地方）。
 * 返回 { recycled, kept }。
 */
export function cleanupTmpSync(paths) {
  const list = normalize(paths).filter((p) => existsSync(p))
  const targets = list.filter(insideTmp)
  const kept = list.filter((p) => !insideTmp(p))
  if (!targets.length) return { recycled: [], kept }
  if (IS_WIN) {
    const result = recycleWin(targets, true)
    return { recycled: result.recycled, kept: [...kept, ...result.kept] }
  }
  for (const p of targets) {
    try {
      // 非 Windows 环境没有回收站助手：清理的是测试自己 mkdtemp 出来的临时目录
      rmSync(p, { recursive: true, force: true })
    } catch {
      kept.push(p)
    }
  }
  return { recycled: targets, kept }
}

/**
 * 清理一批临时目录（异步版）。只回收/删除位于系统临时目录下的路径。
 * 返回 { recycled, kept }。
 */
export async function cleanupTmp(paths) {
  const list = normalize(paths).filter((p) => existsSync(p))
  const targets = list.filter(insideTmp)
  const kept = list.filter((p) => !insideTmp(p))
  if (!targets.length) return { recycled: [], kept }
  if (IS_WIN) {
    const result = recycleWin(targets, false)
    return { recycled: result.recycled, kept: [...kept, ...result.kept] }
  }
  for (const p of targets) {
    try {
      await rm(p, { recursive: true, force: true })
    } catch {
      kept.push(p)
    }
  }
  return { recycled: targets, kept }
}
