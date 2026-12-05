/**
 * 站点短码（provider.slug）：可读、唯一、可改。
 *
 * 为什么不再用 providerId 后 8 位：`d204c0cf` 看不出是哪家站。短码要人一眼认出来
 *（秋=qiu / 绿萝=lvluo / 北辰=beichen…），与「模型 × 站点」条目 id 的取舍一致。
 *
 * 零依赖：中文没有通用音译库，这里只维护**站点名里实际出现过的字**的音节表；
 * 表里没有的字跳过，结果为空就退回 `site-<providerId 后 6 位>`。短码必须唯一，
 * 撞车时追加 `-2`、`-3`。
 *
 * 单独成文件的原因：`inventory.js` 与 `store.js` 都要用（一个建站、一个迁移），
 * 而 inventory 已经 import store，store 再 import inventory 会成环。
 */

export const SLUG_SYLLABLES = {
  秋: 'qiu', 绿: 'lv', 萝: 'luo', 北: 'bei', 辰: 'chen', 格: 'ge', 子: 'zi', 云: 'yun',
  甲: 'jia', 乙: 'yi', 丙: 'bing', 丁: 'ding', 站: 'site', 好: 'hao', 兔: 'tu',
}

export const SLUG_RE = /^[a-z0-9][a-z0-9-]*$/

/** 从站点名生成短码候选（不含唯一性处理）。 */
export function slugifyProviderName(name) {
  const raw = String(name || '').trim().toLowerCase()
  let out = ''
  for (const ch of raw) {
    if (/[a-z0-9]/.test(ch)) out += ch
    else if (SLUG_SYLLABLES[ch]) out += SLUG_SYLLABLES[ch]
    else if (/[\s_.-]/.test(ch)) out += '-'
  }
  return out.replace(/-+/g, '-').replace(/^-|-$/g, '').slice(0, 24)
}

/** 取/补一个 provider 的短码（不写库；写库见 createProvider 与迁移）。 */
export function providerSlugOf(provider) {
  const existing = String(provider?.slug || '').trim()
  if (SLUG_RE.test(existing)) return existing
  const base = slugifyProviderName(provider?.name)
    || `site-${String(provider?.id || '').replace(/[^A-Za-z0-9]/g, '').slice(-6).toLowerCase()}`
  return SLUG_RE.test(base) ? base : `site-${String(provider?.id || '').replace(/[^A-Za-z0-9]/g, '').slice(-6).toLowerCase()}`
}

/** 幂等：给所有 provider 补齐唯一 slug（迁移与新建共用同一口径）。 */
export function ensureProviderSlugs(providers) {
  const list = Array.isArray(providers) ? providers : []
  const used = new Set()
  for (const p of list) {
    const slug = String(p?.slug || '').trim()
    if (SLUG_RE.test(slug)) used.add(slug)
  }
  for (const p of list) {
    if (!p) continue
    const slug = String(p.slug || '').trim()
    if (SLUG_RE.test(slug)) continue
    const base = providerSlugOf({ ...p, slug: '' })
    let candidate = base
    let n = 2
    while (used.has(candidate)) candidate = `${base}-${n++}`
    p.slug = candidate
    used.add(candidate)
  }
  return list
}