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

const MAX_PER_TICK = 10
const CHECK_INTERVAL_MS = 60000
const FIRST_RUN_DELAY_MS = 5000
const RETRY_INTERVAL_FLOOR_MIN = 10

export function startProbeScheduler({ runProbes, collectMonitor = null, logger = console }) {
  let running = false
  let collecting = false
  let refreshingFx = false
  let renewing = false

  async function tick() {
    if (running) return

    let db
    try {
      db = await store.readDb()
    } catch (error) {
      logger.warn?.(`[定时探测] 读取数据失败：${error.message}`)
      return
    }

    // --------------------------------------------------------------- 汇率
    // 12 小时一次；手动模式下 shouldRefresh 直接返回 false，不会覆盖用户填的值。
    if (!refreshingFx) {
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

    // ---------------------------------------------------------- 到期前主动续期
    // 每分钟看一眼有没有快过期的令牌（24h 令牌提前 2h 续上）。没有这一步的话，
    // 「令牌已过期但采集还没撞到 401」那段空窗里，网关调这个站必然失败：
    // 以前只有采集遇 401 或用户点按钮才续，空窗能长达半小时。
    // 放在采集之前：采标本轮就能用上新令牌，不必先撞一次 401。
    if (!renewing) {
      renewing = true
      try {
        const renewed = await inv.renewExpiringSessions({ db, logger })
        const okCount = renewed.filter((row) => row.ok).length
        if (renewed.length > 0) logger.info?.(`[续期] 到期前续期 ${okCount}/${renewed.length} 个站点`)
      } catch (error) {
        logger.warn?.(`[续期] 到期前续期失败：${error.message}`)
      } finally {
        renewing = false
      }
    }

    // --------------------------------------------------------------- 监控采集
    // 和探针分开：探测要打真实请求（耗钱），采集只是读后台数据，节奏可以更勤。
    if (collectMonitor && !collecting) {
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
