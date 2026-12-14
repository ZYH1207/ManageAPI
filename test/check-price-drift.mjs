/**
 * 标价变更检测（core/pricing/price-drift.js）的口径验证。
 *
 * 现实依据（2026-12-05 审计）：标价读取逻辑没错，但 37/158 的行停在 20~38 天前——
 * 绿萝倍率 0.32→0.30、codexpert 1.2→1.5、rapid 两条单价正好 2 倍（改成谷时价）。
 * 所以这里钉死四件事：
 *   1. 变了要记（倍率变 / 单价变各一条）
 *   2. 没变不许记（否则每轮同步刷噪音）
 *   3. 同一条变更重复同步不许记第二条（幂等）
 *   4. 记录里必须有：站、模型、分组、字段、旧值、新值、时间、来源
 */
import { diffOffer, recordPriceChanges, listPriceChanges, driftedOfferIds, PRICE_FIELDS } from '../core/pricing/price-drift.js'

let fails = 0
const ok = (cond, name, extra) => {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${!cond && extra ? `  ← ${extra}` : ''}`)
  if (!cond) { fails += 1; process.exitCode = 1 }
}

const makeDb = () => ({ providers: [{ id: 'p1', name: '绿萝' }], offers: [], priceChanges: [] })
const offer = { id: 'o1', providerId: 'p1', modelKey: 'gpt-6.1-sol', group: '默认' }

console.log('\n[1] 倍率变化被检出（0.32 → 0.30）')
{
  const db = makeDb()
  const changes = diffOffer({ inPrice: 2, outPrice: 10, ratio: 0.32 }, { inPrice: 2, outPrice: 10, ratio: 0.3 })
  ok(changes.length === 1 && changes[0].field === 'ratio', '只报变化的那个字段', JSON.stringify(changes))
  const r = recordPriceChanges(db, { providerId: 'p1', providerName: '绿萝', offer, changes, source: 'sync' })
  ok(r.written === 1, '写入 1 条记录', JSON.stringify(r))
  const row = db.priceChanges[0]
  ok(row.providerName === '绿萝' && row.modelKey === 'gpt-6.1-sol' && row.group === '默认', '记录带站/模型/分组', JSON.stringify(row))
  ok(row.field === 'ratio' && row.from === 0.32 && row.to === 0.3, '记录带字段与旧值→新值', JSON.stringify([row.field, row.from, row.to]))
  ok(row.source === 'sync' && Boolean(row.at), '记录带来源与时间')
}

console.log('\n[2] 单价变化被检出（9/27 → 4.5/13.5）')
{
  const db = makeDb()
  const changes = diffOffer({ inPrice: 9, outPrice: 27, ratio: null }, { inPrice: 4.5, outPrice: 13.5, ratio: null })
  ok(changes.length === 2 && changes.map((c) => c.field).sort().join(',') === 'inPrice,outPrice', '两个字段各一条', JSON.stringify(changes))
  const r = recordPriceChanges(db, { providerId: 'p1', offer, changes, source: 'sync' })
  ok(r.written === 2, '写入 2 条记录', JSON.stringify(r))
}

console.log('\n[3] 值没变 → 零记录')
{
  const db = makeDb()
  const changes = diffOffer({ inPrice: 2, outPrice: 10, ratio: 0.3 }, { inPrice: 2, outPrice: 10, ratio: 0.3 })
  ok(changes.length === 0, 'diffOffer 返回空（数字按数值比，2 与 "2" 算相等）')
  const r = recordPriceChanges(db, { providerId: 'p1', offer, changes, source: 'sync' })
  ok(r.written === 0 && db.priceChanges.length === 0, '不写库、不产生记录', JSON.stringify(r))
  // 未提供某字段（比如同步只改了倍率）不该被当成「变成 null」
  const partial = diffOffer({ inPrice: 2, outPrice: 10, ratio: 0.32 }, { ratio: 0.3 })
  ok(partial.length === 1 && partial[0].field === 'ratio', '只传了 ratio 时不会误报单价变化', JSON.stringify(partial))
}

console.log('\n[4] 幂等：同一条变更重复同步不产生第二条')
{
  const db = makeDb()
  const changes = diffOffer({ ratio: 0.32 }, { ratio: 0.3 })
  recordPriceChanges(db, { providerId: 'p1', offer, changes, source: 'sync', at: '2026-12-05T10:00:00.000Z' })
  const again = recordPriceChanges(db, { providerId: 'p1', offer, changes, source: 'sync', at: '2026-12-05T11:00:00.000Z' })
  ok(again.written === 0 && again.skipped === 1, '第二次被跳过', JSON.stringify(again))
  ok(db.priceChanges.length === 1, '库里仍只有 1 条', String(db.priceChanges.length))

  // 改回去再改回来 = 两次真实变更，必须记两条
  recordPriceChanges(db, { providerId: 'p1', offer, changes: diffOffer({ ratio: 0.3 }, { ratio: 0.32 }), source: 'sync' })
  recordPriceChanges(db, { providerId: 'p1', offer, changes: diffOffer({ ratio: 0.32 }, { ratio: 0.3 }), source: 'sync' })
  ok(db.priceChanges.length === 3, '来回改两次 → 三条记录（不是「去重成一个」）', String(db.priceChanges.length))
}

console.log('\n[5] 读取：按天数/站点过滤，新的在前')
{
  const db = makeDb()
  recordPriceChanges(db, { providerId: 'p1', offer, changes: [{ field: 'ratio', from: 1, to: 0.9 }], at: '2026-12-05T10:00:00.000Z' })
  recordPriceChanges(db, { providerId: 'p2', offer: { ...offer, id: 'o2', providerId: 'p2' }, changes: [{ field: 'ratio', from: 1, to: 0.8 }], at: '2026-11-01T10:00:00.000Z' })
  const recent = listPriceChanges(db, { days: 7, now: new Date('2026-12-05T12:00:00.000Z') })
  ok(recent.length === 1 && recent[0].providerId === 'p1', '7 天内只有一条', JSON.stringify(recent.map((r) => r.providerId)))
  const all = listPriceChanges(db, { days: 60, now: new Date('2026-12-05T12:00:00.000Z') })
  ok(all.length === 2 && Date.parse(all[0].at) > Date.parse(all[1].at), '60 天两条且新的在前')
  const onlyP2 = listPriceChanges(db, { days: 60, providerId: 'p2', now: new Date('2026-12-05T12:00:00.000Z') })
  ok(onlyP2.length === 1 && onlyP2[0].providerId === 'p2', '按站点过滤')
}

console.log('\n[6] 字段白名单')
{
  ok(PRICE_FIELDS.join(',') === 'inPrice,outPrice,ratio', '只检测三个价格字段（其它字段变了不算改价）', PRICE_FIELDS.join(','))
  const changes = diffOffer({ inPrice: 1, pricingMode: 'manual' }, { inPrice: 1, pricingMode: 'ratio' })
  ok(changes.length === 0, 'pricingMode 变化不产生价格变更记录')
}

console.log('\n[7] 预警名单：价格校准「只校验已有预警的」用这里')
{
  const db = makeDb()
  recordPriceChanges(db, { providerId: 'p1', offer, changes: [{ field: 'ratio', from: 1, to: 0.9 }], at: '2026-12-05T10:00:00.000Z' })
  recordPriceChanges(db, {
    providerId: 'p1',
    offer: { ...offer, id: 'o2' },
    changes: [{ field: 'inPrice', from: 2, to: 1.8 }],
    at: '2026-11-01T10:00:00.000Z',
  })
  const now = new Date('2026-12-05T12:00:00.000Z')
  const ids = driftedOfferIds(db, { days: 7, now })
  ok(ids.size === 1 && ids.has('o1'), '7 天内只有 o1 进入预警名单', JSON.stringify([...ids]))
  const wide = driftedOfferIds(db, { days: 60, now })
  ok(wide.size === 2 && wide.has('o2'), '放宽到 60 天，o1/o2 都在')
  const none = driftedOfferIds({ priceChanges: [] }, { now })
  ok(none.size === 0, '没有调价记录 → 空名单（不静默退化成校验全部）')
}

console.log(`\n${fails === 0 ? '全部通过 ✓' : `失败 ${fails} 项 ✗`}`)
