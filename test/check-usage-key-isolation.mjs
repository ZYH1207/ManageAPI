/**
 * 账单 api_key_id 白名单「只学自家」验证（端到端，mock 站点 + 临时数据目录）。
 *
 * 现场：同一站点账号还有别的客户端在用（pojia 839 次 vs 我们 337 条）。改造前
 * 首轮会把当天出现的**全部** api_key_id 学进白名单，外部消费就被固化成「自家」。
 * 本用例钉两件事：
 *   1. 能反查到我们 credential 对应的站点令牌 → 只学那批 id，外部 id 不学、也不计入
 *   2. 反查不到（令牌列表不可用）→ 一条都不学（白名单保持空），不会把外部 id 固化
 */
import http from 'node:http'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'mapi-keyfix-'))
process.env.MANAGE_API_HOME = home

let failed = 0
const ok = (cond, label, extra) => {
  if (cond) console.log(`  ✓ ${label}`)
  else {
    failed += 1
    console.error(`  ✗ ${label}${extra ? `  ← ${extra}` : ''}`)
  }
}

const freePort = () => new Promise((res) => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) })
})

const makeSite = ({ keysOk, usageKeyIds = [11, 22] }) => {
  const usageItems = [
    { api_key_id: usageKeyIds[0], model: 'm1', group_id: 1, input_tokens: 10, output_tokens: 5, total_cost: 1, actual_cost: 0.1, created_at: '2026-12-06T01:00:00Z' },
    { api_key_id: usageKeyIds[1], model: 'm1', group_id: 1, input_tokens: 1000, output_tokens: 500, total_cost: 100, actual_cost: 10, created_at: '2026-12-06T02:00:00Z' },
  ]
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x')
    const send = (code, obj) => { res.writeHead(code, { 'Content-Type': 'application/json' }); res.end(JSON.stringify(obj)) }
    if (url.pathname === '/api/v1/keys') {
      if (!keysOk) return send(404, { error: 'no keys api' })
      return send(200, { data: { items: [
        { id: 11, key: 'sk-our-aaaa', name: 'ours', group: 'g' },
        { id: 22, key: 'sk-other-bbbb', name: 'theirs', group: 'g' },
      ] } })
    }
    if (url.pathname === '/api/v1/groups/available') return send(200, { data: [{ id: 1, name: 'g', rate_multiplier: 1 }] })
    if (url.pathname === '/api/v1/usage') return send(200, { data: { items: usageItems, total: usageItems.length } })
    return send(404, { error: 'not found' })
  })
  return { server, usageItems }
}

const port = await freePort()
const site = makeSite({ keysOk: true })
await new Promise((r) => site.server.listen(port, '127.0.0.1', r))

let exit = 1
try {
  const store = await import('../core/store/store.js')
  const { syncProviderLedger } = await import('../daemon/ledger-runner.js')

  const encrypted = await store.encryptSecret('sk-our-aaaa')
  await store.mutate((db) => {
    db.providers.push({
      id: 'p_test', name: '甲站', baseUrl: `http://127.0.0.1:${port}/v1`, apiBase: `http://127.0.0.1:${port}/v1`,
      siteUrl: `http://127.0.0.1:${port}`, kind: 'sub2api', usageKeyIds: [],
    })
    db.credentials.push({
      id: 'c_test', providerId: 'p_test', label: 'ours', secret: encrypted, tail: 'aaaa',
      group: 'g', groupSource: 'manual', createdAt: new Date().toISOString(),
    })
  })

  console.log('[1] 能反查自家令牌：只学 id=11，外部 id=22 不计入')
  {
    const db0 = await store.readDb()
    const provider = db0.providers.find((p) => p.id === 'p_test')
    await syncProviderLedger(provider, { adminToken: 'admin-token', days: 0, force: true, logger: { warn() {} } })
    const db = await store.readDb()
    const live = db.providers.find((p) => p.id === 'p_test')
    ok(JSON.stringify(live.usageKeyIds || []) === '["11"]', `白名单只有自家 id（实际 ${JSON.stringify(live.usageKeyIds)}）`)
    const days = db.ledger.p_test || {}
    const row = Object.values(days)[0]?.rows?.[0]
    ok(row && row.requests === 1, `只聚合自家 1 条记录（实际 ${row?.requests}）`)
    ok(row && row.inputTokens === 10, `外部 token 没混进来（实际 ${row?.inputTokens}）`)
  }

  console.log('[2] 令牌列表不可用：一条都不学（不把外部 key 固化）')
  {
    const site2 = makeSite({ keysOk: false })
    const port2 = await freePort()
    await new Promise((r) => site2.server.listen(port2, '127.0.0.1', r))
    await store.mutate((db) => {
      const p = db.providers.find((x) => x.id === 'p_test')
      p.baseUrl = `http://127.0.0.1:${port2}/v1`
      p.apiBase = p.baseUrl
      p.usageKeyIds = []
      delete db.ledger.p_test
    })
    const db0 = await store.readDb()
    const provider = db0.providers.find((p) => p.id === 'p_test')
    await syncProviderLedger(provider, { adminToken: 'admin-token', days: 0, force: true, logger: { warn() {} } })
    const db = await store.readDb()
    const live = db.providers.find((p) => p.id === 'p_test')
    ok(JSON.stringify(live.usageKeyIds || []) === '[]', `认不出自家 key 时白名单保持空（实际 ${JSON.stringify(live.usageKeyIds)}）`)
    site2.server.close()
  }
  console.log('[3] 令牌 id 与账单 api_key_id 对不上：不覆盖、不学习（安全阀）')
  {
    const site3 = makeSite({ keysOk: true, usageKeyIds: [33, 44] })
    const port3 = await freePort()
    await new Promise((r) => site3.server.listen(port3, '127.0.0.1', r))
    await store.mutate((db) => {
      const p = db.providers.find((x) => x.id === 'p_test')
      p.baseUrl = `http://127.0.0.1:${port3}/v1`
      p.apiBase = p.baseUrl
      p.usageKeyIds = []
      delete db.ledger.p_test
    })
    const db0 = await store.readDb()
    const provider = db0.providers.find((p) => p.id === 'p_test')
    await syncProviderLedger(provider, { adminToken: 'admin-token', days: 0, force: true, logger: { warn() {} } })
    const db = await store.readDb()
    const live = db.providers.find((p) => p.id === 'p_test')
    ok(JSON.stringify(live.usageKeyIds || []) === '[]', `对不上时不学习（实际 ${JSON.stringify(live.usageKeyIds)}）`)
    const days = db.ledger.p_test || {}
    const anyRows = Object.values(days).some((d) => (d.rows || []).length > 0)
    ok(!anyRows, '对不上时没有把账单写成空/错误数据')
    site3.server.close()
  }

  exit = failed === 0 ? 0 : 1
  console.log(exit === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
} catch (error) {
  console.error('✗ 中断：', error?.stack || error)
} finally {
  site.server.close()
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
process.exit(exit)