/**
 * Gemini 原生协议纯透传的纯函数层（不碰路由 / IO）。
 *
 * 场景：下游客户端只会说 Gemini（/v1beta/models/{model}:generateContent），
 * 上游中转站也原生提供 Gemini 协议。网关不做任何方言转换，只把请求原样发给
 * 上游、把响应原样还给客户端；这里只负责把路径拼对、把 usageMetadata 读出来。
 *
 * 与 main-2 线 core/protocols/gemini.js 的区别：那个是「入站方言转换」
 * （Gemini 客户端 → 翻成 OpenAI Chat → 打 /chat/completions），上游只认 Chat。
 * 这里不做翻译：请求体与响应字节一字不改。
 */

import { geminiPayloadSearched } from './web-search.js'

/** 三个动作：非流式生成 / 流式生成 / 本地估 token */
export const GEMINI_ACTIONS = ['generateContent', 'streamGenerateContent', 'countTokens']

/**
 * 解析 /v1beta/models/{model}:{action}。
 *
 * 模型名里可能带冒号（少量站会拼 models/ 前缀或带站点后缀），动作固定在最末一个
 * 冒号之后——所以从右边锚定，模型部分用贪婪 .+ 吃掉前面的所有冒号。
 * 不能解码的模型名返回 { error }，由调用方给 Gemini 形状的 400。
 */
export function parseGeminiModelPath(pathname) {
  const m = /^\/v1beta\/models\/(.+):(generateContent|streamGenerateContent|countTokens)$/.exec(String(pathname || ''))
  if (!m) return null
  let model
  try {
    model = decodeURIComponent(m[1])
  } catch {
    return { error: '模型名不是合法的 URL 编码' }
  }
  model = model.replace(/^models\//, '').trim()
  if (!model) return { error: '模型名为空，请使用 /v1beta/models/{model}:generateContent' }
  const action = m[2]
  return { model, action, stream: action === 'streamGenerateContent' }
}

/**
 * 中转站登记的 baseUrl 通常是 OpenAI 口径（https://host/v1 或带路径前缀），
 * Gemini 协议挂在站点根下的 /v1beta/models/...。与协议探查页同一套口径
 * （core/probe/protocol-probe.js#geminiRoot）：剥掉尾部的 /v1beta 或 /v1 再拼。
 */
export function geminiRoot(baseUrl) {
  return String(baseUrl || '')
    .trim()
    .replace(/\/+$/, '')
    .replace(/\/v1beta$/i, '')
    .replace(/\/v1$/i, '')
}

/** 拼上游 Gemini URL；模型名与客户端传的不一定一样（上游真实名是 upstreamName）。 */
export function geminiUpstreamUrl(baseUrl, model, action, { altSse = false } = {}) {
  const id = encodeURIComponent(String(model || '').replace(/^models\//, ''))
  const stream = action === 'streamGenerateContent'
  const query = stream && altSse ? '?alt=sse' : ''
  return `${geminiRoot(baseUrl)}/v1beta/models/${id}:${action}${query}`
}

/**
 * Gemini usageMetadata → 网关内部的 Chat 口径 usage。
 *
 * Gemini 的字段名：promptTokenCount / candidatesTokenCount / totalTokenCount /
 * cachedContentTokenCount / thoughtsTokenCount。交给 usageNumbers 前统一成
 * Chat 的 prompt_tokens / completion_tokens / *_details，这样记账、路由日志、
 * 用量页吃到的还是同一份口径（core/gateway/wire.js#usageNumbers）。
 */
export function geminiUsageToChat(meta) {
  if (!meta || typeof meta !== 'object') return null
  const num = (v) => (Number.isFinite(Number(v)) ? Number(v) : 0)
  const prompt = num(meta.promptTokenCount)
  const output = num(meta.candidatesTokenCount)
  const cached = num(meta.cachedContentTokenCount)
  const reasoning = num(meta.thoughtsTokenCount)
  const total = num(meta.totalTokenCount)
  if (!prompt && !output && !cached && !reasoning && !total) return null
  return {
    prompt_tokens: prompt,
    completion_tokens: output,
    total_tokens: total || prompt + output + reasoning,
    prompt_tokens_details: { cached_tokens: cached },
    completion_tokens_details: { reasoning_tokens: reasoning },
  }
}

/** /v1beta/models 列表的响应形状（Google SDK 初始化时会拉）。 */
export function geminiModelsResponse(models) {
  return {
    models: (models || []).map((item) => ({
      name: 'models/' + String(item.id),
      displayName: String(item.displayName || item.id),
      description: String(item.description || ''),
      supportedGenerationMethods: ['generateContent', 'streamGenerateContent', 'countTokens'],
    })),
  }
}

/** 本地估 token（countTokens 不花上游 Token）：按字符数 / 4 粗估。 */
export function estimateGeminiTokens(payload) {
  const parts = []
  const walk = (value) => {
    if (typeof value === 'string') parts.push(value)
    else if (Array.isArray(value)) value.forEach(walk)
    else if (value && typeof value === 'object') Object.values(value).forEach(walk)
  }
  walk(payload && payload.contents)
  walk(payload && (payload.systemInstruction || payload.system_instruction))
  walk(payload && payload.tools)
  const chars = parts.join('').length
  return Math.max(1, Math.ceil(chars / 4))
}

const GEMINI_ERROR_STATUS = {
  400: 'INVALID_ARGUMENT',
  401: 'UNAUTHENTICATED',
  403: 'PERMISSION_DENIED',
  404: 'NOT_FOUND',
  405: 'INVALID_ARGUMENT',
  413: 'INVALID_ARGUMENT',
  429: 'RESOURCE_EXHAUSTED',
  500: 'INTERNAL',
  501: 'UNIMPLEMENTED',
  502: 'INTERNAL',
  503: 'UNAVAILABLE',
  504: 'DEADLINE_EXCEEDED',
  529: 'UNAVAILABLE',
}

/** Gemini 错误体（Google SDK 认 error.status 的枚举名，不能给 OpenAI 的 type）。 */
export function geminiErrorPayload(status, message) {
  return {
    error: {
      code: Number(status) || 500,
      message: String(message || '未知错误'),
      status: GEMINI_ERROR_STATUS[Number(status)] || 'INTERNAL',
    },
  }
}

/**
 * 从一段文本里找最后一个完整的 "usageMetadata": { ... } 对象（括号配对 + 字符串转义，
 * 用 charCode 判断引号/花括号/反斜杠，不靠正则，避免大响应回溯）。
 */
function scanLastUsageMetadata(text) {
  let from = text.length
  const QUOTE = 34
  const BACKSLASH = 92
  const OPEN = 123
  const CLOSE = 125
  while (from > 0) {
    const idx = text.lastIndexOf('"usageMetadata"', from - 1)
    if (idx < 0) return null
    const brace = text.indexOf('{', idx)
    if (brace > 0) {
      let depth = 0
      let inString = false
      let escaped = false
      for (let i = brace; i < text.length; i += 1) {
        const code = text.charCodeAt(i)
        if (inString) {
          if (escaped) escaped = false
          else if (code === BACKSLASH) escaped = true
          else if (code === QUOTE) inString = false
          continue
        }
        if (code === QUOTE) inString = true
        else if (code === OPEN) depth += 1
        else if (code === CLOSE) {
          depth -= 1
          if (depth === 0) {
            try {
              const obj = JSON.parse(text.slice(brace, i + 1))
              if (obj && typeof obj === 'object') return obj
            } catch {
              /* 残缺对象继续往前找 */
            }
            break
          }
        }
      }
    }
    from = idx
  }
  return null
}

/**
 * 旁路解析 Gemini 响应里的 usageMetadata，**不改写任何字节**。
 *
 * 流式 SSE（?alt=sse）：逐行读 data: {...}，最后一个带 usageMetadata 的块为准；
 * 非 SSE（JSON 数组流）：保留尾部 256KB 做括号配对扫描兜底。
 * 响应里没有用量就返回 null——记账那边按「无 usage」处理，不当成 0 token。
 */
export function createGeminiUsageCollector() {
  let usage = null
  let searched = false
  let thinkingUsed = false
  let toolsUsed = false
  const TAIL_MAX = 256 * 1024
  let tail = ''
  let lineBuf = ''

  const takeMeta = (obj) => {
    if (obj && typeof obj === 'object' && obj.usageMetadata && typeof obj.usageMetadata === 'object') {
      usage = obj.usageMetadata
    }
    if (geminiPayloadSearched(obj)) searched = true
    const parts = obj?.candidates?.[0]?.content?.parts
    if (Array.isArray(parts)) {
      if (parts.some((p) => p && (p.thought === true || p.thoughtSignature))) thinkingUsed = true
      if (parts.some((p) => p && (p.functionCall || p.function_call))) toolsUsed = true
    }
  }
  const consumeLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') return
    try {
      takeMeta(JSON.parse(payload))
    } catch {
      /* 心跳/损坏帧由主链路透传，这里只管能不能读出 usage */
    }
  }

  return {
    feed(text) {
      if (!text) return
      lineBuf += text
      let nl = lineBuf.indexOf('\n')
      while (nl >= 0) {
        consumeLine(lineBuf.slice(0, nl))
        lineBuf = lineBuf.slice(nl + 1)
        nl = lineBuf.indexOf('\n')
      }
      tail = (tail + text).slice(-TAIL_MAX)
    },
    finish() {
      if (lineBuf) {
        consumeLine(lineBuf)
        lineBuf = ''
      }
      if (!usage) {
        const meta = scanLastUsageMetadata(tail)
        if (meta) usage = meta
      }
      if (!searched && tail.includes('"groundingMetadata"')) searched = true
      if (!thinkingUsed && (tail.includes('"thought":true') || tail.includes('"thought": true'))) thinkingUsed = true
      if (!toolsUsed && (tail.includes('"functionCall"') || tail.includes('"function_call"'))) toolsUsed = true
      return usage
    },
    thinkingUsed() {
      return thinkingUsed
    },
    toolsUsed() {
      return toolsUsed
    },
    /** 响应里有没有 google_search 的 groundingMetadata 执行证据 */
    searchUsed() {
      return searched
    },
  }
}
