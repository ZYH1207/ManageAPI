/**
 * 入站协议适配的端到端验证：Anthropic Messages 与 Gemini v1beta。
 * 自带 mock 上游与 daemon，跑完自动清理：
 *   node .test/check-protocols.mjs
 */
import { cleanupTmp } from './lib/recycle.mjs'
import { spawn } from 'node:child_process'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

const DAEMON_PORT = 4400
const MOCK_A = 5201
const MOCK_B = 5202
const BASE = `http://127.0.0.1:${DAEMON_PORT}`
const KEY = 'test-gateway-key'

const children = []
let home = null
let failures = 0
let passes = 0

function boot(script, env, label, { inherit = false, args = [] } = {}) {
  // 沙箱里禁止用管道捕获子进程输出（EPERM），这里直接忽略/继承输出，
  // 就绪与否靠下面的 HTTP 轮询判断
  const child = spawn(process.execPath, [script, ...args], {
    env: { ...process.env, ...env },
    stdio: inherit ? 'inherit' : 'ignore',
  })
  child.on('exit', (code, signal) => {
    console.log(`[${label}] 退出 code=${code} signal=${signal}`)
  })
  children.push(child)
  return child
}

async function waitFor(url, timeoutMs = 30000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url)
      if (res.status < 500) return
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 200))
  }
  throw new Error(`等待 ${url} 超时`)
}

async function call(method, path, { body, headers = {} } = {}) {
  const res = await fetch(BASE + path, {
    method,
    headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  })
  const text = await res.text()
  let json = null
  try {
    json = JSON.parse(text)
  } catch {}
  return { status: res.status, text, json, headers: res.headers }
}

function parseSse(text) {
  const events = []
  for (const block of text.split(/\n\n/)) {
    const line = block.split('\n').find((l) => l.startsWith('data:'))
    if (!line) continue
    const raw = line.slice(5).trim()
    if (!raw || raw === '[DONE]') continue
    try {
      events.push(JSON.parse(raw))
    } catch {
      events.push({ __raw: raw })
    }
  }
  return events
}

function check(name, condition, detail = '') {
  if (condition) {
    passes += 1
    console.log(`  ✓ ${name}`)
  } else {
    failures += 1
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`)
  }
}

function textOfAnthropic(message) {
  return (message.content || [])
    .filter((block) => block.type === 'text')
    .map((block) => block.text)
    .join('')
}

const ANTHROPIC_HEADERS = {
  'Content-Type': 'application/json',
  'x-api-key': KEY,
  'anthropic-version': '2023-06-01',
}

const TOOL = {
  name: 'get_weather',
  description: '查天气',
  input_schema: {
    type: 'object',
    properties: { city: { type: 'string' }, unit: { type: 'string', enum: ['c', 'f'] } },
    required: ['city'],
  },
}

const GEMINI_TOOL = {
  functionDeclarations: [{
    name: 'get_weather',
    description: '查天气',
    parameters: {
      type: 'OBJECT',
      properties: { city: { type: 'STRING' }, unit: { type: 'STRING', enum: ['C', 'F'] } },
      required: ['city'],
    },
  }],
}

async function main() {
  // 临时数据目录放系统 temp，不往仓库里丢（AGENTS.md：仓库不留一次性文件）
  home = await mkdtemp(join(tmpdir(), 'manageapi-proto-'))
  console.log('临时数据目录:', home)

  boot('.test/mock-upstream.mjs', { MODE: 'good', PORT: String(MOCK_A) }, `mock-${MOCK_A}`)
  boot('.test/mock-upstream.mjs', { MODE: 'good', PORT: String(MOCK_B) }, `mock-${MOCK_B}`)
  boot('daemon/index.js', { MANAGE_API_HOME: home }, 'daemon', {
    inherit: true,
    args: ['--port', String(DAEMON_PORT)],
  })

  await waitFor(`${BASE}/api/state`)
  await new Promise((resolve) => setTimeout(resolve, 300))

  // ---- 配置一个 mock 站与一把网关 Key（空库启动时 daemon 会自动补 Key）----
  let state = (await call('GET', '/api/state')).json
  const gatewayKey = state.gateway?.keys?.find((k) => k.enabled)?.key
  if (!gatewayKey) throw new Error('daemon 没有生成网关 Key')
  // 用 daemon 自己的 Key，避免猜 KEY
  ANTHROPIC_HEADERS['x-api-key'] = gatewayKey

  const createdRes = await call('POST', '/api/providers', {
    body: { name: '协议测试站', baseUrl: `http://127.0.0.1:${MOCK_A}/v1` },
  })
  if (createdRes.status >= 300) throw new Error(`建站失败 ${createdRes.status}: ${createdRes.text.slice(0, 300)}`)
  state = (await call('GET', '/api/state')).json
  const provider = state.providers?.find((p) => p.name === '协议测试站')
  if (!provider) throw new Error(`建站后找不到站点: ${JSON.stringify(state.providers?.map((p) => p.name))}`)
  await call('POST', '/api/credentials', {
    body: { providerId: provider.id, label: '默认', secret: `sk-${provider.id}` },
  })
  await call('POST', `/api/providers/${provider.id}/sync`, { body: {} })
  state = (await call('GET', '/api/state')).json
  for (const offer of state.offers.filter((o) => o.providerId === provider.id)) {
    await call('PATCH', `/api/offers/${offer.id}`, { body: { ratio: 1, pricingMode: 'ratio' } })
  }

  // ---- Anthropic ----
  console.log('\n=== Anthropic Messages ===')
  {
    const res = await call('POST', '/v1/messages', {
      headers: ANTHROPIC_HEADERS,
      body: {
        model: 'test-model-a',
        max_tokens: 256,
        system: '你是测试助手',
        messages: [{ role: 'user', content: '你好' }],
      },
    })
    const message = res.json
    check('非流式状态 200', res.status === 200, res.text.slice(0, 200))
    check('返回 message 对象', message?.type === 'message' && message?.role === 'assistant')
    check('正文非空', textOfAnthropic(message).length > 0, JSON.stringify(message?.content))
    check('stop_reason 合法', ['end_turn', 'max_tokens', 'tool_use'].includes(message?.stop_reason))
    check('usage 拆成 input/output', Number(message?.usage?.input_tokens) > 0 && Number(message?.usage?.output_tokens) > 0)
    check('不是 OpenAI 形状', message?.object === undefined)
  }

  {
    const res = await call('POST', '/v1/messages', {
      headers: ANTHROPIC_HEADERS,
      body: {
        model: 'test-model-a',
        max_tokens: 256,
        stream: true,
        messages: [{ role: 'user', content: '你好' }],
      },
    })
    const events = parseSse(res.text)
    const types = events.map((e) => e.type)
    check('流式状态 200 且 text/event-stream', res.status === 200 && /text\/event-stream/.test(res.headers.get('content-type') || ''))
    check('首帧 message_start', types[0] === 'message_start', types.slice(0, 3).join(','))
    check('有 content_block_delta 文本', events.some((e) => e.type === 'content_block_delta' && e.delta?.type === 'text_delta' && e.delta.text))
    check('有 message_delta + message_stop', types.includes('message_delta') && types.at(-1) === 'message_stop')
    check('无 OpenAI 帧泄漏', !types.includes('chat.completion.chunk') && !res.text.includes('[DONE]'))
    const startUsage = events.find((e) => e.type === 'message_start')?.message?.usage
    check('message_start 带 usage', Number(startUsage?.input_tokens) >= 0 && startUsage?.output_tokens === 1)
  }

  {
    const res = await call('POST', '/v1/messages', {
      headers: ANTHROPIC_HEADERS,
      body: {
        model: 'test-model-a',
        max_tokens: 256,
        stream: true,
        tools: [TOOL],
        tool_choice: { type: 'auto' },
        messages: [{ role: 'user', content: 'USE_TOOL 查上海天气' }],
      },
    })
    const events = parseSse(res.text)
    const blockStart = events.find((e) => e.type === 'content_block_start' && e.content_block?.type === 'tool_use')
    const jsonDeltas = events.filter((e) => e.type === 'content_block_delta' && e.delta?.type === 'input_json_delta')
    const assembled = jsonDeltas.map((e) => e.delta.partial_json).join('')
    const stop = events.find((e) => e.type === 'message_delta')?.delta?.stop_reason
    check('流式工具块 tool_use', blockStart?.content_block?.name === 'get_weather', JSON.stringify(blockStart))
    check('arguments 分片可拼成 JSON', (() => {
      try {
        return JSON.parse(assembled).city === 'Shanghai'
      } catch {
        return false
      }
    })(), assembled)
    check('stop_reason=tool_use', stop === 'tool_use', stop)
  }

  {
    const res = await call('POST', '/v1/messages', {
      headers: ANTHROPIC_HEADERS,
      body: {
        model: 'test-model-a',
        max_tokens: 256,
        tools: [TOOL],
        messages: [{ role: 'user', content: 'USE_TOOL 查上海天气' }],
      },
    })
    const toolBlock = res.json?.content?.find((b) => b.type === 'tool_use')
    check('非流式 tool_use 块', toolBlock?.name === 'get_weather' && JSON.parse(toolBlock?.input ? JSON.stringify(toolBlock.input) : '{}').city === 'Shanghai', JSON.stringify(res.json?.content))
    check('非流式 stop_reason=tool_use', res.json?.stop_reason === 'tool_use', res.json?.stop_reason)
  }

  {
    const res = await call('POST', '/v1/messages/count_tokens', {
      headers: ANTHROPIC_HEADERS,
      body: { model: 'test-model-a', messages: [{ role: 'user', content: '数一下这段文字有多少 token' }] },
    })
    check('count_tokens 返回 input_tokens', res.status === 200 && Number(res.json?.input_tokens) > 0, res.text.slice(0, 120))
  }

  {
    const res = await call('POST', '/v1/messages', {
      headers: ANTHROPIC_HEADERS,
      body: { model: 'no-such-model', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    })
    check('未知模型错误是 Anthropic 形状', res.json?.type === 'error' && typeof res.json?.error?.message === 'string', res.text.slice(0, 200))
    check('未知模型状态 404', res.status === 404, String(res.status))
  }

  {
    const res = await call('GET', '/v1/models', { headers: { 'x-api-key': gatewayKey, 'anthropic-version': '2023-06-01' } })
    check('GET /v1/models 按 x-api-key 返回 Anthropic 形状', Array.isArray(res.json?.data) && res.json.data[0]?.type === 'model', res.text.slice(0, 200))
  }

  // ---- Gemini ----
  console.log('\n=== Gemini v1beta ===')
  {
    const res = await call('POST', `/v1beta/models/test-model-a:generateContent?key=${gatewayKey}`, {
      body: {
        systemInstruction: { parts: [{ text: '你是测试助手' }] },
        contents: [{ role: 'user', parts: [{ text: '你好' }] }],
        generationConfig: { maxOutputTokens: 256, temperature: 0.2 },
      },
    })
    const candidate = res.json?.candidates?.[0]
    check('非流式状态 200', res.status === 200, res.text.slice(0, 200))
    check('candidates[0].content.parts 有文本', typeof candidate?.content?.parts?.[0]?.text === 'string' && candidate.content.parts[0].text.length > 0, JSON.stringify(candidate))
    check('finishReason=STOP', candidate?.finishReason === 'STOP', candidate?.finishReason)
    check('usageMetadata 有 prompt/candidates', Number(res.json?.usageMetadata?.promptTokenCount) > 0 && Number(res.json?.usageMetadata?.candidatesTokenCount) > 0)
    check('role=model', candidate?.content?.role === 'model')
  }

  {
    const res = await call('POST', `/v1beta/models/test-model-a:streamGenerateContent?alt=sse&key=${gatewayKey}`, {
      body: { contents: [{ role: 'user', parts: [{ text: '你好' }] }] },
    })
    const events = parseSse(res.text)
    const text = events.flatMap((e) => e.candidates?.[0]?.content?.parts || []).map((p) => p.text || '').join('')
    check('SSE 流状态 200 + event-stream', res.status === 200 && /text\/event-stream/.test(res.headers.get('content-type') || ''))
    check('SSE 每帧是 Gemini candidate', events.length > 0 && events.every((e) => 'candidates' in e), res.text.slice(0, 200))
    check('SSE 拼出正文', text.length > 0, text)
    check('最后一帧 finishReason=STOP', events.at(-1)?.candidates?.[0]?.finishReason === 'STOP', JSON.stringify(events.at(-1)))
  }

  {
    const res = await call('POST', `/v1beta/models/test-model-a:streamGenerateContent?key=${gatewayKey}`, {
      body: { contents: [{ role: 'user', parts: [{ text: '你好' }] }] },
    })
    let parsed = null
    try {
      parsed = JSON.parse(res.text)
    } catch {}
    check('默认流式是 JSON 数组', Array.isArray(parsed) && parsed.length > 0, res.text.slice(0, 160))
    check('数组元素有 candidates', Array.isArray(parsed) && parsed.every((c) => c.candidates), '')
  }

  {
    const res = await call('POST', `/v1beta/models/test-model-a:generateContent?key=${gatewayKey}`, {
      body: {
        contents: [{ role: 'user', parts: [{ text: 'USE_TOOL 查上海天气' }] }],
        tools: [GEMINI_TOOL],
        toolConfig: { functionCallingConfig: { mode: 'AUTO' } },
      },
    })
    const parts = res.json?.candidates?.[0]?.content?.parts || []
    const callPart = parts.find((p) => p.functionCall)
    check('tool_use 转成 functionCall', callPart?.functionCall?.name === 'get_weather', JSON.stringify(parts))
    check('functionCall.args 是对象', callPart?.functionCall?.args?.city === 'Shanghai', JSON.stringify(callPart?.functionCall))
  }

  {
    const res = await call('POST', `/v1beta/models/test-model-a:countTokens?key=${gatewayKey}`, {
      body: { contents: [{ role: 'user', parts: [{ text: '数一下这段文字有多少 token' }] }] },
    })
    check('countTokens 返回 totalTokens', res.status === 200 && Number(res.json?.totalTokens) > 0, res.text.slice(0, 120))
  }

  {
    const res = await call('GET', '/v1beta/models', { headers: { 'x-goog-api-key': gatewayKey } })
    check('GET /v1beta/models 返回 models[]', Array.isArray(res.json?.models) && res.json.models[0]?.name?.startsWith('models/'), res.text.slice(0, 200))
  }

  {
    const res = await call('POST', `/v1beta/models/no-such-model:generateContent?key=${gatewayKey}`, {
      body: { contents: [{ role: 'user', parts: [{ text: 'hi' }] }] },
    })
    check('Gemini 错误形状 {error:{code,status}}', res.json?.error?.code === res.status && typeof res.json?.error?.status === 'string', res.text.slice(0, 200))
  }

  // ---- 旧入口回归 ----
  console.log('\n=== OpenAI 入口回归 ===')
  {
    const res = await call('GET', '/v1/models', { headers: { Authorization: `Bearer ${gatewayKey}` } })
    check('GET /v1/models 仍是 OpenAI 形状', res.json?.object === 'list' && Array.isArray(res.json?.data), res.text.slice(0, 160))
  }
  {
    const res = await call('POST', '/v1/chat/completions', {
      headers: { Authorization: `Bearer ${gatewayKey}` },
      body: { model: 'test-model-a', messages: [{ role: 'user', content: 'hi' }] },
    })
    check('OpenAI chat 仍可用', res.status === 200 && res.json?.object === 'chat.completion', res.text.slice(0, 160))
  }
  {
    const res = await call('POST', '/v1/messages', {
      headers: { 'Content-Type': 'application/json', 'x-api-key': 'wrong-key', 'anthropic-version': '2023-06-01' },
      body: { model: 'test-model-a', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] },
    })
    check('错误 Key 返回 401', res.status === 401, String(res.status))
    check('鉴权失败是 Anthropic 错误形状', res.json?.type === 'error', res.text.slice(0, 160))
  }

  console.log(`\n通过 ${passes} 项，失败 ${failures} 项`)
}

try {
  await main()
} catch (error) {
  failures += 1
  console.error('\n测试中断:', error)
} finally {
  for (const child of children) child.kill()
  if (home) await cleanupTmp(home)
  process.exit(failures ? 1 : 0)
}
