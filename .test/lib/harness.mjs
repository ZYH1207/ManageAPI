/**
 * 离线测试共享 harness。
 *
 * 只给「新写的测试」用；存量测试保持原样（它们各自实现了 ok/sleep/api）。
 *
 * 约定：
 * - 所有临时数据目录都用 tmpHome() 创建，进程退出时只清理自己创建的那些。
 * - daemon / mock 都通过 startDaemon / startMock 起，端口从本进程的环境变量取，
 *   默认段与网关 worker 的 4399 / 5101+ 错开（见 .test/run-offline.mjs）。
 * - 测试失败用 ok()/eq() 记账，结束时调用 failures() 决定退出码；也可直接用
 *   assert（抛异常即失败），runner 只看退出码。
 */
import { spawn } from 'node:child_process'
import { rmSync } from 'node:fs'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isDeepStrictEqual } from 'node:util'
import { createServer } from 'node:net'

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..')

/** 本进程里用 tmpHome() 创建过的目录；只清理这些。 */
const ownedHomes = new Set()

let failed = 0

function defaultPort(name, fallback) {
  const value = Number(process.env[name])
  return Number.isInteger(value) && value > 0 ? value : fallback
}

/**
 * 断言。返回布尔值，方便 `if (!ok(...)) return`。
 */
export function ok(cond, msg = '') {
  if (cond) {
    console.log(`  ✓ ${msg}`)
    return true
  }
  failed += 1
  console.error(`  ✗ ${msg}`)
  return false
}

/**
 * 深比较断言（对象/数组也按值比较）。
 */
export function eq(actual, expected, msg = '') {
  const pass = isDeepStrictEqual(actual, expected)
  if (pass) {
    console.log(`  ✓ ${msg}`)
    return true
  }
  failed += 1
  console.error(`  ✗ ${msg}`)
  console.error(`      actual:   ${format(actual)}`)
  console.error(`      expected: ${format(expected)}`)
  return false
}

function format(value) {
  try {
    return JSON.stringify(value)
  } catch {
    return String(value)
  }
}

/** 已失败的断言数量。测试末尾用它决定退出码。 */
export function failures() {
  return failed
}

/** 手动清零（同一进程里跑多组断言时用）。 */
export function resetFailures() {
  failed = 0
}

export function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * HTTP 调用。成功返回解析后的 JSON；非 2xx 抛错（带状态码与响应体）。
 *
 * base 省略时用 MANAGE_API_TEST_APP_PORT（runner 注入），再退回 4500。
 * 注意：这是「测试辅助」而不是业务客户端——不要把业务错误当正常结果。
 */
export async function api(method, path, body, base) {
  const root = base || `http://127.0.0.1:${defaultPort('MANAGE_API_TEST_APP_PORT', 4500)}`
  const upper = String(method || 'GET').toUpperCase()
  const res = await fetch(root + path, {
    method: upper,
    headers: upper === 'GET' || body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: upper === 'GET' || body === undefined ? undefined : JSON.stringify(body),
  })
  const text = await res.text()
  let data
  try {
    data = text ? JSON.parse(text) : {}
  } catch {
    data = { raw: text }
  }
  if (!res.ok) {
    const detail = data?.error || data?.message || text || res.statusText
    throw new Error(`${upper} ${path}: HTTP ${res.status} ${detail}`)
  }
  return data
}

/**
 * 轮询直到 fn 返回真值；超时抛错并带上最后一次异常，方便定位。
 * fn 可以是 async。
 */
export async function waitFor(fn, timeoutMs = 10_000, intervalMs = 100) {
  const deadline = Date.now() + timeoutMs
  let lastError = null
  for (;;) {
    try {
      const value = await fn()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    if (Date.now() >= deadline) {
      const suffix = lastError ? `（最后一次错误：${lastError.message || lastError}）` : ''
      throw new Error(`waitFor 超时（${timeoutMs}ms）${suffix}`)
    }
    await sleep(intervalMs)
  }
}

/**
 * 新建一个隔离的数据目录，登记到退出清理表。
 * 返回 Promise<string>（mkdtemp 本身是异步的）。
 */
export async function tmpHome(prefix = 'mapi-test-') {
  const home = await mkdtemp(join(tmpdir(), prefix))
  ownedHomes.add(home)
  return home
}

process.on('exit', () => {
  for (const home of ownedHomes) {
    // 只删自己用 mkdtemp 建出来的目录；路径必须仍在系统临时目录下。
    if (!home.startsWith(tmpdir())) continue
    try {
      rmSync(home, { recursive: true, force: true })
    } catch {
      /* Windows 上子进程可能还占着文件，清不掉就留着 */
    }
  }
  ownedHomes.clear()
})

async function portFree(port) {
  return new Promise((resolve) => {
    const server = createServer()
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

async function pickPort(preferred, span = 10) {
  for (let port = preferred; port < preferred + span; port += 1) {
    if (await portFree(port)) return port
  }
  throw new Error(`端口 ${preferred}~${preferred + span - 1} 都被占用`)
}

function collect(child) {
  let output = ''
  const append = (chunk) => {
    output += chunk.toString()
    // 只保留尾部，避免长跑测试吃光内存
    if (output.length > 200_000) output = output.slice(-100_000)
  }
  child.stdout?.on('data', append)
  child.stderr?.on('data', append)
  return () => output
}

function stopChild(child) {
  return new Promise((resolve) => {
    if (!child || child.exitCode !== null) return resolve()
    let done = false
    const finish = () => {
      if (done) return
      done = true
      resolve()
    }
    child.once('exit', finish)
    try {
      child.kill()
    } catch {
      finish()
      return
    }
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL')
      } catch {
        /* 已经退出 */
      }
      finish()
    }, 3_000)
    timer.unref?.()
  })
}

/**
 * 启动 daemon。自动挑一个空闲端口（从 opts.port 起），等待 /api/health。
 *
 * 返回 { child, port, base, home, logs(), stop() }。
 * home 省略时自动 tmpHome()。
 */
export async function startDaemon({ home, port, extraArgs = [], readyTimeoutMs = 20_000, env = {} } = {}) {
  const dataHome = home || (await tmpHome('mapi-daemon-'))
  const preferred = Number(port) || defaultPort('MANAGE_API_TEST_APP_PORT', 4500)
  const actualPort = await pickPort(preferred)
  const child = spawn(
    process.execPath,
    [join(ROOT, 'daemon', 'index.js'), '--port', String(actualPort), ...extraArgs],
    {
      cwd: ROOT,
      env: {
        ...process.env,
        MANAGE_API_HOME: dataHome,
        MANAGE_API_BACKUP_DIR: env.MANAGE_API_BACKUP_DIR || join(dataHome, 'backups'),
        ...env,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    },
  )
  const logs = collect(child)
  const handle = {
    child,
    port: actualPort,
    base: `http://127.0.0.1:${actualPort}`,
    home: dataHome,
    logs,
    stop: () => stopChild(child),
  }

  try {
    await waitFor(async () => {
      if (child.exitCode !== null) {
        throw new Error(`daemon 提前退出（code ${child.exitCode}）\n${logs().split('\n').slice(-20).join('\n')}`)
      }
      try {
        const res = await fetch(`${handle.base}/api/health`)
        return res.ok
      } catch {
        return false
      }
    }, readyTimeoutMs)
  } catch (error) {
    await handle.stop()
    throw error
  }
  return handle
}

/**
 * 启动 .test/mock-upstream.mjs。等待它打印监听地址。
 *
 * 返回 { child, port, base, logs(), stop() }。
 */
export async function startMock({ port, mode = 'good', extraEnv = {}, readyTimeoutMs = 10_000 } = {}) {
  const preferred = Number(port) || defaultPort('MANAGE_API_TEST_UP_PORT', 5200)
  const actualPort = await pickPort(preferred)
  const child = spawn(process.execPath, [join(ROOT, '.test', 'mock-upstream.mjs')], {
    cwd: ROOT,
    env: { ...process.env, MODE: mode, PORT: String(actualPort), ...extraEnv },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  })
  const logs = collect(child)
  const handle = {
    child,
    port: actualPort,
    base: `http://127.0.0.1:${actualPort}`,
    logs,
    stop: () => stopChild(child),
  }
  try {
    await waitFor(() => logs().includes('mock upstream'), readyTimeoutMs)
  } catch (error) {
    await handle.stop()
    throw error
  }
  return handle
}
