/**
 * 站点地址（siteUrl）与 API 端点（apiBase）两个字段的迁移与兼容验证。
 *
 * 这一轮改的是数据模型，最怕两件事：
 *   ① 老库升上来站点打不开/同步不了（读时兼容必须成立）
 *   ② 迁移不幂等，第二次启动把用户的地址改坏
 * 所以每条都拿真实文件跑，不 mock store：
 *   · 空库直接建站
 *   · 只有 baseUrl 的老库 → 迁移出 siteUrl/apiBase
 *   · 同一份数据连迁两次，结果逐字节一致
 *   · 迁移前确实落了备份（db.json + master.key 成对）
 *   · apiBase 缺省时回落 baseUrl，真发一个 HTTP 请求
 */
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, readdirSync, rmSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createServer } from 'node:http'

const HOME = mkdtempSync(join(tmpdir(), 'mapi-sitefields-'))
const BACKUP = join(HOME, 'backups')
process.env.MANAGE_API_HOME = HOME
process.env.MANAGE_API_BACKUP_DIR = BACKUP
mkdirSync(BACKUP, { recursive: true })

let fails = 0
const ok = (cond, name, extra) => {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${!cond && extra ? `  ← ${extra}` : ''}`)
  if (!cond) { fails += 1; process.exitCode = 1 }
}

// 环境变量设好之后再导入：store 的数据目录按调用时读环境
const store = await import('../core/store/store.js')
const inv = await import('../core/model/inventory.js')
const providers = await import('../core/model/providers.js')

const dbFile = join(HOME, 'db.json')
const listBackups = () =>
  existsSync(BACKUP) ? readdirSync(BACKUP).filter((n) => !n.startsWith('.')) : []

console.log('\n[1] 空库直接可用：只填网站地址就能建站')
{
  const p = await inv.createProvider({ name: '空库站', siteUrl: 'https://relay.example.com' })
  ok(p.siteUrl === 'https://relay.example.com', 'siteUrl 原样保存', p.siteUrl)
  ok(p.apiBase === 'https://relay.example.com/v1', 'apiBase 自动补 /v1', p.apiBase)
  ok(p.baseUrl === p.apiBase, 'baseUrl 镜像 apiBase（老调用方仍能读）', p.baseUrl)

  const withPath = await inv.createProvider({ name: '带后台路径', siteUrl: 'https://foo.example.com/dashboard' })
  ok(withPath.siteUrl === 'https://foo.example.com/dashboard', '网站地址保留后台路径（打开站点要它）', withPath.siteUrl)
  ok(withPath.apiBase === 'https://foo.example.com/v1', 'API 端点剥掉后台路径只留 origin + /v1', withPath.apiBase)

  const explicit = await inv.createProvider({
    name: '显式端点',
    siteUrl: 'https://bar.example.com',
    apiBase: 'https://api.bar.example.com/v1',
  })
  ok(explicit.apiBase === 'https://api.bar.example.com/v1', '显式 API 端点不被网站地址覆盖', explicit.apiBase)
  ok(explicit.siteUrl === 'https://bar.example.com', '网站地址与 API 端点可以不同域', explicit.siteUrl)
}

console.log('\n[2] 老库（只有 baseUrl）迁移：siteUrl / apiBase 推导正确')
{
  // 造一份 v8 老库：站点只有 baseUrl，其中一条带后台路径
  const legacy = {
    version: 8,
    providers: [
      { id: 'p_old1', name: '老站一', baseUrl: 'https://old-one.example.com/v1', kind: 'new-api' },
      { id: 'p_old2', name: '老站二', baseUrl: 'https://old-two.example.com/dashboard/v1', kind: 'unknown' },
    ],
    credentials: [], offers: [], probes: [], gateway: { keys: [] }, settings: {},
  }
  writeFileSync(dbFile, JSON.stringify(legacy, null, 2))
  // 真实数据目录里 db.json 与 master.key 必须成对；备份要能一起复制过去才算有用
  writeFileSync(join(HOME, 'master.key'), 'x'.repeat(64))

  const before = listBackups().length
  const db = await store.readDb()
  const p1 = db.providers.find((p) => p.id === 'p_old1')
  const p2 = db.providers.find((p) => p.id === 'p_old2')
  ok(p1.siteUrl === 'https://old-one.example.com', '老站一 siteUrl = origin（剥掉 /v1）', p1.siteUrl)
  ok(p1.apiBase === 'https://old-one.example.com/v1', '老站一 apiBase 保留原请求地址', p1.apiBase)
  ok(p1.baseUrl === 'https://old-one.example.com/v1', '老站一 baseUrl 未被改写（读时兼容）', p1.baseUrl)
  ok(p2.siteUrl === 'https://old-two.example.com', '老站二 siteUrl 剥掉 /dashboard/v1', p2.siteUrl)
  ok(p2.apiBase === 'https://old-two.example.com/dashboard/v1', '老站二 apiBase 原样保留（不改旧请求地址）', p2.apiBase)
  ok(db.version === store.DB_VERSION, `版本号升到 ${store.DB_VERSION}`, `实得 ${db.version}`)

  const after = listBackups().length
  ok(after > before, '迁移前生成了备份目录', `before=${before} after=${after}`)
  const newest = listBackups().sort().pop()
  const snapDir = join(BACKUP, newest)
  ok(existsSync(join(snapDir, 'db.json')), '备份里有 db.json', snapDir)
  ok(existsSync(join(snapDir, 'master.key')), '备份里有 master.key（成对才有用）', snapDir)
  console.log(`     备份样例：${snapDir}`)

  await store.writeDb(db)
}

console.log('\n[3] 幂等：同一份数据连跑两次，结果逐字一致')
{
  const a = await store.readDb()
  const aJson = JSON.stringify(a)
  const b = await store.readDb()
  const bJson = JSON.stringify(b)
  ok(aJson === bJson, 'readDb 连跑两次结果相同')
  ok(a.providers.every((p) => p.siteUrl && p.apiBase), '两次之后每个站点都仍有 siteUrl/apiBase')

  // 再模拟一次「已经 v9 的库被 migrate 重跑」：直接喂两次 migrate 的等价物 —— 再读一次并写回
  await store.writeDb(JSON.parse(aJson))
  const c = await store.readDb()
  ok(JSON.stringify(c) === aJson, '写回再读也不漂移（可重入）')
}

console.log('\n[4] 读时兼容：只有 baseUrl 的站点仍能发请求')
{
  // 一个只有 baseUrl、没有 apiBase 的站点（模拟迁移被跳过/手工写回的极端情况）
  const bare = { id: 'p_bare', name: '裸站', baseUrl: '' , siteUrl: '' }
  const server = createServer((req, res) => {
    if (req.url.includes('/models')) {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ data: [{ id: 'm1' }, { id: 'm2' }] }))
      return
    }
    res.writeHead(404).end()
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}/v1`
  bare.baseUrl = url

  ok(inv.apiBaseOf(bare) === url, 'apiBaseOf：没有 apiBase 时回落 baseUrl')
  ok(inv.apiBaseOf({ ...bare, apiBase: 'https://x.example.com/v1' }) === 'https://x.example.com/v1', 'apiBaseOf：有 apiBase 时优先用它')
  ok(inv.siteUrlOf(bare) === `http://127.0.0.1:${server.address().port}`, 'siteUrlOf：没有 siteUrl 时按 baseUrl 推 origin')

  const models = await providers.listModels({ baseUrl: inv.apiBaseOf(bare), apiKey: 'sk-test' })
  ok(
    Array.isArray(models?.models) && models.models.length === 2,
    '用回落地址真发了一次请求并拿到 2 个模型',
    JSON.stringify(models)?.slice(0, 120),
  )
  server.close()
}

console.log('\n[5] 地址填错（返回 HTML）时说人话')
{
  const server = createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' })
    res.end('<!doctype html><html><body>后台首页</body></html>')
  })
  await new Promise((r) => server.listen(0, '127.0.0.1', r))
  const url = `http://127.0.0.1:${server.address().port}/dashboard/v1`
  let message = ''
  try {
    await providers.listModels({ baseUrl: url, apiKey: 'sk-test' })
  } catch (error) {
    message = error.message
  }
  server.close()
  ok(/地址填错了/.test(message), 'HTML 回包报「站点地址填错了」', message)
  ok(/\/v1/.test(message), '报错里给出该写成什么样', message)
}

rmSync(HOME, { recursive: true, force: true })
rmSync(BACKUP, { recursive: true, force: true })

console.log(`\n${fails === 0 ? '全部通过 ✓' : `失败 ${fails} 项 ✗`}`)
