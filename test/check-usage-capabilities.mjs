/**
 * 用量页「实测能力」打标自检（纯函数 / collector / 聚合）。
 *
 * 验证：工具调用、视觉、思考、流式、长输入这些信号能从请求/响应里判出来，
 * 并正确累计到 usage.json 的汇总（总量 / 按站点 / 按模型 / 原始桶）。
 */
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failed = 0
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed += 1
    console.log(`  ✗ ${msg}${extra ? ' — ' + extra : ''}`)
  }
}

const sig = await import('../core/gateway/capability-signals.js')
const { createAnthropicUsageCollector } = await import('../core/gateway/anthropic-passthrough.js')
const { createGeminiUsageCollector } = await import('../core/gateway/gemini-passthrough.js')

console.log('\n[1] 请求侧：图片 / 长输入')
{
  ok(sig.requestHasImage({ messages: [{ role: 'user', content: [{ type: 'text', text: 'x' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,xx' } }] }] }), 'Chat image_url 算视觉请求')
  ok(sig.requestHasImage({ messages: [{ role: 'user', content: [{ type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'x' } }] }] }), 'Anthropic image 块算视觉请求')
  ok(sig.requestHasImage({ input: [{ role: 'user', content: [{ type: 'input_image', image_url: 'https://e.com/a.png' }] }] }), 'Responses input_image 算视觉请求')
  ok(sig.requestHasImage({ contents: [{ role: 'user', parts: [{ inlineData: { mimeType: 'image/png', data: 'x' } }] }] }), 'Gemini inlineData 图片算视觉请求')
  ok(!sig.requestHasImage({ messages: [{ role: 'user', content: '只是文字' }] }), '纯文字不算视觉')
  ok(!sig.requestHasImage({ messages: [{ role: 'user', content: 'hi' }], tools: [{ type: 'image' }] }), '只扫 messages/input/contents，不看 tools')

  ok(sig.isLongRequest(20000) === true && sig.isLongRequest(19999) === false, '长输入阈值 2 万字符')
}

console.log('\n[2] collector：思考与工具调用')
{
  const ca = createAnthropicUsageCollector()
  ca.feed('data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n')
  ca.feed('data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm"}}\n\n')
  ca.feed('data: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"t1","name":"web_search","input":{}}}\n\n')
  ca.feed('data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n')
  ca.finish()
  ok(ca.thinkingUsed() === true, 'Anthropic streaming thinking → thinkingUsed')
  ok(ca.toolsUsed() === true, 'Anthropic streaming tool_use → toolsUsed')
  const ca2 = createAnthropicUsageCollector()
  ca2.feed('data: {"type":"message","content":[{"type":"text","text":"hi"}]}\n\n')
  ca2.finish()
  ok(ca2.thinkingUsed() === false && ca2.toolsUsed() === false, 'Anthropic 纯文字不误报')

  const cg = createGeminiUsageCollector()
  cg.feed('data: {"candidates":[{"content":{"parts":[{"text":"想一想","thought":true},{"functionCall":{"name":"web_search","args":{"q":"x"}}}]}}]}\n\n')
  cg.finish()
  ok(cg.thinkingUsed() === true, 'Gemini thought part → thinkingUsed')
  ok(cg.toolsUsed() === true, 'Gemini functionCall part → toolsUsed')
  const cg2 = createGeminiUsageCollector()
  cg2.feed('data: {"candidates":[{"content":{"parts":[{"text":"OK"}]}}]}\n\n')
  cg2.finish()
  ok(cg2.thinkingUsed() === false && cg2.toolsUsed() === false, 'Gemini 纯文字不误报')
}

console.log('\n[3] 聚合：六项能力计数进 usage.json 汇总与原始桶')
{
  const home = await mkdtemp(join(tmpdir(), 'mapi-usage-cap-'))
  process.env.MANAGE_API_HOME = home
  const usage = await import('../core/ledger/usage.js')
  const ledger = await import('../core/ledger/usage-ledger.js')
  await usage.recordUsage({
    keyId: 'k1', providerId: 'p1', group: 'g1', model: 'm1', ok: true,
    toolCalls: true, vision: true, thinking: true, streamed: true, longContext: true, webSearch: true, webSearchDeclared: true,
  })
  await usage.recordUsage({ keyId: 'k1', providerId: 'p1', group: 'g1', model: 'm1', ok: true, streamed: true })
  await usage.recordUsage({ keyId: 'k1', providerId: 'p2', group: '', model: 'm2', ok: true })
  const summary = await usage.usageSummary({ days: 1 })
  const t = summary.totals
  ok(t.toolCalls === 1 && t.vision === 1 && t.thinking === 1 && t.streamed === 2 && t.longContext === 1 && t.webSearch === 1, 'totals 六项计数正确', JSON.stringify({ tc: t.toolCalls, v: t.vision, th: t.thinking, s: t.streamed, l: t.longContext, w: t.webSearch }))
  ok(summary.byProvider.p1.toolCalls === 1 && summary.byProvider.p1.streamed === 2, '按站点切面累计')
  ok(summary.byModel.m1.vision === 1 && summary.byModel.m1.longContext === 1, '按模型切面累计')
  const bucket = summary.buckets.find((b) => b.providerId === 'p1' && b.group === 'g1' && b.model === 'm1')
  ok(bucket?.row?.thinking === 1 && bucket?.row?.toolCalls === 1, '原始桶带能力计数（用量页按分组/模型展示要用）')
  const row = ledger.ledgerEntry({ toolCalls: true, vision: true, thinking: true, streamed: true, longContext: true })
  ok(row.toolCalls && row.vision && row.thinking && row.streamed && row.longContext, '明细行保留能力标记')
  await rm(home, { recursive: true, force: true }).catch(() => {})
}

console.log(failed === 0 ? '\n全部通过' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
