/**
 * 联网搜索信号识别（纯函数，不碰 IO）。
 *
 * 两种信号，别混：
 *   declared —— 请求里带了服务端搜索工具声明（Anthropic web_search_20250305 /
 *               Responses type=web_search / Gemini google_search / Chat web_search_options）
 *   searched —— 响应里出现了**执行证据**（server_tool_use / web_search_call /
 *               groundingMetadata / url_citation 注释），才证明这条线路真搜了。
 * 光发请求不算：上游可能 200 但把搜索工具静默忽略（实测北辰就是这样）。
 */

function toolType(tool) {
  return String(tool?.type || '').toLowerCase()
}

/** 请求有没有声明服务端联网搜索工具 */
export function searchDeclaredInRequest(protocol, body) {
  if (!body || typeof body !== 'object') return false
  const tools = Array.isArray(body.tools) ? body.tools : []
  if (protocol === 'anthropic') {
    return tools.some((tool) => /^web_search/.test(toolType(tool)) || (tool?.name === 'web_search' && !tool?.input_schema))
  }
  if (protocol === 'responses') {
    return tools.some((tool) => /^web_search/.test(toolType(tool)))
  }
  if (protocol === 'gemini') {
    return tools.some(
      (tool) =>
        tool &&
        (tool.google_search !== undefined ||
          tool.googleSearch !== undefined ||
          tool.google_search_retrieval !== undefined),
    )
  }
  // Chat：OpenAI 风格的 web_search_options，或 tools 里直接写 type=web_search
  if (body.web_search_options !== undefined && body.web_search_options !== null && body.web_search_options !== false) {
    return true
  }
  return tools.some((tool) => /^web_search/.test(toolType(tool)))
}

const hasCitationAnnotations = (content) =>
  Array.isArray(content) &&
  content.some(
    (part) =>
      Array.isArray(part?.annotations) &&
      part.annotations.some((a) => a && (a.type === 'url_citation' || a.url_citation)),
  )

/** Responses 响应（非流式 JSON / 流式事件对象）里有没有执行搜索的证据 */
export function responsesPayloadSearched(payload) {
  if (!payload || typeof payload !== 'object') return false
  if (payload.type === 'web_search_call' || payload.item?.type === 'web_search_call') return true
  const output = Array.isArray(payload.output) ? payload.output : []
  for (const item of output) {
    if (item?.type === 'web_search_call') return true
    if (item?.type === 'message' && hasCitationAnnotations(item.content)) return true
  }
  if (payload.response) return responsesPayloadSearched(payload.response)
  return false
}

/** Chat 响应（非流式 JSON / 流式 chunk / delta）里有没有引用或搜索结果 */
export function chatPayloadSearched(payload) {
  if (!payload || typeof payload !== 'object') return false
  const choice = Array.isArray(payload.choices) ? payload.choices[0] : null
  const message = choice?.message || choice?.delta || {}
  if (
    Array.isArray(message.annotations) &&
    message.annotations.some((a) => a && (a.type === 'url_citation' || a.url_citation))
  ) {
    return true
  }
  if (Array.isArray(message.search_results) && message.search_results.length > 0) return true
  if (Array.isArray(payload.search_results) && payload.search_results.length > 0) return true
  return false
}

/** Anthropic 响应（非流式 JSON / 流式事件对象 / content_block）里有没有服务端搜索执行证据 */
export function anthropicPayloadSearched(payload) {
  if (!payload || typeof payload !== 'object') return false
  if (Number(payload.usage?.server_tool_use?.web_search_requests) > 0) return true
  if (Number(payload.message?.usage?.server_tool_use?.web_search_requests) > 0) return true
  const blocks = Array.isArray(payload.content)
    ? payload.content
    : Array.isArray(payload.message?.content)
      ? payload.message.content
      : payload.content_block
        ? [payload.content_block]
        : payload.delta
          ? [payload.delta]
          : []
  return blocks.some(
    (block) =>
      (block?.type === 'server_tool_use' && /web_search/i.test(String(block?.name || ''))) ||
      block?.type === 'web_search_tool_result',
  )
}

/** Gemini 响应里有没有 groundingMetadata 搜索证据 */
export function geminiPayloadSearched(payload) {
  if (!payload || typeof payload !== 'object') return false
  const meta = payload?.candidates?.[0]?.groundingMetadata
  if (!meta || typeof meta !== 'object') return false
  return Boolean(
    (Array.isArray(meta.groundingChunks) && meta.groundingChunks.length > 0) ||
      (Array.isArray(meta.webSearchQueries) && meta.webSearchQueries.length > 0) ||
      (Array.isArray(meta.groundingSupports) && meta.groundingSupports.length > 0) ||
      meta.searchEntryPoint,
  )
}
