/**
 * 用量侧的能力打标（纯函数）：从真实流量里判断这次请求用到了哪些能力。
 *
 * 只做「从请求/响应证据能确定」的标记，不做猜测：
 *   - 工具调用：响应里真的出现了 tool_calls / tool_use / functionCall
 *   - 视觉：请求里带了图片块（image / image_url / input_image / image inlineData）
 *   - 思考：响应里出现了 reasoning / thinking 内容
 *   - 长上下文：请求体达到约 2 万字符量级且成功返回
 *   - 流式 / 联网搜索：由调用方的 stream 标志与 web-search.js 判定
 */

const IMAGE_TYPES = new Set(['image', 'image_url', 'input_image', 'output_image'])

function hasImageIn(value, depth = 0) {
  if (!value || depth > 12) return false
  if (Array.isArray(value)) return value.some((item) => hasImageIn(item, depth + 1))
  if (typeof value !== 'object') return false
  const type = typeof value.type === 'string' ? value.type.toLowerCase() : ''
  if (IMAGE_TYPES.has(type)) return true
  if (value.image_url !== undefined || value.imageUrl !== undefined) return true
  const inline = value.inlineData || value.inline_data
  if (inline && typeof inline === 'object') {
    const mime = String(inline.mimeType || inline.mime_type || '')
    if (!mime || /^image\//i.test(mime)) return true
  }
  const file = value.fileData || value.file_data
  if (file && typeof file === 'object') {
    const mime = String(file.mimeType || file.mime_type || '')
    const uri = String(file.fileUri || file.file_uri || '')
    if (/^image\//i.test(mime) || /\.(png|jpe?g|webp|gif|bmp)(\?|$)/i.test(uri)) return true
  }
  const source = value.source
  if (source && typeof source === 'object') {
    const mime = String(source.media_type || source.mediaType || '')
    if (/^image\//i.test(mime)) return true
  }
  for (const key of Object.keys(value)) {
    const child = value[key]
    if (child && typeof child === 'object' && hasImageIn(child, depth + 1)) return true
  }
  return false
}

/** 请求里有没有图片输入（看 messages / input / contents，不扫 tools 定义） */
export function requestHasImage(body) {
  if (!body || typeof body !== 'object') return false
  for (const key of ['messages', 'input', 'contents']) {
    if (body[key] !== undefined && hasImageIn(body[key])) return true
  }
  return false
}

/** 请求体是否达到「长输入」量级（约 2 万字符，与能力探查里的长上下文口径同量级） */
export const LONG_CONTEXT_CHARS = 20000

export function isLongRequest(rawOrLength) {
  const len = typeof rawOrLength === 'number' ? rawOrLength : Number(rawOrLength?.length) || 0
  return len >= LONG_CONTEXT_CHARS
}
