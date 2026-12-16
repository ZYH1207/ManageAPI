/**
 * Anthropic Messages 原生协议纯透传的纯函数层（不碰路由 / IO）。
 *
 * 场景：客户端（Claude Code / Anthropic SDK）说 /v1/messages，某条供给的上游
 * 协议也是 anthropic（原生 /v1/messages）。以前在网关里「翻成 Chat 再翻回
 * Anthropic」走两次翻译；纯透传模式请求体只改 model，响应字节原样回给客户端，
 * 只旁路解析 usage 用于记账。
 */

import { anthropicPayloadSearched } from './web-search.js'

/** 上游路径（与 upstreamPathFor('anthropic') 同一口径） */
export const ANTHROPIC_MESSAGES_PATH = '/messages'

/**
 * 构造发给上游的请求体：保留客户端原始结构（system / tools / thinking /
 * cache_control / metadata 全不动），只把 model 换成该站的真实上游名。
 */
export function buildAnthropicUpstreamBody(rawBody, upstreamModel) {
  const source = rawBody && typeof rawBody === 'object' && !Array.isArray(rawBody) ? rawBody : {}
  return JSON.stringify({ ...source, model: upstreamModel })
}

/**
 * 旁路解析 Anthropic 响应里的 usage，不改写响应字节。
 *
 * 流式（SSE）：message_start 带 message.usage（input_tokens / cache_*），
 * message_delta 带最终 usage.output_tokens——两处合并成一份。
 * 非流式：整段 JSON 里的 usage。没有 usage 返回 null（按「无 usage」记账）。
 */
export function createAnthropicUsageCollector() {
  let usage = null
  let searched = false
  let thinkingUsed = false
  let toolsUsed = false
  const TAIL_MAX = 256 * 1024
  const LF = String.fromCharCode(10)
  let tail = ''
  let lineBuf = ''

  const merge = (u) => {
    if (!u || typeof u !== 'object') return
    if (!usage) usage = {}
    for (const key of ['input_tokens', 'output_tokens', 'cache_read_input_tokens', 'cache_creation_input_tokens']) {
      if (u[key] !== undefined && u[key] !== null && Number.isFinite(Number(u[key]))) usage[key] = Number(u[key])
    }
  }
  const takeEvent = (obj) => {
    if (!obj || typeof obj !== 'object') return
    if (obj.message && obj.message.usage) merge(obj.message.usage)
    if (obj.usage) merge(obj.usage)
    if (anthropicPayloadSearched(obj)) searched = true
    if (
      obj.content_block?.type === 'thinking' ||
      obj.content_block?.type === 'redacted_thinking' ||
      obj.delta?.type === 'thinking_delta'
    ) {
      thinkingUsed = true
    }
    const blocks = Array.isArray(obj.content) ? obj.content : Array.isArray(obj.message?.content) ? obj.message.content : null
    if (blocks) {
      if (blocks.some((b) => b?.type === 'thinking' || b?.type === 'redacted_thinking' || b?.type === 'reasoning')) thinkingUsed = true
      if (blocks.some((b) => b?.type === 'tool_use')) toolsUsed = true
    }
    if (obj.content_block?.type === 'tool_use' || obj.stop_reason === 'tool_use' || obj.delta?.stop_reason === 'tool_use' || obj.message?.stop_reason === 'tool_use') {
      toolsUsed = true
    }
  }
  const consumeLine = (line) => {
    const trimmed = line.trim()
    if (!trimmed.startsWith('data:')) return
    const payload = trimmed.slice(5).trim()
    if (!payload || payload === '[DONE]') return
    try {
      takeEvent(JSON.parse(payload))
    } catch {
      /* 损坏帧由主链路透传，这里只管能不能读出 usage */
    }
  }

  return {
    feed(text) {
      if (!text) return
      lineBuf += text
      let nl = lineBuf.indexOf(LF)
      while (nl >= 0) {
        consumeLine(lineBuf.slice(0, nl))
        lineBuf = lineBuf.slice(nl + 1)
        nl = lineBuf.indexOf(LF)
      }
      tail = (tail + text).slice(-TAIL_MAX)
    },
    finish() {
      if (lineBuf) {
        consumeLine(lineBuf)
        lineBuf = ''
      }
      if (!usage && tail.trim().startsWith('{')) {
        try {
          takeEvent(JSON.parse(tail))
        } catch {
          /* 不是完整 JSON 就算了 */
        }
      }
      return usage
    },
    /** 响应里有没有服务端联网搜索的执行证据（server_tool_use / web_search_tool_result） */
    searchUsed() {
      return searched
    },
    thinkingUsed() {
      return thinkingUsed
    },
    toolsUsed() {
      return toolsUsed
    },
  }
}
