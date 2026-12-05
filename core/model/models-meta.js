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
 * 猜小了白白浪费能力。所以：
 *   - `name`：来自站点上的上游原名（同一模型跨多站时取出现最多的那个，保证稳定）
 *   - `context_window` / `max_tokens`：库里没有可信来源 → **不写**
 *   - `input_modalities`：只有**协议探查记录里 vision 通过**才算数 → 写
 *     `["text","image"]`；否则不写（不写 = 未知，客户端不会当成「不支持」）
 *
 * 不写字段而不是写 0 / 写 false：0 是一个断言（"没有上下文"），我们并不知道。
 */

import { identityKey, canonicalModelKey } from './model-name.js'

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
 * 为一个模型条目生成可写进 `/v1/models` 的扩展字段。
 *
 * @param {string} modelKey 清单里的模型 id
 * @param {{ displayNames: Map<string,string>, visionModels: Set<string> }} ctx
 * @returns {{ name?: string, input_modalities?: string[] }}
 */
export function modelMetaFor(modelKey, ctx) {
  const meta = {}
  // name 一定要有：DS Bot「发现模型」用它回填显示名，缺了就只剩 id。
  // 没有上游原名时直接等于 id（客户端不会因此报错，但界面上看得出没别名）。
  meta.name = ctx?.displayNames?.get(modelKey) || modelKey
  const vision = ctx?.visionModels
  if (vision && (vision.has(nameKeyOf(modelKey)) || vision.has(`identity:${identityKey(modelKey, {}) || canonicalModelKey(modelKey)}`))) {
    meta.input_modalities = ['text', 'image']
  }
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
  }
}
