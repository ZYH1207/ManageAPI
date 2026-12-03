/**
 * 币种：全库唯一真源。
 *
 * 这里有两个必须分开的概念。此前它们混在 offer.currency 一个字段里（既当
 * 「站点报价的币种」、又当「基准价表的币种」），于是出现「美元价被标成人民币、
 * 比价便宜 6.68 倍」这类错钱问题：
 *
 *   provider.currency      站点钱包／余额的币种 —— 充值、余额展示用（人民币站很常见）
 *   provider.priceCurrency 站点价目表的币种     —— 广场 / channels 报价的口径
 *
 * 价目表到底是美元还是人民币，**不看猜、看证据**（见 inferSiteCurrency）：
 * 中转站标价最常见的形态是「官方价 × 倍率」，供给上又同时存着倍率和手填价，
 * 那么 `手填价 ≈ 基准价 × 倍率` 成立时，两边就是同一个币种；若差一个汇率才成立，
 * 就是另一个币种。一条证据都不成立时保持原样（历史数据里 CNY 与 USD 都有，
 * 静默翻转等于凭一个猜测改掉整站的钱）。
 *
 * 用户单条手改过币种的供给记 currencySource='custom'，自动落价不覆盖。
 */

/** 价目表允许的币种。历史脏值（`RUSD`、空串、小写）一律归一到下面两个之一。 */
export const PRICE_CURRENCIES = ['USD', 'CNY']

/** 判定用：两条价格算「相等」的相对容差（中转站会把 0.15 写成 0.15x） */
const SAME_TOLERANCE = 0.05

/**
 * 任何来源的币种值 → 'USD' | 'CNY'。
 * 空值和脏值都当美元：内部比较口径是「美元 / 每百万 token」，认错方向的代价最小。
 */
export function normalizeCurrency(value) {
  return String(value ?? '').trim().toUpperCase() === 'CNY' ? 'CNY' : 'USD'
}

/**
 * 站点级**显式**声明的价目表币种；没声明返回 null。
 *
 * 返回 null 而不是 'USD' 是有意的：null 表示「还没定」，由 inferSiteCurrency
 * 去数据里找证据，找不到就沿用供给自己的币种（存量数据不动）。
 */
export function declaredPriceCurrency(provider) {
  const raw = String(provider?.priceCurrency ?? '').trim().toUpperCase()
  return raw === 'USD' || raw === 'CNY' ? raw : null
}

/** 基准价条目 → 它的币种（缺字段按美元）。 */
function benchmarkCurrency(entry) {
  return normalizeCurrency(entry?.currency)
}

function closeEnough(a, b, tolerance = SAME_TOLERANCE) {
  if (!Number.isFinite(a) || !Number.isFinite(b) || b <= 0) return false
  return Math.abs(a - b) / b <= tolerance
}

/**
 * 从站点自己的供给数据里推断价目表币种。
 *
 * 证据只有一种，但很硬：供给同时存了「倍率」和「手填价」时，两者与基准价的关系
 * 能反推出数字是用什么币种写的——
 *
 *   手填价 ≈ 基准价 × 倍率          → 与基准价同币种
 *   手填价 ≈ 基准价 × 倍率 ÷ 汇率   → 与基准价相反（美元 ↔ 人民币）
 *
 * 例：基准价 9（元）、倍率 0.15、手填价 1.35 → 9×0.15=1.35 ✓ 人民币；
 *     手填价 0.1875 → 9×0.15÷7.2=0.1875 ✓ 美元。
 *
 * 只看单条价格的数量级是不够的：中转站普遍打 2%–15% 的折，同一串数字既可能是
 * 「人民币打 15%」也可能是「美元打 2%」，两种解释都合理，靠数量级判会瞎猜。
 *
 * @param {object[]} offers 该站点的供给
 * @param {Record<string, object>} benchmarks 基准价表
 * @param {number} fx 人民币/美元汇率
 * @returns {{currency: 'USD'|'CNY'|null, votes: number, total: number, samples: object[]}}
 */
export function inferSiteCurrency(offers, benchmarks = {}, fx = 7.2) {
  const rate = Number.isFinite(Number(fx)) && Number(fx) > 0 ? Number(fx) : 7.2
  const votes = { USD: 0, CNY: 0 }
  const samples = []
  let total = 0
  for (const offer of offers || []) {
    if (offer.priceUnit === 'per_call') continue
    const price = Number(offer.inPrice)
    const ratio = Number(offer.ratio)
    if (!Number.isFinite(price) || price <= 0) continue
    if (!Number.isFinite(ratio) || ratio <= 0) continue
    const key = offer.benchmarkKey || offer.modelKey || offer.upstreamName
    const bench = benchmarks?.[key]
    const benchIn = Number(bench?.in)
    if (!Number.isFinite(benchIn) || benchIn <= 0) continue
    const benchCur = benchmarkCurrency(bench)
    const same = benchIn * ratio
    const flipped = same / rate
    total += 1
    if (closeEnough(price, same)) {
      votes[benchCur] += 1
      samples.push({ key, currency: benchCur, price, expected: same, by: 'same' })
    } else if (closeEnough(price, flipped)) {
      const other = benchCur === 'CNY' ? 'USD' : 'CNY'
      votes[other] += 1
      samples.push({ key, currency: other, price, expected: flipped, by: 'flipped' })
    }
  }
  // 一条证据就定整站的币种太冒险（可能是某条行手工算错了），要两条以上且过半
  const leader = votes.CNY >= votes.USD ? 'CNY' : 'USD'
  const lead = votes[leader]
  const confident = lead >= 2 && lead / Math.max(1, lead + votes[leader === 'CNY' ? 'USD' : 'CNY']) >= 0.6
  return {
    currency: confident ? leader : null,
    votes: lead,
    total,
    samples: samples.slice(0, 5),
  }
}

/**
 * 站点价目表的币种**自动判定**：拿「中转站 = 官方价打几折」这条行业惯例当标尺。
 *
 * 为什么不能只读广场价：广场条目里 `input_price` 只是个数字，**没有任何币种字段**
 * （/api/pricing 404、groups/available 需要 adminToken、settings/public 里没有 currency、
 * 前端是 SPA 空壳连 ¥/$ 都不在 HTML 里）。同一个 0.000001 读成 ¥1 或 $1 差 6.7 倍，
 * 所以必须有一个参照物。
 *
 * 参照物就在同一个模型对象里：`official_pricing.input_price` 是官方**美元**价
 * （DeepSeek 官方 0.15/0.6）。于是：
 *
 *   base 是人民币 → base / fx ≈ official      （人民币读法自洽）
 *   base 是美元   → base     ≈ official      （美元读法自洽）
 *
 * 站点普遍报「官方价 + 折扣」，所以两种读法里通常只有一种能把 base 放回官方价附近；
 * 另一种会被汇率放大/缩小 6~7 倍。**倍率不参与判定**——它是相对 base 的，约掉了。
 *
 * 单条不足以定整站（个别模型可能上游就是特殊价），所以按条投票：
 * 只有误差领先一倍以上才投，其余弃权；有效票 ≥5 且领先 2 倍才算判出来。
 *
 * @param {object[]} models 价目表条目（需带 baseIn / officialIn，单位都是「每百万 token」）
 * @param {{fx?: number}} options fx = 人民币/美元汇率（ensureFx(...).rates.CNY）
 */
export function detectPriceCurrency(models, { fx = 7.2 } = {}) {
  const rate = Number(fx) > 0 ? Number(fx) : 7.2
  const votes = { CNY: 0, USD: 0 }
  const errors = { CNY: [], USD: [] }
  const samples = []
  const seen = new Set()
  let abstain = 0
  let comparable = 0

  for (const model of models || []) {
    const key = String(model?.name ?? model?.modelKey ?? '').trim().toLowerCase()
    const base = Number(model?.baseIn)
    const official = Number(model?.officialIn)
    if (!key || seen.has(key)) continue
    if (!(base > 0) || !(official > 0)) continue
    seen.add(key)
    comparable += 1

    const errCny = Math.abs(base / rate - official) / official
    const errUsd = Math.abs(base - official) / official
    errors.CNY.push(errCny)
    errors.USD.push(errUsd)

    if (errCny * 2 <= errUsd) {
      votes.CNY += 1
      samples.push({ model: key, currency: 'CNY', base, official, errCny, errUsd })
    } else if (errUsd * 2 <= errCny) {
      votes.USD += 1
      samples.push({ model: key, currency: 'USD', base, official, errCny, errUsd })
    } else {
      abstain += 1
    }
  }

  const leader = votes.CNY >= votes.USD ? 'CNY' : 'USD'
  const other = leader === 'CNY' ? 'USD' : 'CNY'
  const confident = votes[leader] >= 5 && votes[leader] >= 2 * Math.max(1, votes[other])

  return {
    currency: confident ? leader : null,
    confident,
    votes,
    abstain,
    comparable,
    medianError: { CNY: medianOf(errors.CNY), USD: medianOf(errors.USD) },
    samples: samples.slice(0, 6),
    reason: confident
      ? `${votes[leader]}/${comparable} 条模型的报价更接近「官方价（${leader === 'CNY' ? '折成人民币' : '按美元'}）」`
      : comparable === 0
        ? '站点没给官方价（official_pricing），无法用这条证据判定'
        : `证据不足：${votes.CNY} 条指向人民币、${votes.USD} 条指向美元、${abstain} 条弃权`,
  }
}

/**
 * 复核：按已记录的币种重算一次误差，用来发现「站点悄悄换了币种」。
 * 返回中位相对误差（0.02 = 2%）；没有可比样本返回 null。
 */
export function currencyDrift(models, currency, { fx = 7.2 } = {}) {
  const rate = Number(fx) > 0 ? Number(fx) : 7.2
  const errors = []
  const seen = new Set()
  for (const model of models || []) {
    const key = String(model?.name ?? model?.modelKey ?? '').trim().toLowerCase()
    const base = Number(model?.baseIn)
    const official = Number(model?.officialIn)
    if (!key || seen.has(key) || !(base > 0) || !(official > 0)) continue
    seen.add(key)
    const asUsd = normalizeCurrency(currency) === 'CNY' ? base / rate : base
    errors.push(Math.abs(asUsd - official) / official)
  }
  return medianOf(errors)
}

/**
 * 用「站点自己写的分组倍率」反推标价币种——比 official_pricing 更硬的证据。
 *
 * 思路：站点在广场上给每个分组标了 `rate_multiplier`（「0.05 倍率」），
 * 而它给的成交价 = 它自己的原价 × 这个倍率。我们手上还有基准价页的价（人民币）。
 * 如果「成交价」和基准价同一把尺子，那么 成交价 ÷ 基准价 就该等于站点写的倍率；
 * 若数字其实是美元，则要先把成交价 × 汇率 再除，才对得上倍率。
 *
 * 两个假设各投一票，谁命中多谁赢（样本 ≥5 且领先 1.5 倍才算数）。
 * 实测：凌风 deepseek-v4.1-flash 原价 0.30 / 倍率 0.05 / 成交 0.015，基准 2 元（峰）：
 *   ¥ 读法 0.015 ÷ 2 = 0.0075 ✗（站点自己写的是 0.05）
 *   $ 读法 0.015 × 6.68 ÷ 2 = 0.05 ✓  → 这个站报的是美元
 * INAI 同模型 原价 1 / 倍率 0.06 / 谷价 0.06，基准谷价 1 元：
 *   ¥ 读法 0.06 ÷ 1 = 0.06 ✓  → 人民币
 */
export function rateFitCurrency(entries, benchmarks, { fx = 7.2, tol = 0.08 } = {}) {
  const fxRate = Number(fx) > 0 ? Number(fx) : 7.2
  const votes = { CNY: 0, USD: 0 }
  const samples = []
  let total = 0
  for (const entry of entries || []) {
    const rate = Number(entry?.rate)
    const unit = Number(entry?.unit)
    if (!(rate > 0) || !(unit > 0)) continue
    const bench = benchmarks?.[entry?.benchKey] || null
    if (!bench) continue
    const slots = []
    for (const value of [bench.in, bench.offPeakIn]) {
      const n = Number(value)
      if (n > 0) slots.push(normalizeCurrency(bench.currency) === 'USD' ? n * fxRate : n)
    }
    if (!slots.length) continue
    total += 1
    const fits = (price) => slots.some((slot) => Math.abs(price / slot - rate) / rate <= tol)
    const cnyOk = fits(unit)
    const usdOk = fits(unit * fxRate)
    if (cnyOk) votes.CNY += 1
    if (usdOk) votes.USD += 1
    if (samples.length < 4 && cnyOk !== usdOk) {
      samples.push({ model: entry.name, unit, rate, currency: cnyOk ? 'CNY' : 'USD' })
    }
  }
  const leader = votes.USD > votes.CNY ? 'USD' : votes.CNY > votes.USD ? 'CNY' : null
  const rival = leader === 'USD' ? votes.CNY : votes.USD
  const confident = Boolean(leader) && votes[leader] >= 5 && votes[leader] >= 1.5 * Math.max(1, rival)
  return {
    currency: confident ? leader : null,
    confident,
    votes,
    total,
    samples,
    reason: confident
      ? `${total} 条「成交价 ÷ 基准价」里 ${votes[leader]} 条等于站点写的倍率，按 ${leader} 读才对得上`
      : `倍率对不上（¥ ${votes.CNY} 条 / $ ${votes.USD} 条），判不了`,
  }
}

/**
 * 定一个站点的「标价币种」——也就是它广场上那些数字到底是什么钱。
 *
 * 优先级（硬的在前）：
 *   1. `priceCurrencySource === 'manual'`  → 用户手动指定，永不覆盖；
 *   2. 站点自己在设置里声明了币种        → 用声明的；
 *   3. 「成交价 ÷ 基准价 == 站点写的倍率」→ 用这个（rateFit，最硬的实证）；
 *   4. official_pricing 统计判定有把握   → 用统计结论（旁证，退化时不可靠）；
 *   5. 统计判不出来但页面印了符号        → 用页面符号兜底（比留空强，至少显示不乱）；
 *   6. 都没有                            → 保留原值（不动存量数据）。
 *
 * 返回 `{ currency, source, reason, changed }`。`changed=false` 表示该站不用动。
 */
export function decidePriceCurrency({
  statistical = null,
  declared = null,
  pageLabel = null,
  current = null,
  source = null,
  unitPrice = null,
  rateFit = null,
} = {}) {
  const now = normalizeCurrency(current)
  const pinned = source === 'manual' || source === 'custom'
  if (pinned && now) {
    return { currency: now, source, reason: '用户手动设过币种，自动判定不覆盖', changed: false }
  }
  if (declared) {
    return { currency: declared, source: 'declared', reason: `站点声明 ${declared}`, changed: declared !== now }
  }
  // 最硬的实证：站点自己写的「0.05 倍率」只在某一种读法下才和它的成交价÷基准价对得上。
  // 凌风就是这么判出 USD 的（¥ 读法差 6.7 倍，$ 读法正好等于 0.05）。
  if (rateFit?.currency) {
    return {
      currency: rateFit.currency,
      source: 'rate-fit',
      reason: rateFit.reason || '成交价 ÷ 基准价 = 站点写的倍率',
      changed: rateFit.currency !== now,
    }
  }
  // 充值比例是最硬的成本证据：unitPrice = 「1 美元额度值多少人民币」。
  //   = 1     → 充 1 元得 1 美元额度，页面上的数字就是你付的人民币（中国站普遍这样，
  //             哪怕表头印的是 $）——这一点用户 2026-12-03 亲自确认过（X-AI）。
  //   ≈ 市场汇率 → 它真的按美元收钱，页面数字是美元。
  // 官方价比例（official_pricing）在这些站上是退化的：站点把「官方价」也印成同一套
  // 人民币数字，base 与 official 数字相等，统计法会一律判 USD（FluxToken/ZnbCode/凌风
  // 都已实测反例）。所以它只当旁证记录，不参与定币种。
  const unit = Number(unitPrice)
  if (Number.isFinite(unit) && unit > 0) {
    if (unit <= 1.5) {
      return {
        currency: 'CNY',
        source: 'quota',
        reason: `充值比例 ${unit}（1 美元额度≈${unit} 元），页面数字即人民币`,
        changed: 'CNY' !== now,
      }
    }
    if (unit >= 2) {
      return {
        currency: 'USD',
        source: 'quota',
        reason: `充值比例 ${unit}（真的按美元收钱），页面数字是美元`,
        changed: 'USD' !== now,
      }
    }
  }
  if (pageLabel) {
    return {
      currency: normalizeCurrency(pageLabel),
      source: 'page',
      reason: '没有充值比例，按价格页上的货币符号兜底',
      changed: normalizeCurrency(pageLabel) !== now,
    }
  }
  return { currency: now || null, source: now ? 'kept' : null, reason: '没有可用证据，保留原值', changed: false }
}

function medianOf(values) {
  const list = (values || []).filter((v) => Number.isFinite(v)).sort((a, b) => a - b)
  if (!list.length) return null
  const mid = Math.floor(list.length / 2)
  const raw = list.length % 2 ? list[mid] : (list[mid - 1] + list[mid]) / 2
  return Math.round(raw * 10000) / 10000
}
/**
 * 一条供给的 inPrice/outPrice 该按什么币种解释。
 *
 * 单条手改过（currencySource='custom'）用它自己的；站点声明过就用站点的；
 * 否则用这条供给自己记的币种（存量数据保持原样，不静默翻转）。
 * **所有写入口都应该用这个函数**，别再各处 `=== 'USD' ? 'USD' : 'CNY'`
 * 各写一套默认值——写入口的默认值和读入口的默认值一旦不一致，就会把价格
 * 按错币种落库。
 */
export function currencyOf(offer, provider) {
  if (offer?.currencySource === 'custom') return normalizeCurrency(offer.currency)
  return declaredPriceCurrency(provider) || normalizeCurrency(offer?.currency)
}
