/** 渠道状态：统一适配多站指标（usage_metrics / Rapid 静态快照 / yyds V3 矩阵）与智能决策来源优先级。 */
import http from 'node:http'
import { createAppServer } from '../daemon/server.js'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const home = await mkdtemp(join(tmpdir(), 'mapi-chstatus-'))
process.env.MANAGE_API_HOME = home
let fails = 0
const ok = (cond, name, extra) => {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${!cond && extra ? `  ← ${extra}` : ''}`)
  if (!cond) { fails += 1; process.exitCode = 1 }
}
const freePort = () => new Promise((resolve) => {
  const s = createServer(); s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})

let monitorItems = null
let snapshotPayload = null
let matrixPayload = null
const item = {
  id: 1,
  name: '【0.5】fast-claude',
  provider: 'anthropic',
  group_name: 'promax',
  primary_model: 'claude-sonnet-4-5',
  primary_status: 'operational',
  primary_latency_ms: 1200,
  availability_7d: 72.5,
  timeline: [],
}
const site = http.createServer((req, res) => {
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
  if (req.url === '/api/v1/channel-monitors') {
    const items = monitorItems === null ? [item] : monitorItems
    return send(200, { code: 0, data: { items } })
  }
  if (req.url === '/custom-spa/channel-status-bot.json') {
    return snapshotPayload ? send(200, snapshotPayload) : send(404, { error: 'not found' })
  }
  if (req.url.startsWith('/api/v1/channel-monitor-v2/matrix')) {
    return matrixPayload ? send(200, matrixPayload) : send(404, { error: 'not found' })
  }
  if (req.url === '/v1/models') return send(200, { data: [{ id: 'claude-sonnet-4-5' }] })
  return send(404, { error: 'not found' })
})

const sitePort = await freePort()
await new Promise((r) => site.listen(sitePort, '127.0.0.1', r))
const port = await freePort()
const server = createAppServer().listen(port, '127.0.0.1')
const call = async (path, method = 'GET', body) => {
  const r = await fetch(`http://127.0.0.1:${port}${path}`, {
    method, headers: body ? { 'Content-Type': 'application/json' } : {}, body: body ? JSON.stringify(body) : undefined,
  })
  return r.json().catch(() => ({}))
}

try {
  const inv = await import(join(ROOT, 'core/model/inventory.js'))
  const store = await import(join(ROOT, 'core/store/store.js'))
  const serverModule = await import(join(ROOT, 'daemon/server.js'))
  const provider = await inv.createProvider({ name: '渠道站', baseUrl: `http://127.0.0.1:${sitePort}/v1` })
  const enc = await store.encryptSecret('admin-token')
  await store.mutate((db) => {
    db.providers = db.providers.map((p) => (p.id === provider.id ? { ...p, kind: 'sub2api', adminToken: enc } : p))
  })

  const statusOf = async () => {
    serverModule.__testResetChannelStatusCache?.()
    const state = await call('/api/channels/status?days=7')
    return state.providers?.find((p) => p.providerId === provider.id)
  }

  let block = await statusOf()
  let row = block?.items?.[0]
  ok(Boolean(row), '渠道监控行返回')
  ok(row?.rawUsagePresent === false && row?.cacheHitRate === null && row?.outputTps === null,
    '上游没有 usage_metrics 时如实标空，不编造缓存/输出速度', JSON.stringify(row))
  ok(row?.availability === 72.5, '可用率仍按上游原值返回')
  ok(row?.firstTokenMs === null, '没有首字字段时如实标空，不编造首字')

  monitorItems = [{
    ...item,
    id: 2,
    name: '【0.14】metric-channel',
    usage_metrics: {
      cache_hit_rate: 87.5,
      average_output_tps: 42.3,
      window_hours: 24,
      updated_at: '2026-12-14T15:00:00Z',
    },
  }]
  block = await statusOf()
  const withMetrics = block?.items?.[0]
  ok(withMetrics?.rawUsagePresent === true && withMetrics?.cacheHitRate === 87.5 && withMetrics?.outputTps === 42.3,
    '站点给了 usage_metrics 时原样透传缓存与平均输出', JSON.stringify(withMetrics))

  // Rapid 风格：基础监控只有探测字段，缓存/首字/真实可用率在公开静态快照里
  monitorItems = [item]
  snapshotPayload = {
    generated_at: new Date().toISOString(),
    channels: [{
      id: 1,
      name: '【0.5】fast-claude',
      group_name: 'promax',
      model: 'claude-sonnet-4-5',
      status: 'operational',
      success_rate: 100,
      cache_rate: 91.15,
      ttft_p50_ms: 3100,
      ttft_label: '首字 P50',
      metric_source: 'usage_logs',
      sample_count: 8,
      checked_at: new Date().toISOString(),
    }],
  }
  block = await statusOf()
  row = block?.items?.[0]
  ok(row?.cacheHitRate === 91.15 && row?.firstTokenMs === 3100 && row?.availability === 100,
    'Rapid 静态快照的缓存率/首字/可用率按渠道 id 合并进来', JSON.stringify(row))
  ok(row?.firstTokenLabel === '首字 P50' && row?.metricSource === 'usage_logs' && row?.sampleCount === 8,
    '快照的来源标签与样本数一并保留', JSON.stringify(row))
  ok(Boolean(block?.snapshotAt), '返回快照生成时间，前端可据此说明数据时效')

  const looked = serverModule.__testLookupChannelMetric(provider.id, 'promax', ['claude-sonnet-4-5'])
  ok(looked?.firstTokenMs === 3100 && looked?.cacheHitRate === 91.15, '渠道状态抓取结果进入决策指标内存表，可按分组匹配')

  // 探针页显示兜底：只在没有当前探针结论时取渠道状态，且只作为独立字段。
  const fallbackOffer = { id: 'o_fallback', providerId: provider.id, group: 'promax', upstreamName: 'claude-sonnet-4-5', modelKey: 'claude-sonnet-4-5' }
  const fallbackDb = { offers: [fallbackOffer] }
  const noConclusion = { status: 'unknown' }
  const concluded = { status: 'healthy' }
  const fallback = serverModule.__testChannelFallbackFor?.(fallbackDb, fallbackOffer, noConclusion)
  ok(fallback?.status === looked?.status && fallback?.source === 'channel' && fallback?.availability === 100,
    '无探针结论时按站点+分组匹配到渠道状态，独立字段标来源', JSON.stringify(fallback))
  ok(noConclusion.status === 'unknown' && !('channelFallback' in noConclusion),
    '兜底不写回 score.status，探针评分对象保持不变')
  ok(serverModule.__testChannelFallbackFor?.(fallbackDb, fallbackOffer, concluded) === null,
    '已有探针结论（healthy）时不用渠道状态顶替')
  const missingOffer = { ...fallbackOffer, group: 'no-such-group', modelKey: 'no-such-model', upstreamName: 'no-such-model' }
  ok(serverModule.__testChannelFallbackFor?.({ offers: [missingOffer] }, missingOffer, noConclusion) === null,
    '没有匹配到渠道状态时不标，不编造结论')

  // 过期快照（超过站点前端的 3 分钟新鲜窗口）不应用
  snapshotPayload.generated_at = new Date(Date.now() - 10 * 60_000).toISOString()
  block = await statusOf()
  row = block?.items?.[0]
  ok(row?.cacheHitRate === null && row?.firstTokenMs === null && row?.availability === 72.5,
    '过期快照不应用，避免拿旧数据冒充现状', JSON.stringify(row))
  ok(!block?.snapshotAt, '过期快照不回报告 snapshotAt')
  snapshotPayload = null

  // yyds 风格：/channel-monitors 为空，真实指标在 V3 matrix 接口
  monitorItems = []
  matrixPayload = {
    code: 0,
    data: {
      coverage: { data_through: '2026-12-14T16:27:00Z' },
      items: [{
        platform: 'openai',
        group_id: 6,
        group_name: 'promax',
        insight: {
          status: 'healthy',
          bucket_start: '2026-12-14T16:25:00Z',
          cache_rate: 0.9338,
          availability: 0.9916,
          ttft_p50_ms: 5000,
          output_tps_p50: 28.35,
        },
        metrics: { ttft: { sample_count: 12 } },
        health: { overall: 'healthy' },
      }],
    },
  }
  block = await statusOf()
  row = block?.items?.[0]
  ok(row?.group === 'promax' && row?.firstTokenMs === 5000 && row?.outputTps === 28.35,
    'yyds V3 matrix 的缓存率/首字/输出 TPS 能被统一适配', JSON.stringify(row))
  ok(Math.abs(Number(row?.cacheHitRate) - 93.38) < 0.01 && Math.abs(Number(row?.availability) - 99.16) < 0.01,
    'yyds 0-1 口径的缓存率/可用率换算成百分数', JSON.stringify(row))
  ok(row?.metricSource === 'usage_logs' && row?.firstTokenLabel === '首 Token P50' && row?.sampleCount === 12,
    'yyds 指标来源与样本数保留')
  matrixPayload = null
  monitorItems = null

  // 智能决策来源优先级：实测 > 探针 > 渠道状态 > 既往平均历史
  const channelMetric = {
    firstTokenMs: 3100,
    cacheHitRate: 91.15,
    availability: 98,
    firstTokenLabel: '首字 P50',
    metricSource: 'usage_logs',
    metricUpdatedAt: '2026-12-15T00:00:00Z',
    sampleCount: 8,
  }
  const score = {
    realTtftMs: 1200,
    realTtftSamples: 4,
    ttftMs: 2000,
    samples: 6,
    cacheHitRate: 0.5,
    availability: 0.9,
  }
  const stats = {
    recent: { ttftMs: 1500, cacheHitRate: 0.7, availability: 0.95, samples: 10 },
    history: { ttftMs: 4000, cacheHitRate: 0.4, availability: 0.8, samples: 50 },
  }
  const mReal = serverModule.__testResolveDecisionMetrics({ score, channel: channelMetric, stats })
  ok(mReal.ttft.source === 'real' && mReal.ttft.value === 1200, '首字：有实测用实测')
  ok(mReal.cache.source === 'real' && Math.abs(mReal.cache.value - 0.7) < 1e-9, '缓存：近期真实流量优先')
  ok(mReal.availability.source === 'real' && Math.abs(mReal.availability.value - 0.95) < 1e-9, '可用率：近期真实流量优先')

  const mProbe = serverModule.__testResolveDecisionMetrics({
    score: { ttftMs: 2000, samples: 6, cacheHitRate: 0.5, availability: 0.9 },
    channel: channelMetric,
    stats: null,
  })
  ok(mProbe.ttft.source === 'probe' && mProbe.ttft.value === 2000, '首字：无实测退回探针')
  ok(mProbe.cache.source === 'probe' && mProbe.cache.value === 0.5, '缓存：无实测退回探针')

  const mChannel = serverModule.__testResolveDecisionMetrics({ score: null, channel: channelMetric, stats: null })
  ok(mChannel.ttft.source === 'channel' && mChannel.ttft.value === 3100, '首字：无实测/探针退回渠道状态')
  ok(mChannel.cache.source === 'channel' && Math.abs(mChannel.cache.value - 0.9115) < 1e-9, '缓存：无实测/探针退回渠道状态')
  ok(mChannel.availability.source === 'channel' && Math.abs(mChannel.availability.value - 0.98) < 1e-9,
    '可用率：无实测/探针退回渠道状态')
  ok(mChannel.ttft.label === '首字 P50' && mChannel.ttft.sampleCount === 8, '渠道状态指标带出标签与样本数')

  const mHistory = serverModule.__testResolveDecisionMetrics({
    score: {},
    channel: null,
    stats: { recent: { ttftMs: null, cacheHitRate: null, availability: null, samples: 0 }, history: stats.history },
  })
  ok(mHistory.ttft.source === 'history' && mHistory.ttft.value === 4000, '首字：全部缺失才用既往平均历史')
  ok(mHistory.cache.source === 'history' && mHistory.cache.value === 0.4, '缓存：全部缺失才用既往平均历史')
  ok(mHistory.availability.source === 'history' && mHistory.availability.value === 0.8, '可用率：全部缺失才用既往平均历史')

  const app = await import('node:fs/promises').then((fs) => fs.readFile('web/app.js', 'utf8'))
  const i18n = await import('node:fs/promises').then((fs) => fs.readFile('web/i18n.js', 'utf8'))
  ok(app.includes('channelsAvailabilityFilter') && app.includes('ch-availability-filter'), '渠道状态页有可用率筛选')
  ok(/availability < 95/.test(app), '低可用率线明确为 95%')
  ok(app.indexOf('const allItems = filtered.flatMap') < app.indexOf('const lowCount = allItems.filter'),
    'lowCount 在 allItems 之后声明，避免 TDZ 崩溃')
  ok(app.includes('item.firstTokenMs') && app.includes('firstTokenLabel'), '渠道卡片按统一首字字段动态展示')
  ok(app.includes('metricSourceLabel') && app.includes('ensureDecisionChannelMetrics'),
    '智能决策页接入渠道状态兜底并标来源')
  ok(app.includes('metrics?.ttft') && app.includes('metrics?.cache') && app.includes('metrics?.availability'),
    '决策表格展示首字 / 缓存 / 可用率三层兜底结果')
  ok(i18n.includes("'渠道状态'") && i18n.includes("'历史平均'"), '新增来源文案有中英词典')

} finally {
  await new Promise((r) => server.close(r))
  site.close()
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
console.log(fails === 0 ? '\n全部通过 ✓' : `\n失败 ${fails} 项 ✗`)
process.exit(fails === 0 ? 0 : 1)
