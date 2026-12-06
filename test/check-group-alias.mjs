/**
 * 分组本地别名：站点报上来的分组名可以自己改名，但**只改显示**。
 *
 * 用户要求：「导入进来之后，分组的名称我就能自己自由编辑，不受原版的分组名称影响。」
 *
 * 钉住：
 *   1. 设了别名 → buildState 里该 offer 的 groupAlias 有值，`group` 仍是原名
 *   2. 传空串 / null 能清除别名
 *   3. 别名不写进 offer（内部判定继续吃原名：routeableOffers 里 group 不变）
 *   4. 未知 providerId / 不存在的分组 → 400 且不写库
 *   5. PATCH /api/settings 整体替换也能用（并清掉非法项）
 *
 * 用法：node test/check-group-alias.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

const home = await mkdtemp(join(tmpdir(), 'mapi-galias-'))
process.env.MANAGE_API_HOME = home

let failed = 0
const ok = (cond, label, extra) => {
  if (cond) console.log(`  ✓ ${label}`)
  else { failed += 1; console.error(`  ✗ ${label}${extra ? `  ← ${extra}` : ''}`) }
}

const store = await load('core/store/store.js')
const inv = await load('core/model/inventory.js')

const ORIGINAL_GROUP = '原版分组名'
await store.mutate((db) => {
  db.providers.push({ id: 'p_ga', name: '别名站', baseUrl: 'http://127.0.0.1:9/v1', kind: 'sub2api' })
  db.offers.push({
    id: 'o_ga', providerId: 'p_ga', upstreamName: 'ga-model', modelKey: 'ga-model',
    group: ORIGINAL_GROUP, inPrice: 1, outPrice: 2, currency: 'CNY', ratio: 1,
    createdAt: new Date().toISOString(), updatedAt: new Date().toISOString(),
  })
})

const port = await new Promise((resolve) => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => resolve(p)) })
})
const base = `http://127.0.0.1:${port}`
const app = spawn(process.execPath, ['daemon/index.js', '--port', String(port)], {
  cwd: ROOT, env: { ...process.env, MANAGE_API_HOME: home }, stdio: 'ignore',
})

let exit = 1
try {
  for (let i = 0; i < 80; i += 1) {
    try { if ((await fetch(`${base}/api/health`)).ok) break } catch { /* 还没起来 */ }
    await sleep(250)
  }
  const json = async (method, path, body) => {
    const res = await fetch(base + path, {
      method,
      headers: body ? { 'Content-Type': 'application/json' } : {},
      body: body ? JSON.stringify(body) : undefined,
    })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }
  const offerOf = async () => {
    const st = await (await fetch(`${base}/api/state`)).json()
    return (st.offers || []).find((o) => o.id === 'o_ga') || null
  }

  console.log('[1] 设置别名：groupAlias 有值，group 仍是原名')
  {
    const r = await json('PUT', '/api/providers/p_ga/group-alias', { group: ORIGINAL_GROUP, alias: '我的分组' })
    ok(r.status === 200, `HTTP 200（实际 ${r.status}）`)
    const offer = await offerOf()
    ok(offer && offer.groupAlias === '我的分组', `groupAlias = 我的分组（实际 ${offer && offer.groupAlias}）`)
    ok(offer && offer.group === ORIGINAL_GROUP, `group 仍是原名（实际 ${offer && offer.group}）`)
  }

  console.log('[2] 别名不影响内部判定：底层 offer 的 group 没被改写')
  {
    const db = await store.readDb()
    const raw = db.offers.find((o) => o.id === 'o_ga')
    ok(raw.group === ORIGINAL_GROUP, `库里 offer.group 原样（实际 ${raw.group}）`)
    const routeable = inv.routeableOffers(db).find((o) => o.id === 'o_ga')
    ok(routeable && routeable.group === ORIGINAL_GROUP, 'routeableOffers 拿到的仍是原名')
    ok(routeable && routeable.groupAlias === undefined, 'routeableOffers 不带别名（别名只在展示层加）')
    ok(inv.resolveGroupAlias(db.settings, 'p_ga', ORIGINAL_GROUP) === '我的分组', 'resolveGroupAlias 能解析出别名')
    ok(inv.resolveGroupAlias(db.settings, 'p_other', ORIGINAL_GROUP) === null, '别的站不受这个别名影响')
  }

  console.log('[3] 传空串清除别名')
  {
    const r = await json('PUT', '/api/providers/p_ga/group-alias', { group: ORIGINAL_GROUP, alias: '' })
    ok(r.status === 200, `HTTP 200（实际 ${r.status}）`)
    const offer = await offerOf()
    ok(offer && offer.groupAlias === null, `groupAlias 回到 null（实际 ${offer && offer.groupAlias}）`)
    ok(offer && offer.group === ORIGINAL_GROUP, 'group 始终是原名')
  }

  console.log('[4] PATCH /api/settings 整体替换 + 丢弃非法项')
  {
    const r = await json('PATCH', '/api/settings', {
      groupAliases: { 'p_ga::原版分组名': '整体替换名', 'garbage-without-separator': 'x', 'p_ga::other': '' },
    })
    ok(r.status === 200, `HTTP 200（实际 ${r.status}）`)
    const offer = await offerOf()
    ok(offer && offer.groupAlias === '整体替换名', `整体替换生效（实际 ${offer && offer.groupAlias}）`)
    const db = await store.readDb()
    const map = db.settings.groupAliases || {}
    ok(!('garbage-without-separator' in map), '非法键被丢弃')
    ok(!('p_ga::other' in map), '空值（等于删除）不落库')
  }

  console.log('[5] 未知站点 / 不存在的分组 → 400 且不写库')
  {
    const before = JSON.stringify((await store.readDb()).settings.groupAliases || {})
    const bad1 = await json('PUT', '/api/providers/p_missing/group-alias', { group: ORIGINAL_GROUP, alias: 'x' })
    ok(bad1.status === 400, `未知站点 → 400（实际 ${bad1.status}）`)
    const bad2 = await json('PUT', '/api/providers/p_ga/group-alias', { group: '根本没有这个分组', alias: 'x' })
    ok(bad2.status === 400, `不存在的分组 → 400（实际 ${bad2.status}）`)
    const bad3 = await json('PUT', '/api/providers/p_ga/group-alias', { group: '', alias: 'x' })
    ok(bad3.status === 400, `缺分组名 → 400（实际 ${bad3.status}）`)
    const after = JSON.stringify((await store.readDb()).settings.groupAliases || {})
    ok(before === after, '失败请求一个字都没写库')
  }

  exit = failed === 0 ? 0 : 1
  console.log(exit === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
} catch (error) {
  console.error('✗ 中断：', error?.stack || error)
} finally {
  try { app.kill('SIGKILL') } catch { /* 已退出 */ }
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
process.exit(exit)
