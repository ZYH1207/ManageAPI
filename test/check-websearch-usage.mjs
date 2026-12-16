/**
 * 联网搜索用量统计自检。
 *
 * 钉住三件事：
 *   1. 纯函数：四种协议怎么判「请求声明了服务端搜索工具」与「响应有执行证据」
 *   2. 聚合/明细：recordUsage 的 webSearch / webSearchMissed 计数进 usage.json 汇总
 *   3. 端到端：Anthropic 原生透传返回 server_tool_use → 记 1 次已执行；
 *      Chat 带 web_search_options 但上游忽略（无 citations）→ 记 1 次「声明未执行」
 *
 * 用法：node test/check-websearch-usage.mjs
 */
import { createServer } from 'node:http'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
let failed = 0
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed += 1
    console.log(`  ✗ ${msg}${extra ? ' — ' + extra : ''}`)
  }
}

const ws = await import('../core/gateway/web-search.js')
const wire = await import('../core/gateway/wire.js')
const { createAnthropicUsageCollector } = await import('../core/gateway/anthropic-passthrough.js')
const { createGeminiUsageCollector } = await import('../core/gateway/gemini-passthrough.js')

console.log('\n[1] 纯函数：声明与执行证据')
{
  ok(ws.searchDeclaredInRequest('anthropic', { tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }] }), 'Anthropic web_search_20250305 算声明')
  ok(!ws.searchDeclaredInRequest('anthropic', { tools: [{ name: 'web_search', input_schema: { type: 'object' } }] }), 'Anthropic 带 input_schema 的 web_search 函数工具不算服务端声明')
  ok(!ws.searchDeclaredInRequest('anthropic', { tools: [{ name: 'get_weather', input_schema: { type: 'object' } }] }), '普通函数工具不算搜索声明')
  ok(ws.searchDeclaredInRequest('responses', { tools: [{ type: 'web_search' }] }), 'Responses type=web_search 算声明')
  ok(!ws.searchDeclaredInRequest('responses', { tools: [{ type: 'function', name: 'get_weather' }] }), 'Responses 普通函数不算')
  ok(ws.searchDeclaredInRequest('gemini', { tools: [{ google_search: {} }] }), 'Gemini google_search 算声明')
  ok(ws.searchDeclaredInRequest('chat', { web_search_options: {} }), 'Chat web_search_options 算声明')
  ok(!ws.searchDeclaredInRequest('chat', { messages: [] }), '普通 chat 不算')

  ok(ws.anthropicPayloadSearched({ content: [{ type: 'server_tool_use', name: 'web_search' }, { type: 'web_search_tool_result' }] }), 'Anthropic 非流式：server_tool_use / web_search_tool_result → 已执行')
  ok(ws.anthropicPayloadSearched({ usage: { server_tool_use: { web_search_requests: 2 } } }), 'Anthropic usage.server_tool_use.web_search_requests → 已执行')
  ok(ws.anthropicPayloadSearched({ type: 'content_block_start', content_block: { type: 'server_tool_use', name: 'web_search' } }), 'Anthropic 流式 content_block_start 也认')
  ok(!ws.anthropicPayloadSearched({ content: [{ type: 'text', text: '我没有 web_search 工具' }] }), '只有文字模型回答不算执行')
  ok(ws.responsesPayloadSearched({ output: [{ type: 'web_search_call', status: 'completed' }] }), 'Responses web_search_call → 已执行')
  ok(ws.responsesPayloadSearched({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'x', annotations: [{ type: 'url_citation', url_citation: { url: 'https://e.com' } }] }] }] }), 'Responses url_citation 注释 → 已执行')
  ok(!ws.responsesPayloadSearched({ output: [{ type: 'message', content: [{ type: 'output_text', text: 'x' }] }] }), 'Responses 普通文本不算')
  ok(ws.chatPayloadSearched({ choices: [{ message: { content: 'x', annotations: [{ type: 'url_citation' }] } }] }), 'Chat 带 url_citation 注释 → 已执行')
  ok(ws.chatPayloadSearched({ search_results: [{ title: 'x' }] }), 'Chat search_results → 已执行')
  ok(!ws.chatPayloadSearched({ choices: [{ message: { content: '我不会联网' } }] }), 'Chat 普通回答不算')
  ok(ws.geminiPayloadSearched({ candidates: [{ groundingMetadata: { webSearchQueries: ['x'] } }] }), 'Gemini groundingMetadata → 已执行')
  ok(!ws.geminiPayloadSearched({ candidates: [{ content: { parts: [{ text: 'OK' }] } }] }), 'Gemini 普通回答不算')
}

console.log('\n[2] 流式 inspector / 非流式 extractor 也会带出 webSearchUsed')
{
  const r1 = wire.createStreamInspector('responses')
  r1.inspect({ type: 'response.output_item.added', item: { type: 'web_search_call' } })
  ok(r1.state.webSearchUsed === true, 'Responses 流式 output_item web_search_call → webSearchUsed')

  const r2 = wire.createStreamInspector('responses')
  r2.inspect({ type: 'response.completed', response: { output: [{ type: 'message', content: [{ type: 'output_text', text: 'x', annotations: [{ type: 'url_citation', url_citation: { url: 'https://e.com' } }] }] }] } })
  ok(r2.state.webSearchUsed === true, 'Responses response.completed 带引用 → webSearchUsed')

  const c1 = wire.createStreamInspector('chat')
  c1.inspect({ choices: [{ delta: { content: 'x', annotations: [{ type: 'url_citation', url_citation: { url: 'https://e.com' } }] } }] })
  ok(c1.state.webSearchUsed === true, 'Chat 流式 delta 带引用注释 → webSearchUsed')

  ok(wire.extractNonStream('responses', { output: [{ type: 'web_search_call' }] }).realCheck.webSearchUsed === true, 'extractNonStream responses 带 web_search_call')
  ok(wire.extractNonStream('chat', { choices: [{ message: { content: 'x', annotations: [{ type: 'url_citation' }] } }] }).realCheck.webSearchUsed === true, 'extractNonStream chat 带引用')

  const ca = createAnthropicUsageCollector()
  ca.feed('event: content_block_start\n')
  ca.feed('data: {"type":"content_block_start","index":0,"content_block":{"type":"server_tool_use","id":"s1","name":"web_search","input":{}}}\n\n')
  ca.finish()
  ok(ca.searchUsed() === true, 'Anthropic 透传 collector：SSE server_tool_use → searchUsed')

  const cg = createGeminiUsageCollector()
  cg.feed('data: {"candidates":[{"content":{"parts":[{"text":"x"}]},"groundingMetadata":{"webSearchQueries":["x"],"groundingChunks":[{"web":{"uri":"https://e.com"}}]}}],"usageMetadata":{"promptTokenCount":1,"candidatesTokenCount":1}}\n\n')
  cg.finish()
  ok(cg.searchUsed() === true, 'Gemini 透传 collector：groundingMetadata → searchUsed')
}

console.log('\n[3] 聚合与明细：webSearch / webSearchMissed 计数')
{
  const home = await mkdtemp(join(tmpdir(), 'mapi-websearch-usage-'))
  process.env.MANAGE_API_HOME = home
  const usage = await import('../core/ledger/usage.js')
  const ledger = await import('../core/ledger/usage-ledger.js')
  await usage.recordUsage({ keyId: 'k1', providerId: 'p1', model: 'm1', ok: true, webSearch: true, webSearchDeclared: true })
  await usage.recordUsage({ keyId: 'k1', providerId: 'p1', model: 'm1', ok: true, webSearch: false, webSearchDeclared: true })
  await usage.recordUsage({ keyId: 'k1', providerId: 'p1', model: 'm1', ok: true })
  const summary = await usage.usageSummary({ days: 1 })
  const totals = summary.totals
  ok(totals.requests === 3, '3 次请求都记进汇总')
  ok(totals.webSearch === 1, 'webSearch=1（只有响应带执行证据的那次）', String(totals.webSearch))
  ok(totals.webSearchMissed === 1, 'webSearchMissed=1（声明了但未执行）', String(totals.webSearchMissed))
  ok(summary.byProvider.p1?.webSearch === 1 && summary.byProvider.p1?.webSearchMissed === 1, '按站点切面同样带计数')
  ok(summary.byModel.m1?.webSearch === 1 && summary.byModel.m1?.webSearchMissed === 1, '按模型切面同样带计数')
  const row1 = ledger.ledgerEntry({ webSearch: true, webSearchDeclared: true })
  const row2 = ledger.ledgerEntry({ webSearch: false, webSearchDeclared: true })
  ok(row1.webSearch === true && row1.webSearchDeclared === true && row2.webSearch === false && row2.webSearchDeclared === true, '明细行保留 webSearch / webSearchDeclared')
  await rm(home, { recursive: true, force: true }).catch(() => {})
}

console.log('\n[4] 端到端：Anthropic 服务端搜索执行 → 记已执行；Chat 声明被忽略 → 记声明未执行')
{
  const HOME = await mkdtemp(join(tmpdir(), 'mapi-ws-e2e-'))
  const APP_PORT = 4391
  const UP_PORT = 5313
  const BASE = `http://127.0.0.1:${APP_PORT}`
  const ANTHRO_JSON = JSON.stringify({
    id: 'msg_ws', type: 'message', role: 'assistant', model: 'claude-opus-4-5',
    content: [
      { type: 'server_tool_use', id: 'srvtoolu_1', name: 'web_search', input: { query: 'x' } },
      { type: 'web_search_tool_result', tool_use_id: 'srvtoolu_1', content: [{ type: 'web_search_result', url: 'https://e.com', title: 'E' }] },
      { type: 'text', text: '搜到了' },
    ],
    stop_reason: 'end_turn', usage: { input_tokens: 10, output_tokens: 5 },
  })
  const upstream = createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1')
    for await (const _chunk of req) { /* drain */ }
    if (url.pathname.endsWith('/models')) {
      const ids = url.pathname.startsWith('/b/') ? ['chat-model'] : ['claude-opus-4-5']
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ object: 'list', data: ids.map((id) => ({ id })) }))
      return
    }
    if (url.pathname === '/a/v1/messages') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(ANTHRO_JSON)
      return
    }
    if (url.pathname === '/b/v1/chat/completions') {
      res.writeHead(200, { 'Content-Type': 'application/json' })
      res.end(JSON.stringify({ id: 'c1', object: 'chat.completion', model: 'chat-model', choices: [{ index: 0, message: { role: 'assistant', content: '我不会联网搜索' }, finish_reason: 'stop' }], usage: { prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 } }))
      return
    }
    res.writeHead(404).end('{}')
  })
  await new Promise((r) => upstream.listen(UP_PORT, '127.0.0.1', r))
  const app = spawn(process.execPath, ['daemon/index.js', '--port', String(APP_PORT)], { cwd: ROOT, env: { ...process.env, MANAGE_API_HOME: HOME }, stdio: 'ignore' })
  try {
    for (let i = 0; i < 100; i += 1) {
      try { if ((await fetch(`${BASE}/api/health`)).ok) break } catch { /* wait */ }
      await new Promise((r) => setTimeout(r, 150))
    }
    async function call(method, path, body) {
      const r = await fetch(`${BASE}${path}`, { method, headers: body === undefined ? {} : { 'Content-Type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
      const d = await r.json().catch(() => ({}))
      if (!r.ok) throw new Error(`${method} ${path} ${r.status} ${JSON.stringify(d)}`)
      return d
    }
    let state = await call('GET', '/api/state')
    let key = state.gateway?.keys?.find((k) => k.enabled)?.key
    if (!key) {
      state = await call('POST', '/api/gateway/keys', { name: 'ws-e2e' })
      key = state.gateway.keys.find((k) => k.name === 'ws-e2e')?.key
    }
    async function addSite(name, prefix) {
      let st = await call('POST', '/api/providers', { name, baseUrl: `http://127.0.0.1:${UP_PORT}/${prefix}/v1` })
      const p = st.providers.find((x) => x.name === name)
      await call('POST', '/api/credentials', { providerId: p.id, label: '默认', secret: `sk-${p.id}` })
      st = await call('POST', `/api/providers/${p.id}/sync`, {})
      const offers = st.offers.filter((o) => o.providerId === p.id)
      for (const o of offers) await call('PATCH', `/api/offers/${o.id}`, { inPrice: 1, outPrice: 2, currency: 'USD', priceUnit: 'per_mtok', ratio: null })
      return { p, offers }
    }
    const siteA = await addSite('Anthropic 搜索站', 'a')
    const siteB = await addSite('普通 Chat 站', 'b')
    await call('PATCH', `/api/offers/${siteA.offers[0].id}`, { upstreamProtocol: 'anthropic' })

    const res1 = await fetch(`${BASE}/v1/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'x-api-key': key },
      body: JSON.stringify({ model: 'claude-opus-4-5', max_tokens: 32, tools: [{ type: 'web_search_20250305', name: 'web_search', max_uses: 1 }], messages: [{ role: 'user', content: '搜一下' }] }),
    })
    ok(res1.status === 200, 'Anthropic 搜索请求 200', String(res1.status))
    await res1.text()

    const res2 = await fetch(`${BASE}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
      body: JSON.stringify({ model: 'chat-model', web_search_options: {}, messages: [{ role: 'user', content: '搜一下' }] }),
    })
    ok(res2.status === 200, 'Chat 声明搜索请求 200', String(res2.status))
    await res2.text()

    await new Promise((r) => setTimeout(r, 300))
    const raw = JSON.parse(await readFile(join(HOME, 'usage.json'), 'utf8'))
    let webSearch = 0
    let missed = 0
    for (const bucket of Object.values(raw.days || {})) {
      for (const row of Object.values(bucket)) {
        webSearch += Number(row.webSearch) || 0
        missed += Number(row.webSearchMissed) || 0
      }
    }
    ok(webSearch === 1, '用量账本记到 1 次联网搜索已执行（Anthropic 透传）', String(webSearch))
    ok(missed === 1, '用量账本记到 1 次声明了搜索但未执行（Chat 被忽略）', String(missed))
    ok(siteA.offers.length === 1 && siteB.offers.length === 1, '两个站各 1 条供给')
  } finally {
    app.kill()
    upstream.close()
    await rm(HOME, { recursive: true, force: true }).catch(() => {})
  }
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
