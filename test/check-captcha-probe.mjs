/**
 * 新站验证码类型自动识别（只读探测 + 异步回填）。
 *
 * 钉住：
 *   1. sub2api /api/v1/settings/public 与 one-api /api/settings 两条只读路径
 *   2. turnstile_enabled=true → turnstile（后台静默）
 *   3. aliyun/tencent captcha=true → image（需人工辅助）
 *   4. 端点通但无验证码字段 → none；404 / 非 JSON / 超时 → null（留空，不猜）
 *   5. 只填空，不覆盖用户手动标注；探测不到留空
 *   6. 三个触发点（建站 / 导入会话 / 浏览器同步）+ daemon 启动兜底都接了后台探测
 *   7. 不阻塞建站：后台调用同步返回
 */
import http from 'node:http'
import { createServer } from 'node:net'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const home = await mkdtemp(join(tmpdir(), 'mapi-captcha-probe-'))
process.env.MANAGE_API_HOME = home

let failed = 0
const ok = (cond, label, extra) => {
  if (cond) console.log(`  ✓ ${label}`)
  else { failed += 1; console.error(`  ✗ ${label}${extra ? `  ← ${extra}` : ''}`) }
}
const freePort = () => new Promise((res) => {
  const s = createServer()
  s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)) })
})

let mode = 'turnstile'
let hits = { sub: 0, one: 0 }
const site = http.createServer((req, res) => {
  const send = (code, body, type = 'application/json') => {
    res.writeHead(code, { 'Content-Type': type })
    res.end(typeof body === 'string' ? body : JSON.stringify(body))
  }
  if (req.url === '/api/v1/settings/public') {
    hits.sub += 1
    if (mode === '404') return send(404, { error: 'not found' })
    if (mode === 'html') return send(200, '<!doctype html><html>后台</html>', 'text/html')
    if (mode === 'one-only') return send(404, { error: 'not found' })
    if (mode === 'aliyun') return send(200, { success: true, data: { aliyun_captcha_enabled: true, turnstile_enabled: false } })
    if (mode === 'tencent') return send(200, { success: true, data: { tencent_captcha_enabled: true } })
    if (mode === 'none') return send(200, { success: true, data: { site_name: '某站', register_enabled: true } })
    return send(200, { success: true, data: { turnstile_enabled: true } }) // turnstile
  }
  if (req.url === '/api/settings') {
    hits.one += 1
    if (mode === 'one-only') return send(200, { success: true, data: { captcha_enabled: true } })
    return send(404, { error: 'not found' })
  }
  return send(404, { error: 'not found' })
})

const port = await freePort()
await new Promise((r) => site.listen(port, '127.0.0.1', r))
const baseUrl = `http://127.0.0.1:${port}/v1`

let exit = 1
try {
  const store = await import('../core/store/store.js')
  const inv = await import('../core/model/inventory.js')

  console.log('[1] 只读探测各分支')
  const probe = (m) => { mode = m; return inv.probeCaptchaKind({ baseUrl, timeoutMs: 1500 }) }
  ok(await probe('turnstile') === 'turnstile', 'turnstile_enabled=true → turnstile')
  ok(await probe('aliyun') === 'image', 'aliyun_captcha_enabled=true → image')
  ok(await probe('tencent') === 'image', 'tencent_captcha_enabled=true → image')
  ok(await probe('none') === 'none', '端点通、无验证码字段 → none')
  ok(await probe('404') === null, '两个端点都 404 → null（留空不猜）')
  ok(await probe('html') === null, '返回非 JSON → null（不猜）')
  ok(await probe('one-only') === 'image', 'sub2api 端点不存在时回落 /api/settings → image')
  ok(hits.sub > 0 && hits.one >= 1, `两条路径都实际请求过（sub=${hits.sub}, one=${hits.one}）`)

  console.log('[2] 回填只填空、不覆盖、探测不到留空')
  await store.mutate((db) => {
    db.providers.push({ id: 'p_empty', name: '空站', baseUrl, kind: 'sub2api' })
    db.providers.push({ id: 'p_marked', name: '已标注站', baseUrl, kind: 'sub2api', captchaKind: 'slider' })
  })
  mode = 'turnstile'
  const r1 = await inv.probeAndFillCaptchaKind('p_empty')
  ok(r1.updated === 1 && r1.kind === 'turnstile', `空站被填 turnstile（${JSON.stringify(r1)}）`)
  const r2 = await inv.probeAndFillCaptchaKind('p_marked')
  ok(r2.updated === 0 && r2.skipped === 'already-set', `已标注 slider 不被覆盖（${JSON.stringify(r2)}）`)
  ok((await store.readDb()).providers.find((p) => p.id === 'p_marked').captchaKind === 'slider', '库里 captchaKind 仍是 slider')
  await store.mutate((db) => {
    // 用一个没人监听的端口：连接失败 → 探测返回 null，留空
    db.providers.push({ id: 'p_unknown', name: '探不到站', baseUrl: 'http://127.0.0.1:1/v1', kind: 'sub2api' })
  })
  mode = 'turnstile'
  const r3 = await inv.probeAndFillCaptchaKind('p_unknown')
  ok(r3.updated === 0 && r3.skipped === 'undetected', `探不到留空（${JSON.stringify(r3)}）`)
  ok((await store.readDb()).providers.find((p) => p.id === 'p_unknown').captchaKind == null, '库里 captchaKind 仍为空')

  console.log('[3] 不阻塞建站：后台调用同步返回')
  mode = 'turnstile'
  const started = Date.now()
  const bg = inv.probeCaptchaKindInBackground('p_empty')
  const elapsed = Date.now() - started
  await bg.catch(() => {})
  ok(elapsed < 500, `后台调用 ${elapsed}ms 内返回（未等网络）`)

  console.log('[4] 三个触发钩子 + 启动兜底都接上了')
  const serverSrc = await readFile(new URL('../daemon/server.js', import.meta.url), 'utf8')
  const daemonSrc = await readFile(new URL('../daemon/index.js', import.meta.url), 'utf8')
  const invSrc = await readFile(new URL('../core/model/inventory.js', import.meta.url), 'utf8')
  const count = (str, re) => (str.match(re) || []).length
  ok(count(serverSrc, /inv\.probeCaptchaKindInBackground\(/g) === 3,
    `建站/导入/同步三处都调了后台探测（${count(serverSrc, /inv\.probeCaptchaKindInBackground\(/g)} 处）`)
  ok(daemonSrc.includes('probeAllCaptchaKinds'), 'daemon 启动接了空 captchaKind 兜底探测')
  ok(invSrc.includes('captchaKind: p.captchaKind || null'), 'publicProvider 暴露 captchaKind')
  ok(/const declared = provider && provider\.captchaKind/.test(invSrc), 'tier4Of 用 captchaKind 优先判档')

  exit = failed === 0 ? 0 : 1
  console.log(exit === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
} catch (error) {
  console.error('✗ 中断：', error?.stack || error)
} finally {
  try { site.close() } catch {}
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
process.exit(exit)
