/**
 * 定时探测调度器。
 *
 * 每分钟检查一次：哪些供给距上次探测已超过设定间隔，挑最多 10 个去探。
 * 用「检查 + 到期判断」而不是「长间隔 setInterval」，这样改配置能立即生效，
 * 也不会因为一次探测耗时较长而错过下一轮。
 *
 * 间隔是自适应的：健康站按用户设定的基础间隔，其它站（不健康 / 证据不足 /
 * 过期 / 从没探过）按 1/3 间隔（最少 10 分钟）补测——问题站点应该尽快拿到
 * 新证据，而不是等一整轮。冷却中的供给（额度不足/限流）直接跳过，探了也是白探。
 */
import * as store from '../core/store.js'
import * as inv from '../core/inventory.js'
import * as fxLib from '../core/fx.js'
import * as bench from '../core/benchmark.js'
import { scoreOffers } from '../core/score.js'
import { providerCooldowns, withFreeTargets } from '../core/probe-policy.js'
import { runRenewChain } from '../core/browser/renew-chain.js'
import { runBrowserLogin } from '../core/browser/browser-login.js'

const MAX_PER_TICK = 10
const CHECK_INTERVAL_MS = 60000
const FIRST_RUN_DELAY_MS = 5000
const RETRY_INTERVAL_FLOOR_MIN = 10
/** 令牌续期健康检查：默认每天一次（只测临期站的 refresh，不碰账号登录/验证码） */
const TOKEN_HEALTH_INTERVAL_DEFAULT = 1440

export function startProbeScheduler({ runProbes, collectMonitor = null, checkTokenHealth = null, logger = console }) {
  let running = false
  let collecting = false
  let refreshingFx = false
  let tokenHealthRunning = false
  let autoLoginRunning = false
  let browserSyncing = false

  async function tick() {
    if (running) return

    let db
    try {
      db = await store.readDb()
    } catch (error) {
      logger.warn?.(`[定时探测] 读取数据失败：${error.message}`)
      return
    }

    const gatewayPaused = Boolean(db.settings && db.settings.gateway && db.settings.gateway.enabled === false)
    // 网关暂停只停探针 / 余额采集 / 汇率；续期相关（浏览器同步 / 令牌健康检查 /
    // 临期续期链 / 后台登录）始终照常跑——避免暂停期间令牌过期。
    // 手动操作（页面上的立即同步、手动登录等）始终可用；恢复网关后下一轮调度会按原间隔继续。

    // --------------------------------------------------------------- 汇率
    // 12 小时一次；手动模式下 shouldRefresh 直接返回 false，不会覆盖用户填的值。
    if (!gatewayPaused && !refreshingFx) {
      const fx = fxLib.ensureFx(db.settings)
      if (fxLib.shouldRefresh(fx)) {
        refreshingFx = true
        try {
          const result = await fxLib.refreshFx({ logger })
          if (result.ok) logger.info?.(`[汇率] 已更新：1 USD = ${result.fx.rates.CNY} CNY（${result.fx.source}）`)
        } catch (error) {
          logger.warn?.(`[汇率] 刷新失败：${error.message}`)
        } finally {
          refreshingFx = false
        }
      }
    }

    // ── 浏览器登录态静默同步 ────────────────────────────────────────
    // 用户只要在浏览器里登录过该站，令牌就躺在 Chrome 的 Local Storage 里。
    // 这里只在「本站没有可用令牌 / 24h 内到期 / 上次同步失败」时才真去导入，
    // 避免每 30 分钟把一个好好的令牌重写一遍。0 = 关闭。
    if (!browserSyncing) {
      const rawBrowser = db.settings.browserTokenSyncIntervalMinutes
      const browserMinutes =
        rawBrowser === null || rawBrowser === undefined || rawBrowser === ''
          ? 30
          : Number(rawBrowser)
      const lastBrowser = db.browserTokenSyncedAt ? new Date(db.browserTokenSyncedAt).getTime() : 0
      const browserDue =
        Number.isFinite(browserMinutes) &&
        browserMinutes > 0 &&
        db.providers.length > 0 &&
        (!lastBrowser || Date.now() - lastBrowser >= browserMinutes * 60000)
      if (browserDue) {
        browserSyncing = true
        try {
          const { syncProviderFromBrowser } = await import('../core/browser/browser-sync.js')
          for (const provider of db.providers) {
            // 已有且还不快过期的令牌不动它：导入会重写一次凭据，没必要
            const expiresAt = provider.adminTokenExpiresAt ? new Date(provider.adminTokenExpiresAt).getTime() : 0
            const stale = !provider.adminToken || !expiresAt || expiresAt - Date.now() < 24 * 3600_000
            const lastFailed = provider.browserSync && provider.browserSync.phase === 'failed'
            if (!stale && !lastFailed) continue
            const result = await syncProviderFromBrowser(provider.id)
            if (result && result.found) {
              logger.info?.(`[浏览器] ${provider.name || provider.id}：${result.ok ? '已同步' : '同步失败：' + (result.error || '')}`)
            }
          }
        } catch (error) {
          logger.warn?.(`[浏览器] 同步失败：${error.message}`)
        } finally {
          try {
            await store.mutate((d) => {
              d.browserTokenSyncedAt = new Date().toISOString()
              return d
            })
          } catch (error) {
            logger.warn?.(`[浏览器] 记录同步时间失败：${error.message}`)
          }
          browserSyncing = false
        }
      }
    }

    // ------------------------------------------------------- 令牌续期健康检查
    // 只测 refresh（不碰账号登录，避免人机验证/ALTCHA 与 10 分钟复登冷却）。
    // 目的：在令牌到期前就发现 refresh 失效，而不是等鉴权 401 才知道。
    // 独立节流（tokenHealthCheckedAt），不受 relogin 冷却影响。
    if (!tokenHealthRunning) {
      const rawHealth = db.settings.tokenHealthIntervalMinutes
      const healthMinutes =
        rawHealth === null || rawHealth === undefined || rawHealth === ''
          ? TOKEN_HEALTH_INTERVAL_DEFAULT
          : Number(rawHealth)
      const lastHealth = db.settings.tokenHealthCheckedAt ? Date.parse(db.settings.tokenHealthCheckedAt) : 0
      const healthDue =
        Number.isFinite(healthMinutes) &&
        healthMinutes > 0 &&
        db.providers.some((p) => p.refreshTokenEnc) &&
        (!lastHealth || Date.now() - lastHealth >= healthMinutes * 60000)
      if (healthDue) {
        tokenHealthRunning = true
        try {
          const check = typeof checkTokenHealth === 'function' ? checkTokenHealth : inv.checkTokenRenewalHealth
          const results = await check({ logger })
          const probed = results.filter((r) => !r.skipped)
          const okCount = probed.filter((r) => r.ok).length
          if (probed.length > 0) logger.info?.(`[令牌健康] 本轮探测 ${okCount}/${probed.length} 个站点刷新正常`)
        } catch (error) {
          logger.warn?.(`[令牌健康] 探测失败：${error.message}`)
        } finally {
          // 时间戳由调度器写：失败也写，避免一个坏站把整轮探测变成每分钟重试
          try {
            await store.mutate((d) => {
              d.settings.tokenHealthCheckedAt = new Date().toISOString()
              return d
            })
          } catch (error) {
            logger.warn?.(`[令牌健康] 记录探测时间失败：${error.message}`)
          }
          tokenHealthRunning = false
        }
      }
    }

    // ---------------------------------------------------- 临期主动续期（自动登录）
    // 不必等到「5 分钟内到期 / 401 才登」：只要 tokenDeadline 进 warn/urgent 就主动
    // 跑一次完整续期链（登录 → refresh → 重读 Chrome → 长期令牌 → 只读校验）。
    // 独立节流，避免每分钟都去打站点；验证码站的失败由 autoRelogin 记成
    // tokenRenewError，卡片/通知据此改说「只能靠浏览器同步」。
    if (!autoLoginRunning) {
      const rawLogin = db.settings.autoLoginIntervalMinutes
      const loginMinutes =
        rawLogin === null || rawLogin === undefined || rawLogin === '' ? 15 : Number(rawLogin)
      const lastLogin = db.settings.autoLoginCheckedAt ? Date.parse(db.settings.autoLoginCheckedAt) : 0
      const loginDue =
        Number.isFinite(loginMinutes) &&
        loginMinutes > 0 &&
        db.providers.length > 0 &&
        (!lastLogin || Date.now() - lastLogin >= loginMinutes * 60000)
      if (loginDue) {
        autoLoginRunning = true
        try {
          const candidates = inv.proactiveLoginCandidates(db)
          for (const candidate of candidates) {
            // 统一走「续期链」：登录 → refresh → 重读 Chrome → 长期令牌 → 只读校验，
            // 任一步成即顺延。只试一条路就放弃正是用户抱怨的「还得手动」。
            const result = await runRenewChain(candidate.id, { reason: 'pre-expiry', logger, force: Boolean(candidate.force) })
            const ok = Boolean(result && result.ok)
            const why = result && (result.error || (result.steps || []).filter((s) => s.ok === false && s.error).map((s) => s.error)[0])
            logger.info?.(`[续期链] ${candidate.name || candidate.id}（${candidate.level}）：${ok ? `已续期（${result.method}）` : `全链失败——${why || '见步骤'}`}`)
            // 续期链没成功、但该站存了账号密码且判档不是 auto → 临期试一次「后台浏览器登录」
            if (!ok) {
              try {
                const live = await store.readDb()
                const provider = (live.providers || []).find((p) => p && p.id === candidate.id)
                const view = provider ? inv.publicProvider(provider) : null
                if (provider && inv.shouldAutoBrowserLogin(provider, view && view.longTerm, live.settings)) {
                  logger.info?.(`[后台登录] ${candidate.name || candidate.id}：临期尝试浏览器自动登录`)
                  await store.mutate((d) => {
                    const p = (d.providers || []).find((x) => x && x.id === candidate.id)
                    if (p) p.browserLoginAuto = { cycle: String(p.adminTokenExpiresAt || ''), at: new Date().toISOString() }
                  })
                  const login = await runBrowserLogin(candidate.id, { forceHidden: true, autoTriggered: true, logger })
                  logger.info?.(`[后台登录] ${candidate.name || candidate.id}：${login.phase}${login.reason ? `（${login.reason}）` : ''}`)
                  if (!login.ok && login.phase === 'failed') {
                    await store.mutate((d) => {
                      const p = (d.providers || []).find((x) => x && x.id === candidate.id)
                      if (p) p.browserLoginAuto = { ...(p.browserLoginAuto || {}), failedAt: new Date().toISOString() }
                    })
                  }
                }
              } catch (error) {
                logger.warn?.(`[后台登录] ${candidate.name || candidate.id} 失败：${error.message}`)
              }
            }
            // preExpiry（refreshed / browser-updated / nothing-new / failed）由续期链自己写：
            // 只有链知道浏览器那一步到底「读到更新」还是「读到同一份」，调度器不再猜一遍。
          }
        } catch (error) {
          logger.warn?.(`[自动登录] 本轮失败：${error.message}`)
        } finally {
          try {
            await store.mutate((d) => {
              d.settings.autoLoginCheckedAt = new Date().toISOString()
              return d
            })
          } catch (error) {
            logger.warn?.(`[自动登录] 记录时间失败：${error.message}`)
          }
          autoLoginRunning = false
        }
      }
    }

    // --------------------------------------------------------------- 监控采集
    // 和探针分开：探测要打真实请求（耗钱），采集只是读后台数据，节奏可以更勤。
    if (!gatewayPaused && collectMonitor && !collecting) {
      const monitorMinutes = Number(db.settings.monitorIntervalMinutes) || 0
      const lastRun = db.monitor?.lastRunAt ? new Date(db.monitor.lastRunAt).getTime() : 0
      const due = monitorMinutes > 0 && db.providers.length > 0 && (!lastRun || Date.now() - lastRun >= monitorMinutes * 60000)
      if (due) {
        collecting = true
        try {
          const results = await collectMonitor({ logger })
          logger.info?.(`[监控] 本轮采集 ${results.length} 个站点`)
        } catch (error) {
          logger.warn?.(`[监控] 采集失败：${error.message}`)
        } finally {
          collecting = false
        }
      }
    }

    if (gatewayPaused) return // 探针仍随网关暂停（上面已跑完续期相关任务）
    const intervalMinutes = Number(db.settings.probeIntervalMinutes) || 0
    if (intervalMinutes <= 0) return
    // 不健康 / 证据不足 / 过期的供给加密补测，让问题站点尽快拿到新证据
    const retryMinutes = Math.max(RETRY_INTERVAL_FLOOR_MIN, Math.round(intervalMinutes / 3))
    // 到期候选只用「在役」供给（未下线/站点未暂停/未忽略）——与 runProbes 同口径。
    // 此前直接对全量 db.offers 取前 10 个：下线行永久留在库前部且 lastProbeAt
    // 不更新，一旦占满名额，每轮探测 0 个目标，在役供给被饿死、评分陆续过期
    const routable = withFreeTargets({
      // 免费池故意不看忽略名单，所以被忽略的免费模型也要有探测排期——
      // 与 runProbes 用同一个合并口径，免得「手动能探、定时不探」
      paid: inv.routeableOffers(db),
      all: inv.routeableOffers(db, { ignoreModels: false }),
      benchmarks: await bench.readBenchmarks(),
    })
    if (routable.length === 0) return

    const scores = scoreOffers(db.probes, db.traffic, {
      maxAgeMs: (Number(db.settings.scoreMaxAgeHours) || 6) * 3600 * 1000,
    })
    const now = Date.now()
    // 站点级冷却：限流/欠费/Key 失效都是账号范围的问题，同一把钥匙下
    // 每条供给再去撞一遍只会加重限流。整站冷却期间一条都不探。
    const offersById = new Map(routable.map((offer) => [offer.id, offer]))
    const providerCooling = providerCooldowns(
      scores,
      (offerId) => offersById.get(offerId)?.providerId || '',
      now,
    )
    const lastAt = (offer) => {
      const at = scores.get(offer.id)?.lastProbeAt
      const t = at ? new Date(at).getTime() : 0
      return Number.isFinite(t) ? t : 0
    }
    const due = routable
      .filter((offer) => {
        if (providerCooling.has(offer.providerId)) return false
        const score = scores.get(offer.id)
        if (!score || !score.lastProbeAt) return true
        // 冷却中（额度不足/限流/模型不在分组）探了也是白探：等冷却结束再验
        if (score.blocked && score.blocked.until > now) return false
        // 「健康但有完整性疑点」也要加密探测：截断/虚报要 2 个样本才定性，
        // 只测到 1 次异常时状态还是 healthy，若按基础间隔等一小时才补第二针，
        // 真砍额度的站会被放过一小时。这里让它走重试间隔，20 分钟内见分晓
        const integritySuspect = score.integrity !== null && score.integrity < 0.999
        const healthy = score.status === 'healthy' && !integritySuspect
        const minutes = healthy ? intervalMinutes : retryMinutes
        return now - new Date(score.lastProbeAt).getTime() >= minutes * 60000
      })
      // 到期最久的先探：以前按数组顺序取前 10 个，死供给（60 次/天）把名额
      // 长期占满，健康站反而被饿着。
      .sort((a, b) => lastAt(a) - lastAt(b))
      .slice(0, MAX_PER_TICK)

    if (due.length === 0) return

    running = true
    try {
      logger.info?.(`[定时探测] ${due.length} 个目标到期，开始探测`)
      const results = await runProbes({ offerIds: due.map((o) => o.id), limit: MAX_PER_TICK })
      const okCount = results.filter((r) => r.ok).length
      logger.info?.(`[定时探测] 完成 ${results.length} 个，成功 ${okCount}`)
    } catch (error) {
      logger.warn?.(`[定时探测] 失败：${error.message}`)
    } finally {
      running = false
    }
  }

  const timer = setInterval(tick, CHECK_INTERVAL_MS)
  setTimeout(tick, FIRST_RUN_DELAY_MS)

  return () => clearInterval(timer)
}
