/**
 * 入站协议适配的公共件。
 *
 * 网关只跟一种上游说话：OpenAI `/chat/completions`。Anthropic Messages 与
 * Gemini v1beta 是**入站**协议——客户端说它们的方言，网关翻成 OpenAI 发给站点，
 * 再把站点回来的 OpenAI 响应/流翻回客户端方言。
 *
 * 这里只放三种方言都要用的东西：错误类型、SSE 拼装、停止原因映射。
 */

import { randomBytes } from 'node:crypto'

/**
 * 请求本身不成立（缺字段、类型不对）。由调用方按入站方言渲染成
 * Anthropic 的 `{type:"error"}` 或 Gemini 的 `{error:{code,status}}`。
 */
export class ProtocolError extends Error {
  constructor(message, status = 400, type = 'invalid_request_error', details = null) {
    super(message)
    this.name = 'ProtocolError'
    this.status = status
    this.type = type
    this.details = details
  }
}

/** 一条 SSE 帧。Anthropic 需要 event 名，Gemini 只有 data。 */
export function sse(event, data) {
  const payload = typeof data === 'string' ? data : JSON.stringify(data)
  return event ? `event: ${event}\ndata: ${payload}\n\n` : `data: ${payload}\n\n`
}

/** Anthropic 的 message id 有固定前缀；上游那个 chatcmpl- 不能直接透传。 */
export function newMessageId() {
  return `msg_${randomBytes(12).toString('hex')}`
}

/** Anthropic 的 tool_use id 前缀（不强制，但客户端/日志里好认）。 */
export function newToolId() {
  return `toolu_${randomBytes(12).toString('hex')}`
}

/** OpenAI finish_reason → Anthropic stop_reason。 */
export function toAnthropicStop(reason) {
  switch (reason) {
    case 'length':
      return 'max_tokens'
    case 'tool_calls':
    case 'function_call':
      return 'tool_use'
    case 'stop':
    case 'content_filter':
    case null:
    case undefined:
      return 'end_turn'
    default:
      return 'end_turn'
  }
}

/** OpenAI finish_reason → Gemini finishReason。 */
export function toGeminiFinish(reason) {
  switch (reason) {
    case 'length':
      return 'MAX_TOKENS'
    case 'content_filter':
      return 'SAFETY'
    case 'tool_calls':
    case 'function_call':
    case 'stop':
    case null:
    case undefined:
      return 'STOP'
    default:
      return 'STOP'
  }
}

/** 把 Anthropic/Gemini 的 usage 拆成「净输入 / 缓存读 / 缓存写」。 */
export function splitUsage(usage, numbers) {
  const prompt = Number(numbers?.promptTokens) || 0
  const output = Number(numbers?.completionTokens) || 0
  const cached = Math.max(0, Number(numbers?.cachedTokens) || 0)
  const cacheWrite = Math.max(0, Number(numbers?.cacheWriteTokens) || 0)
  // OpenAI 的 prompt_tokens 通常含缓存；Anthropic 的 input_tokens 不含。
  // 拆开后再回给客户端，Claude Code 那种按字段算钱的客户端才不会把缓存算两遍。
  const input = Math.max(0, prompt - cached - cacheWrite)
  return { prompt, output, cached, cacheWrite, input }
}

/** 安全解析工具参数：模型偶尔吐半截 JSON，宁可给空对象也别让整条响应 500。 */
export function parseToolArguments(raw) {
  if (raw && typeof raw === 'object') return raw
  const text = String(raw ?? '').trim()
  if (!text) return {}
  try {
    const parsed = JSON.parse(text)
    return parsed && typeof parsed === 'object' ? parsed : {}
  } catch {
    return {}
  }
}
