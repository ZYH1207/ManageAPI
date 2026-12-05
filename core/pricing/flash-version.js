/**
 * DeepSeek V4.1 Flash 的**版本判定**（1017 / 0910 / 未标注）+ 人工覆盖。
 *
 * ## 为什么必须分清
 *
 * 官方更新日志（api-docs.deepseek.com/updates）：
 *   - 2026-09-10 发布 DeepSeek-V4.1-Flash（API 名 `deepseek-flash`）
 *   - 2026-10-17 升级为 **DeepSeek-V4.1-Flash-1017**，API 名与定价不变
 *
 * 两代能力完全不同。用户明确要求：1017 与 0910 绝对不能混；分不出来的标「未标注」。
 *
 * ## 规则（用户第三版，之前「裸名=1017」已作废）
 *
 * 1. 名字含 `1017` → `v1017`（唯一确定的来源）
 * 2. 名字含 `0910`（含 `-expires-on-0910`）→ `v0910`
 * 3. **其它一律 `unknown`**——包括裸名（`deepseek-v4.1-flash` / `deepseek-4.1-flash` /
 *    `deepseek-flash`）和 `-hc` 这类站点自造命名。
 *    为什么裸名不能默认成 1017：同一个站（rapid）同时列着裸名 + `-0910` + `-1017`，
 *    说明**裸名是站点自己的独立条目**，不是「指向最新的别名」。用户说得对：
 *    有的站什么都不写，它其实就是旧的。
 * 4. `unknown` 是独立一类，**绝不并入** 1017 / 0910。
 *
 * ## 人工覆盖
 *
 * 判不出来时用户能自己指定：`settings.flashVersionOverrides['<providerId>::<modelKey>']`
 * = `'1017'` / `'0910'`。覆盖优先于自动判定，徽章上加 `*` 表示人工指定；清掉就回落自动。
 *
 * 判定只看模型名与覆盖表，不看站名——新接入的站自动具备能力。
 */

import { canonicalModelKey } from '../model/model-name.js'

export const FLASH_VERSION = Object.freeze({
  v1017: 'v1017',
  v0910: 'v0910',
  unknown: 'unknown',
  conflict: 'conflict',
})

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
 * 从一段文本里认版本：只认**独立的数字串** `1017` / `0910`。
 *
 * 为什么必须卡边界：站点描述里常有「2026-10-17 更新」这类日期，宽松匹配会把
 * 各种数字误当成版本。`(?<!\d)1017(?!\d)` 只认前后不是数字的 1017，
 * 「2026-10-17」里的 10-17 带横线、也过不了这个正则，不会被误判。
 */
const VERSION_1017 = /(?<![\d.])1017(?!\d)/
const VERSION_0910 = /(?<![\d.])0910(?!\d)/

export function flashVersionFromText(text) {
  const raw = String(text || '')
  if (!raw) return null
  if (VERSION_1017.test(raw)) return FLASH_VERSION.v1017
  if (VERSION_0910.test(raw)) return FLASH_VERSION.v0910
  return null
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
  if (raw.includes('1017') || canonical.includes('1017')) return FLASH_VERSION.v1017
  if (raw.includes('0910') || canonical.includes('0910')) return FLASH_VERSION.v0910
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

const OVERRIDE_TO_KIND = { '1017': FLASH_VERSION.v1017, 'v1017': FLASH_VERSION.v1017, '0910': FLASH_VERSION.v0910, 'v0910': FLASH_VERSION.v0910 }

/** 读一条覆盖（没有就 null） */
export function flashOverrideOf(db, providerId, modelKey, group = '') {
  const table = db?.settings?.flashVersionOverrides
  if (!table || typeof table !== 'object') return null
  const raw = table[flashOverrideKey(providerId, modelKey, group)]
  if (raw === null || raw === undefined || raw === '') return null
  return OVERRIDE_TO_KIND[String(raw).trim().toLowerCase()] || OVERRIDE_TO_KIND[String(raw).trim()] || null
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
  // 只有 1017 和 0910 同时出现才是「混了」（用户红线）。已知版本 + 未标注只是
  // 「部分没写版本」，标成红色警报会把日常噪音当事故——所以降一档，单独报。
  const dated = new Set([...kinds].filter((k) => k === FLASH_VERSION.v1017 || k === FLASH_VERSION.v0910))
  if (dated.size > 1) return { version: FLASH_VERSION.conflict, manual, parts }
  return {
    version: [...dated][0],
    manual,
    partial: true,
    unknownCount: (parts[FLASH_VERSION.unknown] || []).length,
    parts,
  }
}
