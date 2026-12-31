/**
 * 「真零元认领」自检：价目表 → 免费供给行 → 进探测队列。
 *
 * 背景：不少中转站的 `/v1/models` 对免费分组返回空列表（codexpert 的
 * `免费模型` 组就是 `{"data":[]}`），所以光靠 Key 同步永远建不出这些供给行；
 * 价目表（广场 / channels）才是唯一能看到「这一组里有哪些模型、哪些原价是 0」
 * 的地方。这个功能把价目表里的真零元模型认领成 0 价供给，顺带把该组里
 * 已经消失的旧免费行标下线，并让探测队列也覆盖它们（忽略名单只管比价页显示，
 * 不该决定探不探）。
 *
 * 用法：node .test/check-free-adoption.mjs
 */
import { cleanupTmp } from './lib/recycle.mjs'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const HOME = await mkdtemp(join(tmpdir(), 'mapi-free-adoption-'))
process.env.MANAGE_API_HOME = HOME

const { emptyDb, writeDb, readDb, mutate } = await import(pathToFileURL(join(ROOT, 'core/store.js')).href)
const inv = await import(pathToFileURL(join(ROOT, 'core/inventory.js')).href)
const free = await import(pathToFileURL(join(ROOT, 'core/free.js')).href)
const policy = await import(pathToFileURL(join(ROOT, 'core/probe-policy.js')).href)

const { isZeroPriceEntry, zeroPriceModelsByGroup, isFreeOffer, splitOffers } = free
const { withFreeTargets } = policy

let failed = 0
function ok(cond, message) {
  if (cond) {
    console.log(`  ✓ ${message}`)
  } else {
    failed += 1
    console.error(`  ✗ ${message}`)
  }
}

try {
  // ---------------------------------------------------------------- 单元
  console.log('[1] isZeroPriceEntry：只认站点自己报的原价 0')
  {
    ok(isZeroPriceEntry({ inPrice: 0, outPrice: 0 }), 'token 计费 0/0 算真零元')
    ok(isZeroPriceEntry({ inPrice: '0', outPrice: '0' }), '字符串 "0" 也算（上游常给字符串）')
    ok(!isZeroPriceEntry({ inPrice: 3, outPrice: 9 }), '3/9 不算（乘 0.001 倍率后是 0.003）')
    ok(!isZeroPriceEntry({ inPrice: 0, outPrice: 9 }), '只入价是 0 不算——出字还收钱')
    ok(!isZeroPriceEntry({ inPrice: 0.000001, outPrice: 0 }), '0.000001 不算，不设容差')
    ok(!isZeroPriceEntry({ inPrice: null, outPrice: 0 }), 'null 当成未报价格，不算 0')
    ok(isZeroPriceEntry({ billingMode: 'per_call', callPrice: 0 }), '按次计费 callPrice=0 算')
    ok(!isZeroPriceEntry({ billingMode: 'per_call', callPrice: 0.01 }), '按次计费 callPrice>0 不算')
    ok(!isZeroPriceEntry({ billingMode: 'image', inPrice: 0, outPrice: 0 }), '非 token/per_call 计费一律不算')
    ok(!isZeroPriceEntry(null), 'null 不炸也不算')
  }

  console.log('[2] zeroPriceModelsByGroup：按分组归拢、去重、跳过不完整的条目')
  {
    const byGroup = [
      { name: 'GLM-5.3-Flash', group: '免费模型', inPrice: 0, outPrice: 0 },
      { name: 'glm-5.3', group: '免费模型', inPrice: 8, outPrice: 28 },
      { name: 'GLM-5.3-Flash', group: '免费模型', inPrice: 0, outPrice: 0 }, // 重复
      { name: 'DeepSeek-V4-Flash-0731', group: '免费模型', inPrice: 0, outPrice: 0 },
      { name: 'Paid-Free', group: 'VIP', inPrice: 0, outPrice: 0 },
      { name: 'No-Group', inPrice: 0, outPrice: 0 },
      { group: '免费模型', inPrice: 0, outPrice: 0 },
    ]
    const map = zeroPriceModelsByGroup(byGroup)
    const freeGroup = map.get('免费模型') || []
    ok(freeGroup.length === 2, `免费模型组只剩 2 个真零元（得到 ${freeGroup.length}）`)
    ok(
      freeGroup.map((m) => m.name).join(',') === 'GLM-5.3-Flash,DeepSeek-V4-Flash-0731',
      `名字与顺序正确（${freeGroup.map((m) => m.name).join(',')}）`,
    )
    ok(map.get('VIP')?.length === 1, '别的分组里的真零元也认')
    ok(!map.has(undefined) && !map.has(''), '缺分组的条目不建组')
  }

  console.log('[3] withFreeTargets：忽略名单只决定比价页显示，不决定探不探')
  {
    const paidVisible = [
      { id: 'o1', modelKey: 'a', inPrice: 1, outPrice: 1 },
      { id: 'o2', modelKey: 'b', inPrice: 2, outPrice: 2 },
    ]
    const all = [
      { id: 'o1', modelKey: 'a', inPrice: 1, outPrice: 1 },
      { id: 'o2', modelKey: 'b', inPrice: 2, outPrice: 2 },
      { id: 'o3', modelKey: 'free-ignored', inPrice: 0, outPrice: 0 }, // 被忽略的免费
      { id: 'o4', modelKey: 'paid-ignored', inPrice: 5, outPrice: 5 }, // 被忽略的付费
    ]
    const merged = withFreeTargets({ paid: paidVisible, all, benchmarks: {} })
    ok(merged.map((o) => o.id).join(',') === 'o1,o2,o3', `付费在前、补上被忽略的免费（${merged.map((o) => o.id).join(',')}）`)
    ok(!merged.some((o) => o.id === 'o4'), '被忽略的付费模型不因这个口子被探')
    ok(new Set(merged.map((o) => o.id)).size === merged.length, '付费里已有的免费不重复')
    ok(withFreeTargets({ paid: [], all: [], benchmarks: {} }).length === 0, '空输入返回空')
    ok(withFreeTargets().length === 0, '不传参数也不炸')
  }

  // ---------------------------------------------------------------- 库操作
  console.log('[4] adoptFreeOffers：认领、复活、纠价、下线')
  {
    const db = emptyDb()
    db.providers.push({ id: 'p1', name: 'codexpert', currency: 'CNY', kind: 'sub2api' })
    db.providers.push({ id: 'p2', name: '别站', currency: 'CNY', kind: 'one-api' })
    db.credentials.push({ id: 'c1', providerId: 'p1', group: '免费模型', label: '免费模型 Key' })
    db.offers.push(
      // 本站原先的免费行：价目表里已经没有这个名字了，该被标下线
      { id: 'o_old', providerId: 'p1', credentialId: 'c1', upstreamName: 'Beam-1.0', modelKey: 'beam-1.0', group: '免费模型', inPrice: null, outPrice: null, ratio: 0.001, pricingMode: 'ratio' },
      // 别站的同名模型：不该被碰
      { id: 'o_other', providerId: 'p2', credentialId: null, upstreamName: 'Beam-1.0', modelKey: 'beam-1.0', group: '免费模型', inPrice: null, outPrice: null, ratio: 0.001, pricingMode: 'ratio' },
      // 付费行：不该被碰
      { id: 'o_paid', providerId: 'p1', credentialId: 'c2', upstreamName: 'deepseek-v4-pro', modelKey: 'deepseek-v4-pro', group: 'DeepSeek', inPrice: 0.9, outPrice: 0.9, ratio: null, pricingMode: 'manual' },
    )
    await writeDb(db)

    const zero = [
      { name: 'GLM-5.3-Flash', inPrice: 0, outPrice: 0 },
      { name: 'MiniMax-M2.7', billingMode: 'per_call', callPrice: 0 },
    ]
    const first = await inv.adoptFreeOffers('p1', {
      credentialId: 'c1',
      group: '免费模型',
      zeroModels: zero,
      listedModels: ['GLM-5.3-Flash', 'MiniMax-M2.7'],
    })
    ok(first.added === 2, `新建 2 条（得到 ${first.added}）`)
    ok(first.delisted === 1, `下线 1 条旧免费行（得到 ${first.delisted}）`)

    let rows = (await readDb()).offers
    const glm = rows.find((o) => o.upstreamName === 'GLM-5.3-Flash' && o.providerId === 'p1')
    const mini = rows.find((o) => o.upstreamName === 'MiniMax-M2.7' && o.providerId === 'p1')
    ok(glm && glm.inPrice === 0 && glm.outPrice === 0, '新建行价格是 0/0')
    ok(glm?.pricingMode === 'manual' && glm?.ratio === null, '按手填 0 价落库（倍率清空，避免被倍率重新算成钱）')
    ok(glm?.priceUnit === 'per_mtok', 'token 计费的模型标 per_mtok')
    ok(mini?.priceUnit === 'per_call', '按次计费的模型标 per_call')
    ok(glm?.credentialId === 'c1' && glm?.group === '免费模型', '挂到该分组的 Key 上，分组名归一化保留')
    ok(rows.find((o) => o.id === 'o_old')?.delistedAt, '价目表里没有的旧免费行被标下线')
    ok(!rows.find((o) => o.id === 'o_paid')?.delistedAt, '付费行没被动')
    ok(!rows.find((o) => o.id === 'o_other')?.delistedAt, '别站的同名行没被动')

    const second = await inv.adoptFreeOffers('p1', {
      credentialId: 'c1',
      group: '免费模型',
      zeroModels: zero,
      listedModels: ['GLM-5.3-Flash', 'MiniMax-M2.7'],
    })
    ok(second.added === 0 && second.repriced === 0, '再同步一次不重复建行、不改价')
    ok((await readDb()).offers.filter((o) => o.providerId === 'p1').length === 4, '同一模型不会建出第二行')

    // 手填价把 0 覆盖了：下一轮同步要纠回 0
    await mutate((live) => {
      const row = live.offers.find((o) => o.upstreamName === 'GLM-5.3-Flash' && o.providerId === 'p1')
      row.inPrice = 8
      row.outPrice = 28
      row.pricingMode = 'manual'
    })
    const third = await inv.adoptFreeOffers('p1', {
      credentialId: 'c1',
      group: '免费模型',
      zeroModels: zero,
      listedModels: ['GLM-5.3-Flash', 'MiniMax-M2.7'],
    })
    const fixed = (await readDb()).offers.find((o) => o.upstreamName === 'GLM-5.3-Flash' && o.providerId === 'p1')
    ok(third.repriced === 1 && fixed.inPrice === 0 && fixed.outPrice === 0, '非 0 价被纠回 0（真零元就该是 0）')

    // 旧行重新出现在价目表里：复活而不是再建一行
    const fourth = await inv.adoptFreeOffers('p1', {
      credentialId: 'c1',
      group: '免费模型',
      zeroModels: [{ name: 'Beam-1.0', inPrice: 0, outPrice: 0 }],
      listedModels: ['GLM-5.3-Flash', 'MiniMax-M2.7', 'Beam-1.0'],
    })
    const revived = (await readDb()).offers.find((o) => o.id === 'o_old')
    ok(fourth.revived === 1 && !revived.delistedAt, '已下线的旧行被复活（不是再建一条）')
    ok(revived.inPrice === 0 && revived.outPrice === 0, '复活时价格一起纠成 0')

    // 价目表没读到：空 listedModels 时不该乱下线
    await mutate((live) => {
      live.offers.push({ id: 'o_unknown', providerId: 'p1', credentialId: 'c1', upstreamName: 'Mystery', modelKey: 'mystery', group: '免费模型', inPrice: 0, outPrice: 0, pricingMode: 'manual' })
    })
    const fifth = await inv.adoptFreeOffers('p1', { credentialId: 'c1', group: '免费模型', zeroModels: [], listedModels: [] })
    ok(fifth.delisted === 0, '价目表为空时下线 0 条（误杀比漏标更难解释）')
    ok(!(await readDb()).offers.find((o) => o.id === 'o_unknown')?.delistedAt, '未知旧行保留在售')
  }

  // ---------------------------------------------------------------- 认领后的可见性
  console.log('[5] 认领后：免费判定与探测队列都要认得出它')
  {
    const db = await readDb()
    const glm = db.offers.find((o) => o.upstreamName === 'GLM-5.3-Flash' && o.providerId === 'p1')
    ok(isFreeOffer(glm, {}), '认领出来的行被判为免费')
    ok(splitOffers([glm], {}).free.length === 1, 'splitOffers 把它归到免费池')

    // 被用户忽略的模型：比价页看不到，但探测要能探到
    db.settings.ignoredModels = ['glm-5.3-flash', 'minimax-m2.7']
    await writeDb(db)
    const visible = inv.routeableOffers(db).map((o) => o.id)
    ok(!visible.includes(glm.id), '忽略名单生效时它不在比价/路由名单里')
    const all = inv.routeableOffers(db, { ignoreModels: false })
    const merged = withFreeTargets({ paid: inv.routeableOffers(db), all, benchmarks: {} })
    ok(merged.some((o) => o.id === glm.id), '探测队列仍然包含它（免费池要的，探测也要）')
  }

  console.log(failed === 0 ? '\n全部通过 ✓' : `\n失败 ${failed} 项 ✗`)
  process.exitCode = failed === 0 ? 0 : 1
} finally {
  await cleanupTmp(HOME)
}