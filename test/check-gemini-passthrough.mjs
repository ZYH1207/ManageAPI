/**
 * Gemini 原生协议纯透传 端到端自检（自带 mock 上游 + 临时 daemon）。
 *
 * 钉住：
 *   1. 客户端说 Gemini（/v1beta/models/{model}:generateContent）→ 网关不改一字，
 *      把请求体原样发给上游 /v1beta/models/{upstreamName}:...（baseUrl 的 /v1 被剥掉）
 *   2. 响应字节原样返回（非流式 JSON / 流式 ?alt=sse）
 *   3. 鉴权认 x-goog-api-key 与 ?key=，用的是网关 Key；发给上游的是站点的 Key
 *   4. usageMetadata 旁路记账（prompt/candidates/cached 落到 usage 账本）
 *   5. /v1beta/models 清单、countTokens 本地估算
 *   6. 上游 5xx 返回 Gemini 形状错误；显式标成 chat 的供给在纯透传入口被跳过
 *
 * 用法：node test/check-gemini-passthrough.mjs
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const HOME = await mkdtemp(join(tmpdir(), 'mapi-gemini-'))
const APP_PORT = 4396
const UP_PORT = 5311
const BASE = `http://127.0.0.1:${APP_PORT}`
const GEMINI_JSON = JSON.stringify({
  candidates: [{ content: { parts: [{ text: 'pong' }], role: 'model' }, finishReason: 'STOP', index: 0 }],
  usageMetadata: { promptTokenCount: 100, candidatesTokenCount: 40, cachedContentTokenCount: 20, totalTokenCount: 140 },
  modelVersion: 'gemini-4-argon-high',
})
const GEMINI_SSE = [
  'data: {"candidates":[{"content":{"parts":[{"text":"po"}],"role":"model"},"index":0}]}',
  '',
  'data: {"candidates":[{"content":{"parts":[{"text":"ng"}],"role":"model"},"finishReason":"STOP","index":0}],"usageMetadata":{"promptTokenCount":10,"candidatesTokenCount":5,"totalTokenCount":15}}',
  '',
  '',
].join('\n')

const seen = []
const upstream = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  let raw = ''
  for await (const chunk of req) raw += chunk
  if (url.pathname.endsWith('/models')) {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    const ids = url.pathname.startsWith('/fail/')
      ? ['gemini-fail-model']
      : ['gemini-4-argon-high', 'gemini-4-argon-low']
    res.end(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id })) }))
    return
  }
  seen.push({ method: req.method, path: url.pathname + url.search, headers: { ...req.headers }, body: raw })
  if (url.pathname.startsWith('/fail/')) {
    res.writeHead(500, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ error: { code: 500, message: 'boom', status: 'INTERNAL' } }))
    return
  }
  if (url.pathname.includes(':streamGenerateContent')) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
    res.end(GEMINI_SSE)
    return
  }
  res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(GEMINI_JSON)
})
await new Promise((r) => upstream.listen(UP_PORT, '127.0.0.1', r))

let app = null
function startApp() {
  app = spawn(process.execPath, ['daemon/index.js', '--port', String(APP_PORT)], {
    cwd: ROOT,
    env: { ...process.env, MANAGE_API_HOME: HOME },
    stdio: 'ignore',
  })
  return app
}
async function waitReady() {
  for (let i = 0; i < 100; i += 1) {
    try {
      const res = await fetch(`${BASE}/api/health`)
      if (res.ok) return
    } catch {
      /* 还没起来 */
    }
    await new Promise((r) => setTimeout(r, 150))
  }
  throw new Error('服务没起来')
}
async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  })
  const data = await res.json().catch(() => ({}))
  if (!res.ok) throw new Error(`${method} ${path} → ${res.status} ${JSON.stringify(data)}`)
  return data
}

const failures = []
function check(name, condition, detail = '') {
  if (condition) console.log(`  ✓ ${name}`)
  else {
    console.log(`  ✗ ${name}${detail ? ' —— ' + detail : ''}`)
    failures.push(name)
  }
}

async function addSite(name, prefix) {
  let state = await call('POST', '/api/providers', { name, baseUrl: `http://127.0.0.1:${UP_PORT}/${prefix}/v1` })
  const provider = state.providers.find((p) => p.name === name)
  await call('POST', '/api/credentials', { providerId: provider.id, label: '默认', secret: `sk-${provider.id}` })
  state = await call('POST', `/api/providers/${provider.id}/sync`, {})
  const offers = state.offers.filter((o) => o.providerId === provider.id)
  for (const offer of offers) {
    await call('PATCH', `/api/offers/${offer.id}`, { inPrice: 1, outPrice: 2, currency: 'USD', priceUnit: 'per_mtok', ratio: null })
  }
  return { provider, offers }
}

try {
  startApp()
  await waitReady()

  let state = await call('GET', '/api/state')
  let key = state.gateway?.keys?.find((k) => k.enabled)?.key
  if (!key) {
    const created = await call('POST', '/api/gateway/keys', { name: 'gemini-e2e' })
    state = created
    key = state.gateway.keys.find((k) => k.name === 'gemini-e2e')?.key
  }
  if (!key) throw new Error('没有可用的网关 Key')

  const siteA = await addSite('Gemini 站', 'a')
  const siteFail = await addSite('会挂的 Gemini 站', 'fail')
  check('建站并同步出供给', siteA.offers.length === 2 && siteFail.offers.length === 1, `A=${siteA.offers.length} fail=${siteFail.offers.length}`)

  console.log('\n[1] 非流式 generateContent：原样透传给上游 Gemini 路径')
  {
    const payload = '{ "contents": [ { "role": "user", "parts": [ { "text": "ping" } ] } ], "generationConfig": { "temperature": 0.2 } }'
    const res = await fetch(`${BASE}/v1beta/models/gemini-4-argon-high:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: payload,
    })
    const text = await res.text()
    check('HTTP 200', res.status === 200, String(res.status))
    check('响应体与上游字节完全一致', text === GEMINI_JSON)
    check('选中站点头', decodeURIComponent(res.headers.get('x-manageapi-provider') || '') === 'Gemini 站')
    const hit = seen[seen.length - 1]
    check('上游路径是 /a/v1beta/models/{model}:generateContent（baseUrl 的 /v1 被剥掉）', hit?.path === '/a/v1beta/models/gemini-4-argon-high:generateContent', hit?.path)
    check('请求体原样透传（一个字节都没改）', hit?.body === payload)
    check('上游拿到的是站点 Key（x-goog-api-key）', hit?.headers['x-goog-api-key'] === `sk-${siteA.provider.id}`, hit?.headers['x-goog-api-key'])
  }

  console.log('\n[2] 流式 streamGenerateContent?alt=sse：SSE 字节原样回')
  {
    const payload = JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'stream' }] }] })
    const res = await fetch(`${BASE}/v1beta/models/gemini-4-argon-high:streamGenerateContent?alt=sse&key=${encodeURIComponent(key)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: payload,
    })
    const text = await res.text()
    check('HTTP 200 且是 SSE', res.status === 200 && String(res.headers.get('content-type') || '').includes('text/event-stream'), res.headers.get('content-type'))
    check('SSE 响应字节完全一致', text === GEMINI_SSE)
    const hit = seen[seen.length - 1]
    check('上游 URL 带 ?alt=sse', hit?.path === '/a/v1beta/models/gemini-4-argon-high:streamGenerateContent?alt=sse', hit?.path)
    check('?key= 鉴权也通过（且没把网关 Key 发给上游）', hit?.headers['x-goog-api-key'] === `sk-${siteA.provider.id}`)
  }

  console.log('\n[3] usageMetadata 旁路记账')
  {
    await new Promise((r) => setTimeout(r, 300))
    // 先指到临时目录再 import：usage.js 的存储层在模块初始化时读 MANAGE_API_HOME
    process.env.MANAGE_API_HOME = HOME
    const usage = await import(pathToFileURL(join(ROOT, 'core/ledger/usage.js')).href)
    const summary = await usage.usageSummary({ days: 1 })
    const totals = summary.totals || {}
    check('记到 2 笔请求', Number(totals.requests) >= 2, JSON.stringify(totals))
    // 第一次非流式：prompt 100 含 cached 20 → 净输入 80；第二次流式：10 含 0 cached → 净输入 10；
    // 输出 40 + 5；cached 20 + 0 = 20
    check('cached token 记到 20', Number(totals.cached) === 20, String(totals.cached))
    check('输出 token 记到 45', Number(totals.output) === 45, String(totals.output))
  }

  console.log('\n[4] countTokens 本地估算 + /v1beta/models 清单')
  {
    const before = seen.length
    const res = await fetch(`${BASE}/v1beta/models/gemini-4-argon-high:countTokens`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'hello world' }] }] }),
    })
    const data = await res.json()
    check('200 且给出 totalTokens', res.status === 200 && Number(data.totalTokens) > 0, JSON.stringify(data))
    check('没有打上游', seen.length === before)

    const listRes = await fetch(`${BASE}/v1beta/models`, { headers: { 'x-goog-api-key': key } })
    const list = await listRes.json()
    check('/v1beta/models 列出模型', listRes.status === 200 && (list.models || []).some((m) => m.name === 'models/gemini-4-argon-high'), JSON.stringify(list).slice(0, 120))
  }

  console.log('\n[5] 错误都是 Gemini 形状')
  {
    const res = await fetch(`${BASE}/v1beta/models/no-such-model:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'x' }] }] }),
    })
    const data = await res.json()
    check('未知模型 404 且 error.status=NOT_FOUND', res.status === 404 && data?.error?.status === 'NOT_FOUND', JSON.stringify(data).slice(0, 160))

    const failRes = await fetch(`${BASE}/v1beta/models/gemini-fail-model:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'x' }] }] }),
    })
    const failData = await failRes.json()
    check('上游 500 → 502 Gemini 错误体且在 message 里带上游原文', failRes.status === 502 && failData?.error?.message?.includes('HTTP 500'), JSON.stringify(failData).slice(0, 200))
  }

  console.log('\n[6] 上游协议标成 chat 的供给在纯透传入口被跳过')
  {
    const low = siteA.offers.find((o) => (o.upstreamName || o.modelKey) === 'gemini-4-argon-low') || siteA.offers.find((o) => (o.modelKey || '').includes('argon-low'))
    await call('PATCH', `/api/offers/${low.id}`, { upstreamProtocol: 'chat' })
    const res = await fetch(`${BASE}/v1beta/models/gemini-4-argon-low:generateContent`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-goog-api-key': key },
      body: JSON.stringify({ contents: [{ role: 'user', parts: [{ text: 'x' }] }] }),
    })
    const data = await res.json()
    check('返回 Gemini 形状 400 说明该供给不是 gemini 上游', res.status === 400 && data?.error?.message?.includes('gemini'), JSON.stringify(data).slice(0, 200))
  }
} finally {
  app?.kill()
  upstream.close()
  await rm(HOME, { recursive: true, force: true }).catch(() => {})
}

if (failures.length) {
  console.log(`\n${failures.length} 项失败：${failures.join(' / ')}`)
  process.exit(1)
}
console.log('\n全部通过')
