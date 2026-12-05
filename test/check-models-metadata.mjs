/**
 * `/v1/models` 模型元数据的口径验证（core/model/models-meta.js）。
 *
 * 这一层只为一件事存在：让 DS Bot 的「模型接入 → 发现模型」能回填出像样的条目。
 * 所以测试的重点不是「字段越多越好」，而是**没有事实依据的字段一个都不许出现**：
 *   · `name` 必须永远有（缺了客户端只剩 id）
 *   · 老字段（id/object/created/owned_by/providers/healthy）一个都不能少
 *   · `input_modalities` 只有在协议探查里 vision 实测通过时才写
 *   · `context_window` / `max_tokens` 库里没有可信来源 → 不许出现（编一个更糟）
 */
import { readFileSync } from 'node:fs'
import {
  displayNamesOf,
  collectVisionModels,
  modelMetaFor,
  shapeModelEntry,
} from '../core/model/models-meta.js'

let fails = 0
const ok = (cond, name, extra) => {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${!cond && extra ? `  ← ${extra}` : ''}`)
  if (!cond) { fails += 1; process.exitCode = 1 }
}

console.log('\n[A] 显示名：多数派胜出，且与遍历顺序无关')
{
  const offers = [
    { upstreamName: 'deepseek-v4.1-flash', modelKey: 'deepseek-4.1-flash' },
    { upstreamName: 'DeepSeek-V4.1-Flash', modelKey: 'deepseek-4.1-flash' },
    { upstreamName: 'deepseek-v4.1-flash', modelKey: 'deepseek-4.1-flash' },
    { upstreamName: 'gpt-x', modelKey: 'gpt-x' },
  ]
  const names = displayNamesOf(offers)
  const id = [...names.keys()].find((k) => /deepseek/i.test(k))
  ok(Boolean(id), '同一模型被归到同一个 id', JSON.stringify([...names.entries()]))
  ok(names.get(id)?.toLowerCase().includes('deepseek'), `显示名取自上游原名（${names.get(id)}）`)
  // 顺序无关：倒着喂一遍，结果必须一样
  const reversed = displayNamesOf([...offers].reverse())
  ok(JSON.stringify([...names.entries()].sort()) === JSON.stringify([...reversed.entries()].sort()), '结果与遍历顺序无关')
  // 没有上游名时退回 modelKey
  const bare = displayNamesOf([{ modelKey: 'only-key' }])
  ok([...bare.values()][0] === 'only-key', '没有 upstreamName 时用 modelKey 兜底', JSON.stringify([...bare.entries()]))
}

console.log('\n[B] 图片能力：只有 vision 实测通过才算数')
{
  const db = {
    protocolProbes: [
      // 通过：这个模型确实能读图
      {
        model: 'vision-model',
        protocols: { chat: { capabilities: [{ id: 'vision', status: 'pass' }] } },
      },
      // 失败：明确不支持 → 不能算
      {
        model: 'no-vision-model',
        protocols: { chat: { capabilities: [{ id: 'vision', status: 'fail' }] } },
      },
      // 未知：没测出来 → 不能算
      {
        model: 'unknown-model',
        protocols: { chat: { capabilities: [{ id: 'vision', status: 'unknown' }] } },
      },
      // 其它能力通过，不能当成 vision
      {
        model: 'tools-model',
        protocols: { chat: { capabilities: [{ id: 'tool_calls', status: 'pass' }] } },
      },
    ],
  }
  const set = collectVisionModels(db)
  ok(set.has('vision-model'), 'vision=pass 的模型进集合')
  ok(!set.has('no-vision-model'), 'vision=fail 不进集合')
  ok(!set.has('unknown-model'), 'vision=unknown 不进集合（未知不等于通过）')
  ok(!set.has('tools-model'), '别的能力通过不算图片能力')
  ok(collectVisionModels({}).size === 0, '没有记录时不瞎猜')
}

console.log('\n[C] 条目形状：老字段齐全、新字段有依据才出现')
{
  const metaCtxNoEvidence = { displayNames: new Map(), visionModels: new Set() }
  const base = { id: 'm1', providers: 3, healthy: 2 }
  const plain = shapeModelEntry(base, { ownedBy: 'manage-api', metaCtx: metaCtxNoEvidence, now: 1700000000000 })

  ok(plain.id === 'm1' && plain.object === 'model' && plain.owned_by === 'manage-api', '老字段 id/object/owned_by 在', JSON.stringify(plain))
  ok(plain.created === Math.floor(1700000000000 / 1000), 'created 是秒级时间戳')
  ok(plain.providers === 3 && plain.healthy === 2, 'providers/healthy 原样透传')
  ok(typeof plain.name === 'string' && plain.name.length > 0, 'name 永远存在', JSON.stringify(plain))
  ok(!('input_modalities' in plain), '没有 vision 证据时不写 input_modalities（不默认成不支持）', JSON.stringify(plain))
  ok(!('context_window' in plain) && !('max_tokens' in plain), '上下文/最大输出没有来源就不写（不编数字）')

  const withVision = shapeModelEntry(base, {
    ownedBy: 'manage-api',
    metaCtx: { displayNames: new Map([['m1', '漂亮名字']]), visionModels: new Set(['m1']) },
  })
  ok(withVision.name === '漂亮名字', '有上游原名时用原名', withVision.name)
  ok(Array.isArray(withVision.input_modalities)
    && withVision.input_modalities.length === 2
    && withVision.input_modalities.includes('text')
    && withVision.input_modalities.includes('image'), 'vision 通过 → ["text","image"]', JSON.stringify(withVision.input_modalities))

  const free = shapeModelEntry(base, { ownedBy: 'manage-api-free', prefix: 'free/', metaCtx: metaCtxNoEvidence })
  ok(free.id === 'free/m1' && free.owned_by === 'manage-api-free', '免费入口用同一份拼装（前缀 + owned_by 不同）', JSON.stringify(free))
}

console.log('\n[D] 接线：两个入口都走同一份拼装，且不改旧字段')
{
  const server = readFileSync(new URL('../daemon/server.js', import.meta.url), 'utf8')
  ok(server.includes('shapeModelEntry(m, { ownedBy, prefix, metaCtx })'), '清单条目统一由 shapeModelEntry 拼装')
  ok(server.includes('displayNamesOf([...split.paid, ...split.free])'), '显示名跨付费+免费一起算（同名不分裂）')
  ok(server.includes('collectVisionModels(db)'), '图片能力来自协议探查记录')
  ok(/shape\(m, 'manage-api'\)/.test(server) && /shape\(m, 'manage-api-free', FREE_PREFIX\)/.test(server), '付费与免费两个入口都补了元数据')
  ok(!/context_window\s*:/.test(server), 'server.js 里没有凭空写 context_window')
}

console.log(`\n${fails === 0 ? '全部通过 ✓' : `失败 ${fails} 项 ✗`}`)
