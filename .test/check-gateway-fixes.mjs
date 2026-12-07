/**
 * 网关热路径 7 个已确认缺陷的回归测试。
 *
 * 每条修复都有自己的断言，分两层：
 *   单元层  直接 import 模块（usage / benchmark / protocols），不启动 daemon
 *   端到端  起一个假上游 + daemon（MANAGE_API_HOME 指向 worktree 外的临时目录），
 *           用真实 HTTP 复现「探针数据没进成本画像 / 免费池少了供给 /
 *           客户端在背压中断开 / 流量写盘失败后再也没重试」这几种现场
 *
 * 用法：node .test/check-gateway-fixes.mjs
 * 端口：4399（daemon）、5104（假上游）——按项目约定只用 4399 / 5101-5109，
 *       5104 是其中比较靠后的一档，避开默认 5101-5103（那几个常被别的测试脚本占着）。
 *
 * 全部通过时退出码 0；任一断言失败退出码 1。
 */
import { createServer, request as httpRequest } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, readFile, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const APP_PORT = 4399
const MOCK_PORT = 5104
const BASE = `http://127.0.0.1:${APP_PORT}`

let passes = 0
let failures = 0

function ok(condition, message, detail = '') {
  if (condition) {
    passes += 1
    console.log(`  ✓ ${message}`)
  } else {
    failures += 1
    console.log(`  ✗ ${message}${detail ? ` — ${detail}` : ''}`)
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

// ------------------------------------------------------------------ HTTP 小工具

async function api(method, path, body, headers = {}) {
  try {
    const res = await fetch(BASE + path, {
      method,
      headers: { ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}), ...headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      // 网关挂住时要让断言失败，而不是把整个测试卡死
      signal: AbortSignal.timeout(20000),
    })
    const text = await res.text()
    let json = null
    try {
      json = JSON.parse(text)
    } catch {
      /* 非 JSON（SSE / 空体）保留原文 */
    }
    return { status: res.status, text, json, headers: res.headers }
  } catch (error) {
    return { status: 0, text: `请求失败：${error?.message || error}`, json: null, headers: new Headers() }
  }
}

function expectHttp(res, label) {
  if (res.status < 200 || res.status >= 300) {
    throw new Error(`${label} 失败（${res.status}）：${res.text.slice(0, 300)}`)
  }
  return res
}

async function waitFor(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.status < 500) return
    } catch {
      /* 还没起来 */
    }
    await sleep(150)
  }
  throw new Error(`等待 ${url} 超时`)
}

/** 端口被别的进程占着时早点失败，别把别人的服务当成被测对象。 */
async function assertPortFree(port) {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(1000) })
    throw new Error(`端口 ${port} 已被占用（响应 ${res.status}），换台机器或先停掉旧实例`)
  } catch (error) {
    if (/已被占用/.test(String(error?.message || ''))) throw error
    /* 连不上 = 空闲，正常 */
  }
}

// ------------------------------------------------------------------ daemon 进程

const children = []

function bootDaemon(home, label) {
  const child = spawn(process.execPath, [join(ROOT, 'daemon/index.js'), '--port', String(APP_PORT)], {
    cwd: ROOT,
    env: {
      ...process.env,
      MANAGE_API_HOME: home,
      // 备份目录也钉在临时目录里：默认是数据目录的同级，会写到宿主目录外去
      MANAGE_API_BACKUP_DIR: join(home, 'backups'),
      MANAGE_API_BACKUP_KEEP: '2',
    },
    // 沙箱里不能捕获子进程管道（EPERM），输出直接丢弃；就绪靠 HTTP 轮询
    stdio: 'ignore',
  })
  child.on('exit', (code, signal) => console.log(`  [${label}] daemon 退出 code=${code} signal=${signal}`))
  children.push(child)
  return child
}

async function stopDaemon(child) {
  if (!child || child.exitCode !== null) return
  child.kill()
  await new Promise((resolve) => {
    const timer = setTimeout(resolve, 6000)
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
  // 等端口真的释放，避免下一阶段撞 EADDRINUSE（daemon 会自己 +1 换端口）
  await sleep(300)
}

// ------------------------------------------------------------------ 假上游

/** 记下「网关有没有在我们还在写的时候就把上游请求掐掉」（bug 4 的旁证） */
const mockStats = { chat: 0, bigStreamAborted: 0, inbandErrors: 0 }

function readRequestBody(req) {
  return new Promise((resolve) => {
    let raw = ''
    req.on('data', (chunk) => {
      raw += chunk
    })
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'))
      } catch {
        resolve({})
      }
    })
  })
}

function onceDrain(res) {
  return new Promise((resolve) => {
    const done = (value) => {
      res.off('drain', onDrain)
      res.off('close', onClose)
      resolve(value)
    }
    const onDrain = () => done(true)
    const onClose = () => done(false)
    res.once('drain', onDrain)
    res.once('close', onClose)
  })
}

function frame(obj) {
  return `data: ${JSON.stringify(obj)}\n\n`
}

const mockUpstream = createServer(async (req, res) => {
  res.on('error', () => {})
  const url = req.url || ''

  if (url.includes('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: 'test-model-a' }, { id: 'test-model-b' }] }))
    return
  }
  if (!url.includes('/chat/completions')) {
    res.writeHead(404, { 'Content-Type': 'application/json' })
    res.end('{"error":{"message":"not found"}}')
    return
  }

  mockStats.chat += 1
  const body = await readRequestBody(req)
  const prompt = String(body?.messages?.[0]?.content ?? '')
  const stream = body?.stream === true

  // 提交之后上游带内报错（bug 2 / 3 的现场）
  if (stream && prompt.includes('INBAND_ERROR')) {
    mockStats.inbandErrors += 1
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    res.write(frame({ choices: [{ delta: { content: '半截回答' }, index: 0 }] }))
    await sleep(60)
    res.write(frame({ error: { message: 'upstream exploded', type: 'server_error' } }))
    res.end()
    return
  }

  // 巨量流：把客户端的下行缓冲塞满，逼出 res.write() === false（bug 4 的现场）
  if (stream && prompt.includes('BIG_STREAM')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
    res.write(frame({ choices: [{ delta: { content: '开始' }, index: 0 }] }))
    const chunk = frame({ choices: [{ delta: { content: 'x'.repeat(8000) }, index: 0 }] })
    let gone = false
    res.on('close', () => {
      if (!res.writableFinished) {
        gone = true
        mockStats.bigStreamAborted += 1
      }
    })
    for (let i = 0; i < 1500 && !gone; i += 1) {
      if (!res.write(chunk)) {
        const drained = await onceDrain(res)
        if (!drained) break
      }
    }
    if (!gone) res.end()
    return
  }

  const usage = { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 }
  if (!stream) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(
      JSON.stringify({
        id: 'chatcmpl-mock',
        object: 'chat.completion',
        model: body?.model,
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
        usage,
      }),
    )
    return
  }
  res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache' })
  res.write(frame({ choices: [{ delta: { content: 'ok' }, index: 0 }] }))
  res.write(frame({ choices: [{ delta: {}, index: 0, finish_reason: 'stop' }] }))
  res.write(frame({ choices: [], usage }))
  res.write('data: [DONE]\n\n')
  res.end()
})

// ------------------------------------------------------------------ 公共装配

/** 建一个假上游站点、一把 Key、同步模型。返回网关 Key 与它名下的供给。 */
async function bootstrapProvider() {
  let state = (await api('GET', '/api/state')).json
  const gatewayKey = state?.gateway?.keys?.find((k) => k.enabled)?.key
  if (!gatewayKey) throw new Error('daemon 没有生成网关 Key')

  const created = await api('POST', '/api/providers', {
    name: '修复测试站',
    baseUrl: `http://127.0.0.1:${MOCK_PORT}/v1`,
  })
  expectHttp(created, '建站')
  state = (await api('GET', '/api/state')).json
  const provider = (state.providers || []).find((p) => p.name === '修复测试站')
  if (!provider) throw new Error('建站后找不到站点')

  await api('PATCH', `/api/providers/${provider.id}`, { priceCurrency: 'USD' })
  await api('POST', '/api/credentials', {
    providerId: provider.id,
    label: '默认',
    secret: `sk-${provider.id}`,
  })
  expectHttp(await api('POST', `/api/providers/${provider.id}/sync`, {}), '同步模型')

  state = (await api('GET', '/api/state')).json
  const offers = (state.offers || []).filter((o) => o.providerId === provider.id)
  if (offers.length < 2) throw new Error(`同步后供给不足：${JSON.stringify(offers.map((o) => o.upstreamName))}`)
  return { gatewayKey, provider, offers }
}

const offerOf = (offers, name) =>
  offers.find((o) => o.upstreamName === name || o.modelKey === name) || null

async function priceOffer(offer, inPrice, outPrice) {
  expectHttp(
    await api('PATCH', `/api/offers/${offer.id}`, {
      pricingMode: 'manual',
      inPrice,
      outPrice,
      currency: 'USD',
    }),
    `改价 ${offer.upstreamName}`,
  )
}

// ==================================================================
// [1] 协议写出器补 fail()：上游提交后带内报错要有明确的失败事件
// ==================================================================

const anthropicUrl = pathToFileURL(join(ROOT, 'core/protocols/anthropic.js')).href
const geminiUrl = pathToFileURL(join(ROOT, 'core/protocols/gemini.js')).href

function sseEvents(text) {
  const events = []
  for (const block of String(text).split(/\n\n/)) {
    const eventLine = block.split('\n').find((line) => line.startsWith('event:'))
    const dataLine = block.split('\n').find((line) => line.startsWith('data:'))
    if (!dataLine) continue
    let data = null
    try {
      data = JSON.parse(dataLine.slice(5).trim())
    } catch {
      data = null
    }
    events.push({ event: eventLine ? eventLine.slice(6).trim() : null, data })
  }
  return events
}

async function checkWriters() {
  console.log('\n[1] 协议写出器 fail()（daemon/server.js 的带内报错路径）')
  const anthropic = await import(anthropicUrl)
  const gemini = await import(geminiUrl)

  {
    const writer = anthropic.createWriter({ model: 'test-model-a', stream: true })
    ok(typeof writer.fail === 'function', 'Anthropic 写出器有 fail()')
    const text = [...writer.begin(), ...(writer.fail ? writer.fail('上游炸了') : [])].join('')
    const events = sseEvents(text)
    const errorEvent = events.find((e) => e.event === 'error')
    ok(Boolean(errorEvent), 'Anthropic fail() 发出 event: error', text.slice(0, 160))
    ok(
      errorEvent?.data?.type === 'error' &&
        errorEvent?.data?.error?.message === '上游炸了' &&
        errorEvent?.data?.error?.type === 'api_error',
      'Anthropic error 事件是协议形状（type/error.type/error.message）',
      JSON.stringify(errorEvent?.data),
    )
  }

  {
    // 已经开始推内容之后再失败：不能再补一遍 message_start
    const writer = anthropic.createWriter({ model: 'test-model-a', stream: true })
    const frames = [...writer.begin(), ...writer.frame({ choices: [{ delta: { content: 'hi' } }] })]
    const text = [...frames, ...(writer.fail ? writer.fail('断了') : [])].join('')
    ok(
      (text.match(/event: message_start/g) || []).length === 1,
      '已提交后 fail() 不重复 message_start',
      text.slice(0, 200),
    )
    ok(/event: error/.test(text) && text.includes('断了'), '已提交后 fail() 仍带出 error 事件')
  }

  {
    const writer = gemini.createWriter({ model: 'test-model-a', stream: true, mode: 'array' })
    ok(typeof writer.fail === 'function', 'Gemini 写出器有 fail()')
    const text = [...writer.begin(), ...(writer.fail ? writer.fail('上游炸了') : [])].join('')
    let parsed = null
    try {
      parsed = JSON.parse(text)
    } catch {
      parsed = null
    }
    ok(Array.isArray(parsed), 'Gemini array 模式 fail() 产出合法 JSON 数组', text.slice(0, 160))
    ok(
      parsed?.[0]?.error?.message === '上游炸了' && parsed?.[0]?.error?.code === 500,
      'Gemini array 模式错误体带 message/code',
      JSON.stringify(parsed?.[0]),
    )
  }

  {
    const writer = gemini.createWriter({ model: 'test-model-a', stream: true, mode: 'sse' })
    const text = [...writer.begin(), ...(writer.fail ? writer.fail('上游炸了') : [])].join('')
    const events = sseEvents(text)
    const errorFrame = events.find((e) => e.data?.error)
    ok(Boolean(errorFrame), 'Gemini sse 模式 fail() 产出 error 帧', text.slice(0, 160))
    ok(
      errorFrame?.data?.error?.message === '上游炸了' && errorFrame?.data?.error?.status === 'INTERNAL',
      'Gemini sse 错误帧按 Google 枚举名报 status',
      JSON.stringify(errorFrame?.data),
    )
  }
}

// ==================================================================
// [2] core/usage.js#tokensUsedByKey：月度限额按计费口径算
// ==================================================================

async function checkTokensUsedByKey() {
  console.log('\n[2] 月度限额 tokensUsedByKey（core/usage.js）')
  const usageUrl = pathToFileURL(join(ROOT, 'core/usage.js')).href

  // 新记录：recordUsage 把 input 存成净值，限额必须把缓存读/写加回来
  {
    const home = await mkdtemp(join(tmpdir(), 'mapi-gwfix-usage-new-'))
    process.env.MANAGE_API_HOME = home
    const usage = await import(`${usageUrl}?case=new`)
    await usage.recordUsage({
      keyId: 'k-limit',
      providerId: 'p1',
      model: 'm1',
      inputTokens: 1000,
      cachedTokens: 600,
      cacheCreationTokens: 100,
      outputTokens: 50,
    })
    const used = await usage.tokensUsedByKey('k-limit', usage.localMonthStart())
    // 计费口径 = 1000（含缓存读写的总输入）+ 50 = 1050；只算净值会得到 350
    ok(used === 1050, '新记录的月度用量按「总输入 + 输出」计（含缓存读/写）', `得到 ${used}，期望 1050`)
  }

  // 老记录：input 里已经含缓存（没有 inputIncludesCached 字段），不能再加一遍
  {
    const home = await mkdtemp(join(tmpdir(), 'mapi-gwfix-usage-old-'))
    process.env.MANAGE_API_HOME = home
    const legacyDay = usageDayKey()
    const row = {
      requests: 1,
      errors: 0,
      input: 1000, // 含 600 缓存命中
      output: 50,
      cached: 600,
      cacheCreation: 100,
      latencySum: 0,
      latencyCount: 0,
      ttftSum: 0,
      ttftCount: 0,
    }
    await writeFile(
      join(home, 'usage.json'),
      JSON.stringify({ version: 1, days: { [legacyDay]: { 'k-limit|p1|m1': row } } }),
    )
    const usage = await import(`${usageUrl}?case=old`)
    const used = await usage.tokensUsedByKey('k-limit', '2000-01-01')
    // 老行 1000 已含缓存 → 1000 + 100（缓存写单独一列）+ 50 = 1150
    ok(used === 1150, '老记录不重复计缓存读（1000 + 100 + 50）', `得到 ${used}，期望 1150`)
  }

  delete process.env.MANAGE_API_HOME
}

/** usage.js 的本地日键实现（避免为一行 helper 再 import 一个模块实例） */
function usageDayKey(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

// ==================================================================
// [3] core/benchmark.js#readBenchmarks：mtime + size 缓存
// ==================================================================

async function checkBenchmarkCache() {
  console.log('\n[3] 基准价表读缓存（core/benchmark.js）')
  const home = await mkdtemp(join(tmpdir(), 'mapi-gwfix-bench-'))
  process.env.MANAGE_API_HOME = home
  const benchUrl = pathToFileURL(join(ROOT, 'core/benchmark.js')).href
  const bench = await import(`${benchUrl}?case=cache`)

  const seed = await bench.readBenchmarks()
  ok(seed['gpt-4o']?.source === 'seed', '文件不存在时仍返回内置种子价')

  await bench.writeBenchmarks({ 'model-x': { display: 'x', in: 1, out: 2, currency: 'USD', source: 'manual' } })
  const first = await bench.readBenchmarks()
  ok(first['model-x']?.in === 1, '写入后立刻能读到新表', JSON.stringify(first['model-x']))

  const second = await bench.readBenchmarks()
  ok(first === second, '同一个文件重复读返回同一份缓存（不再 readFile + JSON.parse）')

  // 外部改动（模拟手工编辑 benchmark.json）：size 变了必须失效
  const file = join(home, 'benchmark.json')
  const text = await readFile(file, 'utf8')
  const edited = text.replace('"in": 1', '"in": 99')
  ok(edited !== text, '基准价文件可被外部改写（测试前提）')
  await writeFile(file, edited)
  const third = await bench.readBenchmarks()
  ok(third['model-x']?.in === 99, '文件被外部改动后缓存失效', JSON.stringify(third['model-x']))

  // 写路径（setBenchmark）也要让缓存失效，否则改完价界面还是旧数
  await bench.setBenchmark('model-y', { in: 3, out: 4, currency: 'USD' })
  const fourth = await bench.readBenchmarks()
  ok(fourth['model-y']?.in === 3 && fourth !== third, 'setBenchmark 写入后缓存失效')

  delete process.env.MANAGE_API_HOME
}

// ==================================================================
// [4] 端到端：探针进成本画像 + 免费池不吃忽略名单 + buildState 不写共享缓存
// ==================================================================

function findRankedRow(state, offerId) {
  for (const group of state.ranked || []) {
    for (const row of group.rows || []) {
      if (row.offerId === offerId) return row
    }
  }
  return null
}

async function checkHotPathViews() {
  console.log('\n[4] 端到端：探针缓存命中 / 免费池忽略名单 / buildState 只读（端到端）')
  const home = await mkdtemp(join(tmpdir(), 'mapi-gwfix-hot-'))
  console.log('  临时数据目录:', home)
  await assertPortFree(APP_PORT)
  const daemon = bootDaemon(home, '热路径')
  try {
    await waitFor(`${BASE}/api/health`)
    const { gatewayKey, offers } = await bootstrapProvider()
    const offerA = offerOf(offers, 'test-model-a')
    const offerB = offerOf(offers, 'test-model-b')
    if (!offerA || !offerB) throw new Error('同步结果缺少 test-model-a / test-model-b')

    // A 是付费供给（有基准价可以反推倍率），B 是免费供给（双零价）
    await priceOffer(offerA, 2.5, 10)
    await priceOffer(offerB, 0, 0)
    const benchKeyA = offerA.benchmarkKey || offerA.modelKey || offerA.upstreamName
    expectHttp(
      await api('PUT', '/api/benchmarks', { modelKey: benchKeyA, in: 5, out: 20, currency: 'USD' }),
      '写基准价',
    )

    // 探针记录只能写进 db.json（没有「伪造探针」的接口）：
    // A：3 条 cacheHitRate=0.7 的样本（中位数就是 0.7）
    // B：2 条健康探针，免费池闸门靠它放行
    const dbFile = join(home, 'db.json')
    const db = JSON.parse(await readFile(dbFile, 'utf8'))
    const nowIso = new Date().toISOString()
    const probeA = [0.7, 0.7, 0.7].map((rate, index) => ({
      id: `fix-probe-a${index}`,
      ts: nowIso,
      offerId: offerA.id,
      providerId: offerA.providerId,
      ok: true,
      promptTokens: 1200,
      completionTokens: 40,
      latencyMs: 900,
      ttftMs: 300,
      cacheHitRate: rate,
      cacheSupported: true,
    }))
    const probeB = [0, 1].map((index) => ({
      id: `fix-probe-b${index}`,
      ts: nowIso,
      offerId: offerB.id,
      providerId: offerB.providerId,
      ok: true,
      fingerprintOk: true,
      truncated: false,
      promptTokens: 1000,
      completionTokens: 40,
      latencyMs: 800,
      ttftMs: 280,
    }))
    db.probes = [...(Array.isArray(db.probes) ? db.probes : []), ...probeA, ...probeB]
    await writeFile(dbFile, JSON.stringify(db, null, 2))

    // 切换成本口径 + 关掉定时探针：PATCH 会同时作废成本画像缓存，
    // 这样下面的断言读到的必定是「带探针数据」的那一份
    const patched = await api('PATCH', '/api/settings', {
      ignoredModels: ['test-model-b'],
      probeIntervalMinutes: 0,
      monitorIntervalMinutes: 0,
      costProfile: { cacheSource: 'probe' },
    })
    expectHttp(patched, '改设置')

    // ---- 修复 7（顺带）：buildState 不能在 readDbCached 返回的共享对象上写 ratioIn ----
    const before = (await api('GET', '/api/state')).json
    const rowBefore = (before.offers || []).find((o) => o.id === offerA.id)
    ok(rowBefore?.ratioIn === 0.5, '老数据倍率按「单价 ÷ 基准价」算出视图值（2.5 / 5）', `ratioIn=${rowBefore?.ratioIn}`)
    await api('PUT', '/api/benchmarks', { modelKey: benchKeyA, in: 2, out: 20, currency: 'USD' })
    const after = (await api('GET', '/api/state')).json
    const rowAfter = (after.offers || []).find((o) => o.id === offerA.id)
    ok(
      rowAfter?.ratioIn === 1.25,
      '基准价改了以后倍率跟着重算（没把视图值写进进程级缓存）',
      `ratioIn=${rowAfter?.ratioIn}，期望 1.25（被写进缓存会一直是 0.5）`,
    )

    // ---- 修复 1：costProfilesFor 必须真的读到 db.probes 数组 ----
    const stateAgain = (await api('GET', '/api/state')).json
    const rankedRow = findRankedRow(stateAgain, offerA.id)
    ok(
      rankedRow?.cacheHitRate === 0.7 && rankedRow?.cacheHitSource === 'probe',
      '概览/比价行的缓存命中率来自探针（0.7，不是先验）',
      `cacheHitRate=${rankedRow?.cacheHitRate} source=${rankedRow?.cacheHitSource}`,
    )

    // ---- 修复 1（第二处）：成本预览的 hitRateProbe ----
    const preview = (await api('POST', '/api/cost/preview', {})).json
    const previewModel = (preview?.models || []).find((m) => m.modelKey === offerA.modelKey)
    const previewRow = (previewModel?.rows || []).find((r) => r.offerId === offerA.id)
    ok(
      previewRow?.hitRateProbe === 0.7,
      '成本预览的探针命中率不是先验值',
      `hitRateProbe=${previewRow?.hitRateProbe}`,
    )

    // ---- 修复 3：免费池不吃「忽略模型」名单 ----
    const auth = { Authorization: `Bearer ${gatewayKey}` }
    const models = (await api('GET', '/v1/models', undefined, auth)).json
    const ids = (models?.data || []).map((m) => m.id)
    ok(ids.includes('free/test-model-b'), '模型清单里仍有被忽略模型的免费供给', ids.join(','))
    ok(!ids.includes('test-model-b'), '付费侧仍按忽略名单隐藏该模型', ids.join(','))

    const freeChat = await api(
      'POST',
      '/free/v1/chat/completions',
      { model: 'test-model-b', messages: [{ role: 'user', content: 'hi' }] },
      auth,
    )
    const freeBody = freeChat.json
    ok(
      freeChat.status === 200 && freeBody?.choices?.[0]?.message?.content === 'ok',
      'free/ 请求能落到免费供给上（不再报「免费池里没有这个模型」）',
      `${freeChat.status} ${freeChat.text.slice(0, 200)}`,
    )

    // ---- 修复 2（端到端）：Anthropic 客户端在上游带内报错时拿到 error 事件 ----
    const inband = await api(
      'POST',
      '/v1/messages',
      {
        model: 'test-model-a',
        max_tokens: 64,
        stream: true,
        messages: [{ role: 'user', content: 'INBAND_ERROR 请回答' }],
      },
      { ...auth, 'x-api-key': gatewayKey, 'anthropic-version': '2023-06-01' },
    )
    const events = sseEvents(inband.text)
    const errorEvent = events.find((e) => e.event === 'error')
    ok(
      inband.status === 200 && Boolean(errorEvent),
      '上游带内报错时 Anthropic 流里有明确的 error 事件',
      `${inband.status} ${inband.text.slice(0, 200)}`,
    )
    ok(
      String(errorEvent?.data?.error?.message || '').includes('upstream exploded'),
      'error 事件带上了上游的原始原因',
      JSON.stringify(errorEvent?.data),
    )
    ok(mockStats.inbandErrors >= 1, '假上游确实发过带内错误帧')
  } finally {
    await stopDaemon(daemon)
  }
}

// ==================================================================
// [5] 端到端：客户端在背压中断开，push 不能永久挂在 drain 上
// ==================================================================

async function checkClientCloseDuringBackpressure() {
  console.log('\n[5] 端到端：客户端在背压中断开（daemon 的 push）')
  const home = await mkdtemp(join(tmpdir(), 'mapi-gwfix-drain-'))
  console.log('  临时数据目录:', home)
  await assertPortFree(APP_PORT)
  const daemon = bootDaemon(home, '背压')
  try {
    await waitFor(`${BASE}/api/health`)
    const { gatewayKey, offers } = await bootstrapProvider()
    const offerA = offerOf(offers, 'test-model-a')
    await priceOffer(offerA, 2.5, 10)

    // 读到第一段就暂停、然后直接掐断连接：此时网关那边的 res.write() 已经返回 false，
    // 它在等 drain，而 drain 永远不会来（只有 close 会来）
    const abortedAt = await new Promise((resolve) => {
      let firstByteAt = null
      const req = httpRequest(
        {
          host: '127.0.0.1',
          port: APP_PORT,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${gatewayKey}`,
          },
        },
        (res) => {
          res.on('error', () => {})
          res.once('data', () => {
            firstByteAt = Date.now()
            res.pause()
            setTimeout(() => {
              req.destroy()
              resolve(firstByteAt)
            }, 250)
          })
        },
      )
      req.on('error', () => {})
      req.end(
        JSON.stringify({
          model: 'test-model-a',
          stream: true,
          messages: [{ role: 'user', content: 'BIG_STREAM 给我一大段' }],
        }),
      )
      // 兜底：连第一段都等不到就别卡死测试
      setTimeout(() => {
        req.destroy()
        resolve(firstByteAt)
      }, 15000)
    })
    ok(abortedAt !== null, '客户端确实收到了流式第一段（先提交，再断开）')

    // 决策日志 2 秒攒批落盘的，等它一轮
    await sleep(4000)
    const routing = (await api('GET', '/api/gateway/routing?limit=10')).json
    const row = (routing?.routing || []).find((r) => r.model === 'test-model-a')
    ok(
      Boolean(row),
      '断开之后这一单仍然走完了收尾（决策日志有记录）——说明 push 没有永久挂住',
      JSON.stringify((routing?.routing || []).slice(0, 1)),
    )
    ok(
      row?.outcome === 'client-aborted' || row?.outcome === 'ok-cut',
      '记成客户端取消/干净断流，而不是站方故障',
      String(row?.outcome),
    )
    ok(mockStats.bigStreamAborted >= 1, '网关把上游 reader 取消掉了（假上游看到连接被掐）')

    const health = await api('GET', '/api/health')
    ok(health.status === 200, 'daemon 仍然健康（没有卡在挂死的协程里）')
  } finally {
    await stopDaemon(daemon)
  }
}

// ==================================================================
// [6] 端到端：流量计数写盘失败后必须自己重挂定时器
// ==================================================================

async function checkTrafficFlushRetry() {
  console.log('\n[6] 端到端：流量计数写盘失败后重试（daemon 的 flushTraffic）')
  const home = await mkdtemp(join(tmpdir(), 'mapi-gwfix-traffic-'))
  console.log('  临时数据目录:', home)
  await assertPortFree(APP_PORT)
  const daemon = bootDaemon(home, '流量重试')
  try {
    await waitFor(`${BASE}/api/health`)
    const { gatewayKey, offers } = await bootstrapProvider()
    const offerA = offerOf(offers, 'test-model-a')
    await priceOffer(offerA, 2.5, 10)
    await api('PATCH', '/api/settings', { probeIntervalMinutes: 0, monitorIntervalMinutes: 0 })

    const dbFile = join(home, 'db.json')
    const saved = await readFile(dbFile)

    const chat = await api(
      'POST',
      '/v1/chat/completions',
      { model: 'test-model-a', messages: [{ role: 'user', content: 'hi' }] },
      { Authorization: `Bearer ${gatewayKey}` },
    )
    ok(chat.status === 200, '先打一次真实请求（流量计数进内存缓冲）', chat.text.slice(0, 160))
    await sleep(250)

    // 让接下来 5 秒的 flushTraffic 必然失败：db.json 不是合法 JSON，mutate 读盘就会抛
    const broken = '{ 故意写坏的 db.json'
    await writeFile(dbFile, broken)
    await sleep(6000) // 越过 5 秒那一次落盘（它失败了）
    const stillBroken = await readFile(dbFile, 'utf8').catch(() => '')
    ok(stillBroken.trim() === broken, '写盘确实在失败（坏文件没有被成功写入覆盖）', stillBroken.slice(0, 80))

    // 修好文件，然后**不再发任何请求**：只靠定时器自己重试
    await writeFile(dbFile, saved)
    await sleep(7000)

    const restored = JSON.parse(await readFile(dbFile, 'utf8'))
    const traffic = restored?.traffic?.[offerA.id]
    ok(
      Number(traffic?.ok) >= 1,
      '没有任何新请求，回队的流量计数仍然补写成功',
      JSON.stringify(traffic || null),
    )
  } finally {
    await stopDaemon(daemon)
  }
}

// ------------------------------------------------------------------ 主流程

async function main() {
  await new Promise((resolve, reject) => {
    mockUpstream.once('error', reject)
    mockUpstream.listen(MOCK_PORT, '127.0.0.1', resolve)
  }).catch((error) => {
    throw new Error(`假上游端口 ${MOCK_PORT} 起不来（${error.code || error.message}）——可能被别的测试脚本占着`)
  })
  console.log(`假上游已启动：http://127.0.0.1:${MOCK_PORT}/v1`)

  try {
    await checkWriters()
    await checkTokensUsedByKey()
    await checkBenchmarkCache()
    await checkHotPathViews()
    await checkClientCloseDuringBackpressure()
    await checkTrafficFlushRetry()
  } finally {
    for (const child of children) {
      if (child.exitCode === null) child.kill()
    }
    await new Promise((resolve) => mockUpstream.close(resolve))
  }

  console.log(`\n结果：${passes} 项通过，${failures} 项失败`)
  if (failures > 0) process.exitCode = 1
}

await main()
