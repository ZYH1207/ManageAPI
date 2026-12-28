/**
 * 只管「我们自己起的 Chrome」的进程回收。
 *
 * 为什么需要：browser-login 每次起一个独立 profile 的 Chrome；万一异常退出没关干净，
 * 用户 Dock 里就会出现一堆 Chrome 图标（实测 10 个残留）。这里做三件事：
 *
 *   1. 扫出所有 `--user-data-dir` 落在我们 profile 目录下的 Chrome 进程；
 *   2. 除了明确要保留的 pid（当前活跃会话），其余状态 kill -9；
 *   3. **绝不碰用户日常 Chrome**：判断只看 `--user-data-dir` 是否在我们目录下。
 *
 * ps / kill 都可注入，便于测试（不真的杀进程）。
 */

import { execFile } from 'node:child_process'
import { homedir } from 'node:os'
import { join } from 'node:path'

export const PROFILE_DIR_NAME = 'browser-profiles'

/** 我们的 profile 根目录（与 chrome-cdp.profileDirOf 保持一致） */
export function profilesRoot(home) {
  return join(home || process.env.MANAGE_API_HOME || join(homedir(), '.manage-api'), PROFILE_DIR_NAME)
}

/** 默认 ps 实现：拿 pid + 完整命令行（Windows 下 Git 的 ps 不支持 -axo，改用 PowerShell） */
export function readPs() {
  if (process.platform === 'win32') {
    return new Promise((resolve) => {
      const script = "Get-CimInstance Win32_Process | Where-Object { $_.Name -match 'chrome|msedge|brave|chromium' } | ForEach-Object { '{0} {1}' -f $_.ProcessId, $_.CommandLine }"
      execFile('powershell', ['-NoProfile', '-Command', script], { maxBuffer: 8 * 1024 * 1024, windowsHide: true, timeout: 8000 }, (error, stdout) => {
        resolve(error ? '' : String(stdout || ''))
      })
    })
  }
  return new Promise((resolve) => {
    execFile('ps', ['-axo', 'pid=,command='], { maxBuffer: 8 * 1024 * 1024 }, (error, stdout) => {
      resolve(error ? '' : String(stdout || ''))
    })
  })
}

/** 默认 kill 实现：SIGKILL，返回是否成功 */
export function killPid(pid) {
  return new Promise((resolve) => {
    try {
      process.kill(pid, 'SIGKILL')
      resolve(true)
    } catch {
      resolve(false)
    }
  })
}

/**
 * 从 ps 输出里挑出「我们起的」Chrome。
 *
 * @returns {Array<{pid:number, port:number|null, profile:string}>}
 */
export function parseOurChrome(psOutput, { home } = {}) {
  const root = profilesRoot(home)
  const out = []
  for (const line of String(psOutput || '').split('\n')) {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line)
    if (!match) continue
    const pid = Number(match[1])
    const command = match[2]
    // 只认 Chrome/Chromium 主进程，且 user-data-dir 必须在我们的 profiles 目录下
    if (!/Chrome|Chromium|chrome/i.test(command)) continue
    const dirMatch = /--user-data-dir=([^\s]+)/.exec(command)
    if (!dirMatch) continue
    const dir = dirMatch[1]
    if (!dir.startsWith(root)) continue
    const portMatch = /--remote-debugging-port=(\d+)/.exec(command)
    out.push({ pid, port: portMatch ? Number(portMatch[1]) : null, profile: dir })
  }
  return out
}

/**
 * 回收我们起的 Chrome（保留 keepPids 里的）。
 *
 * @returns {Promise<{killed:number, pids:number[], kept:number[], scanned:number}>}
 */
export async function reapOurChrome({ home, keepPids = [], profileDir = null, psImpl = readPs, killImpl = killPid } = {}) {
  const keep = new Set((keepPids || []).filter(Boolean).map(Number))
  const psOutput = await psImpl()
  const ours = parseOurChrome(psOutput, { home }).filter((proc) => !profileDir || proc.profile === profileDir)
  const killed = []
  const kept = []
  for (const proc of ours) {
    if (keep.has(proc.pid)) { kept.push(proc.pid); continue }
    const ok = await killImpl(proc.pid)
    if (ok) killed.push(proc.pid)
  }
  return { killed: killed.length, pids: killed, kept, scanned: ours.length }
}

/** 某个 profile 目录是否已有活着的实例（用于单实例复用，而不是再起一个图标） */
export function findRunningForProfile(psOutput, profile, { home } = {}) {
  const ours = parseOurChrome(psOutput, { home })
  const hit = ours.find((proc) => proc.profile === profile && proc.port)
  return hit || null
}