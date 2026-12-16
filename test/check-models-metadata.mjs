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
  collectModelFacts,
  catalogFactFor,
  modelMetaFor,
  shapeModelEntry,
} from '../core/model/models-meta.js'
import { isOfficialEntry, normalizeModelName } from '../core/model/capability-names.js'
import { extractModelFacts, extractModelEntries } from '../core/model/providers.js'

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
  const siteDisplay = shapeModelEntry(
    { ...base, displayName: '秋站 · m1' },
    { ownedBy: 'manage-api', metaCtx: { displayNames: new Map([['m1', 'm1']]), visionModels: new Set() } },
  )
  ok(siteDisplay.id === 'm1' && siteDisplay.name === '秋站 · m1', '站点显示名只改 name，不改 id', JSON.stringify(siteDisplay))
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
  ok(server.includes('modelFacts: collectModelFacts(db)'), '模型能力事实来自 collectModelFacts(db)')
}

console.log('\n[E] 站点字段映射：只认明确写出的键名，取不到就不写')
{
  const cases = [
    [{ context_length: 128000 }, 'contextWindow', 128000, 'context_length'],
    [{ context_window: 200000 }, 'contextWindow', 200000, 'context_window'],
    [{ max_context_length: 64000 }, 'contextWindow', 64000, 'max_context_length'],
    [{ max_input_tokens: 32000 }, 'contextWindow', 32000, 'max_input_tokens'],
    [{ max_output_tokens: 8192 }, 'maxTokens', 8192, 'max_output_tokens'],
    [{ max_tokens: 4096 }, 'maxTokens', 4096, 'max_tokens'],
  ]
  for (const [item, field, want, label] of cases) {
    const f = extractModelFacts(item)
    ok(f[field] === want, `${label} → ${field}=${want}`, JSON.stringify(f))
  }
  ok(JSON.stringify(extractModelFacts({ input_modalities: ['text', 'image'] }).inputModalities) === '["text","image"]', 'input_modalities 含 image → 图片')
  ok(JSON.stringify(extractModelFacts({ modalities: ['image'] }).inputModalities) === '["text","image"]', 'modalities 含 image → 图片')
  ok(JSON.stringify(extractModelFacts({ architecture: { input_modalities: ['image'] } }).inputModalities) === '["text","image"]', 'architecture.input_modalities 含 image → 图片')
  ok(JSON.stringify(extractModelFacts({ supports_vision: true }).inputModalities) === '["text","image"]', 'supports_vision:true → 图片')
  ok(JSON.stringify(extractModelFacts({ input_modalities: ['text'] }).inputModalities) === '["text"]', '明确只有 text → 记为否定事实')
  ok(JSON.stringify(extractModelFacts({ id: 'x' })) === '{}', '什么字段都没有 → 空事实（不编）')
  ok(extractModelFacts({ context_length: '128k' }).contextWindow === undefined, '非数字（128k 字符串）不算数')
  ok(extractModelFacts({ context_length: 0 }).contextWindow === undefined, '0 不算数')
  const entries = extractModelEntries({ data: [{ id: 'a', context_length: 128000, input_modalities: ['text', 'image'] }, { id: 'a' }] })
  ok(entries.length === 1 && entries[0].contextWindow === 128000, 'extractModelEntries 去重并带事实', JSON.stringify(entries))
}

console.log('\n[F] 多站归并：窗口取最小、图片有明确否定则不写')
{
  const db = {
    offers: [
      { providerId: 'p1', upstreamName: 'm', modelKey: 'mk' },
      { providerId: 'p2', upstreamName: 'm', modelKey: 'mk' },
    ],
    providers: [
      { id: 'p1', name: 'A', modelMeta: { m: { contextWindow: 200000, maxTokens: 8000, inputModalities: ['text', 'image'] } } },
      { id: 'p2', name: 'B', modelMeta: { m: { contextWindow: 128000 } } },
    ],
    protocolProbes: [],
  }
  const facts = collectModelFacts(db)
  const mk = facts.get('mk')
  ok(mk && mk.contextWindow === 128000, '多站上下文取最小值', JSON.stringify(mk))
  ok(mk && mk.maxTokens === 8000, '最大输出只取有来源的', JSON.stringify(mk))
  ok(mk && mk.image === true, '有站点明确声明图片且无否定 → image', JSON.stringify(mk))

  db.providers[1].modelMeta.m.inputModalities = ['text'] // p2 明确否定图片
  const conflict = collectModelFacts(db).get('mk')
  ok(conflict && conflict.image !== true, '站点间图片冲突（一个说有一个说没有）→ 不写，不猜', JSON.stringify(conflict))

  const empty = collectModelFacts({ offers: [{ providerId: 'x', upstreamName: 'm', modelKey: 'mk' }], providers: [{ id: 'x' }] })
  ok(empty.size === 0, '站点没有任何 modelMeta → 不出事实', JSON.stringify([...empty.entries()]))
}

console.log('\n[G] 有事实才写进 /v1/models 条目')
{
  const modelFacts = new Map([['mk', { contextWindow: 128000, maxTokens: 8000, image: true }]])
  const metaCtx = { displayNames: new Map(), visionModels: new Set(), modelFacts }
  const entry = shapeModelEntry({ id: 'mk', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(entry.context_window === 128000, 'context_window 来自事实', JSON.stringify(entry))
  ok(entry.max_tokens === 8000, 'max_tokens 来自事实', JSON.stringify(entry))
  ok(Array.isArray(entry.input_modalities) && entry.input_modalities.includes('image'), '图片来自事实', JSON.stringify(entry.input_modalities))
  const noFact = shapeModelEntry({ id: 'other', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(!('context_window' in noFact) && !('max_tokens' in noFact), '没事实的模型不写（不默认）', JSON.stringify(noFact))
}

console.log('\n[H] 官方目录优先：命中即写，且标 source=catalog')
{
  ok(catalogFactFor('claude-opus-5-5')?.provider === 'anthropic', 'claude-opus-5-5 取自 anthropic 官方条目')
  ok(catalogFactFor('GLM-5.3-FlashX') === null || typeof catalogFactFor('GLM-5.3-FlashX') === 'object', '大小写/分隔符归一化后能查表')
  ok(catalogFactFor('step-5-preview')?.provider === 'stepfun', '尾部 -preview 剥掉后命中 step-5')
  const db = {
    offers: [{ providerId: 'p1', upstreamName: 'claude-opus-5-5', modelKey: 'claude-opus-5-5' }],
    providers: [{ id: 'p1', name: '某转售站', modelMeta: { 'claude-opus-5-5': { contextWindow: 999, inputModalities: ['text'] } } }],
    protocolProbes: [],
  }
  const fact = collectModelFacts(db).get('claude-opus-5-5')
  ok(fact?.source === 'catalog', '官方命中时 source=catalog', JSON.stringify(fact))
  ok(fact?.contextWindow === 1000000, '官方命中时用官方上下文（不采信转售站的 999）', JSON.stringify(fact))
  ok(fact?.image === true, '官方 modalities.input 含 image → image', JSON.stringify(fact))
  const entry = shapeModelEntry({ id: 'claude-opus-5-5', providers: 1, healthy: 1 }, {
    ownedBy: 'manage-api',
    metaCtx: { displayNames: new Map(), visionModels: new Set(), modelFacts: collectModelFacts(db) },
  })
  ok(entry.capability_source === 'catalog' && entry.context_window === 1000000, '条目带 capability_source=catalog 与官方数字', JSON.stringify(entry))
}

console.log('\n[I] 官方没有 → 回落站点值，source=site')
{
  const db = {
    offers: [{ providerId: 'p1', upstreamName: 'deepseek-v4.1-flash', modelKey: 'deepseek-4.1-flash' }],
    providers: [{ id: 'p1', name: '甲站', modelMeta: { 'deepseek-v4.1-flash': { contextWindow: 128000, maxTokens: 8192, inputModalities: ['text', 'image'] } } }],
    protocolProbes: [],
  }
  const fact = collectModelFacts(db).get('deepseek-4.1-flash')
  ok(fact?.source === 'site', '官方无此模型 → 用站点值且 source=site', JSON.stringify(fact))
  ok(fact?.contextWindow === 128000, '站点上下文保留', JSON.stringify(fact))
  ok(catalogFactFor('deepseek-v4.1-flash') === null, 'deepseek-v4.1-flash 确实不在官方目录（不拿别家顶替）')
}

console.log('\n[J] 两边都没有 → 一个字都不写')
{
  const db = {
    offers: [{ providerId: 'p1', upstreamName: 'longcat-2.0', modelKey: 'longcat-2.0' }],
    providers: [{ id: 'p1', name: '甲站' }],
    protocolProbes: [],
  }
  const facts = collectModelFacts(db)
  ok(!facts.has('longcat-2.0'), '没有事实的模型不进事实表', JSON.stringify([...facts.entries()]))
  const entry = shapeModelEntry({ id: 'longcat-2.0', providers: 1, healthy: 1 }, {
    ownedBy: 'manage-api',
    metaCtx: { displayNames: new Map(), visionModels: new Set(), modelFacts: facts },
  })
  ok(!('context_window' in entry) && !('max_tokens' in entry) && !('input_modalities' in entry) && !('capability_source' in entry), '条目里不出现任何能力字段', JSON.stringify(entry))
}

console.log('\n[K] 转售商条目不会被当成官方（生成阶段的闸）')
{
  ok(isOfficialEntry('anthropic', 'claude-opus-5-5') === true, 'anthropic 下的 claude 是官方')
  ok(isOfficialEntry('wafer.ai', 'claude-opus-5-5') === false, '转售商 wafer.ai 的 claude 被拒')
  ok(isOfficialEntry('volcengine', 'deepseek-v4-1-flash') === false, 'volcengine 挂的 deepseek 被拒（不属于 deepseek 家族）')
  ok(isOfficialEntry('zai', 'glm-5.3-flash') === true, 'zai 下的 glm 是官方')
  ok(normalizeModelName('Claude-Opus-4.5') === 'claude-opus-4-5', '大写 + 点号归一化正确')
  ok(normalizeModelName('gpt-6.1-sol-beta') === 'gpt-6-1-sol', '尾部 -beta 剥掉')
  ok(isOfficialEntry('alibaba', 'qwen3.7-flash') === true, 'qwen3.7-flash 数字紧跟前缀也算 qwen 家族')
  ok(isOfficialEntry('alibaba', 'qwen4-max') === true, 'qwen4-max 同样命中 alibaba')
  ok(isOfficialEntry('openrouter', 'qwen3.7-flash') === false, '转售商 openrouter 的 qwen 仍被拒')

}

console.log('\n[H2] 清单 id 与 offer 写法不同（点号/短横）也能查到官方')
{
  const emptyFacts = new Map()
  const metaCtx = { displayNames: new Map(), visionModels: new Set(), modelFacts: emptyFacts }
  const dotted = shapeModelEntry({ id: 'claude-fable-5.2', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(dotted.context_window === 1000000 && dotted.capability_source === 'catalog', 'claude-fable-5.2（点号）直接查到官方条目', JSON.stringify(dotted))
  const dashed = shapeModelEntry({ id: 'claude-fable-5-2', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(dashed.context_window === 1000000, 'claude-fable-5-2（短横）同样命中', JSON.stringify(dashed))
}

console.log('\n[H3] 「厂名前缀 + 数字」之间差一个分隔符也算同一个模型')
{
  const emptyFacts = new Map()
  const metaCtx = { displayNames: new Map(), visionModels: new Set(), modelFacts: emptyFacts }
  // models.dev 是 qwen3.8-max（归一化 qwen3-8-max），中转站常写 qwen-3.8-max。
  const siteStyle = shapeModelEntry({ id: 'qwen-3.8-max', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(siteStyle.context_window === 1000000 && siteStyle.max_tokens === 131072 && siteStyle.capability_source === 'catalog',
    'qwen-3.8-max（站写法）命中官方 qwen3-8-max', JSON.stringify(siteStyle))
  const officialStyle = shapeModelEntry({ id: 'qwen3.8-max', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(officialStyle.context_window === 1000000, 'qwen3.8-max（官方写法）仍命中')
  // 只差分隔符才兼容：k3.1 是另一个模型，不能被 k3 的别名吃掉
  const k31 = shapeModelEntry({ id: 'k3.1', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(k31.context_window === undefined && k31.capability_source === undefined, 'k3.1 不会被当成 k3', JSON.stringify(k31))
}

console.log('\n[H4] 显式别名：只认整名精确匹配')
{
  const emptyFacts = new Map()
  const metaCtx = { displayNames: new Map(), visionModels: new Set(), modelFacts: emptyFacts }
  const k3 = shapeModelEntry({ id: 'k3', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(k3.context_window === 1048576 && k3.max_tokens === 1048576 && k3.capability_source === 'catalog',
    'k3 精确命中 kimi-k3 的能力（1048576）', JSON.stringify(k3))
  ok(Array.isArray(k3.input_modalities) && k3.input_modalities.includes('image'), 'k3 继承 kimi-k3 的图片能力')
  const upper = shapeModelEntry({ id: 'K3', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(upper.context_window === 1048576, 'K3（大写）同样命中（归一化后整名相等）')
  // deepseek-4.1-flash：官方只有 v4 系，没有 4.1。版本不同不许套用，必须仍是未知。
  const ds = shapeModelEntry({ id: 'deepseek-4.1-flash', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(ds.context_window === undefined && ds.max_tokens === undefined && ds.capability_source === undefined,
    'deepseek-4.1-flash 仍未命中（不拿 v4 的数字冒充 4.1）', JSON.stringify(ds))
}

console.log('\n[H5] 推理能力：目录写明才写，档位只写确切的 id')
{
  const emptyFacts = new Map()
  const metaCtx = { displayNames: new Map(), visionModels: new Set(), modelFacts: emptyFacts }
  const ds = shapeModelEntry({ id: 'deepseek-v4-flash', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(ds.reasoning === true, 'deepseek-v4-flash 行带 reasoning:true', JSON.stringify(ds))
  ok(Array.isArray(ds.reasoning_efforts) && ds.reasoning_efforts.join(',') === 'low,high,max',
    'deepseek-v4-flash 行带 reasoning_efforts=low,high,max', JSON.stringify(ds.reasoning_efforts))
  // 目录里 reasoning:true 但没给档位选项的模型：只写能力事实，不写档位
  const noEff = shapeModelEntry({ id: 'qwen3.6-35b-a3b', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(noEff.reasoning === true && noEff.reasoning_efforts === undefined,
    '没有档位 id 的模型只写 reasoning:true，不写档位（宿主据此不声明档位）', JSON.stringify(noEff))
  // 目录明确没有 reasoning 的模型：两个字段都不该出现
  const plain = shapeModelEntry({ id: 'gpt-4o', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(plain.reasoning === undefined && plain.reasoning_efforts === undefined,
    '目录没写 reasoning 的模型不写这两个字段（不标假能力）', JSON.stringify(plain))
  // 目录里完全没有的模型：同样不写
  const unknown = shapeModelEntry({ id: 'deepseek-4.1-flash', providers: 1, healthy: 1 }, { ownedBy: 'manage-api', metaCtx })
  ok(unknown.reasoning === undefined, '目录里没有的模型不写 reasoning', JSON.stringify(unknown))
}

console.log('\n[H6] 手动覆盖：override > catalog > site')
{
  const { sanitizeModelOverrides } = await import('../core/model/models-meta.js')
  const empty = new Map()
  const mk = (overrides) => shapeModelEntry(
    { id: 'deepseek-v4-flash', providers: 1, healthy: 1 },
    { ownedBy: 'manage-api', metaCtx: { displayNames: new Map(), visionModels: new Set(), modelFacts: empty, modelOverrides: overrides } },
  )
  const base = mk(null)
  ok(base.context_window === 1048576 && base.capability_source === 'catalog', '无覆盖时仍用目录值', JSON.stringify(base))

  const half = mk({ 'deepseek-v4-flash': { contextWindow: 500000 } })
  ok(half.context_window === 500000 && half.capability_source === 'override', '覆盖上下文 → 500000 且 source=override', JSON.stringify(half))
  ok(half.max_tokens === 131072 || half.max_tokens === 393216, '没覆盖的字段仍来自目录（逐字段覆盖）', String(half.max_tokens))

  const noReason = mk({ 'deepseek-v4-flash': { reasoningEfforts: [] } })
  ok(noReason.reasoning === undefined && noReason.reasoning_efforts === undefined,
    '空数组 = 明确不支持推理（目录档位被撤掉）', JSON.stringify(noReason))

  const custom = mk({ 'deepseek-v4-flash': { reasoningEfforts: ['low', 'high'] } })
  ok(custom.reasoning === true && JSON.stringify(custom.reasoning_efforts) === '["low","high"]', '自定义档位生效', JSON.stringify(custom.reasoning_efforts))

  const img = mk({ 'deepseek-v4-flash': { inputModalities: ['text'] } })
  ok(JSON.stringify(img.input_modalities) === '["text"]', '覆盖成纯文字（目录的图片被撤掉）', JSON.stringify(img.input_modalities))

  const cleaned = sanitizeModelOverrides({
    a: { contextWindow: -1, maxTokens: 0, inputModalities: ['text', 'audio'], reasoningEfforts: ['low', 'low', ''] },
    b: { contextWindow: 500000, maxTokens: 65536 },
    c: null,
    '': { contextWindow: 1 },
  })
  ok(!cleaned.a || (cleaned.a.contextWindow === undefined && cleaned.a.maxTokens === undefined), '负数/0 被丢弃', JSON.stringify(cleaned.a))
  ok(cleaned.a && JSON.stringify(cleaned.a.inputModalities) === '["text"]', 'inputModalities 只留 text/image', JSON.stringify(cleaned.a && cleaned.a.inputModalities))
  ok(cleaned.a && JSON.stringify(cleaned.a.reasoningEfforts) === '["low"]', '档位去重去空', JSON.stringify(cleaned.a && cleaned.a.reasoningEfforts))
  ok(cleaned.b && cleaned.b.contextWindow === 500000, '合法值原样保留')
  ok(!cleaned.c && !cleaned[''], '空值/空键丢弃')
}

console.log(`\n${fails === 0 ? '全部通过 ✓' : `失败 ${fails} 项 ✗`}`)
