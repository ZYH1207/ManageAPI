/**
 * 账单 `api_key_id` 白名单：判断「这条消费是不是我们自己的客户端产生的」。
 *
 * ## 为什么要这么费劲
 *
 * 同一个站点账号下面常常还挂着别的客户端（真实案例：pojia 站点 839 次 vs 我们 337 条）。
 * 不按 key 过滤，别人的消费会被算进我们的单价里，价格直接算错。
 *
 * ## 旧实现为什么把数据全堵死了
 *
 * 旧逻辑只在「首次同步」时学习一次 `usageKeyIds`，之后一旦账单里出现**不在名单里**的 id，
 * 就判定「白名单与账单 api_key_id 对不上」，于是**不写这一天、也不学习**。
 * rapid 就是这样：新建的 Key id 是 28225，而名单停在 25917~26436，两边永远对不上 →
 * 自锁，账单从此不再更新（12-06 之后全空）。
 *
 * ## 现在三层（优先级从高到低）
 *
 * 1. **按尾号对齐（每轮刷新）**：令牌列表里每个 token 都带自己的 key，尾号能对上我们
 *    已知 Key 的，就把它的 id 收进集合。新 Key 自动进集合，不需要人工点。
 * 2. **缓存兜底**：令牌列表读不到（401/超时）→ 用上次成功的集合，标 `fromCache: true`。
 * 3. **完全对不上**：**照常写**，但那一天标 `keyFilter: 'none'`，并把这些天记进
 *    `unfilteredDays` —— 数据缺口比口径不精确更糟，界面要能提示「这几天可能含别的客户端」。
 *
 * 未知 id 不静默丢：收进 `unknownIds`，下次它出现在令牌列表里且尾号属于我们就自动吸收。
 *
 * ## 认领（adoptedKeyTails）
 *
 * 有些 Key 确实是我们的，但我们没有它的明文（换过 Key、只在站点后台建过），所以进不了
 * `credentials`。这时用「认领」把它登记成自己的：`provider.adoptedKeyTails` 里的尾号与
 * credential 尾号同等对待。**绝不伪造一条 credential**——那会让界面显示一把不存在的 Key，
 * 也会让「Key 数量」这类统计说谎。
 *
 * ## 账单 `api_key.id` 与令牌列表 id 不同源
 *
 * 实测 rapid 账单 `api_key_id=28225`，而 `/tokens` 列表是 25917~26436，跨表匹配永远对不上。
 * 这套 id 口径已废弃，代码里只保留 `usageKeyIds` 当兜底缓存，不要再拿它做一级判据。
 *
 * ## 归属只有两态：`ours` / `unassigned`
 *
 * **匹配不上不等于「别人的」**——站点可能把 key 脱敏、我们可能换了 Key、尾号格式也可能不同。
 * 所以判不出来时一律记「未归属」，并且**照样写入**；推断成外部客户端会把自家流量整天滤掉。
 */

/** 尾号：只取末尾 4 位（站点列表与我们的 credential 都可能只留下这些） */
export function tailOf(value) {
  const text = String(value == null ? '' : value).trim()
  if (text.length < 4) return ''
  return text.slice(-4)
}

/** 我们自己的 Key 尾号集合（来自 credentials / 已存尾号） */
export function ownTails(input) {
  const out = new Set()
  for (const item of Array.isArray(input) ? input : []) {
    const tail = typeof item === 'string' ? tailOf(item) : tailOf(item && (item.tail || item.key || item.secret))
    if (tail) out.add(tail)
  }
  return out
}

/**
 * 令牌列表 → 属于我们的 api_key_id 集合。
 *
 * 站点令牌项的形状：`{ id, name, key }`（key 可能被站点脱敏，那就只能靠名字/尾号）。
 * 匹配规则保守：**只认尾号**，不猜名字（名字是用户随手起的，重名很常见）。
 */
export function matchOwnTokenIds(tokenItems, tails) {
  const ids = new Set()
  const unmatched = []
  for (const item of Array.isArray(tokenItems) ? tokenItems : []) {
    if (!item) continue
    const id = item.id ?? item.token_id
    if (id === undefined || id === null) continue
    const tail = tailOf(item.key || item.api_key || item.secret)
    if (tail && tails.has(tail)) ids.add(String(id))
    else unmatched.push({ id: String(id), name: String(item.name || '') })
  }
  return { ids, unmatched }
}

/**
 * 决定这一轮用哪个白名单。
 *
 * @param {{tokenIds?: Set<string>|null, tokenError?: string, cachedIds?: string[]}} options
 * @returns {{ids: Set<string>, source: 'fresh'|'cache'|'none', error: string}}
 */
export function resolveKeyFilter(options = {}) {
  const opts = options || {}
  const fresh = opts.tokenIds instanceof Set ? opts.tokenIds : null
  if (fresh && fresh.size > 0) return { ids: fresh, source: 'fresh', error: '' }
  const cached = Array.isArray(opts.cachedIds) ? opts.cachedIds.map(String).filter(Boolean) : []
  if (cached.length > 0) return { ids: new Set(cached), source: 'cache', error: String(opts.tokenError || '') }
  return { ids: new Set(), source: 'none', error: String(opts.tokenError || '') }
}

/**
 * 归属判定（一级，正路）：账单明细自带 `api_key` 嵌套对象，里面有 `key`（完整 sk-…）、
 * `name`、`id`。拿 `key` 的尾号和我们自己 credential 解密后的尾号比，就能判断这笔是不是我们的。
 *
 * 为什么不用 `api_key_id` 跟令牌列表的 id 比：实测两者**不是同一套编号**
 * （rapid 账单 api_key_id=28225，令牌列表却是 25917~26436），跨表比必然对不上。
 * 这套编号口径已废弃，只保留在下面的兜底里。
 *
 * @param {object} item 账单明细
 * @param {{tails?: Set<string>|string[], prefix?: string}} options
 * @returns {{known: boolean, own: boolean, label: string, tail: string, name: string, id: string}}
 */
export function ownershipOf(item, options = {}) {
  const opts = options || {}
  const base = opts.tails instanceof Set ? opts.tails : new Set((Array.isArray(opts.tails) ? opts.tails : []).map(String))
  // 已认领的尾号与 credential 尾号同等对待（认领不伪造 credential，我们手里没有明文）
  const adopted = opts.adopted instanceof Set ? opts.adopted : new Set((Array.isArray(opts.adopted) ? opts.adopted : []).map(String))
  const tails = adopted.size === 0 ? base : new Set([...base, ...adopted])
  const apiKey = item && item.api_key && typeof item.api_key === 'object' ? item.api_key : null
  const name = String((apiKey && apiKey.name) || '')
  const id = apiKey && apiKey.id !== undefined && apiKey.id !== null ? String(apiKey.id) : ''
  if (!apiKey) {
    // 老站点没有嵌套对象：判不了归属 → 未归属（**不是外部**）
    return { known: false, own: false, label: '未归属', tail: '', name, id }
  }
  const tail = tailOf(apiKey.key || item.api_key_tail || '')
  if (!tail) return { known: false, own: false, label: '未归属', tail: '', name, id }
  const own = tails.size > 0 && tails.has(tail)
  const display = name || `尾号${tail}`
  // 两态：能证明是我们的 → 我们的；其余一律「未归属」，**绝不推断成外部客户端**。
  // 「外部」只有在拿得出证据（能对上我们明确记录过的其它客户端）时才允许出现，这里没有那条证据链。
  return {
    known: true,
    own,
    label: own ? `我们的:${display}` : `未归属:${display}`,
    tail,
    name,
    id,
  }
}

/**
 * 按白名单切分账单明细。
 *
 * 三条硬规则：
 *   - 明细没有 `api_key_id`（老版本站点）→ **照收**，否则整站一条都进不来；
 *   - id 在白名单里 → 收；
 *   - id 不在 → 记进 unknown（带次数），**不进结果**（除非白名单为空 = 不过滤）。
 *
 * @returns {{accepted: Array, unknown: Map<string, {count:number}>, filtered: number}}
 */
export function splitByKeyFilter(items, ids, options = {}) {
  const list = Array.isArray(ids) ? ids : ids instanceof Set ? [...ids] : []
  const allow = new Set(list.map(String))
  const accepted = []
  const unknown = new Map()
  let filtered = 0
  // 一级：明细自带 api_key 对象时，先按尾号判归属（不依赖跨表 id）
  const tails = options && (options.tails instanceof Set || Array.isArray(options.tails)) ? options.tails : null
  if (tails) {
    for (const item of Array.isArray(items) ? items : []) {
      if (!item) continue
      const owner = ownershipOf(item, { tails })
      if (!owner.known) {
        accepted.push(item)
        continue
      }
      // 两态下**不过滤**：判不出归属照样收，只是打标签。
      // 唯一会「少收」的情况是有证据证明它不属于我们——这里没有那条证据链。
      accepted.push(item)
      if (!owner.own) {
        const key = owner.tail || owner.id || 'unknown'
        unknown.set(key, { count: (unknown.get(key)?.count || 0) + 1 })
      }
    }
    return { accepted, unknown, filtered }
  }
  for (const item of Array.isArray(items) ? items : []) {
    if (!item) continue
    const raw = item.api_key_id
    if (raw === undefined || raw === null || raw === '') {
      accepted.push(item)
      continue
    }
    if (allow.size === 0) {
      // 白名单为空 = 不过滤（与改造前一致）：照收，但把 id 记下来供下次吸收
      accepted.push(item)
      const key = String(raw)
      unknown.set(key, { count: (unknown.get(key)?.count || 0) + 1 })
      continue
    }
    const key = String(raw)
    if (allow.has(key)) accepted.push(item)
    else {
      filtered += 1
      unknown.set(key, { count: (unknown.get(key)?.count || 0) + 1 })
    }
  }
  return { accepted, unknown, filtered }
}

/**
 * 合并「未知 id」记录：只增不减，保留首次出现时间与累计次数。
 * 下次这个 id 若进了白名单，由调用方把它从这里移除。
 */
export function mergeUnknownIds(previous, found, at = new Date().toISOString()) {
  const out = {}
  for (const [id, row] of Object.entries(previous && typeof previous === 'object' ? previous : {})) {
    out[id] = {
      firstAt: String(row && row.firstAt ? row.firstAt : at),
      count: Number(row && row.count) || 0,
    }
  }
  for (const [id, row] of found instanceof Map ? found.entries() : []) {
    const hit = out[id]
    out[id] = {
      firstAt: hit ? hit.firstAt : at,
      count: (hit ? hit.count : 0) + (Number(row && row.count) || 0),
    }
  }
  return out
}

/** 白名单吸收后，把已对齐的 id 从 unknown 里摘掉（不留噪声） */
export function pruneUnknownIds(previous, allowIds) {
  const allow = new Set([...(allowIds instanceof Set ? allowIds : Array.isArray(allowIds) ? allowIds : [])].map(String))
  const out = {}
  for (const [id, row] of Object.entries(previous && typeof previous === 'object' ? previous : {})) {
    if (allow.has(id)) continue
    out[id] = row
  }
  return out
}

/**
 * 连续多少轮「对不上」要报警。
 *
 * 为什么要有这条：旧实现只在 warn 日志里躺尸，用户完全不知道账单已经三天没更新。
 * 连续 3 轮说明站点很可能新建了 Key（或令牌列表权限变了），必须推到界面上。
 */
export const KEY_FILTER_ALERT_ROUNDS = 3

/**
 * @param {number} rounds 连续对不上的轮数
 * @param {string[]} unknownIds 这些轮里见到的、不属于我们的 id
 * @returns {string} 空串 = 不用报警
 */
export function keyFilterAlert(rounds, unknownIds = []) {
  if (!Number.isFinite(rounds) || rounds < KEY_FILTER_ALERT_ROUNDS) return ''
  const sample = (Array.isArray(unknownIds) ? unknownIds : []).slice(0, 3)
  return `已连续 ${rounds} 轮因白名单对不上而跳过${sample.length ? `（未知 Key id：${sample.join('、')}）` : ''}，请检查站点是否新建了 Key`
}
