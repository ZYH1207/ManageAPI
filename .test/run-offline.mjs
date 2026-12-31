/**
 * 一条命令跑完全部离线测试。
 *
 *   node .test/run-offline.mjs        # 等同 npm test / npm run test:offline
 *
 * 规则：
 * - 自动发现 .test/check-*.mjs 与 .test/run-*.mjs；
 * - 显式排除「需要外部手工起服务」与「需要 Chrome/CDP」的脚本（见 EXCLUDED）；
 * - 顺序执行（存量测试里还有固定端口），单个 120s 超时，失败继续跑完再汇总；
 * - 每个子进程用独立的 mkdtemp 作为 MANAGE_API_HOME，端口从 4500–4599 / 5200–5299
 *   里按序号分配并通过 MANAGE_API_TEST_APP_PORT / MANAGE_API_TEST_UP_PORT 传入；
 * - 有失败/超时则退出码非 0。
 *
 * 存量的固定端口测试不读这两个环境变量（不重写存量测试），但顺序执行不会互相撞；
 * 新测试使用 .test/lib/harness.mjs 时可以直接消费它们。
 */
import { spawn } from 'node:child_process'
import { mkdtemp, readdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { cleanupTmp } from './lib/recycle.mjs'

const TEST_DIR = dirname(fileURLToPath(import.meta.url))
const ROOT = join(TEST_DIR, '..')
const TIMEOUT_MS = 120_000
const APP_PORT_BASE = 4500
const UP_PORT_BASE = 5200
const PORT_SPAN = 100

/** 需要外部手工起 daemon / mock 上游，或需要 Chrome/CDP 的脚本。 */
const EXCLUDED = new Map([
  // 需要外部手工起服务
  ['run-e2e', '需要先手工起 3 个 mock 站 + 4399 实例'],
  ['run-gateway', '需要先手工起 mock 站 + daemon'],
  ['run-commit-gate', '需要先手工起 mock 站 + daemon'],
  ['run-groups', '需要先手工起 mock 站 + daemon'],
  ['run-latency', '需要先手工起 mock 站 + daemon'],
  ['run-order', '需要先手工起 mock 站 + daemon'],
  ['run-routing-after-probe', '需要先手工起 mock 站 + daemon'],
  ['run-usage', '需要先手工起 mock 站 + daemon'],
  ['run-weight', '需要先手工起 mock 站 + daemon'],
  // 需要 Chrome / CDP
  ['capture-shots', '需要本机 Chrome（截图）'],
  ['check-i18n-leaks', '需要 Chrome/CDP 抓取页面文本'],
  ['check-lang', '需要 Chrome/CDP 抓取页面文本'],
  ['dump-strings', '需要 Chrome/CDP 抽取页面文本'],
])

const SELF = 'run-offline'

function isCandidate(name) {
  if (!name.endsWith('.mjs')) return false
  return name.startsWith('check-') || name.startsWith('run-')
}

async function discover() {
  const names = (await readdir(TEST_DIR))
    .filter(isCandidate)
    .map((name) => name.slice(0, -4))
    .filter((name) => name !== SELF)
    .sort()

  const run = []
  const skipped = []
  for (const name of names) {
    const reason = EXCLUDED.get(name)
    if (reason) skipped.push({ name, reason })
    else run.push(name)
  }
  // 排除表里没有被自动发现的（capture-shots / dump-strings 不叫 check-/run-），
  // 仍然计入跳过统计，方便对照任务清单。
  const discovered = new Set(names)
  for (const [name, reason] of EXCLUDED) {
    if (!discovered.has(name)) skipped.push({ name, reason })
  }
  return { run, skipped }
}

function tail(text, lines = 20) {
  const all = text.split(/\r?\n/)
  while (all.length && all[all.length - 1] === '') all.pop()
  return all.slice(-lines).join('\n')
}

function killTree(child) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve()
    if (process.platform === 'win32') {
      // 子进程可能又起了 daemon/mock；超时时要一起收掉，否则固定端口会挡住下一轮。
      const killer = spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      killer.once('exit', () => resolve())
      killer.once('error', () => {
        try {
          child.kill()
        } catch {
          /* 已退出 */
        }
        resolve()
      })
      return
    }
    try {
      child.kill('SIGKILL')
    } catch {
      /* 已退出 */
    }
    resolve()
  })
}

async function runOne(name, index) {
  const home = await mkdtemp(join(tmpdir(), `mapi-offline-${name.replace(/[^\w-]/g, '')}-`))
  const appPort = APP_PORT_BASE + (index % PORT_SPAN)
  const upPort = UP_PORT_BASE + (index % PORT_SPAN)
  const script = join(TEST_DIR, `${name}.mjs`)
  const startedAt = Date.now()

  const env = {
    ...process.env,
    MANAGE_API_HOME: home,
    MANAGE_API_BACKUP_DIR: join(home, 'backups'),
    MANAGE_API_TEST_APP_PORT: String(appPort),
    MANAGE_API_TEST_UP_PORT: String(upPort),
    MANAGE_API_TEST_HOME: home,
  }

  return new Promise((resolve) => {
    let output = ''
    let timedOut = false
    let settled = false

    const child = spawn(process.execPath, [script], {
      cwd: ROOT,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    })
    const append = (chunk) => {
      output += chunk.toString()
      if (output.length > 400_000) output = output.slice(-200_000)
    }
    child.stdout.on('data', append)
    child.stderr.on('data', append)

    const finish = async (code, signal) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({
        name,
        code,
        signal,
        timedOut,
        ms: Date.now() - startedAt,
        output,
        home,
      })
    }

    const timer = setTimeout(async () => {
      timedOut = true
      await killTree(child)
      setTimeout(() => finish(null, 'SIGKILL'), 500)
    }, TIMEOUT_MS)

    child.once('error', (error) => {
      output += `\n[runner] 启动失败：${error.message}\n`
      finish(null, null)
    })
    child.once('exit', (code, signal) => finish(code, signal))
  })
}

async function main() {
  const { run, skipped } = await discover()
  const total = run.length
  console.log(`离线测试：发现 ${total} 个可执行脚本，跳过 ${skipped.length} 个`)
  for (const entry of skipped.sort((a, b) => a.name.localeCompare(b.name))) {
    console.log(`  - ${entry.name}：${entry.reason}`)
  }
  console.log('')

  const failures = []
  const homes = []
  let passed = 0

  for (let i = 0; i < run.length; i += 1) {
    const name = run[i]
    const label = `[${String(i + 1).padStart(2, ' ')}/${total}] ${name}`
    process.stdout.write(`${label} ... `)
    const result = await runOne(name, i)
    homes.push(result.home)
    const seconds = (result.ms / 1000).toFixed(1)
    if (result.code === 0 && !result.timedOut) {
      passed += 1
      console.log(`PASS (${seconds}s)`)
      continue
    }
    const why = result.timedOut ? `TIMEOUT >${TIMEOUT_MS / 1000}s` : `FAIL (exit ${result.code}${result.signal ? `, ${result.signal}` : ''}, ${seconds}s)`
    console.log(why)
    console.log('  最后 20 行输出：')
    const text = tail(result.output)
    for (const line of text.split(/\r?\n/)) console.log(`  | ${line}`)
    console.log('')
    failures.push({ ...result, why })
  }

  // 统一回收本轮创建的临时数据目录（AGENTS.md：Windows 走回收站，失败则保留并报告）
  await cleanupTmp(homes)

  console.log('')
  console.log(
    `汇总：通过 ${passed} / 失败 ${failures.length} / 跳过 ${skipped.length}（共 ${total + skipped.length} 个脚本）`,
  )
  if (failures.length) {
    console.log(`失败：${failures.map((item) => item.name).join(', ')}`)
    process.exitCode = 1
  } else {
    console.log('全部离线测试通过')
  }
}

main().catch((error) => {
  console.error('[runner] 未处理的错误：', error)
  process.exitCode = 1
})
