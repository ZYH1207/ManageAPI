/**
 * 中英文切换。
 *
 * 设计取舍：词典以**中文原文**为 key，翻译作用在 DOM 文本节点上（精确整串匹配）。
 *
 * 为什么不用「到处 t('key')」：整个界面有 400+ 处文案，散在几十个模板字符串里，
 * 逐处包 t() 改动面太大、也容易漏。改成渲染后统一过一遍文本节点，源码里的中文
 * 保持原样可读，只有英文需要维护。
 *
 * 安全边界：
 *   - 只做**整串精确匹配**，绝不按子串替换——否则「默认分组」这类用户数据会被误伤
 *   - 用户填的分组名、模型名不进词典，所以永远保持原样
 *   - 连续空白先归一化再查表，写回时保留首尾空白
 */

const STORAGE_KEY = 'manageapi.lang'

export const LANGS = ['zh', 'en']

function detectLang() {
  try {
    const saved = localStorage.getItem(STORAGE_KEY)
    if (LANGS.includes(saved)) return saved
  } catch {
    /* 隐私模式下 localStorage 可能不可用 */
  }
  const nav = String(navigator.language || '').toLowerCase()
  return nav.startsWith('zh') ? 'zh' : 'en'
}

let current = detectLang()

export function getLang() {
  return current
}

let onChange = null
export function onLangChange(fn) {
  onChange = fn
}

export function setLang(lang) {
  if (!LANGS.includes(lang) || lang === current) return
  current = lang
  try {
    localStorage.setItem(STORAGE_KEY, lang)
  } catch {
    /* 忽略 */
  }
  document.documentElement.lang = lang === 'en' ? 'en' : 'zh-CN'
  document.documentElement.dataset.lang = lang
  if (onChange) onChange(lang)
}

function fill(template, vars) {
  return template.replace(/\{(\w+)\}/g, (whole, key) =>
    Object.prototype.hasOwnProperty.call(vars, key) ? String(vars[key]) : whole,
  )
}

/** 取一句翻译。没收录就原样返回中文，界面不会崩。 */
export function t(text, vars) {
  const raw = String(text)
  if (current === 'zh') return vars ? fill(raw, vars) : raw
  const key = normalize(raw)
  const hit = EN[key]
  const out = hit === undefined ? raw : hit
  return vars ? fill(out, vars) : out
}

function normalize(s) {
  return String(s).replace(/\s+/g, ' ').trim()
}

/**
 * 记住每个被翻译过的节点原来的样子，切回中文时用它还原。
 *
 * 为什么要记：静态 HTML（侧边栏副标题、弹窗标题这些）翻成英文之后，
 * 没有任何东西会把它们改回中文——它们不像页面视图那样每次渲染都重建。
 *
 * 存 {原串, 译串} 两个值，还原时先比对当前内容是不是当初写进去的译串：
 * 是才还原。否则像 toast 这种复用同一个节点、内容会换的，会被还原成过期文案。
 */
const originalText = new WeakMap() // textNode → { from, to }
const originalAttr = new WeakMap() // element → Map<attr, { from, to }>

/**
 * 把一棵子树里的中文翻成英文。
 *
 * 只处理文本节点和 title / placeholder / aria-label，且只做整串匹配。
 * 重复调用是安全的（英文文本不会再命中词典）。
 */
export function translateDom(root = document.body) {
  if (current === 'zh' || !root) return

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes = []
  while (walker.nextNode()) nodes.push(walker.currentNode)

  for (const node of nodes) {
    const raw = node.nodeValue
    if (!raw) continue
    // 使用说明有中英两份静态块，由 CSS 切换，别在这里动它们
    if (node.parentElement?.closest('[data-lang-block]')) continue
    const key = normalize(raw)
    if (!key) continue
    const hit = EN[key] ?? hitPattern(key)
    if (hit === undefined) continue
    const lead = raw.match(/^\s*/)[0]
    const trail = raw.match(/\s*$/)[0]
    node.nodeValue = lead + hit + trail
    if (!originalText.has(node)) originalText.set(node, { from: raw, to: node.nodeValue })
  }

  for (const el of root.querySelectorAll('[title], [placeholder], [aria-label]')) {
    for (const attr of ['title', 'placeholder', 'aria-label']) {
      const value = el.getAttribute(attr)
      if (!value) continue
      const key = normalize(value)
      const hit = EN[key] ?? hitPattern(key)
      if (hit === undefined) continue
      el.setAttribute(attr, hit)
      let bag = originalAttr.get(el)
      if (!bag) {
        bag = new Map()
        originalAttr.set(el, bag)
      }
      if (!bag.has(attr)) bag.set(attr, { from: value, to: hit })
    }
  }
}

/** 切回中文时调用：把当初翻译过的静态文案还原回去 */
export function restoreDom(root = document.body) {
  if (!root) return

  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
  const nodes = []
  while (walker.nextNode()) nodes.push(walker.currentNode)

  for (const node of nodes) {
    const saved = originalText.get(node)
    if (!saved) continue
    // 内容被换过了（比如 toast 复用了这个节点），就别拿旧文案盖回去
    if (node.nodeValue !== saved.to) {
      originalText.delete(node)
      continue
    }
    node.nodeValue = saved.from
    originalText.delete(node)
  }

  for (const el of root.querySelectorAll('[title], [placeholder], [aria-label]')) {
    const bag = originalAttr.get(el)
    if (!bag) continue
    for (const [attr, saved] of bag) {
      if (el.getAttribute(attr) === saved.to) el.setAttribute(attr, saved.from)
    }
    originalAttr.delete(el)
  }
}

/** 数字 + 量词的组合没法逐条进词典，用正则统一处理 */
const PATTERNS = [
  [/^需要关注（(\d[\d,]*) 个站点）$/, 'Needs attention ($1 sites)'],
  [/^站点 ×([\d.]+)$/, 'site ×$1'],
  [/^截断 (\d+)%$/, 'truncated $1%'],
  [/^指纹 (\d+)%$/, 'fp $1%'],
  [/^计费 (\d+)%$/, 'billing $1%'],
  [/^可用率 (\d+)%$/, 'uptime $1%'],
  [/^(\d[\d,]*) 把 Key$/, '$1 key(s)'],
  [/^分组 · (.+)$/, 'Group · $1'],
  [/^(\d[\d,]*) 个模型$/, '$1 models'],
  [/^(\d[\d,]*) 个已定价$/, '$1 priced'],
  [/^(\d[\d,]*) 个 Key$/, '$1 key(s)'],
  [/^(\d[\d,]*) 个未匹配$/, '$1 unmatched'],
  [/^(\d[\d,]*) 个站点$/, '$1 sites'],
  [/^(\d[\d,]*) 个站$/, '$1 sites'],
  [/^(\d[\d,]*) 条模型供给$/, '$1 supplies'],
  [/^(\d[\d,]*) 条供给可路由$/, '$1 routable supplies'],
  [/^(\d[\d,]*) 条供给$/, '$1 supplies'],
  [/^(\d[\d,]*) 次探测$/, '$1 probes'],
  [/^(\d[\d,]*) 次请求$/, '$1 requests'],
  [/^(\d[\d,]*) 次$/, '$1 runs'],
  [/^(\d[\d,]*) 条$/, '$1'],
  [/^(\d[\d,]*) 个$/, '$1'],
  [/^(\d[\d,]*) \/ (\d[\d,]*) 个模型$/, '$1 / $2 models'],
  [/^(\d[\d,]*) \/ (\d[\d,]*) 条$/, '$1 / $2'],
  [/^(\d[\d,]*) \/ (\d[\d,]*) 成功$/, '$1 / $2 succeeded'],
  [/^(\d[\d,]*) 个站点 · (\d[\d,]*) 条模型供给 · (\d[\d,]*) 次探测$/, '$1 sites · $2 supplies · $3 probes'],
  [/^(\d[\d,]*) 个站 · (\d[\d,]*) 条供给$/, '$1 sites · $2 supplies'],
  [/^(\d[\d,]*) 个模型 · 结果可疑$/, '$1 models · suspicious'],
  [/^(\d[\d,]*) 分钟前$/, '$1 min ago'],
  [/^(\d[\d,]*) 小时前$/, '$1 h ago'],
  [/^(\d[\d,]*) 天前$/, '$1 d ago'],
  [/^(\d[\d,]*) 分钟$/, '$1 min'],
  [/^(\d[\d,]*) 小时$/, '$1 h'],
  [/^(\d[\d,]*) 天$/, '$1 days'],
  [/^缓存 ([\d.]+)%$/, 'cache $1%'],
  [/^价差 ([\d.]+)%$/, 'spread $1%'],
  [/^可用 ([\d.]+)% · 质量 ([\d.]+) · ([\d,]+)ms · ([\d,]+) 次$/, 'avail $1% · q $2 · $3ms · $4 runs'],
  [/^余额 ≈ ¥([\d.,]+)$/, '≈ ¥$1'],
  [/^当前选 (.+)$/, 'picks $1'],
  [/^(.+) 需要关注$/, '$1 needs attention'],
  [/^(.+) 个模型$/, '$1 models'],
  // ---- 补漏（按渲染文案 diff 清单）：计数、监控描述、探针证据、告警细节
  [/^(\d[\d,]*) 个分组$/, '$1 groups'],
  [/^(\d[\d,]*) 条未读$/, '$1 unread'],
  [/^(\d[\d,]*) 条 · (\d[\d,]*) 条未读$/, '$1 · $2 unread'],
  [/^(\d[\d,]*) 个站点 · (\d[\d,]*) 条供给$/, '$1 sites · $2 supplies'],
  [/^(\d[\d,]*) \/ (\d[\d,]*) 个模型$/, '$1 / $2 models'],
  [/^剩余 (.+?)，该充值了$/, '$1 left — top up soon'],
  [/^余额低于阈值（剩 (.+?)，阈值 (.+?)）$/, 'Balance below threshold ($1 left, threshold $2)'],
  [/^检测到 (\d[\d,]*) 项倍率\/价格变动$/, '$1 rate/price change(s) detected'],
  [/^读取余额超时 \((\d+)ms\)$/, 'Balance read timed out ($1ms)'],
  [/^读取余额超时（(\d+)ms）$/, 'Balance read timed out ($1ms)'],
  // 监控变动描述（core/probe/monitor.js 生成，含站方数据没法整句进词典）
  [/^(.+)倍率下调至 ([\d.]+)$/, '$1 rate down to $2'],
  [/^(.+)倍率上调至 ([\d.]+)$/, '$1 rate up to $2'],
  [/^(.+) 原厂降价$/, '$1 official price dropped'],
  [/^(.+) 恢复供给$/, '$1 is back'],
  [/^(.+) ([\d.]+) → ([\d.]+)$/, '$1 $2 → $3'],
  // 探针证据行
  [/^最高数字 (\d+)，finish_reason=(\w+)，completion_tokens=(\d+)$/, 'max number $1, finish_reason=$2, completion_tokens=$3'],
  [/^实际返回：(.*)$/, 'raw output: $1'],
  [/^缓存：prompt_tokens=(\d+)，cached_tokens=(\d+)$/, 'cache: prompt_tokens=$1, cached_tokens=$2'],
]

function hitPattern(key) {
  for (const [re, rep] of PATTERNS) {
    if (re.test(key)) return key.replace(re, rep)
  }
  return undefined
}

// ------------------------------------------------------------------ 英文词典
// key 一律是「空白已归一化」的中文原文。用户填的数据（分组名、模型名）不要放进来。

const EN = {
  '改这个分组的显示名（只改显示，内部仍用原名）': 'Rename this group for display only (internals keep the original name)',
  '点开看这个分组里的模型；点铅笔改名': 'Click to open this group; use the pencil to rename',
  '原名：{name} · 点开看这个分组里的模型；点铅笔改名': 'Original: {name} · click to open this group; pencil to rename',
  '原名：{name}': 'Original: {name}',
  '已改名（原名 {name}）': 'Renamed (original: {name})',
  // ---- 文案清扫（2026-12-07）：正文压短，细节移到 title
  '原名：{name} · 点开看这个分组里的模型；双击可改名': 'Original: {name} · click to open this group; double-click to rename',
  '点开看这个分组里的模型；双击可改名': 'Click to open this group; double-click to rename',
  '原名：{name}': 'Original: {name}',
  '已改名（原名 {name}）': 'Renamed (original: {name})',
  '原名：{name} · 点这里换': 'Original: {name} · click to change',
  '关闭时局域网内连不上（端口不监听），打开立刻生效。': 'When off, nothing listens on the LAN interface; turning it on takes effect immediately.',
  '{n} 个模型跨站写法不一，已合并排序。': '{n} models are spelled differently across sites and have been merged for sorting.',
  '灰=已忽略（不参与比价/决策/探针/网关），橙=在用。': 'Grey = ignored (no pricing/decision/probe/gateway), orange = in use.',
  '另有 {n} 个单行例外仍在用。': '{n} single-row exceptions are still in use.',
  '另有 {n} 个单行放行仍在用。': '{n} single-row allowances are still in use.',
  '单行放行 · 在用': 'single-row allowance · in use',
  '手动放行 {n} 个': '{n} manually allowed',
  '这一行在分组弹窗里手动放行过（{key}）；点一下取消放行，回到整类口径': 'This row was manually allowed in the group dialog ({key}); click to remove the allowance and fall back to the class-level rule.',
  '各发一次最小请求，用站点账单反推单价与标价比对。': 'Sends one minimal request per selected supply and compares the bill-derived unit price with the listed price.',
  // ---- 侧边栏
  '概览': 'Overview',
  '状态与排名': 'Status & ranking',
  '站点': 'Sites',
  '中转站与 Key': 'Relays & keys',
  '比价': 'Pricing',
  '同一模型对比': 'Same model, side by side',
  '智能决策': 'Routing',
  '选站与手动调整': 'Auto pick & manual order',
  '数据比价': 'Price board',
  '哪家实惠': 'Who is cheaper',
  '统计范围': 'Scope',
  '全站': 'All sites',
  '只看在用的': 'In use only',
  '未实测': 'Untested',
  '只有一家供货': 'Only one seller',
  '比第二便宜': 'Cheaper than 2nd',
  '每百万 token 省': 'Saves per Mtok',
  '正在统计…': 'Calculating…',
  '没有可比的供给': 'Nothing to compare',
  '读取失败': 'Failed to load',
  '该站另有 {n} 条线': '{n} more lines on this site',
  '本站最低': 'Lowest here',
  '同价': 'Same price',
  '贵 {p}%': '+{p}%',
  '其他站点': 'Other sites',
  '{n} 家供货': '{n} sellers',
  '{site} 对这个模型开的全部线路': 'Every line {site} offers for this model',
  '探针 {p} 次 · 真实流量 {t} 次': '{p} probes · {t} live requests',
  '给选中的供给各发一次最小请求，用站点账单反推单价，再和这里的标价比对。': 'Sends one minimal request per selected offer, derives the unit price from the site ledger, and compares it with the listed price.',
  '价格是「每百万 token 混合价」（输入 {w}% / 输出 {r}%），按站方标价与倍率换算，与比价页同一套算法。': 'Prices are blended per-million-token rates ({w}% input / {r}% output), converted from list prices and ratios with the same math as the pricing page.',
  '所有未暂停站点、未下线的供给都算进来，包括你在智能决策里忽略掉的模型': 'Every offer from unpaused sites that is not delisted, including models you ignored in routing',
  '只统计参与智能决策的供给：忽略掉的模型、暂停的站都不算': 'Only offers that take part in routing; ignored models and paused sites are left out',
  '已切到全站：忽略掉的模型也算进来，看的是所有站的真实报价': 'Switched to all sites: ignored models included, showing every site\'s real quote',
  '已切到只看在用的：只统计参与智能决策的供给': 'Switched to in-use only: only offers that take part in routing',
  '当前没有参与智能决策的供给，试试切到「全站」': 'No offers take part in routing right now; try switching to All sites',
  '先给模型填上价格': 'Fill in model prices first',
  '这条供给还没有任何探针或真实流量证据，价格是站方标价': 'No probe or live-traffic evidence yet; the price is the site\'s own listing',
  '分组': 'Group',
  '混合价': 'Blended',
  '输入 / 输出': 'In / out',
  '标价折算': 'Listed',
  '实测成本': 'With cache',
  '先验': 'prior',
  '{sym}/M': '{sym}/M',
  '{sym}/M · 含缓存': '{sym}/M · w/ cache',
  '按逐单记账加权的缓存命中率；没有样本时用先验参考值': 'Ledger-weighted cache hit rate; falls back to a prior when there are no samples',
  '这条线路还没有缓存命中样本，按先验参考值折算——不是实测，别当准数': 'No cache-hit samples for this line yet; the cost is derived from a prior, not measured',
  '命中率来自这条线路的逐单记账与探针样本': 'Hit rate comes from this line\'s ledger records and probe samples',
  '站点自己标的分组倍率；空值=按站点申报的单价直接算': 'Ratio declared by the site; empty means its own unit prices are used',
  '按输入/输出权重折算的混合价，就是这一轮的排序口径': 'Blended price by input/output weights; this is the ranking basis',
  '按这条线路自己的缓存命中率折算后的成本；只做参考，不参与排序': 'Cost after folding in this line\'s own cache hit rate; for reference only, not used for ranking',
  '{n} 条线': '{n} lines',
  '贵 {n} 倍': '{n}x pricier',
  '清除筛选': 'Clear filter',
  '已筛 {n} 家': '{n} vendors filtered',
  '{n} 个模型，{c} 个可比': '{n} models, {c} comparable',
  '这些厂牌下没有模型': 'No models under these vendors',
  '+{p}%': '+{p}%',
  '{n} 个模型': '{n} models',
  '{n} 个可比': '{n} comparable',
  '点开看这个模型的全部线路': 'Open this model to see every line',
  '比第二名便宜 {pct}，每百万 token 省 {abs}': '{pct} cheaper than the runner-up, saving {abs} per Mtok',
  '价格是「每百万 token 混合价」（输入 {w}% / 输出 {r}%），按站方标价与倍率换算，与比价页同一套算法。点任意一行看这个模型的全部线路。': 'Prices are blended per-million-token rates ({w}% input / {r}% output), converted from list prices and ratios with the same math as the pricing page. Click any row to see every line for that model.',
  '价格是「每百万 token 混合价」（输入 {w}% / 输出 {r}%），按站方标价与倍率换算。每个模型的表格默认展开，点标题前的箭头可收起。': 'Prices are blended per-million-token rates ({w}% input / {r}% output), converted from list prices and ratios. Each model\'s table is expanded by default; use the arrow in its header to collapse it.',
  '收起 / 展开这个模型的表格': 'Collapse / expand this model\'s table',
  '{n} 条供给': '{n} offers',
  '收起': 'Collapse',
  '探针': 'Probes',
  '检测是否偷工': 'Quality checks',
  '协议探查': 'Protocols',
  '能力探查': 'Capability probe',
  '缺：{n}': 'Missing: {n}',
  '关键能力完整': 'Key capabilities complete',
  '缺失/部分缺失的关键能力：{n}': 'Missing / partially missing key capabilities: {n}',
  '请求声明了搜索工具但响应没有执行证据': 'Request declared a search tool but the response shows no execution evidence',
  '能力记录': 'Capability records',
  '关键能力是否完整 · 协议原生还是翻译层 · 逐项明细': 'Key capabilities complete? · native protocol or translation layer · per-item detail',
  '表面协议与真实协议': 'Surface vs real protocol',
  '表面协议 · 真实协议 · 原生能力差异': 'Surface vs real protocol vs native capabilities',
  '协议记录': 'Protocol log',
  '全部探查历史': 'Full probe history',
  '全部探查历史 · 筛选与自动清理': 'Full history · filters & retention',
  '网关': 'Gateway',
  '一个入口接管': 'One endpoint',
  '用量': 'Usage',
  '消耗统计': 'Token spend',
  '基准价': 'Benchmarks',
  '基准价参照': 'Benchmark price reference',
  '使用说明': 'Docs',
  '联系我们': 'Contact',
  '汇率 USD→CNY': 'FX USD→CNY',
  '收起侧边栏': 'Collapse sidebar',
  '展开侧边栏': 'Expand sidebar',
  '切换深色模式': 'Toggle dark mode',
  '切换语言': 'Switch language',
  '个人专属API网关': 'Your personal API gateway',
  '这个工具怎么用、为什么这么设计': 'How to use it, and why it works this way',

  // ---- 顶栏 / 通知
  '通知': 'Notifications',
  '告警': 'Alerts',
  '全部已读': 'Mark all read',
  '暂无通知': 'Nothing to notify',
  '条未读': 'unread',
  '手动刷新一次': 'Refresh once',
  '自动同步已开启（每 15 秒一次）': 'Auto sync on (every 15s)',
  '自动同步已关闭': 'Auto sync off',
  '自动同步：开着，每 15 秒一次；点一下关闭': 'Auto sync: on, every 15s. Click to turn off',
  '自动同步已关，点一下开启': 'Auto sync off. Click to turn on',
  '实际消费 · {range}（{n} 个站点账单）': 'Actual spend · {range} ({n} site bills)',
  '还没有告警。余额低于阈值、倍率变化、同步失败都会记在这里。': 'No alerts yet. Low balance, rate changes and sync failures are logged here.',

  // ---- 页面副标题
  '当前状态一眼看完': 'Everything at a glance',
  '中转站、Key 与分组倍率': 'Relays, keys and group ratios',
  '同一模型跨站对比': 'Cross-site comparison',
  '候选排序与手动调整': 'Candidates and manual order',
  '指纹 / 截断 / 计费 / 缓存': 'Fingerprint / truncation / billing / cache',
  '一个入口接管全部流量': 'One endpoint for all traffic',
  '按 Key / 模型 / 站点统计': 'By key / model / site',
  '用量统计': 'Usage stats',
  '用量面板：按天 / Key / 模型 / 站点统计与清空': 'Usage panel: by day / key / model / site, with reset',
  '清空统计': 'Reset stats',
  '清空全部用量统计？此操作不可恢复。': 'Clear all usage stats? This cannot be undone.',
  '用量统计已清空': 'Usage stats cleared',
  '清空全部用量统计（按天 / 按 Key / 模型 / 站点），不影响站点与 Key':
    'Clear all usage stats (by day / key / model / site). Sites and keys are untouched.',
  '自定义': 'Custom',
  '自己选起止日期，两端都包含': 'Pick your own start and end dates, both inclusive',
  '起止日期': 'Date range',
  '查询': 'Apply',
  '起止日期都要填': 'Fill in both dates',
  '两端都包含；起止写反了会自动调正': 'Both ends inclusive; reversed dates are auto-corrected',
  '倍率换算的参照物': 'The baseline for ratio conversion',

  // ---- 通用
  '保存': 'Save',
  '取消': 'Cancel',
  '删除': 'Delete',
  '关闭': 'Close',
  '知道了': 'Got it',
  '展开': 'Expand',
  '收起': 'Collapse',
  '添加': 'Add',
  '恢复': 'Restore',
  '未探测': 'Not probed',
  '未录入': 'Not set',
  '未指定分组': 'No group',
  '可选': 'Optional',
  '标签': 'Label',
  '余额': 'Balance',
  '倍率': 'Ratio',
  '模型': 'Models',
  '搜索': 'Search',
  '空闲': 'off-peak',
  '按倍率': 'by ratio',
  '混合': 'Mixed',
  '自定义': 'Custom',
  '站点值': 'From site',
  '当前': 'current',
  '不限': 'no limit',
  '或': 'or',
  '条': '',
  '个': '',
  '值': 'value',
  '价格': 'Price',
  '时间': 'Time',
  '状态': 'Status',
  '来源': 'Source',
  '显示名': 'Display name',
  '模型key': 'Model key',
  '模型 key': 'Model key',
  '上游模型名': 'Upstream model',
  '模式': 'Mode',
  '输入价': 'Input',
  '输出价': 'Output',
  '输入': 'Input',
  '输出': 'Output',
  '缓存命中': 'Cached',
  '平均首字': 'Avg TTFT',
  '平均耗时': 'Avg latency',
  '联网搜索': 'Web search',
  '实测能力（来自真实流量）': 'Observed capabilities (from real traffic)',
  '只统计成功请求里出现过的证据，按站点 / 分组 / 模型聚合；「—」表示这段时间还没见过对应证据。':
    'Counts only evidence seen in successful requests, grouped by site / group / model; "—" means no such evidence in this range.',
  '还没有可统计的能力证据：成功请求里出现工具调用、图片输入、思考内容、联网搜索、流式或长输入后会出现在这里。':
    'No capability evidence yet: it will appear here once successful requests show tool calls, image input, thinking, web search, streaming or long input.',
  '响应里真的返回了工具调用（tool_calls / tool_use / functionCall）的成功请求数':
    'Successful requests whose response actually returned tool calls (tool_calls / tool_use / functionCall)',
  '请求带图片块并成功返回的请求数': 'Successful requests that carried image content',
  '响应里出现思考 / reasoning 内容的成功请求数': 'Successful requests whose response contained thinking / reasoning content',
  '流式请求并成功返回的请求数': 'Successful streaming requests',
  '请求体达到约 2 万字符并成功返回的请求数': 'Successful requests whose body reached about 20k characters',
  '工具调用': 'Tool calls',
  '视觉': 'Vision',
  '思考': 'Thinking',
  '流式': 'Streaming',
  '长输入': 'Long input',
  '站点': 'Site',
  '分组': 'Group',
  '模型': 'Model',
  '响应里有搜索执行证据的请求': 'Requests with server-side search evidence',
  '另有 {n} 次声明了搜索工具但未执行': '{n} more declared a web search tool but did not execute it',
  '响应里出现服务端搜索执行证据的请求数：Anthropic server_tool_use / Responses web_search_call / Gemini groundingMetadata / Chat 引用注释。声明了搜索工具但响应没有执行证据的，记为「声明未执行」。': 'Requests whose response shows server-side web search evidence: Anthropic server_tool_use, Responses web_search_call, Gemini groundingMetadata, or Chat citation annotations. Requests that declared a search tool without execution evidence are counted as "declared but not executed".',
  '请求数': 'Requests',
  '总计': 'Total',
  '币种': 'Currency',
  '价格单位': 'Price unit',
  '站内 $ 与人民币 1:1；R$（真实美元）按汇率折算，切过去所有价格变小（除以汇率）': 'Site $ is 1:1 with CNY; R$ (real dollar) converts by FX rate — switch and every price divides by the rate',
  '月限额': 'Monthly limit',
  '复制': 'Copy',
  '轮换': 'Rotate',
  '启用': 'Enabled',
  '禁用': 'Disabled',

  // ---- 概览
  '当前最优选择': 'Best choice right now',
  '模型供给': 'Model supplies',
  '可横向比较': 'Comparable models',
  '最大价差': 'Max price spread',
  '需要关注': 'Needs attention',
  '一切正常': 'All clear',
  '所有探测过的供给都在正常范围': 'Every probed supply is within normal range',
  '站点速览': 'Sites at a glance',
  '长期评分': 'Long-term score',
  '健康供给': 'Healthy',
  '还没有数据': 'No data yet',
  '从添加一个中转站开始': 'Start by adding a relay',
  '填上地址和一个 Key，同步模型列表，就能看到跨站比价。':
    'Add its base URL and a key, sync the model list, and you can compare prices across sites.',
  '去添加站点': 'Add a site',
  '评分过期': 'score expired',
  '评分已过期：超过有效期没重新探测，首字是旧证据，不作数':
    'Score expired: not re-probed within the validity window; the TTFT is stale evidence and should not be trusted',
  '可用率低': 'low availability',
  '指纹不符': 'fingerprint mismatch',
  '输出截断': 'output truncated',
  '用量虚报': 'inflated usage',
  '结果可疑': 'Suspicious',
  '可用': 'Available',
  '质量': 'Quality',
  '个站点': 'sites',

  // ---- 站点页
  '还没有站点': 'No sites yet',
  '先添加一个中转站，填上它的地址和一个 Key，就能拉取模型列表开始比价。':
    'Add a relay with its base URL and a key, then sync its model list to start comparing prices.',
  '添加站点': 'Add a site',
  '名称': 'Name',
  '地址': 'Base URL',
  '类型': 'Type',
  '备注': 'Note',
  '不确定': 'Not sure',
  '例如：XX 中转站': 'e.g. My Relay',
  'Key 名称，如 Cherry Studio': 'Key label, e.g. Cherry Studio',
  'sk-... 粘贴完整 Key': 'sk-... paste the full key',
  '分组（可选）': 'Group (optional)',
  '添加 Key': 'Add key',
  '同步模型': 'Sync models',
  '导入倍率': 'Import ratios',
  '用量核对': 'Usage check',
  '读余额': 'Read balance',
  '令牌': 'Token',
  '令牌 ✓': 'Token ✓',
  '选分组': 'Pick group',
  '分组倍率': 'Group ratios',
  '全部恢复为站点值': 'Restore all to site values',
  '改一次，该分组所有模型一起变': 'One edit updates every model in this group',
  '还没同步过模型，先去「一键同步」': 'No models synced yet — run “Sync all” first',
  '还没有 Key，加一个才能拉模型。': 'No key yet — add one to sync models.',
  '余额未录入': 'Balance not set',
  '其中赠金 {amount}': 'incl. {amount} gift credit',
  '余额里含赠金 {amount}，{date} 到期。赠金按站点自己的规则抵扣，到期后自动失效。':
    'Balance includes {amount} of gift credit, expiring {date}. Gift credit is deducted by the site\u2019s own rules and lapses on expiry.',
  '没有固定到期日': 'no fixed expiry',
  '从站点读分组，选你买的那个，倍率自动填到下面所有模型': 'Read groups from the site, pick yours, ratios fill in below',
  '用管理令牌拉站方用量，和我们的估算对比': 'Pull the site\u2019s own usage and compare with our estimate',
  '填后台登录令牌后，可自动读余额': 'Fill in a login token to read the balance automatically',
  '这把 Key 属于这个分组，点这里换': 'This key belongs to this group — click to change',
  '还没选分组，点这里选（会顺便把倍率填好）': 'No group yet — click to pick one (ratios fill in too)',
  '这把 Key 属于站点的哪个分组，同步模型时会自动带上': 'Which group this key belongs to; carried into model sync',
  '改这里就是自定义倍率，不影响站点原始值': 'Editing here is a custom ratio; the site value is kept',
  '恢复成站点公布的倍率': 'Restore the ratio published by the site',
  '把这个站所有自定义倍率改回站点公布的值': 'Reset every custom ratio on this site',
  '扣费核对': 'Billing check',
  '我们的估算：': 'Our estimate:',
  '下面是站方返回的原始数据，差异大说明倍率有水分或计费口径不同。':
    'Raw data from the site below. A big gap means the ratio is inflated or billing differs.',

  // ---- 分组弹窗
  '选择分组': 'Pick a group',
  '正在从站点读取分组和倍率…': 'Reading groups and ratios from the site…',
  '读不到分组': 'Cannot read groups',
  '读不到也不影响用：可以在下面手动填倍率，或者在「基准价」页直接填价格。':
    'You can still use it: fill the ratio manually below, or set prices on the Benchmarks page.',
  '站点没有返回分组': 'The site returned no groups',
  '应用中': 'Applying…',
  '应用倍率': 'Apply ratios',
  '选中的分组会记在这把 Key 上，下次不用再选': 'The chosen group is saved on this key',
  '这个站没公布倍率，只能填绝对价。选完会按原价填入。':
    'This site publishes no ratios, so only absolute prices apply. Base price will be filled in.',

  // ---- 比价
  '还没定价': 'Unpriced',
  '无基准': 'no benchmark',
  '价差': 'Spread',
  '搜索模型名…': 'Search model name…',
  '最便宜': 'Cheapest',
  '超时': 'Too slow',
  '无缓存': 'no cache',
  '填「倍率」最省事：实际价 = 基准价 × 倍率。不知道倍率就直接填输入/输出单价。':
    'A ratio is easiest: price = benchmark × ratio. Otherwise fill in input/output unit prices.',

  // ---- 智能决策
  '有效成本': 'Effective cost',
  '恢复自动': 'Back to auto',
  '手动': 'Manual',
  '自动': 'Auto',
  '首字': 'TTFT',
  '当前会选中的那个站': 'The site that will be picked now',
  '价格 ÷ 质量，越小越优先': 'price ÷ quality, lower wins',
  '↑↓': '↑↓',

  // ---- 探针
  '探测': 'Probe',
  '探测全部': 'Probe all',
  '自动探测': 'Auto probe',
  '评分有效期': 'Score TTL',
  '定时关闭检测': 'Scheduled pause',
  '添加时段': 'Add window',
  '暂停中': 'Paused',
  '探测中': 'Probing',
  '无时段': 'No window',
  '暂停开始': 'Pause starts',
  '恢复时间（不含）': 'Resume at (exclusive)',
  '删除这一段': 'Remove this window',
  '定时探测全天运行': 'Scheduled probing runs all day',
  '全天运行': 'All day',
  '到点自动停、到点自动恢复；跨夜直接填大的那个时间':
    'Stops and resumes automatically; for an overnight window enter the later time first',
  '首字上限': 'TTFT limit',
  '小时': 'hours',
  '分钟': 'min',
  '指纹': 'Fingerprint',
  '截断': 'Truncation',
  '计费': 'Billing',
  '缓存': 'Cache',
  '可用率': 'Availability',
  '完整性': 'Integrity',
  '样本': 'Samples',
  '健康': 'Healthy',
  '可疑': 'Suspicious',
  '不稳定': 'Unstable',
  '未知': 'Unknown',
  '过期': 'Expired',
  '上次探测': 'Last probe',
  '最近一次探测的证据': 'Evidence from the last probe',
  '各项正常': 'All checks passed',
  '实际返回': 'Actual response',
  '延迟': 'Latency',
  '指纹通过': 'Fingerprint OK',
  '指纹失败': 'Fingerprint failed',
  '未截断': 'Not truncated',
  '已截断': 'Truncated',
  '计费正常': 'Billing normal',
  '计费异常': 'Billing inflated',
  '次': 'runs',

  // ---- 探针花费卡片（探针页右下角）
  '探针花费': 'Probe spend',
  '清除探针花费统计': 'Clear probe spend',
  '探针花费统计已清除': 'Probe spend cleared',
  '无花费': 'no spend',
  '还没有探针花费': 'No probe spend yet',
  '另 {n} 个站': '{n} more sites',
  '统计自 {since} 起': 'since {since}',
  '共 {n} 次探测': '{n} probes in total',
  '最近一次：': 'latest: ',
  '{n} 次探测 · {m} 个请求': '{n} probes · {m} requests',
  '有 {n} 次探测算不出金额': '{n} probes could not be priced',

  // ---- 网关
  '网关地址': 'Gateway URL',
  '支持 /v1/chat/completions、/v1/responses、/v1/messages（Claude Code 直连）':
    'Supports /v1/chat/completions, /v1/responses and /v1/messages (Claude Code direct)',
  '关闭网关': 'Turn off gateway',
  '开启网关': 'Turn on gateway',
  '局域网访问': 'LAN access',
  '让手机 / 平板 / 另一台电脑也能打开这个面板，并把本机当网关用':
    'Let a phone, tablet or another computer open this panel and use this machine as the gateway',
  '开启局域网访问': 'Turn on LAN access',
  '关闭局域网访问': 'Turn off LAN access',
  '仅在局域网内使用；公网部署请务必关闭。':
    'For LAN use only. Always turn this off before exposing the daemon to the internet.',
  '面板没有账号体系，局域网访问只靠下面这串令牌守门——令牌被人拿到，就等于交出全部上游 Key。':
    'The panel has no accounts: LAN access is protected only by the token below. Anyone who gets it gets every upstream key.',
  '关闭时 daemon 根本不在局域网网卡上监听，别的设备连端口都握不上手。打开后立刻生效，不用重启。':
    'While off, the daemon does not listen on the LAN interface at all, so other devices cannot even open a connection. Turning it on takes effect immediately, no restart.',
  '监听器没起来：可能需要指定网卡（--lan 192.168.x.x）':
    'Listener is not up: you may need to name the interface (--lan 192.168.x.x)',
  '复制带令牌的链接': 'Copy link with token',
  '复制令牌': 'Copy token',
  '重置': 'Reset',
  '在别的设备上打开那条「带令牌的链接」就进去了，令牌会存成 7 天 cookie；重置后旧链接立刻失效。':
    'Open the “link with token” on the other device and it signs you in; the token is kept as a 7-day cookie. Resetting invalidates the old link immediately.',
  '新建Key': 'New key',
  '新建 Key': 'New key',
  '月 token 限额（可空）': 'Monthly token limit (optional)',
  '最近请求': 'Recent requests',
  '还没有请求经过网关': 'No requests through the gateway yet',
  '请求模型': 'Model',
  '选中站点': 'Chosen site',
  '尝试': 'Tries',
  '耗时': 'Latency',
  '结果': 'Result',
  '成功': 'ok',
  '失败': 'failed',
  '客户端填这个地址和任意一把 Key，就能访问全部站点':
    'Point any client at this URL with any gateway key to reach every site',
  '网关 Key': 'Gateway key',

  // ---- 详细用量（每次请求的 token / 缓存 / 首字 / 速度）
  '详细用量': 'Usage detail',
  '最近 {n} 天': 'Last {n} days',
  '错误 {n}': '{n} errors',
  '首字': 'TTFT',
  '生成': 'Gen',
  '生成速度': 'Gen speed',
  '缓存读': 'Cache read',
  '缓存写': 'Cache write',
  '思考': 'Thinking',
  '命中率': 'Hit rate',
  '缓存读 ÷（输入 + 缓存读 + 缓存写）': 'Cache read ÷ (input + cache read + cache write)',
  '缓存读 ÷ 计费输入（净值 + 缓存读 + 缓存写）': 'Cache read ÷ billed input (net + cache read + cache write)',
  '缓存读 {cached} ÷ 计费输入 {billed}': 'Cache read {cached} ÷ billed input {billed}',
  '站方没服务好的次数（全部候选失败 / 断流）。客户端自己按 Esc 或到点取消不记在这里，见旁边那格。':
    'Requests the site failed to serve (all candidates failed / stream broken). Esc or client-side cancellation is not counted here — see the cell next to it.',
  '客户端自己断开的次数：没拿到完整结果，但不是站方的问题，所以不进「错误」也不进成功率。':
    'Requests the client cancelled itself: no complete result, but not the site\'s fault — so it counts neither as an error nor in the success rate.',
  '速度': 'Speed',
  '无 usage': 'no usage',
  '全部失败': 'all failed',
  '断流': 'broken',
  '站方断流': 'upstream broken',
  '客户端断开': 'client disconnected',
  '客户端主动断开请求，不予处理': 'client cancelled the request — no action needed',
  '客户端主动断开请求': 'client cancelled the request',
  '不予处理。': 'nothing to do.',
  '不予处理': 'no action needed',
  '「客户端断开」不计入断流/失败': '"client disconnected" is excluded from broken/failed',
  '正在读取…': 'Loading…',
  '全部': 'All',
  '全部（{n}）': 'All ({n})',
  '清除筛选': 'Clear filter',
  '次请求': 'requests',
  '筛选命中的流量小计': 'Filtered traffic subtotal',
  '明细来自逐条账本（保留 {retention} 天）：区间内 {available} 条，这里列出最近 {shown} 条。':
    'Rows come from the per-request ledger ({retention}-day retention): {available} in range, newest {shown} listed.',
  '明细暂时来自决策日志（最近 {limit} 条）：区间内 {available} 条。账本从这次更新后开始积累。':
    'Rows temporarily come from the routing log (last {limit}): {available} in range. The ledger accumulates from this update on.',
  '上面的汇总是全量聚合；筛选时中间那行小计也是同一份聚合按条件求和的——两处永远对得上。下面的明细只是逐条展开，条数多少不代表流量大小。':
    'The summary above is the full aggregate; the subtotal is the same aggregate filtered — the two always agree. The rows below are just a per-request view; their count does not measure volume.',
  '统计已于 {time} 清空，更早的请求不再计入。': 'Stats were cleared at {time}; earlier requests no longer count.',
  '统计已于 {time} 清空：更早的请求不再计入上面的汇总，也不在下面的明细里。':
    'Stats were cleared at {time}: earlier requests are excluded from the summary above and from the detail below.',
  '筛出 {n} 条的小计': 'Subtotal of {n} matched',
  '匹配 {n} 条，表里只画最近 {shown} 条。': '{n} matched — only the newest {shown} are drawn.',
  '上面的汇总按 usage.json 全量聚合，不受筛选影响；筛出的小计只看明细窗口里的那几条。':
    'The summary above is the full usage.json aggregate and ignores the filter; the subtotal covers only the detail window.',
  '没有符合筛选的明细。': 'No detail rows match the filter.',
  '这段时间没有经过网关的请求。': 'No gateway requests in this period.',
  '明细来自决策日志（最多 {limit} 条）：区间内 {available} 条，这里列出最近 {shown} 条。':
    'Details come from the routing log (last {limit}): {available} in range, newest {shown} shown here.',
  '其中 {n} 条上游没有返回 usage：token 记作「—」，汇总里的 token 也不含它们。':
    '{n} of them got no usage from upstream — tokens show “—” and are excluded from the totals.',
  '汇总里算不出速度（老数据分不出非流式请求的耗时），上面的速度是下面明细窗口的平均值。':
    'The aggregate cannot yield a speed (old rows cannot separate non-stream latency); the value above is the detail window’s average.',
  '老数据算不出准确速度：只有流式请求的耗时能分开算，新的流式请求进来后这里会有值。':
    'Old rows cannot yield an accurate speed — only stream latency can be separated; this fills in once new stream requests arrive.',
  '输入为净值（prompt_tokens 减掉缓存读和缓存写）；命中率 = 缓存读 ÷（输入 + 缓存读 + 缓存写）；速度 = 输出 token ÷（总耗时 − 首字），只对流式请求计算。':
    'Input is net of cache read/write; hit rate = cache read ÷ (input + cache read + cache write); speed = output tokens ÷ (latency − TTFT), streams only.',

  // ---- 用量
  '按天': 'By day',
  '按 Key': 'By key',
  '按模型': 'By model',
  '按站点': 'By site',
  '7 天': '7 days',
  '30 天': '30 days',
  '90 天': '90 days',
  'token': 'tokens',

  // ---- 基准价
  '从站点导入基准价': 'Import site benchmark prices',
  '以此站已填价为准': 'Use this site\u2019s prices',
  '载入内置参考价': 'Load built-in prices',
  '空闲输入': 'Off-peak in',
  '空闲输出': 'Off-peak out',
  '基准价是「倍率」的换算参照。三条路：从站点导入中转站基准价、以此站已填价为准、或载入内置的厂商官方参考价。':
    'Benchmarks are what ratios convert against. Three sources: import a site\u2019s own benchmark prices, use a site\u2019s filled prices as-is, or load the built-in vendor-official list.',
  '条官方价': 'prices',
  '优先用令牌读「可用渠道」，没有则用模型广场': 'Read available channels with a token, falling back to the model plaza',
  '从站点读取分组倍率和模型价格': 'Read group ratios and model prices from the site',

  // ---- 联系我们
  '源码与更新': 'Source & updates',
  '博客': 'Blog',
  '使用笔记与踩坑记录': 'Notes and gotchas',
  'QQ 群': 'QQ group',
  '问题交流': 'Q&A',
  '邮箱': 'Email',
  '合作与反馈': 'Cooperation & feedback',
  '管理你买的多个 AI 中转站 · 本地运行 · 数据不出本机':
    'Manage the AI relays you bought · runs locally · data never leaves your machine',
  '遇到问题请优先看「使用说明」。想加新功能或者发现 bug，欢迎通过上面任一渠道告诉我。':
    'Please check the docs first. Feature requests and bug reports are welcome through any channel above.',
  '已复制到剪贴板': 'Copied to clipboard',
  '复制到剪贴板': 'Copy to clipboard',

  // ---- 通知中心
  '站点不健康': 'Site unhealthy',
  '网关已关闭': 'Gateway is off',
  '余额不足': 'Low balance',
}

/**
 * 第二遍补充：页面内的说明文字、长句、以及带冒号前缀的片段。
 * 片段能这么翻是因为中英这里语序一致（「<b>标题</b>：说明」）。
 */
Object.assign(EN, {
  // 量词与统计
  '个模型': ' models',
  '输入 token': 'Input tokens',
  '输出 token': 'Output tokens',
  '错误': 'Errors',
  '请求': 'Requests',
  '分组': 'Groups',
  '30 天 token': '30-day tokens',
  '默认 Key': 'Default key',
  '运行中': 'running',
  '网关运行中': 'Gateway running',
  '网关已关闭': 'Gateway off',

  // 概览 / 决策 / 探针的状态说明
  '默认按「有效成本 = 价格 ÷ 质量」排序。拖动整行（或最左边的把手）能改默认先后（没勾选时按这个派活）；点一下整行就是勾它为当前使用——顺序不动，再点一下取消勾选。勾选 > 拖的先后 > 自动排序。':
    'Sorted by the decision focus above. Drag a row (or its handle) to set the default order used when nothing is pinned; click a row to pin it as the active supply — order is untouched, click again to unpin. Pin beats drag order beats automatic.',
  '点击勾选这一行为当前使用（再点一下取消勾选），顺序不动': 'Click to pin this row as the active supply (click again to unpin); order is untouched',
  '已取消勾选，回到按顺序自动选': 'Unpinned; back to automatic selection by order',
  '「{model}」已保存手动顺序，没勾选时按这个先后派活': 'Manual order saved for {model}; used when nothing is pinned',
  '拖动调整顺序': 'Drag to reorder',
  '「{model}」已保存手动顺序': 'Manual order saved for {model}',
  '已勾选 {name} 为当前使用': 'Picked {name} as the active supply',
  '注意：同一个模型在不同站的状态是各自独立的（A 站掉包，B 站却完全正常），所以这里按「站 × 模型」逐条评估，状态下方会写明具体原因。':
    'Note: the same model can be fine on one site and swapped on another, so each site × model is judged on its own. The reason is shown under the status.',

  // 比价
  '价格直接改，失焦即保存。「¥/百万 token」是综合成本：输入按 25%、输出按 75% 加权（权重可在左下角汇率旁调）。':
    'Edit prices inline; saved on blur. ¥/Mtok is a blended cost: 25% input, 75% output (weight sits next to the FX box).',
  '价格直接改，失焦即保存。「{sym}/百万 token」是综合成本：输入按 25%、输出按 75% 加权。人民币标价的站按「基准价」页里的汇率折算成美元比较。':
    'Edit prices inline; saved on blur. {sym}/Mtok is a blended cost: 25% input, 75% output. CNY-priced sites convert at the rate on the Benchmarks page.',
  '{sym}/百万 token': '{sym}/Mtok',

  // 探针
  '主动探测': 'Active probing',
  '每个模型最多发 4 个请求：指纹 + 计费、截断、缓存（连发两次）。结果进入评分，路由据此排除可疑的站。手动探测可选：Lite 只发前 2 个（指纹+计费、截断），全量 4 个都发。定时/轮巡探测平时发 2 个，缓存数字满 2 小时过期的那一轮自动补成全量。自动路由开着时定时探针由轮巡接管，方案见下方。':
    'Up to four requests per model: fingerprint + billing, truncation, cache (twice). The results feed the score that routing uses to exclude suspicious sites. Manual probes come in two modes: Lite sends the first two (fingerprint + billing, truncation), Full sends all four. Scheduled and patrol probes send two by default and upgrade to the full set in the round where the cache number passes two hours old. While auto-route is on, the patrol takes over probing — see the note below.',
  '探测全部（最多 5 个）': 'Probe all (max 5)',
  '探测全部（{n} 个）': 'Probe all ({n})',
  '探测所选（{n} 个）': 'Probe selected ({n})',
  'Lite 探测（{n} 个）': 'Lite probe ({n})',
  '全量探测（{n} 个）': 'Full probe ({n})',
  '查看{name}方案': 'View {name} scheme',
  '展示方式': 'Group by',
  '站点模式': 'By site',
  '模型模式': 'By model',
  '按站点分组：每个站点一张表，看哪家状态异常最直观': 'Group by site: one table per site, easiest to spot a bad site',
  '按模型整合：同一个模型跨站点的供给并成一张表，和智能决策页一样': 'Group by model: all offers for one model in one table, like the Decision page',
  '探针已切到站点模式：每站一张表，看哪家异常最直观': 'Probes now grouped by site: one table per site',
  '探针已切到模型模式：同一个模型跨站点的供给并成一张表': 'Probes now grouped by model: offers for each model together',
  '{n} 条供给 · {m} 个站点': '{n} offers · {m} sites',
  '先选方案再跑：Lite 每模型 2 发（省一半钱），全量 4 发（多测一项缓存命中率）。鼠标悬停两个选项能看到具体发什么。':
    'Pick a mode first: Lite sends 2 requests per model (half the cost), Full sends 4 (adds the cache hit rate). Hover either option to see exactly what it sends.',
  'Lite 探测：每个模型只发 2 个请求——① 指纹 + 计费（固定小题目，看输出是不是精确匹配、用量有没有虚报）② 截断（让它数到 120，看会不会被提前掐断）。缓存命中率这一项跳过，沿用上次的数字。用一半的钱看清「可不可信」，适合整场巡检。':
    'Lite probe: 2 requests per model — (1) fingerprint + billing (a fixed short question; checks the output matches exactly and whether usage is inflated), (2) truncation (asks it to count to 120 and sees if it gets cut off early). The cache hit rate is skipped and keeps its previous number. Half the cost to see whether a supply is trustworthy — good for sweeping everything.',
  '全量探测：每个模型发 4 个请求——Lite 的两发之外，再连发两次同一段长前缀测缓存命中率（看第二次报的 cached_tokens / prompt_tokens），中间等 1.5 秒让上游把缓存写进去。最贵的是截断那一发（最多 1500 token）。探完评分里「缓存」那栏才有新数字。':
    'Full probe: 4 requests per model — the two from Lite, plus the same long prefix sent twice to measure the cache hit rate (second response cached_tokens / prompt_tokens), with a 1.5s pause so the upstream can write the cache. The truncation request is the expensive one (up to 1500 tokens). Only after this does the Cache column in the score get a fresh number.',
  '单条探测走全量：发 4 个请求（指纹 + 计费、截断、缓存×2），要的就是完整证据':
    'A single probe always runs full: 4 requests (fingerprint + billing, truncation, cache twice) — you asked for complete evidence',
  '自动路由开着时定时探针不跑，这是它实际的探测节奏（数字随服务端配置走）':
    'While auto-route is on the scheduled probe stands down; this is its actual probing cadence (the numbers come from the server config)',
  '这是当前生效的探测节奏（数字随服务端配置走）':
    'This is the probing cadence currently in effect (numbers come from the server config)',
  '定时探针每 {n} 分钟跑一轮：每个模型发 2 个请求（指纹 + 计费、截断）；某条供给的缓存数字满 2 小时时，它那一轮自动补成 4 发。上面的 Lite / 全量是手动点的那一下，不受这个间隔管。':
    'The scheduled probe runs every {n} minutes: 2 requests per model (fingerprint + billing, truncation). When a supply’s cache number turns 2 hours old, that round for it is upgraded to all 4. The Lite / Full buttons above are what you trigger by hand and ignore this interval.',
  '定时探针现在是关的（自动探测 0 分钟）：不点就不探，一分钱不花。要跑就选上面的 Lite 或全量，或者在表格里点单条「探测」。':
    'The scheduled probe is off right now (auto probe 0 minutes): nothing runs and nothing is spent unless you ask. To run, pick Lite or Full above, or hit the single Probe button in the table.',
  '自动路由开着时定时探针不跑，改由轮巡接管：① 网关来真实流量时先全量探一遍「现役模型 + 可能接替它的几个」（每模型 4 发）打基础分；② 之后还在接流量就每 {m} 分钟续一轮 Lite（每模型 2 发），缓存命中率不是每轮都测，满 2 小时的那一轮自动补一次；③ 静默超过 {w} 分钟就不探，一分钱不花；④ 欠费站直接跳过。':
    'While auto-route is on the scheduled probe stands down and the patrol takes over: (1) on the first real traffic it runs a full round over the models in charge plus a few possible successors (4 requests each) to take a baseline; (2) while traffic continues it repeats a Lite round every {m} minutes (2 requests each), with the cache hit rate refreshed only in the round where it is 2 hours old; (3) after {w} minutes of silence it stops probing and spends nothing; (4) sites that are out of balance are skipped.',
  '全部站点': 'All sites',
  '全部分组': 'All groups',
  '全部模型': 'All models',
  '正在启动探测…': 'Starting probe…',
  '正在探测': 'Probing',
  '探测完成': 'Probe finished',
  '探测失败': 'Probe failed',
  '准备中…': 'Preparing…',
  '完成 {n} 个，成功 {m} 个': 'Finished {n}, {m} succeeded',
  '单条探测 ': 'Single probe ',
  'Lite 探测 ': 'Lite probe ',
  '全量探测 ': 'Full probe ',
  '连接站点 / 检查 Key': 'Connecting site / checking key',
  '开始探测': 'Starting probe',
  '发 2 个请求：指纹/计费、截断': 'Sending 2 requests: fingerprint/billing, truncation',
  '发 4 个请求：指纹/计费、截断、缓存×2': 'Sending 4 requests: fingerprint/billing, truncation, cache ×2',
  '探测完成': 'Probe finished',
  '探测失败': 'Probe failed',
  '站点（可多选）': 'Sites (multi-select)',
  '分组（可多选）': 'Groups (multi-select)',
  '模型（可多选）': 'Models (multi-select)',
  '{n} 个站点': '{n} sites',
  '{n} 个分组': '{n} groups',
  '已选 {n}': '{n} selected',
  '无可选项': 'No options',
  '指纹 100% 表示每次都精确返回了要求的内容，低于这个值说明上游可能把请求转给了别的模型。 截断一栏是「没被截断」的比例，计费一栏是「用量正常」的比例。':
    'Fingerprint 100% means the exact requested output came back every time; lower means the upstream may be rerouting. Truncation is the share not truncated; Billing is the share with normal usage.',

  // 网关
  '网关入口': 'Gateway endpoint',
  '给每个客户端单独建一把 Key，用量才能分开统计；哪一把泄露了，单独轮换即可。':
    'One key per client so usage stays attributable; a leaked key can be rotated on its own.',
  '路由决策': 'Routing decisions',

  // 用量
  '柱高按 token 总量，悬停看当天明细。': 'Bar height is total tokens; hover for that day.',

  // 基准价（<b>标题</b> 后面的片段）
  '：优先用「令牌」读该站的「可用渠道」（数据最全，不要求开广场），读不到再回落「模型广场」。只补空缺、不覆盖你已有的条目。':
    ': reads the site\u2019s available channels with a token (richest data, no plaza needed), falling back to the model plaza. Only fills gaps, never overwrites.',
  '：把某个站已经填好的实际价整体设为基准，适合你确信它没虚标的情况。':
    ': takes one site\u2019s existing prices as the baseline — use it when you trust that site.',
  '：用工具内置的一份模型厂商官方价（截至 ': ': uses the built-in vendor-official price list (as of ',
  '），价格常变，务必核对。': '). Prices change often — verify before relying on it.',

  // 站点页的令牌说明（整段走 t()，带 <code> 标记）
  '「令牌」是站点后台的登录凭证，只用来读余额、不参与对话。获取：登录后台 → F12 → Network → 点任意 <code>/api/v1/</code> 请求 → 复制 Request Headers 里的 <code>Authorization</code>（去掉 <code>Bearer </code> 前缀）。令牌会过期，失效后重新复制。':
    'The token is your site login credential — used only to read balance and usage, never for chat. To get it: log in → F12 → Network → click any <code>/api/v1/</code> request → copy <code>Authorization</code> from Request Headers (drop the <code>Bearer </code> prefix). Tokens expire in 7–30 days; copy a fresh one when they do.',

})

// 第三遍：按真实渲染出来的原文校正（词典 key 必须是「空白已归一化」的原文）
Object.assign(EN, {
  '0 = 不限；超过上限的供给不参与路由': '0 = no limit; slower supplies are excluded from routing',
  '：把这个站已经填好的实际价整体设为基准，适合你确信它没虚标的情况。':
    ': takes this site\u2019s existing prices as the baseline — use it when you trust the site.',
  '：用工具内置的一份模型厂商官方价（截至': ': uses the built-in vendor-official price list (as of',
  '给每个客户端单独一把 Key，用量才能分开统计；哪一把泄露了，单独轮换即可。':
    'One key per client so usage stays attributable; a leaked key can be rotated on its own.',
  '月 token 限额（可空）': 'Monthly token limit',
  '选一个站，一键拉取。有「令牌」读可用渠道、没令牌读模型广场。 只补空缺，不覆盖你已有的':
    'Pulls from one site. With a token it reads available channels, otherwise the model plaza. Only fills gaps, never overwrites.',
})

// 基准价三条说明整段走 t()（带 <b>/<br> 标记），避免按片段匹配出错
Object.assign(EN, {
  '<b>从站点导入基准价</b>：优先用「令牌」读该站的「可用渠道」（数据最全，不要求开广场），读不到再回落「模型广场」。导入的是<b>中转站基准价</b>——站方自己标的、还没乘分组倍率的那层价，不是模型厂商的官方价。只补空缺、不覆盖你已有的条目。<br />':
    '<b>Import site benchmarks</b>: reads the site\u2019s available channels with a token (richest data, no plaza needed), falling back to the model plaza. What gets imported is the <b>site\u2019s own benchmark price</b> — its base layer before group ratios, not the model vendor\u2019s official pricing. Only fills gaps, never overwrites.<br />',
  '<b>以此站已填价为准</b>：把这个站已经填好的实际价整体设为基准，适合你确信它没虚标的情况。<br />':
    '<b>Use this site\u2019s prices</b>: takes this site\u2019s existing prices as the baseline — use it when you trust the site.<br />',
  '<b>载入内置参考价</b>：用工具内置的一份<b>模型厂商官方价</b>（OpenAI、DeepSeek 这些原厂的定价，截至 {asOf}）。启动时已自动补过一次，这个按钮只补新出现的空缺，不覆盖你手填或从站导入的。价格常变，务必核对。':
    '<b>Load built-in prices</b>: uses the bundled <b>vendor-official price list</b> (pricing published by OpenAI, DeepSeek and other model vendors, as of {asOf}). This already runs once at startup; the button only fills new gaps and never overwrites your manual or imported entries. Prices change often — verify before relying on it.',
})

Object.assign(EN, {
  '在新页面打开': 'Open as page',
})

// 提示消息（toast）与零散状态文案
Object.assign(EN, {
  'Key 已创建': 'Key created',
  'Key 已删除': 'Key deleted',
  'Key 已加密保存': 'Key saved (encrypted)',
  '先在上面选一个站点': 'Pick a site above first',
  '已删除': 'Deleted',
  '已复制到剪贴板': 'Copied to clipboard',
  '已复制新 Key': 'New key copied',
  '已恢复自动排序（勾选与顺序一并清掉）': 'Back to automatic order (pin and order cleared)',
  '已拉取站方数据': 'Pulled data from the site',
  '已轮换，记得更新客户端配置': 'Rotated — update your client config',
  '权重已更新': 'Weight updated',
  '正在探测，需要几秒到几十秒…': 'Probing… this takes a few seconds',
  '汇率已更新': 'FX rate updated',
  '站点已添加': 'Site added',
  '网关地址已复制': 'Gateway URL copied',
  '余额已更新': 'Balance updated',
  '读余额失败：{error}': 'Failed to read balance: {error}',
  '点这里重新读一次余额（充值后读完，探底离场的站当场回场）':
    'Click to re-read the balance (after topping up, a depleted site returns to the field immediately)',
  '余额已探底：这个站的全部模型已离场（不进比价、决策、探针和网关，也不再撞 403）。充值后点卡片上的「余额」数字重读，自动恢复':
    'Balance depleted: every model of this site is out of the field (no pricing, decisions, probes, gateway, and no more wasted 403 attempts). After topping up, click the balance number on the card to re-read — it returns automatically.',
  '分组已更新': 'Group updated',
  '已保存': 'Saved',
  '已删除这段': 'Window removed',
  '时间请填 HH:MM': 'Enter a time as HH:MM',
  '已取消定时关闭，探测全天运行': 'Scheduled pause cleared — probing runs all day',
  '已保存：全天暂停': 'Saved — paused all day',
  '最多 12 段，够覆盖一整天的作息了': 'Up to 12 windows',
  '正在应用中…': 'Applying…',
})

// 带变量的提示：整句用正则，避免在模板里塞 t()
const PATTERNS_MORE = [
  [/^导入 (\d[\d,]*) 条基准价$/, 'Imported $1 benchmark prices'],
  [/^已创建分组「(.+)」，记得填它的价格$/, 'Created group "$1" — remember to set its price'],
  [/^分组「(.+)」已删除：(\d[\d,]*) 个模型记录一并删掉$/, 'Group "$1" deleted, $2 model rows removed'],
  [/^已复制「(.+)」的 Key$/, 'Copied the key for "$1"'],
  [/^拉到 (\d[\d,]*) 个模型，新增 (\d[\d,]*)（(.+)）$/, '$1 models fetched, $2 new ($3)'],
  [/^探测 (\d[\d,]*) 个，成功 (\d[\d,]*)$/, 'Probed $1, $2 succeeded'],
  [/^探测失败：(.+)$/, 'Probe failed: $1'],
  [/^评分有效期改为 (\d+) 小时$/, 'Score TTL set to $1 hours'],
  [/^将于 (\d\d:\d\d) 自动恢复探测$/, 'Resumes automatically at $1'],
  [/^下次暂停 (\d\d:\d\d)$/, 'Next pause at $1'],
  [/^已加一段 (\d\d:\d\d) 至 (\d\d:\d\d)，点时间就能改$/, 'Added $1 to $2 — click a time to change it'],
  [/^已保存：现在暂停中，(\d\d:\d\d) 恢复$/, 'Saved — paused until $1'],
  [/^已保存：现在照常探测，(\d\d:\d\d) 起暂停$/, 'Saved — probing now, pausing at $1'],
  [/^复制失败，手动复制：(.+)$/, 'Copy failed — copy manually: $1'],
]
for (const row of PATTERNS_MORE) PATTERNS.push(row)

// 顶栏 / 侧边栏底部 / 通知中心
Object.assign(EN, {
  '文档': 'Docs',
  '深色模式': 'Dark mode',
  '浅色模式': 'Light mode',
  '收起': 'Collapse',
  '展开': 'Expand',
  '只影响按美元标价的站点；人民币标价的站不受影响。':
    'Only affects sites priced in USD; CNY-priced sites are unaffected.',
  '暂时没有通知': 'Nothing to notify',
  '{name} 余额偏低': '{name} balance is low',
  '剩余 {amount} {currency}，该充值了': '{amount} {currency} left — time to top up',
  '{n} 个模型 · {reasons}': '{n} models · {reasons}',
  '请求全部失败': 'All requests failed',
  '{model}：所有候选站都不可用': '{model}: no candidate site was usable',
  '自动切换了站点': 'Switched sites automatically',
  '{model}：首选失败，第 {n} 次成功（{provider}）':
    '{model}: first choice failed, succeeded on attempt {n} ({provider})',
})

Object.assign(EN, {
  '{n} 条未读': '{n} unread',
})

Object.assign(EN, {
  '价格直接改，失焦即保存。「¥/百万 token」是综合成本：输入按 25%、输出按 75% 加权。美元标价的站按「基准价」页里的汇率换算。':
    'Edit prices inline; saved on blur. ¥/Mtok is a blended cost: 25% input, 75% output. USD-priced sites convert at the rate on the Benchmarks page.',
})

// 比价页「只显示允许放行」开关
Object.assign(EN, {
  '只显示允许放行': 'Only admitted',
  '打开后只显示准入通过的供给：慢速 / 结果可疑 / 不稳定 / 没有可信样本 / 冷却中（额度不足、限流）整行隐藏；评分过期、未探测的仍然显示（它们不是坏站）。随时可切。':
    'Show only supplies that pass admission: rows flagged slow, suspicious, unstable, without usable samples or cooling down (out of credit, rate limited) are hidden; stale and never-probed rows stay visible (they are not bad sites). Toggle any time.',
  '{shown} / {total} 个模型': '{shown} / {total} models',
  '{shown} / {total} 个模型 · 已隐藏 {n} 条供给':
    '{shown} / {total} models · {n} supplies hidden',
  '没有允许放行的供给': 'No admitted supplies',
  '当前范围内有 {n} 条供给被这个开关隐藏了：慢速、结果可疑、不稳定、没有可信样本或冷却中。关掉开关就能看到它们。':
    '{n} supplies in this view are hidden by the switch: slow, suspicious, unstable, without usable samples or cooling down. Turn it off to see them.',
})

// 决策页「只显示可使用」开关：和比价页同一份 admission 过滤，只是位置不同
Object.assign(EN, {
  '只显示可使用': 'Usable only',
  '打开后只显示准入通过的供给：慢速 / 结果可疑 / 不稳定 / 没有可信样本 / 冷却中（额度不足、限流）整行隐藏；评分过期、未探测的仍然显示（它们不是坏站）。只是展示筛选，不影响网关派活和手动顺序。随时可切。':
    'Show only supplies that pass admission: rows flagged slow, suspicious, unstable, without usable samples or cooling down (out of credit, rate limited) are hidden; stale and never-probed rows stay visible (they are not bad sites). Display-only filter: routing and manual order are unaffected. Toggle any time.',
})

// 放行可疑供给（开关）
Object.assign(EN, {
  '太慢': 'Too slow',
  // 慢速 = 首字超过门槛被筛掉的那一类，和不可用同等待遇
  '慢速': 'Slow',
  '兜底': 'Fallback',
  '不会登场': 'Not routed',
  '没有可信样本': 'No usable samples',
  '慢速档位限制': 'Slow tier limit',
  '1000–20000ms 共 20 档 · 慢速即为不可用':
    '20 tiers, 1000–20000ms · slow means unavailable',
  '放行可疑供给': 'Allow suspicious supplies',
  '开启后，判定可疑（指纹不符 / 输出截断 / 用量虚报）的站，也可正常登场。若在意可信度，请关闭。':
    'When on, sites flagged as suspicious (fingerprint mismatch / truncated output / inflated usage) can also take part in routing. Turn this off if you care about trustworthiness.',
  '已放行可疑供给，它们会正常参与选站': 'Suspicious supplies are now allowed to compete',
  '已恢复：可疑供给不再登场': 'Restored: suspicious supplies are no longer routed',
})

// 决策侧重（性价比 / 价格 / 首字速度 / 价速比）
Object.assign(EN, {
  '决策侧重': 'Decision basis',
  '只改「谁排前面」，不放开准入': 'Changes ranking only, never admission',
  // 锁定失败后转移（core/gateway/lock-failover.js 的八档）：标签由服务端下发，
  // 英文界面靠这层整串匹配翻译，所以这里必须逐条补齐，缺一条就会露出中文
  '锁定失败后转移': 'Failover after locked route fails',
  '只管你在下面勾选的那一条；没勾选的请求不受影响': 'Applies only to the route you pinned below; unpinned requests are untouched',
  '（你还没有在任何模型上勾选供给，这一档暂时不生效）': '(No supply pinned on any model yet — this setting has no effect)',
  '同模型低价优先': 'Same model, cheapest first',
  '同模型真实速度优先': 'Same model, fastest real speed first',
  '同组低价优先': 'Same group, cheapest first',
  '同组真实速度优先': 'Same group, fastest real speed first',
  '同站低价优先': 'Same site, cheapest first',
  '同站真实速度优先': 'Same site, fastest real speed first',
  '预设路由组优先': 'Preset route group first',
  '不转移': 'Never failover',
  '同模型里最便宜的先上': 'cheapest supply of the same model goes next',
  '同模型里真实首字最快的先上': 'fastest measured first token of the same model goes next',
  '同一个分组的其它供给，便宜的先上': 'cheaper supplies in the same group go next',
  '同一个分组的其它供给，真实首字快的先上': 'faster supplies in the same group go next',
  '同一个站的其它分组，便宜的先上': 'cheaper groups on the same site go next',
  '同一个站的其它分组，真实首字快的先上': 'faster groups on the same site go next',
  '按当前生效路由组的算法排': 'rank by the active route group algorithm',
  '锁定的那条失败就直接报错': 'the locked route failing returns an error immediately',
  '；锁定的那条失败会直接报错，不再换站': '; a failure on the locked route returns an error instead of switching sites',
  '；锁定的那条失败后按这个范围转移': '; a failure on the locked route fails over within this scope',
  '锁定失败后转移已切到「{mode}」': 'Failover policy switched to “{mode}”',
  '性价比': 'Value',
  '首字速度': 'TTFT speed',
  '价格 ÷ 质量': 'price ÷ quality',
  '名义单价': 'list price',
  '首字延迟': 'first-token latency',
  '价速比': 'Price-pace',
  '价格 ÷ 首字延迟': 'price ÷ TTFT',
  '按「每毫秒首字等待花多少钱」排序：价格和速度合成一个比值，贵的、慢的一起现形，综合最优的排第一。':
    'Ranks by price per millisecond of first-token wait: cost and latency collapse into one number, so the slow and the pricey both show up — the best combined pick lands first.',
  '/s 首字': '/s TTFT',
  '自动路由': 'Auto routing',
  '客户端点什么模型都一样，网关只派当前档位下最优的那一个。更好的模型要领先 15% 以上才换，避免来回横跳。免费入口不受影响。': 'Whatever model the client asks for, the gateway always routes to the best one under the current mode. It only switches to a new model when it is 15%+ better, to avoid flapping. Free entries are unaffected.',
  '开着自动路由时，定时探针改为轮巡：有流量时先全量拍一轮，之后 Lite 续拍。': 'With auto routing on, scheduled probes become patrols: a full round on demand, then Lite rounds afterwards.',
  '探针口径': 'probe basis',
  '真实': 'real',
  '真实 {n} 单': 'real {n} reqs',
  '真实流量首字（{n} 单，你真实负载下的体感）': 'Real-traffic TTFT ({n} reqs, what you actually feel)',
  '样本较少，仅供参考': 'few samples, indicative only',
  '轮巡中 {n} 条…': 'Patrol running · {n} supplies…',
  '轮巡待命': 'Patrol idle',
  '· 下一轮约 {n} 分钟后': '· next in ~{n}m',
  '· 下一轮随时开始': '· next pass anytime now',
  '上一轮轮巡 {m} 分钟前完成：成功 {ok} / 共 {n} 条。{next}':
    'Last patrol finished {m}m ago: {ok} of {n} succeeded. {next}',
  '定位中…': 'locating…',
  '自动路由正在把全部请求派给这条供给（当前档位下全场最优）':
    'Auto routing sends every request to this supply (best across the pool under the current basis)',
  '轮巡 {m} 分钟前 · {ok}/{n}': 'Patrol {m}m ago · {ok}/{n}',
  '轮巡正在进行：按节奏探测「现役模型 + 可能接替它的几个」的供给':
    'Patrol in progress: probes the serving model plus the few that could replace it',
  '轮巡待命：自动路由在等真实流量，第一条请求进来几秒后自动开跑':
    'Patrol idle: auto routing waits for real traffic; the first request starts a pass within seconds',
  '上一轮轮巡 {m} 分钟前完成：成功 {ok} / 共 {n} 条。下一轮按节奏自动开始':
    'Last patrol finished {m}m ago: {ok} of {n} succeeded. The next pass starts on schedule',
  '实时分样本 {n}/5': 'Real-score samples {n}/5',
  '真实价速比每 10 分钟一窗，窗口内至少 5 单才开始判漂移；探针开工全量 + 每小时 Lite 负责基础分':
    'Real price-per-speed is windowed every 10 minutes; drift needs at least 5 live requests. Probes set the baseline: one full pass at kickoff, then hourly lite rounds.',
  '真实价速比比 {n} 小时基线贵/便宜的幅度；差出 30% 自动改派':
    'How much the real price-per-ms deviates from the {n}-hour baseline; at 30% traffic is re-dispatched automatically.',
  '综合价速比（成本 ÷ 总耗时）比 {n} 小时基线的漂移；差出 30% 自动改派':
    'Composite price-per-speed (cost ÷ total wall time) vs the {n}-hour baseline; at 30% traffic is re-dispatched automatically.',
  '真实总耗时（首字+吐字）比 {n} 小时基线的漂移；慢出 30% 自动改派':
    'Real total wall time (TTFT + generation) vs the {n}-hour baseline; at 30% slower, traffic is re-dispatched automatically.',
  '吐字': 'Tokens/s',
  '漂移 {n}': 'Drift {n}',
  '漂移 {n}（仅监视）': 'Drift {n} (monitor only)',
  '比基线慢 {n}%': '{n}% slower than baseline',
  '比基线慢 {n}%（仅监视）': '{n}% slower than baseline (monitor only)',
  '比基线{n}': '{n} vs baseline',
  '与基线持平': 'On par with baseline',
  '持平': 'on par',
  '慢 {n}%': '{n}% slower',
  '快 {n}%': '{n}% faster',
  ' · 仅监视 {name}（未开自动路由，不改派）':
    ' · monitoring {name} only (auto routing is off, nothing is re-dispatched)',
  '实时 {n}': 'Realtime {n}',
  '，降级 {n} 条': ', {n} demoted',
  '已由自动路由接管': 'Taken over by auto routing',
  '自动路由开着时定时探针不跑，改由轮巡接管（方案见下方说明）；关掉自动路由后这里自动恢复生效':
    'While auto-route is on the scheduled probe stands down and the patrol takes over (see the note below). This resumes when you turn auto routing off.',
  '· 客户端点 AutoThink = 开，点别的模型 = 关（客户端的点名会覆盖上面这个开关）':
    '· pick AutoThink in the client to turn it on, any other model to turn it off (the client’s pick wins over this switch)',
  '网关模型清单里一直摆着一个 AutoThink，其余是全场模型。客户端点 AutoThink = 打开自动路由；点别的模型 = 关掉自动路由，就派那一个。所以在本机换档不用反复改 Key':
    'The gateway model list always carries an AutoThink next to the full pool. Picking AutoThink turns auto routing on; picking any other model turns it off and dispatches exactly that model — no more editing keys back and forth on this machine.',
  '客户端停在 {name}': 'client last picked {name}',
  '客户端拉了模型清单后选了 {name}：那一下等于关掉自动路由、就派这个模型。点旁边的叉回到「谁都不钉」':
    'The client listed models and picked {name}: that turns auto routing off and dispatches this model. Click the cross to unpin.',
  '解除：让客户端下一次选什么就派什么，不再钉在这一个':
    'Unpin: from now on whatever the client picks gets dispatched',
  '已解除：客户端下次选什么就派什么': 'Unpinned: whatever the client picks next gets dispatched',
  '探测间隔不能是负数': 'Probe interval cannot be negative',
  '一键接管': 'Take over',
  '权限在决策侧重之上：接管后客户端要什么模型都无所谓': 'Sits above the decision basis: once taken over, whatever model the client asks for is irrelevant',
  '自动路由功能介绍': 'About auto routing',
  '自动路由正在把全部请求派给这个模型（当前档位下全场最优）':
    'Auto routing is dispatching all requests to this model (best across the pool under the current basis)',
  '故障转移': 'Failover',
  '外部监控上报了真实故障（探针没测到也以监控为准），已故障转移；保持期过后若仍是全场第一会自动提回':
    'The external monitor reported a real failure (monitor wins even if probes saw nothing); traffic was failed over. It re-enters automatically after the hold expires if still ranked first.',
  '接管后，不管客户端请求哪个模型、怎么切模型，网关都只派给当前决策档位下全场最优的那一个模型——不分站点、不分分组、不分来自哪个站。若新模型只比现役好一点点（不到 15%），不切换：反复横跳对用户的干扰比那点收益大，只有明显更优或现役下线才换。免费入口不受影响。\n\n探针：开着自动路由时定时探针不跑，改由轮巡接管——来真实流量先全量拍一轮，之后每轮 Lite 续拍，静默时不探（完整方案在探针页）。':
    'Once taken over, whichever model the client asks for — and however it switches — the gateway dispatches only to the single best model under the current decision basis, regardless of site, group or origin. A new champion only marginally better than the incumbent (under 15%) is ignored: flapping disturbs users more than the tiny gain, so it switches only on a clear win or when the incumbent goes offline. Free-pool entries are unaffected.\n\nProbing: while auto-route is on the scheduled probe stands down and the patrol takes over — first round is full, later rounds are Lite, nothing runs while idle (full scheme on the probe page).',
  '开启后网关无视客户端请求的模型名，始终把请求派给当前决策档位下全场最优的模型。免费入口不受影响。':
    'When on, the gateway ignores the requested model name and always dispatches to the best model across the whole pool under the current decision basis. Free-pool entries are unaffected.',
  '开启后，不管客户端请求哪个模型、怎么切模型，网关都只派给当前决策档位下全场最优的那一个模型——不分站点、不分分组、不分来自哪个站。若新模型只比现役好一点点（不到 15%），不切换：反复横跳对用户的干扰比那点收益大，只有明显更优或现役下线才换。':
    'Once on, whichever model the client asks for — and however it switches — the gateway dispatches only to the single best model under the current decision basis, regardless of site, group or origin. A new champion only marginally better than the incumbent (under 15%) is ignored: flapping disturbs users more than the tiny gain, so it switches only on a clear win or when the incumbent goes offline.',
  '正在使用': 'Now using ',
  '自动路由已接管：不管客户端要什么模型，都只派当前档位下全场最优的那个':
    'Auto routing took over: whatever model the client asks for, only the best one under the current basis is dispatched',
  '自动路由已关闭：网关恢复按客户端请求的模型派活':
    'Auto routing off: the gateway dispatches by the requested model again',
  '加入自动路由：勾选后自动路由只在勾选的模型里挑；一个都不勾 = 全场都参选':
    'Add to auto routing: when checked, auto routing picks only among checked models; none checked = all models compete',
  '已加入自动路由：自动路由只在勾选的模型里挑。点击移出':
    'In auto routing scope: only checked models compete. Click to remove',
  '已加入自动路由：只在勾选的 {n} 个模型里挑':
    'Added: auto routing now picks only among {n} checked model(s)',
  '已移出，还在勾选的 {n} 个模型里挑':
    'Removed; still picking among {n} checked model(s)',
  '已移出：没有勾选的模型 = 全场都参选':
    'Removed: no models checked = all models compete again',
  '接管范围：{n} 个勾选模型，其余不参选':
    'Takeover scope: {n} checked model(s), the rest are excluded',
  '没有勾选的模型 = 回到全场。去智能决策页每个模型组上的加号增减':
    'No checked models = full pool again. Use the plus button on each model group in the decision page',
  '；自动路由接管中，已按新档位重选最优模型':
    '; auto routing is active and re-picked the best model under the new basis',
  '这一单是被自动路由改派的，不是客户端真的点名了这个模型':
    'This request was re-routed by auto routing — the client did not actually name this model',
  '接管': 'auto',
  '决策侧重已切到「{mode}」，下面的排序和网关选站都跟着变了':
    'Decision basis switched to "{mode}" — both the ranking below and gateway site selection follow it',
  // 看板顶部结论句：用哪个站、按哪档算的、那个档的关键数字
  '选用{provider}的 {model}，按{basis}算{verdict}：{metric}':
    'Picked {provider} for {model} — {verdict} on {basis}: {metric}',
  '最划算': 'best value',
  '最快': 'fastest',
  '/百万 token': '/Mtok',
  '换一个模型看结论': 'Switch to another model',
  '本机未被忽略的模型': 'Models on this machine (ignored ones excluded)',
  '现在没有可用供给': 'no usable supply right now',
  '没有可用供给': 'no usable supply',
  '{n} / {total} 条供给可用': '{n} / {total} supplies usable',
  '{n} 条可用': '{n} usable',
  '只改这句结论的算法，不改网关派活': 'Changes only how this sentence is computed — routing is untouched',
  '看板结论句改按「{mode}」算（网关派活没变）': 'Headline now uses "{mode}" (routing unchanged)',
  // 看板顶部第二句：全场冠军行
  '在全部模型中，{provider}的 {model} 按{basis}算{verdict}：{metric}':
    'Across all models — {verdict} on {basis}: {provider} for {model}, {metric}',
  '只改这句全场冠军的算法，不影响上面那句': 'Changes only this champion line — the sentence above is untouched',
  '全场冠军改按「{mode}」算': 'Champion line now uses "{mode}"',
  // 决策页视图档位（完整 / 简洁）：页顶二段切换
  '页面显示密度': 'Page density',
  '显示': 'View',
  '完整': 'Full',
  '简洁': 'Simple',
  '完整版：决策侧重、门禁、算法说明、每个模型的全部候选与每一列都摆出来':
    'Full: decision basis, gates, algorithm notes and every candidate column for every model',
  '简洁版：只留每个模型一行（当前选、有效成本、首字、状态），点一行才展开候选；门禁与算法说明等设置项收起':
    'Simple: one line per model (current pick, effective cost, first token, status); click a line for the candidates. Gates and algorithm notes fold away',
  '只显示结论，点任意一行展开该模型的完整候选':
    "Conclusions only — click any line for that model's full candidate table",
  '全部设置与每一列都在，想省心可以切到简洁':
    'Everything is out — switch to Simple if you want it quieter',
  '更多设置（门禁、算法说明、锁定转移、合并与忽略）':
    'More settings (gates, algorithm notes, lock failover, merge & ignore)',
  '点一下展开这个模型的全部候选（价格 / 质量 / 延迟 / 排序分 / 状态都在展开后的表里）':
    'Click to expand every candidate for this model (price, quality, latency, route score and status live in the table below)',
  '这个模型一共 {n} 条候选供给，其中 {ok} 条当前准入通过':
    '{n} candidate supplies for this model, {ok} passing admission right now',
  '{ok}/{n} 条可用': '{ok}/{n} usable',
  '已切到简洁版：每个模型一行，点一行才展开候选；完整版随时点回来':
    'Switched to Simple: one line per model, click a line for candidates. Switch back to Full anytime',
  '已切回完整版': 'Switched back to Full',
  // 决策侧重档位名（core/gateway/decision-mode.js 的 label/hint）：这排胶囊在简洁版里是
  // 页顶第一行，英文界面若露出中文会很显眼。站点名、分组名、模型名属于用户数据，不在此列。
  '性价比': 'Value',
  '价格': 'Price',
  '首字速度': 'First-token speed',
  '实速（只信真实流量）': 'Real speed (real traffic only)',
  '流畅度': 'Smoothness',
  '价格 ÷ 质量': 'price ÷ quality',
  '名义单价': 'list price',
  '真实首字（没有就退回探针）': 'real TTFT, else probe',
  '真实首字，无样本即淘汰': 'real TTFT only; no samples = out',
  '首字 + 吐字速度（一屏回答要多久）': 'TTFT + tok/s (how long one screen takes)',
})

// 免费页
Object.assign(EN, {
  '免费': 'Free',
  '额度与积分': 'Quotas & credits',
  '免费额度与平台积分，不参与付费比价': 'Free quotas and platform credits — excluded from paid comparison',

  '<b>免费池独立于付费比价</b><span class="desc" style="display:block;margin-top:2px">这里的供给不参与「最便宜」判断和自动选站。只有你在客户端写 <code>free/</code> 前缀，或把地址换成 <code>/free/v1</code> 时才会用到。</span>':
    '<b>The free pool is separate from paid comparison</b><span class="desc" style="display:block;margin-top:2px">Nothing here takes part in "cheapest" ranking or automatic site selection. It is only used when your client sends a <code>free/</code> model prefix, or points at <code>/free/v1</code>.</span>',

  '中转站免费模型': 'Free relay models',
  '平台积分': 'Platform credits',
  '可用供给': 'Usable',
  '平均指纹': 'Avg fingerprint',
  '平均首字': 'Avg TTFT',
  '剩余额度': 'Remaining',
  '模型': 'Model',
  '站点': 'Site',
  '分组': 'Groups',
  '配额': 'Quota',
  '指纹': 'Fingerprint',
  '首字': 'TTFT',
  '状态': 'Status',

  '还没有免费模型': 'No free models yet',
  '去「站点」页点「导入倍率」，实际价为 0 的模型会自动出现在这里。':
    'Open Sites and click "Import ratios" — models priced at 0 will show up here automatically.',
  '去站点导入': 'Import from sites',
  '免费模型是探针最有价值的场景：没人会白送，最常见的偷工方式是拿小模型冒充大模型。 指纹低于 100% 的那几行值得点开看看。':
    'Free models are where probing matters most: nobody gives things away for free, and the usual trick is serving a smaller model. Rows below 100% fingerprint are worth a look.',

  '还没有连接平台': 'No platform connected',
  '平台积分可以来自 WorkBuddy、Trae 等 Agent 平台。连接后能自动读模型目录、剩余积分与重置时间。':
    'Platform credits can come from agents like WorkBuddy or Trae. Once connected, the model catalogue, remaining credits and reset time are read automatically.',
  '连接功能开发中': 'Connector in progress',

  '免费额度有两个来源': 'Free quota comes from two places',
  '① 中转站的免费模型': '1) Free models on relay sites',
  '② 平台的免费积分': '2) Free credits on agent platforms',
  '去「站点」页点「导入倍率」，实际价为 0 的模型会自动出现在这里':
    'Open Sites and click "Import ratios" — models priced at 0 appear here automatically',
  '连接 WorkBuddy、Trae 等平台，或手动填一个额度':
    'Connect WorkBuddy, Trae and similar platforms, or enter a quota manually',
})

// 免费页 · 闸门原因与平台卡片（web/free-relay.js、web/free-platform.js、core/pricing/rank-free.js）
Object.assign(EN, {
  '超出配额': 'Over quota',
  '额度用尽': 'Quota used up',
  '未探测': 'Not probed',
  '评分过期': 'Score expired',
  '没有可信样本': 'No usable samples',
  '证据不足': 'Not enough evidence',
  '花费': 'Spend',
  '识别系别': 'Detect type',
  '识别系别：用站点令牌探测这个站是哪一系（one-api / new-api / Sub2API）。匿名探测不出的站，带令牌再试一次往往就能识别': 'Detect type: probe which type this site is (one-api / new-api / Sub2API) with its token. Sites that fail anonymous probing often succeed with a token',
  '用站点令牌探测这个站是哪一系（one-api / new-api / Sub2API）。匿名探测不出的站，带令牌再试一次往往就能识别': 'Detect which type this site is (one-api / new-api / Sub2API). Sites that fail anonymous probing often succeed with a token',
  '余额合计': 'Total balance',
  '读不到账单': 'No bill',
  '{n} 个站点账单': 'Bills from {n} sites',
  '站点未提供账单接口或令牌无效': 'Site has no billing API or the token is invalid',
  '花费合计': 'Total spend',
  '余额': 'Balance',
  '全部站点': 'All sites',
  '只看这个站': 'Show only this site',
  '余额合计（{sym}，其他币种按汇率折算）': 'Total balance ({sym}, other currencies converted)',
  '该站余额（{sym}）': 'Site balance ({sym})',
  '各站花费（堆叠）': 'Spend by site (stacked)',
  '该站每日花费': 'Daily spend for this site',
  '默认站单价': 'Default site unit price',
  '令牌尾号': 'Token tail',
  '「令牌」是站点后台的登录凭证，一次填好整站通用，用来读余额、公告和分组': 'The token is the site login credential — fill it once per site for balance, announcements and groups',
  '未填站点令牌': 'No site token',
  '今天': 'Today',
  '本周': 'This week',
  '本月': 'This month',
  '模型消费 / 实际消费': 'Model spend / actual spend',
  '模型消费': 'Model spend',
  '实际消费': 'Actual spend',
  '置信度高': 'high confidence',
  '置信度中': 'medium confidence',
  '置信度低（样本少）': 'low confidence (few samples)',
  '最近证据': 'Latest evidence',
  '最近一次有效证据（探针或真实调用）': 'Most recent evidence (probe or real call)',
  '探针：': 'probe: ',
  // 不可用的原因。「冷却」只留给上游账号真的在冷却（限流）；余额不足是账单问题
  '额度不足': 'Out of credit',
  '余额不足': 'Out of balance',
  '余额不足 · 请充值': 'Out of balance — top up',
  '余额不足 · 等确认恢复': 'Out of balance — awaiting confirmation',
  '单次请求超限': 'Request too large',
  '单次预算超限': 'Request over budget',
  '上游账号冷却中': 'Upstream account cooling down',
  '该分组没有这个模型': 'Model not in this group',
  '不支持该协议': 'Protocol not supported',
  '临时改道': 'Detoured',
  '限流中': 'Rate limited',
  '模型不可用': 'Model unavailable',
  '失败率过高': 'Failure rate too high',
  '暂时不可用': 'Temporarily unavailable',
  '冷却中': 'cooling down',
  // 窗口到了但还没有成功证据：路由仍然不放行
  '等确认恢复': 'waiting for confirmation',
  '等探测确认': 'waiting for a probe',
  '指纹不符': 'Fingerprint mismatch',
  '输出截断': 'Output truncated',
  '低于门槛': 'below the 80% floor',
  '未截断': 'not truncated',
  '未设置配额': 'No quota set',
  '每天重置': 'Resets daily',
  '每月重置': 'Resets monthly',
  '即将重置': 'Resetting soon',
  '默认': 'Default',

  '用量已经超过这个窗口的上限，等重置后再用': 'Usage already exceeds this window — wait for the reset',
  '这个窗口的免费额度已经用完': 'The free quota for this window is used up',
  '还没有探测记录，免费站不能靠猜': 'Never probed — a free site is not worth guessing about',
  '上次探测太久远，先重新探测再放行': 'Last probe is too old — probe again before routing',

  '已连接平台': 'Connected',
  '账号': 'Accounts',
  '剩余积分': 'Credits left',
  '今日已签': 'Checked in today',
  '已连接': 'Connected',
  '未连接': 'Not connected',
  '尚未连接': 'Not connected yet',
  '签到': 'Check in',
  '刷新': 'Refresh',
  '连接': 'Connect',
  '连接后自动读取模型目录、剩余积分与重置时间。':
    'Once connected, the catalogue, remaining credits and reset time are read automatically.',
})

// 免费页 · 带变量的模板与两处长句
Object.assign(EN, {
  '预计撑最久': 'Lasts longest',
  '免费模型是探针最有价值的场景：没人会白送，最常见的偷工方式是拿小模型冒充大模型。指纹不到 100% 的那几行值得点开看看。':
    'Free models are where probing matters most: nobody gives things away for free, and the usual trick is serving a smaller model. Rows below 100% fingerprint are worth a look.',
  '{n} 个账号 · 剩 {r} {unit}': '{n} account(s) · {r} {unit} left',
  '{when}已用 {used}/{limit} {unit}': '{used}/{limit} {unit} used {when}',
  '下次重置：{v}': 'Next reset: {v}',
  '{n} 分钟后': 'in {n} min',
  '{n} 小时后': 'in {n} h',
  '本月': 'this month',
  '今日': 'today',
})

// 免费页 · 平台侧提示
Object.assign(EN, {
  '这个平台还没有账号': 'This platform has no account yet',
  '今天已经签过了': 'Already checked in today',
  '签到成功': 'Checked in',
  '签到成功，+{n}': 'Checked in, +{n}',
  '签到失败': 'Check-in failed',
  '已刷新': 'Refreshed',
  '账号池与自动连接还在做，先用「手动添加」': 'Account pool and auto-connect are still in progress — use manual entry for now',
})

// 免费页 · 平台侧「手动添加」表单
Object.assign(EN, {
  '平台积分可以来自 WorkBuddy、Trae 等 Agent 平台。自动连接还在做，现在可以先手动记一个额度。':
    'Platform credits can come from agents like WorkBuddy or Trae. Auto-connect is still in progress — you can record a quota manually for now.',
  '手动添加': 'Add manually',
  '连接平台': 'Connect platform',
  'WorkBuddy / Trae 自动连接开发中': 'WorkBuddy / Trae auto-connect is in progress',
  '添加一个平台': 'Add a platform',
  '只记额度也能用：能算「还能撑几天」、到期前提醒你。自动读取模型目录要等连接器。':
    'Recording just the quota is still useful: it estimates days left and warns you before it runs out. Reading the catalogue automatically needs a connector.',
  '平台名': 'Platform name',
  '额度上限': 'Quota limit',
  '单位': 'Unit',
  '积分': 'credits',
  '窗口': 'Window',
  '每天': 'Daily',
  '每月': 'Monthly',
  '先填一个平台名': 'Enter a platform name first',
  '已添加「{name}」': 'Added "{name}"',
})

Object.assign(EN, {
  // 额度单位可能不是积分（次 / token），所以标题用「剩余额度」而不是「剩余积分」
  '剩余额度': 'Quota left',
})

Object.assign(EN, {
  '常用站点': 'Common sites',
  '常用平台': 'Common platforms',
  '先选一个平台或填个名称': 'Pick a platform or enter a name first',
  '（手动填写）': '(fill in manually)',
})

// 平台连接（OAuth 轮询）
Object.assign(EN, {
  '先添加一个平台': 'Add a platform first',
  '平台没有返回授权地址': 'The platform did not return an authorisation URL',
  '已打开授权页，完成后会自动回来': 'Authorisation page opened — this will update automatically',
  '已连接': 'Connected',
  '授权超时，重新点一次「连接」': 'Authorisation timed out — click Connect again',
  '账号池还在做，先一个账号够用': 'Account pool is still in progress — one account is enough for now',
})

Object.assign(EN, {
  '实验性': 'Experimental',
  '自动连接使用平台未公开接口，可能随平台升级失效':
    'Auto-connect uses an undocumented platform API and may break when the platform updates',
})

// 站点级令牌与余额
Object.assign(EN, {
  '站点余额': 'Site balance',
  '一个后台账号一套，整站通用': 'One per backend account — shared by the whole site',
  '「令牌」在站点卡片上（不在 Key 上）——它是站点后台的登录凭证，一个后台账号填一次，整站通用。获取：登录后台 → F12 → Network → 点任意 <code>/api/v1/</code> 请求 → 复制 Request Headers 里的 <code>Authorization</code>（去掉 <code>Bearer </code> 前缀）。令牌会过期，失效后重新复制。':
    'The token lives on the site card, not on individual keys — it is the backend login credential, entered once per backend account and shared by the whole site. To get it: log in → F12 → Network → click any <code>/api/v1/</code> request → copy <code>Authorization</code> from Request Headers (drop the <code>Bearer </code> prefix). Tokens expire; copy a fresh one when they do.',
})

Object.assign(EN, {
  '识别分组': 'Detect groups',
  '从站点后台的令牌列表读出每把 Key 属于哪个分组，自动按各自的分组应用倍率':
    'Reads each key\u2019s group from the site\u2019s token list and applies that group\u2019s rate',
})

Object.assign(EN, {
  '需要先填「令牌」。从站点后台的令牌列表读出每把 Key 属于哪个分组，按各自的分组自动应用倍率':
    'Needs a site token first. Reads each key\u2019s group from the site token list and applies that group\u2019s rate.',
})

Object.assign(EN, {
  '免费池只收「实际价为 0」的模型。分组名叫「免费」但价格没填的，不算——空不等于 0。':
    'The free pool only takes models whose actual price is 0. A group named "free" with an empty price does not count — blank is not zero.',
  '去「比价」页把它的输入/输出价填 0，或直接点「标为免费」；也可以先「导入倍率」，实际价算下来是 0 的会自动进来。':
    'Set its input/output price to 0 on the Pricing page, or click "Mark free". You can also import ratios first — anything that works out to 0 lands here automatically.',
  '去比价页标免费': 'Mark free on Pricing',
  '去站点导入倍率': 'Import ratios on Sites',
  '标为免费': 'Mark free',
  '把输入/输出价都设为 0，这条就进免费池（不进比价和自动选站）':
    'Sets input and output price to 0 — this supply moves to the free pool and leaves paid comparison.',
})

// 平台侧内置卡片与参数说明
Object.assign(EN, {
  '添加': 'Add',
  '添加并连接': 'Add & connect',
  '参数怎么填': 'How to fill the fields',
  '平台给的总量，写数字就行（20、100、500000）': 'Total amount the platform gives — just the number (20, 100, 500000)',
  '平台按「次」给就选次，按积分就选积分，按 token 就选 token；拿不准选积分':
    'Pick the unit the platform uses — requests, credits or tokens. When unsure, use credits.',
  '每天重置选「每天」，每月重置选「每月」': 'Choose Daily if it resets every day, Monthly if it resets every month',
  '随便起，只用于你自己识别': 'Any name — it only helps you recognise the card',
  '想让程序自动读额度就用「连接」（WorkBuddy / CodeBuddy 支持）；其余平台先手动记，用完了自己更新':
    'Use Connect when you want the tool to read the quota automatically (WorkBuddy / CodeBuddy). For the rest, record it manually and update it when it runs out.',
  '手动添加一个不在列表里的平台': 'Add a platform that is not listed',
})

Object.assign(EN, {
  '额度是平台给的总量，用完自己更新；想自动读就点「连接」。':
    'The quota is the total the platform gives — update it yourself as it drains. Use Connect if you want it read automatically.',
})

Object.assign(EN, {
  '等待授权… 已 {s} 秒': 'Waiting for authorisation… {s}s',
  '已打开授权页，完成后这里会自动更新。': 'Authorisation page opened — this updates automatically when you finish.',
  '最近状态：': 'Latest status: ',
  '重新打开授权页': 'Reopen authorisation page',
  '已重新打开授权页': 'Authorisation page reopened',
  '已取消等待': 'Stopped waiting',
})

Object.assign(EN, {
  '诊断': 'Diagnose',
  '把平台接口的原始返回复制出来，字段对不上时用':
    'Copies the raw platform responses so field mismatches can be diagnosed',
  '诊断信息已复制，发给开发者就能定位': 'Diagnostics copied — send it over to get this fixed',
  '复制失败，诊断信息已打印到控制台': 'Copy failed — diagnostics printed to the console',
})

Object.assign(EN, {
  '剩余 {n} {unit}': '{n} {unit} left',
})

// 监控页
Object.assign(EN, {
  '监控': 'Monitor',
  '余额与变动': 'Balance & changes',
  '余额趋势、倍率变动与上游公告': 'Balance trend, rate changes and upstream notices',
  '正在读取监控数据…': 'Loading monitor data…',
  '第一次打开会现采一轮，稍等一下。': 'The first open runs one collection round — give it a moment.',
  '还没有中转站': 'No upstream sites yet',
  '监控会定时读每个站的余额、倍率与公告。先去「站点」页添加一个。':
    'Monitoring periodically reads each site\u2019s balance, rates and notices. Add one on the Sites page first.',
  '去添加站点': 'Add a site',
  '有余额数据': 'with balance data',
  '总余额': 'Total balance',
  '今日花费': 'Spend today',
  '按当前价估算': 'estimated at current prices',
  '24 小时变动': 'Changes (24h)',
  '倍率 / 价格': 'rates / prices',
  '未读告警': 'Unread alerts',
  // 余额告警条（KPI 下方那条实心红）
  '余额告警 · {n} 个站点低于阈值': 'Balance alert · {n} site(s) below threshold',
  '余额见底会直接断供，尽快充值': 'Once it hits zero the site stops serving — top up soon',
  '阈值 {amount}': 'threshold {amount}',
  '已用尽': 'depleted',
  '看这个站的卡片': 'Jump to this site\u2019s card',
  '还没有余额数据': 'no balance yet',
  '最低：{name} {amount}': 'Lowest: {name} {amount}',
  '余额概览': 'Balance overview',
  '还没有同步到余额。点右上角「立即同步」跑一轮。':
    'No balance collected yet — hit "Collect now" to run a round.',
  // 图例符号是动态的（显示币种），用 {sym} 占位符；旧的整串 key 已对不上当前文案
  '总余额（{sym}，其他币种按汇率折算）': 'Total balance ({sym}; other currencies converted at the current rate)',
  '≈ ¥{cny}（按汇率折算）': '≈ ¥{cny} at the current rate',
  '余额币种，读余额时按站点接口自动判断，可手动纠正': 'Balance currency — auto-detected from the site API, override if wrong',
  '显示币种': 'Display currency',
  '价格单位': 'Price unit',
  '价格单位已切换': 'Price unit switched',
  '因中转站模板原因，美元人民币实际 1:1。特设 R dollar（R$）为真实美元，方便填写国外模型价格：币种选 R.Dollar 填官方美元价，系统按汇率折成站内价计费。':
    'Relay templates bill US$ and ¥ 1:1. R$ (R.Dollar) means real US dollars for foreign model prices: pick R.Dollar, enter the official USD price, and the gateway converts it at the exchange rate.',
  '站内 $ 与人民币 1:1；R$（真实美元）按汇率折算，切过去所有价格变小（除以汇率）':
    'In-site $ is 1:1 with ¥; R$ (real USD) is converted at the exchange rate — switching to R$ divides every price by the rate.',
  '拖动调整分组顺序（改价格不会改变分组顺序）':
    'Drag to reorder model groups — price edits never change the group order',
  '分组顺序已保存（改价格不会再打乱它）':
    'Group order saved — price edits will no longer shuffle it',
  '只影响价格显示，不影响比较口径（比较一律按美元）': 'Display only — comparisons always use USD',
  '只影响人民币标价/展示的折算': 'Only used to convert CNY prices for display',
  '显示币种已切换': 'Display currency switched',
  '每日花费（估）': 'Daily spend (est.)',
  '余额与花费趋势': 'Balance and spend trend',
  '只同步这个站': 'Collect this site only',
  '只采这个站': 'Collect this site',
  '无数据': 'no data',
  '最近倍率变动': 'Recent rate changes',
  '同步完成，已按新倍率更新 {n} 条价格': 'Sync complete — {n} prices updated to the new rate',
  '还没有变动。第一次同步只记基线，之后才开始比较。':
    'No changes yet — the first collection only records a baseline.',
  '低于阈值 {amount}': 'below threshold {amount}',
  '还没读到模型价': 'prices not read yet',
  '{n} 个模型有原厂价': '{n} models with vendor-official prices',
  '还没读到分组倍率': 'No group rates yet',
  '站点余额与分组': 'Site balances & groups',
  '分组倍率来自站点公布的可用渠道': 'Group rates come from the channels the site publishes',
  '告警动态': 'Alert feed',
  '{n} 条未读': '{n} unread',
  '还没有告警。余额低于阈值、倍率变化、同步失败都会记在这里。':
    'No alerts yet — low balance, rate changes and failed collections are recorded here.',
  '上游公告': 'Upstream notices',
  '还没有读到公告。多数站点是公共接口，加了站点就会自动拉。':
    'No notices yet — most sites expose them publicly, so they arrive once a site is added.',
  '同步设置': 'Collection settings',
  '立即同步': 'Sync now',
  '同步间隔（分钟，0 = 关闭）': 'Sync interval (minutes, 0 = off)',
  '余额告警阈值（¥，0 = 不告警）': 'Low-balance threshold (¥, 0 = off)',
  '同步只读站点公开/后台数据，不打真实对话请求，所以可以比探针勤。 余额要走站点后台接口，需要先在「站点」页填「令牌」。':
    'Collection only reads public or backend data and never sends a real chat request, so it can run more often than probes. Balances come from the site backend API — fill in the site token first.',
  '耗时': 'Latency',
  '结果': 'Result',
  '上次同步 {ago}': 'Last sync {ago}',
  '还没有同步过': 'never collected',
  '拖动这张卡片调整顺序': 'Drag to reorder',
  '放到上一页': 'Move to previous page',
  '放到下一页': 'Move to next page',
  '已暂停': 'Paused',
  '暂停这个站点：不进比价、决策、探针和同步': 'Pause this site: excluded from pricing, routing, probes and sync',
  '恢复这个站点': 'Resume this site',
  '打开站点后台': 'Open site dashboard',
  '免费 {n}': 'Free {n}',
  '免费模型：{list}': 'Free models: {list}',
  '忽略模型': 'Ignored models',
  '放行总控': 'Access control',
  '放行总控：管理模型放行、忽略与同写法合并；全局生效，不参与比价、决策、路由和探针':
    'Access control: manage model access, ignores and same-model merges; applies globally',
  '忽略后不再参与比价、智能决策、探针和网关': 'Ignored models are excluded from pricing, routing, probes and the gateway',
  '勾上的模型不再参与比价、智能决策、探针和网关；随时可以取消勾选恢复。':
    'Checked models are excluded from pricing, routing, probes and the gateway. Uncheck anytime to restore.',
  '{n} / {total} 个模型': '{n} / {total} models',
  '{n} 个站': '{n} sites',
  '已不在榜单里': 'no longer ranked',
  '已忽略 {name}': 'Ignored {name}',
  '已恢复 {name}': 'Restored {name}',
  '已显示 {name}': 'Shown {name}',
  '已显示': 'Shown',
  '点左边的模型组，在右边逐个开关：灰「已忽略」不参与比价、决策、探针和网关；橙黄「已显示」在用。':
    'Pick a model group on the left, toggle models on the right: grey Ignored is excluded from pricing, decisions, probes and the gateway; orange Shown is in use.',
  '点一个模型组，看里面的模型。': 'Pick a model group to see its models.',
  '整组忽略': 'Ignore all in group',
  '全部显示': 'Show all',
  '{n} 个模型 · 已忽略 {m}': '{n} models · {m} ignored',
  '已显示': 'Shown',
  '点击忽略：不参与比价、决策、探针和网关':
    'Click to ignore: excluded from pricing, decisions, probes and the gateway',
  '点击显示：恢复参与比价、决策、探针和网关':
    'Click to show: back into pricing, decisions, probes and the gateway',
  '刷新': 'Refresh',
  '已刷新': 'Refreshed',
  '自动刷新': 'Auto refresh',
  '每 15 秒自动刷新一次': 'Refresh every 15 seconds',
  '自动刷新已打开（15 秒）': 'Auto refresh on (15s)',
  '自动刷新已关闭': 'Auto refresh off',
  '勾上的模型不再参与比价、智能决策、探针和网关；点厂牌可整组勾选，随时取消。':
    'Checked models are excluded from pricing, routing, probes and the gateway. Click a vendor row to toggle the whole group.',
  '{n} 个模型': '{n} models',
  '已忽略「{name}」全部模型': 'Ignored every {name} model',
  // ---- 同模型合并
  '同模型合并': 'Merged model names',
  '把同一个模型的不同写法归到一起（少个 v、点写成横线、带日期尾巴）':
    'Treat different spellings of one model as the same model',
  '同一个模型在不同站写法不一（少个 v、点写成横线、带日期尾巴）时，网关会把它们当成两个模型。已归并的名字在比价、智能决策和网关模型清单里当作同一个模型。写给上游的模型名不受影响。':
    'When sites spell the same model differently (missing v, dash instead of dot, date suffix), the gateway counts them as two models. Merged spellings count as one in pricing, routing and the gateway model list. The name sent upstream is unchanged.',
  '已归并': 'Merged',
  '疑似还没合并': 'Possibly the same model',
  '这些名字差在 -thinking / -preview / -highspeed / -high / -low / -medium 这类尾巴上：可能只是叫法不同，也可能是真的不同型号（高速版常贵一倍）。确认价格后再合。':
    'These differ only by suffixes like -thinking / -preview / -highspeed: maybe just another name, maybe a genuinely different (often pricier) tier. Check the price before merging.',
  '没有需要归并的名字：每个模型在名下都只有一种写法。':
    'Nothing merged: every model has exactly one spelling.',
  '没有疑似未合并的写法。': 'No likely duplicates.',
  '{n} 种写法 · {s} 个站': '{n} spellings · {s} sites',
  '{n} 个模型 · {m} 种写法': '{n} models · {m} spellings',
  '拆开': 'Split',
  '手动': 'manual',
  '合并成一个': 'Merge into one',
  '已在此组': 'already here',
  '可能不同价': 'price may differ',
  '高速版/极速版通常单独计价，合并前先确认价格':
    'High-speed tiers are usually priced separately — check before merging',
  '让它自成一档，不再和别的写法合并': 'Keep this spelling separate',
  '已合并 {n} 种写法': 'merged {n} spellings',
  '这些站里同一个模型有 {n} 种写法，已合并成一行比价':
    'This model is listed under {n} spellings; they are compared as one row',
  '已合并 {n} 种写法到「{name}」': 'Merged {n} spellings into “{name}”',
  '已拆开 {name}，它不再和别的写法合并': 'Split {name}: it no longer merges with other spellings',
  '已恢复 {name} 的自动归并': 'Restored automatic merging for {name}',
  '已清空所有手动合并，全部回到自动归并': 'Cleared manual merges; everything is automatic again',
  '当前有 {n} 条手动合并。': '{n} manual merge(s).',
  '全部恢复自动': 'Reset all to automatic',
  '该站写作 {name}': 'this site spells it {name}',
  '合并 {n} 种写法': 'merged {n} spellings',
  '同一个模型的其它写法，改价会一起写进去': 'Other spellings of the same model — editing writes to all of them',
  '其中 {n} 个模型在不同站写法不一（少个 v、点写成横线等），已按同一个模型合并排序——候选里会标出「该站写作…」的那种少数派写法。要调整合并关系，去比价页的「同模型合并」。':
    '{n} model(s) are spelled differently across sites (missing v, dash instead of dot…). They are ranked as one model; minority spellings are marked “this site spells it…”. Adjust the merges on the pricing page → “Merged model names”.',
  '这些站里同一个模型有 {n} 种写法，已合并成一个模型一起排序':
    'This model is spelled {n} ways across these sites; they are ranked as one model',
  // ---- 同模型合并
  '同模型合并': 'Merge model names',
  '把同一个模型的不同写法归到一起（少个 v、点写成横线、带日期尾巴）':
    'Group the different spellings of one model (missing v, dash instead of dot, dated suffix)',
  '同一个模型在不同站写法不一（少个 v、点写成横线、带日期尾巴）时，网关会把它们当成两个模型。已归并的名字在比价、智能决策和网关模型清单里当作同一个模型。写给上游的模型名不受影响。':
    'When sites spell the same model differently (missing v, dash instead of dot, dated suffix), the gateway treats them as two models. Merged names count as one model in pricing, routing and the gateway model list. The name sent upstream is untouched.',
  '已归并': 'Merged',
  '疑似还没合并': 'Probably not merged yet',
  '这些名字差在 -thinking / -preview / -highspeed / -high / -low / -medium 这类尾巴上：可能只是叫法不同，也可能是真的不同型号（高速版常贵一倍）。确认价格后再合。':
    'These differ only by a -thinking / -preview / -highspeed suffix: possibly the same model, possibly a different (often pricier) tier. Check the price before merging.',
  '没有需要归并的名字：每个模型在名下都只有一种写法。':
    'Nothing to merge: every model has a single spelling here.',
  '没有疑似未合并的写法。': 'No likely unmerged spellings.',
  '{n} 种写法 · {s} 个站': '{n} spellings · {s} sites',
  '{n} 种写法': '{n} spellings',
  '拆开': 'Split',
  '手动': 'Manual',
  '合并': 'Merge',
  '用「{name}」': 'Use "{name}"',
  '可能不同价': 'price may differ',
  '高速版/极速版通常单独计价，合并前先确认价格':
    'High-speed tiers are usually priced separately — check the price first',
  '让它自成一档，不再和别的写法合并': 'Keep it separate instead of merging with other spellings',
  '用另一种写法作为合并后的名字': 'Use the other spelling as the merged name',
  '已合并 {n} 种写法到「{name}」': 'Merged {n} spellings into "{name}"',
  '已拆开 {name}，它不再和别的写法合并': 'Split {name}: it no longer merges with other spellings',
  '已恢复 {name} 的自动归并': 'Restored automatic merging for {name}',
  '已清空所有手动合并，全部回到自动归并': 'Cleared all manual merges; back to automatic merging',
  '当前有 {n} 条手动合并。': '{n} manual merges.',
  '全部恢复自动': 'Reset all to automatic',
  '该站写作 {name}': 'this site spells it {name}',
  '合并 {n} 种写法': 'merged {n} spellings',
  '同一个模型的其它写法，改价会一起写进去': 'Other spellings of the same model — editing writes to all of them',
  '其中 {n} 个模型在不同站写法不一（少个 v、点写成横线等），已按同一个模型合并排序——候选里会标出「该站写作…」的那种少数派写法。要调整合并关系，去比价页的「同模型合并」。':
    '{n} model(s) are spelled differently across sites (missing v, dash instead of dot…). They are ranked as one model; minority spellings are marked “this site spells it…”. Adjust the merges on the pricing page → “Merged model names”.',
  '这些站里同一个模型有 {n} 种写法，已合并成一个模型一起排序':
    'This model is spelled {n} ways across these sites; they are ranked as one model',
  '已恢复「{name}」全部模型': 'Restored every {name} model',
  '收起 / 展开': 'Collapse / expand',
  '刚刚': 'just now',
  '手动汇率': 'Manual rate',
  '自动 · {ago}更新': 'Auto · updated {ago}',
  '还没拉取过自动汇率': 'No auto rate fetched yet',
  '刷新汇率': 'Refresh rate',
  '恢复自动': 'Back to auto',
  '汇率已更新（手动）': 'Rate saved (manual)',
  '汇率已更新：1 美元 ≈ {rate} 元': 'Rate updated: 1 USD ≈ {rate} CNY',
  '已恢复自动汇率，下一轮会去拉取': 'Auto rate restored — will fetch on the next round',
  '汇率没更新': 'Rate was not updated',
  '还没采过': 'never',
  '{n} 分钟前': '{n} min ago',
  '{n} 小时前': '{n} h ago',
  '{n} 天前': '{n} d ago',
  '{n} 天': '{n}d',
  '{n} 条': '{n} entries',
  '还有 {n} 个': '{n} more',
  '点开看全部 {n} 个分组': 'Show all {n} groups',
  '收起，只显示前 {n} 个': 'Collapse — show the first {n}',
  '{n} 个模型': '{n} models',
  '正常': 'OK',
  '这个站采完了': 'Site collected',
  '同步完成': 'Synced',
  '同步完成，{n} 个站有问题：{error}': 'Synced — {n} sites had problems: {error}',
  '已全部标记为已读': 'Marked all as read',
  '全部站点': 'All sites',
  '还没有记录': 'Nothing yet',
  // 免费池 · 平台账号与删除
  '删掉这张卡和它的账号记录': 'Remove this card and its accounts',
  '本周期还剩 {n} {unit}': '{n} {unit} left this cycle',
  '本周期还剩 {n}/{total} {unit}': '{n}/{total} {unit} left this cycle',
  '本周期已用满，{r}重置': 'This cycle is used up — resets {r}',
  '套餐容量 {n} {unit}': 'Package capacity {n} {unit}',
  '本周期已用满，{r}重置；包内还剩 {n} {unit}':
    'This cycle is used up; resets {r}. Package still holds {n} {unit}',
  '平台已经删掉了。': 'This platform was removed.',
  '还没有账号。点「连接」授权成功后会自己建一个。':
    'No accounts yet. One is created automatically once “Connect” finishes authorizing.',
  // ZCode：额度在本机客户端里，没有网页授权
  '正在读本机客户端里的登录态…': 'Reading the sign-in state from the local client…',
  'ZCode 额度就在本机客户端里，正在读取…读到就会自动出现在卡片上。':
    'ZCode keeps its quota in the local client. Reading it now — it will appear on the card.',
  '另有赠量 {n} {unit}（按次消耗，不计入本周期）':
    'Plus {n} {unit} in bonus grants (consumed per call, not part of this cycle)',
  // 概览「需要关注」折叠
  '还有 {n} 个站点，展开全部': '{n} more sites — show all',
})

// 监控页站点卡（仿 upstream-ops 渠道卡）
Object.assign(EN, {
  '阈值 · 状态': 'Threshold · status',
  '阈值': 'Threshold',
  '点击修改告警阈值（全站统一一条线，按这个站的额度单位计；0 = 关闭）': 'Click to edit the low-balance threshold (one global line, in this site\'s credit units; 0 = off)',
  '回车保存，Esc 取消；留空 = 不改': 'Enter to save, Esc to cancel; empty = keep current',
  '同步这个站': 'Sync this site',
  '打开站点': 'Open site',
  '未设阈值': 'No threshold',
  '低于阈值': 'Below threshold',
  '模型价': 'Model prices',
  '上次同步': 'Last sync',
})

// 站点页并入监控页后的新文案
Object.assign(EN, {
  '余额与分组': 'Balances & groups',
  '余额趋势、倍率变动与站点管理': 'Balance trend, rate changes and site management',
  '搜索站点名或地址': 'Search by name or URL',
  '显示 {from}-{to}，共 {n} 个': 'Showing {from}-{to} of {n}',
  '{a} / {b}': '{a} / {b}',
  '没有匹配的站点。': 'No matching sites.',
  '上一页': 'Previous',
  '下一页': 'Next',
})

// ------------------------------------------------------------------ 打磨补漏
// 来源：dump-strings 渲染文案 × 词典 diff。@ 类是 title/placeholder 属性文案。
Object.assign(EN, {
  // 站点卡按钮与操作提示
  '模型、分组、价格、密钥，一键同步': 'Models, groups, prices, keys — sync all in one go',
  '从站点读分组，选你买的那个，倍率自动填到下面所有模型': 'Read groups from the site, pick the one you bought, ratios fill in automatically',
  '用管理令牌拉站方用量，和我们的估算对比': 'Pull site-side usage with the admin token and compare with our estimate',
  '站点后台的登录令牌，一次填好整站通用，用来读余额和用量': 'Admin token for the site backend — one per account, used for balance and usage',
  '拖动这张卡片调整顺序': 'Drag to reorder this site',
  '暂停这个站点：不进比价、决策、探针和同步': 'Pause this site: excluded from pricing, decisions, probes and sync',
  '恢复这个站点': 'Resume this site',
  '删除站点': 'Delete site',
  '这把 Key 属于这个分组，点这里换': 'This key belongs to this group — click to change',
  '还没选分组，点这里选（会顺便把倍率填好）': 'No group yet — click to pick one (ratios fill in too)',
  '改这里就是自定义倍率，不影响站点原始值': 'Editing here makes it a custom ratio; the site value stays untouched',
  '恢复成站点公布的倍率': 'Restore the ratio published by the site',
  '按这个模型再建一个分组': 'Duplicate this row into a new group for the same model',
  '删除这个分组': 'Delete this group',
  '删掉这个分组（Key 保留，可重新导入）': 'Delete this group (the key is kept and can re-import it)',
  '删掉这个分组（该分组下的模型记录删掉；挂在这个分组上的 Key 保留，之后在 Key 那行点「选分组」可以重新导入）':
    'Delete this group: its model rows are removed; any key bound to it is kept, and you can re-import the group from that key\u2019s “Pick group” button',
  '同一个模型在另一档套餐里也有时，复制一条单独跟踪（分组归属跟随 Key，行内不可直接改）':
    'Same model also exists in another plan? Copy one row to track it separately (group follows the key; not editable inline)',
  '删掉这个分组（比价页「＋」复制出来的，没挂 Key，别处没有删除入口）':
    'Delete this group (copied from the Pricing page with “+”; no key is bound to it, so this is the only place to remove it)',
  '忽略后不再参与比价、智能决策、探针和网关': 'Once ignored: excluded from pricing, decisions, probes and the gateway',
  '当前按倍率算，切到「价格」才能填': 'Priced by ratio now — switch to "Price" to edit',
  '当前按手填单价算，切到「倍率」才能填': 'Priced by manual unit price — switch to "Ratio" to edit',
  '优先用令牌读「可用渠道」，没有则用模型广场': 'Prefers channels API with a token; falls back to the model plaza',
  '同步间隔（分钟），0 = 关闭': 'Sync interval (minutes), 0 = off',
  '自动同步': 'Auto sync',
  '同步': 'Sync',
  '自动同步间隔（分钟）：只读站点账户余额，不烧 token；0 = 关闭自动同步':
    'Auto-sync interval (minutes): only reads site account balances, no tokens burned; 0 = off',
  '自动同步间隔（分钟）': 'Auto-sync interval (minutes)',
  '自动同步间隔要填 0（关闭）或正数（分钟）': 'Auto-sync interval must be 0 (off) or a positive number of minutes',
  '自动同步间隔最大 1440 分钟（一天一次）；要关就填 0': 'Auto-sync interval maxes out at 1440 minutes (once a day); enter 0 to turn it off',
  '余额告警阈值（美元），0 = 不告警': 'Balance alert threshold (USD), 0 = off',
  '每 15 秒自动刷新一次': 'Auto-refresh every 15s',
  '这把 Key 属于站点的哪个分组，同步模型时会自动带上': 'Which site group this key belongs to; carried into model sync',
  '同步间隔（分钟）': 'Sync interval (min)',
  '告警阈值（$）': 'Alert threshold ($)',
  '月 token 限额（可空）': 'Monthly token limit (optional)',
  'Key 名称，如 Cherry Studio': 'Key name, e.g. Cherry Studio',
  'sk-... 粘贴完整 Key': 'sk-... paste the full key',
  '分组（可选）': 'Group (optional)',
  '标签': 'Tags',
  '搜索模型名…': 'Search models…',
  // 页面词
  '刷新': 'Refresh',
  '只同步这个站': 'Sync this site only',
  '只采这个站': 'Collect this site only',
  '切换语言': 'Language',
  '通知': 'Notifications',
  '默认': 'Default',
  '空闲': 'off-peak',
  '倍率': 'Ratio',
  '主 Key': 'Primary key',
  '已定价': 'priced',
  '未填': 'not set',
  '已填': 'set',
  '更换': 'Change',
  '填写': 'Set',
  '密钥': 'Keys',
  '一键同步': 'Sync all',
  '还没有分组': 'No groups yet',
  '未指定': 'unassigned',
  '还没同步过': 'never synced',
  '停用': 'Disabled',
  '已关闭': 'off',
  '网关未初始化': 'Gateway not initialized',
  '暂无用量数据': 'No usage yet',
  '去配置网关': 'Set up the gateway',
  '还没有基准价': 'No benchmark prices yet',
  '新增站点': 'Add site',
  '指纹不符': 'fingerprint mismatch',
  '首字节之前失败': 'failed before first byte',
  '首字节之后失败': 'failed after first byte',
  '采集失败': 'collect failed',
  '重试': 'retry',
  '余额读不到就留空': 'Leave balance empty when it cannot be read',
  '免费池': 'Free pool',
  '剩余': 'left',
  '未设置配额': 'No quota set',
  '中文': 'Chinese',
  '余额与花费趋势': 'Balance and spend trend',
  '显示币种': 'Display currency',
  '只影响人民币标价/展示的折算': 'Only converts CNY-listed prices for display',
  '只影响价格显示，不影响比较口径（比较一律按美元）': 'Display only — comparisons always use USD',
  '打开站点后台': 'Open site backend',
  '刷新 / 诊断': 'Refresh / diagnose',
  '同步这个站': 'Sync this site',
  '余额与分组': 'Balances & groups',
  // toast 与操作反馈
  'Key 已创建': 'Key created',
  'Key 已加密保存': 'Key saved (encrypted)',
  '站点已添加': 'Site added',
  '已同步': 'Synced',
  '已同步，新导入 {count} 把密钥': 'Synced — imported {count} new keys from the site',
  '新导入 {count} 把密钥': 'imported {count} new keys',
  '清掉 {count} 把失效密钥': 'removed {count} stale keys',
  '{count} 把密钥分组是手选的，未自动清理': '{count} keys have a manually chosen group and were left alone',
  '点开看每个模型定价了没有，没定价的在这里直接补': 'Open per-model pricing — fill in the missing ones here',
  '定价': 'Pricing',
  '定价修改': 'Edit pricing',
  '点这里改每个模型的价格：没定价的排最前面，点数字或横杠就能填': 'Click to edit per-model prices: unpriced models first — click a number or dash to fill one in',
  '已定价 {priced} / {total}': 'Priced {priced} / {total}',
  '停手 2 秒自动保存；填「倍率」最省事：实际价 = 基准价 × 倍率': 'Auto-saves 2s after you stop; easiest is the ratio: price = benchmark × ratio',
  '点数字或横杠就地改，回车保存；倍率填了按倍率走，不填按输入/输出单价走': 'Click a number or dash to edit, Enter to save; with a ratio the actual price = price × ratio, without it the prices are final',
  '输入 / 输出 / 倍率': 'Input / Output / Ratio',
  '输入价（每百万 token）。点击修改': 'Input price per million tokens. Click to edit',
  '每次请求的价格。点击修改': 'Price per request. Click to edit',
  '输出价。点击修改': 'Output price. Click to edit',
  '倍率：填了按倍率走（实际价 = 这里 × 输入/输出），不填按输入/输出单价走。点击修改': 'Ratio: when set, price × ratio applies; when empty, the input/output prices are final. Click to edit',
  '回车保存，Esc 取消；留空 = 清空': 'Enter to save, Esc to cancel; empty = clear',
  '这个站还没有同步过模型。': 'No models synced for this site yet.',
  '点「一键同步」拉一次模型列表，再回来定价。': 'Run “Sync all” to fetch the model list, then come back to price.',
  '没有匹配的模型。': 'No matching models.',
  '这个站采完了': 'Site collected',
  '汇率已更新（手动）': 'FX rate updated (manual)',
  'Key 已删除': 'Key deleted',
  '已恢复自动汇率': 'Back to auto FX',
})

// 打磨补漏（二）：模板整句与按钮 title
Object.assign(EN, {
  '按分组倍率折算': 'Priced as base price × group ratio',
  '直接填单价': 'Enter unit prices directly',
  '价格 ÷ 质量': 'price ÷ quality',
  '本次请求重试了 {n} 次': 'Retried {n} time(s) for this request',
})

// 平台积分暂停接入网关的说明条（free-platform.js）
Object.assign(EN, {
  '平台积分仅用于展示余额': 'Platform credits are display-only',
  '各平台对第三方调用检测严格（反代/客户端识别），为避免账号风控，「把平台额度接入网关代发对话」已暂停开发。这里的积分只能看、不能通过网关消耗；要在客户端用，请去对应平台自己的入口。':
    'Vendors strictly detect third-party calls (proxy / client fingerprinting). To avoid account risk, "routing platform credits through the gateway" is on hold. Credits here are view-only and cannot be consumed via the gateway — use each vendor\u2019s own entry point instead.',
})

// 按次计费（priceUnit=per_call）
Object.assign(EN, {
  '综合成本': 'Blended cost',
  '{sym}/M · 按次行 /次': '{sym}/M · per-call rows /call',
  '币种 / 单位': 'Currency / unit',
  '未填站点令牌：余额、公告、分组识别、用量核对都不可用': 'No site token: balance, announcements, group detection and usage checks are all unavailable',
  '登录态有效：账号密码登录的令牌，过期会自动续期': 'Logged in: the token comes from account login and renews itself',
  '令牌已失效：余额、公告、分组识别暂时不可用，请重新登录或填入新令牌': 'Token expired: balance, announcements and group detection are down — log in again or paste a new one',
  '已填站点令牌（非登录态）：功能可用，但不会自动续期': 'Site token filled (not a login session): works, but does not renew itself',
  '计费单位：由站点声明的计费形式识别而来；手动修改请到「站点」页的模型行': 'Unit: detected from the site-declared billing mode; edit it on the site page if needed',
  '该行的 Key 没有分组': 'The key of this row has no group',
})

// 系别自动判定
Object.assign(EN, {
  '系别由用户手动设置': 'Vendor type set manually',
  '系别由添加站点/登录时自动探测得出': 'Vendor type auto-detected when adding the site or logging in',
})

// 基准价分层折叠
Object.assign(EN, {
  '显示其余 {n} 条（未匹配本地供给）': 'Show {n} more (not referenced by local supplies)',
  '收起，只看与本地供给相关的 {n} 条': 'Collapse — show only the {n} referenced by local supplies',
})

// 分组模型悬浮抽屉（点站点卡上的分组胶囊打开）
Object.assign(EN, {
  '点开看这个分组里的模型': 'Open the models in this group',
  '已忽略': 'Ignored',
  '按次': 'Per call',
  '/次': '/call',
  '未定价': 'No price',
  '{n} 把 Key 在这个分组': '{n} key(s) on this group',
  '价格：输入 / 输出，每百万 token': 'Price: input / output per million tokens',
  '这个分组还没同步过模型。': 'No models synced for this group yet.',
  '点站点卡的「一键同步」，会按这把 Key 的分组拉一次。':
    'Hit "Sync all" on the site card — it pulls models under this key\u2019s group.',
  '这个分组没有挂 Key（多半是比价页「＋」复制出来的），不会有模型同步进来。':
    'No key is attached to this group (it was probably copied with "+" on the pricing page), so no models will sync in.',
  '其中 {n} 个已忽略：不参与比价、决策、探针和网关。':
    '{n} of them are ignored: they stay out of pricing, decisions, probes and the gateway.',
})

// 密钥面板：Key 那行的「模型数 总 / 忽略 / 可用」（点数字打开同一张模型清单）
Object.assign(EN, {
  '模型数': 'Models',
  '总': 'All',
  '忽略': 'Ignored',
  '点开看这把 Key 的模型清单': 'Open the models synced by this key',
  '忽略的模型不参与比价、决策、探针和网关':
    'Ignored models stay out of pricing, decisions, probes and the gateway',
  '这把 Key 还没同步过模型。': 'This key has not synced any models yet.',
  '点站点卡的「一键同步」，会按这把 Key 拉一次模型列表。':
    'Hit "Sync all" on the site card to pull the model list for this key.',
  '这把 Key 没有忽略的模型。': 'This key has no ignored models.',
  '这把 Key 的模型都还在用，没有被忽略的。': 'Every model of this key is in use — none ignored.',
  '这把 Key 的模型全被忽略了。': 'Every model of this key is ignored.',
  '去「忽略模型」里取消勾选，它们就会回到可用。':
    'Untick them under "Ignored models" and they become available again.',
  '去「放行总控」里取消勾选，它们就会回到可用。':
    'Untick them under "Access control" and they become available again.',
})

// 模型行的币种「手选」标记：币种决定要不要折汇率，用户选过就不能被同步覆盖
Object.assign(EN, {
  '币种是你手选的，同步不会改它。点一下恢复跟随站点声明':
    'You picked this currency, so sync leaves it alone. Click to follow the site again.',
  '已恢复跟随站点：下次同步按站方声明的币种落价':
    'Following the site again — the next sync applies the currency the site declares.',
  '手选': 'Custom',

  // ---- 能力探查：关键能力总览（web/protocol-view.js + core/probe/key-capabilities.js）
  '上游 API 能力是否完整？': 'Are the upstream API capabilities complete?',
  '以下是最关键的几项 API 功能；若不完整，需要其它替代方案补充。':
    'These are the most critical API capabilities; if any are missing, an alternative workaround is needed.',
  '完整：{n}/{m} 项具备': 'Complete: {n}/{m} available',
  '不完整：缺 {n} 项': 'Incomplete: {n} missing',
  '部分未测：{n}/{m} 项具备': 'Partly untested: {n}/{m} available',
  '具备（{p}）': 'Available ({p})',
  '部分具备（{p}）': 'Partial ({p})',
  '缺失': 'Missing',
  '未测 / 无法判定': 'Untested / unknown',
  '替代方案：': 'Workaround: ',
  '注意：{p} 是翻译层（表面协议背后实际翻成 Chat）。对应客户端接入会更慢，且 previous_response_id / store / instructions 等原生特性可能缺失。':
    'Note: {p} is a translation layer (the surface protocol is actually translated to Chat behind the scenes). Clients on it will be slower and may lack native features such as previous_response_id / store / instructions.',
  '工具循环': 'Tool loop',
  '函数工具调用 + 工具结果回放（agent 读写文件、执行命令的命脉）':
    'Function tool calls + tool result round-trip (what lets an agent read/write files and run commands)',
  '缺了只能陪聊；换支持工具调用的线路，或只当普通问答用。':
    'Without it the model can only chat; switch to a line that supports tool calls, or use it only for Q&A.',
  '流式输出': 'Streaming output',
  'SSE 逐块返回，长回答不用等整段生成完才出现':
    'SSE chunks as they arrive — long answers show up without waiting for the whole reply',
  '没有流式，长回答界面像卡死；尽量换原生流式的线路。':
    'Without streaming, long answers look frozen; prefer a line with native streaming.',
  '系统提示': 'System prompt',
  'system / instructions 被模型采纳（角色设定与规则）':
    'system / instructions are honored by the model (persona and rules)',
  '系统提示被忽略会丢规则；需把规则塞进用户消息或换线路。':
    'Ignored system prompts drop your rules; put them into the user message or switch lines.',
  '长上下文': 'Long context',
  '约 2 万字符输入里仍能记住开头埋的信息': 'Still recalls facts placed at the start of ~20k characters of input',
  '长文读不全；把输入拆小分段喂，或换支持长上下文的线路。':
    'Long inputs lose their beginning; split the input or switch to a long-context line.',
  '截断信号': 'Truncation signal',
  'max_tokens 用完时明确告知被截断（stop_reason=length / incomplete）':
    'Explicitly reports truncation when max_tokens runs out (stop_reason=length / incomplete)',
  '无法知道输出被砍断；把 max_tokens 调大或拆成多轮输出。':
    'You cannot tell the output was cut; raise max_tokens or split the output across turns.',
  '图片输入': 'Image input',
  '能读懂截图 / 图片内容': 'Can read screenshots / image content',
  '看不了截图；先把图片转成文字描述，或换支持视觉的线路。':
    'Cannot see screenshots; describe the image in text first or switch to a vision-capable line.',
  '思考 / 推理回传': 'Thinking / reasoning output',
  '返回思考过程 / reasoning 内容': 'Returns thinking / reasoning content',
  '看不到思考过程、排查降智少一条线索；部分推理模型质量下降。':
    'You lose visibility into reasoning and one signal for detecting degraded models; some reasoning models get worse.',
  '服务端联网搜索': 'Server-side web search',
  '上游自己执行联网搜索并返回结果（Anthropic web_search_20250305 / Responses web_search / Gemini google_search / Chat web_search_options）':
    'The upstream runs web search itself and returns results (Anthropic web_search_20250305 / Responses web_search / Gemini google_search / Chat web_search_options)',
  '上游不搜；需配置支持联网的搜索模型或外部搜索 API 代搜（如 Magpie 式搜索转发）。':
    'The upstream does not search; configure a search-capable model or an external search API to search on its behalf (e.g. Magpie-style search relay).',
  // ---- 协议探查（web/protocol-view.js）
  '检测模式': 'Depth',
  '轻量': 'Lite',
  '全量': 'Full',
  '检测次数': 'Runs',
  '单次': 'Once',
  '三次': '3×',
  '只测每协议 5 项关键能力（能不能调工具、认不认系统提示、会不会失忆等），几十秒出结果。':
    'Only 5 key capabilities per protocol (tool calls, system prompt, memory...). Done in under a minute.',
  '每种协议的全部能力逐项验证，能把翻译层装得像的地方全戳穿，代价是请求多、耗时长。':
    'Verifies every capability of every protocol — catches everything a translation layer can fake. More requests, more time.',
  '只跑一遍，快；结论可能不确切，偶发失败会被当成真缺失。':
    'One pass, fast — but a single flake is treated as a real gap, so the verdict can be off.',
  '同一项跑三遍：全过才算过、全挂才算挂，中间态标「时好时坏」。推荐。':
    'Each check runs three times: pass only if all pass, fail only if all fail, otherwise "flaky". Recommended.',
  '单次检测得到的结论可能不确切：偶发失败会被当成真的缺失。想要准的结论请选「三次」。':
    'A single run can be wrong: an occasional failure is reported as a real gap. Pick 3× for a trustworthy verdict.',
  '单次 · 结论可能不确切': 'Once · verdict may be off',
  '时好时坏': 'Flaky',
  '做不到 · 以及会坏在哪': 'Not supported · and what breaks',
  '能做': 'Works',
  '能导进哪个工具': 'Which tools can consume it',
  '导错工具的后果': 'If you plug it into the wrong tool',
  '怎么用这个站': 'How to use this site',
  '全绿': 'All green',
  '基本完整': 'Mostly complete',
  '残缺可用': 'Usable but incomplete',
  '大面积缺失': 'Mostly missing',
  '协议不可用': 'Protocol unavailable',
  '可以接入': 'Plug it in',
  '勉强可接': 'Risky',
  '别接入': "Don't plug it in",
  '未判定': 'Undetermined',
  '没有可用的关键能力。': 'No key capability works.',
  '没有缺失的关键能力。': 'No key capability is missing.',
  '没有已知消费方。': 'No known consumer.',

  '选择要探查的模型，或直接粘 API': 'Pick models to probe, or paste an API directly',
  '勾选任意站点 / 分组 / 模型做批量探查。四种协议（Chat / Responses / Anthropic / Gemini）一律都测，测完给出「这个协议能干什么、能导进哪个工具、导错会怎样」。结果不影响评分与路由。':
    'Check any sites / groups / models for a batch probe; each model sends 20+ small requests. Four protocols are always probed. Results never affect scoring or routing.',
  '网关内模型': 'Gateway models',
  '手动粘贴 API': 'Paste an API',
  '站点': 'Sites',
  '分组': 'Groups',
  '模型': 'Models',
  '全选': 'All',
  'API 地址（填到 /v1）': 'API base URL (up to /v1)',
  'API Key': 'API key',
  '模型名': 'Model name',
  'Anthropic 鉴权': 'Anthropic auth',
  '自动（Bearer + x-api-key）': 'Auto (Bearer + x-api-key)',
  '只发 Bearer': 'Bearer only',
  '只发 x-api-key': 'x-api-key only',
  'Key 只在本机 daemon 内存里用一次，不写盘、不记录。官方 Anthropic 用 x-api-key，多数中转站用 Bearer。':
    'The key is used once in local daemon memory — never written to disk or logged. Official Anthropic expects x-api-key; most relays use Bearer.',
  '停止': 'Stop',
  '开始探查': 'Start probe',
  '探查中': 'Probing',
  '一次探查的模型有点多': 'That is a lot of models for one run',
  '这次要探查': 'This run probes',
  '个模型，每个模型会发二十多个小请求，可能消耗较多 Token。确定要继续吗？':
    'models; each sends 20+ small requests and may consume a fair amount of tokens. Continue?',
  '不再提示': "Don't ask again",
  '确定，开始探查': 'Yes, start probing',
  '勾选站点，这里列出它的分组': 'Check a site to list its groups here',
  '勾选分组，这里列出模型；勾选才是真正要测的': 'Check a group to list its models — checking models is what actually selects them',
  '没有可探查的站点': 'No sites to probe',
  '已忽略': 'Ignored',
  '已选': 'Selected',
  '个': '',
  '勾选站点展开分组，勾选分组展开模型；在模型列勾选才是真正要探查的，可跨站跨组任选。':
    'Check sites to reveal groups, groups to reveal models. Checking models is what picks targets — you can mix across sites and groups.',
  '个模型，预计约': 'models, about',
  '个请求': 'requests',
  '{n} 个状况不佳': '{n} in poor shape',
  '{n} 个分组没有 Key，会跳过': '{n} groups have no key and will be skipped',
  '目标': 'Target',
  '未填地址': 'no base URL',
  '未填模型': 'no model',
  '鉴权': 'Auth',
  '粘贴一个 API 地址和模型名；Key 只在本机内存里用一次。':
    'Paste a base URL and model name; the key is used once in local memory.',
  '请先填 API 地址，例如 https://api.example.com/v1': 'Enter the API base URL first, e.g. https://api.example.com/v1',
  '请先填 API Key': 'Enter the API key first',
  '请先填模型名': 'Enter the model name first',
  '请先勾选要探查的模型': 'Pick at least one model first',
  '勾选的模型所在分组都没有 Key，先去「站点」页加一个':
    'None of the picked groups has a key — add one on the Sites page first',
  '正在探查': 'Probing',
  '连接中…': 'Connecting…',
  '检测表面协议…': 'Checking surface protocols…',
  '逐项验证原生能力…': 'Verifying native capabilities…',
  '等待中': 'Waiting',
  '能力': 'Capability',
  '端点不可用，跳过能力测试': 'Endpoint unavailable, skipping capability tests',
  '本次探查': 'This probe',
  '未知错误': 'Unknown error',
  '探查失败': 'Probe failed',
  '探查对象': 'Target',
  '具备': 'Present',
  '缺失': 'Missing',
  '未测': 'Untested',
  '请求': 'Requests',
  '耗时': 'Took',
  '表面协议': 'Surface',
  '真实协议': 'Real',
  '表面：': 'Surface: ',
  '真实：': 'Real: ',
  '原生': 'Native',
  '实测': 'Measured',
  '估算': 'Estimated',
  '已核对': 'Verified',
  '价格校准': 'Price calibration',
  '手动价格对比': 'Manual price comparison',
  '已选 {n} 个': '{n} selected',
  '基准模型': 'Baseline model',
  '选模型…': 'Pick a model…',
  '选站点…': 'Pick a site…',
  '选官方价…': 'Pick an official price…',
  '加入对比': 'Add to comparison',
  '清空对比': 'Clear comparison',
  '点一下移除': 'Click to remove',
  '从上面选模型、站点或官方价加入对比。': 'Pick a model, site or official price above to compare.',
  '对象': 'Subject',
  '相对基准': 'vs baseline',
  '便宜 {p}%': '{p}% cheaper',
  '贵 {p}%': '{p}% dearer',
  '持平': 'Same',
  '{name}（原厂 {c}）': '{name} (official {c})',
  '含缓存': 'With cache',
  '按 95% 缓存命中估算的混合价；只做参考，不参与排序': 'Blended price assuming 95% cache hits. Reference only — never used for ranking',
  '无缓存费': 'No cache fee',
  '未公布': 'Not published',
  '无接口': 'No price API',
  '已公布': 'Published',
  '站点明确无缓存费：命中缓存的 token 不收费': 'The site explicitly charges nothing for cached tokens',
  '站点价格接口没有缓存单价字段。这里按输入价算——不是「缓存贵」，是「不知道」': 'The site\u2019s price API has no cache-read field. Input price is used instead — this means "unknown", not "expensive cache"',
  '该站没有价格接口（实测 rapid / 秋 的 /api/pricing 全 404）。缓存价只能靠账单校准或手填': 'This site has no pricing API (rapid and 秋 both 404 on /api/pricing). Cache price can only come from ledger calibration or manual entry',
  '站点公布了缓存单价，这一列是按 95% 命中的估算': 'The site publishes a cache-read price; this column assumes 95% cache hits',
  '修复这 {n} 个问题（先看计划）': 'Fix these {n} issues (show plan first)',
  '只改有问题的，一致的不动': 'Only flagged entries are touched; matching ones stay as-is',
  '没有需要修复的条目（一致的不会动）': 'Nothing to fix — matching entries are left alone',
  '将修改 {n} 条基准价。一致的条目不会动。确认无误后点「确认写入」。': '{n} benchmark entries will change. Matching entries are not touched. Click "Write" once you have reviewed them.',
  '确认写入这 {n} 条': 'Write these {n} entries',
  '写入中…': 'Writing…',
  '已写入 {n} 条基准价。': '{n} benchmark entries written.',
  '类型': 'Kind',
  '输入价': 'Input price',
  '输出价': 'Output price',
  '来源站': 'Source site',
  '模型': 'Model',
  '币种': 'Currency',
  '手动触发，不自动跑': 'Manual only — never runs on its own',
  '预览目标与花费': 'Preview targets and cost',
  '开始校准': 'Start calibration',
  '校准中…': 'Calibrating…',
  '一致': 'Match',
  '不符': 'Mismatch',
  '未知': 'Unknown',
  '请求失败': 'Request failed',
  '全部站点': 'All sites',
  '模型名筛选（留空=全部）': 'Filter by model (blank = all)',
  '只校准已有预警的': 'Only ones already flagged',
  '只校验近 7 天调过价的': 'Only repriced in the last 7 days',
  '预警=同步时发现站点标价变了（近 7 天有调价记录的供给）。没有调价记录时勾选会校验 0 条。':
    'Warning = sync saw the site change its list price (repriced within the last 7 days). With no repricing records this filters down to zero targets.',
  '条供给': 'supplies',
  '预估': 'Estimated',
  '每条约': 'About',
  '近 {days} 天调价预警 <b>{n}</b> 条': 'Repricing warnings in the last {days} days: <b>{n}</b>',
  '近 {days} 天没有调价记录，预警名单是空的；取消勾选可校验全部供给。':
    'No repricing records in the last {days} days, so the warning list is empty. Uncheck to verify every supply.',
  '没有可校验的供给（可能都被忽略了，或都是按次计费）。':
    'No supplies to verify (all ignored, or all billed per call).',
  '… 还有 {n} 个，点「开始校验」会全部跑到。': '… and {n} more; Start check covers all of them.',
  '确认后点「开始校验」，每个供给发一次最小请求，再自动同步该站账单。':
    'Confirm with Start check: one minimal request per supply, then the site ledger is synced automatically.',
  '差异超 {p}%：{n} 条': 'Off by more than {p}%: {n}',
  '差异都在 {p}% 以内': 'All within {p}%',
  '证据截至': 'Evidence through',
  '证据已过期，不是现状': 'Evidence is stale',
  '标价 in': 'Listed in',
  '实付 in': 'Billed in',
  '实付≈CNY': 'Billed ≈ CNY',
  '输入差异': 'Input diff',
  '输出差异': 'Output diff',
  '请求': 'Requests',
  '这个站最近 {days} 天的账单里，没有能和本站供给对上的记录。':
    'No site ledger rows in the last {days} days match supplies from this site.',
  '账单是站点账号维度（能识别本站 Key 时已按 Key 过滤）；网关自动选站的请求也会记在这里，所以列表里出现的模型不一定是你手动点过的。标红只看「标价 vs 实付」是否超过阈值，输入、输出两列分开判断。':
    'The ledger is account-wide (filtered to this site\'s keys when they can be identified). Requests routed automatically by the gateway are recorded here too, so a model in the list was not necessarily picked by you. Red only means the list price and billed price differ beyond the threshold; input and output are judged separately.',
  '只看本站网关用过的': 'Only routed by this gateway',
  '默认只显示本网关实际派过的供给。站点账单是账号维度的，可能混入同一账号其他客户端的用量。':
    'Shows only supplies this gateway actually routed. The site ledger is account-wide and may include usage from other clients on the same account.',
  '本站网关用过': 'Routed here',
  '站账单': 'Site ledger',
  '行': 'rows',
  '本站请求': 'This gateway',
  '站点请求': 'Site ledger',
  '本站网关最近 {days} 天没有派过这些供给；取消「只看本站网关用过的」可以看整站账单（可能包含同账号其他客户端的用量）。':
    'This gateway did not route any of these supplies in the last {days} days. Uncheck "Only routed by this gateway" to see the full site ledger (including other clients on the same account).',
  '站点账单是账号维度：同一把 Key 被其他客户端使用也会记进来。「本站请求」是本网关同窗口实际派过的次数，默认只显示大于 0 的行；标红只看标价与实付是否超阈值，输入、输出分开判断。':
    'The site ledger is account-wide: other clients using the same key are recorded too. "This gateway" is how many times this gateway actually routed the supply in the same window, and only rows above zero are shown by default. Red only means the list price and billed price differ beyond the threshold; input and output are judged separately.',
  '标价': 'List price',
  '偏差': 'Deviation',
  '结论': 'Verdict',
  '用 {p} 覆盖标价': 'Overwrite list price with {p}',
  '已把 {name} 的输入价改为 {p}': 'Input price for {name} set to {p}',
  '未核对': 'Unverified',
  '不符 {d}%': 'Mismatch {d}%',
  '币种疑似标错': 'Currency mismatch?',
  '疑似基准价币种标错：账单反推价与标价差 {d}%，接近汇率倍数。请检查基准价页该模型的币种（RUSD / CNY）': 'Possible wrong currency on the benchmark price: the back-computed unit price differs from the list price by {d}%, close to an FX multiple. Check the currency (RUSD / CNY) for this model on the benchmark page',
  '没有该供给的账单数据，无法核对标价；价格仍以站点标价为准': 'No billing data for this supply, so the list price cannot be cross-checked; it is still the price the gateway bills against',
  '标价与站点账单一致（偏差 {d}%，{tok} token / {days} 天）': 'List price matches the site ledger (off by {d}%, {tok} tokens over {days} days)',
  '账单样本不足以核对标价（{tok} token / {days} 天）': 'Ledger sample too small to verify the list price ({tok} tokens over {days} days)',
  '标价与站点账单不符：账单反推单价与标价差 {d}%（{tok} token / {days} 天）{thin}': 'List price disagrees with the site ledger: back-computed unit price differs by {d}% ({tok} tokens over {days} days){thin}',
  '实付': 'Paid',
  '价格来自站点账单实测（{tok} token / {days} 天样本）': 'Price from the site\u2019s own billing ledger ({tok} tokens over {days} days)',
  '没有该供给的账单数据，价格由基准价×倍率估算': 'No ledger data for this supply; price is estimated from the benchmark price × ratio',
  '这几天的实际单 token 花费（含缓存命中），与挂牌价的差别主要来自缓存': 'Actual per-token spend over recent days (cache hits included); the gap to the list price is mostly cache',
  '本行挂牌价为原厂输入价的 {pct}{src}': 'List price is {pct} of the vendor input price{src}',
  '说明': 'Notes',
  '原生基线': 'Native baseline',
  '原生协议本应具备': 'A native server would have this',
  '这个站实测': 'What this relay actually does',
  '原生协议 8 项能力全绿': 'A native server passes all 8',
  '绿': ' green',
  '红': ' red',
  '灰': ' gray',
  '{n} 项原生能力': '{n} native capabilities',
  '真实协议：': 'Real protocol: ',
  '未测 / 无法判定': 'Untested / inconclusive',
  '表面被翻译': 'Surface translated',
  '点上方胶囊看能力明细': 'Click a pill above for capability details',
  '删除记录': 'Delete record',
  '具备 / 原生基线': 'Present / native baseline',
  '本次未测': 'Not probed this run',

  '的表面协议背后都是': 'behind the surface is a',
  'Chat Completions 翻译层': 'Chat Completions translation layer',
  '：外形能对上，原生能力大量缺失。': ': it mimics the shape, but native capabilities are largely missing.',
  '背后是': 'behind it is',
  '：结构像原生，但关键能力有缺失。': ': shaped like the native protocol, but key capabilities are missing.',
  '不可用。': 'is not available.',
  '，原生能力完整。': ', with full native capabilities.',
  '可测的表面协议都没有被接受': 'None of the testable surface protocols were accepted',
  '先检查地址、Key 和分组权限。': 'Check the URL, key and group permissions first.',
  '无法判定': 'Inconclusive',
  '原生返回': 'Native response',
  '被翻译': 'Translated',
  '不支持': 'Unsupported',
  '请求被拒': 'Rejected',
  '鉴权被拒': 'Auth denied',
  '限流': 'Rate-limited',
  '上游错误': 'Upstream error',
  '网络错误': 'Network error',
  '已取消': 'Cancelled',
  '返回错误': 'Error body',
  '通过': 'Pass',
  '未探测': 'Never probed',
  '慢速': 'Slow',
  '结果可疑': 'Suspicious',
  '不稳定': 'Unstable',
  '没有可信样本': 'No trusted samples',
  '没打到生成层': 'Never reached generation',
  'Key 无效或没权限': 'Key invalid or unauthorised',
  '待验证（曾余额不足）': 'Unverified (was out of balance)',
  '证据不足': 'Inconclusive',
  '冷却中': 'Cooling down',
  '余额不足 · 请充值': 'Out of balance — top up',
  '余额不足': 'Out of balance',
  '余额告警': 'Low balance',
  '空回复': 'Empty replies',
  '额度不足': 'Out of quota',
  '单次请求超限': 'Request too large',
  '单次预算超限': 'Per-call budget exceeded',
  '上游账号冷却中': 'Upstream account cooling down',
  '该分组没有这个模型': 'Model not in this group',
  '限流中': 'Rate-limited',
  '模型不可用': 'Model unavailable',
  '失败率过高': 'Failure rate too high',
  '等确认恢复': 'Waiting for confirmation',
  '暂时不可用': 'Temporarily unavailable',
  '该模型当前状况不佳（慢速 / 结果可疑 / 冷却中）。协议测试可能出现偏差——红圆可能只是它暂时不在状态，不一定是协议层真的缺。':
    'This model is in poor shape right now (slow / suspicious / cooling down). Probe results may skew — red dots might be temporary, not truly missing capabilities.',
  '模型协议记录': 'Protocol records',
  '每个模型只留最新一次': 'Only the latest run per model is kept',
  '{n} 条': '{n} records',
  '清空记录': 'Clear all',
  '清空全部协议记录？': 'Clear all protocol records?',
  '查看': 'View',
  '删除': 'Delete',
  '删除失败': 'Delete failed',
  '失败': 'Failed',
  '读不到站点列表：': 'Cannot load site list: ',
  '读不到记录：': 'Cannot load record: ',
  '测时状况不佳': 'Poor shape at probe time',
  '暂停': 'paused',
  '默认分组': 'default group',
  '自动清理': 'Auto-prune',
  '删掉超过': 'Drop records older than',
  '天前的记录': 'days',
  '保存': 'Save',
  '保存失败：': 'Save failed: ',
  '手动': 'Manual',
  '没有匹配筛选的记录': 'No records match the filters',
  '还没有协议记录——去「协议探查」测一次就有了': 'No protocol records yet — run a probe on the Protocols tab first',
  '加载中…': 'Loading…',
})

// 比价组头的原厂有效成本参照 + 基准价页「模型厂商官方价」表单
Object.assign(EN, {
  '原厂': 'Official',
  '原厂价': 'Official price',
  '{detail} · 原厂有效成本 = 输入按 {w}%、输出按 {ow}% 加权；在「基准价」页可改':
    '{detail} · Official effective cost = input × {w}% + output × {ow}%; edit it on the Benchmark page',
  '原厂有效成本': 'Official effective cost',
  '模型厂商官方价（原厂价）': 'Model vendor official price',
  '这里的「官方」指模型厂商（OpenAI、Anthropic、DeepSeek 这些原厂）自己公布的定价，不是中转站的价；中转站的基准价在上面一格导入。':
    '"Official" here means the pricing published by the model vendors themselves (OpenAI, Anthropic, DeepSeek and other original providers) — not relay-station prices; the relay\u2019s benchmark prices are imported in the card above.',
  '选一个站内模型（也可以直接输入站内还没有的模型名），填原厂输入 / 输出价。保存后比价页的每个分组头部会显示它的原厂有效成本，供各站实际价做参照。':
    'Pick a site model (or type a name that is not on any site yet) and enter the vendor\u2019s official input / output price. Each group header on the Pricing page then shows its official effective cost as a reference.',
  '模型名（如 gpt-5.5）': 'Model name (e.g. gpt-5.5)',
  '原厂输入价': 'Official input price',
  '原厂输出价': 'Official output price',
  '官方价用什么币种标': 'Currency the official price is quoted in',
  '保存原厂价': 'Save official price',
  '先填模型名': 'Enter a model name first',
  '至少填一个原厂价': 'Enter at least one official price',
  '已保存 {name} 的原厂价，比价页组头会显示原厂有效成本':
    'Saved the official price of {name}; its official effective cost now shows on the Pricing page',
})

// 官方胶囊：先原价（入/出 + 单位），后有效成本
Object.assign(EN, {
  '每百万 token': 'per Mtok',
  '有效': 'effective',
})

// 币种口径（1 站内美元 = 1 人民币；R.Dollar = 真实美元）+ 官方胶囊峰谷/占比
Object.assign(EN, {
  '峰': 'peak ',
  '谷': '/off-peak ',
  '本行综合成本为原厂有效成本的 {pct}（按波峰口径）':
    'This row costs {pct} of the official effective cost (peak basis)',
  '由于中转站模板原因，1 美元 = 1 人民币。为了站内比价方便，特增加单位「真实美元 R.Dollar」：国外模型的原厂价用它填，按汇率折算；常规情况不使用 CNY。':
    'Relay templates quote in "dollars" but actually charge the same number in CNY (1 dollar = 1 CNY). For easier comparison we add the unit "Real Dollar (R.Dollar)": use it for official vendor prices of foreign models, converted by the FX rate. Avoid CNY in normal cases.',
  '真实美元 R.Dollar = 国外模型原厂价专用，按汇率换算；站内美元与人民币 1:1':
    'Real Dollar (R.Dollar) is for official vendor prices of foreign models, converted by the FX rate; site dollars equal CNY 1:1',
  '只用于「真实美元 R.Dollar」的换算（国外模型原厂价）；站内价格不受影响':
    'Only used to convert Real Dollars (R.Dollar, official vendor prices of foreign models); site prices are unaffected',
  '只影响价格显示的符号；站内美元与人民币 1:1，数值不变':
    'Only switches the displayed symbol; site dollars equal CNY 1:1, the number stays the same',
  '价格直接改，失焦即保存。「{sym}/百万 token」是综合成本：输入按 25%、输出按 75% 加权。中转站按美元标价、实际按人民币 1:1 扣费，所以这里的 $ 和 ¥ 是同一个数。':
    'Edit inline, saved on blur. "{sym}/Mtok" is the blended cost: input 25% + output 75%. Relays quote in dollars but charge the same number in CNY, so $ and ¥ mean the same number here.',
})

// 币种三选项（CNY / USD / R.Dollar）+ 官方成本表单两行（波峰/波谷）
Object.assign(EN, {
  '波峰': 'Peak',
  '波谷': 'Off-peak',
  '波谷输入价': 'Off-peak input price',
  '波谷输出价': 'Off-peak output price',
  '波峰行至少填一个原厂价': 'Fill at least one official price in the peak row',
  '两格都留空 = 默认计价（无峰谷）；填了则比价组头分「峰 / 谷」展示两个有效成本。通用字段，任何模型都能用。':
    'Leave both empty for flat pricing (no peak/off-peak). Fill them and the pricing header shows two effective costs, peak / off-peak. Generic field — works for any model.',
  '真实美元 R.Dollar：国外模型专用，按汇率换算；站内美元与人民币 1:1':
    'Real Dollar (R.Dollar): for foreign models, converted by the FX rate; site dollars equal CNY 1:1',
})

// ---- 参考版式改造（2026-11-08）：决策页 / 网关页富行表格的新文案
Object.assign(EN, {
  '列设置': 'Columns',
  '显示的列': 'Visible columns',
  '勾掉哪列就整列隐藏，只影响这一页的显示': 'Untick a column to hide it. Affects this page only',
  '重置': 'Reset',
  '已重置搜索、列显示与折叠': 'Search, columns and panels reset',
  '导出 CSV': 'Export CSV',
  '把当前显示的模型与候选导出成 CSV，可用 Excel / 表格软件打开':
    'Export the listed models and candidates as CSV for Excel / spreadsheet apps',
  '已导出 {n} 条候选': 'Exported {n} candidates',
  '重新拉取评分、状态与当前选': 'Refresh scores, status and the current pick',
  '自动路由真正用来排序的分数，越小越优先；下方小字写明它是怎么算出来的（实测 / 标定 / 仅探针）':
    'The score auto-routing actually sorts by, lower is better. The small line below shows how it was derived (real / calibrated / probe only)',
  '排序分 / 依据': 'Score / Basis',
  '延迟': 'Latency',
  '总耗时': 'Total',
  '流式': 'Stream',
  '非流式': 'Non-stream',
  '缓存': 'Cache',
  '按次': 'Per call',
  '近期': 'Recent',
  '月限额 {n}': 'Monthly cap {n}',
  '近 30 天用量 / 月限额': '30-day usage / monthly cap',
  '分子是近 30 天 token 用量；进度条拿它除以月限额，两个口径不同，仅供参考':
    'Numerator is 30-day token usage; the bar divides it by the monthly cap. Different periods — reference only',
  '近 30 天用量 ÷ 月限额': '30-day usage ÷ monthly cap',
  '搜模型 / Key / 站点…': 'Search model / key / site…',
  '正在载入最近请求…': 'Loading recent requests…',
  '正在刷新…': 'Refreshing…',
  '没有匹配的请求': 'No matching requests',
  '逐条账本没数据，明细退回决策日志（最近 500 单）':
    'No per-request ledger yet; falling back to the decision log (last 500)',
  '近 7 天共 {n} 单，只展示最新 {m} 单': '{n} requests in 7 days, showing the latest {m}',
  '{ok} / {total} 单成功': '{ok} / {total} succeeded',
  '（已筛选）': ' (filtered)',
  '重新载入最近请求（含明细字段）': 'Reload recent requests (with detail fields)',
  '导出路由历史全字段（最近 2000 单），CSV 可用 Excel 打开':
    'Export the full routing history (last 2000) as CSV for Excel',
  '载入失败': 'Load failed',
  '已刷新': 'Refreshed',
  '上游 {name}': 'Upstream {name}',
  '先试 {name}': 'Tried {name} first',
  '（共 {n} 站）': ' ({n} sites)',
  '含换站在内一共试了 {n} 次': 'Tried {n} times in total (failovers included)',
  '客户端进站走的协议': 'Protocol the client came in on',
  '缓存读 token（命中率 {pct}）': 'Cached-read tokens (hit rate {pct})',
  '最近经过网关的请求里，正常返回的单数（客户端自己断开的不算失败）':
    'Successful responses among recent gateway requests (client aborts not counted as failures)',
  '这一单是被自动路由改派的，不是客户端真的点名了这个模型': 'Auto-routed reassignment, not the model the client asked for',
  '客户端主动断开请求，不予处理': 'Client aborted the request; not an upstream failure',
})

// ---- UI 打磨（2026-11-08，ui/polish）：准入门禁折叠 / 探针页说明收敛
Object.assign(EN, {
  '准入门禁': 'Admission gates',
  '慢速': 'Slow-limit',
  '可疑供给': 'suspects',
  '放行': 'admitted',
  '拦下': 'blocked',
  '每个模型最多发 4 个请求（指纹 + 计费、截断、缓存×2），结果进入评分，路由据此排除可疑的站。':
    'Up to 4 requests per model (fingerprint + billing, truncation, cache ×2). Results feed the score; routing avoids suspect sites.',
})

// ---- 站点定价：按分组批量建 Key（2026-12-14）
Object.assign(EN, {
  '正在读后台分组与令牌列表…': 'Reading site groups and tokens…',
  '后台 Key 状态读取失败：{err}': 'Could not read site key status: {err}',
  '勾选分组后创建 Key（一组一把）：已选 {n} 个': 'Select groups to create keys (one per group): {n} selected',
  '创建所选分组的 Key': 'Create keys for selected groups',
  '按所选分组在站点后台创建 Key？一组一把，建好后自动导入到本地；已有 Key 的分组会跳过。':
    'Create site API keys for the selected groups? One key per group; new keys are imported locally right away. Groups that already have a key are skipped.',
  '已建 {created} 把，失败 {failed} 把': 'Created {created}, failed {failed}',
  '这个分组已经有 {n} 把 Key': 'This group already has {n} keys',
  '这个分组已经有 {n} 把 Key，创建时会自动跳过': 'This group already has {n} keys; it will be skipped when creating keys',
  '点开看这个分组里的模型；勾选后创建 Key，已有 Key 会自动跳过': 'Click to view models in this group; check to create a key, existing keys are skipped',
  '这个分组已有 Key，或后台分组表里找不到对应 id': 'This group already has a key, or has no matching site group id',
  '站点输入': 'Site in',
  '站点输出': 'Site out',
  '均价': 'Avg',
  '站价 / 均价 / 原厂': 'site / avg / vendor',
  '从上到下：中转站标价（输入/输出）、我们算出的均价、相当于原厂价的百分比。悬浮可看标价与账单是否对得上': 'Top to bottom: relay input/output list price, our blended average, and the percentage of the vendor price. Hover to check list price against billing',
  '站点没有给缓存命中率 / 平均输出（这个接口只返回探测数据，显示「—」）': 'Site does not expose cache hit rate / average output (this endpoint only returns probe data; shown as dash)',
  '还没有暂停的站点。': 'No paused sites',
  '恢复': 'Resume',
  '恢复这个站点：重新进入比价、决策、探针和同步': 'Resume this site: re-enter price comparison, decisions, probes and sync',
  '删除所选并删站点令牌': 'Delete selected & site tokens',
  '同时从站点后台删除这些 Key；按完整 Key / 尾号精确匹配令牌，匹配不到就不动站点': 'Also delete these keys at the site. Tokens are matched by full key or tail; unmatched site tokens are left untouched',
  '这会同时从本地台账和站点后台删除选中的 {n} 把 Key，确定吗？': 'Delete {n} selected keys from both the local ledger and the site backend?',
  '本地删了 {n} 把，站点删了 {m} 把；没匹配上的站点令牌没动': 'Deleted {n} locally and {m} at the site; unmatched site tokens were left untouched',
  '低于 95% 算低可用率；只筛渠道状态列表，不改网关派活': 'Below 95% counts as low availability; this only filters the channel list and does not change routing',
  '低于 95%': 'Below 95%',
  '95% 以上': '95% and above',
  '{ok} 正常 · {bad} 错误 · {low} 低可用率 · 共 {n} 条': '{ok} healthy · {bad} failed · {low} low availability · {n} total',
  '站点后台近 24 小时真实用量': 'Real usage from the site in the last 24 hours',
  '站点后台近 24 小时真实用量，更新于 {time}': 'Real usage from the site in the last 24 hours, updated at {time}',
  '站点后台没有给出这一条的平均输出': 'Site did not provide average output for this channel',
  '站点后台没有给出这一条的缓存命中率': 'Site did not provide cache hit rate for this channel',
  // ---- 渠道状态统一指标 + 智能决策来源优先级（2026-12-15）
  '渠道状态': 'Channel status',
  '历史平均': 'History avg',
  '来自渠道状态（{label}）': 'From channel status ({label})',
  '来自本地真实流量': 'From local real traffic',
  '更新于 {time}': 'Updated at {time}',
  '样本 {n}': 'Samples {n}',
  '没有缓存命中率样本': 'No cache hit rate samples',
  '既往使用平均历史（{n} 条样本）': 'Past usage average ({n} samples)',
  '站点后台真实用量平均输出': 'Average output from real site usage',
  '站点后台真实用量缓存命中率': 'Cache hit rate from real site usage',
  '站点没有给出这一条的首字延迟': 'Site did not provide first-token latency for this channel',
  '站点没有给出首字延迟，退回基础探测延迟': 'Site did not provide first-token latency; falling back to probe latency',
  '缓存命中率。有实测用实测，没有依次退回探针、渠道状态、既往平均历史；小字标明来源':
    'Cache hit rate. Uses measured data first, then probe, channel status, and past usage history; the sublabel shows the source',
})

// ---- 网关 Key：手动选择 / 智能决策两种输出模式
Object.assign(EN, {
  '选择模型': 'Select models',
  '可选智能': 'Optional smart',
  '当前已经是手动选择模式': 'Already on manual model selection',
  '编辑所选': 'Edit selection',
  '已改为智能决策模型': 'Switched to smart-decision models',
  '自己勾选站点、分组和模型；只有这里选中的才会输出': 'Pick sites, groups and models yourself; only the selected ones are exposed',
  '按智能决策选模型；同一模型换站时，客户端重新拉取模型列表后会看到新的站点名': 'Follow smart decisions; when a model changes site, clients see the new site name after refreshing their model list',
  '在智能决策放出的模型里只选一部分；不勾就是智能决策全量，选中模型内部的排序和切站与智能决策一致': 'Expose a subset of smart-decision models; none selected means all. Ranking and failover inside the selection stay identical to smart decisions',
  '设置此 Key 输出的模型': 'Set the models exposed by this key',
  '从智能类模式切到手动选择：请勾选要固定输出的模型；取消可回到原模式。': 'Switching from a smart mode to manual: select the models to pin. Cancel to keep the current mode.',
  '可选智能：只勾选智能决策放出的模型中的一部分；一个都不勾等于智能决策全量。选中模型内部仍按智能决策排序、准入和切站。': 'Optional smart: select a subset of smart-decision models; none selected means all. Ranking, admission and failover inside the selection stay identical to smart decisions.',
  '已保持智能决策模型': 'Stayed on smart-decision models',
  '已保存可选智能模型': 'Optional smart models saved',
  '当前已经是可选智能模式': 'Already on optional smart models',
  '当前已经是智能决策模式': 'Already on smart-decision models',
  '已改为手动选择模型': 'Switched to manual model selection',
  '修改全站共用的分组显示名': 'Edit the group display name used across the whole site',
  '改名': 'Rename',
  '点进框里直接改名；点框外自动保存，Esc 取消': 'Click into the box to rename; click outside to save, Esc cancels',
})

// ---- 渠道状态应用到模型状态：探针页 / 智能决策页（2026-12-18）
// 只展示来源与状态，不改探针评分、路由与准入；没有匹配渠道状态就保持原样不标。
Object.assign(EN, {
  '渠道': 'Channel',
  '可用率 · 7 天': '7-day availability',
  '不可用': 'Unavailable',
  '降级': 'Degraded',
  '渠道分组': 'Channel group',
  '对应渠道分组': 'Matched channel group',
  '状态：{label}': 'Status: {label}',
  '探测模型': 'Probed model',
  '渠道不可用': 'Channel unavailable',
  '可能不可用': 'Possibly unavailable',
  '同一分组的 {model} 在渠道状态里报错；此模型没有单独渠道记录，只提示可能不可用，不阻断准入':
    'The sibling primary model {model} reports an error in channel status; this model has no separate channel record. Warning only and does not block admission',
  '渠道提示（同分组主模型）': 'Channel notice (sibling of primary model)',
  '对话延迟': 'Chat latency',
  '旧探针': 'Stale probe',
  '最近 {n} 小时前': '{n} hours ago',
  '超过 1 小时': 'older than 1 hour',
  '探针/流量': 'Probe/traffic',
  '探针 + 真实流量的可用率': 'Availability from probes + real traffic',
  '渠道状态更新于 {time}': 'Channel status updated at {time}',
  '分组级记录': 'Group-level record',
  '渠道状态（站点探测）': 'Channel status (site monitoring)',
  '缓存命中率': 'Cache hit rate',
  '平均输出': 'Avg output',
  '渠道主模型探测报错，按准入失败处理': 'The channel\'s primary-model probe reports an error; treated as an admission failure',
  '分组级渠道记录，仅提示，不阻断准入': 'Group-level channel record; informational only and does not block admission',
  '探测成功但延迟偏高；只提示，不阻断准入': 'Probe succeeds but latency is high; warning only and does not block admission',
  '近 {n} 次记录：正常 {ok} · 异常 {bad}': 'Last {n} records: {ok} OK · {bad} failed',
  '每 30 秒自动更新': 'Auto-refreshes every 30s',
  '可用率 · 1 小时': '1-hour availability',
  '近 60 次探测（约 1 小时）的可用率': 'Availability over the last 60 probes (~1 hour)',
  '站点监控没有给出时间线，退回 7 天可用率': 'Site did not provide a timeline; falling back to 7-day availability',
  '低于 95% 算低可用率（按近 1 小时）；只筛渠道状态列表，不改网关派活':
    'Below 95% counts as low availability (last hour); this only filters the channel list and does not change routing',
  '读取中…': 'Loading…',
  '站点响应较慢，后台仍在拉取，稍后自动刷新': 'Site is slow to respond; still loading in the background and will refresh automatically',
  '来自渠道状态：主模型报错接入准入失败，降级只提示；不改探针评分':
    'From channel status: primary-model errors block admission; degraded is warning only; probe scoring is unchanged',
})

// ---- 登录 / 续期弹窗改版（随主线 ab70631 拉过来）----
// ---- 登录 / 续期弹窗精简后的补充词条
Object.assign(EN, {
  "同步浏览器登录态": "Sync browser login",
  "读取浏览器登录态": "Read browser login",
  "重新续期": "Renew again",
  "诊断与更多操作": "Diagnostics & more",
  "续期方式": "Renewal method",
  "上次续期": "Last renewal",
  "暂无记录": "No record",
  "其他方式：导入令牌 / 长期令牌": "Other methods: import token / long-lived token",
  "后台浏览器自动登录": "Auto login (background browser)",
  "取消后台登录": "Cancel background login",
  "续期详情": "Renewal details",
  "续期链": "Renewal chain",
  "检测依据": "Probe evidence",
  "官方长期令牌，无固定到期日": "Official long-lived token (no fixed expiry)",
  "官方长期令牌，不会过期，不需要续期": "Official long-lived token — no expiry, no renewal needed",
  "刷新令牌自动续期": "Auto renewal via refresh token",
  "账号密码自动重登": "Auto re-login with account credentials",
  "手动令牌（无法自动续期）": "Manual token (no auto renewal)",
  "尚未配置": "Not configured",
  "登录并启用续期": "Log in & enable renewal",
  "验证并导入": "Verify & import",
  "长期网站令牌": "Long-lived site token",
  "生成长期令牌（旧版）": "Generate long-lived token (legacy)",
  "导入后台令牌": "Import admin token",
  "导入访问令牌 / 登录响应": "Import access token / login response",
  "自动探测（默认）": "Auto detect (default)",
  "没有验证码": "No captcha",
  "Turnstile（自动等待）": "Turnstile (auto wait)",
  "图片 / 点选（需手动）": "Image / click (manual)",
  "滑块 / 拼图（需手动）": "Slider / puzzle (manual)",
  "ALTCHA 计算（自动）": "ALTCHA compute (auto)",
  "四步都通过：到期会自动续期，不需要你操作。": "All four checks passed — it renews automatically before expiry.",
  "已保存账号密码或 refresh 凭据": "Account credentials or refresh token saved",
  "登录不需要人工过验证码": "Login needs no manual captcha",
  "到期能自动续期": "Can renew automatically before expiry",
  "当前令牌有效": "Current token is valid",
  "还没有跑过续期链。": "The renewal chain has not run yet.",
  "此站只能撑到过期，无法自动续期——请补导一次完整登录响应（含 refresh_token）。": "This site can only last until the token expires and cannot auto-renew — import a full login response (with refresh_token)."
})
Object.assign(EN, {
  "登录站点": "Log in to site",
  "登录": "Log in",
  "续期": "Renewal",
  "账号密码登录": "Password login",
  "浏览器登录": "Browser login",
  "在浏览器里登录": "Log in via browser",
  "已有令牌？导入访问令牌 / 长期令牌": "Already have a token? Import access / long-lived token",
  "高级设置：验证码类型": "Advanced: captcha type",
  "适合有验证码的站：打开站点登录页，完成验证后会自动读取登录状态。": "For sites with a captcha: open the site login page and sign in; the session is read automatically.",
  "适合有验证码的站：打开站点登录页，完成验证后会自动读取登录状态；如果浏览器里已经有登录态，会直接读取。": "For sites with a captcha: open the site login page and sign in; if a session already exists in the browser it is read directly.",
  "支持本机 Chrome / Edge / Brave 的登录态。": "Reads sessions from local Chrome / Edge / Brave.",
  "登录并保存": "Log in & save",
  "打开站点登录页": "Open site login page",
  "取消等待": "Cancel waiting",
  "登录 / 更换凭据": "Log in / change credentials",
  "自动续期状态、到期时间与续期操作": "Auto-renewal status, expiry and actions"
})
Object.assign(EN, {
  "已有令牌？直接粘贴导入": "Already have a token? Paste it here",
  "到期时间": "Expires",
  "上次续期": "Last renewal",
  "暂无记录": "No record",
  "高级": "Advanced",
  "测试刷新令牌": "Test refresh token",
  "最近一次续期记录": "Last renewal record",
  "已开启自动续期：到期前会自动续上，不用你操作。": "Auto-renewal is on: it renews before expiry, no action needed.",
  "已开启自动续期：到期后会自动重新登录，不用你操作。": "Auto-renewal is on: it logs in again when expired, no action needed.",
  "已开启自动续期；如果站点要求验证码，到期时需要你手动登录一次。": "Auto-renewal is on; if the site asks for a captcha, you will need to log in once when it expires.",
  "还没有开启自动续期：到期后需要你重新登录。": "Auto-renewal is not set up: you will need to log in again after expiry."
})
Object.assign(EN, {
  "自动续期": "Auto renewal",
  "自动续期状态": "Auto-renewal status",
  "未登录": "Not logged in",
  "登录": "Log in",
  "从浏览器读取登录状态": "Read login state from browser",
  "检查刷新令牌": "Check refresh token",
  "重新检测登录方式": "Re-detect login method",
  "自动登录": "Auto login",
  "打开登录页手动登录": "Open login page to log in manually",
  "账号密码登录": "Password login",
  "浏览器登录（账号密码登录提示有验证码时用）": "Browser login (when password login asks for a captcha)",
  "自动登录：程序会打开一个独立浏览器，用上面的账号密码自动登录（需先填账号密码或已保存过）。": "Auto login: opens a separate browser and logs in with the credentials above (fill them in or have them saved first).",
  "手动登录：打开站点登录页，你自己登录一次，完成后会自动读取登录状态。": "Manual login: opens the site login page; sign in once and the session is read automatically.",
  "读取本机 Chrome / Edge / Brave 的登录状态。": "Reads login state from local Chrome / Edge / Brave.",
  "登录并保存": "Log in & save",
  "已有令牌？直接粘贴导入": "Already have a token? Paste it here",
  "高级": "Advanced",
  "到期时间": "Expires",
  "上次续期": "Last renewal",
  "暂无记录": "No record",
  "登录站点账号": "Log in to the site account"
})
Object.assign(EN, {
  "已开启自动续期": "Auto-renewal on",
  "自动续期（可能要验证码）": "Auto-renewal (captcha may be needed)",
  "未开启自动续期": "Auto-renewal off",
  "你现在": "Your status",
  "下一步": "Next step",
  "最多能做到": "Best possible",
  "还没登录这个站点": "Not logged in to this site yet",
  "点「登录」，用账号密码登录一次。": "Click “Log in” and sign in once with your account.",
  "登录后可以开启自动续期。": "After logging in, auto-renewal can be enabled.",
  "已登录，长期有效": "Logged in — long-lived",
  "不需要操作。": "No action needed.",
  "官方长期令牌不会过期，不需要续期。": "The official long-lived token does not expire and needs no renewal.",
  "已登录，自动续期已开启": "Logged in — auto-renewal on",
  "不需要操作，到期前会自动续上。": "No action needed; it renews automatically before expiry.",
  "完全自动：到期前自动续期，不用你再登录。": "Fully automatic: renews before expiry without logging in again.",
  "平时不用操作；如果到期前自动续期失败，需要你点「登录」过一次验证码。": "Nothing to do normally; if auto-renewal fails, click “Log in” and pass the captcha once.",
  "平时不用操作；如果自动续期失败，点「登录 / 更换凭据」重新登录一次。": "Nothing to do normally; if auto-renewal fails, click “Log in / change credentials” and log in once.",
  "最多：能自动刷新令牌；但登录需要你过一次验证码。": "Best possible: the token refreshes automatically, but logging in needs a captcha.",
  "最多：能自动续期；刷新令牌失效后需要你重新登录一次。": "Best possible: auto-renews; if the refresh token expires, log in again once.",
  "已登录，但还没开启自动续期": "Logged in — auto-renewal not set up",
  "点「立即续期」试一次；如果失败，点「登录 / 更换凭据」重新登录。": "Click “Renew now” to try; if it fails, click “Log in / change credentials”.",
  "点「登录 / 更换凭据」填写账号密码并登录，才能开启自动续期。": "Click “Log in / change credentials”, fill in your account and log in to enable auto-renewal.",
  "保存账号密码后可自动续期。": "Save your account credentials to enable auto-renewal.",
  "当前只能手动续期。": "Only manual renewal is possible right now.",
  "当前：还没登录这个站点。登录后系统会自动保存令牌并开启自动续期。": "Now: not logged in to this site. After login the token is saved and auto-renewal starts.",
  "当前：已登录": "Now: logged in",
  "。重新登录会更新现有令牌。": ". Logging in again replaces the current token."
})
Object.assign(EN, {
  "还没登录": "Not logged in",
  "长期有效": "Long-lived",
  "自动续期已开启": "Auto-renewal on",
  "自动续期已开启（可能要验证码）": "Auto-renewal on (captcha may be needed)",
  "还没开启自动续期": "Auto-renewal off",
  "登录一次就能开启自动续期。": "Log in once to turn on auto-renewal.",
  "官方长期令牌不会过期，不需要续期。": "The official long-lived token never expires; no renewal needed.",
  "到期前会自动续上，你不用管。": "It renews automatically before expiry — nothing to do.",
  "平时会自动续；遇到验证码时需要你登录一次。": "Renews automatically; if a captcha appears, log in once.",
  "平时会自动续；偶尔续不上时需要你重新登录一次。": "Renews automatically; if it fails, log in once.",
  "已经登录，但自动续期还没跑通。": "Logged in, but auto-renewal is not working yet.",
  "已经登录，但没有保存账号密码，过期后只能手动登录。": "Logged in, but no credentials saved; you will need to log in manually after expiry.",
  "不用操作。": "No action needed.",
  "不用操作，放着就行。": "No action needed — just leave it.",
  "点「立即续期」试试；不行就点「登录 / 更换凭据」重新登录。": "Click “Renew now”; if it fails, click “Log in / change credentials”.",
  "点「登录 / 更换凭据」填写账号密码并登录。": "Click “Log in / change credentials” and sign in.",
  "长期有效，不会过期。": "Long-lived — never expires.",
  "完全自动，到期自动续上。": "Fully automatic — renews before expiry.",
  "平时自动续；到期可能要你过一次验证码。": "Renews automatically; a captcha may be needed when it expires.",
  "平时自动续；失效时需要你登录一次。": "Renews automatically; log in once if it fails.",
  "保存账号密码后可自动续期。": "Save your account credentials to enable auto-renewal.",
  "只能手动续期。": "Manual renewal only.",
  "平时不用管；如果续不上，点「登录」过一次验证码。": "Nothing to do normally; if renewal fails, click “Log in” and pass the captcha.",
  "平时不用管；如果续不上，点「登录 / 更换凭据」重新登录。": "Nothing to do normally; if renewal fails, click “Log in / change credentials”."
})
Object.assign(EN, {
  "推荐先试这个：直接提交账号密码，没有验证码的站一次就能登上。": "Try this first: submits your account directly; sites without a captcha log in right away.",
  "提示有验证码？用浏览器登录": "Asked for a captcha? Use browser login",
  "程序开一个独立浏览器，用上面的账号密码自动登录，并等验证码通过（Turnstile / ALTCHA）。需要先填好账号密码。": "Opens a separate browser, logs in with the credentials above and waits for the captcha (Turnstile / ALTCHA). Fill in the credentials first.",
  "打开站点登录页，你自己完成登录（适合图片 / 滑块验证码）；完成后会自动读取登录状态。不需要在这里填密码。": "Opens the site login page so you can sign in yourself (for image / slider captchas); the session is read automatically. No password needed here.",
  "已有令牌？粘贴导入": "Already have a token? Paste it here",
  "不用账号密码：把站点登录后拿到的 access_token 或登录响应 JSON 粘贴进来，程序会校验并保存。适合站点没有密码登录，或你手上已经有令牌的情况。": "No account needed: paste the access_token or login response JSON from the site; it is verified and saved. Useful when the site has no password login or you already have a token."
})
Object.assign(EN, {
  "如果「登录并保存」提示需要验证码，点「自动登录」：程序会打开一个独立浏览器，用上面的账号密码自动登录，并等验证码通过。": "If “Log in & save” says a captcha is needed, click “Auto login”: it opens a separate browser, signs in with the credentials above and waits for the captcha.",
  "验证码过不去？手动登录": "Captcha not passing? Log in manually"
})
Object.assign(EN, {
  "登录一次后，系统会自动保存并续期。": "After logging in once, the token is saved and auto-renewal starts.",
  "到期前会自动续上，不需要你操作。": "It renews automatically before expiry — no action needed.",
  "平时会自动续；如果到期前续不上，需要你点「登录」过一次验证码。": "Renews automatically; if it fails before expiry, click “Log in” and pass the captcha once.",
  "平时会自动续；如果到期前续不上，需要你点「登录 / 更换凭据」重新登录一次。": "Renews automatically; if it fails before expiry, click “Log in / change credentials” and log in once.",
  "已登录，但自动续期还没跑通。点「立即续期」试一次。": "Logged in, but auto-renewal is not working yet. Click “Renew now” to try.",
  "还没保存账号密码，过期后只能手动登录。点「登录」保存一次即可开启自动续期。": "No credentials saved — you would need to log in manually after expiry. Click “Log in” once to enable auto-renewal.",
  "登录（过验证码）": "Log in (pass captcha)",
  "自动刷新": "auto refresh",
  "导入登录信息": "imported login info",
  "长期令牌": "long-lived token",
  "浏览器登录状态": "browser login state"
})
Object.assign(EN, {
})
Object.assign(EN, {
  "已开启": "On",
  "未开启": "Off",
  "已开启·需验证码": "On · captcha may be needed"
})
Object.assign(EN, {
  "还没有这个站点的登录凭据。": "No login credentials for this site yet.",
  "可持久续期：使用的是官方长期令牌，没有过期时间。": "Persistent renewal: the official long-lived token never expires.",
  "可持久续期：已保存账号密码，且站点登录不需要验证码，到期前能自动重新登录。": "Persistent renewal: credentials saved and login needs no captcha, so it can log in again before expiry.",
  "可持久续期：已保存刷新令牌，到期前会自动换新。": "Persistent renewal: refresh token saved and renews automatically before expiry.",
  "可持久续期：已有可自动续期的登录凭据。": "Persistent renewal: renewable credentials are available.",
  "不能完全持久：站点登录需要验证码，程序无法自动重登；刷新令牌有效时仍会自动续期。": "Not fully persistent: site login needs a captcha, so it cannot log in automatically; it still renews automatically while the refresh token is valid.",
  "不能完全持久：目前只有浏览器里的登录状态，没有可自动重登的账号密码。": "Not fully persistent: only a browser session exists, with no saved credentials to log in automatically.",
  "不能完全持久：目前只有刷新令牌，没有保存可自动重登的账号密码。": "Not fully persistent: only a refresh token exists, with no saved credentials to log in automatically.",
  "不能完全持久：目前只有临时续期凭据，还没法证明能一直自动续下去。": "Not fully persistent: only temporary renewal credentials exist.",
  "不能持久续期：站点登录需要验证码，程序无法自动重登。": "Not persistent: site login needs a captcha, so it cannot log in automatically.",
  "不能持久续期：保存了账号密码，但登录换不到新令牌（账号可能失效或被站点拒绝）。": "Not persistent: credentials are saved, but login cannot obtain a new token (account may be invalid or rejected).",
  "不能持久续期：刷新令牌已失效，且没有保存账号密码可以自动重登。": "Not persistent: the refresh token is invalid and no credentials are saved.",
  "不能持久续期：没有保存账号密码或刷新令牌，过期后只能手动登录。": "Not persistent: no credentials or refresh token saved; you will need to log in manually after expiry."
})
Object.assign(EN, {
  "站点登录需要验证码，程序不能自动重登；刷新令牌有效时会一直自动续，失效后需要你过一次验证码。": "Site login needs a captcha, so it cannot log in automatically; it keeps renewing while the refresh token is valid, and needs one captcha after that expires.",
  "现在靠浏览器里的登录状态续期；浏览器登录失效后需要你重新登录。想完全自动，点「登录 / 更换凭据」保存账号密码。": "Currently renewing from the browser session; when that expires you need to log in again. For full automation, click “Log in / change credentials” to save your account.",
  "现在靠刷新令牌自动续期；刷新令牌失效后需要你重新登录。想完全自动，点「登录 / 更换凭据」保存账号密码。": "Currently renewing with the refresh token; when it expires you need to log in again. For full automation, click “Log in / change credentials” to save your account.",
  "目前只有临时续期凭据；失效后需要你重新登录。想完全自动，点「登录 / 更换凭据」保存账号密码。": "Only temporary renewal credentials exist; when they expire you need to log in again. For full automation, click “Log in / change credentials” to save your account."
})
Object.assign(EN, {
  "已保存账号密码，但站点登录需要人工验证码，程序不能自动重登；刷新令牌有效时会一直自动续，失效后需要你手动过一次验证码。": "Credentials are saved, but the site login needs a manual captcha, so it cannot log in automatically; it keeps renewing while the refresh token is valid and needs one manual captcha after that.",
  "已保存账号密码，但站点登录有人机验证（Turnstile），直接密码登录过不去；可以点「登录」用自动登录让程序开浏览器过验证。刷新令牌有效时仍会自动续期。": "Credentials are saved, but the site uses Turnstile on login; direct password login fails. Click “Log in” and use auto login to pass it in a browser. It still renews automatically while the refresh token is valid.",
  "平时会自动续；到期前续不上时，需要你点「登录」过一次验证码。": "Renews automatically; if it fails before expiry, click “Log in” and pass the captcha once.",
  "平时会自动续；到期前续不上时，点「登录」用浏览器自动或手动登录一次。": "Renews automatically; if it fails before expiry, click “Log in” to use auto or manual browser login once.",
  "已保存账号密码，但还没实测跑通自动续期；点「立即续期」验证一次即可。": "Credentials are saved, but auto-renewal has not been verified yet; click “Renew now” to verify once.",
  "平时会自动续；如果到期前续不上，点「立即续期」或重新登录一次。": "Renews automatically; if it fails before expiry, click “Renew now” or log in again."
})
Object.assign(EN, {
  "自动续期已失败": "Auto-renewal failed",
  "刷新令牌已失效，站点登录又需要人机验证，程序不能自动重登；请点「登录」过一次验证（可用自动登录或手动登录）。": "The refresh token is invalid and site login needs a captcha, so it cannot log in automatically. Click “Log in” and pass the verification (auto or manual browser login).",
  "刷新令牌已失效，账号密码自动登录也没成功；请点「登录」重新登录一次。": "The refresh token is invalid and credential login also failed. Click “Log in” and sign in again.",
  "刷新令牌已失效，且没有保存账号密码可以自动重登；请点「登录」重新登录一次。": "The refresh token is invalid and no credentials are saved. Click “Log in” and sign in again.",
  "登录（过验证）": "Log in (verify)",
  "续期冷却中（10 分钟内已试过），稍后再试": "Renewal is cooling down (tried within 10 minutes) — try again later",
  "最近一次续期失败，需要你重新登录一次": "Last renewal failed — log in again once"
})
Object.assign(EN, {
  "需要重新登录": "Log in again",
  "刷新令牌已失效，点「自动登录」让程序重新登录即可。": "The refresh token is invalid; click “Auto login” to let the program sign in again.",
  "站点登录有 Turnstile 验证；已保存账号密码，程序可以打开独立浏览器自动通过验证。": "The site uses Turnstile on login; credentials are saved, so the program can open a separate browser and pass it automatically.",
  "手动登录": "Log in manually",
  "刷新或登录暂时没成功；站点登录有 Turnstile，可点「自动登录」让程序开浏览器过验证。": "Refresh/login did not succeed yet; the site uses Turnstile — click “Auto login” to pass it in a browser."
})
Object.assign(EN, {
  "刷新令牌已失效，需要重新登录一次。": "The refresh token is invalid — log in again once.",
  "站点地址没填好，无法连接站点。": "The site address is missing or invalid, so the site cannot be reached.",
  "站点拒绝了登录令牌（HTTP 401/403），需要重新登录。": "The site rejected the login token (HTTP 401/403) — log in again.",
  "站点登录需要人机验证。": "Site login requires human verification.",
  "当前可自动续期：已保存刷新令牌；刷新令牌失效后需要你重新登录。想更持久，点「登录 / 更换凭据」保存账号密码。": "Auto-renewal is on via the saved refresh token; when it expires you need to log in again. For longer persistence, click “Log in / change credentials” to save your account.",
  "可持久续期：已保存账号密码，站点登录的 Turnstile 可交给浏览器自动通过。": "Persistent renewal: credentials are saved and Turnstile can be passed by the browser automatically.",
  "站点登录需要人工过验证码，程序不能自动重登；刷新令牌有效时会一直自动续，失效后需要你手动登录一次。": "Site login needs a manual captcha, so it cannot log in automatically; it keeps renewing while the refresh token is valid, and needs one manual login after that expires."
})
Object.assign(EN, {
  "点「登录」，用账号密码登录一次。": "Click “Log in” and sign in once with your account.",
  "登录后系统会保存令牌，并在到期前自动续期。": "After login the token is saved and renewed automatically before expiry.",
  "如果自动续期失败，这里会显示原因并告诉你怎么处理。": "If auto-renewal fails, the reason and next step appear here.",
  "不用操作。": "No action needed.",
  "没有到期时间，不需要续期。": "No expiry — no renewal needed.",
  "如果站点撤销了这枚令牌，需要重新登录一次。": "If the site revokes this token, log in again once.",
  "当前登录还能用到 {when}；刷新令牌已失效，点「自动登录」让程序重新登录即可。": "Current login works until {when}; the refresh token is invalid — click “Auto login” to sign in again.",
  "刷新令牌已失效，点「自动登录」让程序重新登录即可。": "The refresh token is invalid — click “Auto login” to sign in again.",
  "点「自动登录」让程序在浏览器里过验证并重新登录。": "Click “Auto login” to pass the verification in a browser and sign in again.",
  "登录成功后，之后到期前又会自动续期。": "After login, it will renew automatically before expiry again.",
  "自动登录没成功的话，点「手动登录」自己过一次验证。": "If auto login fails, click “Log in manually” and pass the verification yourself.",
  "点「登录」重新登录一次。": "Click “Log in” and sign in again.",
  "登录成功后，到期前会自动续期。": "After login, it renews automatically before expiry.",
  "登录后续期还失败，就看这里的错误提示处理。": "If renewal still fails after login, follow the error shown here.",
  "到期前会自动用刷新令牌换新，延长登录有效期。": "Before expiry it rotates the refresh token to extend the session.",
  "刷新令牌失效后，需要点「登录 / 更换凭据」重新登录一次。": "If the refresh token expires, click “Log in / change credentials” and sign in again.",
  "到期前系统会自动续期，让读余额 / 读用量一直可用。": "Before expiry it renews automatically so balance and usage reads keep working.",
  "正常情况下不会失败；如果失败，这里会显示原因并提示你点哪个按钮。": "Normally it will not fail; if it does, the reason and next button appear here.",
  "到期前系统会自动用刷新令牌续期。": "Before expiry it renews automatically with the refresh token.",
  "刷新令牌失效后，点「登录（过验证码）」手动过一次验证码。": "If the refresh token expires, click “Log in (captcha)” and pass the captcha once.",
  "续不上时，点「登录」用自动登录（浏览器过验证）或手动登录一次。": "If renewal fails, click “Log in” and use auto login (browser verification) or manual login once.",
  "点「立即续期」验证一次。": "Click “Renew now” to verify once.",
  "验证通过后，到期前会自动续期。": "Once verified, it renews automatically before expiry.",
  "如果验证失败，点「登录 / 更换凭据」重新登录一次。": "If verification fails, click “Log in / change credentials” and sign in again.",
  "到期前会自动读取浏览器里的登录状态续期。": "Before expiry it reads the browser session and renews.",
  "浏览器登录失效后，点「登录 / 更换凭据」重新登录一次。": "When the browser session expires, click “Log in / change credentials” and sign in again.",
  "到期前会自动用已保存的续期凭据续期。": "Before expiry it renews with the saved renewable credentials.",
  "失效后，点「登录 / 更换凭据」重新登录一次。": "After it expires, click “Log in / change credentials” and sign in again.",
  "续期暂时没成功；站点登录有 Turnstile，可点「自动登录」让程序开浏览器过验证。": "Renewal did not succeed yet; the site uses Turnstile — click “Auto login” to pass it in a browser.",
  "点「自动登录」过验证并重新登录一次。": "Click “Auto login” to pass the verification and sign in again.",
  "自动登录不行就点「手动登录」自己过一次验证。": "If auto login fails, click “Log in manually” and pass the verification yourself.",
  "点「立即续期」试一次。": "Click “Renew now” to try once.",
  "点「登录 / 更换凭据」填写账号密码并登录。": "Click “Log in / change credentials” and sign in.",
  "续期跑通后，到期前会自动续上，不用你操作。": "Once renewal works, it renews automatically before expiry — no action needed.",
  "还是不行就点「登录 / 更换凭据」重新登录一次。": "If it still fails, click “Log in / change credentials” and sign in again.",
  "登录后就能开启自动续期。": "After logging in, auto-renewal can be enabled.",
  "现在": "Now",
  "到期前": "Before expiry",
  "如果续不上": "If it fails"
})
Object.assign(EN, {
  "如果续不上": "If renewal fails",
  "续期失败时": "If renewal fails",
  "登录后系统会保存令牌，到期前会自动续期。": "After login the token is saved and renewed automatically before expiry.",
  "没有可用的登录凭据时才需要你重新登录。": "You only need to log in again when no credentials are available.",
  "站点撤销令牌后，需要重新登录一次。": "If the site revokes the token, log in again once.",
  "登录成功后会拿到新的刷新令牌，之后到期前会自动续期。": "After login a new refresh token is issued and renewal continues automatically before expiry.",
  "自动登录过不去时，点「手动登录」自己过一次验证。": "If auto login cannot pass, click “Log in manually” and pass the verification yourself.",
  "重新登录时需要你过一次验证码。": "Logging in again requires passing a captcha.",
  "登录失败时按页面提示核对账号密码。": "If login fails, check the account credentials as prompted.",
  "正常情况下不需要你处理。": "Normally no action is needed from you.",
  "验证不通过时，点「登录 / 更换凭据」重新登录一次。": "If verification fails, click “Log in / change credentials” and sign in again.",
  "账号密码登录": "password login",
  "到期前会依次自动：": "Before expiry it automatically runs: "
})
Object.assign(EN, {
  "持久化说明": "Persistence"
})
Object.assign(EN, {
  "为什么": "Why",
  "下一步": "Next step",
  "可持久续期": "Persistent renewal",
  "不能持久续期": "Not persistent",
  "还不能持久续期": "Not yet persistent",
  "还没有这个站点的登录凭据，因此无法续期。": "No login credentials for this site yet, so it cannot renew.",
  "使用的是官方长期令牌，没有过期时间。": "Uses the official long-lived token with no expiry time.",
  "不用操作，已是最佳状态。": "No action needed — this is the best state.",
  "站点撤销令牌后，需要重新登录一次。": "If the site revokes the token, log in again once.",
  "只保存了刷新令牌，没有保存账号密码；刷新令牌失效后需要重新登录。保存账号密码后可升级为可持久续期。": "Only a refresh token is saved; when it expires you need to log in again. Saving credentials upgrades this to persistent renewal.",
  "点「登录 / 更换凭据」保存账号密码，升级为可持久续期（不点也不影响当前自动续期）。": "Click “Log in / change credentials” to save your account and upgrade to persistent renewal (skipping it does not affect current auto-renewal).",
  "已保存账号密码，站点登录的 Turnstile 可交给浏览器自动通过。": "Credentials are saved; Turnstile can be passed by the browser automatically.",
  "已保存账号密码，且站点登录不需要验证码，到期前能自动重新登录。": "Credentials are saved and login needs no captcha, so it can log in automatically before expiry.",
  "已保存刷新令牌，到期前会自动换新。": "Refresh token is saved and renews automatically before expiry.",
  "已有可自动续期的登录凭据。": "Renewable login credentials are available.",
  "站点登录必须人工过验证码，程序无法自动重登；刷新令牌有效期间会自动续期。": "Site login requires a manual captcha, so it cannot log in automatically; it renews automatically while the refresh token is valid.",
  "不用操作，当前已是这个站能做到的最佳状态。": "No action needed — this is the best this site allows.",
  "站点登录有 Turnstile；已保存账号密码，但还没实测跑通自动登录。": "The site uses Turnstile; credentials are saved, but auto login has not been verified yet.",
  "点「立即续期」验证一次，跑通后即可自动续期。": "Click “Renew now” to verify once; after it succeeds, renewal becomes automatic.",
  "验证通过后，到期前会自动续期；届时也可用浏览器自动登录过 Turnstile。": "Once verified, it renews automatically before expiry and can use browser auto login for Turnstile.",
  "已保存账号密码，但还没实测跑通自动续期。": "Credentials are saved, but auto-renewal has not been verified yet.",
  "验证通过后，到期前会自动续期。": "Once verified, it renews automatically before expiry.",
  "验证不通过时，点「登录 / 更换凭据」重新登录一次。": "If verification fails, click “Log in / change credentials” and sign in again.",
  "只有浏览器里的登录状态，没有保存账号密码；浏览器登录失效后需要重新登录。保存账号密码后可升级为可持久续期。": "Only a browser session exists; when it expires you need to log in again. Saving credentials upgrades this to persistent renewal.",
  "点「登录 / 更换凭据」保存账号密码，升级为可持久续期。": "Click “Log in / change credentials” to save your account and upgrade to persistent renewal.",
  "只有临时续期凭据，失效后需要重新登录。保存账号密码后可升级为可持久续期。": "Only temporary renewal credentials exist; save your account to upgrade to persistent renewal.",
  "续期暂时没成功；站点登录有 Turnstile，可用浏览器自动登录过验证。": "Renewal did not succeed yet; the site uses Turnstile, which browser auto login can pass.",
  "点「自动登录」过验证并重新登录一次。": "Click “Auto login” to pass the verification and sign in again.",
  "自动登录过不去时，点「手动登录」自己过一次验证。": "If auto login cannot pass, click “Log in manually” and pass the verification yourself.",
  "站点登录需要人工验证码，程序无法自动重登。": "Site login requires a manual captcha, so it cannot log in automatically.",
  "保存了账号密码，但登录换不到新令牌（账号可能失效或被站点拒绝）。": "Credentials are saved, but login cannot obtain a new token (account may be invalid or rejected).",
  "刷新令牌已失效，且没有保存账号密码可以自动重登。": "The refresh token is invalid and no credentials are saved.",
  "没有保存账号密码或刷新令牌，过期后只能手动登录。": "No credentials or refresh token saved; you will need to log in manually after expiry.",
  "续期跑通后，到期前会自动续上，不用你操作。": "Once renewal works, it renews automatically before expiry — no action needed.",
  "还是不行就点「登录 / 更换凭据」重新登录一次。": "If it still fails, click “Log in / change credentials” and sign in again.",
  "登录后就能开启自动续期。": "After logging in, auto-renewal can be enabled.",
  "刷新令牌已失效（站点拒绝），但当前登录还能用到 {when}；站点登录有 Turnstile，可用浏览器自动登录重新登录。": "Refresh token was rejected, but the current login still works until {when}; the site uses Turnstile and browser auto login can sign in again.",
  "刷新令牌已失效（站点拒绝）；站点登录有 Turnstile，可用浏览器自动登录重新登录。": "Refresh token was rejected; the site uses Turnstile and browser auto login can sign in again.",
  "点「自动登录」让程序在浏览器里过验证并重新登录，恢复后即可继续自动续期。": "Click “Auto login” to pass the verification in a browser and sign in again; auto-renewal resumes afterwards.",
  "登录成功后会拿到新的刷新令牌，之后到期前会自动续期。": "After login a new refresh token is issued and renewal continues automatically before expiry.",
  "刷新令牌已失效，站点登录又需要人机验证，程序不能自动重登；当前登录还能用到 {when}。": "Refresh token is invalid and site login needs a captcha; current login still works until {when}.",
  "刷新令牌已失效，账号密码自动登录也没成功；当前登录还能用到 {when}。": "Refresh token is invalid and credential login also failed; current login still works until {when}.",
  "刷新令牌已失效，且没有保存账号密码可以自动重登；当前登录还能用到 {when}。": "Refresh token is invalid and no credentials are saved; current login still works until {when}."
})
Object.assign(EN, {
  "可持久": "Persistent",
  "不能持久": "Not persistent",
  "未验证": "Unverified"
})
Object.assign(EN, {
  "待持久": "Nearly persistent",
  "跑通后即可升级为可持久续期。": "Once it succeeds, it upgrades to persistent renewal."
})
Object.assign(EN, {
  "续期已失败": "Renewal failed",
  "还没开启自动续期": "Auto-renewal not set up",
  "续期失败": "Renewal failed",
  "未开启": "Off"
})
Object.assign(EN, {
  "阈值": "Threshold",
  "告警阈值：余额低于这个数会提示充值": "Alert threshold: warns when balance drops below this"
})
Object.assign(EN, {
  "到期": " to expiry"
})
Object.assign(EN, {
  "「登录并保存」适合没有验证码的站；被验证码拦住时点「自动登录」，程序会开浏览器自动过验证。": "“Log in & save” works for sites without a captcha; if a captcha appears, click “Auto login” and the program opens a browser to pass it.",
  "验证码过不去？": "Captcha not passing?",
  "打开登录页手动登录": "Open login page to log in manually",
  "适合图片 / 滑块验证码，不需要在这里填密码。": "For image / slider captchas — no password needed here."
})
Object.assign(EN, {
  "被验证码拦住时，点「自动登录」让程序开浏览器过验证。": "If a captcha blocks you, click “Auto login” and the program passes it in a browser.",
  "用浏览器手动登录": "Log in via browser",
  "粘贴令牌导入": "Paste token",
  "已有 access_token 或长期令牌": "Have an access_token or long-lived token?",
  "还没登录 · 登录后系统会自动保存令牌并续期": "Not logged in · the token is saved and renewed after login"
})

Object.assign(EN, {
  "不可用": "Unavailable",
  "这次手动探测没有成功：{reason}。它不进可用率分母，但这一条供给此刻不可用": "This manual probe did not succeed: {reason}. It is excluded from the availability denominator, but this offer is unavailable right now",
  "探测中": "Probing"
})
Object.assign(EN, {
  "登录并续期": "Log in & renew",
  "自动续期·需验证码": "Auto-renew · captcha on relogin",
  "刷新令牌已失效": "Refresh token invalid",
  "刷新已失效": "Refresh invalid",
  "自动续期（可能要验证码）": "Auto-renewal (captcha may be needed on relogin)",
  "刷新令牌有效期间，到期前会自动续期，不用你操作。只有刷新令牌本身失效或被站点拒绝时，重新登录需要人工过一次验证码。": "While the refresh token is valid it renews automatically before expiry with no action needed. Only if the refresh token itself expires or is rejected does signing in again need a manual captcha.",
  "点一下就够：能自动登录就直接登录；被验证码拦住时自动打开后台浏览器，能自动过验证的直接过，过不了的让你在窗口里完成验证。": "One click is enough: it signs in directly when possible; if a captcha blocks it, a background browser opens and passes it automatically, or lets you finish it in the window.",
  "正在自动登录…": "Signing in…",
  "后台浏览器登录中…": "Browser login…",
  "同步余额中…": "Syncing balance…",
  "登录成功 · 识别为 {kind}（{via} 协议），令牌已自动获取并开始续期": "Logged in · detected {kind} ({via} protocol); token acquired and auto-renewal started"
})

Object.assign(EN, {
  "可疑原因": "Suspicion reason",
  "推理不达标": "Reasoning check failed",
  "输出截断": "Output truncated",
  "指纹不符": "Fingerprint mismatch",
  "用量虚报": "Usage inflated",
  "真实响应异常": "Bad real responses",
  "推理测试不达标：随机短题答错 2 道以上，模型可能被降智/量化": "Reasoning check failed: 2+ randomized short questions were wrong — the model may be quantized or downgraded"
})

Object.assign(EN, {
  '未公布模型': 'No published models',
  '后台分组': 'Admin groups',
  '可用渠道': 'Available channels',
  '模型广场': 'Model plaza',
  '公开价格表': 'Public price list',
  '本地已落价': 'Local pricing',
  '本地': 'Local',
  '渠道 {total} 条': '{total} channels',
  '渠道 {total} 条（异常 {bad}）': '{total} channels ({bad} failing)',
  '站点没有公布这个分组的模型价格': 'The site does not publish model prices for this group',
  '，只知道分组倍率 {rate}': '; only the group multiplier {rate} is known',
  '；已有 {n} 把 Key': '; {n} key(s) already exist',
  '可以先建 Key，同步后再按这个倍率落价': 'You can create a key first; prices will apply this multiplier after sync',
})

Object.assign(EN, {
  '跳过 1 小时内明确不可用': 'Skip clearly unavailable (1h)',
  '{n} / {total} 个': '{n} / {total}',
  '1 小时内探过且明确不可用（Key 无效、冷却中、不可用、结果可疑）的模型跳过不探；超过 1 小时或没有明确失败证据的照常探':
    'Skip models probed within the last hour with clear failure evidence (invalid key, cooling down, unavailable, suspicious); older or unproven models are still probed',
})

Object.assign(EN, {
  '可能降级': 'Possibly degraded',
  '来自渠道状态：同一分组的 {model} 在渠道状态里降级；此模型没有单独渠道记录，只提示可能降级，不阻断准入':
    'From channel status: the primary model {model} in the same group is degraded; this model has no separate channel record, shown as possibly degraded only and not blocked from admission',
  '来自渠道状态：同一分组的 {model} 在渠道状态里报错；此模型没有单独渠道记录，只提示可能不可用，不阻断准入':
    'From channel status: the primary model {model} in the same group reports an error; this model has no separate channel record, shown as possibly unavailable only and not blocked from admission',
})

Object.assign(EN, {
  '探针证据已过期（超过 1 小时），数值已隐藏': 'Probe evidence is stale (over 1 hour); values hidden'
})
