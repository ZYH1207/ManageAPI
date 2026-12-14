/**
 * 账单实测价（core/ledger/billed-price.js）的口径验证。
 *
 * 这一层要回答的是「站点实际收了我们多少钱」，所以测试盯的是四件容易做错的事：
 *   1. 折扣**按模型**算，不是按站（rapid 同一天两个模型 0.08 vs 0.80，差 10 倍）
 *   2. 单价按 token 加权，且分母是**分项自己的 token**（输入/输出/缓存数量级差很远）
 *   3. 别名归并（`deepseek-4.1-flash` / `deepseek-v4.1-flash` / `…-1017` 是同一个模型）
 *   4. 防污染：不属于我们的 `api_key_id` 不许混进来（真实案例：pojia 有 502 次外部调用）
 */
import {
  buildBilledIndex,
  billedFor,
  learnUsageKeyIds,
  filterByUsageKeys,
  dayKeyOf,
} from '../core/ledger/billed-price.js'
import { applyLedgerDay } from '../core/ledger/site-ledger.js'
import { ownUsageKeyIdsFromTokens } from '../core/model/providers.js'

let fails = 0
const ok = (cond, name, extra) => {
  console.log(`  ${cond ? '✓' : '✗'} ${name}${!cond && extra ? `  ← ${extra}` : ''}`)
  if (!cond) { fails += 1; process.exitCode = 1 }
}

const NOW = new Date('2026-12-05T10:00:00+08:00')
const day = (offset) => {
  const d = new Date(NOW)
  d.setDate(d.getDate() - offset)
  return dayKeyOf(d)
}

/** 造一条聚合后的账单行（字段口径与 site-ledger.aggregateLedgerItems 的输出一致） */
function ledgerRow({ model, baseIn, baseOut, baseCacheRead, rate = 1, tokens = 1e6, requests = 10, group = 'default' }) {
  const eff = (v) => (v === null ? null : Math.round(v * rate * 1e6) / 1e6)
  return {
    model,
    groupId: 1,
    group,
    groupLabel: '默认',
    billUnit: 'token',
    rate,
    requests,
    inputTokens: tokens,
    outputTokens: tokens,
    cacheReadTokens: tokens,
    cacheCreationTokens: 0,
    totalTokens: tokens * 3,
    baseIn, baseOut, baseCacheRead,
    effIn: eff(baseIn), effOut: eff(baseOut), effCacheRead: eff(baseCacheRead),
    totalCost: (baseIn + baseOut + baseCacheRead) * tokens / 1e6,
    actualCost: ((baseIn + baseOut + baseCacheRead) * tokens / 1e6) * rate,
  }
}

console.log('\n[1] pojia 回放：实付单价必须落在 1/4/0.02 与 4.5/13.5/0.18')
{
  // pojia：列表价 = 官方数字 × 0.5，实付 = 官方数字 × 0.05 → rate 0.1
  const db = {
    ledger: {
      p_pojia: {
        [day(0)]: { day: day(0), rows: [
          ledgerRow({ model: 'deepseek-v4.1-flash', baseIn: 10, baseOut: 40, baseCacheRead: 0.2, rate: 0.1 }),
          ledgerRow({ model: 'deepseek-v4-pro', baseIn: 45, baseOut: 135, baseCacheRead: 1.8, rate: 0.1 }),
        ] },
        [day(1)]: { day: day(1), rows: [
          ledgerRow({ model: 'deepseek-v4.1-flash', baseIn: 10, baseOut: 40, baseCacheRead: 0.2, rate: 0.1 }),
        ] },
      },
    },
  }
  const idx = buildBilledIndex(db, { days: 7, now: NOW })
  const flashKey = [...idx.keys()].find((k) => /v4\.1-flash|4\.1-flash/.test(k))
  const proKey = [...idx.keys()].find((k) => /v4-pro|4-pro/.test(k))
  const flash = idx.get(flashKey)
  const pro = idx.get(proKey)
  const near = (a, b) => Math.abs(a - b) / b < 0.01
  ok(flash && near(flash.in, 1.0) && near(flash.out, 4.0) && near(flash.cacheRead, 0.02),
    'v4.1-flash 实付 1.0 / 4.0 / 0.02（误差<1%）', flash && [flash.in, flash.out, flash.cacheRead].join(' / '))
  ok(pro && near(pro.in, 4.5) && near(pro.out, 13.5) && near(pro.cacheRead, 0.18),
    'v4-pro 实付 4.5 / 13.5 / 0.18（误差<1%）', pro && [pro.in, pro.out, pro.cacheRead].join(' / '))
  ok(flash && flash.discount === 0.1, '折扣 = 0.1（实扣 ÷ 折前）', flash && flash.discount)
}

console.log('\n[2] 幂等：同一天采两次，第二次拒绝写、rows 不动')
{
  const db = { ledger: {} }
  const rows = [ledgerRow({ model: 'm1', baseIn: 1, baseOut: 2, baseCacheRead: 0.1 })]
  const first = applyLedgerDay(db, 'p1', day(0), rows)
  const snapshot = JSON.stringify(db.ledger.p1[day(0)].rows)
  const second = applyLedgerDay(db, 'p1', day(0), [ledgerRow({ model: 'm1', baseIn: 9, baseOut: 9, baseCacheRead: 9 })])
  ok(first.written === true, '第一次写入', JSON.stringify(first))
  ok(second.written === false && second.reason === 'exists', '第二次 {written:false, reason:"exists"}', JSON.stringify(second))
  ok(JSON.stringify(db.ledger.p1[day(0)].rows) === snapshot, '第二次没有改 rows（逐字节一致）')
}

console.log('\n[3] 折扣按模型：同站两个模型 0.08 vs 0.80')
{
  const db = {
    ledger: {
      p_rapid: {
        [day(0)]: { day: day(0), rows: [
          ledgerRow({ model: 'deepseek-v4.1-flash', baseIn: 10, baseOut: 40, baseCacheRead: 0.2, rate: 0.08 }),
          ledgerRow({ model: 'deepseek-v4.1-flash-1017-cyber', baseIn: 10, baseOut: 40, baseCacheRead: 0.2, rate: 0.8 }),
        ] },
      },
    },
  }
  const idx = buildBilledIndex(db, { days: 7, now: NOW, aliases: null })
  const plain = idx.get([...idx.keys()].find((k) => k.endsWith('1017-cyber') === false && /flash/.test(k)))
  const cyber = idx.get([...idx.keys()].find((k) => k.endsWith('1017-cyber')))
  ok(plain && Math.abs(plain.discount - 0.08) < 1e-9, '普通 flash 折扣 0.0800', plain && plain.discount)
  ok(cyber && Math.abs(cyber.discount - 0.80) < 1e-9, 'cyber 变体折扣 0.8000', cyber && cyber.discount)
  ok(plain && cyber && plain.discount !== cyber.discount, '两个模型折扣不相等（差 10 倍，不能按站用同一个系数）')
}

console.log('\n[4] 防污染：不属于我们的 api_key_id 不进来')
{
  const items = [
    { api_key_id: 7, model: 'm1', input_tokens: 10 },
    { api_key_id: 8, model: 'm1', input_tokens: 10 },
    { api_key_id: 9, model: 'm1', input_tokens: 10 },
  ]
  const learned = learnUsageKeyIds(items, ['7'])
  ok(learned.length === 3 && learned.includes('7'), '学习时保留旧 id 并追加新 id（只增不删）', JSON.stringify(learned))

  const filtered = filterByUsageKeys(items, ['7'])
  ok(filtered.length === 1 && String(filtered[0].api_key_id) === '7', '白名单外的记录被排除', JSON.stringify(filtered.map((i) => i.api_key_id)))
  ok(filterByUsageKeys(items, []).length === 3, '白名单为空（首轮）不过滤')
  const noKey = filterByUsageKeys([{ model: 'x' }], ['7'])
  ok(noKey.length === 1, '没有 api_key_id 的站（老版本）照收，不被误杀')

  // 首轮防污染：只学「与本 provider credential 关联的令牌 id」
  const allowedOnly = learnUsageKeyIds(items, ['7'], ['7'])
  ok(JSON.stringify(allowedOnly) === '["7"]', '权威名单非空时只留这批（清掉误学的外部 id）', JSON.stringify(allowedOnly))
  const unresolved = learnUsageKeyIds(items, ['7', '8'], null)
  ok(JSON.stringify(unresolved) === '["7","8"]', '认不出自家 key（null）时一条都不学、也不擦旧名单', JSON.stringify(unresolved))
  const emptyAllowed = learnUsageKeyIds(items, ['7'], [])
  ok(JSON.stringify(emptyAllowed) === '["7"]', '认了但一把没匹配（[]）时同样不学不擦', JSON.stringify(emptyAllowed))

  // 从站点令牌列表反查自家属 id
  const tokens = [
    { id: 11, key: 'sk-own-aaaa', name: 'ours' },
    { id: 22, key: 'sk-other-bbbb', name: 'theirs' },
  ]
  const own = ownUsageKeyIdsFromTokens(tokens, [{ secretPlain: 'sk-own-aaaa', tail: 'aaaa' }])
  ok(JSON.stringify(own) === '["11"]', '按明文 Key 精确匹配只得到自家令牌 id', JSON.stringify(own))
  const masked = ownUsageKeyIdsFromTokens([{ id: 33, key: 'CJLw****aaaa' }], [{ tail: 'aaaa' }])
  ok(JSON.stringify(masked) === '["33"]', '掩码令牌列表按尾号匹配也认得出', JSON.stringify(masked)
  )
  const ambiguous = ownUsageKeyIdsFromTokens([
    { id: 1, key: 'CJLw****aaaa' },
    { id: 2, key: 'zzzz****aaaa' },
  ], [{ tail: 'aaaa' }])
  ok(ambiguous.length === 0, '尾号撞车时不猜（返回空 = 不学）', JSON.stringify(ambiguous))

}

console.log('\n[5] 别名归并：三种写法落同一个 identityKey')
{
  const db = {
    ledger: {
      p1: {
        [day(0)]: { day: day(0), rows: [
          ledgerRow({ model: 'deepseek-4.1-flash', baseIn: 10, baseOut: 40, baseCacheRead: 0.2 }),
          ledgerRow({ model: 'deepseek-v4.1-flash', baseIn: 10, baseOut: 40, baseCacheRead: 0.2 }),
          ledgerRow({ model: 'deepseek-v4.1-flash-1017', baseIn: 10, baseOut: 40, baseCacheRead: 0.2 }),
        ] },
      },
    },
  }
  // 无别名时：v4.1 与 4.1 自动归并（同一个身份），带日期尾巴的 -1017 保持独立
  // ——这是刻意的：rapid 实测 -1017-cyber 的折扣与母模型差 10 倍（见 [3]），
  // 一刀切剥掉尾巴会把两个价格完全不同的东西并成一个。要并必须显式配别名。
  const loose = buildBilledIndex(db, { days: 7, now: NOW, aliases: null })
  ok(loose.size === 2, `无别名：v4.1/4.1 归并、-1017 独立（实得 ${loose.size}）`, JSON.stringify([...loose.keys()]))

  const idx = buildBilledIndex(db, {
    days: 7, now: NOW,
    aliases: { 'deepseek-v4.1-flash-1017': 'deepseek-v4.1-flash' },
  })
  ok(idx.size === 1, `配了别名后三种写法合成 1 个条目（实得 ${idx.size}）`, JSON.stringify([...idx.keys()]))
  const offer = { upstreamName: 'deepseek-4.1-flash', providerId: 'p1' }
  const hit = billedFor(idx, offer)
  ok(hit && hit.in !== null && hit.requests === 30, 'billedFor 用另一个写法也能命中', JSON.stringify(hit))
  ok(hit && hit.scope === 'provider' && hit.actualCost > 0, '命中站点切片（按 provider 取）')
  ok(billedFor(idx, { upstreamName: '没这个模型', providerId: 'p1' }) === null, '不认识的模型返回 null（不猜）')
}

console.log('\n[6] 回归防护：不许跨站串味 / 建查同一套别名')
{
  const db = {
    ledger: {
      p_qiu: { [day(0)]: { day: day(0), rows: [ledgerRow({ model: 'deepseek-v4.1-flash', baseIn: 10, baseOut: 40, baseCacheRead: 0.2 })] } },
      p_lvluo: { [day(0)]: { day: day(0), rows: [ledgerRow({ model: 'deepseek-v4.1-flash', baseIn: 20, baseOut: 80, baseCacheRead: 0.4 })] } },
    },
  }
  const idx = buildBilledIndex(db, { days: 7, now: NOW })

  // Bug 1：传了 providerId 但该站没有这个模型的账单 → 必须 null，不能回退全局
  const foreign = billedFor(idx, { upstreamName: 'deepseek-v4.1-flash', providerId: 'p_nowhere' })
  ok(foreign === null, 'providerId 不在索引里时返回 null（不回退全局，避免跨站串味）', JSON.stringify(foreign))

  // 有该站切片时，取的是这个站的价，不是别的站
  const qiu = billedFor(idx, { upstreamName: 'deepseek-v4.1-flash', providerId: 'p_qiu' })
  const lvluo = billedFor(idx, { upstreamName: 'deepseek-v4.1-flash', providerId: 'p_lvluo' })
  ok(qiu && lvluo && qiu.in === 10 && lvluo.in === 20, '两个站各自拿到自己的实付价（10 vs 20）', JSON.stringify([qiu && qiu.in, lvluo && lvluo.in]))
  ok(qiu.scope === 'provider' && lvluo.scope === 'provider', '站点切片标 scope=provider')

  // 不传 providerId 才允许用全局值，且必须标明 scope=global
  const global = billedFor(idx, { upstreamName: 'deepseek-v4.1-flash' })
  ok(global && global.scope === 'global', '不传 providerId 时用全局值并标 scope=global', global && global.scope)

  // Bug 2：建索引用的别名，查表必须也带上（互查都要命中）
  const aliased = buildBilledIndex(db, {
    days: 7, now: NOW,
    aliases: { 'deepseek-v4.1-flash-1017': 'deepseek-v4.1-flash' },
  })
  const viaShort = billedFor(aliased, { upstreamName: 'deepseek-4.1-flash', providerId: 'p_qiu' })
  const viaLong = billedFor(aliased, { upstreamName: 'deepseek-v4.1-flash', providerId: 'p_qiu' })
  const viaDated = billedFor(aliased, { upstreamName: 'deepseek-v4.1-flash-1017', providerId: 'p_qiu' })
  ok(viaShort && viaLong, 'deepseek-4.1-flash 与 deepseek-v4.1-flash 互查都命中', JSON.stringify([!!viaShort, !!viaLong]))
  ok(viaDated !== null, '配了别名后带日期尾巴的写法也命中同一身份', JSON.stringify(viaDated && viaDated.scope))
  ok(typeof aliased.identify === 'function', '索引自带归一化函数（建查同一套，不各写一份）')
}

console.log('\n[8] 分组口径：同一模型在不同分组不能互相串价')
{
  const near = (a, b) => typeof a === 'number' && Math.abs(a - b) / b < 0.01
  const db = {
    ledger: {
      p1: {
        [day(0)]: {
          day: day(0),
          rows: [
            // 同一个模型：A 组 0.5 倍、B 组 0.1 倍，实付 5 vs 1
            ledgerRow({ model: 'gpt-6.1-sol', baseIn: 10, baseOut: 40, baseCacheRead: 0.2, rate: 0.5, group: 'A组' }),
            ledgerRow({ model: 'gpt-6.1-sol', baseIn: 10, baseOut: 40, baseCacheRead: 0.2, rate: 0.1, group: 'B组' }),
          ],
        },
      },
    },
  }
  const idx = buildBilledIndex(db, { days: 7, now: NOW })
  const a = billedFor(idx, { upstreamName: 'gpt-6.1-sol', providerId: 'p1', group: 'A组' }, { groupAware: true })
  const b = billedFor(idx, { upstreamName: 'gpt-6.1-sol', providerId: 'p1', group: 'B组' }, { groupAware: true })
  ok(a && near(a.in, 5) && b && near(b.in, 1), 'A 组 5 / B 组 1（各自倍率）', [a && a.in, b && b.in].join(' / '))
  ok(a && a.requests === 10 && b && b.requests === 10, '每组各自的请求数，不合并')
  const none = billedFor(idx, { upstreamName: 'gpt-6.1-sol', providerId: 'p1', group: 'C组' }, { groupAware: true })
  ok(none === null, '该组没有账单时返回 null，不拿别的组凑')
  const legacy = billedFor(idx, { upstreamName: 'gpt-6.1-sol', providerId: 'p1', group: 'C组' })
  ok(legacy && near(legacy.in, 3), '不传 groupAware 时保持站点模型口径（3）', legacy && legacy.in)
}

console.log(`\n${fails === 0 ? '全部通过 ✓' : `失败 ${fails} 项 ✗`}`)
