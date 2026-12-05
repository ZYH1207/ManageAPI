/**
 * 审计日志自检（纯函数 + 端到端）。
 *
 * 背景：谁在什么时候改了哪个价格、开了哪个开关，以前查不出来。
 *
 * 钉住六件事：
 *   ① 写操作落一条、读得出来（动作名 + 目标 + 成功标记）
 *   ② GET 不记（否则翻个页面就刷一屏）
 *   ③ 失败也记，并带错误原文
 *   ④ 敏感字段（key / token / secret…）落盘前被脱敏
 *   ⑤ 写盘失败不阻塞请求（审计自己的错不许影响业务）
 *   ⑥ 超 90 天的文件被清理，最近的保留
 *
 * 用法：node test/check-audit-log.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import { mkdtemp, readFile, readdir, writeFile, mkdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href)
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

let failed = 0
function ok(cond, message, extra) {
  if (cond) console.log(`  ✓ ${message}`)
  else {
    failed += 1
    console.error(`  ✗ ${message}${extra ? `  ← ${extra}` : ''}`)
  }
}
const eq = (actual, expected, message) => ok(actual === expected, `${message}（实际 ${actual}）`)

const audit = await load('core/store/audit.js')
const { appendAudit, flushAudit, readAudit, pruneAudit, redactAuditPayload, auditEntryFromRequest, localDay, AUDIT_KEEP_DAYS } = audit

console.log('[A] 纯函数：动作名 / 目标 / 脱敏 / GET 不记')
{
  const e = auditEntryFromRequest({ method: 'PATCH', pathname: '/api/providers/p_abc123', body: { name: '新名字' } })
  eq(e.action, 'provider.update', 'PATCH /api/providers/p_xxx → provider.update')
  eq(e.target?.providerId, 'p_abc123', '从路径里抽出 providerId')
  eq(e.ok, true, '默认记成功')
  eq(auditEntryFromRequest({ method: 'GET', pathname: '/api/state', body: {} }), null, 'GET 不记')
  eq(auditEntryFromRequest({ method: 'POST', pathname: '/healthz', body: {} }), null, '非 /api 路径不记')
  eq(auditEntryFromRequest({ method: 'POST', pathname: '/api/gateway/keys/gk_1/rotate', body: {} }).action, 'gateway.rotate', 'Key 轮换的动作名')
  const red = redactAuditPayload({ apiKey: 'sk-1', nest: { token: 'x', ok: 1 } })
  eq(red.apiKey, '[REDACTED]', '顶层敏感字段脱敏')
  eq(red.nest.token, '[REDACTED]', '嵌套敏感字段也脱敏')
  eq(red.nest.ok, 1, '普通字段保留')
}

console.log('[B] 落盘与读取（临时目录）')
{
  const dir = await mkdtemp(join(tmpdir(), 'mapi-audit-'))
  await appendAudit({ ts: new Date().toISOString(), source: 'tool', action: 'price.update', target: { providerId: 'p_1' }, payload: { inPrice: 2 } }, { dir })
  await appendAudit({ ts: new Date().toISOString(), source: 'panel', action: 'provider.create', target: { providerId: 'p_2' }, ok: false, error: '缺 baseUrl' }, { dir })
  await flushAudit()
  const files = await readdir(dir)
  eq(files.length, 1, '按天一个文件')
  ok(/^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(files[0]), `文件名形如 audit-YYYY-MM-DD.jsonl（${files[0]}）`)
  const all = await readAudit({ dir, days: 1 })
  eq(all.length, 2, '两条都读得出来')
  eq(all[0].action, 'provider.create', '最新在前')
  eq(all[1].action, 'price.update', '更早的在后')
  eq(all[0].ok, false, '失败也记下来了')
  ok(String(all[0].error || '').includes('baseUrl'), '失败带错误原文')
  const filtered = await readAudit({ dir, days: 1, providerId: 'p_1' })
  eq(filtered.length, 1, '按 providerId 过滤')
  const byAction = await readAudit({ dir, days: 1, action: 'provider.create' })
  eq(byAction.length, 1, '按 action 过滤')
  await rm(dir, { recursive: true, force: true })
}

console.log('[C] 写盘失败不阻塞、不抛')
{
  const dir = await mkdtemp(join(tmpdir(), 'mapi-audit-bad-'))
  const blocked = join(dir, 'not-a-dir')
  await writeFile(blocked, 'x')
  const result = await appendAudit({ action: 'x' }, { dir: blocked })
  eq(result, false, '写不进去返回 false')
  ok(true, '没有抛错（业务不受影响）')
  await rm(dir, { recursive: true, force: true })
}

console.log('[D] 超期清理（保留 90 天）与脱敏读回')
{
  const dir = await mkdtemp(join(tmpdir(), 'mapi-audit-prune-'))
  await mkdir(dir, { recursive: true })
  const now = new Date('2026-12-05T10:00:00')
  const old = new Date(now.getTime() - 200 * 24 * 60 * 60 * 1000)
  await writeFile(join(dir, `audit-${localDay(old)}.jsonl`), '{"action":"old"}\n')
  await writeFile(join(dir, `audit-${localDay(now)}.jsonl`), '{"action":"new"}\n')
  await writeFile(join(dir, 'unrelated.txt'), 'keep me')
  const removed = await pruneAudit({ dir, keepDays: AUDIT_KEEP_DAYS, now })
  eq(removed.length, 1, '删掉 1 个超期文件')
  const left = (await readdir(dir)).sort()
  ok(left.includes(`audit-${localDay(now)}.jsonl`), '今天的保留')
  ok(left.includes('unrelated.txt'), '只删自己写的文件，别的不碰')
  // 脱敏读回：payload 里的 key 不该以明文出现
  await appendAudit({ action: 'gateway.update', payload: { apiKey: 'sk-secret-123', name: 'ok' } }, { dir, now })
  await flushAudit()
  const back = await readAudit({ dir, days: 1, now })
  ok(!JSON.stringify(back).includes('sk-secret-123'), '读回来的内容里没有明文 Key')
  ok(JSON.stringify(back).includes('[REDACTED]'), '是 [REDACTED]')
  await rm(dir, { recursive: true, force: true })
}

// ---------------------------------------------------------------- 端到端
const home = await mkdtemp(join(tmpdir(), 'mapi-audit-e2e-'))
const port = await new Promise((resolve) => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => {
    const p = s.address().port
    s.close(() => resolve(p))
  })
})
const app = spawn(process.execPath, ['daemon/index.js', '--port', String(port)], {
  cwd: ROOT,
  env: { ...process.env, MANAGE_API_HOME: home },
  stdio: 'ignore',
})
let exitCode = 1
try {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/api/health`)).ok) break
    } catch {}
    await sleep(250)
  }
  const post = (p, b) =>
    fetch(`http://127.0.0.1:${port}${p}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    })
  const patch = (p, b) =>
    fetch(`http://127.0.0.1:${port}${p}`, {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(b),
    })

  console.log('[E] 端到端：写操作留痕、GET 不留痕')
  {
    const created = await post('/api/providers', { name: '审计测试站', baseUrl: 'http://127.0.0.1:9/v1' })
    eq(created.status, 200, '新增站点成功')
    const st = await created.json()
    const pid = st.providers.find((x) => x.name === '审计测试站')?.id
    ok(Boolean(pid), '拿到 providerId')
    // 再改一次名字（写操作），中间夹一次 GET
    const renamed = await patch(`/api/providers/${pid}`, { name: '审计测试站2' })
    eq(renamed.status, 200, '改名成功')
    await fetch(`http://127.0.0.1:${port}/api/state`).then((r) => r.json())
    await sleep(300)
    const list = await fetch(`http://127.0.0.1:${port}/api/audit?days=1&limit=50`).then((r) => r.json())
    const entries = list.entries || []
    ok(entries.length >= 2, `至少记了两次写操作（${entries.length}）`)
    ok(entries.every((x) => String(x.action || '') !== 'state.update'), 'GET /api/state 没有被记')
    const create = entries.find((x) => x.action === 'provider.create')
    ok(Boolean(create), '有新站点的 create 记录')
    // 新建站点的 id 是服务端生成的，请求体里没有 → target 靠 payload.name 定位；
    // 紧随其后的改名请求带路径 id，target 里就有 providerId（上一条断言已覆盖）
    eq(create?.payload?.name, '审计测试站', 'create 记录的 payload 里有站名（id 由服务端生成）')
    eq(create?.source, 'panel', '来源默认 panel')
    const update = entries.find((x) => x.action === 'provider.update' && x.target?.providerId === pid)
    ok(Boolean(update), '有改名记录')
    ok(Number.isFinite(update?.ms), '记录了耗时 ms')
  }

  console.log('[F] 失败请求也留痕')
  {
    const bad = await post('/api/credentials', { providerId: 'p_nope', label: 'x', secret: 'y' })
    ok(bad.status >= 400, `非法请求被拒（${bad.status}）`)
    await sleep(300)
    const list = await fetch(`http://127.0.0.1:${port}/api/audit?days=1&limit=50`).then((r) => r.json())
    const fail = (list.entries || []).find((x) => x.ok === false)
    ok(Boolean(fail), '失败也记了一条')
    ok(Boolean(fail?.error), `带错误原文（${String(fail?.error || '').slice(0, 30)}）`)
  }

  console.log('[G] 审计文件落在 ~/.manage-api/audit，不塞进 db.json')
  {
    const dirFiles = await readdir(join(home, 'audit')).catch(() => [])
    ok(dirFiles.some((f) => /^audit-\d{4}-\d{2}-\d{2}\.jsonl$/.test(f)), '审计目录里有当天的 JSONL')
    const dbText = await readFile(join(home, 'db.json'), 'utf8')
    ok(!dbText.includes('provider.create'), 'db.json 里没有审计内容（不拖慢配置读写）')
  }

  exitCode = failed === 0 ? 0 : 1
  console.log(failed === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
} catch (error) {
  console.error('✗ 测试中断：', error?.stack || error)
  exitCode = 1
} finally {
  try {
    app.kill('SIGTERM')
  } catch {}
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
process.exit(exitCode)
