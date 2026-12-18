#!/usr/bin/env node
/**
 * daemon 启动入口。
 * 用法：node daemon/index.js [--port 4319] [--open] [--lan [局域网地址]]
 */
import {
  createAppServer,
  flushGatewayBuffers,
  setAutoProbe,
  setDriftWatcher,
  setLanHook,
  startChannelStatusPoller,
} from './server.js'
import { dataDir, readDb } from '../core/store/store.js'
import { ensureGatewayKeys } from '../core/model/inventory.js'
import { seedReferenceBenchmarks } from '../core/probe/benchmark.js'
import { pruneDetail, DETAIL_RETENTION_DAYS } from '../core/ledger/usage-ledger.js'
import { acquireInstanceLock } from './instance-lock.js'
import { backupKeep, backupNow, backupRoot, startBackupScheduler } from '../core/store/backup.js'
import { startProbeScheduler } from './scheduler.js'
import { runProbes } from './probe-runner.js'
import { createAutoRouteProber } from './autoprobe.js'
import { createDriftWatcher } from './drift-watcher.js'
import { createLanHost, resolveLanAddress } from './lan.js'
import { collectProviderSnapshots } from './monitor-runner.js'
import { syncAllLedgers } from './ledger-runner.js'
import { runDetourRechecks } from './detour-runner.js'
import { spawn } from 'node:child_process'
import { setReportPort } from '../core/fault/fault-reporter.js'
import { FORMAL_ORIGIN, isFormalInstance } from './instance-info.js'
import { mkdir } from 'node:fs/promises'
import { existsSync, statSync } from 'node:fs'
import { join } from 'node:path'

const args = process.argv.slice(2)
function flag(name, fallback) {
  const index = args.indexOf(`--${name}`)
  if (index === -1) return fallback
  const next = args[index + 1]
  return next && !next.startsWith('--') ? next : true
}

const preferredPort = Number(flag('port', process.env.PORT || 4319))
const shouldOpen = Boolean(flag('open', false))
// 局域网入口：--lan 自动探测，--lan 192.168.1.9 指定网卡，不传就完全不开（默认行为不变）
const lanSpec = flag('lan', process.env.MANAGE_API_LAN || '')
const HOST = '127.0.0.1'
const REAL_PORT = 4319

/**
 * 是不是 git 工作树（git worktree add 出来的目录）。
 * 主仓的 `.git` 是目录，工作树的 `.git` 是一个指向主仓的文本文件——不用起 git 就能分辨。
 */
function isLinkedWorktree() {
  try {
    return statSync(join(process.cwd(), '.git')).isFile()
  } catch {
    return false
  }
}

/**
 * 工作树里禁止占用真实实例的位置。
 *
 * 以前验收要挤 4319 + ~/.manage-api：两个任务同时验收时，后起的要么撞锁要么
 * 把前一个顶掉，更糟的是有人杀掉用户的日常实例。光靠文档挡不住（agent 不一定读到），
 * 所以直接在启动处拒绝，并给出唯一正确的做法。
 * 真正要占 4319 的只有 start-hidden.vbs 拉起的日常实例，它可以用
 * MANAGE_API_REAL_INSTANCE=1 显式放行。
 */
if (isLinkedWorktree() && !process.env.MANAGE_API_REAL_INSTANCE) {
  if (preferredPort === REAL_PORT) {
    console.error('')
    console.error(`  工作树里不能用 ${REAL_PORT}：那是用户的日常真实实例。`)
    console.error('  验收请用：node ~/manage-api-previews/preview.mjs up --name <任务名>')
    console.error('')
    process.exit(1)
  }
  if (!process.env.MANAGE_API_HOME) {
    console.error('')
    console.error('  工作树里没有设 MANAGE_API_HOME，会直接读写真实的 ~/.manage-api。')
    console.error('  开发用：npm run dev:iso    验收用：node ~/manage-api-previews/preview.mjs up')
    console.error('')
    process.exit(1)
  }
}

await mkdir(dataDir(), { recursive: true })

/**
 * 先抢实例锁，再碰数据库。
 * 两个进程都先跑 ensureGatewayKeys 的话，空库会被各自写一遍；锁必须在写之前。
 */
const lock = await acquireInstanceLock({ port: preferredPort })
if (lock.conflict) {
  const { pid, port, startedAt } = lock.conflict
  console.error('')
  console.error(`  已有 ManageAPI 实例在运行（PID ${pid}${port ? `，端口 ${port}` : ''}）。`)
  if (startedAt) console.error(`  启动时间 ${startedAt}`)
  console.error(`  为避免两个进程同时写 ${dataDir()}，本次启动已停止。`)
  console.error(`  如果确认旧进程已退出，删除锁文件后重试：${lock.file}`)
  console.error('')
  process.exit(1)
}

// 启动备份必须放在 ensureGatewayKeys 前面：它可能会给空库补网关 Key，
// 那一版不是用户原来的数据，不值得覆盖成「启动快照」。
try {
  const startupBackup = await backupNow({ reason: 'startup', keep: backupKeep() })
  if (startupBackup?.path) console.log(`  启动备份 ${startupBackup.path}`)
} catch (error) {
  console.error('[backup] 启动备份失败：', error)
}

const gateway = await ensureGatewayKeys()

/**
 * 自动路由活跃期的探针轮巡：网关（server.js）在自动路由接单时记活跃，
 * 探针调度器每分钟看一眼要不要续拍。两端共用同一个实例。
 * 必须在 listen 之前建好：服务一开监听就可能接到请求。
 */
const autoRouteProber = createAutoRouteProber({ runProbes, logger: console })
setAutoProbe(autoRouteProber)

/**
 * 真实价速比漂移监视器：网关每单记样本（server.js 注入），调度器每分钟判漂移、
 * 执行转移。两端共用同一个实例（同一份快窗口与降级名单）。
 */
const driftWatcher = createDriftWatcher({
  runProbes,
  // 逃生舱踢完探针拨 autoprobe 的轮巡表：下一轮从现在起算满一小时
  onProbesRan: () => autoRouteProber.markPass(),
  logger: console,
})
setDriftWatcher(driftWatcher)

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

async function listen(port, attemptsLeft = 10, drifted = false) {
  const server = createAppServer()
  return new Promise((resolve, reject) => {
    server.once('error', (error) => {
      if (error.code === 'EADDRINUSE' && attemptsLeft > 0) {
        server.close()
        listen(port + 1, attemptsLeft - 1, true).then(resolve, reject)
        return
      }
      reject(error)
    })
    server.listen(port, HOST, () => {
      // 端口顺延不报错，但一定要说出来：客户端还在找旧端口时，
      // 用户只会看到「连不上」，完全猜不到是端口漂了。
      if (drifted) {
        console.error('')
        console.error(`  ⚠️  端口 ${preferredPort} 已被占用，已顺延到 ${port}。`)
        console.error('     指向旧端口的客户端会连不上。查占用者：')
        console.error(`       lsof -nP -iTCP:${preferredPort} -sTCP:LISTEN`)
        console.error('')
      }
      resolve({ server, port })
    })
  })
}

const { server, port } = await listen(preferredPort)
// 故障上报默认打自己：端口可能因占用顺延，必须在 listen 之后注入实际值，
// 不能写死 4319（否则预览实例的诊断会写进真实实例的库）
setReportPort(port)
// 老凭据只有密文、没有单独的用户名：启动时幂等回填一次（失败跳过，不影响启动）
try {
  const inv = await import('../core/model/inventory.js')
  const backfilled = await inv.backfillLoginUserNames({ logger: console })
  if (backfilled.updated > 0) console.log(`[凭据迁移] 回填登录用户名 ${backfilled.updated} 个`)
  // 已知站点的验证码类型回填（只填空的，不覆盖用户手动标注）
  const captcha = await inv.backfillCaptchaKind({ logger: console })
  if (captcha.updated > 0) console.log(`[验证码类型] 回填 ${captcha.updated} 个已知站`)
  // 站名回填只认已知站；新站靠只读 GET 站点配置自动识别（异步、失败只记日志、不阻塞启动）
  inv.probeAllCaptchaKinds({ logger: console }).then((r) => {
    if (r.updated > 0) console.log(`[验证码类型] 启动自动识别 ${r.updated} 个站`)
  }).catch((error) => console.warn('[验证码类型] 启动探测跳过：', error && error.message ? error.message : error))
} catch (error) { console.warn('[凭据迁移] 跳过：', error && error.message ? error.message : error) }

// 启动时扫一遍「我们起的」孤儿 Chrome（只看我们 profile 目录，绝不动用户日常 Chrome）
try {
  const { reapOurChrome } = await import('../core/browser/chrome-reaper.js')
  const swept = await reapOurChrome({ home: process.env.MANAGE_API_HOME })
  if (swept && swept.killed > 0) console.log(`[后台浏览器] 启动清理：回收 ${swept.killed} 个残留 Chrome 进程`)
} catch { /* 扫不掉不影响启动 */ }
const endpointUrl = `http://${HOST}:${port}/`
const formalInstance = isFormalInstance({ port, dataDir: dataDir() })
let domainReady = false
if (formalInstance) {
  try {
    const response = await fetch(`${FORMAL_ORIGIN}/api/instance`, { signal: AbortSignal.timeout(1500), cache: 'no-store' })
    const identity = response.ok ? await response.json() : null
    domainReady = identity?.mode === 'formal' && identity?.pid === process.pid && response.headers.get('x-manageapi-entry') === 'formal'
  } catch { /* The one-time domain installer may not have run yet. */ }
}
const url = domainReady ? `${FORMAL_ORIGIN}/` : endpointUrl

// 局域网入口：同一个端口号，绑在局域网那张网卡上。
//   网关（/v1、/free）→ 只认网关 Key
//   面板与 /api     → 只有设置里那个开关打开时才存在，而且要令牌
// 监听器的生杀交给 createLanHost：面板里点开关立刻生效，不用重启进程。
const lan = await resolveLanAddress(lanSpec)
if (lan.reason === 'loopback') {
  console.error(`  [daemon] --lan ${lanSpec} 是本机回环地址，那是完整实例的位置；要对外开放请给局域网地址或 --lan`)
} else if (lan.reason === 'not-found') {
  console.error('  [daemon] 没探测到局域网地址（只有回环 / 没连网？），请显式指定：--lan 192.168.x.x')
}
// --lan 是「强制开着」：命令行显式要求时监听器一直在（只放网关），不看面板开关
const forcedLan = lan.reason === 'ok' && Boolean(lanSpec) && lanSpec !== false
const lanHost = createLanHost({ port, forced: forcedLan, addressOverride: forcedLan ? lan.address : null })
setLanHook(lanHost)
await lanHost.apply((await readDb()).settings.lanPanel)
const lanStart = lanHost.status()
if (lanStart.error) console.error(`  [daemon] 局域网入口：${lanStart.error}`)

try {
  await lock.update({ port })
} catch (error) {
  console.error('[daemon] 更新锁文件端口失败：', error)
}

const stopBackups = startBackupScheduler({ logger: console })
// 渠道状态后台轮询：站点后台约 60 秒更新一轮，这里每 30 秒拉一次，页面打开就有最新状态
const stopChannelStatusPoller = startChannelStatusPoller({ logger: console })

// 用量明细账本：启动时清一次过期文件（保留 30 天）。
// 明细过期不影响任何总量——总量只从 usage.json 聚合算，这条链路见 core/ledger/usage.js
try {
  const removed = await pruneDetail()
  if (removed) console.log(`  用量明细 清掉 ${removed} 天过期文件（保留 ${DETAIL_RETENTION_DAYS} 天）`)
} catch (error) {
  console.error('[daemon] 清理用量明细失败（不影响启动）：', error.message)
}

/**
 * 官方价自动入库（2026-10-28 应作者要求）：启动时把内置参考价补进基准价表，
 * 只补空缺——用户手填（manual）或从站导入（imported:/广场）的条目绝不动，
 * 自己写的（seed / reference:）可以刷新。失败不挡启动，下次启动再补。
 */
try {
  const db = await readDb()
  const keys = [...new Set(db.offers.map((o) => o.modelKey || o.upstreamName).filter(Boolean))]
  const seeded = await seedReferenceBenchmarks(keys)
  if (seeded.added.length) {
    console.log(`  基准价  自动补入 ${seeded.added.length} 条官方参考价（共 ${seeded.total} 条；手填/导入的未动）`)
  }
} catch (error) {
  console.error('[daemon] 自动补入官方参考价失败（不影响启动）：', error.message)
}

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
  stopChannelStatusPoller()
  // 攒批的决策日志/流量计数先冲一次；close 等待期间和强退前再各冲一次（幂等），
  // 不然最后 2-5 秒的成败样本凭空消失，参与评分的可用率会失真
  flushGatewayBuffers()
  server.close(() => {
    flushGatewayBuffers().finally(() => process.exit(0))
  })
  lanHost.close().catch(() => {})
  // 有长连接（比如正在流式返回）时 close 会等很久，5 秒后强退
  setTimeout(() => {
    flushGatewayBuffers().finally(() => process.exit(0))
  }, 5000).unref()
}

startProbeScheduler({
  runProbes,
  collectMonitor: collectProviderSnapshots,
  recheckDetours: runDetourRechecks,
  autoProbe: autoRouteProber,
  driftWatcher,
  // 站点账单同步：到期判断与「跑完记时间戳」都在调度器里（见 scheduler.js
  // 的账板块），这里只注入「怎么拉」。时间戳不能交给这一层写——
  // 少写一次就变成每轮都跑，实测每 120ms 重跑一轮
  syncLedger: async ({ logger }) => syncAllLedgers({ logger }),
  logger: console,
})

for (const signal of ['SIGINT', 'SIGTERM']) process.on(signal, () => shutdown(signal))

console.log('')
console.log('  ManageAPI  已启动')
console.log(`  管理界面 ${url}`)
console.log(`  网关地址 ${url}v1`)
console.log(`  实例类型 ${formalInstance ? '正式实例' : '开发预览（独立数据）'}`)
if (formalInstance && !domainReady) {
  console.log(`  固定入口 ${FORMAL_ORIGIN}/ （尚未安装或未就绪）`)
  console.log('  安装入口 node daemon/install-local-domain.js --install（首次需要系统权限）')
}
if (lanStart.open) {
  console.log(`  局域网入口 http://${lanStart.address}:${port}/ （网关；面板开关打开时面板也在这）`)
  console.log('           仅限局域网：面板在公网上暴露前请务必关闭局域网访问')
}
console.log(`  网关 Key ${gateway.enabled ? `${gateway.keys.length} 个（在界面里管理）` : '（已关闭）'}`)
console.log(`  数据目录 ${dataDir()}`)
console.log(`  自动备份 ${backupRoot()}（每天一次，保留 ${backupKeep()} 份）`)
console.log('  停止     Ctrl+C')
console.log('')

if (shouldOpen) openBrowser(url)
