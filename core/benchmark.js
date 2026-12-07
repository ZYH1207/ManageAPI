/**
 * 基准价表：中转站的「倍率」需要一个参照物才能换算成绝对价格。
 *
 * 两个来源：
 *   1. 从「你信得过的那个站」的实际标价导入（更可信，主路径）
 *   2. 内置官方参考价（`model-prices.js`），解决「不知道官方价」的冷启动问题
 *
 * 内置参考价**不会自动生效**——必须用户主动点「载入参考价」才写入，
 * 而且只补空缺、不覆盖已有条目。宁可空着，也不偷偷给错数。
 *
 * 文件存在 ~/.manage-api/benchmark.json，可手工编辑。
 */
import { join } from 'node:path'
import { readFile, mkdir, stat } from 'node:fs/promises'
import { dataDir } from './store.js'
import { writeJsonAtomic } from './fsx.js'
import { resolveReference } from './model-prices.js'
import { normalizeCurrency } from './currency.js'

function filePath() {
  return join(dataDir(), 'benchmark.json')
}

/**
 * 种子数据：只放价格长期稳定的经典模型，用来让新用户第一眼看到比价效果。
 * 2026 年的新模型一律留空，由用户自行导入——宁可空着，也不给错数。
 */
const SEED = {
  'gpt-4o': { display: 'GPT-4o', in: 2.5, out: 10, currency: 'USD', source: 'seed' },
  'gpt-4o-mini': { display: 'GPT-4o mini', in: 0.15, out: 0.6, currency: 'USD', source: 'seed' },
  'claude-3-5-sonnet': { display: 'Claude 3.5 Sonnet', in: 3, out: 15, currency: 'USD', source: 'seed' },
  'deepseek-chat': { display: 'DeepSeek Chat', in: 0.27, out: 1.1, currency: 'USD', source: 'seed' },
}

/**
 * 基准价表的读缓存：{ key, table }。
 *
 * 为什么要有：网关每个请求都会调 readBenchmarks()（选站算价要用），而之前
 * 每次都是 readFile + JSON.parse。基准价表随同步导入能涨到几百条，热路径上
 * 白白多一次读盘 + 解析。用 mtime + size 判断文件有没有被换过——和我们自己的
 * 写入（writeBenchmarks）以及用户手工编辑 benchmark.json 都能对上；
 * 同进程内的写入另外显式失效一次，避免「同一毫秒内改价、长度还一样」这种
 * mtime+size 看不出来的情况。
 */
let benchCache = { key: null, table: null }

export async function readBenchmarks() {
  const p = filePath()
  try {
    const info = await stat(p)
    const key = `${p}:${info.mtimeMs}:${info.size}`
    if (benchCache.table && benchCache.key === key) return benchCache.table
    const raw = JSON.parse(await readFile(p, 'utf8'))
    // 文件存在但不是对象（手改成数组/字符串）：保持原有行为，回退种子价
    const table = raw && typeof raw === 'object' ? raw : { ...SEED }
    benchCache = { key, table }
    return table
  } catch {
    // 文件不存在（新装）/ 解析失败：保持原有行为——回退内置种子价，不进缓存
    benchCache = { key: null, table: null }
    return { ...SEED }
  }
}

/**
 * 注意：readBenchmarks 返回的是**缓存对象本身**（与 store.readDbCached 同一约定），
 * 调用方只读。要改基准价一律走 mutateBenchmarks / setBenchmark 等写接口，
 * 它们会在写盘前后失效缓存，不会把「没落盘的表」留在内存里。
 */
export async function writeBenchmarks(table) {
  await mkdir(dataDir(), { recursive: true })
  // 写入前先失效：写失败时也不能让旧缓存（或已被 mutate 改过的同一对象）继续当权威
  benchCache = { key: null, table: null }
  await writeJsonAtomic(filePath(), table, 2)
  // 写成功后同样失效：下一次读按新的 mtime+size 重新登记
  benchCache = { key: null, table: null }
  return table
}

// 读-改-写串行化（与 store.mutate / usage.writeChain 同一套思路）：HTTP 天然并发，
// 手动改价与「载入参考价 / 广场导入 / 从站导入」同时到达时，裸的读改写会
// 后写覆盖先写、先完成的修改静默丢失。这里曾是全项目唯一没串行化的存储。
let writeChain = Promise.resolve()

/**
 * 把一次「读-改-写」排进串行队列。mutate 函数拿到当前表、就地修改并返回；
 * 写盘由队列统一完成。返回 mutate 的返回值。导出给 server.js 的
 * import-plaza 等复合路径用，避免任何裸的「读→改→写」绕过队列。
 */
export function mutateBenchmarks(mutate) {
  const job = writeChain.then(async () => {
    const table = await readBenchmarks()
    const result = await mutate(table)
    await writeBenchmarks(table)
    return result
  })
  // 失败不断链：下一个操作照常排队，但错误要冒给调用方
  writeChain = job.catch(() => {})
  return job
}

/** 单条写入/覆盖一个基准价。 */
export function setBenchmark(modelKey, entry) {
  return mutateBenchmarks((table) => {
    const num = (v) => (v === null || v === undefined || v === '' ? null : Number(v))
    table[modelKey] = {
      display: entry.display || modelKey,
      in: num(entry.in),
      out: num(entry.out),
      // 峰谷：留空表示该模型没有分时段定价
      offPeakIn: num(entry.offPeakIn),
      offPeakOut: num(entry.offPeakOut),
      currency: normalizeCurrency(entry.currency),
      source: entry.source || 'manual',
      updatedAt: new Date().toISOString(),
    }
    return table[modelKey]
  })
}

export function deleteBenchmark(modelKey) {
  return mutateBenchmarks((table) => {
    delete table[modelKey]
    return { deleted: modelKey }
  })
}

/**
 * 把内置参考价里能匹配上的模型写入基准价表。
 * 只补缺失的，不覆盖已有条目——用户手填或从站导入的更可信。
 */
export function seedReferenceBenchmarks(modelKeys) {
  return mutateBenchmarks((table) => {
    const added = []
    const skipped = []
    const backfilled = []
    for (const key of modelKeys) {
      if (!key) continue
      const existing = table[key]
      // 用户手填或从站导入的，绝不覆盖；只刷新之前由参考价写入的条目
      if (existing && !String(existing.source || '').startsWith('reference:')) {
        // 例外：峰价绝不动，但如果这一条还缺谷价，而参考价知道谷价，就把谷价
        // 补上——谷价只用于展示和「现在是不是谷段」的标注，改它不会动峰价，
        // 却能立刻让手填行/站点行算出谷价（此前一律 null，比价页看不出峰谷）。
        const refOff = resolveReference(key)
        const needIn = existing.offPeakIn === null || existing.offPeakIn === undefined
        const needOut = existing.offPeakOut === null || existing.offPeakOut === undefined
        if (refOff && (refOff.offPeakIn ?? null) !== null && (needIn || needOut)) {
          table[key] = {
            ...existing,
            offPeakIn: needIn ? refOff.offPeakIn : existing.offPeakIn,
            offPeakOut: needOut ? refOff.offPeakOut ?? null : existing.offPeakOut,
          }
          backfilled.push(key)
        } else {
          skipped.push(key)
        }
        continue
      }
      const ref = resolveReference(key)
      if (!ref) {
        skipped.push(key)
        continue
      }
      table[key] = {
        display: key,
        in: ref.in,
        out: ref.out,
        offPeakIn: ref.offPeakIn ?? null,
        offPeakOut: ref.offPeakOut ?? null,
        currency: ref.currency,
        source: `reference:${ref.matchedKey}`,
        updatedAt: new Date().toISOString(),
      }
      added.push({ modelKey: key, matchedKey: ref.matchedKey, in: ref.in, out: ref.out, currency: ref.currency })
    }
    return { added, skipped, backfilled, total: Object.keys(table).length }
  })
}

/**
 * 把某个站已填好的实际价，整体设为基准。
 * 找一个你确信「没虚标」的站，一键导入。
 */
export function importBenchmarksFrom(offers, providerId) {
  return mutateBenchmarks((table) => {
    let imported = 0
    let skipped = 0
    for (const offer of offers) {
      if (offer.providerId !== providerId) continue
      if (offer.pricingMode === 'ratio') continue
      // 基准价必须是「倍率之前」的原价：倍率模式算价是「基准价 × 倍率」，
      // 把已经乘过倍率的实际价存成基准，等于让这条链上的每一行都被打两次折
      // （实测这批条目正好是官方价 × 0.08，价格少算 12.5 倍）。
      // 落价时站点原价记在 siteBaseIn/siteBaseOut，优先用它；没有才退回实际价。
      const baseIn = Number.isFinite(Number(offer.siteBaseIn)) ? Number(offer.siteBaseIn) : offer.inPrice
      const baseOut = Number.isFinite(Number(offer.siteBaseOut)) ? Number(offer.siteBaseOut) : offer.outPrice
      if (baseIn === null && baseOut === null) continue
      // 0 价基准毫无意义：倍率乘上去还是 0，会把整行算成免费
      if (baseIn !== null && Number(baseIn) <= 0 && (baseOut === null || Number(baseOut) <= 0)) {
        skipped += 1
        continue
      }
      const key = offer.modelKey || offer.upstreamName
      table[key] = {
        display: offer.upstreamName,
        in: baseIn === null ? null : Number(baseIn),
        out: baseOut === null ? null : Number(baseOut),
        // 站点的实际价是「站点价目表口径」的钱（offer.currency 由落价时写好），
        // 基准价表照抄这个口径，倍率算出来的价才不会差一个汇率
        currency: normalizeCurrency(offer.currency),
        source: `imported:${providerId}`,
        updatedAt: new Date().toISOString(),
      }
      imported += 1
    }
    return { imported, skipped, total: Object.keys(table).length }
  })
}
