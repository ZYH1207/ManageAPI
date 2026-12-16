/**
 * `/v1/models` 的模型元数据：显示名、上下文窗口、输入模态。
 *
 * ## 为什么要有这一层
 *
 * DS Bot 的「模型接入 → 添加供应商」里有个「发现模型」按钮：拿你填的
 * `baseURL + api + key` 去问 `/v1/models`，把 `id / name / contextWindow /
 * maxTokens / inputModalities` 回填到模型列表。我们以前只回 `id`，接进去就是
 * 一串光秃秃的模型名，界面上没法挑、也看不出能不能读图。
 *
 * ## 一条硬规矩：没有事实依据就不写
 *
 * 上下文窗口、最大输出这类数字**编不出来**：猜大了客户端会把超长上下文发过来，
 * 猜小了白白浪费能力。所以取值有明确优先级：
 *   1. **官方能力目录优先**：`core/model/model-capabilities.json`（由
 *      `scripts/gen-model-capabilities.mjs` 从 models.dev 按厂商家族生成，可追溯
 *      `provider` / `modelId` / `lastUpdated`）。命中即 `capability_source: 'catalog'`。
 *   2. 官方没有、而站点自己在 `/v1/models` 里明确声明了 → 用站点值
 *      （`capability_source: 'site'`；多站取最小、图片冲突则不写）。
 *   3. 都没有 → **不写**（未知）。不写字段而不是写 0 / 写 false：0 是一个断言。
 *
 * 字段映射：`limit.context → context_window`、`limit.output → max_tokens`、
 * `modalities.input` 含 `image → ['text','image']`。
 */

import { readFileSync } from 'node:fs'
import { identityKey, canonicalModelKey } from './model-name.js'
import { nameVariants } from './capability-names.js'

/**
 * 官方能力目录（`scripts/gen-model-capabilities.mjs` 生成，随仓库提交）。
 *
 * 运行时**不联网**：只读这一份静态 JSON。键是归一化后的模型名，值来自
 * models.dev 里该模型**自己厂商**的条目（转售商在生成阶段就被过滤掉了）。
 * 读不到/文件损坏时退回空表——能力字段留空，不是编一个默认值。
 */
const CAPABILITY_CATALOG = (() => {
  try {
    const raw = readFileSync(new URL('./model-capabilities.json', import.meta.url), 'utf8')
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed.models === 'object' && parsed.models ? parsed.models : {}
  } catch {
    return {}
  }
})()

/** 按模型名查官方能力目录；归一化规则与生成脚本共用 `capability-names.js`。 */
export function catalogFactFor(rawName) {
  // 先按归一化主键查，再试「厂名前缀与数字之间差一个分隔符」的变体
  // （models.dev 的 qwen3.8-max 与中转站的 qwen-3.8-max 是同一个模型）。
  for (const key of nameVariants(rawName)) {
    const fact = CAPABILITY_CATALOG[key]
    if (fact && typeof fact === 'object') return fact
  }
  return null
}

/** 上游原名的落库形态可能带空格/大小写差异，这里统一比较口径 */
function nameKeyOf(value) {
  return String(value || '').trim().toLowerCase()
}

/**
 * 每个模型的显示名：上游原名里出现最多的那个。
 *
 * 为什么取「最多」而不是「第一个」：同一个模型在各站的写法常有几个字之差
 * （`gpt-4o` / `GPT-4o-2024`），取多数派让名字稳定，不会因为遍历顺序变了就跳。
 */
export function displayNamesOf(offers) {
  const counts = new Map() // modelKey → Map(displayName → 次数)
  for (const offer of offers || []) {
    const id = identityKey(offer.upstreamName, {}) || offer.modelKey || canonicalModelKey(offer.upstreamName)
    if (!id) continue
    const name = String(offer.upstreamName || offer.modelKey || id).trim()
    if (!name) continue
    if (!counts.has(id)) counts.set(id, new Map())
    const bag = counts.get(id)
    bag.set(name, (bag.get(name) || 0) + 1)
  }
  const out = new Map()
  for (const [id, bag] of counts) {
    let best = ''
    let bestCount = -1
    for (const [name, count] of bag) {
      // 同票时取字典序小的，保证结果与遍历顺序无关
      if (count > bestCount || (count === bestCount && name.localeCompare(best) < 0)) {
        best = name
        bestCount = count
      }
    }
    if (best) out.set(id, best)
  }
  return out
}

/**
 * 从协议探查记录里找出「vision 实测通过」的模型集合。
 *
 * 依据只有这一条：`db.protocolProbes[].protocols[*].capabilities[]` 里
 * `id === 'vision'` 且 `status === 'pass'`。记录按时间倒序遍历，任一协议通过即算
 * （有的模型只支持其中一种协议，但图片能力是模型级的事实）。
 *
 * @returns {Set<string>} 规范化后的模型名集合
 */
export function collectVisionModels(db) {
  const set = new Set()
  const records = Array.isArray(db?.protocolProbes) ? db.protocolProbes : []
  for (const record of records) {
    const model = String(record?.model || '').trim()
    if (!model) continue
    const protocols = record.protocols && typeof record.protocols === 'object' ? record.protocols : {}
    for (const protocol of Object.values(protocols)) {
      const caps = Array.isArray(protocol?.capabilities) ? protocol.capabilities : []
      const vision = caps.find((cap) => cap && cap.id === 'vision')
      if (vision && vision.status === 'pass') {
        set.add(nameKeyOf(model))
        set.add(`identity:${identityKey(model, {}) || canonicalModelKey(model)}`)
        break
      }
    }
  }
  return set
}

/**
 * 把「各站自报的模型能力」按 canonical modelKey 归并成一份事实表。
 *
 * 数据来源：`provider.modelMeta`（`inventory.recordModelMeta` 从各站 /v1/models 落库）
 * + 协议探查里的 vision 记录（`collectVisionModels`，实测通过，权威）。
 *
 * 冲突策略（**不猜**）：
 *   - contextWindow / maxTokens：多站报不同值时取 **最小值**。理由：低估只会让超长请求
 *     在本地提前被拦，高估会把超长请求打到上游 400；宁小勿大。来源记录在 sources。
 *   - 图片能力：只要有一个**明确正面**来源（站点声明含 image，或 vision 实测通过）就写
 *     `['text','image']`；但如果同时有站点**明确否定**（给了模态列表却不含 image），
 *     视为冲突 → **不写**（未知），既不说能也不说不能。没有记录的站不算否定。
 *
 * @param {any} db
 * @returns {Map<string, {contextWindow?:number, maxTokens?:number, image?:boolean}>}
 */
export function collectModelFacts(db) {
  const offers = Array.isArray(db?.offers) ? db.offers : []
  const providers = Array.isArray(db?.providers) ? db.providers : []
  const providerById = new Map(providers.map((p) => [p && p.id, p]))
  const vision = collectVisionModels(db)
  /** @type {Map<string,{catalog:any,ctx:number[],max:number[],pos:Set<string>,neg:Set<string>}>} */
  const buckets = new Map()
  for (const offer of offers) {
    if (!offer) continue
    const key = offer.modelKey || canonicalModelKey(offer.upstreamName) || offer.upstreamName
    if (!key) continue
    const bucket = buckets.get(key) || { catalog: null, ctx: [], max: [], pos: new Set(), neg: new Set() }
    // 官方目录优先：按 modelKey 与上游原名各试一次（两者常一个带厂名、一个是缩写）
    if (!bucket.catalog) {
      bucket.catalog = catalogFactFor(offer.modelKey) || catalogFactFor(offer.upstreamName)
    }
    // 站点自报的事实（降级为兜底来源）
    const provider = providerById.get(offer.providerId)
    const meta = provider && provider.modelMeta
    const fact = meta && typeof meta === 'object' ? meta[offer.upstreamName] || meta[offer.modelKey] : null
    if (fact && typeof fact === 'object') {
      if (Number.isInteger(fact.contextWindow) && fact.contextWindow > 0) bucket.ctx.push(fact.contextWindow)
      if (Number.isInteger(fact.maxTokens) && fact.maxTokens > 0) bucket.max.push(fact.maxTokens)
      const mods = Array.isArray(fact.inputModalities) ? fact.inputModalities : null
      if (mods) {
        const src = String((provider && (provider.name || provider.id)) || '')
        if (mods.includes('image')) bucket.pos.add(src)
        else bucket.neg.add(src)
      }
    }
    buckets.set(key, bucket)
  }
  const out = new Map()
  for (const [key, bucket] of buckets) {
    const aggregate = {}
    if (bucket.catalog) {
      // 官方目录命中：**只认官方数字**，不与站点值混合（冲突时官方为准）
      const c = bucket.catalog
      if (Number.isInteger(c.contextWindow) && c.contextWindow > 0) aggregate.contextWindow = c.contextWindow
      if (Number.isInteger(c.maxTokens) && c.maxTokens > 0) aggregate.maxTokens = c.maxTokens
      if (Array.isArray(c.inputModalities) && c.inputModalities.includes('image')) aggregate.image = true
      // 推理能力：只有官方目录明确写 true 才算；档位只写目录给了确切 id 的那批。
      if (c.reasoning === true) aggregate.reasoning = true
      if (Array.isArray(c.reasoningEfforts) && c.reasoningEfforts.length > 0) {
        aggregate.reasoningEfforts = c.reasoningEfforts.map(String)
      }
      aggregate.source = 'catalog'
    } else {
      // 官方没有 → 用站点明确声明（多站取最小值；图片冲突则不写）
      if (bucket.ctx.length) aggregate.contextWindow = Math.min(...bucket.ctx)
      if (bucket.max.length) aggregate.maxTokens = Math.min(...bucket.max)
      const probeImage = vision.has(nameKeyOf(key)) || vision.has(`identity:${identityKey(key, {}) || canonicalModelKey(key)}`)
      const siteImage = bucket.pos.size > 0 && bucket.neg.size === 0
      if (probeImage || siteImage) aggregate.image = true
      if (aggregate.contextWindow || aggregate.maxTokens || aggregate.image) aggregate.source = 'site'
    }
    // 一个字段都没有就不进表（「未知」不是一条事实）
    if (aggregate.source) out.set(key, aggregate)
  }
  return out
}

/**
 * 为一个模型条目生成可写进 `/v1/models` 的扩展字段。
 *
 * @param {string} modelKey 清单里的模型 id
 * @param {{ displayNames: Map<string,string>, visionModels: Set<string>, modelFacts?: Map }} ctx
 * @returns {{ name?: string, input_modalities?: string[], context_window?: number, max_tokens?: number,
 *   reasoning?: boolean, reasoning_efforts?: string[] }}
 */
/**
 * 手动覆盖（`settings.modelOverrides`）的清洗。
 *
 * 用户要能自己改「上下文 / 最大输出 / 图片 / 推理档位」——adapter 提供的模型在
 * DSH 设置页是只读的，所以覆盖层归我们管。规矩：
 *   - 只认正向整数（负数/0/NaN 直接丢掉，不写进结果）；
 *   - `inputModalities` 只认 text/image；
 *   - `reasoningEfforts` 允许**空数组**：那是「明确不支持推理」，与「没覆盖」不同。
 *
 * 返回值永远是可以直接存进 db 的干净对象；非法条目被丢弃而不是抛错（读路径不能炸）。
 *
 * @param {unknown} raw
 * @returns {Record<string, {contextWindow?:number, maxTokens?:number, inputModalities?:string[], reasoningEfforts?:string[]}>}
 */
export function sanitizeModelOverrides(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {}
  const out = {}
  for (const [key, value] of Object.entries(raw)) {
    const modelKey = String(key || '').trim()
    if (!modelKey || modelKey.length > 200) continue
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue
    const entry = {}
    for (const field of ['contextWindow', 'maxTokens']) {
      const n = Number(value[field])
      if (Number.isInteger(n) && n > 0 && n <= 100_000_000) entry[field] = n
    }
    if (Array.isArray(value.inputModalities)) {
      const mods = value.inputModalities.map((m) => String(m).trim().toLowerCase()).filter((m) => m === 'text' || m === 'image')
      if (mods.length > 0) entry.inputModalities = [...new Set(mods)]
    }
    if (Array.isArray(value.reasoningEfforts)) {
      const efforts = []
      for (const item of value.reasoningEfforts) {
        const id = String(item ?? '').trim()
        if (!id || id.length > 32 || efforts.includes(id)) continue
        efforts.push(id)
      }
      entry.reasoningEfforts = efforts
    }
    if (Object.keys(entry).length > 0) out[modelKey] = entry
  }
  return out
}

/**
 * 把一条覆盖应用到已经算好的 meta 上（**override > catalog > site > 不写**）。
 *
 * 逐字段覆盖：只改了上下文就只动上下文，别的仍然来自目录——否则「改一个字段」
 * 会把其余能力一起抹掉，用户反而更懵。
 */
function applyOverride(meta, override) {
  if (!override) return
  if (Number.isInteger(override.contextWindow)) meta.context_window = override.contextWindow
  if (Number.isInteger(override.maxTokens)) meta.max_tokens = override.maxTokens
  if (Array.isArray(override.inputModalities) && override.inputModalities.length > 0) {
    meta.input_modalities = override.inputModalities.slice()
  }
  if (Array.isArray(override.reasoningEfforts)) {
    // 空数组 = 明确不支持推理：把目录带来的档位一并撤掉
    if (override.reasoningEfforts.length > 0) {
      meta.reasoning = true
      meta.reasoning_efforts = override.reasoningEfforts.slice()
    } else {
      delete meta.reasoning
      delete meta.reasoning_efforts
    }
  }
  meta.capability_source = 'override'
}

export function modelMetaFor(modelKey, ctx) {
  const meta = {}
  // name 一定要有：DS Bot「发现模型」用它回填显示名，缺了就只剩 id。
  // 这里只改人读的显示名，不写进 id / 请求参数，模型能力识别继续按 modelKey 走。
  meta.name = ctx?.displayNames?.get(modelKey) || modelKey
  const vision = ctx?.visionModels
  const visionHit = Boolean(
    vision &&
      (vision.has(nameKeyOf(modelKey)) ||
        vision.has(`identity:${identityKey(modelKey, {}) || canonicalModelKey(modelKey)}`)),
  )
  let facts = ctx?.modelFacts && typeof ctx.modelFacts.get === 'function' ? ctx.modelFacts.get(modelKey) : null
  if (!facts) {
    // 兜底：网关清单的 id 与 offer.modelKey 可能写法不同（点号/短横），
    // 直接按归一化规则查官方目录，避免「目录里有、清单里漏」。
    const catalog = catalogFactFor(modelKey)
    if (catalog) {
      facts = {
        contextWindow: catalog.contextWindow,
        maxTokens: catalog.maxTokens,
        image: Array.isArray(catalog.inputModalities) && catalog.inputModalities.includes('image'),
        reasoning: catalog.reasoning === true,
        reasoningEfforts: Array.isArray(catalog.reasoningEfforts) ? catalog.reasoningEfforts.map(String) : [],
        source: 'catalog',
      }
    }
  }
  const fromCatalog = Boolean(facts && facts.source === 'catalog')
  // 官方目录命中时以官方为准：即使探测记录说能读图、官方条目没写 image，也不追加
  if ((facts && facts.image === true) || (!fromCatalog && visionHit)) {
    meta.input_modalities = ['text', 'image']
  }
  // 只有拿到可信事实才写；没有就留空（未知），绝不填默认值
  if (facts && Number.isInteger(facts.contextWindow) && facts.contextWindow > 0) meta.context_window = facts.contextWindow
  if (facts && Number.isInteger(facts.maxTokens) && facts.maxTokens > 0) meta.max_tokens = facts.maxTokens
  // 推理：只有目录明确声明才算（站点没有可靠的推理声明来源，不猜）。
  // efforts 为空（目录只给了 toggle）就不写 —— 宿主声明档位必须有确切的 id，
  // 没有 id 的「档位」发到上游就是 400。
  if (fromCatalog && facts && facts.reasoning === true) {
    meta.reasoning = true
    if (Array.isArray(facts.reasoningEfforts) && facts.reasoningEfforts.length > 0) {
      meta.reasoning_efforts = facts.reasoningEfforts.slice()
    }
  }
  // 来源可追溯：catalog（models.dev 官方条目）或 site（站点自报）
  if (facts && facts.source) meta.capability_source = facts.source
  // 手动覆盖最优先（用户明确设置过的就是事实）
  const overrides = ctx && ctx.modelOverrides && typeof ctx.modelOverrides === 'object' ? ctx.modelOverrides : null
  if (overrides) applyOverride(meta, overrides[modelKey])
  return meta
}

/**
 * 把清单条目拼成 OpenAI 兼容的 model 对象。
 *
 * 抽成纯函数是为了能被测试直接钉住：老字段（id/object/created/owned_by）一个都不能少，
 * 新字段（name / input_modalities）只在有依据时出现。付费与免费两个入口共用同一份，
 * 免得两边各拼一份、久了又漂。
 *
 * @param {{id:string, providers:number, healthy:number, providerIds?:string[], providerNames?:string[]}} model
 * @param {{ownedBy:string, prefix?:string, metaCtx:object, now?:number}} options
 */
export function shapeModelEntry(model, { ownedBy, prefix = '', metaCtx, now = Date.now() } = {}) {
  // 「模型 × 站点」展开用：每个模型背后是哪几家（只有 id 与站名，没有 Key/凭据）。
  // 没有这个字段时**不写空数组**——老客户端看到的仍是原样的条目。
  const sites =
    Array.isArray(model.providerIds) && model.providerIds.length > 0
      ? {
          providerIds: model.providerIds,
          providerNames:
            Array.isArray(model.providerNames) && model.providerNames.length === model.providerIds.length
              ? model.providerNames
              : model.providerIds,
          // 站点短码（qiu / lvluo…）：客户端拿它拼「模型 × 站点」条目 id，与网关同后缀。
          // 与 providerIds 同序；拿不到的位置给空串，绝不拿别的东西顶替。
          providerSlugs:
            Array.isArray(model.providerSlugs) && model.providerSlugs.length === model.providerIds.length
              ? model.providerSlugs
              : model.providerIds.map(() => ''),
        }
      : {}
  return {
    id: `${prefix}${model.id}`,
    object: 'model',
    created: Math.floor(now / 1000),
    owned_by: ownedBy,
    providers: model.providers,
    healthy: model.healthy,
    ...sites,
    ...modelMetaFor(model.id, metaCtx),
    // 网关按「站点 · 型号」生成的人读名，只覆盖 name；id / 上游请求名仍取 model.id。
    ...(model.displayName ? { name: model.displayName } : {}),
  }
}
