/**
 * 「插件自动注册的那条 provider 用哪些 Key」——多选，存 id 不存明文。
 *
 * 用户要求：「我可以手动选择哪些 Key 可以被插件自动注册的那个 provider 输出出去」，
 * 后来又补「这个选择可以多选，也可以单选」。
 *
 * 语义：每把 Key 本身就是标准 OpenAI 兼容 provider，且各自有模型范围（modelAccess），
 * 所以「选哪几把」= 「插件那条 provider 会输出哪些模型」。多选时每把各写一条 provider。
 *
 * 钉住：
 *   1. 单值 id → 写入并落成数组；state 里该 Key nativeSelected=true
 *   2. 多值 → 去重保序；每把都 nativeSelected
 *   3. 混入不存在的 id → 400 且**整笔不写**（原设置不变）
 *   4. 空数组 → 清空，effective 回到自动挑的第一把
 *   5. 新字段只含 id，不含任何 Key 明文
 *   6. Key 级 modelAccess 语义不变（另跑 check-gateway-model-access.mjs）
 *
 * 用法：node test/check-native-key.mjs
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

const home = await mkdtemp(join(tmpdir(), 'mapi-nativekey-'))
process.env.MANAGE_API_HOME = home

let failed = 0
const ok = (cond, label, extra) => {
  if (cond) console.log(`  ✓ ${label}`)
  else { failed += 1; console.error(`  ✗ ${label}${extra ? `  ← ${extra}` : ''}`) }
}

const store = await load('core/store/store.js')
const inv = await load('core/model/inventory.js')

// 造两把 Key（明文由测试自造；断言里绝不打印真实值，这里本来就是假的）
await store.mutate((db) => {
  db.settings.gateway = db.settings.gateway || {}
  db.settings.gateway.keys = [
    { id: 'k_first', name: '第一把', key: 'sk-test-first-plaintext', enabled: true, createdAt: new Date().toISOString(), modelAccess: null },
    {
      id: 'k_second', name: '第二把', key: 'sk-test-second-plaintext', enabled: true, createdAt: new Date().toISOString(),
      modelAccess: { enabled: true, models: ['a', 'b', 'c'] },
    },
    { id: 'k_disabled', name: '已禁用', key: 'sk-test-third-plaintext', enabled: false, createdAt: new Date().toISOString() },
  ]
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
  const patch = async (body) => {
    const res = await fetch(`${base}/api/settings`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    return { status: res.status, body: await res.json().catch(() => ({})) }
  }
  const stateOf = async () => (await fetch(`${base}/api/state`)).json()
  const settingsOnDisk = async () => {
    const db = await store.readDb()
    return {
      ids: db.settings.nativeProviderKeyIds,
      single: db.settings.nativeProviderKeyId,
    }
  }

  console.log('[1] 单选：写入并落成数组，state 标记正确')
  {
    const r = await patch({ nativeProviderKeyIds: ['k_second'] })
    ok(r.status === 200, `HTTP 200（实际 ${r.status}）`)
    const disk = await settingsOnDisk()
    ok(Array.isArray(disk.ids) && disk.ids.length === 1 && disk.ids[0] === 'k_second', `存成数组（${JSON.stringify(disk.ids)}）`)
    ok(disk.single === 'k_second', '旧单值字段同步维护（老客户端也能读）')
    const st = await stateOf()
    const keys = st.gateway.keys
    ok(keys.find((k) => k.id === 'k_second').nativeSelected === true, 'k_second nativeSelected=true')
    ok(keys.find((k) => k.id === 'k_first').nativeSelected === false, 'k_first nativeSelected=false')
    ok(JSON.stringify(st.gateway.nativeProviderKeyIds) === '["k_second"]', 'state.nativeProviderKeyIds 是数组')
    ok(JSON.stringify(st.gateway.nativeProviderKeyEffectiveIds) === '["k_second"]', 'effective 跟着设置走')
  }

  console.log('[2] 多选：去重保序，每把都标记')
  {
    const r = await patch({ nativeProviderKeyIds: ['k_second', 'k_first', 'k_second'] })
    ok(r.status === 200, `HTTP 200（实际 ${r.status}）`)
    const disk = await settingsOnDisk()
    ok(JSON.stringify(disk.ids) === '["k_second","k_first"]', `重复 id 被去重且保序（${JSON.stringify(disk.ids)}）`)
    const st = await stateOf()
    ok(st.gateway.keys.find((k) => k.id === 'k_first').nativeSelected === true, 'k_first 也标记上了')
    ok(JSON.stringify(st.gateway.nativeProviderKeyEffectiveIds) === '["k_second","k_first"]', '两个都生效（多选 = 各写一条 provider）')
  }

  console.log('[3] 混入不存在的 id → 400 且整笔不写')
  {
    const before = await settingsOnDisk()
    const r = await patch({ nativeProviderKeyIds: ['k_first', 'k_ghost'] })
    ok(r.status === 400, `HTTP 400（实际 ${r.status}）`)
    ok(/没有这把 Key/.test(JSON.stringify(r.body)), `错误说清是哪把（${JSON.stringify(r.body).slice(0, 80)}）`)
    const after = await settingsOnDisk()
    ok(JSON.stringify(before) === JSON.stringify(after), '原设置一个字都没动')
  }

  console.log('[4] 空数组 → 清空，effective 回到自动挑的第一把')
  {
    const r = await patch({ nativeProviderKeyIds: [] })
    ok(r.status === 200, `HTTP 200（实际 ${r.status}）`)
    const disk = await settingsOnDisk()
    ok(Array.isArray(disk.ids) && disk.ids.length === 0, '数组清空')
    ok(disk.single === null, '旧单值字段也清空')
    const st = await stateOf()
    ok(JSON.stringify(st.gateway.nativeProviderKeyEffectiveIds) === '["k_first"]', `effective = 第一把可用（${JSON.stringify(st.gateway.nativeProviderKeyEffectiveIds)}）`)
    ok(st.gateway.keys.find((k) => k.id === 'k_first').nativeEffective === true, '自动挑选时第一把 nativeEffective=true')
    ok(st.gateway.keys.find((k) => k.id === 'k_first').nativeSelected === false, '没明确勾过时 nativeSelected 保持 false（口径不混）')
  }

  console.log('[5] 新字段只含 id，不含 Key 明文')
  {
    await patch({ nativeProviderKeyIds: ['k_second'] })
    const st = await stateOf()
    const nativeJson = JSON.stringify({
      ids: st.gateway.nativeProviderKeyIds,
      single: st.gateway.nativeProviderKeyId,
      eff: st.gateway.nativeProviderKeyEffectiveIds,
      effSingle: st.gateway.nativeProviderKeyEffectiveId,
      summary: st.gateway.keys.map((k) => ({ id: k.id, nativeSelected: k.nativeSelected, modelAccessSummary: k.modelAccessSummary })),
    })
    ok(!/sk-test-/.test(nativeJson), '新增字段里没有任何 Key 明文')
    // 如实说明：gateway.keys[].key 的明文是**既有行为**（面板要一键复制），不是本功能加的
    ok(typeof st.gateway.keys[0].key === 'string', '（既有）keys[].key 仍给面板复制用，未改动')
    const db = await store.readDb()
    ok(!JSON.stringify(db.settings.nativeProviderKeyIds).includes('sk-test-'), '库里存的是 id 不是明文')
  }

  console.log('[6] 模型范围概要随 Key 的 modelAccess 变化')
  {
    const st = await stateOf()
    const second = st.gateway.keys.find((k) => k.id === 'k_second')
    ok(second.modelAccessSummary.enabled === true && second.modelAccessSummary.models === 3, `限定 3 个模型的 Key 概要正确（${JSON.stringify(second.modelAccessSummary)}）`)
    const first = st.gateway.keys.find((k) => k.id === 'k_first')
    ok(first.modelAccessSummary.enabled === false, '未限定的 Key 概要显示「全部」')
  }

  console.log('[7] 纯函数：旧单值字段被并入数组、禁用 Key 会被跳过')
  {
    const merged = inv.normalizeNativeProviderKeyIds(undefined, 'k_second')
    ok(JSON.stringify(merged) === '["k_second"]', '旧单值字段读得出')
    const eff = inv.resolveNativeProviderKeyIds({
      gateway: { keys: [{ id: 'k_a', enabled: true }, { id: 'k_b', enabled: false }] },
      nativeProviderKeyIds: ['k_b'],
    })
    ok(JSON.stringify(eff) === '["k_a"]', '设置指向已禁用的 Key → 回落到第一把可用')
  }

  console.log('[8] 模式：per-key / merged，非法值 → 400 零写入')
  {
    const before = await settingsOnDisk()
    const bad = await patch({ nativeProviderMode: 'whatever' })
    ok(bad.status === 400, `非法模式 → 400（实际 ${bad.status}）`)
    ok(JSON.stringify(before) === JSON.stringify(await settingsOnDisk()), '非法模式零写入')
    const good = await patch({ nativeProviderMode: 'merged' })
    ok(good.status === 200, `merged 写入成功（实际 ${good.status}）`)
    const st = await stateOf()
    ok(st.gateway.nativeProviderMode === 'merged', `state 回显 merged（实际 ${st.gateway.nativeProviderMode}）`)
    ok(st.gateway.nativeProviderMergedKeyEffectiveId === 'k_first', `主 Key 自动回落第一把可用（${st.gateway.nativeProviderMergedKeyEffectiveId}）`)
    ok(st.gateway.keys.find((k) => k.id === 'k_first').mergedPrimary === true, 'k_first mergedPrimary=true')
    ok(st.gateway.keys.find((k) => k.id === 'k_second').mergedPrimary === false, '其它 Key mergedPrimary=false')
  }

  console.log('[9] merged 下主 Key 不存在 → 400 零写入；指定合法 → 生效')
  {
    const before = await settingsOnDisk()
    const bad = await patch({ nativeProviderMergedKeyId: 'k_ghost' })
    ok(bad.status === 400, `不存在的主 Key → 400（实际 ${bad.status}）`)
    ok(JSON.stringify(before) === JSON.stringify(await settingsOnDisk()), '零写入')
    const okRes = await patch({ nativeProviderMergedKeyId: 'k_second' })
    ok(okRes.status === 200, `合法主 Key 写入（实际 ${okRes.status}）`)
    const st = await stateOf()
    ok(st.gateway.nativeProviderMergedKeyEffectiveId === 'k_second', 'effective 跟随设置')
    ok(st.gateway.keys.find((k) => k.id === 'k_second').mergedPrimary === true, 'k_second 成主 Key')
  }

  console.log('[10] 主 Key 指向已禁用的 Key → 自动回落')
  {
    await patch({ nativeProviderMergedKeyId: 'k_disabled' })
    const st = await stateOf()
    ok(st.gateway.nativeProviderMergedKeyEffectiveId === 'k_first', `禁用的主 Key 被跳过（${st.gateway.nativeProviderMergedKeyEffectiveId}）`)
  }

  console.log('[11] per-key 模式下主 Key 字段被忽略（不报错、不改库）')
  {
    await patch({ nativeProviderMode: 'per-key' })
    const r = await patch({ nativeProviderMergedKeyId: 'k_ghost' })
    ok(r.status === 200, `per-key 下传不存在的主 Key 也不报错（实际 ${r.status}）`)
    const st = await stateOf()
    ok(st.gateway.nativeProviderMode === 'per-key', '模式仍是 per-key')
    ok(st.gateway.keys.every((k) => k.mergedPrimary === false), 'per-key 下没有 mergedPrimary')
  }

  console.log('[12] provider 名字：默认值正确')
  {
    const st = await stateOf()
    ok(st.gateway.nativeProviderId === 'manage-api', `默认键名 manage-api（${st.gateway.nativeProviderId}）`)
    ok(st.gateway.nativeProviderName === 'ManageAPI', `默认显示名 ManageAPI（${st.gateway.nativeProviderName}）`)
  }

  console.log('[13] 非法键名/显示名 → 400 零写入')
  {
    const before = await settingsOnDisk()
    const badIds = ['Manage-API', 'manage_api', '', 'a'.repeat(41), '-leading']
    let allRejected = true
    for (const value of badIds) {
      const r = await patch({ nativeProviderId: value })
      if (r.status !== 400) { allRejected = false; break }
    }
    ok(allRejected, '大写 / 下划线 / 空 / 超 40 / 连字符开头 全部 400')
    const emptyName = await patch({ nativeProviderName: '' })
    ok(emptyName.status === 400, `空显示名 → 400（实际 ${emptyName.status}）`)
    const longName = await patch({ nativeProviderName: 'x'.repeat(41) })
    ok(longName.status === 400, `41 字符显示名 → 400（实际 ${longName.status}）`)
    ok(JSON.stringify(before) === JSON.stringify(await settingsOnDisk()), '全都没写进库')
  }

  console.log('[14] 合法值写入，state 与库一致，且不影响其它 native* 设置')
  {
    const stBefore = await stateOf()
    const r = await patch({ nativeProviderId: 'my-gateway', nativeProviderName: '我的网关' })
    ok(r.status === 200, `HTTP 200（实际 ${r.status}）`)
    const db = await store.readDb()
    ok(db.settings.nativeProviderId === 'my-gateway' && db.settings.nativeProviderName === '我的网关', '库里是新值')
    const st = await stateOf()
    ok(st.gateway.nativeProviderId === 'my-gateway', 'state 回键名')
    ok(st.gateway.nativeProviderName === '我的网关', 'state 回显示名')
    ok(JSON.stringify(st.gateway.nativeProviderKeyIds) === JSON.stringify(stBefore.gateway.nativeProviderKeyIds), '选中的 Key 没被动')
    ok(st.gateway.nativeProviderMode === stBefore.gateway.nativeProviderMode, '模式没被动')
    ok(st.gateway.nativeProviderMergedKeyEffectiveId === stBefore.gateway.nativeProviderMergedKeyEffectiveId, '主 Key 没被动')
    // 改回默认，后面的用例不受影响
    await patch({ nativeProviderId: 'manage-api', nativeProviderName: 'ManageAPI' })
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
