/**
 * 监控倍率变动 → 站内价格自动同步 自检。
 *
 * 场景：站点在后台把分组倍率改了，监控采集发现 rate 0.5 → 0.8。
 * 期望：
 *   1. 跟随站点的供给（ratioSource === 'site'、倍率模式）ratio/siteRatio 立刻变 0.8，
 *      缓存读价按新旧倍率等比缩放（库内口径 = 站点原价 × 倍率）；
 *   2. 用户手改的倍率（ratioSource === 'custom'）一个字都不动；
 *   3. 手选分组的 Key（credential.groupSource === 'manual'）名下的供给不动；
 *   4. 手填价格模式（pricingMode === 'manual'）不动；
 *   5. 改价记进 priceChanges（source: 'monitor'），重复采集不重复记；
 *   6. 监控页「最近倍率变动」那一行带 priceSynced，提示已同步多少条价格。
 *
 * 用法：node test/check-monitor-price-sync.mjs
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const HOME = await mkdtemp(join(tmpdir(), 'mapi-monitor-price-'))
process.env.MANAGE_API_HOME = HOME

const APP_PORT = 4423
const UP_PORT = 5411

let failed = 0
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed += 1
    console.error(`  ✗ ${msg}${extra ? ` —— ${extra}` : ''}`)
  }
}

const GM1 = '[GM1]倍率同步组'
const GM2 = '[GM2]自定义倍率组'
const GM3 = '[GM3]手选分组'
const GM4 = '[GM4]手填价格组'

const site = { gm1Rate: 0.5, gm2Rate: 0.5, gm3Rate: 0.2, gm4Rate: 0.2 }

const model = (name, { inPrice, outPrice, cacheRead }) => ({
  name,
  platform: 'openai',
  pricing: {
    billing_mode: 'token',
    input_price: inPrice,
    output_price: outPrice,
    cache_write_price: null,
    cache_read_price: cacheRead,
    image_input_price: null,
    image_output_price: null,
    per_request_price: null,
    intervals: [],
  },
})

const groupModels = () => [
  model('sync-model-a', { inPrice: 2e-6, outPrice: 8e-6, cacheRead: 5e-7 }),
  model('sync-model-b', { inPrice: 1e-6, outPrice: 4e-6, cacheRead: 2e-7 }),
]

function channelsPayload() {
  const platform = (group, rate) => ({
    platform: 'openai',
    groups: [{ id: 1, name: group, platform: 'openai', rate_multiplier: rate }],
    supported_models: groupModels(),
  })
  return {
    data: [
      { name: 'ch-1', platforms: [platform(GM1, site.gm1Rate)] },
      { name: 'ch-2', platforms: [platform(GM2, site.gm2Rate)] },
      { name: 'ch-3', platforms: [platform(GM3, site.gm3Rate)] },
      { name: 'ch-4', platforms: [platform(GM4, site.gm4Rate)] },
    ],
  }
}

const upstream = createServer((req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  const send = (status, body) => {
    res.writeHead(status, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify(body))
  }
  if (url.pathname === '/api/v1/channels/available') return send(200, channelsPayload())
  if (url.pathname === '/v1/models') {
    return send(200, { data: groupModels().map((m) => ({ id: m.name })) })
  }
  return send(404, { error: 'not found' })
})
await new Promise((r) => upstream.listen(UP_PORT, '127.0.0.1', r))

const app = spawn(process.execPath, ['daemon/index.js', '--port', String(APP_PORT)], {
  env: { ...process.env, MANAGE_API_HOME: HOME },
  stdio: 'ignore',
})
const base = `http://127.0.0.1:${APP_PORT}`

async function call(method, path, body) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(data)}`)
  return data
}

async function waitReady() {
  for (let i = 0; i < 80; i += 1) {
    try {
      const res = await fetch(`${base}/api/health`)
      if (res.ok) return
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error('服务没起来')
}

try {
  await waitReady()

  // ---------------------------------------------------------------- 建站与 Key
  let state = await call('POST', '/api/providers', {
    name: '倍率同步验证站',
    baseUrl: `http://127.0.0.1:${UP_PORT}/v1`,
  })
  const providerId = state.providers[0].id
  await call('PATCH', `/api/providers/${providerId}`, { adminToken: 'admin-sync-test' })

  const makeKey = async (label, secret, group, groupSource) => {
    const next = await call('POST', '/api/credentials', { providerId, label, secret, group, groupSource })
    const cred = next.credentials.find((c) => c.providerId === providerId && c.label === label)
    if (groupSource === 'manual') {
      await call('PATCH', `/api/credentials/${cred.id}`, { group, groupSource: 'manual' })
    }
    return cred
  }
  const key1 = await makeKey('GM1', 'sk-gm1-sync', GM1, 'auto')
  const key2 = await makeKey('GM2', 'sk-gm2-sync', GM2, 'auto')
  const key3 = await makeKey('GM3', 'sk-gm3-sync', GM3, 'manual')
  const key4 = await makeKey('GM4', 'sk-gm4-sync', GM4, 'auto')
  ok(Boolean(key1 && key2 && key3 && key4), '四把 Key 都建好了')

  // 每把 Key 按自己的分组落价（会走 apply-group → applySitePricing）
  for (const [cred, group] of [[key1, GM1], [key2, GM2], [key3, GM3], [key4, GM4]]) {
    const res = await call('POST', `/api/providers/${providerId}/apply-group`, {
      group,
      credentialId: cred.id,
    })
    ok(res.groupResult?.updated === 2, `${group} 落价 2 条（实际 ${res.groupResult?.updated}）`)
  }

  // GM2 改成自定义倍率；GM4 改成手填价格模式
  state = await call('POST', `/api/providers/${providerId}/group-ratio`, { group: GM2, ratio: 0.3 })
  const gm2Offers = state.offers.filter((o) => o.providerId === providerId && o.group === GM2)
  ok(gm2Offers.every((o) => o.ratioSource === 'custom' && o.ratio === 0.3), 'GM2 已改成自定义倍率 0.3')
  // 整组切成手填价格模式（两条都要切，否则剩下那条仍会跟随站点倍率）
  for (const offer of state.offers.filter((o) => o.providerId === providerId && o.group === GM4)) {
    state = await call('PATCH', `/api/offers/${offer.id}`, {
      pricingMode: 'manual',
      inPrice: 1.5,
      outPrice: 6,
      ratio: null,
    })
  }
  ok(
    state.offers
      .filter((o) => o.providerId === providerId && o.group === GM4)
      .every((o) => o.pricingMode === 'manual'),
    'GM4 已切成手填价格模式',
  )

  const offersOf = async (group) =>
    (await call('GET', '/api/state')).offers.filter((o) => o.providerId === providerId && o.group === group)

  // ---------------------------------------------------------------- 第一轮：基线
  console.log('\n[1] 第一轮采集：只记基线，不动价格')
  const first = await call('POST', '/api/monitor/collect', {})
  ok(first.results[0].priceSynced === 0, `首轮不同步价格（实际 ${first.results[0].priceSynced}）`)
  ok(first.changes.length === 0, '首轮不报倍率变动')
  const gm1Before = await offersOf(GM1)
  ok(gm1Before.every((o) => o.ratio === 0.5 && o.siteRatio === 0.5), 'GM1 供给仍是站点值 0.5')
  // sync-model-a 缓存原价 0.5 → 0.5 × 0.5 = 0.25；sync-model-b 缓存原价 0.2 → 0.1
  const cacheBefore = Object.fromEntries(gm1Before.map((o) => [o.upstreamName, o.cacheReadPrice]))
  ok(cacheBefore['sync-model-a'] === 0.25 && cacheBefore['sync-model-b'] === 0.1, `GM1 缓存读价 = 原价 × 0.5（实际 ${JSON.stringify(cacheBefore)}）`)

  // ---------------------------------------------------------------- 第二轮：改倍率
  console.log('\n[2] 站点改倍率：GM1 0.5 → 0.8，GM2 0.5 → 0.8，GM3 0.2 → 0.4，GM4 0.2 → 0.4')
  site.gm1Rate = 0.8
  site.gm2Rate = 0.8
  site.gm3Rate = 0.4
  site.gm4Rate = 0.4
  const second = await call('POST', '/api/monitor/collect', {})
  ok(second.changes.length === 4, `记下 4 条分组倍率变动（实际 ${second.changes.length}）`)

  const gm1After = await offersOf(GM1)
  ok(gm1After.every((o) => o.ratio === 0.8 && o.siteRatio === 0.8), 'GM1 供给倍率同步到 0.8')
  ok(gm1After.every((o) => o.ratioSource === 'site'), 'GM1 仍是跟随站点')
  const cacheAfter = Object.fromEntries(gm1After.map((o) => [o.upstreamName, o.cacheReadPrice]))
  ok(
    cacheAfter['sync-model-a'] === 0.4 && cacheAfter['sync-model-b'] === 0.16,
    `GM1 缓存读价等比缩放 0.25→0.4、0.1→0.16（实际 ${JSON.stringify(cacheAfter)}）`,
  )
  ok(gm1After.every((o) => o.inPrice === 2 || o.inPrice === 1), 'GM1 原价（inPrice）保持不变')

  const gm2After = await offersOf(GM2)
  ok(gm2After.every((o) => o.ratio === 0.3 && o.ratioSource === 'custom'), 'GM2 自定义倍率 0.3 没被覆盖')
  ok(gm2After.every((o) => o.siteRatio === 0.5), 'GM2 站点原始倍率保持 0.5（等用户点恢复）')

  const gm3After = await offersOf(GM3)
  ok(gm3After.every((o) => o.ratio === 0.2), 'GM3 手选分组的 Key 名下供给不动（仍是 0.2）')

  const gm4After = await offersOf(GM4)
  ok(gm4After.every((o) => o.pricingMode === 'manual' && o.inPrice === 1.5 && o.outPrice === 6), 'GM4 手填价格模式不动')

  ok(second.results[0].priceSynced === 2, `本轮同步 2 条供给价格（实际 ${second.results[0].priceSynced}）`)
  const gm1Change = second.changes.find((c) => c.key === GM1)
  ok(gm1Change?.priceSynced === 2, `GM1 的倍率变动行标了已同步 2 条价格（实际 ${gm1Change?.priceSynced}）`)

  // ---------------------------------------------------------------- 改价记录
  console.log('\n[3] 改价记录：只记 GM1 的两条，source = monitor')
  const pc = await call('GET', `/api/price-changes?providerId=${providerId}&days=30&limit=100`)
  const rows = pc.changes || []
  ok(rows.length === 2, `改价记录 2 条（实际 ${rows.length}）`)
  ok(rows.every((r) => r.field === 'ratio' && r.from === 0.5 && r.to === 0.8), '记录字段 ratio 0.5 → 0.8')
  ok(rows.every((r) => r.source === 'monitor'), '来源标成 monitor')
  ok(rows.every((r) => r.group === GM1), '记录只属于 GM1')

  // ---------------------------------------------------------------- 幂等
  console.log('\n[4] 再采一轮：倍率没变，不再写改价记录')
  const third = await call('POST', '/api/monitor/collect', {})
  ok(third.results[0].priceSynced === 0, '没有新的价格同步')
  const pc2 = await call('GET', `/api/price-changes?providerId=${providerId}&days=30&limit=100`)
  ok((pc2.changes || []).length === 2, '改价记录仍是 2 条')

  // ---------------------------------------------------------------- 单条手改倍率 → custom
  console.log('\n[5] 单条手改倍率：改成非站点值 → custom，自动同步不再覆盖')
  const one = gm1After[0]
  state = await call('PATCH', `/api/offers/${one.id}`, { ratio: 0.6 })
  ok(state.offers.find((o) => o.id === one.id).ratioSource === 'custom', '单条改成 0.6 → ratioSource = custom')
  site.gm1Rate = 1.0
  const fourth = await call('POST', '/api/monitor/collect', {})
  const gm1Final = await offersOf(GM1)
  const edited = gm1Final.find((o) => o.id === one.id)
  const untouched = gm1Final.find((o) => o.id !== one.id)
  ok(edited.ratio === 0.6 && edited.ratioSource === 'custom', '手改那条保持 0.6 / custom')
  ok(untouched.ratio === 1.0 && untouched.siteRatio === 1.0, '同组另一条跟随站点到 1.0')
  ok(fourth.results[0].priceSynced === 1, `只同步 1 条（实际 ${fourth.results[0].priceSynced}）`)
} catch (error) {
  failed += 1
  console.error('  ✗ 测试异常：', error?.stack || error)
} finally {
  app.kill()
  upstream.close()
  await new Promise((r) => setTimeout(r, 200))
  const target = await realpath(HOME).catch(() => HOME)
  const tempRoot = await realpath(tmpdir()).catch(() => tmpdir())
  if (!target.startsWith(tempRoot)) throw new Error('Unexpected cleanup path')
  await rm(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }).catch(() => {})
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
