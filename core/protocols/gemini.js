/**
 * Gemini v1beta 入站协议 ⇄ OpenAI chat/completions。
 *
 * 客户端（@google/genai、Google 官方 SDK、Gemini CLI 等）说的是
 * `POST /v1beta/models/{model}:generateContent`：
 *   - 对话在 `contents[]`，role 是 user/model，内容在 `parts[]`
 *   - system 在 `systemInstruction`
 *   - 工具调用是 part.functionCall，结果是 part.functionResponse（按函数名对应，没有 id）
 *   - 流式默认返回 **JSON 数组**（逗号分隔的 chunk），只有 `?alt=sse` 才是 SSE
 *
 * 上游只会 OpenAI，所以这里做双向翻译。
 */

import {
  ProtocolError,
  sse,
  toGeminiFinish,
  parseToolArguments,
} from './common.js'

const ERROR_STATUS = {
  400: 'INVALID_ARGUMENT',
  401: 'UNAUTHENTICATED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  413: 'INVALID_ARGUMENT',
  429: 'RESOURCE_EXHAUSTED',
  500: 'INTERNAL',
  502: 'INTERNAL',
  503: 'UNAVAILABLE',
  529: 'UNAVAILABLE',
}

function inlineImage(part) {
  const inline = part?.inlineData ?? part?.inline_data
  if (inline?.data) {
    const mime = inline.mimeType ?? inline.mime_type ?? 'image/png'
    return `data:${mime};base64,${inline.data}`
  }
  const file = part?.fileData ?? part?.file_data
  if (file?.fileUri ?? file?.file_uri) return String(file.fileUri ?? file.file_uri)
  return ''
}

function functionResponseText(response) {
  if (typeof response === 'string') return response
  try {
    return JSON.stringify(response ?? {})
  } catch {
    return ''
  }
}

function sanitizeName(name) {
  return String(name ?? 'tool').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'tool'
}

function convertContents(systemInstruction, contents) {
  const out = []
  const systemParts = systemInstruction?.parts ?? systemInstruction
  if (Array.isArray(systemParts)) {
    const text = systemParts.map((part) => String(part?.text ?? '')).filter(Boolean).join('\n')
    if (text) out.push({ role: 'system', content: text })
  } else if (typeof systemInstruction === 'string' && systemInstruction) {
    out.push({ role: 'system', content: systemInstruction })
  }

  // Gemini 的 functionResponse 只带函数名，OpenAI 要 tool_call_id：
  // 按出现顺序给每次调用编号，再按函数名配对回来。
  let callSeq = 0
  const pendingCalls = new Map()
  const takeCallId = (name) => {
    const queue = pendingCalls.get(name)
    if (queue?.length) return queue.shift()
    return `call_${sanitizeName(name)}_${callSeq++}`
  }

  for (const content of contents) {
    const role = content?.role === 'model' ? 'assistant' : 'user'
    const parts = Array.isArray(content?.parts) ? content.parts : []
    const texts = []
    const images = []
    const toolCalls = []
    const toolResults = []

    for (const part of parts) {
      if (!part || typeof part !== 'object') continue
      if (typeof part.text === 'string' && part.text.length) {
        texts.push(part.text)
      } else if (part.inlineData || part.inline_data || part.fileData || part.file_data) {
        const url = inlineImage(part)
        if (url) images.push(url)
      } else if (part.functionCall) {
        const name = String(part.functionCall.name ?? '')
        const id = `call_${sanitizeName(name)}_${callSeq++}`
        if (!pendingCalls.has(name)) pendingCalls.set(name, [])
        pendingCalls.get(name).push(id)
        toolCalls.push({
          id,
          type: 'function',
          function: {
            name,
            arguments: JSON.stringify(part.functionCall.args ?? {}),
          },
        })
      } else if (part.functionResponse) {
        const name = String(part.functionResponse.name ?? '')
        toolResults.push({
          id: takeCallId(name),
          content: functionResponseText(part.functionResponse.response),
        })
      }
    }

    if (role === 'assistant') {
      if (!texts.length && !toolCalls.length && !images.length) continue
      const message = { role: 'assistant', content: texts.length ? texts.join('\n') : null }
      if (toolCalls.length) message.tool_calls = toolCalls
      out.push(message)
      continue
    }

    // user：先文本/图片，再逐个 tool 结果（OpenAI 要求 tool 消息在 user 之后）
    if (texts.length || images.length) {
      if (images.length) {
        const partsOut = texts.map((text) => ({ type: 'text', text }))
        for (const url of images) partsOut.push({ type: 'image_url', image_url: { url } })
        out.push({ role: 'user', content: partsOut })
      } else {
        out.push({ role: 'user', content: texts.join('\n') })
      }
    }
    for (const result of toolResults) {
      out.push({ role: 'tool', tool_call_id: result.id, content: result.content })
    }
  }
  return out
}

/**
 * Gemini 的 Schema 与 OpenAI 的 JSON Schema 有两处系统性差异：
 *   1. type 是大写枚举（OBJECT / STRING …），OpenAI 要小写
 *   2. 用 nullable:true 表达可空，JSON Schema 用 type:[..., "null"]
 * 不转的话，严格校验参数的站点会直接 400。
 */
function normalizeSchema(schema) {
  if (Array.isArray(schema)) return schema.map(normalizeSchema)
  if (!schema || typeof schema !== 'object') return schema
  const out = {}
  for (const [key, value] of Object.entries(schema)) {
    if (key === 'propertyOrdering' || key === 'property_ordering') continue
    if (key === 'nullable') continue
    if (key === 'type' && typeof value === 'string') {
      out.type = value.toLowerCase()
      continue
    }
    if (key === 'properties' && value && typeof value === 'object') {
      out.properties = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, normalizeSchema(child)])
      )
      continue
    }
    if (key === 'items') {
      out.items = normalizeSchema(value)
      continue
    }
    if (key === 'anyOf' || key === 'oneOf' || key === 'allOf') {
      out[key] = Array.isArray(value) ? value.map(normalizeSchema) : value
      continue
    }
    out[key] = value
  }
  if (schema.nullable === true && typeof out.type === 'string') out.type = [out.type, 'null']
  return out
}

function convertTools(tools, toolConfig) {
  const body = {}
  const declarations = []
  if (Array.isArray(tools)) {
    for (const tool of tools) {
      for (const declaration of tool?.functionDeclarations ?? tool?.function_declarations ?? []) {
        if (!declaration?.name) continue
        declarations.push({
          type: 'function',
          function: {
            name: String(declaration.name),
            description: String(declaration.description ?? ''),
            parameters: normalizeSchema(
              declaration.parameters ??
                declaration.parametersJsonSchema ??
                declaration.parameters_json_schema ?? {
                  type: 'object',
                  properties: {},
                }
            ),
          },
        })
      }
    }
  }
  if (declarations.length) body.tools = declarations

  const config = toolConfig?.functionCallingConfig ?? toolConfig?.function_calling_config
  if (config && declarations.length) {
    const mode = String(config.mode ?? '').toUpperCase()
    if (mode === 'NONE') body.tool_choice = 'none'
    else if (mode === 'ANY') {
      const allowed = config.allowedFunctionNames ?? config.allowed_function_names
      body.tool_choice =
        Array.isArray(allowed) && allowed.length === 1
          ? { type: 'function', function: { name: String(allowed[0]) } }
          : 'required'
    } else if (mode === 'AUTO') body.tool_choice = 'auto'
  }
  return body
}

/** Gemini 请求体 → OpenAI 请求体。 */
export function parseRequest(rawBody, route = {}) {
  const body = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : null
  if (!body) throw new ProtocolError('请求体必须是 JSON 对象')
  const model = String(route.model ?? body.model ?? '').trim()
  if (!model) throw new ProtocolError('缺少模型名，请使用 /v1beta/models/{model}:generateContent')
  const contents = body.contents
  if (!Array.isArray(contents) || contents.length === 0) {
    throw new ProtocolError('contents 必须是非空数组')
  }

  const stream = route.stream === true
  const config = body.generationConfig ?? body.generation_config ?? {}
  const openai = {
    model,
    messages: convertContents(body.systemInstruction ?? body.system_instruction, contents),
    stream,
  }

  const maxOutput = Number(config.maxOutputTokens ?? config.max_output_tokens)
  openai.max_tokens = Number.isFinite(maxOutput) && maxOutput > 0 ? Math.floor(maxOutput) : 4096
  if (config.temperature !== undefined) openai.temperature = config.temperature
  if (config.topP !== undefined) openai.top_p = config.topP
  else if (config.top_p !== undefined) openai.top_p = config.top_p
  const stops = config.stopSequences ?? config.stop_sequences
  if (Array.isArray(stops) && stops.length) openai.stop = stops.map((item) => String(item))

  const mime = config.responseMimeType ?? config.response_mime_type
  const schema = config.responseSchema ?? config.response_schema
  if (schema) {
    openai.response_format = {
      type: 'json_schema',
      json_schema: { name: 'response', schema },
    }
  } else if (mime === 'application/json') {
    openai.response_format = { type: 'json_object' }
  }

  Object.assign(openai, convertTools(body.tools, body.toolConfig ?? body.tool_config))
  return { body: openai, model, stream }
}

export function countTokensRequest(rawBody, route = {}) {
  return parseRequest(rawBody, { ...route, stream: false })
}

/**
 * 流式写出器。Gemini 有两种流格式：
 *   mode='array'  默认，一个 JSON 数组，chunk 之间用逗号分隔（要自己数逗号）
 *   mode='sse'    ?alt=sse，每帧 `data: {...}`
 */
export function createWriter({ model, stream, mode = 'array', inputTokensHint = 0 }) {
  let first = true
  let arrayFirst = true
  let usage = null
  let finalReason = null
  let emittedAnything = false
  const toolCalls = new Map()

  function wrap(chunk) {
    emittedAnything = true
    if (mode === 'array') {
      const text = (arrayFirst ? '' : ',') + JSON.stringify(chunk)
      arrayFirst = false
      return [text]
    }
    return [sse(null, chunk)]
  }

  function usageMetadata() {
    const prompt = Number(usage?.prompt_tokens ?? usage?.input_tokens ?? inputTokensHint) || 0
    const candidates = Number(usage?.completion_tokens ?? usage?.output_tokens) || 0
    const cached = Number(usage?.prompt_tokens_details?.cached_tokens ?? usage?.cache_read_input_tokens) || 0
    const meta = {
      promptTokenCount: prompt,
      candidatesTokenCount: candidates,
      totalTokenCount: prompt + candidates,
    }
    if (cached > 0) meta.cachedContentTokenCount = cached
    return meta
  }

  function chunk(parts, { final = false, finish } = {}) {
    const candidate = {
      content: { parts, ...(first ? { role: 'model' } : {}) },
      index: 0,
    }
    if (final) candidate.finishReason = finish ?? toGeminiFinish(finalReason)
    first = false
    return {
      candidates: [candidate],
      modelVersion: model,
      ...(final ? { usageMetadata: usageMetadata() } : {}),
    }
  }

  function flushToolParts(parsed) {
    const parts = []
    for (const block of toolCalls.values()) {
      if (!block.name) continue
      parts.push({
        functionCall: { name: block.name, args: parseToolArguments(block.args) },
      })
    }
    return parts
  }

  return {
    begin() {
      return mode === 'array' ? ['['] : []
    },

    noteUsage(rawUsage) {
      if (rawUsage && typeof rawUsage === 'object') usage = rawUsage
    },

    frame(parsed) {
      if (parsed?.usage) usage = parsed.usage
      const choice = parsed?.choices?.[0]
      if (!choice || typeof choice !== 'object') return []
      const delta = choice.delta ?? {}
      const parts = []
      if (typeof delta.reasoning_content === 'string' && delta.reasoning_content.length) {
        parts.push({ text: delta.reasoning_content, thought: true })
      }
      if (typeof delta.content === 'string' && delta.content.length) {
        parts.push({ text: delta.content })
      }
      if (Array.isArray(delta.tool_calls)) {
        for (const call of delta.tool_calls) {
          const key = String(call.index ?? 0)
          let block = toolCalls.get(key)
          if (!block) {
            block = { name: '', args: '' }
            toolCalls.set(key, block)
          }
          if (call.function?.name) block.name = String(call.function.name)
          if (typeof call.function?.arguments === 'string') block.args += call.function.arguments
        }
      }
      if (choice.finish_reason) finalReason = choice.finish_reason
      if (!parts.length) return []
      return wrap(chunk(parts))
    },

    finish() {
      const frames = []
      const toolParts = flushToolParts()
      if (!emittedAnything || toolParts.length) {
        frames.push(...wrap(chunk(toolParts, { final: true })))
      } else {
        // 文本已经流过，末尾补一帧只带 finishReason/usage 的收尾
        frames.push(...wrap(chunk([], { final: true })))
      }
      if (mode === 'array') frames.push(']')
      return frames
    },

    /**
     * 已经提交响应头之后上游在带内报错 / 流被掐断：给客户端一个明确的错误体。
     *
     * 两种流格式各自收尾：
     *   array  默认是 JSON 数组，所以补一个 `{"error":{...}}` 元素再把 `]` 关上；
     *          只 feed 半截数组会让 @google/genai 解析失败、报一个和真实原因无关的错。
     *   sse    `?alt=sse` 每帧是 data，错误帧就是 `data: {"error":{...}}`。
     * 之前这里没有 fail()，网关在 5763 行无条件调用它，直接抛 TypeError。
     */
    fail(reason) {
      const message = String(reason || '上游流中断')
      const error = {
        error: {
          code: 500,
          message,
          // 只认 Google 自己的枚举名，和 renderError 同一套映射
          status: ERROR_STATUS[500],
        },
      }
      if (mode === 'array') {
        // wrap() 会自动处理分隔逗号；这里没有 begin() 也能得到合法 JSON
        return [...wrap(error), ']']
      }
      return [sse(null, error)]
    },

    renderJson(payload) {
      const choice = payload?.choices?.[0] ?? {}
      const message = choice.message ?? {}
      const parts = []
      if (typeof message.reasoning_content === 'string' && message.reasoning_content.length) {
        parts.push({ text: message.reasoning_content, thought: true })
      }
      if (typeof message.content === 'string' && message.content.length) {
        parts.push({ text: message.content })
      }
      if (Array.isArray(message.tool_calls)) {
        for (const call of message.tool_calls) {
          parts.push({
            functionCall: {
              name: String(call.function?.name ?? ''),
              args: parseToolArguments(call.function?.arguments),
            },
          })
        }
      }
      if (payload?.usage) usage = payload.usage
      return JSON.stringify({
        candidates: [
          {
            content: { parts, role: 'model' },
            finishReason: toGeminiFinish(choice.finish_reason),
            index: 0,
          },
        ],
        usageMetadata: usageMetadata(),
        modelVersion: String(payload?.model || model),
      })
    },

    streamType: mode === 'sse' ? 'text/event-stream; charset=utf-8' : 'application/json; charset=utf-8',
    jsonType: 'application/json; charset=utf-8',
    stream: stream === true,
  }
}

export function renderError(status, message, type, details) {
  const body = {
    error: {
      code: Number(status) || 500,
      message: String(message || '未知错误'),
      // 只接受 Google 自己的枚举名（INVALID_ARGUMENT 这类）；网关内部的
      // invalid_request_error 之类按 HTTP 状态码映射，否则客户端认不出来
      status:
        typeof type === 'string' && /^[A-Z][A-Z_]+$/.test(type)
          ? type
          : ERROR_STATUS[status] || 'INTERNAL',
    },
  }
  if (details) body.error.details = details
  return JSON.stringify(body)
}

export function modelsResponse(models) {
  return {
    models: models.map((item) => ({
      name: `models/${String(item.id)}`,
      displayName: String(item.id),
      description: '',
      supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'],
    })),
  }
}
