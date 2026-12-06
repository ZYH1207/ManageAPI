#!/usr/bin/env node
/**
 * 生成 `core/model/model-capabilities.json`：按 models.dev 官方目录抽取模型能力。
 *
 * ## 为什么要这个脚本
 *
 * 站点自己的 `/v1/models` 基本不报上下文窗口 / 图片能力（实测只有 id/object/owner），
 * 所以能力得从**官方厂商目录**取。models.dev 的 api.json 聚合了 300+ provider、
 * 4000+ 模型，但里面既有官方厂商也有转售商——直接抓一家会拿转售商数字冒充官方。
 * 本脚本只认 `capability-names.js` 里的厂商家族白名单：模型名属于哪个家族，就只
 * 从该家族允许的 provider id 里取值。
 *
 * ## 用法
 *   node scripts/gen-model-capabilities.mjs                 # 联网拉 https://models.dev/api.json
 *   node scripts/gen-model-capabilities.mjs --catalog x.json # 用本地快照（测试用，保证可复现）
 *
 * ## 可复现
 * 同一份输入跑两次输出逐字相同：不含 Date.now()；`fetchedAt` 取目录里最晚的
 * `last_updated`（确定性），顶层带输入内容的 sha256 digest 便于追溯。
 *
 * ## 字段映射（models.dev → 本仓）
 *   limit.context            → contextWindow
 *   limit.output             → maxTokens
 *   modalities.input 含 image → inputModalities = ['text','image']
 */
import { readFile, writeFile } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { isOfficialEntry, normalizeModelName, MODEL_ALIASES } from '../core/model/capability-names.js'

const root = dirname(dirname(fileURLToPath(import.meta.url)))
const OUT = join(root, 'core', 'model', 'model-capabilities.json')
const SOURCE_URL = 'https://models.dev/api.json'

async function loadCatalog() {
  const argIdx = process.argv.indexOf('--catalog')
  const localPath = argIdx >= 0 ? process.argv[argIdx + 1] : process.env.MODELS_DEV_CATALOG
  if (localPath) {
    const text = await readFile(localPath, 'utf8')
    return { text, json: JSON.parse(text), origin: localPath }
  }
  const res = await fetch(SOURCE_URL, { signal: AbortSignal.timeout(45000) })
  if (!res.ok) throw new Error(`${SOURCE_URL} HTTP ${res.status}`)
  const text = await res.text()
  return { text, json: JSON.parse(text), origin: SOURCE_URL }
}

const posInt = (v) => {
  const n = Number(v)
  return Number.isInteger(n) && n > 0 ? n : null
}

async function main() {
  const { text, json, origin } = await loadCatalog()
  const providers = json && typeof json === 'object' ? json : {}
  const digest = 'sha256:' + createHash('sha256').update(text).digest('hex').slice(0, 24)

  /** @type {Record<string, any>} */
  const models = {}
  let globalLastUpdated = ''
  const rejected = { reseller: 0, noCapability: 0 }

  for (const providerId of Object.keys(providers).sort()) {
    const provider = providers[providerId]
    const providerModels = provider && typeof provider.models === 'object' ? provider.models : {}
    for (const modelId of Object.keys(providerModels).sort()) {
      // 只收「该模型自己厂商的官方条目」：转售商挂同名模型直接跳过
      if (!isOfficialEntry(providerId, modelId)) {
        rejected.reseller += 1
        continue
      }
      const entry = providerModels[modelId] || {}
      const contextWindow = posInt(entry?.limit?.context)
      const maxTokens = posInt(entry?.limit?.output)
      const inputs = Array.isArray(entry?.modalities?.input) ? entry.modalities.input.map((x) => String(x).toLowerCase()) : []
      const hasImage = inputs.includes('image')
      // 推理能力也是能力：有些模型目录里没给上下文/输出数字，但明确标了 reasoning。
      const reasoning = entry?.reasoning === true
      const effortOption = Array.isArray(entry?.reasoning_options)
        ? entry.reasoning_options.find((opt) => opt && opt.type === 'effort')
        : null
      const reasoningEfforts = effortOption && Array.isArray(effortOption.values)
        ? effortOption.values.map((v) => String(v).trim()).filter(Boolean)
        : []
      if (contextWindow === null && maxTokens === null && !hasImage && !reasoning) {
        rejected.noCapability += 1
        continue
      }
      const lastUpdated = String(entry?.last_updated || entry?.release_date || '').trim()
      if (lastUpdated > globalLastUpdated) globalLastUpdated = lastUpdated
      const key = normalizeModelName(modelId)
      if (!key) continue
      // 同一归一化键可能有多条（不同版本/尾部修饰）：保留信息最全的一条，稳定可复现
      const score = (contextWindow ? 2 : 0) + (maxTokens ? 1 : 0) + (hasImage ? 4 : 0) + (reasoning ? 8 : 0)
      const prev = models[key]
      const prevScore = prev
        ? (prev.contextWindow ? 2 : 0) + (prev.maxTokens ? 1 : 0) + (prev.inputModalities ? 4 : 0) + (prev.reasoning ? 8 : 0)
        : -1
      if (prev && prevScore >= score) continue
      const record = { provider: providerId, modelId, source: 'models.dev' }
      if (contextWindow) record.contextWindow = contextWindow
      if (maxTokens) record.maxTokens = maxTokens
      if (hasImage) record.inputModalities = ['text', 'image']
      // 推理：true 表示目录明确声明支持；efforts 只在目录给了可选项时才写，
      // 没有可选项（只有 toggle）就不写 —— 宿主声明档位必须有确切的 id。
      if (reasoning) record.reasoning = true
      if (reasoningEfforts.length) record.reasoningEfforts = reasoningEfforts
      if (lastUpdated) record.lastUpdated = lastUpdated
      models[key] = record
    }
  }

  // 显式别名（k3 → kimi-k3）：把官方条目原样复制一份、键换成站点写法。
  // 只在目标确实存在时才写，绝不凭别名去猜一条不存在的官方条目；
  // `aliasOf` / `aliasSource` 让 JSON 自己说清这份数字是从哪来的。
  for (const [alias, spec] of Object.entries(MODEL_ALIASES)) {
    const targetKey = normalizeModelName(spec.target)
    const target = models[targetKey]
    if (!target) continue
    const aliasKey = normalizeModelName(alias)
    if (!aliasKey || models[aliasKey]) continue
    models[aliasKey] = { ...target, aliasOf: targetKey, aliasSource: String(spec.source || 'alias') }
  }

  // 键排序后写出，保证逐字可复现
  const ordered = {}
  for (const key of Object.keys(models).sort()) ordered[key] = models[key]
  const out = {
    source: origin,
    sourceUrl: SOURCE_URL,
    digest,
    fetchedAt: globalLastUpdated,
    modelCount: Object.keys(ordered).length,
    models: ordered,
  }
  await writeFile(OUT, JSON.stringify(out, null, 2) + '\n', 'utf8')
  console.log(`已生成 ${OUT}`)
  console.log(`  收录 ${out.modelCount} 个模型；跳过转售商条目 ${rejected.reseller}，无能力字段 ${rejected.noCapability}`)
  console.log(`  digest ${digest}  fetchedAt ${globalLastUpdated || '(空)'}`)
}

main().catch((error) => {
  console.error('生成失败：', error && error.message ? error.message : error)
  process.exit(1)
})
