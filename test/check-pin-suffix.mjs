/**
 * 「模型名后缀钉站」验证（端到端，自带 mock 上游 + 临时数据目录）。
 *
 * 静态配置块里的「模型 × 站点」条目 id 是 `<真实模型名>:<providerId 后 8 位>`，
 * 请求由宿主官方 pi-ai 路由直连网关（不经过插件），所以后缀必须由网关自己认：
 *   1. 带后缀只打对应站，上游收到的 model 必须是剥掉后缀的真实名
 *   2. 后缀查不到站 → 400 且有说明（不许静默退化成不钉住）
 *   3. 不带后缀 → 与改动前逐字节一致
 *   4. 头与后缀指向不同站 → 400（不猜）
 *   5. Anthropic 入口同样生效
 *   6. 后缀指向暂停站 → pin_unavailable 503，绝不换站
 *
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

// 只认原生 /responses 的站：chat 请求必须在这里被翻成 Responses 形状
function makeResponsesUpstream(tag) {
  const hits = { tag, count: 0, bodies: [], paths: [] }
  const server = http.createServer((req, res) => {
    let raw = ''
    req.on('data', (c) => (raw += c))
    req.on('end', () => {
      hits.count += 1
      hits.bodies.push(raw)
      hits.paths.push(req.url)
      const body = (() => { try { return JSON.parse(raw || '{}') } catch { return {} } })()
      // 兼容层典型坑：一个 delta 都不发，只在终态给完整 output
      if (body.model === 'terminal-model' && body.stream === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ type: 'response.created', response: { id: 'r2', object: 'response' } })}\n\n`)
        res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'r2', object: 'response', status: 'completed', output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text: '终态兜底' }] }], usage: { input_tokens: 1, output_tokens: 1 } } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      // 视觉模型：输入要收到 input_image，输出要带 output_image 供还原
      if (body.model === 'image-model') {
        res.writeHead(200, { 'Content-Type': 'application/json' })
        res.end(JSON.stringify({
          id: 'resp-img', object: 'response', status: 'completed', model: body.model,
          output: [{ type: 'message', role: 'assistant', content: [
            { type: 'output_text', text: '看到了图' },
            { type: 'output_image', image_url: 'http://x/render.png' },
          ] }],
          usage: { input_tokens: 5, output_tokens: 3 },
        }))
        return
      }
      const text = `来自${tag}`
      if (body.stream === true) {
        res.writeHead(200, { 'Content-Type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ type: 'response.created', response: { id: 'r1', object: 'response' } })}\n\n`)
        res.write(`data: ${JSON.stringify({ type: 'response.output_text.delta', delta: text })}\n\n`)
        res.write(`data: ${JSON.stringify({ type: 'response.completed', response: { id: 'r1', object: 'response', status: 'completed', usage: { input_tokens: 3, output_tokens: 2 } } })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
        return
      }
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({
        id: 'resp1', object: 'response', status: 'completed', model: body.model,
        output: [{ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] }],
        usage: { input_tokens: 3, output_tokens: 2, total_tokens: 5 },
      }))
    })
  })
  return { hits, server }
}

const upR = makeResponsesUpstream('响')
await new Promise((r) => upR.server.listen(0, '127.0.0.1', r))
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
  const stR = await apiPost('/api/providers', { name: '响站', baseUrl: `http://127.0.0.1:${upR.server.address().port}/v1` })
  const pR = stR.providers.find((x) => x.name === '响站')
  for (const p of [pA, pB, pC, pR]) await apiPost('/api/credentials', { providerId: p.id, label: 'k', secret: 'test-key', group: 'g' })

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
    {
      id: 'o_w', providerId: pA.id, credentialId: credOf(pA.id), upstreamName: 'weird:name', modelKey: 'weird:name',
      group: 'g', priceUnit: 'per_mtok', inPrice: 4, outPrice: 12, currency: 'CNY', ratio: 1,
    },
    {
      id: 'o_r', providerId: pR.id, credentialId: credOf(pR.id), upstreamName: 'test-model', modelKey: 'test-model',
      group: 'g', priceUnit: 'per_mtok', inPrice: 2, outPrice: 6, currency: 'CNY', ratio: 1,
      upstreamProtocol: 'responses',
    },
    {
      id: 'o_t', providerId: pR.id, credentialId: credOf(pR.id), upstreamName: 'terminal-model', modelKey: 'terminal-model',
      group: 'g', priceUnit: 'per_mtok', inPrice: 2, outPrice: 6, currency: 'CNY', ratio: 1,
      upstreamProtocol: 'responses',
    },
    {
      id: 'o_i', providerId: pR.id, credentialId: credOf(pR.id), upstreamName: 'image-model', modelKey: 'image-model',
      group: 'g', priceUnit: 'per_mtok', inPrice: 2, outPrice: 6, currency: 'CNY', ratio: 1,
      upstreamProtocol: 'responses',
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
      {
        id: 'gk_limited', name: 'limited', key: 'sk-limited-key', enabled: true,
        monthlyTokenLimit: null, modelAccess: { enabled: true, models: ['weird:name'] },
        note: '', createdAt: new Date().toISOString(),
      },
    ],
  }
  // 把四家的 providerId 换成固定值，并写死可读短码（这就是「模型 × 站点」id 的后缀）。
  // 同时改 credentials / offers 的引用，保持数据自洽。
  const ID_A = 'p_provider_a'
  const ID_B = 'p_provider_b'
  const ID_C = 'p_provider_c'
  const ID_R = 'p_provider_r'
  const remap = new Map([[pA.id, ID_A], [pB.id, ID_B], [pC.id, ID_C], [pR.id, ID_R]])
  for (const pr of db.providers) if (remap.has(pr.id)) pr.id = remap.get(pr.id)
  for (const c of db.credentials) if (remap.has(c.providerId)) c.providerId = remap.get(c.providerId)
  for (const o of db.offers) if (remap.has(o.providerId)) o.providerId = remap.get(o.providerId)
  const SLUGS = new Map([[ID_A, 'jia'], [ID_B, 'yi'], [ID_C, 'bing'], [ID_R, 'xiang']])
  for (const pr of db.providers) if (SLUGS.has(pr.id)) pr.slug = SLUGS.get(pr.id)
  await writeFile(dbPath, JSON.stringify(db))
  for (let i = 0; i < 40; i++) {
    const s = await fetch(`http://127.0.0.1:${APP_PORT}/api/state`).then((r) => r.json()).catch(() => null)
    if ((s?.gateway?.keys || []).some((k) => k.key === KEY)) break
    await sleep(250)
  }

  const chat = (headers = {}, model = 'test-model', messages = [{ role: 'user', content: 'hi' }], extra = {}) =>
    fetch(`http://127.0.0.1:${APP_PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, ...headers },
      body: JSON.stringify({ model, stream: false, messages, ...extra }),
    })
  const totalHits = () => upA.hits.count + upB.hits.count + upDead.hits.count

  // ---------------------------------------------------------------- [1] 模型清单
  console.log('[1] /v1/models 带站点展开信息')
  {
    const list = await (await fetch(`http://127.0.0.1:${APP_PORT}/v1/models`, { headers: { Authorization: `Bearer ${KEY}` } })).json()
    const entry = (list.data || []).find((m) => m.id === 'test-model')
    ok(entry, '清单里有 test-model')
    ok(Array.isArray(entry.providerIds) && entry.providerIds.length === 3, `providerIds 恰好三条可用站（实际 ${JSON.stringify(entry.providerIds)}）`)
    ok(!entry.providerIds.includes(pC.id), '暂停的丙站不在 providerIds 里')
    ok(
      Array.isArray(entry.providerNames) && entry.providerNames.includes('甲站') && entry.providerNames.includes('乙站') && entry.providerNames.includes('响站'),
      `providerNames 是站名（实际 ${JSON.stringify(entry.providerNames)}）`,
    )
    eq(entry.providers, 3, 'providers 计数与 providerIds 长度一致')
    const raw = JSON.stringify(list)
    ok(!/test-key|sk-[A-Za-z0-9]{8,}/.test(raw.replace(KEY, '')), '清单里不含任何 Key 原文')
  }

  const lastModelOf = (hits) => {
    const raw = hits.bodies[hits.bodies.length - 1] || ''
    try { return JSON.parse(raw).model } catch { return '' }
  }

  // ---------------------------------------------------------------- [2] 后缀钉住可用站
  console.log('[2] 模型名后缀：只打对应站，上游收到真实模型名')
  {
    const before = { a: upA.hits.count, b: upB.hits.count, c: upDead.hits.count }
    const res = await chat({}, 'test-model:jia')
    const body = await res.json().catch(() => ({}))
    eq(res.status, 200, '带后缀请求 200')
    eq(upA.hits.count - before.a, 1, '甲站收到 1 次请求')
    eq(upB.hits.count - before.b, 0, '乙站零请求（没被更便宜的站抢走）')
    eq(upDead.hits.count - before.c, 0, '暂停的丙站零请求')
    ok(body?.choices?.[0]?.message?.content === '来自甲', `返回甲站回答（实际「${body?.choices?.[0]?.message?.content}」）`)
    eq(lastModelOf(upA.hits), 'test-model', '上游收到的 model 已剥掉后缀')
  }

  // ---------------------------------------------------------------- [3] 后缀查不到站
  console.log('[3] 后缀查不到站：400 且说明原因，一次上游都不打')
  {
    const before = totalHits()
    const res = await chat({}, 'test-model:nosuch')
    const body = await res.json().catch(() => ({}))
    eq(res.status, 400, '状态码 400')
    ok(String(body?.error?.message || '').includes('短码不存在'), '文案说「站点短码不存在」')
    ok(String(body?.error?.message || '').includes('不钉住') || String(body?.error?.message || '').includes('已拒绝'), '文案说清不许退化成不钉住')
    eq(totalHits(), before, '一次上游都没打')
  }

  // ---------------------------------------------------------------- [4] 头与后缀矛盾
  console.log('[4] 头与后缀指向不同站：400，不猜')
  {
    const before = totalHits()
    const res = await chat({ 'x-manageapi-pin-provider': ID_B }, 'test-model:jia')
    const body = await res.json().catch(() => ({}))
    eq(res.status, 400, '状态码 400')
    ok(String(body?.error?.message || '').includes('不一致'), '文案说「不一致」')
    eq(totalHits(), before, '一次上游都没打')
  }

  // ---------------------------------------------------------------- [5] 无后缀零变化
  console.log('[5] 不带后缀：与改动前一致（网关自己派活）')
  {
    const before = { a: upA.hits.count, b: upB.hits.count, c: upDead.hits.count }
    const res = await chat({}, 'test-model')
    const body = await res.json().catch(() => ({}))
    eq(res.status, 200, '不带后缀仍然 200')
    eq(upB.hits.count - before.b, 1, '按价格挑更便宜的乙站（行为未变）')
    eq(upDead.hits.count - before.c, 0, '暂停的丙站没被打到')
    eq(upA.hits.count - before.a, 0, '甲站没被派活')
    ok(body?.choices?.length === 1, '有正常回答')
    eq(lastModelOf(upB.hits), 'test-model', '上游收到的仍是原模型名（零变化）')
  }

  // ---------------------------------------------------------------- [6] Anthropic 入口
  console.log('[6] Anthropic 入口（/v1/messages）：后缀同样生效')
  {
    const before = { a: upA.hits.count, b: upB.hits.count }
    const res = await fetch(`http://127.0.0.1:${APP_PORT}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': KEY,
        'anthropic-version': '2023-06-01',
      },
      body: JSON.stringify({ model: 'test-model:jia', max_tokens: 64, messages: [{ role: 'user', content: 'hi' }] }),
    })
    eq(res.status, 200, 'Anthropic 入口 200')
    eq(upA.hits.count - before.a, 1, '甲站收到 1 次')
    eq(upB.hits.count - before.b, 0, '乙站零请求')
    eq(lastModelOf(upA.hits), 'test-model', 'Anthropic 上游收到的 model 也无后缀')
  }

  // ---------------------------------------------------------------- [7] 后缀指向暂停站
  console.log('[7] 后缀指向已暂停的丙站：pin_unavailable 503，绝不换站')
  {
    const before = { a: upA.hits.count, b: upB.hits.count, c: upDead.hits.count }
    const res = await chat({}, 'test-model:bing')
    const body = await res.json().catch(() => ({}))
    eq(res.status, 503, '状态码 503')
    eq(body?.error?.type, 'pin_unavailable', 'error.type = pin_unavailable')
    eq(upA.hits.count - before.a, 0, '甲站零请求')
    eq(upB.hits.count - before.b, 0, '乙站零请求')
    eq(upDead.hits.count - before.c, 0, '丙站也没被打到')
  }

  // ---------------------------------------------------------------- [8] Responses 上游（非流式）
  console.log('[8] chat 客户端 → 只认 /responses 的站：请求翻成 Responses 形状，回包翻回 chat')
  {
    const before = upR.hits.count
    const res = await chat({ 'x-manageapi-pin-provider': ID_R }, 'test-model')
    const body = await res.json().catch(() => ({}))
    eq(res.status, 200, '状态码 200')
    eq(upR.hits.count - before, 1, '响站收到 1 次请求')
    const lastPath = upR.hits.paths[upR.hits.paths.length - 1]
    eq(lastPath, '/v1/responses', '上游路径是 /v1/responses（站 baseURL 带 /v1）')
    const sent = JSON.parse(upR.hits.bodies[upR.hits.bodies.length - 1] || '{}')
    ok(Array.isArray(sent.input) && !Array.isArray(sent.messages), '上游收到的是 Responses 形状（input，无 messages）')
    eq(sent.model, 'test-model', '上游 model 是真实模型名')
    ok(body?.choices?.[0]?.message?.content === '来自响', `回包被翻回 chat.completion（实际「${body?.choices?.[0]?.message?.content}」）`)
    ok(body?.usage?.prompt_tokens === 3 && body?.usage?.completion_tokens === 2, 'usage 从 input/output_tokens 映射')
  }

  // ---------------------------------------------------------------- [9] Responses 上游（流式）
  console.log('[9] Responses 上游流式：delta 翻成 chat chunk，终态带 usage')
  {
    const res = await fetch(`http://127.0.0.1:${APP_PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, 'x-manageapi-pin-provider': ID_R },
      body: JSON.stringify({ model: 'test-model', stream: true, stream_options: { include_usage: true }, messages: [{ role: 'user', content: 'hi' }] }),
    })
    eq(res.status, 200, '状态码 200')
    const raw = await res.text()
    ok(raw.includes('来自响'), '流里出现正文增量')
    ok(raw.includes('chat.completion.chunk'), '事件形状是 Chat chunk')
    ok(raw.includes('"usage"'), '终态带 usage')
  }

  // ---------------------------------------------------------------- [10] 整串本身是合法模型名
  console.log('[10] 冒号属于模型名本身：原样透传，不按后缀剥')
  {
    const before = upA.hits.count
    const res = await chat({}, 'weird:name')
    const body = await res.json().catch(() => ({}))
    eq(res.status, 200, '状态码 200')
    eq(upA.hits.count - before, 1, '甲站收到 1 次')
    eq(JSON.parse(upA.hits.bodies[upA.hits.bodies.length - 1] || '{}').model, 'weird:name', '上游收到原样的 weird:name')
    ok(body?.choices?.[0]?.message?.content === '来自甲', '正常回答')
  }

  // ---------------------------------------------------------------- [11] providerSlugs 平行数组
  console.log('[11] /v1/models 行带 providerSlugs（与 providerIds 同序，值为短码）')
  {
    const list = await (await fetch(`http://127.0.0.1:${APP_PORT}/v1/models`, { headers: { Authorization: `Bearer ${KEY}` } })).json()
    const entry = (list.data || []).find((m) => m.id === 'test-model')
    ok(Array.isArray(entry.providerSlugs) && entry.providerSlugs.length === entry.providerIds.length, 'providerSlugs 与 providerIds 同长')
    ok(JSON.stringify(entry.providerSlugs) === JSON.stringify(['jia', 'yi', 'xiang']), `短码按 providerIds 同序（实际 ${JSON.stringify(entry.providerSlugs)}）`)
  }

  const setExpose = async (expose) =>
    fetch(`http://127.0.0.1:${APP_PORT}/api/gateway/expose`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(expose),
    }).then((r) => r.json())
  const listIds = async () => {
    const list = await (await fetch(`http://127.0.0.1:${APP_PORT}/v1/models`, { headers: { Authorization: `Bearer ${KEY}` } })).json()
    return (list.data || []).map((m) => m.id).sort()
  }

  // ---------------------------------------------------------------- [12] expose mode:all 零变化
  console.log('[12] expose mode:all：清单与改动前逐条一致')
  {
    const before = await listIds()
    const st = await setExpose({ mode: 'all', rules: [] })
    const after = await listIds()
    ok(JSON.stringify(before) === JSON.stringify(after), 'all 模式清单不变')
    ok(st?.gateway?.expose?.mode === 'all', 'state 回传 expose.mode=all')
  }

  // ---------------------------------------------------------------- [13] site 规则
  console.log('[13] expose custom：site 规则只保留该站的供给')
  {
    await setExpose({ mode: 'custom', rules: [{ type: 'site', providerId: ID_A }] })
    const ids = await listIds()
    ok(ids.includes('test-model'), 'test-model 仍在')
    const list = await (await fetch(`http://127.0.0.1:${APP_PORT}/v1/models`, { headers: { Authorization: `Bearer ${KEY}` } })).json()
    const entry = (list.data || []).find((m) => m.id === 'test-model')
    ok(JSON.stringify(entry.providerIds) === JSON.stringify([ID_A]), `只保留甲站（实际 ${JSON.stringify(entry.providerIds)}）`)
    ok(JSON.stringify(entry.providerSlugs) === JSON.stringify(['jia']), 'providerSlugs 跟着过滤')
    ok(ids.includes('weird:name'), '整站规则保留该站上的其它模型（weird:name 也在甲站）')
  }

  // ---------------------------------------------------------------- [14] group 规则
  console.log('[14] expose custom：group 规则按 站+分组')
  {
    // 把乙站那条换到 g2 分组，验证只看分组
    const dbPathNow = null
    await setExpose({ mode: 'custom', rules: [{ type: 'group', providerId: ID_B, group: 'g' }] })
    const list = await (await fetch(`http://127.0.0.1:${APP_PORT}/v1/models`, { headers: { Authorization: `Bearer ${KEY}` } })).json()
    const entry = (list.data || []).find((m) => m.id === 'test-model')
    ok(JSON.stringify(entry.providerIds) === JSON.stringify([ID_B]), `只保留乙站分组 g（实际 ${JSON.stringify(entry.providerIds)}）`)
    void dbPathNow
  }

  // ---------------------------------------------------------------- [15] model 规则
  console.log('[15] expose custom：model 规则按模型身份键')
  {
    await setExpose({ mode: 'custom', rules: [{ type: 'model', modelKey: 'test-model' }] })
    const ids = await listIds()
    ok(ids.includes('test-model'), 'test-model 在')
    ok(!ids.includes('weird:name'), 'weird:name 被隐藏')
    const list = await (await fetch(`http://127.0.0.1:${APP_PORT}/v1/models`, { headers: { Authorization: `Bearer ${KEY}` } })).json()
    const entry = (list.data || []).find((m) => m.id === 'test-model')
    ok(entry.providerIds.length === 3, `该模型的全部站变体都在（实际 ${entry.providerIds.length}）`)
  }

  // ---------------------------------------------------------------- [16] key 规则
  console.log('[16] expose custom：key 规则 = 该 Key 的 modelAccess 允许的模型')
  {
    const st = await setExpose({ mode: 'custom', rules: [{ type: 'key', keyId: 'gk_limited' }] })
    ok(st?.gateway?.expose?.rules?.[0]?.type === 'key', 'state 回传 key 规则')
    const ids = await listIds()
    ok(ids.includes('weird:name'), 'gk_limited 允许的 weird:name 可见')
    ok(!ids.includes('test-model'), 'gk_limited 未允许的 test-model 被隐藏')
  }

  // ---------------------------------------------------------------- [17] expose 失效 key
  console.log('[17] expose 只引用不存在的 Key：不返回空列表（按全部）')
  {
    await setExpose({ mode: 'custom', rules: [{ type: 'key', keyId: 'gk_deleted' }] })
    const ids = await listIds()
    ok(ids.length > 0, `失效 key 规则不把列表清空（实际 ${ids.length} 条）`)
    await setExpose({ mode: 'custom', rules: [{ type: 'site', providerId: 'p_deleted_site' }] })
    const siteIds = await listIds()
    ok(siteIds.length > 0, `已删除站点的规则也不把列表清空（实际 ${siteIds.length} 条）`)
  }

  // ---------------------------------------------------------------- [18] Responses 终态兜底
  console.log('[18] Responses 上游只发终态 output（无 delta）：chat 客户端仍拿到正文')
  {
    const res = await fetch(`http://127.0.0.1:${APP_PORT}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${KEY}`, 'x-manageapi-pin-provider': ID_R },
      body: JSON.stringify({ model: 'terminal-model', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    const raw = await res.text()
    ok(res.status === 200, '状态码 200')
    ok(raw.includes('终态兜底'), '从 response.completed.output 兜底出正文')
  }

  // ---------------------------------------------------------------- [19] assistant 输入类型
  console.log('[19] chat→Responses：assistant 历史文本用 input_text')
  {
    await chat({ 'x-manageapi-pin-provider': ID_R }, 'test-model', [
      { role: 'system', content: 'S' },
      { role: 'user', content: 'U' },
      { role: 'assistant', content: 'A' },
    ])
    const sent = JSON.parse(upR.hits.bodies[upR.hits.bodies.length - 1] || '{}')
    const assistant = (sent.input || []).find((item) => item.role === 'assistant')
    eq(assistant?.content?.[0]?.type, 'input_text', 'assistant 历史 content 类型是 input_text')
  }

  // ---------------------------------------------------------------- [20] 图片往返
  console.log('[20] chat→Responses：image_url 转 input_image，回包还原 image_url')
  {
    const res = await chat({ 'x-manageapi-pin-provider': ID_R }, 'image-model', [
      { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'http://x/i.png' } }] },
    ])
    const body = await res.json().catch(() => ({}))
    const sent = JSON.parse(upR.hits.bodies[upR.hits.bodies.length - 1] || '{}')
    const parts = (sent.input || []).find((i) => i.role === 'user')?.content || []
    ok(parts.some((p) => p.type === 'input_image' && p.image_url === 'http://x/i.png'), '输入侧 image_url → input_image')
    const content = body?.choices?.[0]?.message?.content
    ok(Array.isArray(content) && content.some((p) => p.type === 'image_url' && p.image_url?.url === 'http://x/render.png'), '回包 image 还原成 chat 的 image_url')
  }

  // ---------------------------------------------------------------- [21] 透传与不塞 4096
  console.log('[21] tool_choice/parallel_tool_calls 透传；没给 max_tokens 不塞 4096')
  {
    await chat({ 'x-manageapi-pin-provider': ID_R }, 'test-model', [{ role: 'user', content: 'hi' }], {
      tools: [{ type: 'function', function: { name: 'f', parameters: { type: 'object', properties: {} } } }],
      tool_choice: 'auto',
      parallel_tool_calls: false,
    })
    const sent = JSON.parse(upR.hits.bodies[upR.hits.bodies.length - 1] || '{}')
    eq(sent.tool_choice, 'auto', 'tool_choice 透传')
    eq(sent.parallel_tool_calls, false, 'parallel_tool_calls 透传')
    ok(!('max_output_tokens' in sent), '没给 max_tokens 时不硬塞 max_output_tokens')
  }

  // ---------------------------------------------------------------- [22] 后缀 400 文案
  console.log('[22] 空 base / 多冒号：400 且文案精确')
  {
    for (const [model, want] of [[':jia', '缺少真实模型名'], ['test-model:jia:extra', '多余内容']]) {
      const before = totalHits()
      const res = await chat({}, model)
      const body = await res.json().catch(() => ({}))
      eq(res.status, 400, `${model} → 400`)
      ok(String(body?.error?.message || '').includes(want), `${model} 文案含「${want}」`)
      eq(totalHits(), before, `${model} 没打上游`)
    }
  }

  // 恢复全部，避免影响后续（本测试最后了，仍保守）
  await setExpose({ mode: 'all', rules: [] })

  exitCode = failed === 0 ? 0 : 1
  console.log(failed === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
} catch (error) {
  console.error('✗ 测试中断：', error?.stack || error)
  exitCode = 1
} finally {
  try {
    app.kill('SIGTERM')
  } catch {}
  for (const u of [upA, upB, upDead, upR]) {
    try {
      u.server.close()
    } catch {}
  }
  await rm(home, { recursive: true, force: true }).catch(() => {})
}
process.exit(exitCode)
