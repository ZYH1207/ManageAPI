/**
 * 「本请求钉住某站」验证（端到端，自带 mock 上游 + 临时数据目录）。
 *
 * 现场：DS Bot 插件把模型按站点展开成「模型名 · 站点名」，用户点哪一行，这一单就
 * **只准走那家**。带请求头 `x-manageapi-pin-provider: <providerId>`。
 *
 * 钉住六件事（前四条是需求，后两条是副作用守门）：
 *   1. 钉住的站可用 → 这一单只打到它，另一家一次请求都收不到
 *   2. 钉住的站不可用 → 报 pin_unavailable（503），且**绝不换站**（另一家零请求）
 *   3. 不带头 → 行为与改动前一致：网关照自己的排序派活，没有额外 503
 *   4. 未知 providerId → 400（客户端拼错了，不是站点问题，不能报成 503）
 *   5. 头不合法（带空格/中文/超长）→ 400，别让它进到路由里
 *   6. /v1/models 每个模型带 providerIds / providerNames（只有 id 与站名，没有 Key），
 *      且只列真正可路由的站（暂停的站不出现）
 *
 * 用法：node test/check-pin-provider.mjs
 */
import { spawn } from 'node:child_process'
import { createServer } from 'node:net'
import http from 'node:http'
import { mkdtemp, readFile, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const KEY = 'sk-mapi-pin0000000000000000000000000'

let failed = 0
function ok(cond, label, extra) {
  if (cond) console.log(`  ✓ ${label}`)
  else {
    failed += 1
    console.error(`  ✗ ${label}${extra ? `  ← ${extra}` : ''}`)
  }
}
const eq = (actual, expected, label) => ok(actual === expected, `${label}（实际 ${actual}）`)

const freePort = () =>
  new Promise((resolve) => {
    const s = createServer()
    s.listen(0, '127.0.0.1', () => {
      const p = s.address().port
      s.close(() => resolve(p))
    })
  })

// ------------------------------------------------------------ mock 上游
// 每个站一个实例，各自记自己收到了几次请求：这是「有没有偷偷换站」唯一的硬证据。
function makeUpstream(tag) {
  const hits = { tag, count: 0, bodies: [] }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      // /v1/models 也打一下就记，但不算「派活」——下面只看 chat/completions
      hits.count += 1
      hits.bodies.push(raw)
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(
        JSON.stringify({
          id: `chatcmpl-${tag}`,
          object: 'chat.completion',
          created: Math.floor(Date.now() / 1000),
          model: 'test-model',
          choices: [{ index: 0, message: { role: 'assistant', content: `来自${tag}` }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
        }),
      )
    })
  })
  return { hits, server }
}

const upA = makeUpstream('甲')
const upB = makeUpstream('乙')
const upDead = makeUpstream('丙') // 丙站暂停，一次都不该被打到
for (const u of [upA, upB, upDead]) await new Promise((r) => u.server.listen(0, '127.0.0.1', r))

const home = await mkdtemp(join(tmpdir(), 'mapi-pin-'))
const APP_PORT = await freePort()
const app = spawn(process.execPath, ['daemon/index.js', '--port', String(APP_PORT)], {
  cwd: ROOT,
  env: { ...process.env, MANAGE_API_HOME: home },
  stdio: 'ignore',
})

let exitCode = 1
try {
  let healthy = false
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(`http://127.0.0.1:${APP_PORT}/api/health`)).ok) {
        healthy = true
        break
      }
    } catch {}
    await sleep(250)
  }
  if (!healthy) throw new Error(`daemon 没起来（端口 ${APP_PORT}）`)

  const apiPost = (path, body) =>
    fetch(`http://127.0.0.1:${APP_PORT}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    }).then((r) => r.json())

  // ---- 预置三家站 + 三条供给 + 一把网关 Key
  const st0 = await apiPost('/api/providers', { name: '甲站', baseUrl: `http://127.0.0.1:${upA.server.address().port}/v1` })
  const pA = st0.providers.find((x) => x.name === '甲站')
  await apiPost('/api/providers', { name: '乙站', baseUrl: `http://127.0.0.1:${upB.server.address().port}/v1` })
  await apiPost('/api/providers', { name: '丙站', baseUrl: `http://127.0.0.1:${upDead.server.address().port}/v1` })
  const st1 = await fetch(`http://127.0.0.1:${APP_PORT}/api/state`).then((r) => r.json())
  const pB = st1.providers.find((x) => x.name === '乙站')
  const pC = st1.providers.find((x) => x.name === '丙站')
  for (const p of [pA, pB, pC]) await apiPost('/api/credentials', { providerId: p.id, label: 'k', secret: 'test-key', group: 'g' })

  const dbPath = join(home, 'db.json')
  const db = JSON.parse(await readFile(dbPath, 'utf8'))
  const credOf = (pid) => db.credentials.find((c) => c.providerId === pid)?.id || null
  // 甲贵、乙便宜：不带头时网关自己会挑乙（价格键），钉住甲时必须还是甲
  db.offers = [
    {
      id: 'o_a', providerId: pA.id, credentialId: credOf(pA.id), upstreamName: 'test-model', modelKey: 'test-model',
      group: 'g', priceUnit: 'per_mtok', inPrice: 4, outPrice: 12, currency: 'CNY', ratio: 1,
    },
    {
      id: 'o_b', providerId: pB.id, credentialId: credOf(pB.id), upstreamName: 'test-model', modelKey: 'test-model',
      group: 'g', priceUnit: 'per_mtok', inPrice: 1, outPrice: 4, currency: 'CNY', ratio: 1,
    },
    {
      id: 'o_c', providerId: pC.id, credentialId: credOf(pC.id), upstreamName: 'test-model', modelKey: 'test-model',
      group: 'g', priceUnit: 'per_mtok', inPrice: 0.5, outPrice: 2, currency: 'CNY', ratio: 1,
    },
  ]
  // 丙站暂停：它是最便宜的一条，正好用来验「钉住的站不可用时报错、不偷换到甲乙」
  const paused = db.providers.find((p) => p.id === pC.id)
  paused.paused = true
  db.settings.gateway = {
    enabled: true,
    keys: [
      {
        id: 'gk_pin', name: 'pin-test', key: KEY, enabled: true,
        monthlyTokenLimit: null, note: '', createdAt: new Date().toISOString(),
      },
    ],
  }
  await writeFile(dbPath, JSON.stringify(db))
  for (let i = 0; i < 40; i++) {
    const s = await fetch(`http://127.0.0.1:${APP_PORT}/api/state`).then((r) => r.json()).catch(() => null)
    if ((s?.gateway?.keys || []).some((k) => k.key === KEY)) break
    await sleep(250)
  }

  const chat = (headers = {}) =>
    fetch(`http://127.0.0.1:${APP_PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, ...headers },
      body: JSON.stringify({ model: 'test-model', stream: false, messages: [{ role: 'user', content: 'hi' }] }),
    })
  const totalHits = () => upA.hits.count + upB.hits.count + upDead.hits.count

  // ---------------------------------------------------------------- [1] 模型清单
  console.log('[1] /v1/models 带站点展开信息')
  {
    const list = await (await fetch(`http://127.0.0.1:${APP_PORT}/v1/models`, { headers: { Authorization: `Bearer ${KEY}` } })).json()
    const entry = (list.data || []).find((m) => m.id === 'test-model')
    ok(entry, '清单里有 test-model')
    ok(Array.isArray(entry.providerIds) && entry.providerIds.length === 2, `providerIds 恰好两条可用站（实际 ${JSON.stringify(entry.providerIds)}）`)
    ok(!entry.providerIds.includes(pC.id), '暂停的丙站不在 providerIds 里')
    ok(
      Array.isArray(entry.providerNames) && entry.providerNames.includes('甲站') && entry.providerNames.includes('乙站'),
      `providerNames 是站名（实际 ${JSON.stringify(entry.providerNames)}）`,
    )
    eq(entry.providers, 2, 'providers 计数与 providerIds 长度一致')
    const raw = JSON.stringify(list)
    ok(!/test-key|sk-[A-Za-z0-9]{8,}/.test(raw.replace(KEY, '')), '清单里不含任何 Key 原文')
  }

  // ---------------------------------------------------------------- [2] 钉住可用站
  console.log('[2] 钉住甲站（比乙贵）：这一单只打甲')
  {
    const before = { a: upA.hits.count, b: upB.hits.count, c: upDead.hits.count }
    const res = await chat({ 'x-manageapi-pin-provider': pA.id })
    const body = await res.json().catch(() => ({}))
    eq(res.status, 200, '钉住的价格更贵的甲站，请求仍然成功（不因贵被拒）')
    eq(upA.hits.count - before.a, 1, '甲站收到 1 次请求')
    eq(upB.hits.count - before.b, 0, '乙站零请求（没被自动排序抢走）')
    eq(upDead.hits.count - before.c, 0, '暂停的丙站零请求')
    ok(
      body?.choices?.[0]?.message?.content === '来自甲',
      `返回的是甲站的回答（实际「${body?.choices?.[0]?.message?.content}」）`,
    )
  }

  // ---------------------------------------------------------------- [3] 钉住不可用站
  console.log('[3] 钉住已暂停的丙站：报 pin_unavailable，绝不换站')
  {
    const before = { a: upA.hits.count, b: upB.hits.count, c: upDead.hits.count }
    const res = await chat({ 'x-manageapi-pin-provider': pC.id })
    const body = await res.json().catch(() => ({}))
    eq(res.status, 503, '状态码 503')
    eq(body?.error?.type, 'pin_unavailable', 'error.type = pin_unavailable')
    ok(String(body?.error?.message || '').includes('被钉住的站点当前不可用'), '文案说清是「钉住的站不可用」')
    ok(String(body?.error?.message || '').includes('不会自动换到别的站'), '文案说清「不回退」')
    eq(upA.hits.count - before.a, 0, '甲站零请求（没有偷偷回退）')
    eq(upB.hits.count - before.b, 0, '乙站零请求（没有偷偷回退）')
    eq(upDead.hits.count - before.c, 0, '丙站也没被打到（它本来就没有可用供给）')
  }

  // ---------------------------------------------------------------- [4] 未知 providerId
  console.log('[4] 未知 providerId：400，不是 503')
  {
    const before = totalHits()
    const res = await chat({ 'x-manageapi-pin-provider': 'p_not_exist_0001' })
    const body = await res.json().catch(() => ({}))
    eq(res.status, 400, '状态码 400')
    ok(String(body?.error?.message || '').includes('不存在'), '文案说「站点不存在」')
    eq(totalHits(), before, '一次上游都没打')
  }

  // ---------------------------------------------------------------- [5] 非法头
  console.log('[5] 非法头：400，不进路由')
  {
    // 中文/超长非 ASCII 的头在 Node 客户端就发不出去（ByteString 限制），所以这里只钉
    // 那些**真能到达服务端**的坏形状：空格、点号、超长。
    for (const bad of ['has space', 'a.b', 'x'.repeat(80)]) {
      const before = totalHits()
      const res = await chat({ 'x-manageapi-pin-provider': bad })
      eq(res.status, 400, `头「${bad.slice(0, 12)}…」被拒 400`)
      eq(totalHits(), before, `头「${bad.slice(0, 12)}…」一次上游都没打`)
    }
  }

  // ---------------------------------------------------------------- [6] 不带头
  console.log('[6] 不带头：与改动前一致，网关自己派活')
  {
    const before = { a: upA.hits.count, b: upB.hits.count, c: upDead.hits.count }
    const res = await chat()
    const body = await res.json().catch(() => ({}))
    eq(res.status, 200, '不带头仍然 200')
    ok(body?.choices?.[0]?.message?.content, '有正常回答')
    eq(upA.hits.count + upB.hits.count - before.a - before.b, 1, '恰好一个站收到请求（没重复派活）')
    // 丙站是暂停状态，但**它的端口仍可能收到后台的余额同步/探针**（那些是后台任务，
    // 不是这一单派的活）。所以这里必须用增量断言，别用绝对 0——否则测的是后台节奏。
    eq(upDead.hits.count - before.c, 0, '暂停的丙站没被这一单打到')
    // 甲贵乙便宜：不带头时该按网关自己的口径去乙，而不是被上一单的钉住「记住」
    eq(upB.hits.count - before.b, 1, '不带头时打到更便宜的乙站（钉住不粘手）')
  }

  // ---------------------------------------------------------------- [7] Anthropic 入口同样认头
  console.log('[7] Anthropic 入口（/v1/messages）同样认这个头')
  {
    const before = { a: upA.hits.count, b: upB.hits.count }
    const res = await fetch(`http://127.0.0.1:${APP_PORT}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': KEY,
        'anthropic-version': '2023-06-01',
        'x-manageapi-pin-provider': pA.id,
      },
      body: JSON.stringify({ model: 'test-model', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    })
    eq(res.status, 200, 'Anthropic 入口 200')
    eq(upA.hits.count - before.a, 1, 'A 站收到 1 次')
    eq(upB.hits.count - before.b, 0, '乙站零请求')
    const res2 = await fetch(`http://127.0.0.1:${APP_PORT}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': KEY,
        'anthropic-version': '2023-06-01',
        'x-manageapi-pin-provider': pC.id,
      },
      body: JSON.stringify({ model: 'test-model', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    })
    const body2 = await res2.json().catch(() => ({}))
    eq(res2.status, 503, 'Anthropic 入口也回 503')
    // Anthropic 的 error.type 是**封闭枚举**（SDK 只认那几种，见 core/gateway/anthropic-wire.js
    // #anthropicErrorType），自定义类型会被归到 api_error。这是协议要求，不是丢信息：
    // 「被钉住的站不可用」这句话在 message 里，客户端照样能显示给人看。
    eq(body2?.error?.type, 'api_error', 'Anthropic 信封 type 归入协议内的 api_error')
    ok(String(body2?.error?.message || '').includes('被钉住的站点当前不可用'), 'Anthropic 信封的 message 说清是钉住的站不可用')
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
  for (const u of [upA, upB, upDead]) {
    try {
      u.server.close()
    } catch {}
  }
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
process.exit(exitCode)
