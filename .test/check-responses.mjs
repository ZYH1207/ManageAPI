/**
 * OpenAI Responses 入站方言：请求映射、响应映射、流式事件、custom 工具、
 * previous_response_id 会话续接、错误形状。
 *
 * 纯函数自检：不联网、不起 daemon。数据目录用 os.tmpdir()，不写仓库。
 */
import assert from 'node:assert/strict'
import { mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

process.env.MANAGE_API_HOME = await mkdtemp(join(tmpdir(), 'mapi-responses-'))
process.env.MANAGE_API_RESPONSE_STORE = '1'

const responses = await import('../core/protocols/responses.js')
const store = await import('../core/response-store.js')

function tick(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

// ---------------------------------------------------------------- 请求映射
{
  const parsed = await responses.parseRequest({
    model: 'deepseek-v4.1-flash',
    instructions: '你是助手',
    input: '你好',
    stream: false,
  })
  assert.equal(parsed.model, 'deepseek-v4.1-flash')
  assert.equal(parsed.stream, false)
  assert.equal(parsed.body.messages[0].role, 'system')
  assert.equal(parsed.body.messages[0].content, '你是助手')
  assert.equal(parsed.body.messages[1].role, 'user')
  assert.equal(parsed.body.messages[1].content, '你好')
  console.log('✓ 字符串 input + instructions')
}

{
  const parsed = await responses.parseRequest({
    model: 'm',
    input: [
      { type: 'message', role: 'user', content: [{ type: 'input_text', text: '看图' }, { type: 'input_image', image_url: 'https://x/y.png' }] },
    ],
  })
  const content = parsed.body.messages[0].content
  assert.ok(Array.isArray(content))
  assert.equal(content[0].type, 'text')
  assert.equal(content[1].type, 'image_url')
  console.log('✓ 多模态 input（文本 + 图片）')
}

{
  const parsed = await responses.parseRequest({
    model: 'm',
    input: [
      { type: 'message', role: 'user', content: 'hi' },
      { type: 'function_call', call_id: 'call_1', name: 'lookup', arguments: '{"q":"x"}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'result' },
      { type: 'message', role: 'user', content: '然后呢' },
    ],
  })
  const messages = parsed.body.messages
  assert.equal(messages[1].role, 'assistant')
  assert.equal(messages[1].tool_calls[0].id, 'call_1')
  assert.equal(messages[2].role, 'tool')
  assert.equal(messages[2].tool_call_id, 'call_1')
  assert.equal(messages[2].content, 'result')
  assert.equal(messages[3].content, '然后呢')
  console.log('✓ function_call / function_call_output 多轮闭环')
}

{
  const parsed = await responses.parseRequest({
    model: 'm',
    input: 'hi',
    tools: [
      { type: 'function', name: 'lookup', description: 'd', parameters: { type: 'object', properties: { q: { type: 'string' } } } },
      { type: 'custom', name: 'apply_patch', description: 'patch' },
      { type: 'web_search' },
    ],
    tool_choice: { type: 'function', name: 'lookup' },
    max_output_tokens: 123,
    text: { format: { type: 'json_schema', name: 'r', schema: { type: 'object' }, strict: true } },
  })
  assert.equal(parsed.body.tools.length, 2)
  assert.equal(parsed.body.tools[0].function.name, 'lookup')
  assert.deepEqual(parsed.body.tools[1].function.parameters.required, ['input'])
  assert.equal(parsed.body.tool_choice.function.name, 'lookup')
  assert.equal(parsed.body.max_tokens, 123)
  assert.equal(parsed.body.response_format.json_schema.name, 'r')
  assert.deepEqual(parsed.meta.customTools, ['apply_patch'])
  console.log('✓ 工具 / tool_choice / max_output_tokens / text.format')
}

// ---------------------------------------------------------------- 非流式响应
{
  const writer = responses.createWriter({
    model: 'm',
    stream: false,
    inputTokensHint: 10,
    meta: { messages: [{ role: 'user', content: 'hi' }], store: false },
  })
  const body = JSON.parse(
    writer.renderJson({
      model: 'm',
      choices: [
        {
          message: { content: 'hello', tool_calls: [{ id: 'call_1', function: { name: 'lookup', arguments: '{"q":"x"}' } }] },
          finish_reason: 'tool_calls',
        },
      ],
      usage: { prompt_tokens: 10, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 2 } },
    }),
  )
  assert.equal(body.object, 'response')
  assert.equal(body.status, 'completed')
  assert.equal(body.output[0].type, 'message')
  assert.equal(body.output[0].content[0].text, 'hello')
  assert.equal(body.output[1].type, 'function_call')
  assert.equal(body.usage.input_tokens, 10)
  assert.equal(body.usage.input_tokens_details.cached_tokens, 2)
  assert.equal(body.usage.total_tokens, 15)
  console.log('✓ 非流式：文本 + 工具调用 + usage')
}

// ---------------------------------------------------------------- 流式事件
{
  const writer = responses.createWriter({
    model: 'm',
    stream: true,
    inputTokensHint: 10,
    meta: { messages: [{ role: 'user', content: 'hi' }], store: false },
  })
  const frames = []
  frames.push(...writer.begin())
  frames.push(...writer.frame({ choices: [{ delta: { content: 'he' } }] }))
  frames.push(...writer.frame({ choices: [{ delta: { content: 'llo' }, finish_reason: 'stop' }] }))
  frames.push(...writer.frame({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } }))
  writer.noteUsage({ prompt_tokens: 10, completion_tokens: 2 })
  frames.push(...writer.finish())
  const text = frames.join('')

  assert.match(text, /event: response\.created/)
  assert.match(text, /event: response\.in_progress/)
  assert.match(text, /event: response\.output_item\.added/)
  assert.match(text, /event: response\.output_text\.delta/)
  assert.match(text, /"delta":"he"/)
  assert.match(text, /event: response\.output_text\.done/)
  assert.match(text, /"text":"hello"/)
  assert.match(text, /event: response\.completed/)
  assert.match(text, /"input_tokens":10/)
  assert.match(text, /"output_tokens":2/)
  console.log('✓ 流式：事件序列、文本拼接、completed 带 usage')
}

// ---------------------------------------------------------------- 流式中途失败
{
  const writer = responses.createWriter({
    model: 'm',
    stream: true,
    inputTokensHint: 10,
    meta: { messages: [{ role: 'user', content: 'hi' }], store: false },
  })
  const frames = []
  frames.push(...writer.begin())
  frames.push(...writer.frame({ choices: [{ delta: { content: '半截' } }] }))
  frames.push(...writer.fail('上游流中断（120 秒无数据）'))
  const text = frames.join('')
  assert.match(text, /event: response\.failed/)
  assert.match(text, /"status":"failed"/)
  assert.match(text, /上游流中断/)
  console.log('✓ 流式中途失败：response.failed')
}

// ---------------------------------------------------------------- custom 工具
{
  const writer = responses.createWriter({
    model: 'm',
    stream: true,
    inputTokensHint: 5,
    meta: { messages: [{ role: 'user', content: 'patch' }], store: false, customTools: ['apply_patch'] },
  })
  const frames = []
  frames.push(...writer.begin())
  frames.push(...writer.frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_p', function: { name: 'apply_patch', arguments: '{"input":"*** Begin' } }] } }] }))
  frames.push(...writer.frame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: ' Patch"}' } }] }, finish_reason: 'tool_calls' }] }))
  frames.push(...writer.finish())
  const text = frames.join('')
  assert.match(text, /event: response\.custom_tool_call_input\.delta/)
  assert.match(text, /event: response\.custom_tool_call_input\.done/)
  assert.match(text, /"input":"\*\*\* Begin Patch"/)
  assert.match(text, /"type":"custom_tool_call"/)
  console.log('✓ custom 工具：近似映射为 custom_tool_call 条目')
}

// ---------------------------------------------------------------- previous_response_id
{
  store.resetResponseStoreForTests()
  const writer = responses.createWriter({
    model: 'm',
    stream: false,
    inputTokensHint: 5,
    meta: { messages: [{ role: 'user', content: 'first' }], store: true, instructions: 'sys' },
  })
  const first = JSON.parse(
    writer.renderJson({
      choices: [{ message: { content: 'answer' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    }),
  )
  await tick()

  const second = await responses.parseRequest({
    model: 'm',
    previous_response_id: first.id,
    input: 'second',
  })
  const contents = second.body.messages.map((m) => `${m.role}:${m.content ?? ''}`)
  assert.ok(contents.includes('system:sys'), '应沿用上一轮的 instructions')
  assert.ok(contents.includes('user:first'), '应带上一轮的 user')
  assert.ok(contents.includes('assistant:answer'), '应带上一轮的 assistant')
  assert.equal(second.body.messages.at(-1).content, 'second')
  console.log('✓ previous_response_id：展开上一轮上下文')

  await assert.rejects(
    () => responses.parseRequest({ model: 'm', previous_response_id: 'resp_missing', input: 'x' }),
    /previous_response_id/,
  )
  console.log('✓ previous_response_id 不存在时明确报错')
}

// ---------------------------------------------------------------- 截断语义
{
  const writer = responses.createWriter({
    model: 'm',
    stream: true,
    inputTokensHint: 5,
    meta: { messages: [{ role: 'user', content: 'hi' }], store: false },
  })
  const frames = []
  frames.push(...writer.begin())
  frames.push(...writer.frame({ choices: [{ delta: { content: '半句' }, finish_reason: 'length' }] }))
  frames.push(...writer.finish())
  const text = frames.join('')
  assert.match(text, /event: response\.incomplete/)
  assert.match(text, /"status":"incomplete"/)
  assert.match(text, /"reason":"max_output_tokens"/)
  assert.doesNotMatch(text, /event: response\.completed/)
  console.log('✓ 截断：response.incomplete + status=incomplete')
}

{
  const writer = responses.createWriter({
    model: 'm',
    stream: false,
    inputTokensHint: 5,
    meta: { messages: [{ role: 'user', content: 'hi' }], store: false },
  })
  const body = JSON.parse(
    writer.renderJson({
      choices: [{ message: { content: '半句' }, finish_reason: 'length' }],
      usage: { prompt_tokens: 5, completion_tokens: 2 },
    }),
  )
  assert.equal(body.status, 'incomplete')
  assert.equal(body.incomplete_details.reason, 'max_output_tokens')
  console.log('✓ 非流式截断：status=incomplete')
}

// ---------------------------------------------------------------- 必填校验
{
  await assert.rejects(() => responses.parseRequest({ model: 'm' }), /input/)
  console.log('✓ 缺少 input 时明确报错')
}

// ---------------------------------------------------------------- 多 system 保留
{
  store.resetResponseStoreForTests()
  // 首轮：instructions=S + input 里客户端自己带的 developer 消息 D
  const first = await responses.parseRequest({
    model: 'm',
    instructions: 'S',
    input: [
      { type: 'message', role: 'developer', content: 'D' },
      { type: 'message', role: 'user', content: 'u1' },
    ],
  })
  const firstBody = JSON.parse(
    responses
      .createWriter({ model: 'm', stream: false, inputTokensHint: 5, meta: first.meta })
      .renderJson({
        choices: [{ message: { content: 'a1' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 5, completion_tokens: 2 },
      }),
  )
  assert.ok(firstBody.id)
  await tick()

  const second = await responses.parseRequest({
    model: 'm',
    previous_response_id: firstBody.id,
    input: 'u2',
  })
  const roles = second.body.messages.map((m) => `${m.role}:${m.content ?? ''}`)
  assert.equal(roles[0], 'system:S')
  assert.equal(roles[1], 'system:D', '客户端自带的 developer 消息不能被丢掉')
  assert.ok(roles.includes('user:u1'))
  assert.ok(roles.includes('assistant:a1'))
  assert.equal(roles.at(-1), 'user:u2')
  console.log('✓ 续接时保留 instructions 之外的前导 system/developer 消息')
}

// ---------------------------------------------------------------- 工具结果 / 收尾细节
{
  const parsed = await responses.parseRequest({
    model: 'm',
    input: [
      { type: 'function_call', call_id: 'c1', name: 'f', arguments: '{}' },
      { type: 'function_call_output', call_id: 'c1', output: [{ type: 'input_text', text: '42' }] },
    ],
  })
  assert.equal(parsed.body.messages.at(-1).content, '42', '数组形式的工具结果应摊平成文本')
  await assert.rejects(
    () => responses.parseRequest({ model: 'm', input: [{ type: 'function_call_output', output: 'x' }] }),
    /call_id/,
  )
  console.log('✓ 工具结果：数组摊平 / 缺 call_id 明确报错')
}

{
  const writer = responses.createWriter({
    model: 'm',
    stream: false,
    inputTokensHint: 5,
    meta: { messages: [], store: false, parallelToolCalls: false, metadata: { trace: 'abc' } },
  })
  const body = JSON.parse(
    writer.renderJson({
      choices: [{ message: { content: 'x' }, finish_reason: 'content_filter' }],
      usage: { prompt_tokens: 5, completion_tokens: 1 },
    }),
  )
  assert.equal(body.status, 'incomplete')
  assert.equal(body.incomplete_details.reason, 'content_filter')
  assert.equal(body.parallel_tool_calls, false, '应回显请求里的 parallel_tool_calls')
  assert.deepEqual(body.metadata, { trace: 'abc' })
  console.log('✓ content_filter / parallel_tool_calls / metadata 回显')
}

{
  const writer = responses.createWriter({
    model: 'm',
    stream: true,
    inputTokensHint: 5,
    meta: { messages: [{ role: 'user', content: 'hi' }], store: false },
  })
  const frames = []
  frames.push(...writer.begin())
  frames.push(...writer.frame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c', function: { name: 'f', arguments: '{}' } }] } }] }))
  frames.push(...writer.finish())
  assert.match(frames.join(''), /"type":"function_call".*?"status":"in_progress"/)
  console.log('✓ 工具条目 output_item.added 带 status:in_progress')
}

// ---------------------------------------------------------------- 会话归属
{
  store.resetResponseStoreForTests()
  const writer = responses.createWriter({
    model: 'm',
    stream: false,
    inputTokensHint: 5,
    meta: { messages: [{ role: 'user', content: 'secret' }], store: true, keyId: 'key-A' },
  })
  const saved = JSON.parse(
    writer.renderJson({
      choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 5, completion_tokens: 1 },
    }),
  )
  await tick()
  const own = await responses.parseRequest(
    { model: 'm', previous_response_id: saved.id, input: 'next' },
    { keyId: 'key-A' },
  )
  assert.ok(own.body.messages.some((m) => m.content === 'secret'))
  await assert.rejects(
    () => responses.parseRequest({ model: 'm', previous_response_id: saved.id, input: 'x' }, { keyId: 'key-B' }),
    /previous_response_id/,
  )
  console.log('✓ previous_response_id 按 Key 隔离')
}

// ---------------------------------------------------------------- 错误形状
{
  const error = JSON.parse(responses.renderError(400, 'bad request', 'invalid_request_error'))
  assert.equal(error.error.message, 'bad request')
  assert.equal(error.error.type, 'invalid_request_error')
  assert.equal(error.error.param, null)
  console.log('✓ 错误形状')
}

console.log('\ncheck-responses: 全部通过')
