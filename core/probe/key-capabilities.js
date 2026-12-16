/**
 * 关键能力汇总（「能力探查」第一屏）。
 *
 * 协议探查的逐项能力有 60+ 条，铺开看不过来；这里挑出对 agent 客户端
 * （Claude Code / Codex / Gemini CLI）最关键、也最容易因中转站裁剪而缺的几项，
 * 按「所有协议里任一条通过就算具备」汇总，同时保留每个协议各自的通过情况。
 *
 * 判定只看实测能力状态，不猜测；没有测到（轻量模式 / 协议不支持）标 unknown，
 * 不当成缺失也不当成具备。
 */
import { PROTOCOL_ORDER } from './protocol-catalog.js'

export const KEY_CAPABILITIES = [
  {
    id: 'tool_loop',
    name: '工具循环',
    desc: '函数工具调用 + 工具结果回放（agent 读写文件、执行命令的命脉）',
    fallback: '缺了只能陪聊；换支持工具调用的线路，或只当普通问答用。',
    maps: {
      chat: ['tools', 'tool_result'],
      responses: ['tools_function', 'tool_result'],
      anthropic: ['tools', 'tool_result'],
      gemini: ['function_call', 'function_response'],
    },
  },
  {
    id: 'stream',
    name: '流式输出',
    desc: 'SSE 逐块返回，长回答不用等整段生成完才出现',
    fallback: '没有流式，长回答界面像卡死；尽量换原生流式的线路。',
    maps: {
      chat: ['stream_sse'],
      responses: ['sse_sequence'],
      anthropic: ['sse_events'],
      gemini: ['sse_stream'],
    },
  },
  {
    id: 'system',
    name: '系统提示',
    desc: 'system / instructions 被模型采纳（角色设定与规则）',
    fallback: '系统提示被忽略会丢规则；需把规则塞进用户消息或换线路。',
    maps: {
      chat: ['system_prompt'],
      responses: ['instructions'],
      anthropic: ['system_param'],
      gemini: ['system_instruction'],
    },
  },
  {
    id: 'long_context',
    name: '长上下文',
    desc: '约 2 万字符输入里仍能记住开头埋的信息',
    fallback: '长文读不全；把输入拆小分段喂，或换支持长上下文的线路。',
    maps: { chat: ['long_context'], responses: ['long_context'], anthropic: ['long_context'], gemini: ['long_context'] },
  },
  {
    id: 'truncation',
    name: '截断信号',
    desc: 'max_tokens 用完时明确告知被截断（stop_reason=length / incomplete）',
    fallback: '无法知道输出被砍断；把 max_tokens 调大或拆成多轮输出。',
    maps: {
      chat: ['max_tokens'],
      responses: ['incomplete'],
      anthropic: ['max_tokens'],
      gemini: ['max_output_tokens'],
    },
  },
  {
    id: 'vision',
    name: '图片输入',
    desc: '能读懂截图 / 图片内容',
    fallback: '看不了截图；先把图片转成文字描述，或换支持视觉的线路。',
    maps: { chat: ['vision'], responses: ['vision'], anthropic: ['vision'], gemini: ['vision'] },
  },
  {
    id: 'thinking',
    name: '思考 / 推理回传',
    desc: '返回思考过程 / reasoning 内容',
    fallback: '看不到思考过程、排查降智少一条线索；部分推理模型质量下降。',
    maps: {
      chat: ['reasoning'],
      responses: ['reasoning_item'],
      anthropic: ['thinking'],
      gemini: ['thinking'],
    },
  },
  {
    id: 'web_search',
    name: '服务端联网搜索',
    desc: '上游自己执行联网搜索并返回结果（Anthropic web_search_20250305 / Responses web_search / Gemini google_search / Chat web_search_options）',
    fallback: '上游不搜；需配置支持联网的搜索模型或外部搜索 API 代搜（如 Magpie 式搜索转发）。',
    maps: { chat: ['web_search'], responses: ['web_search'], anthropic: ['web_search'], gemini: ['web_search'] },
  },
]

function protocolStatus(protocol, ids) {
  if (!protocol) return 'untested'
  const surface = protocol.surface || {}
  if (surface.canProbe === false || protocol.real?.id === 'unsupported') return 'unsupported'
  const capabilities = Array.isArray(protocol.capabilities) ? protocol.capabilities : []
  const statuses = ids.map((id) => capabilities.find((cap) => cap.id === id)?.status || 'unknown')
  if (statuses.length === 0) return 'unknown'
  if (statuses.every((status) => status === 'pass')) return 'pass'
  if (statuses.some((status) => status === 'pass')) return 'partial'
  if (statuses.some((status) => status === 'fail' || status === 'flaky')) return 'fail'
  return 'unknown'
}

export function summarizeKeyCapabilities(protocolResults = {}) {
  const items = KEY_CAPABILITIES.map((def) => {
    const protocols = {}
    for (const id of PROTOCOL_ORDER) {
      protocols[id] = protocolStatus(protocolResults?.[id], def.maps?.[id] || [])
    }
    const statuses = Object.values(protocols)
    const supportedBy = PROTOCOL_ORDER.filter((id) => protocols[id] === 'pass')
    const partialBy = PROTOCOL_ORDER.filter((id) => protocols[id] === 'partial')
    const failing = PROTOCOL_ORDER.filter((id) => protocols[id] === 'fail')
    let status = 'unknown'
    if (supportedBy.length > 0) status = 'pass'
    else if (partialBy.length > 0) status = 'partial'
    else if (failing.length > 0) status = 'fail'
    return {
      id: def.id,
      name: def.name,
      desc: def.desc,
      fallback: def.fallback,
      status,
      protocols,
      supportedBy,
      partialBy,
    }
  })
  const missing = items.filter((item) => item.status === 'fail' || item.status === 'partial')
  const untested = items.filter((item) => item.status === 'unknown')
  return {
    complete: missing.length === 0 && untested.length === 0,
    passed: items.filter((item) => item.status === 'pass').length,
    total: items.length,
    missingIds: missing.map((item) => item.id),
    untestedIds: untested.map((item) => item.id),
    items,
  }
}
