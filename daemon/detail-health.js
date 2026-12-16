/**
 * 逐条明细健康自检。
 *
 * 为什么要单独一个文件：这段逻辑要在测试里被单独跑（造「聚合新、明细旧」的局面），
 * 而 daemon/server.js 一 import 就会启动一堆东西、还会自己写一份 usage.json，
 * 放进去测等于 sabotage 自己。抽出来只依赖两个读接口，测起来干净。
 */
import { readUsage } from '../core/ledger/usage.js'
import { listDetailDays } from '../core/ledger/usage-ledger.js'

/** 明细落后多少小时就开始报（默认 6 小时：正常流量下每分钟都该有行） */
export const DETAIL_STALE_HOURS = 6

export async function checkDetailHealth({ staleHours = DETAIL_STALE_HOURS } = {}) {
  const health = { status: 'ok', aggregateDay: null, detailDay: null, detailAgeHours: null, message: '' }
  try {
    const usage = await readUsage()
    const days = Object.keys(usage?.days || {}).sort()
    health.aggregateDay = days.length ? days[days.length - 1] : null
    const detailDays = await listDetailDays()
    health.detailDay = detailDays.length ? detailDays[detailDays.length - 1] : null
    if (health.detailDay) {
      const at = Date.parse(`${health.detailDay}T00:00:00`)
      if (Number.isFinite(at)) health.detailAgeHours = Math.round((Date.now() - at) / 3600000)
    }
    // 两种病态都算 stale：聚合已经写到更晚的日期，或明细文件太久没动
    const aggregateAhead = Boolean(
      health.aggregateDay && (!health.detailDay || health.aggregateDay > health.detailDay),
    )
    const tooOld = Number.isFinite(health.detailAgeHours) && health.detailAgeHours > staleHours
    if (aggregateAhead || tooOld) {
      health.status = 'stale'
      health.message =
        `聚合已写到 ${health.aggregateDay || '?'}，但逐条明细停在 ${health.detailDay || '从没写过'}` +
        `（${health.detailAgeHours ?? '?'} 小时前）——逐笔归因会没有数据源`
      // 落一条日志：这次就是「没有日志」才让断写瞒了 4 天
      console.warn('[明细自检]', health.message)
    }
  } catch (error) {
    health.status = 'unknown'
    health.message = `明细自检没跑起来：${error?.message || error}`
  }
  return health
}