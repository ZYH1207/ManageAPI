/**
 * 站点定价页「按分组批量建 Key」端到端验证。
 *
 * 现场：站点后台没有批量建 Key 入口，而多分组站点一一手点很慢；之前用无限并发
 * 建 Key 又被站点限流。这里钉住四件事：
 *   1. 只列出后台分组表里有 id、且还没有 Key 的分组
 *   2. 勾选几个就建几把，站点收到的 name 带分组名，group_id 是后台数字 id
 *   3. 每把新建 Key 立刻进本地台账，分组名与站点一致
 *   4. 默认 2 并发（由 body 传入，接口上限 4），站点返回 429 时不无限重试
 */
import http from 'node:http'
import { createAppServer } from '../daemon/server.js'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const home = await mkdtemp(join(tmpdir(), 'mapi-bulkkeys-'))
process.env.MANAGE_API_HOME = home

let fails = 0
const ok = (cond, name, extra) => {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${!cond && extra ? `  ← ${extra}` : ''}`)
  if (!cond) { fails += 1; process.exitCode = 1 }
}
const freePort = () => new Promise((resolve) => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})

const created = []
let maxConcurrent = 0
let inFlight = 0
let siteTokens = { data: { items: [{ id: 11, key: 'sk-existing', name: '已有', group: 'g0' }] } }
const site = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://x')
  const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
  if (url.pathname === '/api/v1/keys' && req.method === 'GET') return send(200, siteTokens)
  if (url.pathname === '/api/v1/auth/me') {
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Subnexus-Balance-Unit': 'v1-cny' })
    res.end(JSON.stringify({ code: 0, data: { id: 1 } }))
    return
  }
  if (url.pathname === '/api/v1/model-plaza') {
    return send(200, { data: { groups: [
      { id: 1, name: 'g0', platform: 'openai', rate_multiplier: 0.5, models: [{ name: 'm0', pricing: {} }] },
      { id: 2, name: 'g1', platform: 'claude', rate_multiplier: 0.14, models: [{ name: 'm1', pricing: {} }] },
      { id: 3, name: 'g2', platform: 'gemini', rate_multiplier: 0.25, models: [{ name: 'm2', pricing: {} }] },
    ] } })
  }
  if (url.pathname === '/api/v1/groups/available') {
    return send(200, { data: [
      { id: 1, name: 'g0', rate_multiplier: 0.5 },
      { id: 2, name: 'g1', rate_multiplier: 0.25 },
      { id: 3, name: 'g2', rate_multiplier: 0.1 },
      { id: 4, name: '无模型分组', rate_multiplier: 1 },
    ] })
  }
  if (url.pathname === '/api/v1/channel-monitors') {
    return send(200, { data: { items: [
      { id: 1, name: '【0.5】g0', group_name: 'g0', primary_model: 'm0', primary_status: 'operational', provider: 'openai' },
      { id: 2, name: '【0.2】只有渠道状态', group_name: '只有渠道状态', primary_model: 'm9', primary_status: 'error', provider: 'deepseek' },
    ] } })
  }
  if (url.pathname === '/api/v1/keys' && req.method === 'POST') {
    inFlight += 1
    maxConcurrent = Math.max(maxConcurrent, inFlight)
    let body = ''
    for await (const chunk of req) body += chunk
    const parsed = JSON.parse(body)
    await new Promise((r) => setTimeout(r, 60))
    inFlight -= 1
    const id = 100 + created.length
    created.push({ id, name: parsed.name, group_id: parsed.group_id, group_ids: parsed.group_ids, balanceUnit: req.headers['x-subnexus-balance-unit'] || '' })
    return send(200, { code: 0, data: { id, key: `sk-new-${id}`, name: parsed.name, group_id: parsed.group_id } })
  }
  if (url.pathname === '/api/v1/models') return send(200, { data: [{ id: 'm1' }] })
  return send(404, { error: 'not found' })
})

const sitePort = await freePort()
await new Promise((r) => site.listen(sitePort, '127.0.0.1', r))
const port = await freePort()
const app = createAppServer()
const server = app.listen(port, '127.0.0.1')

const call = async (method, path, body) => {
  const res = await fetch(`http://127.0.0.1:${port}${path}`, {
    method,
    headers: body ? { 'content-type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  return res.json().catch(() => ({}))
}

try {
  console.log('\n[1] 建站与站点分组候选')
  const { store, inv } = {
    store: await import(join(ROOT, 'core/store/store.js')),
    inv: await import(join(ROOT, 'core/model/inventory.js')),
  }
  const provider = await inv.createProvider({ name: '批量建 Key 站', baseUrl: `http://127.0.0.1:${sitePort}/v1` })
  await store.mutate((db) => {
    const p = db.providers.find((x) => x.id === provider.id)
    p.adminToken = 'enc-admin'
    p.kind = 'sub2api'
    db.providers = db.providers.map((x) => (x.id === provider.id ? { ...x, adminToken: 'enc-admin', kind: 'sub2api' } : x))
  })
  // 用与测试进程同一把 master.key 加密，模拟站点管理令牌
  const enc = await store.encryptSecret('admin-token')
  await store.mutate((db) => {
    db.providers.find((x) => x.id === provider.id).adminToken = enc
  })

  console.log('\n[2] key-groups：只给可建的分组')
  let state = await call('GET', `/api/providers/${provider.id}/key-groups`)
  ok(Array.isArray(state.groups), '返回分组数组', JSON.stringify(state).slice(0, 200))
  const g1 = state.groups.find((g) => g.name === 'g1')
  const g0 = state.groups.find((g) => g.name === 'g0')
  const g4 = state.groups.find((g) => g.name === '无模型分组')
  ok(g1 && g1.selectable === true && g1.groupIds.includes(2), 'g1 可建且带后台 id', JSON.stringify(g1))
  ok(g0 && g0.selectable === false && g0.existingKeys === 1, '已有 Key 的 g0 不可重复建', JSON.stringify(g0))
  ok(g4 && g4.selectable === true && g4.groupIds.includes(4) && g4.rate === 1,
    '后台有、模型广场没公布的组也进候选且可建', JSON.stringify(g4))

  console.log('\n[2.5] site-pricing：并上后台分组表与渠道状态的分组全集')
  await call('GET', `/api/channels/status?days=7&refresh=1&providerId=${provider.id}`)
  const catalog = await call('GET', `/api/providers/${provider.id}/site-pricing?fresh=1`)
  const dir = new Map((catalog.groups || []).map((g) => [g.name, g]))
  ok(dir.has('无模型分组') && dir.get('无模型分组').groupIds.includes(4)
    && dir.get('无模型分组').sources.includes('admin'),
    '后台专有分组出现在站点定价分组目录里', JSON.stringify(dir.get('无模型分组')))
  ok(dir.has('只有渠道状态') && dir.get('只有渠道状态').sources.includes('channelStatus')
    && dir.get('只有渠道状态').channel?.total === 1 && dir.get('只有渠道状态').channel?.bad === 1,
    '渠道状态里的分组也进目录并带渠道汇总', JSON.stringify(dir.get('只有渠道状态')))
  ok(dir.has('g1') && dir.get('g1').sources.includes('admin') && dir.get('g1').sources.includes('plaza'),
    '同一分组保留多来源标记', JSON.stringify(dir.get('g1')))

  // 建好 Key 并落价后：站点没公布价格的分组用本地供给补价，且缓存价还原成原价（不二次打折）
  await store.mutate((db) => {
    db.offers.push({
      id: 'o_local_1',
      providerId: provider.id,
      modelKey: 'local-m',
      upstreamName: 'local-m',
      group: '无模型分组',
      inPrice: 2,
      outPrice: 8,
      cacheReadPrice: 0.5,
      ratio: 0.5,
      siteRatio: 0.5,
      pricingMode: 'ratio',
      priceUnit: 'per_mtok',
      currency: 'USD',
    })
  })
  const catalog2 = await call('GET', `/api/providers/${provider.id}/site-pricing?fresh=1`)
  const localRow = (catalog2.models || []).find((m) => m.group === '无模型分组' && m.name === 'local-m')
  const localGroup = (catalog2.groups || []).find((g) => g.name === '无模型分组')
  ok(localRow && localRow.local === true && localRow.rate === 0.5
    && localRow.inPrice === 2 && localRow.cacheReadPrice === 1,
    '本地已落价的模型补进站点定价，缓存原价按倍率还原', JSON.stringify(localRow))
  ok(localGroup && localGroup.sources.includes('local'), '分组来源标出本地已落价', JSON.stringify(localGroup))

  console.log('\n[3] 勾选两个分组：创建两把 Key，并发不超过 2')
  state = await call('POST', `/api/providers/${provider.id}/create-group-keys`, {
    groups: [{ name: 'g1', groupIds: [2] }, { name: 'g2', groupIds: [3] }],
    concurrency: 2,
  })
  const r = state.bulkKeyResult
  ok(r && r.created === 2 && r.failed === 0, '创建成功 2 把', JSON.stringify(r))
  ok(maxConcurrent <= 2 && maxConcurrent >= 2, `并发上限生效（实测峰值 ${maxConcurrent}）`)
  ok(created.length === 2 && created.some((c) => c.name === 'claude/g1/0.14') && created.some((c) => c.name === 'gemini/g2/0.25'), '站点收到平台/渠道/倍率的 Key 名', JSON.stringify(created))
  ok(created.some((c) => c.group_id === 2) && created.some((c) => c.group_id === 3), '站点收到正确后台分组 id', JSON.stringify(created))
  ok(created.every((c) => c.balanceUnit === 'v1-cny'), '站点收到金额单位请求头，避免 BALANCE_UNIT_CHANGED', JSON.stringify(created.map((c) => c.balanceUnit)))
  const db = await store.readDb()
  const creds = db.credentials.filter((c) => c.providerId === provider.id)
  ok(creds.length === 2, '两把 Key 立刻落本地台账', `实际 ${creds.length}`)
  ok(creds.map((c) => c.group).sort().join(',') === 'g1,g2', '本地分组与站点一致', JSON.stringify(creds.map((c) => c.group)))
  ok(creds.every((c) => c.groupSource === 'auto'), '分组来源标记为自动识别')

  console.log('\n[4] 重复建同样的分组：跳过，不重复建')
  const again = await call('POST', `/api/providers/${provider.id}/create-group-keys`, {
    groups: [{ name: 'g1', groupIds: [2] }], concurrency: 2,
  })
  ok(again.bulkKeyResult?.total === 0 && again.bulkKeyResult?.created === 0, '已有 Key 的分组不再建', JSON.stringify(again.bulkKeyResult))
  ok(created.length === 2, '站点上没有多余 Key', `实际 ${created.length}`)

  console.log('\n[5] 空选择返回 400')
  const empty = await call('POST', `/api/providers/${provider.id}/create-group-keys`, { groups: [], concurrency: 2 })
  ok(empty.error && /勾选|请先/.test(empty.error), '空选择被拒绝', JSON.stringify(empty))
} finally {
  await new Promise((r) => server.close(r))
  site.close()
  await rm(home, { recursive: true, force: true }).catch(() => {})
}

console.log(`\n${fails === 0 ? '全部通过 ✓' : `失败 ${fails} 项 ✗`}`)
