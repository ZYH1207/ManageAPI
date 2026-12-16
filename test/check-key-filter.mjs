/**
 * 账单 api_key_id 白名单三层口径自检（纯函数）。
 *
 * 背景：旧实现只在首轮学一次 id，之后账单里出现名单外的 id 就「不写也不学」，
 * rapid 的新 Key（28225）因此自锁，账单从 12-06 起再也不更新。这里钉住新口径：
 *   1) 尾号对齐（每轮刷新）2) 缓存兜底 3) 完全对不上照常写但标 keyFilter:'none'
 * 另外：未知 id 要记账、连续 3 轮要报警。
 *
 * 用法：node test/check-key-filter.mjs
 */
import { readFile } from 'node:fs/promises'
import { join, dirname } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, '..')
const kf = await import(join(root, 'core', 'ledger', 'key-filter.js'))

let pass = 0
let fail = 0
const ok = (label, detail) => {
  pass += 1
  console.log(`  ✓ ${label}${detail ? ` — ${detail}` : ''}`)
}
const bad = (label, detail) => {
  fail += 1
  console.log(`  ✗ ${label}${detail ? ` — ${detail}` : ''}`)
}
const eq = (label, got, want) => {
  const a = JSON.stringify(got)
  const b = JSON.stringify(want)
  if (a === b) ok(label, a)
  else bad(label, `期望 ${b}，实际 ${a}`)
}

// 我们的 Key：尾号 25cf（对应站点 token id 28225）与 b9c1（id 25929）
const tokens = [
  { id: 28225, name: '主号', key: 'sk-site-AAAAAAAAAAAA25cf' },
  { id: 25929, name: '备用', key: 'sk-site-BBBBBBBBBBBBb9c1' },
  { id: 40100, name: '别人的', key: 'sk-other-CCCCCCCCCCCCzzzz' },
]

// ① 尾号对齐 → 新 Key 自动进集合，source=fresh
{
  const tails = kf.ownTails(['sk-mapi-xxxxxxxx25cf', { tail: 'b9c1' }])
  const matched = kf.matchOwnTokenIds(tokens, tails)
  const resolved = kf.resolveKeyFilter({ tokenIds: matched.ids })
  eq('尾号对齐：只收属于我们的 token id（28225 / 25929）', [...resolved.ids].sort(), ['25929', '28225'])
  eq('令牌列表里的陌生 token 不会被误收（40100 不在）', resolved.ids.has('40100'), false)
  eq('source = fresh', resolved.source, 'fresh')
}

// ② 令牌列表 401 → 用缓存，source=cache
{
  const resolved = kf.resolveKeyFilter({ tokenIds: new Set(), tokenError: 'HTTP 401 TOKEN_EXPIRED', cachedIds: ['25917', '25929'] })
  eq('令牌列表读不到 → 用上次成功的集合', [...resolved.ids].sort(), ['25917', '25929'])
  eq('source = cache，并保留错误原文', [resolved.source, resolved.error], ['cache', 'HTTP 401 TOKEN_EXPIRED'])
}

// ③ 完全对不上（无缓存）→ 照常写，只是口径标 none
{
  const resolved = kf.resolveKeyFilter({ tokenIds: new Set(), tokenError: 'HTTP 401', cachedIds: [] })
  eq('无缓存 → 白名单为空、source=none（=不过滤）', [resolved.ids.size, resolved.source], [0, 'none'])
  const items = [{ api_key_id: 28225 }, { api_key_id: 99999 }, { model: 'no-id' }]
  const split = kf.splitByKeyFilter(items, resolved.ids)
  eq('白名单为空时全部照收（含没有 api_key_id 的老格式）', split.accepted.length, 3)
}

// ④ 未知 id 记账：不进白名单，但被记下来
{
  const allow = ['25929']
  const split = kf.splitByKeyFilter([{ api_key_id: 28225 }, { api_key_id: 28225 }, { api_key_id: 25929 }], allow)
  eq('白名单外的 id 被过滤掉、白名单内的照收', [split.accepted.length, split.filtered], [1, 2])
  eq('未知 id 记了出现次数', [...split.unknown.keys()].join(','), '28225')
  const merged = kf.mergeUnknownIds({}, split.unknown, '2026-12-09T00:00:00Z')
  eq('未知 id 带首次出现时间与次数', merged['28225'], { firstAt: '2026-12-09T00:00:00Z', count: 2 })
  const pruned = kf.pruneUnknownIds(merged, ['28225'])
  eq('一旦进了白名单就从未知列表摘掉', Object.keys(pruned), [])
}

// ⑤ 连续 3 轮报警
{
  eq('1 轮不报警', kf.keyFilterAlert(1, ['28225']), '')
  eq('2 轮不报警', kf.keyFilterAlert(2, ['28225']), '')
  const alert = kf.keyFilterAlert(3, ['28225', '28226'])
  if (alert.includes('连续 3 轮') && alert.includes('28225')) ok('第 3 轮报警，带未知 id', alert)
  else bad('连续轮次报警', alert)
}

// 站点明细没有 api_key_id（老版本）→ 照收，不能被白名单误杀
{
  const split = kf.splitByKeyFilter([{ model: 'm1' }, { api_key_id: null, model: 'm2' }], ['25929'])
  eq('没有 api_key_id 的明细照收（老站点不按白名单杀）', split.accepted.length, 2)
}

// ── 归属判定：用明细自带的 api_key 对象（尾号），不跨表比 id ──────────────
{
  const ours = { api_key: { id: 28225, name: 'ds', key: 'sk-site-AAAAAAAAAAAA25cf' }, input_tokens: 10 }
  const theirs = { api_key: { id: 40100, name: '别人的', key: 'sk-other-CCCCCCCCCCCCzzzz' }, input_tokens: 10 }
  const legacy = { api_key_id: 25929, input_tokens: 10 }
  const tails = kf.ownTails(['sk-mapi-xxxxxxxx25cf'])

  const o1 = kf.ownershipOf(ours, { tails })
  const o2 = kf.ownershipOf(theirs, { tails })
  const o3 = kf.ownershipOf(legacy, { tails })
  eq('尾号属于我们 → 判定「我们的」，标签带 Key 名', [o1.known, o1.own, o1.label], [true, true, '我们的:ds'])
  eq('尾号对不上 → 「未归属」（不判成外部）', [o2.known, o2.own, o2.label], [true, false, '未归属:别人的'])
  eq('没有 api_key 对象 → 「未归属」并交给兜底（不崩）', [o3.known, o3.label], [false, '未归属'])

  const split = kf.splitByKeyFilter([ours, theirs, legacy], [], { tails })
  eq('两态不过滤：未归属的也照收（只打标签，不丢数据）', [split.accepted.length, split.filtered, split.unknown.size], [3, 0, 1])
}

// ── 不存在「匹配失败即外部」的分支（源码级）────────────────────────────
{
  const kfSrc = await readFile(join(root, 'core', 'ledger', 'key-filter.js'), 'utf8')
  const ledgerSrc = await readFile(join(root, 'core', 'ledger', 'site-ledger.js'), 'utf8')
  if (!kfSrc.includes('外部:') && !ledgerSrc.includes('外部:') && !/externalRequests/.test(ledgerSrc)) {
    ok('代码里没有「外部:」这种归属标签，也没有 externalRequests（只有未归属两态）')
  } else bad('仍存在「外部」归属分支', 'found 外部:/externalRequests')
  if (/unassignedRequests/.test(ledgerSrc) && /未归属/.test(kfSrc)) ok('聚合行用 unassignedRequests 表达「判不出归属」')
  else bad('未归属字段', 'missing')
}

// ── 认领（adoptedKeyTails）：认领后同一批数据应变成「我们的」 ─────────────
{
  const item = { api_key: { id: 28225, name: 'ds', key: 'sk-site-AAAAAAAAAAAA25cf' }, input_cost: 1, actual_cost: 1 }
  const tails = kf.ownTails(['sk-mapi-xxxxxxxx9999'])
  const before = kf.ownershipOf(item, { tails })
  const after = kf.ownershipOf(item, { tails, adopted: ['25cf'] })
  eq('认领前 → 未归属', [before.own, before.label], [false, '未归属:ds'])
  eq('认领后 → 我们的（标签跟着变）', [after.own, after.label], [true, '我们的:ds'])
  // 认领不影响价格字段：ownershipOf 只读归属，不碰 cost
  eq('认领只改归属，不动价格字段', item.actual_cost, 1)
}

console.log(`\n${fail === 0 ? '✓ 全部通过' : '✗ 有失败'}（${pass} 项${fail ? `，${fail} 项失败` : ''}）`)
process.exit(fail === 0 ? 0 : 1)
