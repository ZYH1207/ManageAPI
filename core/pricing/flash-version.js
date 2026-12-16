/**
 * DeepSeek V4.1 Flash 的**版本判定**（1214 / 1017 / 0910 / 任意人工版本 / 未标注）。
 *
 * ## 为什么必须分清
 *
 * 官方更新日志（api-docs.deepseek.com/updates）：
 *   - 2026-09-10 发布 DeepSeek-V4.1-Flash（API 名 `deepseek-flash`）
 *   - 2026-10-17 升级为 DeepSeek-V4.1-Flash-1017，API 名与定价不变
 *   - 2026-12-14 升级为 DeepSeek-V4.1-Flash-1214，API 名与定价仍不变
 *
 * 不同代能力不同。用户要求：能确认版本时按版本分组；分不出来标「未标注」；
 * 人工标注后，同一版本自动合并到一起，不同版本才报警。
 *
 * ## 规则
 *
 * 1. 名字含已知日期串（1214 / 1017 / 0910）→ `v1214` / `v1017` / `v0910`
 * 2. 人工标注任意版本：如 `1214` / `v1214` / `0101` → `v1214` / `v0101`
 * 3. **裸名一律 `unknown`**——包括裸名和 `-hc` 这类站点自造命名。
 *    为什么裸名不能默认成最新版：同一个站同时列着裸名 + `-0910` + `-1017`，
 *    说明裸名是站点自己的独立条目，不是「指向最新的别名」。
 * 4. `unknown` 独立一类，只有多个已知版本并存才报 conflict。
 *
 * ## 人工覆盖
 *
 * 判不出来时用户能自己指定：`settings.flashVersionOverrides['<providerId>::<modelKey>::<group>']`
 * = 任意版本号（推荐 4 位月日，如 `1214`）。覆盖优先于自动判定，徽章上加 `*` 表示人工指定；
 * 清掉就回落自动。同一版本的标注会在智能决策页自动合并成一组。
 */

import { canonicalModelKey } from '../model/model-name.js'

export const FLASH_VERSION = Object.freeze({
  v1214: 'v1214',
  v1017: 'v1017',
  v0910: 'v0910',
  unknown: 'unknown',
  conflict: 'conflict',
})

/** 官方已知的 V4.1 Flash 版本；新版本只加这里，不再改散落各处的判断。 */
export const KNOWN_FLASH_VERSIONS = Object.freeze(['1214', '1017', '0910'])
/** 官方最新版（仅用于提示文案，不把裸名自动判成它）。 */
export const LATEST_FLASH_VERSION = '1214'

/** 归一后的名字是否属于 V4.1 Flash 家族（`v4-flash` 不算，它是另一档模型） */
function inFlashFamily(canonical) {
  if (!canonical) return false
  return (
    canonical === 'deepseek-4.1-flash' ||
    canonical.startsWith('deepseek-4.1-flash-') ||
    canonical === 'deepseek-flash'
  )
}

/**
 * 从一段文本里认版本：只认独立的 4 位月日串，如 1214 / 1017 / 0910。
 *
 * 为什么必须卡边界：站点描述里常有「2026-10-17 更新」这类日期，宽松匹配会把
 * 各种数字误当成版本。这里只认前后不是数字的 4 位串；小数、年份里的数字不算。
 */
const VERSION_IN_TEXT = /(?<![\d.])(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])(?!\d)/

export function normalizeFlashVersion(raw) {
  const text = String(raw || '').trim().toLowerCase().replace(/^v/, '')
  if (!text) return null
  if (KNOWN_FLASH_VERSIONS.includes(text)) return `v${text}`
  if (/^(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(text)) return `v${text}`
  return null
}

export function flashVersionFromText(text) {
  const raw = String(text || '')
  if (!raw) return null
  const match = raw.match(VERSION_IN_TEXT)
  return match ? normalizeFlashVersion(match[0]) : null
}

/**
 * 仅凭模型名的判定。
 * @returns {'v1017'|'v0910'|'unknown'|null} null = 不是这个家族，不画徽章
 */
export function flashVersionOf(modelKey) {
  const raw = String(modelKey || '').trim().toLowerCase()
  if (!raw) return null
  const canonical = canonicalModelKey(raw)
  if (!inFlashFamily(canonical)) return null
  const fromName = flashVersionFromText(raw) || flashVersionFromText(canonical)
  if (fromName) return fromName
  // 裸名 / -hc / 其它无日期写法：站点没声明版本，判不出来就是不猜
  return FLASH_VERSION.unknown
}

/** 覆盖表的键：站 × 模型（同一模型在不同站可以是不同版本） */
export function flashOverrideKey(providerId, modelKey, group = '') {
  if (!providerId || !modelKey) return ''
  // 分组也要进键：北辰同一个裸名由 3 个分组提供，两个是 1017、一个是未标注。
  // 只用「站 × 模型」做键，三条供给就只能共用一个状态，必然误导。
  return `${String(providerId)}::${String(modelKey)}::${String(group || '')}`
}

/** 读一条覆盖（没有就 null）；人工标注接受任意合法 4 位月日版本。 */
export function flashOverrideOf(db, providerId, modelKey, group = '') {
  const table = db?.settings?.flashVersionOverrides
  if (!table || typeof table !== 'object') return null
  const raw = table[flashOverrideKey(providerId, modelKey, group)]
  if (raw === null || raw === undefined || raw === '') return null
  return normalizeFlashVersion(raw)
}

/**
 * 单条供给的最终判定：人工覆盖优先，其次看名字。
 * @returns {{version:string, source:'manual'|'auto', name:string}|null}
 */
export function resolveFlashVersion(db, { providerId, modelKey, upstreamName, groupName = '' }) {
  const name = String(upstreamName || modelKey || '')
  const family = flashVersionOf(name) || flashVersionOf(modelKey || '')
  if (!family) return null
  // 1) 人工覆盖最高优先（键到分组：同站同模型不同分组可以是不同版本）
  const manual = flashOverrideOf(db, providerId, modelKey || name, groupName)
  if (manual) return { version: manual, source: 'manual', name }
  const fromGroup = flashVersionFromText(groupName)
  // 2) 模型名自带日期：名字是站点对「这一条是什么模型」最直接的声明
  if (family !== FLASH_VERSION.unknown) {
    return {
      version: family,
      source: 'name',
      name,
      // 名字与分组名给出不同版本时标出来，悬停里写明「以模型名为准」
      nameGroupConflict: fromGroup && fromGroup !== family ? { name: family, group: fromGroup } : null,
    }
  }
  // 3) 分组名（北辰实证：模型名是裸名，版本写在「[GM1]…(1017)」这种分组名里）
  if (fromGroup) return { version: fromGroup, source: 'group', name }
  // 4) 都没有 → 未标注，不猜
  return { version: FLASH_VERSION.unknown, source: 'none', name }
}

/**
 * 行级汇总：先把每条候选判出来，再合。
 *
 * - 全都是同一版本 → 那一个版本（有任何一条是人工指定的就带 manual 标记）
 * - 出现两个及以上不同版本（含 unknown 与已知版本并存）→ `conflict`，页面报警：
 *   这说明这一组里混了不同代，用户要求「绝对不能混」
 * - 一条都没有（不是 flash 家族）→ null，不画徽章
 */
export function summarizeFlashVersion(items = []) {
  const known = items.filter((x) => x && x.version)
  if (known.length === 0) return null
  const kinds = new Set(known.map((x) => x.version))
  const manual = known.some((x) => x.source === 'manual')
  const parts = {}
  for (const x of known) {
    if (!parts[x.version]) parts[x.version] = []
    const label = String(x.site || '') || x.name || ''
    if (label && !parts[x.version].includes(label)) parts[x.version].push(label)
  }
  if (kinds.size === 1) return { version: [...kinds][0], manual, parts: {} }
  // 多个已知版本并存才叫「混了」；同一版本（哪怕来源不同/人工标注）会走上面的单版本分支自动合并。
  // 已知版本 + 未标注只是「部分没写版本」，降一档标 partial，不把日常噪音当事故。
  const dated = new Set([...kinds].filter((k) => k !== FLASH_VERSION.unknown && k !== FLASH_VERSION.conflict))
  if (dated.size > 1) return { version: FLASH_VERSION.conflict, manual, parts }
  return {
    version: [...dated][0],
    manual,
    partial: true,
    unknownCount: (parts[FLASH_VERSION.unknown] || []).length,
    parts,
  }
}
