/**
 * OpenAI Responses 入站协议 ⇄ OpenAI chat/completions。
 *
 * 客户端（Codex、OpenAI Responses SDK 等）说的是 `POST /v1/responses`：
 *   - `instructions` 是顶层系统提示，`input` 可以是字符串或条目数组
 *   - 工具调用是 `function_call` / `custom_tool_call` 条目，结果是
 *     `function_call_output` / `custom_tool_call_output`
 *   - 响应是 `output[]` 条目数组，流式是带 `event:` 名的 SSE
 *   - 支持 `previous_response_id` 让服务端续接上下文
 *
 * 上游只会 OpenAI chat/completions，所以这里做双向翻译：
 *   parseRequest()  Responses 请求 → chat/completions 请求
 *   createWriter()  chat/completions 响应/流 → Responses 响应/流
 *
 * 能力边界（详见 docs/protocols-responses.md）：
 *   - 文本 / 流式 / 函数调用 / usage / 错误：无损
 *   - reasoning 正文：映射成 reasoning 条目，但签名无法保留
 *   - custom 工具：近似映射成 function，参数包成 `{"input":"..."}`
 *   - previous_response_id：用 core/response-store.js 自己模拟
 *   - 服务端托管工具（web_search 等）、加密推理：明确降级并留痕
 */

import { randomBytes } from 'node:crypto'
import { ProtocolError, sse, parseToolArguments } from './common.js'
import { getResponse, saveResponse, responseStoreEnabled } from '../response-store.js'

export { getResponse as getStoredResponse, deleteResponse as deleteStoredResponse, flushResponseStore } from '../response-store.js'

const ERROR_TYPES = {
  400: 'invalid_request_error',
  401: 'authentication_error',
  403: 'permission_error',
  404: 'not_found_error',
  413: 'request_too_large',
  429: 'rate_limit_error',
  500: 'api_error',
  502: 'api_error',
  503: 'overloaded_error',
  529: 'overloaded_error',
}

/** custom 工具在 chat 侧的参数名：把自由文本包成一个字符串参数。 */
const CUSTOM_INPUT_KEY = 'input'

function newId(prefix) {
  return `${prefix}_${randomBytes(12).toString('hex')}`
}

/**
 * 只告警一次，避免每个请求都刷屏；降级清单本身写在文档里。
 * feature 可能来自客户端（content/tool 的 type），所以要去控制字符、截断并限长，
 * 否则一个请求就能塞入无限多唯一 key 撑大 Set、或借换行伪造日志。
 */
const MAX_DEGRADED_KEYS = 200
const degraded = new Set()
function degrade(feature, detail) {
  const key = String(feature || 'unknown')
    .replace(/[\r\n\u0000-\u001f\u007f]/g, ' ')
    .slice(0, 80)
  if (degraded.has(key) || degraded.size >= MAX_DEGRADED_KEYS) return
  degraded.add(key)
  console.warn(`[responses] 降级：${key}${detail ? `（${detail}）` : ''}`)
}

function textOf(value) {
  if (typeof value === 'string') return value
  if (!Array.isArray(value)) return ''
  return value
    .map((part) => {
      if (typeof part === 'string') return part
      if (part?.type === 'text' || part?.type === 'input_text' || part?.type === 'output_text') {
        return String(part.text ?? '')
      }
      return ''
    })
    .filter(Boolean)
    .join('\n')
}

function normalizeRole(role) {
  if (role === 'developer' || role === 'system') return 'system'
  if (role === 'assistant') return 'assistant'
  return 'user'
}

/** Responses 的 content 数组 → chat 的 content（字符串或 part 数组）。 */
function convertContent(content, role) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    const type = part.type
    if (type === 'input_text' || type === 'output_text' || type === 'text' || type === 'summary_text') {
      parts.push({ type: 'text', text: String(part.text ?? '') })
    } else if (type === 'input_image' || type === 'image_url') {
      const url = part.image_url?.url ?? part.image_url ?? part.url
      if (url) parts.push({ type: 'image_url', image_url: { url: String(url) } })
      else if (part.file_id) parts.push({ type: 'text', text: `[image:${part.file_id}]` })
      else degrade('input_image', '缺少 image_url，已忽略')
    } else if (type === 'input_file' || type === 'file') {
      // chat 没有通用的文件输入；把文件名当文本传，至少让模型知道有附件
      const name = part.filename || part.file_id || 'file'
      parts.push({ type: 'text', text: `[file:${name}]` })
      degrade('input_file', 'Chat Completions 没有通用文件输入，已降级为文件名')
    } else if (type === 'refusal') {
      parts.push({ type: 'text', text: String(part.refusal ?? '') })
    } else {
      degrade(`content:${type}`, '未识别的 content part，已忽略')
    }
  }
  if (!parts.length) return ''
  if (parts.every((part) => part.type === 'text')) return parts.map((part) => part.text).join('\n')
  // assistant 一般只接受字符串；带图片时退回文本拼接
  if (role === 'assistant') return parts.map((part) => part.text ?? '').filter(Boolean).join('\n')
  return parts
}

/**
 * Responses 的 `input` → chat 的 messages。
 * 连续的 function_call / custom_tool_call 条目要合并成同一条 assistant 消息，
 * 否则上游会看到多条只有 tool_calls 的消息，部分站点会直接 400。
 */
function convertInput(input) {
  const messages = []
  if (typeof input === 'string') {
    if (input.length) messages.push({ role: 'user', content: input })
    return messages
  }
  if (!Array.isArray(input)) return messages

  let pendingCalls = []
  const flushCalls = () => {
    if (!pendingCalls.length) return
    messages.push({ role: 'assistant', content: null, tool_calls: pendingCalls })
    pendingCalls = []
  }

  for (const item of input) {
    if (typeof item === 'string') {
      flushCalls()
      if (item.length) messages.push({ role: 'user', content: item })
      continue
    }
    if (!item || typeof item !== 'object') continue

    const type = item.type || (item.role ? 'message' : '')
    if (type === 'message' || item.role) {
      flushCalls()
      const role = normalizeRole(item.role)
      const content = convertContent(item.content, role)
      messages.push({ role, content })
      continue
    }

    if (type === 'function_call' || type === 'custom_tool_call') {
      const name = String(item.name ?? '')
      if (!name) {
        degrade(type, '缺少工具名，已忽略')
        continue
      }
      const args =
        type === 'custom_tool_call'
          ? JSON.stringify({ [CUSTOM_INPUT_KEY]: String(item.input ?? '') })
          : String(item.arguments ?? '{}')
      pendingCalls.push({
        id: String(item.call_id || item.id || newId('call')),
        type: 'function',
        function: { name, arguments: args },
      })
      continue
    }

    if (type === 'function_call_output' || type === 'custom_tool_call_output') {
      flushCalls()
      const callId = String(item.call_id || '')
      if (!callId) {
        throw new ProtocolError(`${type} 缺少 call_id`, 400, 'invalid_request_error')
      }
      const output = item.output
      let text
      if (typeof output === 'string') {
        text = output
      } else if (Array.isArray(output)) {
        // Responses 允许工具结果是一组 input content part；文本要摊平，不能整个 JSON.stringify
        text = textOf(output)
        if (
          output.some(
            (part) =>
              part &&
              typeof part === 'object' &&
              !['input_text', 'output_text', 'text', 'summary_text'].includes(part.type),
          )
        ) {
          degrade('function_call_output:multimodal', '工具结果里的图片/文件无法映射，已只保留文本')
        }
      } else {
        text = JSON.stringify(output ?? '')
      }
      messages.push({ role: 'tool', tool_call_id: callId, content: text })
      continue
    }

    if (type === 'reasoning' || type === 'item_reference') {
      degrade(type, '上游 Chat Completions 没有对应条目，已忽略')
      continue
    }
    degrade(type || 'unknown-input-item', '未识别的 input 条目，已忽略')
  }
  flushCalls()
  return messages
}

function convertTools(tools) {
  const converted = []
  const customTools = []
  if (!Array.isArray(tools)) return { tools: converted, customTools }

  for (const tool of tools) {
    if (!tool || typeof tool !== 'object') continue
    const type = tool.type || (tool.name ? 'function' : '')
    // 兼容误传的 chat 形状 {type:'function', function:{...}}
    const flat = tool.function && typeof tool.function === 'object' ? tool.function : tool

    if (type === 'function') {
      const name = String(flat.name ?? '')
      if (!name) continue
      converted.push({
        type: 'function',
        function: {
          name,
          description: String(flat.description ?? ''),
          parameters:
            flat.parameters && typeof flat.parameters === 'object'
              ? flat.parameters
              : { type: 'object', properties: {} },
          ...(flat.strict !== undefined ? { strict: Boolean(flat.strict) } : {}),
        },
      })
      continue
    }

    if (type === 'custom') {
      const name = String(flat.name ?? '')
      if (!name) continue
      customTools.push(name)
      converted.push({
        type: 'function',
        function: {
          name,
          description: String(flat.description ?? ''),
          parameters: {
            type: 'object',
            properties: {
              [CUSTOM_INPUT_KEY]: { type: 'string', description: '原始工具输入（自由格式文本）' },
            },
            required: [CUSTOM_INPUT_KEY],
          },
        },
      })
      degrade('custom-tool', '自由格式工具已近似映射为带 input 字符串参数的 function')
      continue
    }

    // web_search / file_search / computer_use / code_interpreter / image_generation / mcp …
    degrade(`tool:${type}`, '服务端托管工具无法映射到 Chat Completions，已忽略')
  }
  return { tools: converted, customTools }
}

function convertToolChoice(choice) {
  if (choice === undefined || choice === null) return undefined
  if (typeof choice === 'string') {
    return ['auto', 'none', 'required'].includes(choice) ? choice : undefined
  }
  if (typeof choice !== 'object') return undefined
  if (choice.type === 'function' || choice.type === 'custom') {
    const name = String(choice.name ?? choice.function?.name ?? '')
    return name ? { type: 'function', function: { name } } : undefined
  }
  if (choice.type === 'allowed_tools') {
    const mode = String(choice.mode ?? 'auto')
    if (mode === 'required') return 'required'
    if (mode === 'none') return 'none'
    return 'auto'
  }
  degrade(`tool_choice:${choice.type}`, '未识别的 tool_choice，已忽略')
  return undefined
}

function convertTextFormat(text) {
  const format = text?.format
  if (!format || typeof format !== 'object') return undefined
  if (format.type === 'json_schema') {
    return {
      type: 'json_schema',
      json_schema: {
        name: String(format.name || 'response'),
        schema: format.schema && typeof format.schema === 'object' ? format.schema : { type: 'object' },
        ...(format.strict !== undefined ? { strict: Boolean(format.strict) } : {}),
      },
    }
  }
  if (format.type === 'json_object') return { type: 'json_object' }
  if (format.type === 'text') return undefined
  degrade(`text.format:${format.type}`, '未识别的输出格式，已忽略')
  return undefined
}

/** Responses 请求 → chat/completions 请求。history 来自 previous_response_id。 */
function buildChatRequest(rawBody, route = {}, history = [], stored = null) {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new ProtocolError('请求体必须是 JSON 对象')
  }
  const model = String(rawBody.model ?? route.model ?? stored?.model ?? '').trim()
  if (!model) throw new ProtocolError('请求体缺少 model 字段')

  const stream = route.stream ?? rawBody.stream === true
  // OpenAI 的 store 默认 true；这里同样默认保存，方便 previous_response_id 续接
  const store = rawBody.store !== false

  let base = Array.isArray(history) ? history.map((message) => ({ ...message })) : []
  let systemText = textOf(rawBody.instructions).trim()
  let systemFromBase = false
  // 上一轮的 instructions 只在本次没传时沿用；传了就替换，避免两条 system 叠加
  if (!systemText && base.length && base[0]?.role === 'system') {
    systemText = String(base[0].content ?? '')
    systemFromBase = true
  }
  if (!systemText && stored?.instructions) systemText = String(stored.instructions)
  if (systemText) {
    // 只替换「代表 instructions 的那一条」system。历史里可能还有客户端自己塞的
    // developer/system 前导消息（首轮 input 里的），无差别 shift 会把它们静默丢掉。
    const first = base[0]
    const isStoredInstructions =
      first?.role === 'system' &&
      (systemFromBase || (!stored || String(first.content ?? '') === String(stored.instructions ?? '')))
    if (isStoredInstructions) base.shift()
  }

  if (rawBody.input === undefined || rawBody.input === null) {
    throw new ProtocolError('input 不能为空')
  }
  const inputMessages = convertInput(rawBody.input)
  const messages = [
    ...(systemText ? [{ role: 'system', content: systemText }] : []),
    ...base,
    ...inputMessages,
  ]
  if (!messages.length) throw new ProtocolError('input 不能为空')

  const body = { model, messages, stream }

  const maxOutput = Number(rawBody.max_output_tokens)
  if (Number.isFinite(maxOutput) && maxOutput > 0) body.max_tokens = Math.floor(maxOutput)
  if (rawBody.temperature !== undefined) body.temperature = rawBody.temperature
  if (rawBody.top_p !== undefined) body.top_p = rawBody.top_p
  if (rawBody.parallel_tool_calls !== undefined) {
    body.parallel_tool_calls = Boolean(rawBody.parallel_tool_calls)
  }
  if (rawBody.user) body.user = String(rawBody.user)
  else if (rawBody.metadata?.user_id) body.user = String(rawBody.metadata.user_id)

  const responseFormat = convertTextFormat(rawBody.text)
  if (responseFormat) body.response_format = responseFormat

  const { tools, customTools } = convertTools(rawBody.tools)
  if (tools.length) body.tools = tools
  const toolChoice = convertToolChoice(rawBody.tool_choice)
  if (toolChoice !== undefined) body.tool_choice = toolChoice

  // 明确降级：不静默假装支持
  if (rawBody.reasoning) degrade('reasoning', '推理强度/摘要无法透传，已忽略')
  if (Array.isArray(rawBody.include) && rawBody.include.length) {
    degrade('include', '加密推理等 include 项无法透传，已忽略')
  }
  if (rawBody.truncation && rawBody.truncation !== 'disabled') {
    degrade('truncation', '自动截断无法映射，已忽略')
  }
  if (rawBody.background === true) degrade('background', '后台响应不支持，已按同步处理')
  if (rawBody.prompt_cache_key) degrade('prompt_cache_key', '上游没有对应字段，已忽略')
  if (rawBody.max_tool_calls) degrade('max_tool_calls', '上游没有对应字段，已忽略')

  return {
    body,
    model,
    stream,
    meta: {
      customTools,
      store,
      previousResponseId: rawBody.previous_response_id ? String(rawBody.previous_response_id) : null,
      instructions: systemText || null,
      messages,
      maxOutputTokens: body.max_tokens ?? null,
      parallelToolCalls: body.parallel_tool_calls ?? null,
      temperature: body.temperature,
      topP: body.top_p,
      text: rawBody.text ?? null,
      toolChoice: rawBody.tool_choice ?? null,
      tools: rawBody.tools ?? null,
      metadata: rawBody.metadata && typeof rawBody.metadata === 'object' ? rawBody.metadata : {},
    },
  }
}

/** 入口：带 previous_response_id 时先从会话存储里把历史展开。 */
export async function parseRequest(rawBody, route = {}) {
  const previousId = rawBody?.previous_response_id ? String(rawBody.previous_response_id) : null
  let history = []
  let stored = null
  if (previousId) {
    stored = await getResponse(previousId)
    // 与 GET/DELETE 同一套归属规则：记录带 keyId 时必须由同一个网关 Key 续接。
    // 旧记录没有 keyId，保持兼容放行。
    const ownerMismatch =
      stored && stored.keyId && route.keyId && String(stored.keyId) !== String(route.keyId)
    if (!stored || ownerMismatch) {
      throw new ProtocolError(
        `previous_response_id 不存在或已过期：${previousId}（默认保留 24 小时，可用 store:false 关闭保存）`,
        400,
        'invalid_request_error',
      )
    }
    history = Array.isArray(stored.messages) ? stored.messages : []
  }
  return buildChatRequest(rawBody, route, history, stored)
}

export async function countTokensRequest(rawBody, route = {}) {
  return parseRequest(rawBody, { ...route, stream: false })
}

/** chat 的 finish_reason → Responses 的 incomplete_details；其余视为正常完成。 */
function incompleteFor(reason) {
  if (reason === 'length') return { reason: 'max_output_tokens' }
  if (reason === 'content_filter') return { reason: 'content_filter' }
  return null
}

function usagePayload(usage, hint = 0) {
  const input = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? hint) || 0
  const cached = Number(usage?.prompt_tokens_details?.cached_tokens ?? usage?.cache_read_input_tokens) || 0
  const output = Number(usage?.completion_tokens ?? usage?.output_tokens) || 0
  const reasoning = Number(usage?.completion_tokens_details?.reasoning_tokens) || 0
  return {
    input_tokens: input,
    input_tokens_details: { cached_tokens: cached },
    output_tokens: output,
    output_tokens_details: { reasoning_tokens: reasoning },
    total_tokens: input + output,
  }
}

/** custom 工具的参数是 `{"input":"..."}`；解析失败就按原始文本处理。 */
function customInputOf(raw) {
  const parsed = parseToolArguments(raw)
  if (parsed && typeof parsed === 'object' && typeof parsed.input === 'string') return parsed.input
  if (typeof parsed === 'string') return parsed
  return String(raw ?? '')
}

/**
 * 流式/非流式响应写出器。
 *
 * Responses 的流是一串带 `event:` 名的 SSE：created → in_progress →
 * output_item.added / output_text.delta … → completed。
 * 这里把上游的 OpenAI delta 逐帧翻译成这套事件，并在 completed 里补全 output 与 usage。
 */
export function createWriter({ model, stream, inputTokensHint = 0, meta = {} }) {
  const id = newId('resp')
  const createdAt = Math.floor(Date.now() / 1000)
  const customTools = new Set(Array.isArray(meta.customTools) ? meta.customTools : [])
  const storeEnabled = meta.store !== false && responseStoreEnabled()
  const inputMessages = Array.isArray(meta.messages) ? meta.messages : []

  let sequence = 0
  let started = false
  let saved = false
  let usage = null
  let finalReason = null
  let nextOutputIndex = 0

  let textItem = null
  let reasoningItem = null
  const toolItems = new Map()

  const ev = (type, data) => sse(type, { type, sequence_number: sequence++, ...data })

  function responseObject(status, output, usageValue, incompleteDetails = null) {
    return {
      id,
      object: 'response',
      created_at: createdAt,
      status,
      error: null,
      incomplete_details: incompleteDetails,
      instructions: meta.instructions ?? null,
      max_output_tokens: meta.maxOutputTokens ?? null,
      model,
      output: output ?? [],
      parallel_tool_calls: meta.parallelToolCalls ?? true,
      previous_response_id: meta.previousResponseId ?? null,
      reasoning: null,
      store: storeEnabled,
      temperature: meta.temperature ?? null,
      text: meta.text ?? null,
      tool_choice: meta.toolChoice ?? null,
      tools: meta.tools ?? null,
      top_p: meta.topP ?? null,
      truncation: 'disabled',
      usage: usageValue ?? null,
      metadata: meta.metadata ?? {},
    }
  }

  function startEvents() {
    if (started) return []
    started = true
    const initial = responseObject('in_progress', [], null)
    return [
      ev('response.created', { response: initial }),
      ev('response.in_progress', { response: initial }),
    ]
  }

  function ensureStarted(frames) {
    if (!started) frames.push(...startEvents())
  }

  function openReasoning(frames) {
    if (!reasoningItem) {
      reasoningItem = { outputIndex: nextOutputIndex++, itemId: newId('rs'), text: '', opened: false, closed: false }
    }
    if (reasoningItem.opened) return
    reasoningItem.opened = true
    frames.push(
      ev('response.output_item.added', {
        output_index: reasoningItem.outputIndex,
        item: { type: 'reasoning', id: reasoningItem.itemId, status: 'in_progress', summary: [] },
      }),
    )
    frames.push(
      ev('response.reasoning_summary_part.added', {
        item_id: reasoningItem.itemId,
        output_index: reasoningItem.outputIndex,
        summary_index: 0,
        part: { type: 'summary_text', text: '' },
      }),
    )
  }

  function openText(frames) {
    if (!textItem) {
      textItem = { outputIndex: nextOutputIndex++, itemId: newId('msg'), text: '', opened: false, closed: false }
    }
    if (textItem.opened) return
    textItem.opened = true
    frames.push(
      ev('response.output_item.added', {
        output_index: textItem.outputIndex,
        item: { type: 'message', id: textItem.itemId, status: 'in_progress', role: 'assistant', content: [] },
      }),
    )
    frames.push(
      ev('response.content_part.added', {
        item_id: textItem.itemId,
        output_index: textItem.outputIndex,
        content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      }),
    )
  }

  function ensureToolOpened(block, frames) {
    if (block.opened) return
    block.opened = true
    if (!block.name) block.name = `tool_${block.outputIndex}`
    if (!block.itemId) block.itemId = newId(block.custom ? 'ctc' : 'fc')
    if (!block.callId) block.callId = newId('call')
    frames.push(
      ev('response.output_item.added', {
        output_index: block.outputIndex,
        item: block.custom
          ? {
              type: 'custom_tool_call',
              id: block.itemId,
              call_id: block.callId,
              name: block.name,
              input: '',
              status: 'in_progress',
            }
          : {
              type: 'function_call',
              id: block.itemId,
              call_id: block.callId,
              name: block.name,
              arguments: '',
              status: 'in_progress',
            },
      }),
    )
    // 名字晚到的情况下，之前缓冲的参数在这里补发
    if (!block.custom && block.args.length > block.emitted) {
      const delta = block.args.slice(block.emitted)
      block.emitted = block.args.length
      frames.push(
        ev('response.function_call_arguments.delta', {
          item_id: block.itemId,
          output_index: block.outputIndex,
          delta,
        }),
      )
    }
  }

  function openTool(call, frames) {
    const key = String(call.index ?? 0)
    let block = toolItems.get(key)
    if (!block) {
      block = {
        outputIndex: nextOutputIndex++,
        itemId: '',
        callId: '',
        name: '',
        custom: false,
        args: '',
        emitted: 0,
        opened: false,
        closed: false,
      }
      toolItems.set(key, block)
    }
    if (!block.callId) block.callId = String(call.id || newId('call'))
    const name = String(call.function?.name ?? '')
    if (name && !block.name) {
      block.name = name
      block.custom = customTools.has(name)
    }
    if (block.name) ensureToolOpened(block, frames)

    const args = call.function?.arguments
    if (typeof args === 'string' && args.length) {
      block.args += args
      if (block.opened && !block.custom) {
        const delta = block.args.slice(block.emitted)
        block.emitted = block.args.length
        if (delta) {
          frames.push(
            ev('response.function_call_arguments.delta', {
              item_id: block.itemId,
              output_index: block.outputIndex,
              delta,
            }),
          )
        }
      }
    }
  }

  function buildOutputItems() {
    const rows = []
    if (reasoningItem) {
      if (!reasoningItem.itemId) reasoningItem.itemId = newId('rs')
      rows.push({
        outputIndex: reasoningItem.outputIndex,
        item: {
          type: 'reasoning',
          id: reasoningItem.itemId,
          status: 'completed',
          summary: reasoningItem.text ? [{ type: 'summary_text', text: reasoningItem.text }] : [],
        },
      })
    }
    if (textItem) {
      if (!textItem.itemId) textItem.itemId = newId('msg')
      rows.push({
        outputIndex: textItem.outputIndex,
        item: {
          type: 'message',
          id: textItem.itemId,
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: textItem.text, annotations: [] }],
        },
      })
    }
    for (const block of toolItems.values()) {
      if (!block.itemId) block.itemId = newId(block.custom ? 'ctc' : 'fc')
      if (!block.callId) block.callId = newId('call')
      rows.push({
        outputIndex: block.outputIndex,
        item: block.custom
          ? {
              type: 'custom_tool_call',
              id: block.itemId,
              call_id: block.callId,
              name: block.name || 'tool',
              input: customInputOf(block.args),
              status: 'completed',
            }
          : {
              type: 'function_call',
              id: block.itemId,
              call_id: block.callId,
              name: block.name || 'tool',
              arguments: block.args || '{}',
              status: 'completed',
            },
      })
    }
    return rows.sort((a, b) => a.outputIndex - b.outputIndex).map((row) => row.item)
  }

  function assistantMessageFromOutput(output) {
    const text = output
      .filter((item) => item.type === 'message')
      .flatMap((item) => item.content || [])
      .map((part) => part.text || '')
      .join('')
    const toolCalls = output
      .filter((item) => item.type === 'function_call' || item.type === 'custom_tool_call')
      .map((item) => ({
        id: item.call_id,
        type: 'function',
        function: {
          name: item.name,
          arguments:
            item.type === 'custom_tool_call'
              ? JSON.stringify({ [CUSTOM_INPUT_KEY]: item.input ?? '' })
              : item.arguments || '{}',
        },
      }))
    if (!text && !toolCalls.length) return null
    const message = { role: 'assistant', content: text || null }
    if (toolCalls.length) message.tool_calls = toolCalls
    return message
  }

  function saveIfNeeded(output, status = 'completed', incompleteDetails = null) {
    if (!storeEnabled || saved) return
    saved = true
    const assistant = assistantMessageFromOutput(output)
    const messages = assistant ? [...inputMessages, assistant] : [...inputMessages]
    const response = responseObject(status, output, usagePayload(usage), incompleteDetails)
    saveResponse({
      id,
      model,
      // 记录创建它的网关 Key，GET/DELETE 时做归属校验，避免多 Key 共享实例时互相读会话
      keyId: meta.keyId ?? null,
      instructions: meta.instructions ?? null,
      messages,
      // response.output 已经包含同样的条目，不再单独存一份 output，减少长会话的存储放大
      response,
      customTools: [...customTools],
    }).catch((error) => console.warn('[responses] 会话状态保存失败：', error?.message || error))
  }

  return {
    begin() {
      return startEvents()
    },

    noteUsage(rawUsage) {
      if (rawUsage && typeof rawUsage === 'object') usage = rawUsage
    },

    frame(parsed) {
      const frames = []
      if (parsed?.usage) usage = parsed.usage
      const choice = parsed?.choices?.[0]
      if (!choice || typeof choice !== 'object') return frames
      const delta = choice.delta ?? {}

      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length) {
        ensureStarted(frames)
        openReasoning(frames)
        reasoningItem.text += delta.reasoning_content
        frames.push(
          ev('response.reasoning_summary_text.delta', {
            item_id: reasoningItem.itemId,
            output_index: reasoningItem.outputIndex,
            summary_index: 0,
            delta: delta.reasoning_content,
          }),
        )
      }

      if (typeof delta.content === 'string' && delta.content.length) {
        ensureStarted(frames)
        openText(frames)
        textItem.text += delta.content
        frames.push(
          ev('response.output_text.delta', {
            item_id: textItem.itemId,
            output_index: textItem.outputIndex,
            content_index: 0,
            delta: delta.content,
            logprobs: [],
          }),
        )
      }

      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        ensureStarted(frames)
        for (const call of delta.tool_calls) openTool(call, frames)
      }

      if (choice.finish_reason) finalReason = choice.finish_reason
      return frames
    },

    finish() {
      const frames = []
      ensureStarted(frames)

      if (reasoningItem && reasoningItem.opened && !reasoningItem.closed) {
        reasoningItem.closed = true
        frames.push(
          ev('response.reasoning_summary_text.done', {
            item_id: reasoningItem.itemId,
            output_index: reasoningItem.outputIndex,
            summary_index: 0,
            text: reasoningItem.text,
          }),
        )
        frames.push(
          ev('response.reasoning_summary_part.done', {
            item_id: reasoningItem.itemId,
            output_index: reasoningItem.outputIndex,
            summary_index: 0,
            part: { type: 'summary_text', text: reasoningItem.text },
          }),
        )
        frames.push(
          ev('response.output_item.done', {
            output_index: reasoningItem.outputIndex,
            item: {
              type: 'reasoning',
              id: reasoningItem.itemId,
              status: 'completed',
              summary: reasoningItem.text ? [{ type: 'summary_text', text: reasoningItem.text }] : [],
            },
          }),
        )
      }

      if (textItem && textItem.opened && !textItem.closed) {
        textItem.closed = true
        frames.push(
          ev('response.output_text.done', {
            item_id: textItem.itemId,
            output_index: textItem.outputIndex,
            content_index: 0,
            text: textItem.text,
            logprobs: [],
          }),
        )
        frames.push(
          ev('response.content_part.done', {
            item_id: textItem.itemId,
            output_index: textItem.outputIndex,
            content_index: 0,
            part: { type: 'output_text', text: textItem.text, annotations: [] },
          }),
        )
        frames.push(
          ev('response.output_item.done', {
            output_index: textItem.outputIndex,
            item: {
              type: 'message',
              id: textItem.itemId,
              status: 'completed',
              role: 'assistant',
              content: [{ type: 'output_text', text: textItem.text, annotations: [] }],
            },
          }),
        )
      }

      for (const block of toolItems.values()) {
        ensureToolOpened(block, frames)
        if (block.closed) continue
        block.closed = true
        if (block.custom) {
          const input = customInputOf(block.args)
          frames.push(
            ev('response.custom_tool_call_input.delta', {
              item_id: block.itemId,
              output_index: block.outputIndex,
              delta: input,
            }),
          )
          frames.push(
            ev('response.custom_tool_call_input.done', {
              item_id: block.itemId,
              output_index: block.outputIndex,
              input,
            }),
          )
          frames.push(
            ev('response.output_item.done', {
              output_index: block.outputIndex,
              item: {
                type: 'custom_tool_call',
                id: block.itemId,
                call_id: block.callId,
                name: block.name,
                input,
                status: 'completed',
              },
            }),
          )
        } else {
          frames.push(
            ev('response.function_call_arguments.done', {
              item_id: block.itemId,
              output_index: block.outputIndex,
              arguments: block.args || '{}',
            }),
          )
          frames.push(
            ev('response.output_item.done', {
              output_index: block.outputIndex,
              item: {
                type: 'function_call',
                id: block.itemId,
                call_id: block.callId,
                name: block.name,
                arguments: block.args || '{}',
                status: 'completed',
              },
            }),
          )
        }
      }

      const output = buildOutputItems()
      const incomplete = incompleteFor(finalReason)
      // 被 max_output_tokens 截断时 status 必须是 incomplete，事件名也要对应；
      // 否则客户端会把截断当成正常完成（status 与 incomplete_details 自相矛盾）。
      const status = incomplete ? 'incomplete' : 'completed'
      frames.push(
        ev(incomplete ? 'response.incomplete' : 'response.completed', {
          response: responseObject(status, output, usagePayload(usage, inputTokensHint), incomplete),
        }),
      )
      saveIfNeeded(output, status, incomplete)
      return frames
    },

    /** 上游在提交响应头之后断流：给客户端一个明确的 failed 事件，而不是让 SSE 无声结束。 */
    fail(reason) {
      const frames = []
      ensureStarted(frames)
      const response = responseObject('failed', buildOutputItems(), usagePayload(usage, inputTokensHint))
      response.error = {
        message: String(reason || '上游流中断'),
        type: 'api_error',
        param: null,
        code: null,
      }
      frames.push(ev('response.failed', { response }))
      saved = true // 失败的这一轮不进入会话存储
      return frames
    },

    renderJson(payload) {
      if (payload?.usage) usage = payload.usage
      const choice = payload?.choices?.[0] ?? {}
      const message = choice.message ?? {}
      const output = []

      if (typeof message.reasoning_content === 'string' && message.reasoning_content.length) {
        output.push({
          type: 'reasoning',
          id: newId('rs'),
          status: 'completed',
          summary: [{ type: 'summary_text', text: message.reasoning_content }],
        })
      }
      if (typeof message.content === 'string' && message.content.length) {
        output.push({
          type: 'message',
          id: newId('msg'),
          status: 'completed',
          role: 'assistant',
          content: [{ type: 'output_text', text: message.content, annotations: [] }],
        })
      }
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          const name = String(call.function?.name ?? '')
          const callId = String(call.id || newId('call'))
          if (customTools.has(name)) {
            output.push({
              type: 'custom_tool_call',
              id: newId('ctc'),
              call_id: callId,
              name,
              input: customInputOf(call.function?.arguments),
              status: 'completed',
            })
          } else {
            output.push({
              type: 'function_call',
              id: newId('fc'),
              call_id: callId,
              name,
              arguments: String(call.function?.arguments ?? '{}'),
              status: 'completed',
            })
          }
        }
      }

      const incomplete = incompleteFor(choice.finish_reason)
      const status = incomplete ? 'incomplete' : 'completed'
      const body = responseObject(status, output, usagePayload(usage, inputTokensHint), incomplete)
      saveIfNeeded(output, status, incomplete)
      return JSON.stringify(body)
    },

    streamType: 'text/event-stream; charset=utf-8',
    jsonType: 'application/json; charset=utf-8',
    stream: stream === true,
  }
}

export function renderError(status, message, type, details) {
  const body = {
    error: {
      message: String(message || '未知错误'),
      type: ERROR_TYPES[status] || type || 'api_error',
      param: null,
      code: null,
    },
  }
  if (details) body.error.details = details
  return JSON.stringify(body)
}
