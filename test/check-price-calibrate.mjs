/**
 * 「一键校准（账单实测价）」的判定逻辑验证（core/pricing/price-calibrate.js）。
 *
 * 这页只做展示，所以测试盯的是三件容易做成「看起来对」的事：
 *   1. 阈值判定：全部 <10% 必须说「无需校准」，任一超阈值必须列出来
 *   2. 证据过期：账本停更时 must 标 stale + lastDay，不许静默当现状
 *   3. 站点隔离：只算传进来的那个站，别的站的账单绝不能混进来（跨站串味）
 */
import { buildCalibration, CALIBRATE_THRESHOLD_PCT, STALE_AFTER_DAYS } from '../core/pricing/price-calibrate.js'

let fails = 0
const ok = (cond, name, extra) => {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${!cond && extra ? `  ← ${extra}` : ''}`)
  if (!cond) { fails += 1; process.exitCode = 1 }
}

const NOW = new Date('2026-12-05T10:00:00+08:00')
const dayKey = (offset) => {
  const d = new Date(NOW)
  d.setDate(d.getDate() - offset)
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`
}

/** 造一条已聚合的账单行（字段与 site-ledger.aggregateLedgerItems 输出同形） */
function billedRow({ model, inPrice, outPrice = null, day = dayKey(0), requests = 10, tokens = 1e5 }) {
  return {
    model,
    billUnit: 'token',
    requests,
    inputTokens: tokens,
    outputTokens: tokens,
    cacheReadTokens: 0,
    totalTokens: tokens * 2,
    baseIn: inPrice,
    baseOut: outPrice,
    baseCacheRead: null,
    effIn: inPrice,
    effOut: outPrice,
    effCacheRead: null,
    totalCost: (inPrice * tokens) / 1e6,
    actualCost: (inPrice * tokens) / 1e6,
    day,
  }
}

function makeDb({ providerId = 'p1', offers = [], ledgerDays = {}, paused = false, unitPrice = 1, currency = 'USD' }) {
  return {
    settings: { blendInputWeight: 0.25, fx: { base: 'USD', rates: { CNY: 6.673478 } } },
    benchmarks: {},
    // unitPrice = 「1 个站点记账单位值多少人民币」：轮到比较前必须先换成人民币，
    // 否则差值里混的是汇率，不是差价
    providers: [{ id: providerId, name: '测试站', paused, unitPrice, currency }],
    offers,
    ledger: { [providerId]: ledgerDays },
  }
}

const offer = (id, model, inPrice, outPrice = null) => ({
  id,
  providerId: 'p1',
  modelKey: model,
  upstreamName: model,
  inPrice,
  outPrice,
  currency: 'USD',
  ratio: 1,
  priceUnit: 'per_mtok',
})

console.log(`\n[A] 阈值判定（阈值 ${CALIBRATE_THRESHOLD_PCT}%）`)
{
  // 标价 10 / 实付 9.8 → 差 2%（在阈值内）
  const close = makeDb({
    offers: [offer('o1', 'm-close', 10)],
    ledgerDays: { [dayKey(0)]: { day: dayKey(0), rows: [billedRow({ model: 'm-close', inPrice: 9.8 })] } },
  })
  const c1 = buildCalibration(close, { providerId: 'p1', now: NOW })
  ok(c1.ok === true, '有证据时返回 ok', JSON.stringify(c1.reason))
  ok(c1.needsCalibration === false, '差异 2% → 无需校准', JSON.stringify(c1.offenders))
  ok(c1.models.length === 1 && Math.abs(c1.models[0].inPct - 2) < 0.2, '差异百分比算对了（≈2%）', JSON.stringify(c1.models[0]))

  // 标价 10 / 实付 7.143 → 差 40%（超阈值）
  const far = makeDb({
    offers: [offer('o2', 'm-far', 10)],
    ledgerDays: { [dayKey(0)]: { day: dayKey(0), rows: [billedRow({ model: 'm-far', inPrice: 7.142857 })] } },
  })
  const c2 = buildCalibration(far, { providerId: 'p1', now: NOW })
  ok(c2.needsCalibration === true, '差异 40% → 需要校准')
  ok(c2.offenders.length === 1 && c2.offenders[0].modelKey === 'm-far', '超阈值项被列出来', JSON.stringify(c2.offenders.map((o) => o.modelKey)))

  // 折扣口径：实付 ÷ 标价
  ok(Math.abs(c2.models[0].discount - 0.714) < 0.01, '折扣 = 实付/标价（≈0.714）', c2.models[0].discount)
}

console.log('\n[B] 证据过期必须显式标出')
{
  const stale = makeDb({
    offers: [offer('o1', 'm1', 10)],
    ledgerDays: { [dayKey(8)]: { day: dayKey(8), rows: [billedRow({ model: 'm1', inPrice: 10, day: dayKey(8) })] } },
  })
  const c = buildCalibration(stale, { providerId: 'p1', days: 30, now: NOW })
  ok(c.models.length === 1, '30 天窗口里仍能拿到 8 天前的证据')
  ok(c.stale === true, `最后一天距今 >${STALE_AFTER_DAYS} 天 → stale=true`)
  ok(c.lastDay === dayKey(8), '给出最后一天（前端要显示「证据已过期（最后一天 …）」）', c.lastDay)

  const fresh = makeDb({
    offers: [offer('o1', 'm1', 10)],
    ledgerDays: { [dayKey(1)]: { day: dayKey(1), rows: [billedRow({ model: 'm1', inPrice: 10, day: dayKey(1) })] } },
  })
  ok(buildCalibration(fresh, { providerId: 'p1', now: NOW }).stale === false, '新鲜证据不标 stale')
}

console.log('\n[C] 站点隔离：别的站的账单不许混进来')
{
  const db = makeDb({
    offers: [offer('o1', 'm1', 10)],
    ledgerDays: { [dayKey(0)]: { day: dayKey(0), rows: [billedRow({ model: 'm1', inPrice: 5 })] } },
  })
  // 另一个站有同名模型、价格完全不同
  db.providers.push({ id: 'p2', name: '另一个站', paused: false })
  db.ledger.p2 = { [dayKey(0)]: { day: dayKey(0), rows: [billedRow({ model: 'm1', inPrice: 99 })] } }
  db.offers.push({ ...offer('o2', 'm1', 10), providerId: 'p2' })

  const c1 = buildCalibration(db, { providerId: 'p1', now: NOW })
  const c2 = buildCalibration(db, { providerId: 'p2', now: NOW })
  ok(c1.models.length === 1 && c1.models[0].billedIn === 5, 'p1 用自己的账单（5），不是 p2 的 99', c1.models[0].billedIn)
  ok(c2.models.length === 1 && c2.models[0].billedIn === 99, 'p2 用自己的账单（99）', c2.models[0].billedIn)
}

console.log('\n[D] 边界：没有证据 / 暂停站 / 不存在的站')
{
  const none = buildCalibration(makeDb({ offers: [offer('o1', 'm1', 10)] }), { providerId: 'p1', now: NOW })
  ok(none.ok === false && /没有账单明细/.test(none.reason || ''), '没有账单证据时说清原因，不装成「无需校准」', none.reason)

  const paused = buildCalibration(makeDb({ offers: [offer('o1', 'm1', 10)], paused: true }), { providerId: 'p1', now: NOW })
  ok(paused.ok === false && /暂停/.test(paused.reason || ''), '暂停站拒绝校准并说明', paused.reason)

  const missing = buildCalibration(makeDb({}), { providerId: 'nope', now: NOW })
  ok(missing.ok === false && /没有这个站点/.test(missing.reason || ''), '站点不存在时明确报错', missing.reason)
}

console.log('\n[E] 单位闸门：换算不了就不许给差异')
{
  // ① 单位一致（unitPrice=1，1:1）→ 算差异
  const one = makeDb({
    offers: [offer('o1', 'm1', 10)],
    ledgerDays: { [dayKey(0)]: { day: dayKey(0), rows: [billedRow({ model: 'm1', inPrice: 8 })] } },
    unitPrice: 1,
  })
  const c1 = buildCalibration(one, { providerId: 'p1', now: NOW })
  ok(c1.models[0].listedUnit === 'CNY' && c1.models[0].billedUnit === 'USD', '每行都带 listedUnit / billedUnit', JSON.stringify([c1.models[0].listedUnit, c1.models[0].billedUnit]))
  ok(c1.models[0].rate === 1 && c1.models[0].rateSource === 'provider.unitPrice', '换算入口是 provider.unitPrice', JSON.stringify([c1.models[0].rate, c1.models[0].rateSource]))
  ok(Math.abs(c1.models[0].inPct - 25) < 0.2, '1:1 时差 25%（标价 10 / 实付 8）', c1.models[0].inPct)
  ok(c1.models[0].billedInCny === 8, '同时给出换算后的值（billedInCny）', c1.models[0].billedInCny)

  // ② 有站点汇率（unitPrice=7）：先换算再比
  const rate7 = makeDb({
    offers: [offer('o1', 'm1', 10)],
    ledgerDays: { [dayKey(0)]: { day: dayKey(0), rows: [billedRow({ model: 'm1', inPrice: 2 })] } },
    unitPrice: 7,
  })
  const c2 = buildCalibration(rate7, { providerId: 'p1', now: NOW })
  ok(c2.models[0].billedInCny === 14, '实付 2 × 7 = 14 CNY', c2.models[0].billedInCny)
  ok(Math.abs(c2.models[0].inPct - (-28.6)) < 0.3, '换算后标价 10 vs 14 → -28.6%', c2.models[0].inPct)

  // ③ 没有站点汇率（unitPrice 缺失，且不是 RUSD）→ 一律 null + 原因
  const noRate = makeDb({
    offers: [offer('o1', 'm1', 10)],
    ledgerDays: { [dayKey(0)]: { day: dayKey(0), rows: [billedRow({ model: 'm1', inPrice: 8 })] } },
    unitPrice: null,
    currency: 'USD',
  })
  const c3 = buildCalibration(noRate, { providerId: 'p1', now: NOW })
  const row = c3.models[0]
  ok(row.inPct === null && row.outPct === null && row.discount === null, '单位换算不了 → 差异/折扣全为 null（不给错配的数）', JSON.stringify([row.inPct, row.discount]))
  ok(/无法与人民币标价比较/.test(row.unitReason || ''), '每行给出原因', row.unitReason)
  ok(c3.unitBlocked === true && Boolean(c3.unitReason), '整份报告顶部也标出单位被挡', c3.unitReason)
  ok(row.billedIn === 8, '原始值仍然保留（只是不给百分比）', row.billedIn)
}

console.log(`\n${fails === 0 ? '全部通过 ✓' : `失败 ${fails} 项 ✗`}`)
