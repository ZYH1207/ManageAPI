/**
 * 数据比价页 v2（工作台）自检。
 *
 * 重点不在「加了几个控件」，而在两个历史 bug 不许回来——用户当年就是因为这两件事
 * 把比价页弃掉的：
 *   A. 改完价那一行当场窜位（鼠标还在原处，下一次点击点错行）
 *   B. 视角/筛选的保存逻辑散在多处，切页后不同步，甚至打开是白页
 *
 * 另外钉住本轮新增的六项：就地改价、最便宜徽章+价差、缓存命中率列、
 * 币种/单位行内下拉（只有 USD/RUSD）、未定价供给单独一块、改完不丢焦点。
 *
 * 用法：node test/check-priceboard.mjs
 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const app = await readFile(join(ROOT, 'web/app.js'), 'utf8')
const css = await readFile(join(ROOT, 'web/style.css'), 'utf8')

let failed = 0
const ok = (cond, label, extra) => {
  if (cond) console.log(`  ✓ ${label}`)
  else { failed += 1; console.error(`  ✗ ${label}${extra ? `  ← ${extra}` : ''}`) }
}

/** 从源码里切出一个具名函数的完整函数体（花括号配平） */
const fnSource = (name) => {
  const idx = app.indexOf(`function ${name}`)
  if (idx < 0) return null
  let depth = 0
  let started = false
  for (let i = idx; i < app.length; i += 1) {
    const ch = app[i]
    if (ch === '{') { depth += 1; started = true }
    else if (ch === '}') {
      depth -= 1
      if (started && depth === 0) return app.slice(idx, i + 1)
    }
  }
  return null
}

console.log('[A] 改价后行不许窜位')
{
  const refresh = fnSource('pbRefreshInPlace')
  ok(Boolean(refresh), '有局部刷新函数 pbRefreshInPlace')
  ok(Boolean(refresh) && !/renderPriceBoard\(/.test(refresh), '局部刷新不调用 renderPriceBoard（不重建列表）')
  ok(Boolean(refresh) && !/render\(\)/.test(refresh), '局部刷新不调用整页 render()')
  const start = app.indexOf("if (action === 'pb-edit-price')")
  const end = app.indexOf("if (action === 'pb-currency'")
  const handler = start >= 0 && end > start ? app.slice(start, end) : ''
  ok(handler.includes('pbRefreshInPlace()'), '保存后走局部刷新')
  ok(!/renderPriceBoard\(|render\(\)/.test(handler), '保存路径里没有任何整页重绘')
  ok(/btn\.focus\(\)/.test(handler), '保存后焦点回到同一格（不把人踢出编辑态）')
  ok(/pbFreezeFromDom/.test(handler), '保存前冻结行序')
  ok(/action === 'reorder-price-board'/.test(app), '有显式「重排」动作')
  ok(/pbSortByFrozen/.test(app), '渲染按冻结顺序排（pbSortByFrozen）')
  ok(/pbRankDeltaHtml/.test(app) && /pb-rank-delta/.test(css), '名次变化用 ↑↓ 标记（CSS 里也有）')
}

console.log('[B] 视图状态单一来源 + 坏数据不炸')
{
  ok(/manageapi\.priceboard\.view/.test(app), '持久化只有一个 key（manageapi.priceboard.view）')
  ok(!/manageapi\.priceBoardScope/.test(app), '旧的分散 key 已移除')
  const writers = (app.match(/localStorage\.setItem\(PRICE_BOARD_VIEW_KEY/g) || []).length
  ok(writers === 1, `写入口只有一处（实际 ${writers}）`)
  const sanitize = fnSource('sanitizePriceBoardView')
  ok(Boolean(sanitize), '有 schema 校验函数 sanitizePriceBoardView')
  if (sanitize) {
    // PRICE_BOARD_VIEW_DEFAULTS 是模块级常量，跑函数时一并注入
    const fn = new Function(
      `const PRICE_BOARD_VIEW_DEFAULTS = { scope: 'all', vendors: [], expanded: [] };${sanitize}; return sanitizePriceBoardView`,
    )()
    ok(fn(null).scope === 'all' && fn(null).vendors.length === 0, 'null → 默认值')
    ok(fn('garbage').scope === 'all', '非对象输入 → 默认值')
    ok(fn({ scope: 'nonsense' }).scope === 'all', '非法 scope → 回落 all')
    ok(fn({ vendors: 'x' }).vendors.length === 0, 'vendors 类型不对 → 空集合')
    ok(fn({ vendors: ['openai', 42, null, ''] }).vendors.length === 1, 'vendors 里的非字符串被剔除')
    ok(fn({ expanded: ['a', 'a', 'b'] }).expanded.length === 2, 'expanded 去重')
    ok(fn({ scope: 'routed', vendors: ['openai'] }).scope === 'routed', '合法值原样保留')
  }
  const reader = fnSource('readPriceBoardView')
  ok(Boolean(reader) && /catch/.test(reader), '读取包了 try/catch（坏 JSON 不抛错）')
  ok(/pbPickedVendors\(\)/.test(app), '筛选从视图状态派生（未知厂牌 key 自然不显示，不白页）')
}

console.log('[C] 最便宜徽章唯一 / 价差只有一种表达')
{
  const badge = fnSource('priceBoardLeadBadge')
  ok(Boolean(badge), '有 priceBoardLeadBadge')
  if (badge) {
    const t = (s, v) => (v ? s.replace(/\{(\w+)\}/g, (_, k) => v[k] ?? '') : s)
    const esc = (v) => String(v ?? '')
    const priceText = (v) => `$${Number(v ?? 0).toFixed(3)}`
    const fn = new Function('t', 'esc', 'priceText', `${badge}; return priceBoardLeadBadge`)(t, esc, priceText)
    const second = fn({ comparable: true, leadPct: 23 })
    ok(/比第 2 家便宜 23%/.test(second), '摘要行说清「比第 2 家便宜 X%」')
    ok(!/-23%/.test(second), '不再出现「-X%」这种要反推的表达')
    ok(/与第 2 家同价/.test(fn({ comparable: true, leadPct: 0 })), '与第 2 家同价时明说，不给 0%')
    ok(/只有一家供货/.test(fn({ comparable: false })), '只有一家时不给百分比')
  }
  // 「最便宜」徽章两处：折行态（有可比对象时）与线路表第 1 条；同一行不会出现两个
  ok(/i === 0 \? `<span class="pb-best-badge"/.test(app), '线路表里只有第 1 条线给「最便宜」徽章（唯一）')
  ok(/board\.comparable\s*\n?\s*\? `<span class="pb-best-badge"/.test(app) || /board\.comparable[\s\S]{0,200}pb-best-badge/.test(app), '折行态也能看到「最便宜」徽章（首屏可见）')
  ok((app.match(/pb-best-badge/g) || []).length >= 1, '徽章有独立样式类')
}

console.log('[D] 缓存列：命中率是真列，没有「未实测」字样')
{
  // 只切「缓存列」这段：到证据列函数为止（证据列的「0 样本」是另一件事）
  const start = app.indexOf('const cacheCellHtml')
  const end = app.indexOf('function priceBoardLinesHtml', start)
  const seg = start >= 0 && end > start ? app.slice(start, end) : ''
  ok(/cacheHitRate/.test(seg), '缓存列读实测命中率 cacheHitRate')
  ok(/hit === null \? '—'/.test(seg), '没有账单时显示「—」')
  ok(!/未实测/.test(seg), '缓存列里没有「未实测」三个字')
}

console.log('[E] 币种只有 USD / RUSD（用户：站内没有 CNY）')
{
  const cur = fnSource('pbCurrencySelect')
  ok(Boolean(cur), '有 pbCurrencySelect')
  ok(Boolean(cur) && /value="USD"/.test(cur) && /value="RUSD"/.test(cur), '两个选项 USD / RUSD')
  ok(Boolean(cur) && !/CNY/.test(cur) && !/￥/.test(cur), '选项里没有 CNY / ￥')
  const unit = fnSource('pbUnitSelect')
  ok(Boolean(unit) && /per_token/.test(unit) && /per_1k/.test(unit) && /per_call/.test(unit), '单位下拉：/M /1k /次')
  const tableStart = app.indexOf('function priceBoardLinesHtml')
  const tableEnd = app.indexOf('function priceBoardCompareHtml')
  const table = tableStart >= 0 && tableEnd > tableStart ? app.slice(tableStart, tableEnd) : ''
  ok(!/¥|￥/.test(table), '比价表里没有人民币符号')
}

console.log('[F] 未定价供给单独一块')
{
  const block = fnSource('priceBoardUnpricedHtml')
  ok(Boolean(block), '有 priceBoardUnpricedHtml')
  ok(/pb-unpriced/.test(app) && /pb-unpriced/.test(css), '独立区块（有样式）')
  ok(Boolean(block) && /data-act="pb-edit-price"/.test(block), '未定价行可以直接填价')
  ok(/priceBoardUnpricedHtml\(priceBoardData\)/.test(app), '渲染在比价表里')
}

console.log('[G] 就地改价：价格格可点改，回填的是原始标价')
{
  ok(/data-act="pb-edit-price"/.test(app), '有就地改价入口')
  ok(/pb-price-input/.test(app) && /pb-price-input/.test(css), '点开变输入框（有样式）')
  ok(/data-field="inPrice"/.test(app) && /data-field="outPrice"/.test(app), '输入价与输出价都能改')
  ok(/offerInPrice/.test(app) && /offerOutPrice/.test(app), '输入框回填原始标价（不是换算后的每百万价）')
}

console.log('[H] 缓存命中率：按 cacheRead ÷ (input + cacheRead)，按张计费行不算')
{
  const { buildLedgerIndex } = await import('../core/ledger/ledger-index.js')
  const mkRow = (over) => ({
    model: 'm1', group: 'g1', requests: 10,
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    totalTokens: 4000, actualCost: 1, billUnit: 'token',
    effIn: 1, effOut: 2, effCacheRead: 0.1, baseIn: 2, baseOut: 4, baseCacheRead: 0.2, rate: 0.5,
    ...over,
  })
  const dbOf = (rows) => ({ ledger: { p1: { '2026-12-07': { rows } } } })

  // 一条 input=1000 / cacheRead=3000 → 3000/4000 = 75%（不是 300%）
  const idx1 = buildLedgerIndex(dbOf([mkRow({ inputTokens: 1000, cacheReadTokens: 3000 })]))
  const hit1 = idx1.get('p1|g1|m1')?.cacheHit
  ok(hit1 === 0.75, `3000/(1000+3000) = 75%（实际 ${hit1}）`)
  ok(hit1 !== 3, '不是 300%（旧口径拿 input 当分母会算成这样）')

  // 按张计费的行不进缓存率：混一条 image 行，结果仍是 75%
  const idx2 = buildLedgerIndex(dbOf([
    mkRow({ inputTokens: 1000, cacheReadTokens: 3000 }),
    mkRow({ billUnit: 'image', inputTokens: 0, cacheReadTokens: 0, totalTokens: 1 }),
  ]))
  ok(idx2.get('p1|g1|m1')?.cacheHit === 0.75, '生图行（billUnit=image）不进分子分母')

  // 没有缓存读 → 0%（有输入但没命中，这不是「不知道」）
  const idx3 = buildLedgerIndex(dbOf([mkRow({ inputTokens: 1000, cacheReadTokens: 0 })]))
  ok(idx3.get('p1|g1|m1')?.cacheHit === 0, '有输入但零命中 → 0（真实值）')

  // 完全没样本 → null，界面渲染「—」
  const idx4 = buildLedgerIndex(dbOf([mkRow({ inputTokens: 0, cacheReadTokens: 0, totalTokens: 0 })]))
  ok(idx4.get('p1|g1|m1')?.cacheHit === null, '没有样本 → null')
  const seg2 = app.slice(app.indexOf('const cacheCellHtml'), app.indexOf('function priceBoardLinesHtml'))
  ok(/hit === null \? '—'/.test(seg2), 'null 时界面显示「—」（不是 0%、不是文字占位）')
  ok(/缓存命中率/.test(seg2) || /账单实测/.test(seg2), '列头/提示写清来源是站点账单实测')
}

console.log('[I] 未定价块：默认折叠、排在可比列表之后、原因只说一次')
{
  const block = fnSource('priceBoardUnpricedHtml')
  ok(Boolean(block), '有 priceBoardUnpricedHtml')
  ok(Boolean(block) && !/data-pb-unpriced[^`]*? open>/.test(block), '默认不带 open（折叠）')
  ok(Boolean(block) && /priceBoardViewState\.unpricedOpen === true/.test(block), '展开状态读同一个视图状态')
  // 位置：vendors 之后
  const vendorsAt = app.indexOf('<div class="pb-vendors">')
  const unpricedAt = app.indexOf('${priceBoardUnpricedHtml(priceBoardData)}')
  ok(vendorsAt >= 0 && unpricedAt > vendorsAt, '未定价块渲染在可比列表之后（页面底部）')
  // 「站点没给价」只在标题里出现一次
  const hits = (block.match(/站点没给价/g) || []).length
  ok(hits === 1, `「站点没给价」在块里只出现 1 次（实际 ${hits}）`)
  ok(Boolean(block) && !/pb-unpriced-reason/.test(block), '删掉了「为什么没价」整列')
  // 折叠状态走唯一入口
  const handler = app.slice(app.indexOf("if (action === 'toggle-priceboard-unpriced')"), app.indexOf("if (action === 'reorder-price-board')"))
  ok(/updatePriceBoardView\(\{ unpricedOpen/.test(handler), '折叠切换写 manageapi.priceboard.view')
  ok(!/localStorage\.setItem\([^P]/.test(handler), '没有为这块新开 localStorage key')
  // 坏数据回落：unpricedOpen 非布尔 → false
  const sanitize = fnSource('sanitizePriceBoardView')
  const fn = new Function(
    `const PRICE_BOARD_VIEW_DEFAULTS = { scope: 'all', vendors: [], expanded: [], unpricedOpen: false };${sanitize}; return sanitizePriceBoardView`,
  )()
  ok(fn({ unpricedOpen: 'yes' }).unpricedOpen === false, '坏值（字符串）→ 回落折叠')
  ok(fn({ unpricedOpen: true }).unpricedOpen === true, 'true 保留')
}

console.log('[J] 长列表列头吸顶')
{
  ok(/\.pb-lines-table thead th \{[^}]*position: sticky/.test(css), '线路表列头 sticky')
}

console.log(failed === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
process.exit(failed === 0 ? 0 : 1)
