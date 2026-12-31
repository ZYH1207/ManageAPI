#!/usr/bin/env node
/**
 * daemon 启动入口。
 * 用法：node daemon/index.js [--port 4319] [--open]
 */
import { createAppServer, flushGatewayBuffers } from './server.js'
import { dataDir } from '../core/store.js'
import { ensureGatewayKeys } from '../core/inventory.js'
import { acquireInstanceLock } from './instance-lock.js'
import * as store from '../core/store.js'
import * as bench from '../core/benchmark.js'
import * as fxLib from '../core/fx.js'
import * as pricing from '../core/pricing.js'
import { planCurrencyReconcile, applyCurrencyReconcile } from '../core/currency-reconcile.js'
import { backupKeep, backupNow, backupRoot, startBackupScheduler } from '../core/backup.js'
import { flushResponseStore } from '../core/response-store.js'
import { startProbeScheduler } from './scheduler.js'
import { runProbes } from './probe-runner.js'
import { collectProviderSnapshots } from './monitor-runner.js'
import { spawn } from 'node:child_process'
import { mkdir } from 'node:fs/promises'
import { desktopPreflight, emitReady } from './desktop-guard.js'

const args = process.argv.slice(2)
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`)
  if (index === -1) return fallback
  const next = args[index + 1]
  return next && !next.startsWith('--') ? next : true
}

const preferredPort = Number(flag('port', process.env.PORT || 4319))
const shouldOpen = Boolean(flag('open', false))
const desktopMode = Boolean(flag('desktop', false))
const HOST = '127.0.0.1'

await mkdir(dataDir(), { recursive: true })

/**
 * 先抢实例锁，再碰数据库。
 * 两个进程都先跑 ensureGatewayKeys 的话，空库会被各自写一遍；锁必须在写之前。
 */
const lock = await acquireInstanceLock({ port: preferredPort })
if (lock.conflict) {
  const { pid, port, startedAt } = lock.conflict
  if (desktopMode) emitReady({ status: 'blocked', code: 'lock-conflict', conflict: { pid, port, startedAt } })
  console.error('')
  console.error(`  已有 ManageAPI 实例在运行（PID ${pid}${port ? `，端口 ${port}` : ''}）。`)
  if (startedAt) console.error(`  启动时间 ${startedAt}`)
  console.error(`  为避免两个进程同时写 ${dataDir()}，本次启动已停止。`)
  console.error(`  如果确认旧进程已退出，删除锁文件后重试：${lock.file}`)
  console.error('')
  process.exit(1)
}

// 桌面模式：拿锁之后、任何业务写入与启动备份轮转之前做一次只读检查，
// 防止空库/坏库被静默初始化覆盖历史数据（见 daemon/desktop-guard.js）。
if (desktopMode) {
  const preflight = await desktopPreflight({ dataDir: dataDir(), backupDir: backupRoot() })
  if (!preflight.ok) {
    emitReady({
      status: 'blocked',
      code: preflight.code,
      message: preflight.message,
      backup: preflight.backup || null,
      scene: preflight.scene || null,
    })
    console.error(`  [桌面保护] ${preflight.message}`)
    if (preflight.backup) console.error(`  最近备份候选 ${preflight.backup}`)
    process.exit(2)
  }
}

// 启动备份必须放在 ensureGatewayKeys 前面：它可能会给空库补网关 Key，
// 那一版不是用户原来的数据，不值得覆盖成「启动快照」。
try {
  const startupBackup = await backupNow({ reason: 'startup', keep: backupKeep() })
  if (startupBackup?.path) console.log(`  启动备份 ${startupBackup.path}`)
} catch (error) {
  console.error('[backup] 启动备份失败：', error)
}

// 币种自动对齐：站点显式声明 > 「倍率 × 基准价」的数据证据 > 沿用原值。
// 放在启动备份之后——万一判错，启动快照里还是上一版；放在 ensureGatewayKeys
// 之前，只读现有数据、不碰空库补键的逻辑。失败不阻塞启动。
try {
  const benchmarks = await bench.readBenchmarks()
  const db = await store.readDb()
  const fx = Number(fxLib.ensureFx(db.settings || {}).rates.CNY) || pricing.DISPLAY_FX_DEFAULT
  const plan = planCurrencyReconcile(db, benchmarks, fx)
  if (plan.offers.length > 0) {
    const result = await store.mutate((d) => applyCurrencyReconcile(d, plan))
    console.log(
      `  币种自动对齐：站点 ${result.providersChanged} 个，供给 ${result.offersChanged} 条改币种、${result.offersRelabeled} 条补标记`,
    )
  }
} catch (error) {
  console.error('[currency] 币种自动对齐失败：', error)
}

const gateway = await ensureGatewayKeys()

function openBrowser(url) {
  const cmd =
    process.platform === 'win32'
      ? ['cmd', ['/c', 'start', '', url]]
      : process.platform === 'darwin'
        ? ['open', [url]]
        : ['xdg-open', [url]]
  try {
    spawn(cmd[0], cmd[1], { detached: true, stdio: 'ignore' }).unref()
  } catch {
    /* 打不开就算了，地址已经打印出来了 */
  }
}

async function listen(port, attemptsLeft = 10) {
  const server = createAppServer()
  return new Promise((resolve, reject) => {
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE' && attemptsLeft > 0) {
        server.close()
        listen(port + 1, attemptsLeft - 1).then(resolve, reject)
        return
      }
      reject(error)
    })
    server.listen(port, HOST, () => resolve({ server, port }))
  })
}

const { server, port } = await listen(preferredPort)
const url = `http://${HOST}:${port}/`

try {
  await lock.update({ port })
} catch (error) {
  console.error('[daemon] 更新锁文件端口失败：', error)
}

// 结构化就绪消息：监听、锁回写完成后发出，供桌面壳逐行解析（协议版本 / PID / 实际端口）
if (desktopMode) {
  emitReady({ status: 'ready', port, url, gatewayEnabled: Boolean(gateway.enabled) })
}

const stopBackups = startBackupScheduler({ logger: console })

/**
 * 兜底：定时器、探针、监控采集里漏掉的 rejection 不该让整个守护进程消失。
 * 以前一个没 catch 的 Promise 会让进程直接退出，界面就「连不上本地服务」了。
 */
process.on('unhandledRejection', (reason) => {
  console.error('[daemon] 未处理的 Promise 异常：', reason)
})

/** Ctrl+C / 系统关机时先停服务再退出，避免请求写了一半 */
let closing = false
function shutdown(signal) {
  if (closing) return
  closing = true
  console.log(`\n  收到 ${signal}，正在停止…`)
  stopBackups()
  // 攒批的决策日志/流量计数先冲一次；close 等待期间和强退前再各冲一次（幂等），
  // 不然最后 2-5 秒的成败样本凭空消失，参与评分的可用率会失真
  flushGatewayBuffers()
  flushResponseStore().catch(() => {})
  server.close(() => {
    flushGatewayBuffers()
      .then(() => flushResponseStore())
      .catch(() => {})
      .finally(() => process.exit(0))
  })
  // 有长连接（比如正在流式返回）时 close 会等很久，5 秒后强退
  setTimeout(() => {
    flushGatewayBuffers()
      .then(() => flushResponseStore())
      .catch(() => {})
      .finally(() => process.exit(0))
  }, 5000).unref()
}

// 老凭据回填 + 验证码类型探测 + 启动时回收残留后台 Chrome（失败都不影响启动）
try {
  const inv = await import("../core/inventory.js")
  const backfilled = await inv.backfillLoginUserNames({ logger: console })
  if (backfilled.updated > 0) console.log(`[凭据迁移] 回填登录用户名 ${backfilled.updated} 个`)
  const captcha = await inv.backfillCaptchaKind({ logger: console })
  if (captcha.updated > 0) console.log(`[验证码类型] 回填 ${captcha.updated} 个已知站`)
  inv.probeAllCaptchaKinds({ logger: console }).then((r) => {
    if (r.updated > 0) console.log(`[验证码类型] 启动自动识别 ${r.updated} 个站`)
  }).catch((error) => console.warn("[验证码类型] 启动探测跳过：", error && error.message ? error.message : error))
} catch (error) { console.warn("[凭据迁移] 跳过：", error && error.message ? error.message : error) }
try {
  const { reapOurChrome } = await import("../core/browser/chrome-reaper.js")
  const swept = await reapOurChrome({ home: process.env.MANAGE_API_HOME })
  if (swept && swept.killed > 0) console.log(`[后台浏览器] 启动清理：回收 ${swept.killed} 个残留 Chrome 进程`)
} catch { /* 扫不掉不影响启动 */ }

startProbeScheduler({ runProbes, collectMonitor: collectProviderSnapshots, logger: console })

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(signal))

/**
 * 父进程看护（宿主插件用 `--parent-watch` 启动时启用）。
 *
 * DSH 插件端（github.com/ZYH1207/dsh-manage-api）把 daemon 当子进程拉起，自己崩了/被强杀时子进程会被系统留在后台，
 * 下次再拉起就撞实例锁、变成"孤儿 daemon 占着数据目录"。stdin 是父进程给的管道，
 * 父进程一死管道必然关闭（EOF），这就是最可靠的存活信号——不需要端口探测或轮询。
 */
if (Boolean(flag('parent-watch', false))) {
  const onParentGone = () => shutdown('parent-exit')
  process.stdin.on('end', onParentGone)
  process.stdin.on('close', onParentGone)
  process.stdin.on('error', onParentGone)
  // 开启监听才会真正读到 EOF；不 resume 的话管道永远静默
  process.stdin.resume()
}


console.log('')
console.log('  ManageAPI  已启动')
console.log(`  管理界面 ${url}`)
console.log(`  网关地址 ${url}v1`)
console.log(`  网关 Key ${gateway.enabled ? `${gateway.keys.length} 个（在界面里管理）` : '（已关闭）'}`)
console.log(`  数据目录 ${dataDir()}`)
console.log(`  自动备份 ${backupRoot()}（每天一次，保留 ${backupKeep()} 份）`)
console.log('  停止     Ctrl+C')
console.log('')

if (shouldOpen) openBrowser(url)
