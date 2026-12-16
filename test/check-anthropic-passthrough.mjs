/**
 * Anthropic Messages 原生协议纯透传 端到端自检（自带 mock 上游 + 临时 daemon）。
 *
 * 钉住：
 *   1. 客户端 /v1/messages + 供给上游协议标了 anthropic（原生 /messages）→
 *      请求只改 model 原样发上游 /messages，响应字节原样回（含自定义字段，不经翻译）
 *   2. 鉴权沿用网关 Key（x-api-key）；anthropic-version / anthropic-beta 头透传给上游，上游用站点 Key
 *   3. 流式 SSE 字节原样回；usage（message_start + message_delta）旁路记账
 *   4. 没标 anthropic 的普通 Chat 供给仍走原来的翻译路径（/chat/completions → 翻回 Anthropic）
 *
 * 用法：node test/check-anthropic-passthrough.mjs
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const HOME = await mkdtemp(join(tmpdir(), 'mapi-anthropic-'))
const APP_PORT = 4393
const UP_PORT = 5312
const BASE = `http://127.0.0.1:${APP_PORT}`
const ANTHRO_JSON = JSON.stringify({
  id: 'msg_raw_1',
  type: 'message',
  role: 'assistant',
  model: 'claude-opus-4-5',
  content: [{ type: 'text', text: 'raw pong' }],
  stop_reason: 'end_turn',
  stop_sequence: null,
  usage: { input_tokens: 100, output_tokens: 40, cache_read_input_tokens: 20, cache_creation_input_tokens: 5 },
  custom_field: 'raw-marker',
})
const ANTHRO_SSE = [
  'event: message_start',
  'data: {"type":"message_start","message":{"id":"msg_s1","type":"message","role":"assistant","content":[],"model":"claude-opus-4-5","usage":{"input_tokens":10,"output_tokens":1,"cache_read_input_tokens":4}}}',
  '',
  'event: content_block_delta',
  'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"hi"}}',
  '',
  'event: message_delta',
  'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":7}}',
  '',
  'event: message_stop',
  'data: {"type":"message_stop"}',
  '',
  '',
].join('\n')
const CHAT_JSON = JSON.stringify({
  id: 'chatcmpl-1',
  object: 'chat.completion',
  model: 'glm-5.3',
  choices: [{ index: 0, message: { role: 'assistant', content: 'translated pong' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
})

const seen = []
const upstream = createServer(async (req, res) => {
  const url = new URL(req.url, 'http://127.0.0.1')
  let raw = ''
  for await (const chunk of req) raw += chunk
  if (url.pathname.endsWith('/models')) {
    const ids = url.pathname.startsWith('/b/') ? ['glm-5.3'] : ['claude-opus-4-5']
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id })) }))
    return
  }
  seen.push({ path: url.pathname, headers: { ...req.headers }, body: raw })
  if (url.pathname === '/b/v1/chat/completions') {
    res.writeHead(200, { 'Content-Type': 'application/json' })
    res.end(CHAT_JSON)
    return
  }
  if (url.pathname === '/a/v1/messages') {
    let parsed = {}
    try { parsed = JSON.parse(raw) } catch { /* ignore */ }
    if (parsed.stream === true) {
      res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' })
      res.end(ANTHRO_SSE)
      return
    }
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    res.end(ANTHRO_JSON)
    return
  }
  res.writeHead(404, { 'Content-Type': 'application/json' })
  res.end('{}')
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
    state = await call('POST', '/api/gateway/keys', { name: 'anthropic-e2e' })
    key = state.gateway.keys.find((k) => k.name === 'anthropic-e2e')?.key
  }
  if (!key) throw new Error('没有可用的网关 Key')

  const siteA = await addSite('Anthropic 原生站', 'a')
  const siteB = await addSite('Chat 站', 'b')
  check('建站并同步出供给', siteA.offers.length === 1 && siteB.offers.length === 1, `A=${siteA.offers.length} B=${siteB.offers.length}`)
  await call('PATCH', `/api/offers/${siteA.offers[0].id}`, { upstreamProtocol: 'anthropic' })

  console.log('\n[1] 非流式 /v1/messages：标了 anthropic 上游 → 纯透传')
  {
    const payloadObj = {
      model: 'claude-opus-4-5',
      max_tokens: 64,
      messages: [{ role: 'user', content: 'hi' }],
      thinking: { type: 'enabled', budget_tokens: 1024 },
      metadata: { user_id: 'u1' },
    }
    const res = await fetch(`${BASE}/v1/messages`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-api-key': key,
        'anthropic-version': '2023-06-01',
        'anthropic-beta': 'interleaved-thinking-2025-05-14',
      },
      body: JSON.stringify(payloadObj),
    })
    const text = await res.text()
    check('HTTP 200', res.status === 200, String(res.status))
    check('响应字节与上游完全一致（自定义字段保留，没被翻译）', text === ANTHRO_JSON)
    check('选中站点头', decodeURIComponent(res.headers.get('x-manageapi-provider') || '') === 'Anthropic 原生站')
    const hit = seen[seen.length - 1]
    check('上游路径 = baseUrl + /messages', hit?.path === '/a/v1/messages', hit?.path)
    const sent = JSON.parse(hit?.body || '{}')
    check('请求体保持 Anthropic 原生结构（thinking / metadata 原样，只换 model）',
      sent.max_tokens === 64 && sent.thinking?.budget_tokens === 1024 && sent.metadata?.user_id === 'u1' && sent.model === 'claude-opus-4-5' && !('stop' in sent) && !('messages' in sent && typeof sent.messages[0] === 'object' && 'content' in sent.messages[0] && Array.isArray(sent.messages[0].content)),
      JSON.stringify(sent).slice(0, 200))
    check('上游拿站点 Key（x-api-key）', hit?.headers['x-api-key'] === `sk-${siteA.provider.id}`, hit?.headers['x-api-key'])
    check('anthropic-version 与 anthropic-beta 透传', hit?.headers['anthropic-version'] === '2023-06-01' && hit?.headers['anthropic-beta'] === 'interleaved-thinking-2025-05-14')
  }

  console.log('\n[2] 流式 SSE：字节原样回 + usage 合并')
  {
    const payload = { model: 'claude-opus-4-5', max_tokens: 32, stream: true, messages: [{ role: 'user', content: 'stream' }] }
    const res = await fetch(`${BASE}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key },
      body: JSON.stringify(payload),
    })
    const text = await res.text()
    check('HTTP 200 且 SSE', res.status === 200 && String(res.headers.get('content-type') || '').includes('text/event-stream'), res.headers.get('content-type'))
    check('SSE 响应字节完全一致', text === ANTHRO_SSE)
    await new Promise((r) => setTimeout(r, 300))
    process.env.MANAGE_API_HOME = HOME
    const usage = await import(pathToFileURL(join(ROOT, 'core/ledger/usage.js')).href)
    const summary = await usage.usageSummary({ days: 1 })
    const totals = summary.totals || {}
    check('记到 2 笔请求', Number(totals.requests) >= 2, JSON.stringify(totals))
    // 非流式 cached 20 + 流式 cached 4 = 24；output 40 + 7 = 47
    check('cached token 记到 24', Number(totals.cached) === 24, String(totals.cached))
    check('output token 记到 47', Number(totals.output) === 47, String(totals.output))
  }

  console.log('\n[3] 未标 anthropic 的普通 Chat 供给仍走翻译路径')
  {
    const payload = { model: 'glm-5.3', max_tokens: 32, messages: [{ role: 'user', content: 'hi' }] }
    const res = await fetch(`${BASE}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key },
      body: JSON.stringify(payload),
    })
    const data = await res.json()
    check('HTTP 200 Anthropic 形状（翻译生效）', res.status === 200 && data?.type === 'message' && data?.content?.[0]?.text === 'translated pong', JSON.stringify(data).slice(0, 200))
    const hit = seen[seen.length - 1]
    check('上游收到的是 Chat 请求 /chat/completions（不是透传）', hit?.path === '/b/v1/chat/completions', hit?.path)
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
