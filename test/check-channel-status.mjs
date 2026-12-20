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
  const routerModule = await import(join(ROOT, 'core/gateway/router.js'))
  const ladderModule = await import(join(ROOT, 'core/gateway/fallback-ladder.js'))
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

  // 渠道状态按模型归因：同组里 Hydrogen 报错不能把 Neo 也标成不可用
  monitorItems = [{
    ...item,
    id: 15,
    name: '[专属] Gemini 3.8F 4H高智',
    group_name: 'g-gemini',
    primary_model: 'gemini-4-hydrogen',
    extra_models: ['gemini-4-neon'],
    primary_status: 'error',
    timeline: [
      { status: 'operational', checked_at: '2026-12-17T21:00:00Z' },
      { status: 'operational', checked_at: '2026-12-18T00:00:00Z' },
      { status: 'failed', checked_at: '2026-12-18T00:01:00Z' },
      { status: 'operational', checked_at: '2026-12-18T00:02:00Z' },
    ],
  }]
  const mixedBlock = await statusOf()
  ok(Math.abs(Number(mixedBlock?.items?.[0]?.availability1h) - 66.67) < 0.01,
    '1 小时可用率由时间线现算，并排除 1 小时之前的旧点（2 正常 / 1 异常 = 66.67%）',
    JSON.stringify({ availability1h: mixedBlock?.items?.[0]?.availability1h }))
  const hydrogen = serverModule.__testChannelStatusForOffer?.({
    providerId: provider.id,
    group: 'g-other',
    upstreamName: 'gemini-4-hydrogen',
    modelKey: 'gemini-4-hydrogen',
  })
  ok(hydrogen?.status === 'error' && hydrogen?.match === 'model' && hydrogen?.group === 'g-gemini',
    '渠道状态只归因到 primary_model 匹配的模型', JSON.stringify(hydrogen))
  ok(hydrogen?.timeline?.ok === 2 && hydrogen?.timeline?.bad === 1 && hydrogen?.timeline?.mixed === true,
    '渠道时间线统计正常/异常次数，供悬浮提示说明间歇失败', JSON.stringify(hydrogen?.timeline))
  ok(Math.abs(Number(hydrogen?.availability1h) - 66.67) < 0.01,
    '模型上的渠道状态带出近 1 小时可用率', JSON.stringify({ availability1h: hydrogen?.availability1h }))
  ok(hydrogen?.latencyMs === 1200 && hydrogen?.firstTokenMs === null,
    '模型上的渠道状态带出渠道延迟；没有首字字段时保持 null，不把 null 变成 0ms',
    JSON.stringify({ latencyMs: hydrogen?.latencyMs, firstTokenMs: hydrogen?.firstTokenMs }))
  const neon = serverModule.__testChannelStatusForOffer?.({
    providerId: provider.id,
    group: 'g-gemini',
    upstreamName: 'gemini-4-neon',
    modelKey: 'gemini-4-neon',
  })
  ok(neon === null,
    '同分组其它模型（即使出现在 extra_models）不继承 primary_model 的错误状态，避免把可用的 Neo 标成不可用')
  ok(serverModule.__testLookupChannelMetric?.(provider.id, 'g-gemini', ['gemini-4-neon']) === null,
    '渠道指标同样不按分组套给同组其它模型')
  ok(serverModule.__testLookupChannelMetric?.(provider.id, 'g-gemini', ['gemini-4-hydrogen'])?.id === 15,
    '渠道指标按模型命中对应记录')
  const channelFailure = serverModule.__testChannelAdmissionFailure?.(hydrogen)
  ok(channelFailure?.kind === 'channel' && /gemini-4-hydrogen/.test(channelFailure.text),
    '主模型匹配且渠道报错 → 准入失败文案', JSON.stringify(channelFailure))
  ok(serverModule.__testChannelAdmissionFailure?.({ ...hydrogen, status: 'degraded' }) === null,
    '渠道降级（只是速度慢）不算准入失败')
  ok(serverModule.__testChannelAdmissionFailure?.({ ...hydrogen, match: 'group' }) === null,
    '分组级渠道记录不阻断准入')
  const assignments = serverModule.__testChannelStatusAssignments?.([
    { id: 'o_h2', providerId: provider.id, group: 'g-gemini', upstreamName: 'gemini-4-hydrogen', modelKey: 'gemini-4-hydrogen' },
    { id: 'o_n2', providerId: provider.id, group: 'g-gemini', upstreamName: 'gemini-4-neon', modelKey: 'gemini-4-neon' },
    { id: 'o_o2', providerId: provider.id, group: 'other-group', upstreamName: 'gemini-4-neon', modelKey: 'gemini-4-neon' },
  ])
  ok(assignments?.get('o_h2')?.channelStatus?.status === 'error' && !assignments?.get('o_h2')?.channelSiblingStatus,
    '主模型自己拿渠道错误状态，不重复挂同组提示')
  const siblingAssign = assignments?.get('o_n2')
  ok(siblingAssign?.channelStatus === null && siblingAssign?.channelSiblingStatus?.sibling === true
    && siblingAssign?.channelSiblingStatus?.model === 'gemini-4-hydrogen',
    '同分组其他模型没有单独渠道记录时挂「可能不可用」提示（非错误状态、不触发准入失败）',
    JSON.stringify(siblingAssign))
  ok(siblingAssign?.channelSiblingStatus?.status === 'possible-unavailable'
    && siblingAssign?.channelSiblingStatus?.primaryStatus === 'error',
    '主模型报错 → 同组其它模型标 possible-unavailable', JSON.stringify(siblingAssign))
  ok(assignments?.get('o_o2')?.channelSiblingStatus === null,
    '不同分组的模型不继承同组主模型报错提示')

  // 主模型降级 → 同组其它模型也应标「可能降级」，与主模型不可用时标「可能不可用」同一套逻辑
  monitorItems = [{ ...monitorItems[0], primary_status: 'degraded' }]
  await statusOf()
  const degradedAssign = serverModule.__testChannelStatusAssignments?.([
    { id: 'o_h2', providerId: provider.id, group: 'g-gemini', upstreamName: 'gemini-4-hydrogen', modelKey: 'gemini-4-hydrogen' },
    { id: 'o_n2', providerId: provider.id, group: 'g-gemini', upstreamName: 'gemini-4-neon', modelKey: 'gemini-4-neon' },
  ])
  const degradedSibling = degradedAssign?.get('o_n2')
  ok(degradedAssign?.get('o_h2')?.channelStatus?.status === 'degraded'
    && !degradedAssign?.get('o_h2')?.channelSiblingStatus,
    '主模型自己拿渠道降级状态，不重复挂同组提示')
  ok(degradedSibling?.channelSiblingStatus?.status === 'possible-degraded'
    && degradedSibling?.channelSiblingStatus?.primaryStatus === 'degraded',
    '主模型降级 → 同组其它模型标 possible-degraded（与不可用逻辑统一）', JSON.stringify(degradedSibling))
  monitorItems = null
  const channelAdmission = routerModule.admissionOf({
    channelUnavailable: true,
    channelFailureText: channelFailure?.text || '渠道状态不可用',
  })
  ok(channelAdmission.ok === false && channelAdmission.kind === 'channel',
    'admissionOf 把渠道不可用判为准入失败', JSON.stringify(channelAdmission))
  ok(routerModule.admissionOfScore?.({
    status: 'healthy',
    availability: 1,
    samples: 5,
    channelUnavailable: true,
    channelFailureText: channelFailure?.text || '',
  })?.kind === 'channel', 'admissionOfScore（调度器口径）同样识别渠道不可用')
  ok(routerModule.admissionTags?.({ channelUnavailable: true })?.includes('channel-unavailable'),
    'admissionTags 输出渠道不可用标签')
  const channelLadder = ladderModule.tierOf?.({
    channelUnavailable: true,
    channelFailureText: channelFailure?.text || '',
    admission: channelAdmission,
  })
  ok(channelLadder?.hard === true, '兜底阶梯把渠道不可用归为 hard fail，不进兜底链',
    JSON.stringify(channelLadder))

  // 只有渠道记录本身没有 primaryModel（V3 matrix 这类平台×分组汇总）时才按分组兜底
  monitorItems = [{
    ...item,
    id: 16,
    name: '[V3] 分组级监控',
    group_name: 'group-level',
    primary_model: '',
    primary_status: 'degraded',
    timeline: [],
  }]
  await statusOf()
  const groupLevel = serverModule.__testChannelStatusForOffer?.({
    providerId: provider.id,
    group: 'group-level',
    upstreamName: 'any-model',
    modelKey: 'any-model',
  })
  ok(groupLevel?.status === 'degraded' && groupLevel?.match === 'group',
    '无 primary_model 的分组级渠道记录按分组匹配并标明 match=group', JSON.stringify(groupLevel))
  ok(serverModule.__testLookupChannelMetric?.(provider.id, 'group-level', ['any-model'])?.id === 16,
    '渠道指标对无 primary_model 的分组级记录仍按分组匹配')
  const groupOther = serverModule.__testChannelStatusForOffer?.({
    providerId: provider.id,
    group: 'other-group',
    upstreamName: 'any-model',
    modelKey: 'any-model',
  })
  ok(groupOther === null, '分组级渠道记录不会套到其它分组')

  // 手动 refresh=1 绕过节流缓存；后台刷新函数直接更新内存快照
  monitorItems = [{ ...item, id: 21, primary_status: 'operational' }]
  serverModule.__testResetChannelStatusCache()
  const first = await call('/api/channels/status?days=7')
  const firstBlock = first.providers?.find((p) => p.providerId === provider.id)
  ok(firstBlock?.items?.[0]?.status === 'operational' && Boolean(firstBlock?.fetchedAt) && Boolean(first?.at),
    '状态接口带上服务端抓取时间，页面可显示真实更新时间', JSON.stringify({ at: first?.at, fetchedAt: firstBlock?.fetchedAt }))
  monitorItems = [{ ...item, id: 21, primary_status: 'error' }]
  const cached = await call('/api/channels/status?days=7')
  ok(cached.providers?.find((p) => p.providerId === provider.id)?.items?.[0]?.status === 'operational',
    '20 秒内重复请求直接返回缓存，不重复打站点')
  const forced = await call('/api/channels/status?days=7&refresh=1')
  ok(forced.providers?.find((p) => p.providerId === provider.id)?.items?.[0]?.status === 'error',
    '手动刷新带 refresh=1 强制拿最新状态')
  monitorItems = [{ ...item, id: 21, primary_status: 'degraded' }]
  await serverModule.refreshChannelStatusSnapshot({ days: 7, logger: { warn() {} } })
  const afterPoll = await call('/api/channels/status?days=7')
  ok(afterPoll.providers?.find((p) => p.providerId === provider.id)?.items?.[0]?.status === 'degraded',
    '后台定时刷新函数更新缓存与指标内存表，页面随后拿到新状态')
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
  const mChannel1h = serverModule.__testResolveDecisionMetrics({
    score: null,
    channel: { ...channelMetric, availability1h: 80 },
    stats: null,
  })
  ok(mChannel1h.availability.source === 'channel' && Math.abs(mChannel1h.availability.value - 0.8) < 1e-9
    && mChannel1h.availability.window === '1h',
    '可用率的渠道状态兜底优先用近 1 小时值，并标明窗口', JSON.stringify(mChannel1h.availability))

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
  const serverSource = await import('node:fs/promises').then((fs) => fs.readFile('daemon/server.js', 'utf8'))
  const routerSource = await import('node:fs/promises').then((fs) => fs.readFile('core/gateway/router.js', 'utf8'))
  const ladderSource = await import('node:fs/promises').then((fs) => fs.readFile('core/gateway/fallback-ladder.js', 'utf8'))
  const cssSource = await import('node:fs/promises').then((fs) => fs.readFile('web/style.css', 'utf8'))
  ok(app.includes('channelsAvailabilityFilter') && app.includes('ch-availability-filter'), '渠道状态页有可用率筛选')
  ok(/availability < 95/.test(app), '低可用率线明确为 95%')
  ok(app.indexOf('const allItems = filtered.flatMap') < app.indexOf('const lowCount = allItems.filter'),
    'lowCount 在 allItems 之后声明，避免 TDZ 崩溃')
  ok(app.includes('item.firstTokenMs') && app.includes('firstTokenLabel'), '渠道卡片按统一首字字段动态展示')
  ok(app.includes('scheduleChannelsAutoRefresh') && app.includes('&refresh=1'),
    '渠道状态页每 15 秒静默轮询，手动刷新带 refresh=1 强制绕过服务端缓存')
  ok(serverSource.includes('startChannelStatusPoller') && app.includes('每 30 秒自动更新'),
    'daemon 后台每 30 秒刷新渠道状态，页面显示自动更新说明')
  ok(serverSource.includes('pending: true') && app.includes('if (p.pending)'),
    '首次请求最多等 2.5 秒，慢站回 pending 占位由后台继续拉，避免整页卡住')
  ok(serverSource.includes('channelStatusCache.set(cacheKey, { at: Date.now(), data })'),
    '失败结果也写入 TTL 缓存，慢站/401 不会每次页面请求重新等超时')
  ok(i18n.includes("'每 30 秒自动更新'") && i18n.includes("'渠道分组'") && i18n.includes("'探测模型'"),
    '渠道状态自动更新、渠道分组与探测模型文案有中英词典')
  ok(app.includes('availability1h') && app.includes('可用率 · 1 小时') && app.includes('channelAvailabilityOf'),
    '渠道状态页与徽章优先显示近 1 小时可用率')
  ok(app.includes('PROBE_RECENT_MS = 60 * 60 * 1000') && app.includes('function probeIsFresh')
    && app.includes('function probeRowMetrics') && app.includes('channelProbeDetailHtml'),
    '探针页接入渠道优先指标与 1 小时探针窗口')
  const probeFn = app.slice(app.indexOf('function probeRowMetrics'), app.indexOf('function channelProbeDetailHtml'))
  ok(probeFn.indexOf('if (realTtft !== null)') > -1
    && probeFn.indexOf('if (realTtft !== null)') < probeFn.indexOf('if (probeTtft !== null)')
    && probeFn.indexOf('if (probeTtft !== null)') < probeFn.indexOf('if (chLatency !== null)'),
    '探针页指标优先级：真实实测 > 探针 > 渠道状态（实测覆盖探针，探针覆盖渠道）')
  ok(probeFn.indexOf('if (probeAvail !== null)') < probeFn.indexOf('if (chAvail !== null)'),
    '可用率列同样是探针/流量优先，渠道可用率只在没有探针/流量时兜底')
  ok(app.includes('probeMetrics.availability') && app.includes('probeMetrics.ttft') && app.includes('probeMetrics.evidenceNote'),
    '探针表可用率、TTFT、最近证据列按新优先级渲染')
  ok(probeFn.includes('const probeTtft = probeFresh ? probeTtftRaw : null')
    && probeFn.includes('const probeAvail = probeFresh ? probeAvailRaw : null')
    && app.includes("probeMetrics.probeFresh ? pctCell(score?.fingerprintRate) : '—'")
    && app.includes('探针证据已过期（超过 1 小时），数值已隐藏'),
    '超过 1 小时的探针数据（可用率/指纹/截断/计费/TTFT）不再显示')
  ok(app.includes("'channel-unavailable'") && serverSource.includes('channelUnavailable')
    && routerSource.includes('channelUnavailable') && ladderSource.includes('channelUnavailable'),
    '渠道不可用已接入评分标记、准入、兜底阶梯与页面标签')
  ok(app.includes('channelSiblingBadge') && app.includes('channelSiblingDetailHtml')
    && app.includes('siblingBadgeHtml') && app.includes('可能不可用') && i18n.includes("'可能不可用'")
    && app.includes('可能降级') && i18n.includes("'可能降级'"),
    '同分组主模型报错/降级时其他模型分别显示「可能不可用」/「可能降级」（探针页 + 决策页），且不阻断')
  const badgeFn = app.slice(app.indexOf('function channelStatusBadge'), app.indexOf('function channelSiblingDegraded'))
  const sibFn = app.slice(app.indexOf('function channelSiblingBadge'), app.indexOf('function channelSiblingDetailHtml'))
  ok(!badgeFn.includes('probe-channel-src') && !sibFn.includes('probe-channel-src')
    && !sibFn.includes("t('渠道')"),
    '徽章不再带「· 渠道」后缀，来源写进悬浮说明')
  ok(badgeFn.includes('from-channel') && badgeFn.includes("icon('signal')")
    && sibFn.includes('from-channel') && sibFn.includes("icon('signal')")
    && cssSource.includes('.badge.from-channel svg'),
    '渠道来源徽章用信号图标区分，颜色只表示严重度')
  ok(routerSource.includes('channelSiblingStatus: score?.channelSiblingStatus') && serverSource.includes("channelSiblingStatus = {"),
    '评分/决策候选传递同组提示字段，不参与 admission')
  ok(i18n.includes("'渠道不可用'"), '渠道不可用标签有中英词典')
  ok(cssSource.includes('.badge.ok { background: var(--accent-soft); color: var(--accent); }')
    && cssSource.includes('.badge.warn { background: var(--warn-soft); color: var(--warn); }')
    && cssSource.includes('.badge.danger { background: var(--danger-soft); color: var(--danger); }')
    && cssSource.includes('.badge.possible') && cssSource.includes('.ch-status.ok'),
    '状态徽章恢复 dd0efa5 之前的浅底配色（无描边），可能不可用保留橙色档')
  ok(!cssSource.includes('.probe-table td:nth-child(2) .badge.ok::before')
    && !cssSource.includes('.dec-table td[data-col="status"] .badge.possible::before'),
    '状态列不再加前置色点（按钮式观感已还原）')
  ok(app.includes("slow: { label: '慢速', cls: 'danger' }") && app.includes('from-channel possible'),
    '慢速恢复红色档，可能不可用仍是橙色档；渠道来源带信号图标类')
  ok(i18n.includes("'可用率 · 1 小时'") && serverSource.includes('channelTimelineStats'),
    '近 1 小时可用率计算与文案已接入')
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
