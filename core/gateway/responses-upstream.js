/**
 * 原生 Responses 上游适配（chat 客户端 → 只认 `/responses` 的站）。
 *
 * ## 为什么需要
 *
 * 改造前只有一条 responses 路径：**客户端本身就是 Responses** 时，body 原样打上游
 * `/responses`。于是「站只认 /responses、客户端只会 chat」这一格打不通——请求会按
 * Chat 形状发过去，上游直接 400/空响应。
 *
 * 本文件补的就是这一格，写法与 `anthropic-upstream.js` 对齐（出入口各翻一次，
 * 路由 / 评分 / 计费 / 空回合守卫继续吃 Chat 形状，一行都不改）：
 *
 *   chat 客户端 → chatToResponsesRequest() → 上游 /responses
 *   上游 responses 流/JSON → responsesUpstreamToChatStream() / responsesMessageToChat()
 *                          → 网关内部 Chat 形状
 *
 * 只在「上游协议判定为 responses 且客户端不是 responses」时使用；
 * Responses 客户端 → Responses 上游仍然原样直通，行为零变化。
 */


function textOfContent(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .map((block) => (block && typeof block === 'object' ? String(block.text ?? block.content ?? '') : String(block ?? '')))
    .join('')
}

/**
 * Chat 的 content 块 → Responses 的 input 块。
 * 丢图是静默错误：`image_url` 必须转成 `input_image`，否则视觉请求到 responses 上游
 * 就变成「只有文字」，用户看到模型答非所问还以为模型不行。
 */
function inputBlocksOf(content) {
  if (typeof content === 'string') return content ? [{ type: 'input_text', text: content }] : []
  if (!Array.isArray(content)) return []
  const blocks = []
  for (const block of content) {
    if (!block || typeof block !== 'object') {
      const text = String(block ?? '')
      if (text) blocks.push({ type: 'input_text', text })
      continue
    }
    if (block.type === 'image_url' || block.image_url) {
      const url = typeof block.image_url === 'string'
        ? block.image_url
        : String(block?.image_url?.url || '')
      if (url) blocks.push({ type: 'input_image', image_url: url })
      continue
    }
    const text = String(block.text ?? block.content ?? '')
    if (text) blocks.push({ type: 'input_text', text })
  }
  return blocks
}

function parseArguments(raw) {
  if (raw && typeof raw === 'object') return raw
  try {
    const parsed = JSON.parse(String(raw || '{}'))
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}

/**
 * 内部 Chat 请求体 → Responses 请求体。
 *
 * 字段对应（官方 Responses API）：
 *   system 消息        → 顶层 `instructions`
 *   user/assistant 文本 → `input` 里的 message item（input_text / output_text）
 *   assistant.tool_calls → `input` 里的 function_call item
 *   role:"tool"         → `input` 里的 function_call_output item
 *   tools(function 包)  → `tools[{type:'function', name, description, parameters}]`
 */
export function chatToResponsesRequest(chatBody, { model } = {}) {
  const body = chatBody && typeof chatBody === 'object' ? chatBody : {}
  const messages = Array.isArray(body.messages) ? body.messages : []
  const systemParts = []
  const input = []

  for (const message of messages) {
    const role = String(message?.role ?? 'user')
    if (role === 'system') {
      const text = textOfContent(message.content)
      if (text) systemParts.push(text)
      continue
    }
    if (role === 'tool') {
      input.push({
        type: 'function_call_output',
        call_id: String(message?.tool_call_id ?? ''),
        output: textOfContent(message.content),
      })
      continue
    }
    if (role === 'assistant') {
      const blocks = inputBlocksOf(message.content)
      if (blocks.length) input.push({ role: 'assistant', content: blocks })
      for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
        input.push({
          type: 'function_call',
          call_id: String(call?.id || ''),
          name: String(call?.function?.name || 'tool'),
          arguments: typeof call?.function?.arguments === 'string'
            ? call.function.arguments
            : JSON.stringify(call?.function?.arguments ?? {}),
        })
      }
      continue
    }
    const blocks = inputBlocksOf(message?.content)
    if (blocks.length) input.push({ role: 'user', content: blocks })
  }

  const maxOut = Number(body.max_tokens ?? body.max_completion_tokens ?? body.max_output_tokens)
  const out = {
    model: String(model || body.model || ''),
    input,
    ...(systemParts.length ? { instructions: systemParts.join('\n\n') } : {}),
    ...(body.stream === true ? { stream: true } : {}),
    // 没给就不写：硬塞一个 4096 会把长输出静默截断。省略时由上游用自己的默认。
    ...(Number.isFinite(maxOut) && maxOut > 0 ? { max_output_tokens: Math.trunc(maxOut) } : {}),
    ...(Number.isFinite(body.temperature) ? { temperature: body.temperature } : {}),
    ...(Number.isFinite(body.top_p) ? { top_p: body.top_p } : {}),
  }
  // Responses 没有 `stop` 字段：Chat 的 stop 在这里只能丢弃（宁可少一个不生效的参数，
  // 也不要塞一个上游不认识的键被 400）。tool_choice / parallel_tool_calls 是两边共有的，透传。
  if (body.tool_choice !== undefined) out.tool_choice = body.tool_choice
  if (body.parallel_tool_calls !== undefined) out.parallel_tool_calls = body.parallel_tool_calls
  const tools = Array.isArray(body.tools) ? body.tools : []
  if (tools.length > 0) {
    out.tools = tools.map((tool) => ({
      type: 'function',
      name: String(tool?.function?.name || tool?.name || 'tool'),
      ...(tool?.function?.description ? { description: String(tool.function.description) } : {}),
      parameters: tool?.function?.parameters || tool?.parameters || { type: 'object', properties: {} },
    }))
  }
  return out
}

/** 上游是不是 Responses 形状的响应（非流式挑转换器用）。 */
export function looksLikeResponsesOutput(payload) {
  return Boolean(
    payload && typeof payload === 'object'
      && (payload.object === 'response' || (Array.isArray(payload.output) && typeof payload.status === 'string')),
  )
}

function normalizeUsage(usage) {
  const input = Number(usage?.input_tokens ?? usage?.prompt_tokens) || 0
  const output = Number(usage?.output_tokens ?? usage?.completion_tokens) || 0
  const total = Number(usage?.total_tokens) || input + output
  return { prompt_tokens: input, completion_tokens: output, total_tokens: total }
}

/** 非流式 Responses 响应 → chat.completion。 */
export function responsesMessageToChat(payload, { model } = {}) {
  const output = Array.isArray(payload?.output) ? payload.output : []
  let text = ''
  const contentParts = []
  const toolCalls = []
  for (const item of output) {
    if (!item || typeof item !== 'object') continue
    if (item.type === 'message') {
      for (const part of Array.isArray(item.content) ? item.content : []) {
        if (!part || typeof part !== 'object') continue
        if ((part.type === 'output_text' || part.type === 'text') && part.text) {
          text += String(part.text)
          contentParts.push({ type: 'text', text: String(part.text) })
        } else if (part.type === 'output_image' || part.image_url) {
          const url = typeof part.image_url === 'string'
            ? part.image_url
            : String(part?.image_url?.url || part?.url || '')
          if (url) contentParts.push({ type: 'image_url', image_url: { url } })
        }
      }
    } else if (item.type === 'function_call') {
      toolCalls.push({
        id: String(item.call_id || item.id || ''),
        type: 'function',
        function: { name: String(item.name || 'tool'), arguments: String(item.arguments || '{}') },
      })
    }
  }
  const finishReason = payload?.status === 'incomplete'
    ? 'length'
    : toolCalls.length > 0
      ? 'tool_calls'
      : 'stop'
  return {
    id: `chatcmpl-${String(payload?.id || Date.now())}`,
    object: 'chat.completion',
    created: Math.floor(Date.now() / 1000),
    model: String(model || payload?.model || ''),
    choices: [
      {
        index: 0,
        message: {
          role: 'assistant',
          // 有图时按 Chat 的多模态形状给数组；纯文字仍给字符串（老客户端兼容）
          content: contentParts.some((part) => part.type === 'image_url')
            ? contentParts
            : (text || (toolCalls.length > 0 ? null : '')),
          ...(toolCalls.length > 0 ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: finishReason,
      },
    ],
    usage: normalizeUsage(payload?.usage),
  }
}

/**
 * 上游 Responses SSE → Chat SSE 字节流。
 *
 * 交给现有读取循环的时间点与 Anthropic 那条完全一致：拿到的是「Chat SSE 字节流」，
 * 后面的终端块判定、工具重建、usage 归集、客户端侧翻译全部照旧。
 */
export function responsesUpstreamToChatStream(upstreamBody, { model } = {}) {
  const encoder = new TextEncoder()
  const decoder = new TextDecoder()
  const created = Math.floor(Date.now() / 1000)
  const id = `chatcmpl-${Date.now()}`
  let roleSent = false
  let toolIndex = -1
  let sawTool = false
  let usage = null
  let finishReason = null
  let finished = false
  // 上游有没有发过任何「内容」增量。有些兼容层一个 delta 都不发，只在
  // response.completed 里给完整 output —— 那时必须用终态兜底吐一次正文，
  // 否则 chat 客户端拿到的是一个空回答（比报错更难查）。
  let emitted = false

  return new ReadableStream({
    async start(controller) {
      const push = (payload) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`))
      const chunk = (delta, finish = null) => push({
        id,
        object: 'chat.completion.chunk',
        created,
        model: String(model || ''),
        choices: [{ index: 0, delta, finish_reason: finish }],
      })
      const ensureRole = () => {
        if (roleSent) return
        roleSent = true
        chunk({ role: 'assistant' })
      }
      const reader = upstreamBody.getReader()
      let buffer = ''
      const feed = (event) => {
        if (!event || typeof event !== 'object') return
        const type = event.type || (event.object === 'response' ? 'response.completed' : null)
        if (type === 'error') {
          push({ error: { message: String(event.error?.message || event.message || '上游返回 error 事件'), type: 'upstream_error' } })
          return
        }
        if (type === 'response.failed') {
          push({ error: { message: String(event.response?.error?.message || '上游 response.failed'), type: 'upstream_error' } })
          return
        }
        if (type === 'response.output_text.delta') {
          const delta = String(event.delta || '')
          if (!delta) return
          ensureRole()
          emitted = true
          chunk({ content: delta })
          return
        }
        if (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') {
          const delta = String(event.delta || '')
          if (!delta) return
          ensureRole()
          emitted = true
          chunk({ reasoning_content: delta })
          return
        }
        if (type === 'response.output_item.added' && event.item?.type === 'function_call') {
          ensureRole()
          emitted = true
          toolIndex += 1
          sawTool = true
          chunk({
            tool_calls: [{
              index: toolIndex,
              id: String(event.item.call_id || event.item.id || ''),
              type: 'function',
              function: { name: String(event.item.name || 'tool'), arguments: '' },
            }],
          })
          return
        }
        if (type === 'response.function_call_arguments.delta') {
          if (toolIndex < 0) return
          chunk({ tool_calls: [{ index: toolIndex, function: { arguments: String(event.delta || '') } }] })
          return
        }
        if (type === 'response.completed' || type === 'response.incomplete') {
          const response = event.response || {}
          usage = response.usage || usage
          // 终态兜底：整轮一个增量都没发过时，从完整 output 里补一次正文/工具调用。
          // 只补一次（emitted 标记），不会把已经流出去的正文数两遍。
          if (!emitted && Array.isArray(response.output)) {
            for (const item of response.output) {
              if (!item || typeof item !== 'object') continue
              if (item.type === 'message') {
                for (const part of Array.isArray(item.content) ? item.content : []) {
                  const text = part && (part.type === 'output_text' || part.type === 'text') ? String(part.text || '') : ''
                  if (text) {
                    ensureRole()
                    emitted = true
                    chunk({ content: text })
                  }
                }
              } else if (item.type === 'function_call') {
                ensureRole()
                emitted = true
                sawTool = true
                toolIndex += 1
                chunk({
                  tool_calls: [{
                    index: toolIndex,
                    id: String(item.call_id || item.id || ''),
                    type: 'function',
                    function: { name: String(item.name || 'tool'), arguments: String(item.arguments || '') },
                  }],
                })
              }
            }
          }
          finishReason = type === 'response.incomplete'
            ? 'length'
            : sawTool
              ? 'tool_calls'
              : 'stop'
        }
      }
      try {
        for (;;) {
          const { done, value } = await reader.read()
          if (done) break
          buffer += decoder.decode(value, { stream: true })
          let cut
          while ((cut = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, cut).replace(/\r$/, '')
            buffer = buffer.slice(cut + 1)
            if (!line.startsWith('data:')) continue
            const data = line.slice(5).trim()
            if (!data || data === '[DONE]') continue
            let event
            try {
              event = JSON.parse(data)
            } catch {
              continue
            }
            feed(event)
          }
        }
        if (!finished) {
          finished = true
          ensureRole()
          chunk({}, finishReason || (sawTool ? 'tool_calls' : 'stop'))
          if (usage) {
            push({ id, object: 'chat.completion.chunk', created, model: String(model || ''), choices: [], usage: normalizeUsage(usage) })
          }
          controller.enqueue(encoder.encode('data: [DONE]\n\n'))
        }
      } catch (err) {
        push({ error: { message: String(err && err.message ? err.message : err), type: 'upstream_error' } })
      } finally {
        try { await reader.cancel?.() } catch { /* ignore */ }
        try { controller.close() } catch { /* ignore */ }
      }
    },
  })
}
