/**
 * Anthropic Messages 入站协议 ⇄ OpenAI chat/completions。
 *
 * 客户端（Claude Code、Anthropic SDK、各种 Claude 客户端）说的是
 * `POST /v1/messages`：system 是顶层字段、content 是 block 数组、
 * assistant 的工具调用叫 tool_use、tool 结果包在 user 的 tool_result block 里、
 * 流式事件带 event 名并且要在开头报一次 usage。
 *
 * 上游只会 OpenAI，所以这里做双向翻译：
 *   parseRequest()  Anthropic 请求 → OpenAI 请求
 *   createWriter()  OpenAI 响应/流 → Anthropic 响应/流
 */

import {
  ProtocolError,
  sse,
  newMessageId,
  newToolId,
  toAnthropicStop,
  splitUsage,
  parseToolArguments,
} from './common.js'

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
const KNOWN_ERROR_TYPES = new Set(Object.values(ERROR_TYPES))

function textOf(value) {
  if (typeof value === 'string') return value
  if (Array.isArray(value)) {
    return value
      .map((part) => (typeof part === 'string' ? part : part?.type === 'text' ? String(part.text ?? '') : ''))
      .filter(Boolean)
      .join('\n')
  }
  return ''
}

function imageUrl(source) {
  if (!source || typeof source !== 'object') return ''
  if (source.type === 'base64' && source.data) {
    const mediaType = source.media_type || 'image/png'
    return `data:${mediaType};base64,${source.data}`
  }
  if (source.type === 'url' && source.url) return String(source.url)
  return ''
}

function toolResultText(block) {
  const content = block?.content
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const chunks = []
  for (const part of content) {
    if (typeof part === 'string') chunks.push(part)
    else if (part?.type === 'text') chunks.push(String(part.text ?? ''))
    else if (part?.type === 'image') chunks.push('[image omitted]')
    else if (part?.type === 'document') chunks.push('[document omitted]')
  }
  return chunks.join('\n')
}

function convertMessages(system, messages) {
  const out = []
  const systemText = textOf(system).trim()
  if (systemText) out.push({ role: 'system', content: systemText })

  for (const message of messages) {
    const role = message?.role === 'assistant' ? 'assistant' : 'user'
    const content = message?.content

    if (typeof content === 'string') {
      out.push({ role, content })
      continue
    }
    if (!Array.isArray(content)) continue

    if (role === 'assistant') {
      const texts = []
      const thinking = []
      const toolCalls = []
      for (const block of content) {
        if (!block || typeof block !== 'object') continue
        if (block.type === 'text') texts.push(String(block.text ?? ''))
        else if (block.type === 'thinking') thinking.push(String(block.thinking ?? ''))
        else if (block.type === 'tool_use') {
          toolCalls.push({
            id: String(block.id || `call_${toolCalls.length}`),
            type: 'function',
            function: {
              name: String(block.name ?? ''),
              arguments: JSON.stringify(block.input && typeof block.input === 'object' ? block.input : {}),
            },
          })
        }
      }
      if (!texts.length && !toolCalls.length && !thinking.length) continue
      const converted = {
        role: 'assistant',
        // 只有 thinking 没有正文时给空串：部分上游不接受 content:null
        content: texts.length ? texts.join('\n') : toolCalls.length ? null : '',
      }
      if (thinking.length) converted.reasoning_content = thinking.join('\n')
      if (toolCalls.length) converted.tool_calls = toolCalls
      out.push(converted)
      continue
    }

    // user：tool_result 要拆成独立的 tool 消息，且不能打乱它和文本的先后顺序
    let pending = []
    const flush = () => {
      if (!pending.length) return
      const only = pending.length === 1 && pending[0].type === 'text'
      out.push({ role: 'user', content: only ? pending[0].text : pending })
      pending = []
    }
    for (const block of content) {
      if (!block || typeof block !== 'object') continue
      if (block.type === 'tool_result') {
        flush()
        out.push({
          role: 'tool',
          tool_call_id: String(block.tool_use_id ?? ''),
          content: toolResultText(block),
        })
      } else if (block.type === 'text') {
        pending.push({ type: 'text', text: String(block.text ?? '') })
      } else if (block.type === 'image') {
        const url = imageUrl(block.source)
        if (url) pending.push({ type: 'image_url', image_url: { url } })
      } else if (block.type === 'document' && block.source?.type === 'text') {
        pending.push({ type: 'text', text: String(block.source.data ?? '') })
      }
    }
    flush()
  }
  return out
}

function convertTools(tools, toolChoice) {
  const converted = []
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      if (!tool || tool.type === 'web_search_20250305' || !tool.name) continue
      converted.push({
        type: 'function',
        function: {
          name: String(tool.name),
          description: String(tool.description ?? ''),
          parameters:
            tool.input_schema && typeof tool.input_schema === 'object'
              ? tool.input_schema
              : { type: 'object', properties: {} },
        },
      })
    }
  }
  const body = {}
  if (converted.length) body.tools = converted

  if (toolChoice && typeof toolChoice === 'object') {
    if (toolChoice.type === 'auto') body.tool_choice = 'auto'
    else if (toolChoice.type === 'any') body.tool_choice = 'required'
    else if (toolChoice.type === 'none') body.tool_choice = 'none'
    else if (toolChoice.type === 'tool' && toolChoice.name) {
      body.tool_choice = { type: 'function', function: { name: String(toolChoice.name) } }
    }
  }
  return body
}

/** Anthropic 请求体 → OpenAI 请求体（外加网关要用的 model/stream）。 */
export function parseRequest(rawBody, route = {}) {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    throw new ProtocolError('请求体必须是 JSON 对象')
  }
  const model = String(rawBody.model ?? route.model ?? '').trim()
  if (!model) throw new ProtocolError('请求体缺少 model 字段')
  const messages = rawBody.messages
  if (!Array.isArray(messages) || messages.length === 0) {
    throw new ProtocolError('messages 必须是非空数组')
  }

  const stream = route.stream ?? rawBody.stream === true
  const body = {
    model,
    messages: convertMessages(rawBody.system, messages),
    stream,
  }
  if (messages.length === 0) delete body.messages

  const maxTokens = Number(rawBody.max_tokens)
  body.max_tokens = Number.isFinite(maxTokens) && maxTokens > 0 ? Math.floor(maxTokens) : 4096
  if (rawBody.temperature !== undefined) body.temperature = rawBody.temperature
  if (rawBody.top_p !== undefined) body.top_p = rawBody.top_p
  if (rawBody.top_k !== undefined) delete body.top_k
  if (Array.isArray(rawBody.stop_sequences) && rawBody.stop_sequences.length) {
    body.stop = rawBody.stop_sequences.map((item) => String(item))
  }
  if (rawBody.metadata?.user_id) body.user = String(rawBody.metadata.user_id)

  Object.assign(body, convertTools(rawBody.tools, rawBody.tool_choice))
  return { body, model, stream, maxTokens: body.max_tokens }
}

/** Anthropic 的 count_tokens：没有上游接口，用本地估算。 */
export function countTokensRequest(rawBody) {
  return parseRequest({ ...rawBody, max_tokens: rawBody?.max_tokens ?? 1 }, { stream: false })
}

function usagePayload(usage, hint = 0) {
  const split = splitUsage(usage, {
    promptTokens: usage?.prompt_tokens ?? hint,
    completionTokens: usage?.completion_tokens,
    cachedTokens: usage?.prompt_tokens_details?.cached_tokens ?? usage?.cache_read_input_tokens,
    cacheWriteTokens: usage?.cache_creation_input_tokens,
  })
  return {
    input_tokens: split.input,
    cache_creation_input_tokens: split.cacheWrite,
    cache_read_input_tokens: split.cached,
    output_tokens: split.output,
  }
}

/**
 * 流式/非流式响应写出器。
 *
 * OpenAI 流的形状是「每帧 delta，最后可能来一个 choices:[] 的 usage 帧」；
 * Anthropic 要求 message_start → (content_block_start/delta/stop)* → message_delta → message_stop。
 * 文本、thinking、tool_calls 可能交错，所以每个 block 都得自己开关。
 */
export function createWriter({ model, stream, inputTokensHint = 0 }) {
  const id = newMessageId()
  let usage = null
  let started = false
  let nextIndex = 0
  let textIndex = -1
  let thinkingIndex = -1
  let finalReason = null
  const toolBlocks = new Map()

  function startEvent() {
    if (started) return []
    started = true
    const initial = usagePayload(usage, inputTokensHint)
    // 上游还没回报用量时，Anthropic 官方的 message_start 也是 output_tokens:1
    if (!usage) initial.output_tokens = 1
    return [
      sse('message_start', {
        type: 'message_start',
        message: {
          id,
          type: 'message',
          role: 'assistant',
          model,
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: initial,
        },
      }),
      sse('ping', { type: 'ping' }),
    ]
  }

  function closeText(frames) {
    if (textIndex < 0) return
    frames.push(sse('content_block_stop', { type: 'content_block_stop', index: textIndex }))
    textIndex = -1
  }

  function closeThinking(frames) {
    if (thinkingIndex < 0) return
    frames.push(sse('content_block_stop', { type: 'content_block_stop', index: thinkingIndex }))
    thinkingIndex = -1
  }

  function openTool(tc, frames) {
    const key = String(tc.index ?? 0)
    let block = toolBlocks.get(key)
    const name = String(tc.function?.name ?? '')
    if (!block) {
      block = { index: nextIndex++, id: '', name: '', started: false, pending: '' }
      toolBlocks.set(key, block)
    }
    if (!block.id) block.id = String(tc.id || newToolId())
    if (name && !block.name) block.name = name
    if (!block.started && block.name) {
      block.started = true
      frames.push(
        sse('content_block_start', {
          type: 'content_block_start',
          index: block.index,
          content_block: { type: 'tool_use', id: block.id, name: block.name, input: {} },
        })
      )
      if (block.pending) {
        frames.push(
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: block.index,
            delta: { type: 'input_json_delta', partial_json: block.pending },
          })
        )
        block.pending = ''
      }
    }
    const args = tc.function?.arguments
    if (typeof args === 'string' && args.length) {
      if (block.started) {
        frames.push(
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: block.index,
            delta: { type: 'input_json_delta', partial_json: args },
          })
        )
      } else {
        block.pending += args
      }
    }
  }

  return {
    /** 第一帧到达、准备写响应头之前调用。 */
    begin() {
      return startEvent()
    },

    noteUsage(rawUsage) {
      if (rawUsage && typeof rawUsage === 'object') usage = rawUsage
    },

    /** 处理一帧上游 OpenAI chunk，返回要写给客户端的 SSE 文本数组。 */
    frame(parsed) {
      const frames = []
      const choice = parsed?.choices?.[0]
      if (parsed?.usage) usage = parsed.usage
      if (!choice || typeof choice !== 'object') return frames

      const delta = choice.delta ?? {}
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length) {
        if (!started) frames.push(...startEvent())
        closeText(frames)
        if (thinkingIndex < 0) {
          thinkingIndex = nextIndex++
          frames.push(
            sse('content_block_start', {
              type: 'content_block_start',
              index: thinkingIndex,
              content_block: { type: 'thinking', thinking: '' },
            })
          )
        }
        frames.push(
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: thinkingIndex,
            delta: { type: 'thinking_delta', thinking: delta.reasoning_content },
          })
        )
      }

      if (typeof delta.content === 'string' && delta.content.length) {
        if (!started) frames.push(...startEvent())
        closeThinking(frames)
        if (textIndex < 0) {
          textIndex = nextIndex++
          frames.push(
            sse('content_block_start', {
              type: 'content_block_start',
              index: textIndex,
              content_block: { type: 'text', text: '' },
            })
          )
        }
        frames.push(
          sse('content_block_delta', {
            type: 'content_block_delta',
            index: textIndex,
            delta: { type: 'text_delta', text: delta.content },
          })
        )
      }

      if (Array.isArray(delta.tool_calls) && delta.tool_calls.length) {
        if (!started) frames.push(...startEvent())
        closeThinking(frames)
        closeText(frames)
        for (const tc of delta.tool_calls) openTool(tc, frames)
      }

      if (choice.finish_reason) finalReason = choice.finish_reason
      return frames
    },

    /** 上游流结束后调用，补齐未关的 block 并收尾。 */
    finish() {
      const frames = []
      if (!started) frames.push(...startEvent())
      closeThinking(frames)
      closeText(frames)
      for (const block of toolBlocks.values()) {
        if (!block.started) {
          block.started = true
          block.name ||= `tool_${block.index}`
          frames.push(
            sse('content_block_start', {
              type: 'content_block_start',
              index: block.index,
              content_block: { type: 'tool_use', id: block.id || newToolId(), name: block.name, input: {} },
            })
          )
          if (block.pending) {
            frames.push(
              sse('content_block_delta', {
                type: 'content_block_delta',
                index: block.index,
                delta: { type: 'input_json_delta', partial_json: block.pending },
              })
            )
          }
        }
        frames.push(
          sse('content_block_stop', { type: 'content_block_stop', index: block.index })
        )
      }
      const payload = usagePayload(usage, inputTokensHint)
      // 有工具调用但上游把 finish_reason 报成 stop 的站不少；Anthropic 客户端
      // 是靠 stop_reason:'tool_use' 决定要不要执行工具的，这里按内容兜底
      const stop =
        toolBlocks.size > 0 && (finalReason === null || finalReason === 'stop')
          ? 'tool_use'
          : toAnthropicStop(finalReason)
      frames.push(
        sse('message_delta', {
          type: 'message_delta',
          delta: { stop_reason: stop, stop_sequence: null },
          usage: { output_tokens: payload.output_tokens },
        })
      )
      frames.push(sse('message_stop', { type: 'message_stop' }))
      return frames
    },

    /**
     * 已经提交响应头之后上游在带内报错 / 流被掐断：给客户端一个明确的 error 事件。
     *
     * Anthropic 的流式协议里错误就是在流中间发一条 `event: error`
     * （`{type:"error", error:{type, message}}`），客户端据此判定这一轮失败；
     * 什么都不发、让 SSE 静默结束，Claude Code 这类客户端会一直等 message_stop。
     * 之前这里根本没有 fail()，网关在 5763 行无条件调用它，直接抛 TypeError。
     */
    fail(reason) {
      const frames = []
      // 还没发过 message_start 的话先补上：有些 SDK 只接受「message_start 之后」
      // 的 error 事件，孤零零一条 error 会被当成协议错误
      if (!started) frames.push(...startEvent())
      frames.push(
        sse('error', {
          type: 'error',
          error: {
            type: 'api_error',
            message: String(reason || '上游流中断'),
          },
        })
      )
      return frames
    },

    /** 非流式：OpenAI 的完整响应 → Anthropic message。 */
    renderJson(payload) {
      const choice = payload?.choices?.[0] ?? {}
      const message = choice.message ?? {}
      const content = []
      if (typeof message.reasoning_content === 'string' && message.reasoning_content.length) {
        content.push({ type: 'thinking', thinking: message.reasoning_content })
      }
      if (typeof message.content === 'string' && message.content.length) {
        content.push({ type: 'text', text: message.content })
      }
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          content.push({
            type: 'tool_use',
            id: String(call.id || newToolId()),
            name: String(call.function?.name ?? ''),
            input: parseToolArguments(call.function?.arguments),
          })
        }
      }
      if (!content.length) content.push({ type: 'text', text: '' })
      const hasToolUse = content.some((block) => block.type === 'tool_use')
      const stop =
        hasToolUse && (choice.finish_reason === null || choice.finish_reason === undefined || choice.finish_reason === 'stop')
          ? 'tool_use'
          : toAnthropicStop(choice.finish_reason)
      return JSON.stringify({
        id,
        type: 'message',
        role: 'assistant',
        model: String(payload?.model || model),
        content,
        stop_reason: stop,
        stop_sequence: null,
        usage: usagePayload(payload?.usage, inputTokensHint),
      })
    },

    streamType: 'text/event-stream; charset=utf-8',
    jsonType: 'application/json; charset=utf-8',
    stream: stream === true,
  }
}

export function renderError(status, message, type, details) {
  const body = {
    type: 'error',
    error: {
      type: KNOWN_ERROR_TYPES.has(type) ? type : ERROR_TYPES[status] || 'api_error',
      message: String(message || '未知错误'),
    },
  }
  if (details) body.error.details = details
  return JSON.stringify(body)
}

export function modelsResponse(models) {
  const data = models.map((item) => ({
    type: 'model',
    id: String(item.id),
    display_name: String(item.id),
    created_at: '2025-01-01T00:00:00Z',
  }))
  return {
    data,
    has_more: false,
    first_id: data[0]?.id ?? null,
    last_id: data[data.length - 1]?.id ?? null,
  }
}
