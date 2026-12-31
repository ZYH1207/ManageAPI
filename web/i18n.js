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

export function toggleLang() {
  setLang(current === 'zh' ? 'en' : 'zh')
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
  // 精确词典优先，没收录再试带变量的正则表——拼出来的动态串（「4 个站点…45 次探测」）
  // 只能靠正则翻，而 t() 以前只查词典，于是这类串在英文界面里始终是中文。
  const hit = EN[key] ?? hitPattern(key)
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
  // 概览「今日 Token / 平均响应」两张卡的动态行
  [/^输入 (.+) \/ 输出 (.+) \/ 缓存 (.+)$/, 'in $1 / out $2 / cache $3'],
  [/^今天 (\d[\d,]*) 次请求的均值$/, 'mean of $1 requests today'],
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
  // 监控变动描述（core/monitor.js 生成，含站方数据没法整句进词典）
  [/^(.+)倍率下调至 ([\d.]+)$/, '$1 rate down to $2'],
  [/^(.+)倍率上调至 ([\d.]+)$/, '$1 rate up to $2'],
  [/^(.+) 官方降价$/, '$1 official price dropped'],
  [/^(.+) 恢复供给$/, '$1 is back'],
  [/^(.+) ([\d.]+) → ([\d.]+)$/, '$1 $2 → $3'],
  [/^同样用 (.+)，现在选「(.+)」最划算$/, 'Same $1 — cheapest at "$2" right now'],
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
  "单档价": "single price",
  "站点标价和官方两档都对不上": "site price matches neither off-peak nor peak",
  "缺基准价": "No benchmark price",
  "官方这个模型有两档价，但站点标价对不上任何一档": "The official price has two tiers, but this site price matches neither",
  "峰价（入）": "Peak in",
  "峰价（出）": "Peak out",
  "峰谷价 · 谷价自动按官方比例算": "Peak/off-peak · off-peak auto",
  "单档价": "Single price",
  "这个模型的基准价没有谷价档，按单档价收费": "This site bills this model at a single price",
  "这家站没标谷价，按单档价收；如果它其实分峰谷，点「设谷价」补上两档":
    "This site lists no off-peak price, so it bills at a single price; if it does split peak/off-peak, click 'Set off-peak' and fill both tiers",
  "设谷价": "Set off-peak",
  "只填峰价：有峰谷的模型，谷价按基准价里的谷/峰比自动算（官方是 ×0.5，即除以 2），不用手填；没峰谷的模型填一次价就行。": "Fill the peak price only. For peak/off-peak models the off-peak price is derived from the benchmark ratio (×0.5 officially), so no manual entry; single-price models just need one number.",
  "「谷价（入/出）」只在站点谷价不是官方一半时才需要填，填了就以你填的为准。": "Only fill the off-peak columns when the site off-peak price is not half of the official one; whatever you type wins.",
  "站点峰价（输入，每百万 token）。谷价不用填，默认按官方比例算": "Site peak price (input, per Mtok). Off-peak is derived by default.",
  "站点峰价（输出，每百万 token）。谷价不用填，默认按官方比例算": "Site peak price (output, per Mtok). Off-peak is derived by default.",
  "输入价": "Input price",
  "输出价": "Output price",
  "谷价": "Off-peak",
  "自动": "auto",
  "峰谷价": "Peak / off-peak",
  "每百万 token。有峰谷的模型填峰价，没峰谷的填唯一价": "Per 1M tokens. Peak price for peak/off-peak models, the single price otherwise.",
  "按基准价的谷/峰比自动算，不用手填": "Derived from the benchmark off-peak/peak ratio; no need to type it.",
  "有峰谷的模型：输入价、输出价填峰价，谷价按官方比例自动算（多数站就是除以 2）；没峰谷的模型填一次价，按单档算。": "Peak/off-peak models: fill input and output with the peak price; the off-peak side is derived automatically (÷2 at most sites). Flat models: one price is enough.",
  // ---- 概览榜单
  '榜单': 'Leaderboards',
  '忽略模型：全局生效，不参与比价、决策、路由和探针': 'Ignored models: global — excluded from pricing, decisions, routing and probes',
  '全局生效：按模型名生效、跨所有站点；站点价目表里仍会列出它们，只是标上「已忽略」。': 'Global: matched by model name across all sites; site price lists still show them, tagged as ignored.',
  '站点排行榜': 'Site leaderboard',
  '调用次数': 'Requests',
  '宝藏': 'Hidden gems',
  '近 30 天': 'Last 30 days',
  '现在峰段': 'peak now',
  '现在谷段': 'off-peak now',
  '谷': 'Off-peak',
  '峰段：工作日 09-12、14-18；其余时段与周末按谷价': 'Peak: weekdays 09-12 and 14-18; all other hours and weekends are off-peak',
  '峰谷价': 'Peak / off-peak',
  '输入价（标价）': 'Input (list price)',
  '输出价（标价）': 'Output (list price)',
  '折算综合价 /M': 'Blended /M',
  '谷价（入）': 'Off-peak in',
  '与基准价不一致': 'Differs from benchmark',
  '站点价已按价目表写入，这里只提示差额': 'Site prices are already written from its price list; this only flags the gap',
  '站内': 'site',
  '基准': 'bench',
  '（谷价档）': ' (off-peak tier)',
  '打开价目表核对': 'Open price list',
  '显示该分组全部模型': 'Show all models in this group',
  '读取价目表': 'Load price list',
  '按 Key 所在分组列出全部模型；站点没给价的可以逐个填。': 'Lists every model in the groups your keys belong to; fill in any price the site did not return.',
  '读不到站点价目表：{err}。可以按下面的手动填价。': 'Cannot read the site price list: {err}. You can still fill prices in by hand.',
  '站点没有返回这个分组的模型': 'the site returned no models for this group',
  '价格 = 站点原价 × 分组倍率；有峰谷的模型填峰价，谷价按官方比例自动算（多数站就是 ÷2）。折算按你的真实 token 结构加权，和比价页「标价折算」同一口径。':
    'price = site list price × group multiplier; for peak/off-peak models enter the peak price and the off-peak price is derived at the official ratio (÷2 for most sites). Blended cost uses your real token mix, same basis as the pricing page.',
  '按 Key 所在分组列出全部模型；没读到价的可以在这里直接填。': 'Lists every model in the groups your keys belong to; fill in prices the site did not return.',
  '按 Key 所在分组列出全部模型：价格是站点原价乘分组倍率；站点没给价的，点「修改」直接填。':
    'Every model in the groups your keys belong to: price = site list price × group multiplier; click Edit to fill in what the site did not return.',
  '读不到站点价目表：{err}。已经接进来的模型仍可在上面改价。': 'Cannot read the site price list: {err}. Connected models can still be edited above.',
  '已忽略': 'ignored',
  '手填': 'manual',
  '自动': 'auto',
  '修改': 'Edit',
  '保存': 'Save',
  '取消': 'Cancel',
  '取消忽略': 'Un-ignore',
  '折算 /M': 'Blended /M',
  '谷价': 'Off-peak',
  '已保存这个模型的价：{model}': 'Saved the price for {model}',
  '已取消忽略 {model}': 'Un-ignored {model}',
  '网关没有返回分组模型清单': 'The gateway returned no group model list',
  '只读：看看这几把 Key 所在的分组里还有哪些模型，价格按分组倍率折算。': 'Read-only: see what else this key group offers, priced with the group multiplier.',
  '读不到站点价目表：{err}。已接入的模型仍可在这里改价。': 'Cannot read the site price list: {err}. Connected models can still be edited here.',
  '已接入': 'connected',
  '未接入': 'not connected',
  '倍率未知': 'multiplier unknown',
  '{n} 个模型': '{n} models',
  '下面是这几把 Key 所在分组的全部模型（按分组倍率折算后的成交价），仅作参考。': 'All models in the groups your keys belong to (after the group multiplier), for reference.',
  '站点没有返回这些分组的模型清单。': 'The site did not return a model list for these groups.',
  '读取中…': 'Loading…',
  '状态': 'Status',
  '模型': 'Model',
  '谷价（出）': 'Off-peak out',
  '折叠后的谷价（输入，每百万 token）。填了就按它算，不再靠基准价峰/谷比推':
    'Off-peak input price (per Mtok). Once filled we use it instead of deriving from the benchmark peak/off-peak ratio',
  '折叠后的谷价（输出，每百万 token）。填了就按它算，不再靠基准价峰/谷比推':
    'Off-peak output price (per Mtok). Once filled we use it instead of deriving from the benchmark peak/off-peak ratio',
  '「谷价（入/出）」填了就按你填的算（每百万 token），不用再等基准价补谷价；留空则按基准价的峰/谷比自动还原。':
    'Off-peak in/out are used as-is once filled (per Mtok) — no need to wait for the benchmark; when empty we derive them from the benchmark peak/off-peak ratio.',
  '标价=谷价 · 峰价 ×{factor}': 'Listed at off-peak · peak ×{factor}',
  '标价=峰价 · 不分时段': 'Listed at peak · one tier only',
  '站点价目表上的输入价（可能就是谷价）；识别成谷价时峰价按 ×{factor} 还原':
    'Input price from the site price list (may already be the off-peak price); when detected as off-peak, peak is ×{factor}',
  '站点价目表上的输出价（可能就是谷价）；识别成谷价时峰价按 ×{factor} 还原':
    'Output price from the site price list (may already be the off-peak price); when detected as off-peak, peak is ×{factor}',
  '输入价 / 输出价 是站点价目表上的标价：识别成「按谷价挂」的站，标价就是谷价，峰价 = 标价 ×2（这里已折算）；判断不了的行标「待补」——先去基准价页补谷价，或在这里直接手填单价。':
    'Input / output are the list prices from the site: for sites listed at off-peak, the list price IS the off-peak price and peak = list ×2 (already applied here). Rows we cannot decide are marked "pending" — add the benchmark off-peak price first, or type the price here.',
  '折算综合价按你的真实 token 结构加权（输入占约 {share}），和比价页「标价折算」同一口径。':
    'Blended price is weighted by your real token mix (input ≈{share}), same basis as "List price" on the pricing page.',
  '自动': 'Auto',
  '按谷价挂': 'Listed at off-peak',
  '峰谷': 'Peak / off-peak',
  '按峰价': 'at peak price',
  '判断不了': 'undetermined',
  '没有站点按谷价挂': 'no offer is listed at off-peak',
  '按站点原价和基准价的峰/谷两档价对比识别：命中谷价 → 该站按谷价挂，真实倍率 = 站点倍率 × 2；命中峰价 → 站点按峰价卖，直接乘倍率；都没有 → 判断不了，只按标价算。':
    'Detected by comparing each site price with the benchmark peak and off-peak pairs: '
    + 'a match on the off-peak pair means the site lists off-peak prices (real ratio = site ratio × 2); '
    + 'a match on the peak pair means it lists peak prices; no match stays undetermined and is priced as listed.',
  '站点把谷价当基准价挂出来，同步时按基准价的峰/谷折算：真实倍率 = {ratio} × {factor}':
    'This site lists the off-peak price; sync converts it with the benchmark peak/off-peak pair, so the real ratio is {ratio} × {factor}',
  '谷价（空闲时段价）填了才有用：比价页会在峰价下面多一行「谷」，并按官方时段标出现在是峰还是谷。峰段：工作日 09-12、14-18；其余时段与周末按谷价。留空就只按峰价算。':
    'Off-peak prices only matter if filled in: the pricing page then shows a 「off-peak」 line under the peak price and marks which band you are in right now. Peak: weekdays 09-12 and 14-18; everything else and weekends are off-peak. Leave it blank to price by peak only.',
  '谷价（入 / 出）': 'Off-peak (in / out)',
  '按时段价排序': 'Sort by current slot',
  '按当前时段价排序：谷段时按谷价重排，关闭时一律按峰价': 'Sort by the price of the current slot: re-rank by off-peak price during off-peak hours; when off, always rank by peak price',
  '已开': 'on',
  '峰段': 'peak',
  '谷段': 'off-peak',
  '峰': 'Peak',
  '当前 {time} 处于{slot}': 'Now {time}, {slot} hours',
  '已按时段价排序': 'Sorted by current-slot price',
  '已恢复按峰价排序': 'Back to peak-price sorting',
  '决策页已按时段价排序': 'Decision page now sorted by current-slot price',
  '挂谷价的站按谷价参与比较': 'off-peak sites compared at their off-peak price',
  '谷段：挂谷价的站按谷价参与比较，价格列显示谷价、副行写峰价（没挂谷价的站仍是峰价）。这张表说的是「现在下哪一单更省」；网关选站也走同一口径。':
    'Off-peak hours: sites that list off-peak prices are compared at that price; the price column shows the off-peak figure with the peak one underneath (sites without off-peak prices stay at peak). This table answers "which site is cheapest right now", and the gateway picks with the same basis.',
  '决策页已恢复按峰价排序': 'Decision page back to peak-price sorting',
  '按上方「决策侧重」排序（{mode}），想改「可用」那几条的先后就拖动行首的 ⠿ 把手，或者点「置顶」把它挪到第一位——这两件事都会写成手动顺序，网关下一次选站就按它来。不可信的站不会因为你拖它而排到前面，排序偏好也改不了准入。':
    'Sorted by 决策侧重 above ({mode}). To reorder the routable rows, drag the ⠿ handle at the start of a row, or click Pin to move that row to the top — both write a manual order, and the gateway picks by that order on the next request. Untrusted sites will not move to the front because you drag them, and sort preference never changes admission.',
  '稳定': 'Stability',
  '余额续航': 'Quota runway',
  '时间范围': 'Time range',
  '天': 'days',
  '年': 'yr',
  '可用 {avail} · 成功率 {succ} · {n} 次': 'Uptime {avail} · success {succ} · {n} calls',
  '余额 {quota} · 日均 {per} · 已用 {spend}': 'Quota {quota} · daily {per} · spent {spend}',
  '探针可用性 × 真实成功率：探针满分但线上报错的站会掉下来': 'Probe uptime × real success rate — a site that passes probes but errors online drops',
  '余额 ÷ 本窗口日均实付花费，能撑多少天；按每站实际用到的模型价目表折算':
    'Quota ÷ average daily effective spend in this window — how many days it lasts; priced from the models each site actually serves',
  '真实网关请求（按所选时间窗口），错误率高的站要留个心眼': 'Real gateway requests in the selected window — keep an eye on high error rates',
  '实付单价（含缓存命中与实测输入占比）÷ 质量 × 可用性；只比同模型，已剔除不可信供给——和顶部挂牌 blended 价不是一个口径':
    'Effective price (cache-aware, measured input mix) ÷ quality × availability; same model only, untrusted offers excluded — not the same figure as the list-price blended headline',
  '实付单价（含缓存命中）÷ 质量 × 可用性；只比同模型，已剔除不可信供给':
    'Effective price (cache-aware) ÷ quality × availability; same model only, untrusted offers excluded',
  '探针质量与真实成功率各占一半，再叠可用性': 'Probe quality and real success rate, then availability',
  '质量与可用性都高、你还没怎么用的站': 'High quality and uptime, but you barely use it',
  '占 {pct}% · 错误 {err}': '{pct}% of calls · errors {err}',
  '实付 {price}': 'paid {price}',
  '首字 {ms}ms': 'TTFT {ms}ms',
  '同模型最省': 'Cheapest for this model',
  '比最省贵 {pct}%': '{pct}% above cheapest',
  '探针 {q} · 可用 {avail} · 错误 {err}': 'Probe {q} · uptime {avail} · errors {err}',
  '质量 {q} · 可用 {avail} · 占 {share}% 调用': 'Quality {q} · uptime {avail} · {share}% of calls',
  '展开全部 {n} 个': 'Show all {n}',
  '未上榜：{list}': 'Not ranked: {list}',
  '、': ', ',
  '探测样本不足': 'too few probes',
  '质量不够高': 'quality too low',
  '可用性不够高': 'availability too low',
  '调用占比已很高': 'share of calls already high',
  '没有余额数据': 'no quota data',
  '用量模型没有可计价供给': 'no priced offer for the models used',
  '本窗口没有消耗': 'no spend in this window',
  '暂时没有满足条件的站点': 'No site qualifies yet',
  '分': 'pts',
  '标价折算': 'List price',
  '实测成本': 'Measured cost',
  // ---- 排序口径（保守 / 实测）+ 峰谷口径修正
  '保守': 'Conservative',
  '实测': 'Measured',
  '排序口径': 'Sort basis',
  '切换排序口径：表格怎么排，网关就按同一口径选站——第 1 行永远是它下一次会调的那条':
    'Switch the sort basis: the table and the gateway route on the same one, so row 1 is always what it calls next',
  '实测口径：按每条供给自己的缓存命中率折算，主数字是「你实际大概会付多少」。表格和网关都按这个口径选站——第 1 行就是它下一次会调的那条。':
    'Measured: converts each offer\'s own cache hit rate into roughly what you would actually pay. Table and gateway both route on it, so row 1 is the next target.',
  '先验': 'prior',
  '探针': 'probe',
  '这条供给还没有缓存样本，按全局先验收敛值折算——不是实测，别当准数':
    'No cache samples for this offer yet; priced with the global prior — not a measurement',
  '命中率来自探针样本，样本还不多': 'Hit rate comes from probe samples; still thin',
  '命中率来自这条供给的逐单记账': 'Hit rate comes from this offer\'s own request log',
  '已切到实测口径：表格和网关都按「你实际大概会付多少」排':
    'Switched to measured: table and gateway now sort by what you actually pay',
  '已切回保守口径：表格和网关都按名义单价排（不赌缓存命中）':
    'Back to conservative: table and gateway sort by list price (no cache bet)',
  '切换排序口径失败：{msg}': 'Failed to switch the sort basis: {msg}',
  '口径：判断不了': 'Basis: unclear',
  '口径：自动': 'Basis: auto',
  '口径：标价=谷价': 'Basis: list = off-peak',
  '口径：标价=峰价': 'Basis: list = peak',
  '口径：不分峰谷': 'Basis: flat',
  '自动 = 按站点原价与基准价对比判断；也可以直接断言这条供给的标价是峰价还是谷价':
    'Auto = inferred by comparing the site base price with the benchmark; you can also assert directly whether the list price is peak or off-peak',
  '已恢复自动判断': 'Back to auto detection',
  '已设为不分峰谷（只有一档价）': 'Set to flat pricing (single tier)',
  '已设为标价=峰价': 'Set to list = peak price',
  '已设为标价=谷价（峰价按基准价的谷/峰比还原）': 'Set to list = off-peak price (peak restored via the benchmark ratio)',
  '打开价目表': 'Open price list',
  '上游模型': 'Upstream model',
  '单档': 'single tier',
  '待补': 'to fill in',
  '已手动指定': 'set by hand',
  '还没定价': 'not priced yet',
  '这个站还没有同步到模型。点「完整同步」读一次站点价目表。': 'No models synced for this site yet — run a full sync to read its price list.',
  '倍率 = 站点公布的分组倍率；「谷 / 峰」是折算后的实际单价。判不了峰谷的行会标「待补」——先去基准价页给它补上谷价，或在这里手填单价。':
    'Rate is the group multiplier published by the site; the off-peak / peak figures are the resulting unit prices. Rows whose peak/off-peak basis cannot be determined are marked "to fill in" — add the off-peak price on the benchmark page, or type the unit price here.',
  '站点公布的倍率（乘在基准价上）。手填单价优先于倍率':
    'The rate published by the site (applied to the benchmark price). A hand-typed unit price takes precedence over the rate.',
  '在站点卡上点「价目表」即可填倍率或单价': 'Click "Price list" on the site card to fill in a rate or unit price',
  '待补价': 'Needs a price',
  '这几条现在只能按单档算，补完自动重判': 'these stay single-tier until you fill them in',
  '基准价缺谷价': 'benchmark has no off-peak price',
  '站点没给原价': 'site gives no base price',
  '还没有基准价': 'no benchmark yet',
  '站点自定义基价': 'site uses a custom base price',
  '补基准价 / 谷价': 'Fill benchmark / off-peak',
  '填站点倍率': 'Set site multiplier',
  '口径：待补': 'basis: to fill',
  '这条供给的峰谷口径判断不了：同步后会提示你补基准价或站点倍率，补完自动重判':
    'Peak/off-peak basis unknown here — the sync result will prompt you to fill in the benchmark or the site multiplier, then it re-detects',
  '自定义基价': 'custom base price',
  '没有原价': 'no site base price',
  '去比价页点那行的「口径」可手动指定': 'open the pricing page and click that row\'s basis to set it by hand',
  '命中': 'hit',
  '{sym}/M · 含缓存': '{sym}/M incl. cache',
  '实测': 'measured',
  '实测：套上这条供给自己的缓存命中率；排序仍按左边不看缓存的保守价':
    'Measured: applies this offer’s own cache hit rate; ranking still uses the no-cache price',
  // ---- 侧边栏
  '概览': 'Overview',
  '状态与排名': 'Status & ranking',
  '站点': 'Sites',
  '比价': 'Pricing',
  '同一模型对比': 'Same model, side by side',
  '智能决策': 'Routing',
  '选站与手动调整': 'Auto pick & manual order',
  '探针': 'Probes',
  '检测是否偷工': 'Quality checks',
  '网关': 'Gateway',
  '一个入口接管': 'One endpoint',
  '用量': 'Usage',
  '消耗统计': 'Token spend',
  '基准价': 'Benchmarks',
  '官方价参照': 'Official reference prices',
  '使用说明': 'Docs',
  '联系我们': 'Contact',
  '汇率 USD→CNY': 'FX USD→CNY',
  '切换语言': 'Switch language',
  '个人专属API网关': 'Your personal API gateway',
  '这个工具怎么用、为什么这么设计': 'How to use it, and why it works this way',

  // ---- 顶栏 / 通知
  '通知': 'Notifications',
  '全部已读': 'Mark all read',
  '条未读': 'unread',

  // ---- 页面副标题
  '当前状态一眼看完': 'Everything at a glance',
  '同一模型跨站对比': 'Cross-site comparison',
  '候选排序与手动调整': 'Candidates and manual order',
  '指纹 / 截断 / 计费 / 缓存': 'Fingerprint / truncation / billing / cache',
  '一个入口接管全部流量': 'One endpoint for all traffic',
  '按 Key / 模型 / 站点统计': 'By key / model / site',
  '倍率换算的参照物': 'The baseline for ratio conversion',

  // ---- 通用
  '保存': 'Save',
  '网站地址': 'Site URL',
  'API 端点': 'API endpoint',
  '只用于卡片上的「打开站点」按钮，填后台网址即可': 'Only used by the card\u2019s "open site" button — paste the dashboard URL',
  '程序真正请求的地址，一般形如 https://站点域名/v1': 'The address the app actually calls, usually https://your-site/v1',
  '整站填一次即可，所有 Key 共用。': 'Set once per site — every key shares it.',
  '程序真正请求的地址，整站共用一份；没写 /v1 会自动补':
    'The address the app actually calls; one per site. /v1 is appended automatically',
  '站点信息': 'Site details',
  '名称': 'Name',
  '报价币种': 'Price currency',
  '这个分组来自该行所属的 Key；同一个模型要挂到另一档套餐，就在站点页给那个分组加一把 Key':
    'This group comes from the row’s Key; to track the same model on another plan, add a Key under that group on the site page',
  '整理分组': 'Tidy groups',
  '把供给行上的分组对齐到它所属的 Key，并合并同站同模型的重复行——先预览再落库':
    'Align each supply row’s group with the Key it belongs to, and merge duplicate rows for the same site and model — preview first, then apply',
  '分组都对得上，没有重复行': 'Groups already line up; no duplicate rows',
  '{n} 条供给的分组和它所属的 Key 不一致：': '{n} supply rows disagree with the group of their Key:',
  '{n} 组同站同模型的重复行：': '{n} duplicate groups for the same site and model:',
  '另有 {n} 条供给没挂 Key（无法判断归属，保持不动）': 'Another {n} rows have no Key attached (ownership unknown, left untouched)',
  '对齐分组不会改变价格，合并重复行会删掉信息较少的那条。确认执行？':
    'Aligning groups does not change prices; merging duplicates drops the row with less information. Apply now?',
  '已整理：{m} 条供给归到 Key 的分组，合并 {d} 条重复行':
    'Tidied: {m} rows moved to their Key’s group, {d} duplicate rows merged',
  '未分组': 'No group',
  '导入登录响应': 'Import login response',
  '登录响应（JSON，或直接贴 access token）': 'Login response (JSON, or paste the access token)',
  '站点开了人机验证？手动导入登录响应': 'Site uses a captcha? Import the login response manually',
  '账号密码登录被站点的人机验证拦住了，改走这条：':
    'Password sign-in was blocked by the site’s captcha — use this instead:',
  '这个站拒绝了刷新令牌（可能是会话到期，也可能是临时拦截；网关会隔几小时重试）。一直失败就重新登录并导入新的登录响应：':
    'This site rejected the refresh token (the session may have expired, or it may be a temporary block; the gateway retries every few hours). If it keeps failing, sign in again and import a new login response:',
  '在浏览器里拿到登录响应后贴到这里（里面有 refresh_token 就能自动续期；站点自己的登录会话寿命到期后仍需重新导入）：':
    'Paste the login response you captured in the browser here (a refresh_token renews it automatically; once the site’s own login session expires you still need to import again):',
  '怎么拿：正常登录站点后台 → 打开开发者工具 → 网络（Network）→ 找登录请求 → 把响应 JSON 整体贴进来。 本工具不做验证码绕过。':
    'How to get it: sign in to the site normally → open DevTools → Network → find the login request → paste the whole response JSON. This tool does not bypass captchas.',
  '立即续期': 'Renew now',
  '立刻续期一次': 'Renew once now',
  '自动续期': 'Auto-renew',
  '未登录': 'Not signed in',
  '已过期': 'Expired',
  '自动': 'Auto',
  '不续期': 'No auto-renew',
  '到期': 'expires',
  '重新读取': 'Reload',
  '会自动续期：快到期时用刷新令牌换新的；站点自己的登录会话寿命到期后仍需重新导入':
    'Renews itself with the refresh token before expiry; once the site’s own login session expires you still need to import again',
  '会自动续期：过期时用账号密码重新登录': 'Renews itself: it signs in again with the saved account when it expires',
  '这个站没法自动续期，过期后重新账号登录一次': 'This site cannot auto-renew; sign in again once it expires',
  '用站点后台账号登录一次，之后自动续期': 'Sign in once with the site account; it renews itself afterwards',
  '用站点后台账号登录，自动获取并续期令牌': 'Sign in with the site account to fetch and renew the token automatically',
  '还没有站点登录态：余额、公告、分组识别都用不了。点上面的「账号登录」，之后自动续期。':
    'No site session yet: balance, announcements and group detection are off. Click “Sign in” above; it renews itself afterwards.',
  '未登录：余额、公告、分组识别、用量核对都不可用':
    'Not signed in: balance, announcements, group detection and usage checks are unavailable',
  '登录态有效：过期会自动续期': 'Session valid: renews itself before expiry',
  '登录态已失效：余额、公告、分组识别暂时不可用，请重新账号登录':
    'Session expired: balance, announcements and group detection are down — sign in again',
  '登录态已失效：站点拒绝了刷新令牌，自动续期已暂停，请重新登录并导入登录响应':
    'Session dead: the site rejected the refresh token, so auto-renew is paused — sign in again and paste the login response',
  '需重新导入': 'Needs re-import',
  '重新导入': 'Re-import',
  '站点已拒绝刷新令牌（站点自己的登录会话可能有固定寿命，刷新不一定能延长）：重新登录一次并导入新的登录响应即可恢复':
    'The site rejected the refresh token (the site’s own login session may have a fixed lifetime that refreshing cannot extend): sign in once and import a new login response to recover',
  '重新登录一次：把浏览器里的登录响应导入后，自动续期恢复':
    'Sign in again: after importing the browser login response, auto-renew resumes',
  '登录态可用，但不会自动续期': 'Session works but does not renew itself',
  '全部续期': 'Renew all',
  '已续期 {n} 个站点': 'Renewed {n} site(s)',
  '续期 {ok} 个，{n} 个失败：{error}': 'Renewed {ok}; {n} failed: {error}',
  '把登录态失效的站点依次续期一次（刷新令牌优先），再重新采集账单':
    'Renews every expired site once (refresh token first), then re-reads the bills',
  '{n} 个站点登录态已失效，续上才读得到账单':
    '{n} site session(s) expired — bills only come back once they are renewed',
  '还没有站点登录态：先到站点页「账号登录」':
    'No site session yet: sign in from the Sites page first',
  '有站点没开账单接口，读不到就显示未采集':
    'Some sites expose no billing API; those stay uncaptured',
  '从站点读分组，选你买的那个，倍率自动填到下面所有模型':
    'Read groups from the site, pick the one you bought, and the rate fills in for every model below',
  '自动判定': 'Auto-detected',
  '已判定': 'detected',
  '无证据': 'no evidence',
  '一次都没成功过：质量按“未知”的先验 0.5 折算，不再当 1.0（否则没证据的站会和健康站同权）':
    'Never succeeded once: quality uses the "unknown" prior 0.5 instead of 1.0, so an unevidenced site cannot tie with a healthy one',
  '粘住上次的站': 'sticky (kept last good site)',
  '未测': 'n/a',
  '实测': 'actual',
  '今天还没有经过网关的请求，命中率先按全局先验折算；下一条请求开始就会变成实测值。':
    'No gateway traffic today yet — hit rate falls back to the global prior until the first request lands.',
  '今天的实测命中率：': "Today's measured cache hit rate: ",
  '（{n} 单 · 缓存读 {c} / 计费输入 {b}）——下面「命中率」列里标「实测」的就是按这个口径逐单算的，探针值只用来判断站点支不支持缓存。':
    ' ({n} requests · cache read {c} / billed input {b}). Rows marked "actual" use exactly this per-request figure; probe values only tell whether the site supports caching.',
  '实测·少': 'actual (few)',
  '探针': 'probe',
  '先验': 'prior',
  '原始命中率': 'raw hit rate',
  '单有效样本': 'valid samples',
  '剔除冷启动': 'cold-start dropped',
  '单': '',
  '样本偏少，已向全局水平收缩，别当精确值': 'few samples: shrunk toward the overall level, do not treat as exact',
  '按逐单记账加权算出的实际命中率': 'hit rate computed from per-request billing records, token-weighted',
  '没测到缓存命中率，按全局先验折算；不当作 0，否则新站会被系统性排到后面':
    'No cache-hit measurement for this offer, so the global prior is used; treating it as 0 would systematically push new sites to the bottom.',
  '快慢': 'speed',
  '通常水平': 'usual level',
  '压回': 'capped',
  '真实流量实测：你自己请求的真实首字': 'Measured on your own traffic: the real time to first token',
  '探针是 1k 级短请求，比真实请求快很多；这里只做对照': 'The probe is a ~1k-token short request and much faster than real traffic; shown for comparison only',
  '这一档只有探针数据（1k 级短请求），只能证明「不慢」，所以最高 1.00': 'This tier only has probe data (a ~1k-token short request); it can only prove "not slow", so it caps at 1.00',
  '短对话': 'short chat',
  '中等对话': 'medium chat',
  '长对话': 'long chat',
  '按对话长度看': 'View by chat length',
  '首字TTFS': 'First token (TTFS)',
  '输出速度TPS': 'Output speed (TPS)',
  '等第一个字': 'time to first token',
  '每秒出多少字': 'tokens per second',
  '每百万 token': 'per million tokens',
  '只有短请求测试': 'short requests only',
  '比短对话慢': 'slower than short chats by',
  '秒': 's',
  '既没有真实流量样本，也没有探针结果': 'No real-traffic samples and no probe result',
  '没有解码速度样本：首字到了但输出 token 太少时算不出来':
    'No decode-speed sample: when the reply is too short there are not enough tokens to measure output speed',
  '扣掉首字之后，解码阶段每秒输出的 token 数':
    'Tokens per second in the decode phase, after the first token has arrived',
  '探针是 1k 级短请求，只能证明「这个站不慢」；真实长对话的首字会比它慢很多':
    'The probe is a ~1k-token short request: it can only show the site is not slow. A real long chat waits much longer for its first token',
  '真实流量实测：你自己发出去的请求真正等了多久才等到第一个字':
    'Measured on real traffic: how long your own request really waited for its first token',
  '首字随对话变长而变慢：同一家站短对话 5 秒、长对话 9 秒很常见。选一个长度，首字和输出速度两列都只按这一档显示，横向才有可比性':
    'Time to first token grows with the conversation. The same site often takes 5s on a short chat and 9s on a long one. Pick a length and both speed columns show only that size, so the comparison is fair',
  '同一家站：长对话的首字 ÷ 短对话的首字。1.5 倍以内算平稳，3 倍以上说明它扛不住长上下文':
    'Same site: first token on long chats ÷ first token on short chats. Under 1.5× is steady; over 3× means it cannot carry a long context',
  '↑↓ 手动调整先后：只在「可用」的站之间有效': '↑↓ reorder manually: only affects routable sites',
  '实测只有 {n} 条样本，偏差按 {pct}% 计入':
    'Only {n} measured sample(s): the deviation counts at {pct}%',
  '各档首字一般': 'typical first token by chat length',
  '实测·未同档': 'actual · size not matched',
  '次实测请求': 'measured requests',
  '这一档是真实流量（你自己请求的实测值）': 'This tier uses real traffic: your own requests',
  '这一档是真实流量，但还没有「同档」样本：先按全部实测算，且不给超额——不同前缀长度之间不可比':
    'This tier uses real traffic, but has no sample of the same prefix size yet: the all-size typical value applies and no bonus is given — different prefix sizes are not comparable',
  '未同档，不给超额，已压回 1.00': 'Size not matched: no bonus, capped at 1.00',
  '首字随上下文变长而变慢，所以取「和这次请求同档」的样本做参考；同档样本不够时会退回全档并标注':
    'Time to first token grows with prefix size, so the typical value is taken from samples of the same size as this request; when too few exist it falls back to all sizes and says so',
  '按前缀长度分档的首字一般值：这就是同一家站「越聊越慢」的幅度':
    'Typical first token per prefix size: how much slower this site gets as the conversation grows',
  '探针档不给超额，已压回 1.00': 'The probe tier gives no bonus; clamped back to 1.00',
  '快慢 = 首字分 × 速度分的几何平均；1.00 = 该档的通常水平': 'Speed = geometric mean of the TTFT and speed scores; 1.00 = the usual level of its own tier',
  '最低': 'lowest',
  '最高': 'highest',
  '比上一条': 'vs prev',
  '高出': 'higher by',
  '低了': 'lower by',
  '探针成功的次数，越多越可信': 'successful probe count; more is more trustworthy',
  '可靠度 × 快慢': 'reliability × speed',
  '可靠度': 'reliability',
  '质量 = 混合价 ÷ 质量；1.00 = 该模型的中位水平': 'quality = blended price ÷ quality; 1.00 = the median for this model',
  '样本少，置信度低': 'few samples, low confidence',
  '样本少，结论可能抖动；点开看探测记录': 'few samples — the number may move; open the probe records',
  '同类站首字一般': 'typical first token for similar sites:',
  '同类站出字一般': 'typical output speed for similar sites:',
  '首字分': 'first-token score',
  '速度分': 'speed score',
  '体验分 = 首字分 × 速度分的几何平均；1.00 = 该模型的中位水平，>1 表示比中位快':
    'Experience = geometric mean of the first-token and speed scores; 1.00 is this model’s median, above 1 is faster than the median',
  '没测到首字与速度，按中位水平 1.00 计（不奖不罚）':
    'No first-token or speed data yet: counted as the median (1.00), neither rewarded nor penalised',
  '输出速度：扣掉首字之后的解码阶段每秒 token 数':
    'Output speed: tokens per second during decoding, excluding the first token',
  '决策侧重': 'Routing preference',
  '排序键': 'Sort key',
  '为什么排这里': 'Why this rank',
  '排序键最优': 'best sort key',
  '粘住上次': 'sticky',
  '打平·证据量': 'tie · more evidence',
  '打平·余额': 'tie · more balance',
  '打平·固定次序': 'tie · stable order',
  '准入': 'gate',
  '手动顺序': 'manual order',
  '同一轮探针里比最快的那条慢多少：已扣掉本机带宽/链路的公共延迟，跨轮可比；绝对毫秒只在本机网络稳定时有意义':
    'How much slower than the fastest target in the same probe round: the shared local-network latency is subtracted, so it is comparable across rounds.',
  '价格': 'Price',
  '性价比': 'Value',
  '质量': 'Quality',
  '名义单价最低': 'Lowest nominal price',
  '价格 ÷ 质量（默认）': 'Price ÷ quality (default)',
  '质量最高，同质量比价格': 'Best quality, then price',
  '只比名义单价，最便宜的排第一。质量仍然用来挡掉不合格的供给，但不参与排序。':
    'Nominal price only — the cheapest comes first. Quality still excludes unfit offers but does not rank them.',
  '按「有效成本 = 价格 ÷ 质量」排序：降智的站名义价再低，除下来也会更贵。':
    'Rank by effective cost = price ÷ quality: a degraded site looks expensive once divided by its quality.',
  '按质量从高到低排，质量相同才比价格。适合「输出必须可信、贵一点无所谓」的时候。':
    'Rank by quality, breaking ties by price. For when trust matters more than cost.',
  '备注': 'Note',
  '可选': 'optional',
  '例如：XX 中转站': 'e.g. My Relay',
  '编辑': 'Edit',
  '编辑站点信息：名称、网站地址、API 端点、备注': 'Edit site details: name, site URL, API endpoint, note',
  '网站地址是卡片上「打开站点」跳的页面；API 端点是程序请求的地址。':
    'The site URL is what the card\u2019s "open site" button opens; the API endpoint is what the app calls.',
  '站点信息已保存': 'Site details saved',
  '站点名称不能为空': 'Site name cannot be empty',
  '取消': 'Cancel',
  '删除': 'Delete',
  '关闭': 'Close',
  '知道了': 'Got it',
  '展开': 'Expand',
  '收起': 'Collapse',
  '添加': 'Add',
  '恢复': 'Restore',
  '上移': 'Move up',
  '下移': 'Move down',
  '置顶': 'Pin',
  '取消置顶': 'Unpin',
  '置顶：把这一条挪到第一位，网关按这个顺序选站':
    'Pin: moves this row to the top; the gateway picks by this order',
  '取消置顶：清空手动顺序，回到自动排序':
    'Unpin: clears the manual order and returns to automatic ranking',
  '这张表按手动顺序显示，网关也按它选站':
    'This table follows the manual order, and so does gateway routing',
  '已把「{site}」置顶，网关下一次选站就用它':
    'Pinned 「{site}」 — the gateway will pick it on the next request',
  '「{site}」已移到第 {n} 位': 'Moved 「{site}」 to #{n}',
  '拖动改变顺序': 'Drag to reorder',
  '拖动改变顺序，拖完立刻生效':
    'Drag to reorder — applied as soon as you drop it',
  '已取消置顶，回到自动排序': 'Unpinned — back to automatic ranking',
  '表格按谷价排': 'sorted by off-peak price',
  '表格按实测口径排': 'sorted by measured cost',
  '此刻是谷段：这张表的排序键用谷价（分时段计价的站半价），网关选站也按同一个口径——第 1 行就是它下一次会调的那条':
    'Off-peak now: this table ranks by off-peak price (time-of-day sites bill half), and gateway routing uses the same basis — row 1 is exactly what it will call next.',
  '这张表的排序键与网关选站用的口径不同，所以第 1 行不一定是它要调的站。「当前」徽章标的那行才是':
    'This table ranks on a different basis than gateway routing, so row 1 is not necessarily the site it will call. The row with the Current badge is.',
  '谷段：分时段计价的站按谷价参与比较和选站':
    'Off-peak: time-of-day sites are compared and routed at their off-peak price',
  '谷段：排序键用谷价（分时段计价的站半价），价格列显示谷价、副行写峰价。网关选站也走同一口径，所以表格第 1 行就是它下一次会调的那条。':
    'Off-peak: the sort key uses the off-peak price (time-of-day sites bill half); the price column shows off-peak with peak underneath. Gateway routing uses the same basis, so row 1 is what it will call next.',
  '拖动 ⠿ 把手改顺序：拖到哪一行就是那一名，松手立刻生效（网关下一次选站就按这个顺序）。「置顶」把这一条直接挪到第一位；第一行按钮是「取消置顶」，清空手动顺序回到自动排序':
    'Drag the ⠿ handle to reorder: dropping a row on a position puts it there and applies immediately (the gateway picks by that order next). Pin moves the row straight to the top; on the first row the button becomes Unpin, which clears the manual order.',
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
  '上游模型名': 'Upstream model',
  '模式': 'Mode',
  '输入价': 'Input',
  '输出价': 'Output',
  '输入': 'Input',
  '输出': 'Output',
  '缓存命中': 'Cached',
  '平均首字': 'Avg TTFT',
  '平均耗时': 'Avg latency',
  '请求数': 'Requests',
  '总计': 'Total',
  '币种': 'Currency',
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
  '比最贵省': 'Saves vs priciest',
  '在售 {n}': '{n} active',
  '已定价 {n} · 待定价 {m}': '{n} priced · {m} unpriced',
  '全部已定价': 'All priced',
  '共 {n} 个模型': '{n} models total',
  '最贵 ÷ 最便宜 {x}×': 'Priciest ÷ cheapest {x}×',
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
  '评分过期': 'score expired',
  '可用率低': 'low availability',
  '指纹不符': 'fingerprint mismatch',
  '输出截断': 'output truncated',
  '用量虚报': 'inflated usage',
  '计费异常': 'billing anomaly',
  '固定开销': 'fixed overhead',
  '缓存数据可疑': 'suspicious cache data',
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
  '导出配置': 'Export config',
  '令牌': 'Token',
  '选分组': 'Pick group',
  '分组倍率': 'Group ratios',
  '全部恢复为站点值': 'Restore all to site values',
  '改一次，该分组所有模型一起变': 'One edit updates every model in this group',
  '还没有 Key，加一个才能拉模型。': 'No key yet — add one to sync models.',
  '余额未录入': 'Balance not set',
  '从站点读分组，选你买的那个，倍率自动填到下面所有模型': 'Read groups from the site, pick yours, ratios fill in below',
  '用管理令牌拉站方用量，和我们的估算对比': 'Pull the site\u2019s own usage and compare with our estimate',
  '这把 Key 属于这个分组，点这里换': 'This key belongs to this group — click to change',
  '还没选分组，点这里选（会顺便把倍率填好）': 'No group yet — click to pick one (ratios fill in too)',
  '这把 Key 属于站点的哪个分组，同步模型时会自动带上': 'Which group this key belongs to; carried into model sync',
  '改这里就是自定义倍率，不影响站点原始值': 'Editing here is a custom ratio; the site value is kept',
  '恢复成站点公布的倍率': 'Restore the ratio published by the site',
  '把这个站所有自定义倍率改回站点公布的值': 'Reset every custom ratio on this site',
  '扣费核对': 'Billing check',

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
  '探测全部免费模型': 'Probe every free model',
  '真打一次请求：指纹、截断、计费，顺带量首字':
    'Send one real request: fingerprint, truncation, billing, plus TTFT',
  '把这一页的免费模型逐个真打一遍，每条约 3~5 个请求':
    'Send one real request per free model on this page, 3–5 requests each',
  '这一页还没有免费模型可探测': 'No free model on this page to probe',
  '没有探测结果：这个站可能还没同步模型列表':
    'No probe result: this site may not have synced its model list yet',
  '探测完成：可用': 'Probe finished: usable',
  '自动探测': 'Auto probe',
  '评分有效期': 'Score TTL',
  '小时': 'hours',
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
  '未截断': 'Not truncated',
  '已截断': 'Truncated',
  '计费正常': 'Billing normal',
  '次': 'runs',

  // ---- 网关
  '网关地址': 'Gateway URL',
  '关闭网关': 'Turn off gateway',
  '开启网关': 'Turn on gateway',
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
  'Anthropic 客户端会自动拼 /v1/messages，Gemini 客户端会自动拼 /v1beta；三种方言共用同一把 Key':
    'Anthropic clients append /v1/messages and Gemini clients append /v1beta automatically; all three dialects share one key',
  '网关 Key': 'Gateway key',

  // ---- 用量
  '这里只统计走 ManageAPI 网关的请求。DSH 插件直连渠道的用量记在插件自己那边，不混进这张站点表——它没有供给也没有价格，混进来只会让「按站点」多出几个不存在的站。':
    'Only requests through the ManageAPI gateway are counted here. DSH plugin direct-channel usage is tracked on the plugin side and stays out of this table — those channels have no offers or prices, so counting them would just invent extra “stations”.',
  '按天': 'By day',
  '按 Key': 'By key',
  '按模型': 'By model',
  '按站点': 'By site',
  '7 天': '7 days',
  '30 天': '30 days',
  '90 天': '90 days',
  'token': 'tokens',

  // ---- 基准价
  '从站点导入官方价': 'Import official prices',
  '以此站已填价为准': 'Use this site\u2019s prices',
  '载入内置参考价': 'Load built-in prices',
  '空闲输入': 'Off-peak in',
  '空闲输出': 'Off-peak out',
  '基准价是「倍率」的换算参照。三条路：从站点导入官方价、以此站已填价为准、或载入内置参考价。':
    'Benchmarks are what ratios convert against. Three sources: import official prices from a site, use a site\u2019s own prices, or load the built-in list.',
  '条官方价': 'prices',
  '优先用令牌读「可用渠道」，没有则用模型广场': 'Read available channels with a token, falling back to the model plaza',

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
  '网关运行中': 'Gateway on',
  '网关已关闭': 'Gateway off',
  '不可信': 'untrusted',
  '账号登录': 'Account login',
  '分组与价格': 'Groups & prices',
  '命中率': 'hit rate',
  '排序规则与口径说明': 'How the order is decided',
  '内置平台': 'Built-in platforms',
  '最近 10 次': 'Last 10',
  '证据': 'Evidence',
  // 量词：卡片上的「Key 3 把」在英文里只留数字（上面的标签已经说明是 Key）
  '把': '',
  '（小字为显示名 / 来源）': '(small text: display name / source)',
  '只读站点公开 / 后台数据，不打真实对话请求':
    'Reads public / dashboard data only, never sends real chat requests',
  '余额要走站点后台接口，得先在站点卡上填「令牌」；令牌过期时这里会整排失败。':
    'Balances come from the site dashboard API, so set a token on the site card first; once the token expires this whole chart fails.',
  '探测全部（最多 20 个）': 'Probe all (up to 20)',
  '每个模型发 3~5 个请求：指纹 + 计费、截断，必要时再问身份自述、连发两次缓存。结果进入评分，路由据此排除可疑的站。':
    'Each model gets 3–5 requests: fingerprint + billing, truncation, plus a self-identification question and a double cache probe when needed. Results feed the score, and routing uses it to drop suspicious sites.',
  '首字快慢不设上限，统一由「质量」里的快慢按同类站一般值折算':
    'Latency has no hard cap — it folds into quality as a relative score against comparable sites',
  '有效期决定「允许错过几轮探测」：最近一次有效证据（探针或真实调用）超过它就判过期。 探测间隔不能超过有效期的一半，否则供给会在两轮探测之间整段过期。':
    'The TTL decides how many probe rounds you may miss: if the latest valid evidence (probe or real call) is older than the TTL, the score counts as expired. The probe interval must stay under half the TTL, or supplies expire between two rounds.',

  // 概览 / 决策 / 探针的状态说明
  '默认按「有效成本 = 价格 ÷ 质量」排序，用 ↑↓ 手动调整「可用」那几条的先后——不可信的站不会因为你拖它而排到前面。':
    'Sorted by effective cost (price ÷ quality). Use ↑↓ to reorder the available ones — an untrusted site will not move up just because you drag it.',

  // 比价
  '已定价的供给是只读的：输入/输出价 = 站点广场单价（手填价的行显示手填值），倍率是「单价 ÷ 基准价」算出来的、不在这里改，币种跟随右上角开关。要改价或换分组去「站点」页的「分组与价格」，还没定价的在下面的表格里填。':
    'Priced supplies are read-only here: input/output price comes from the site price list (rows you typed show your own value), the ratio is computed as price ÷ benchmark and is not edited here, and the currency follows the switch at the top right. To change a price or group, go to the “Groups & prices” panel on the Sites page; unpriced supplies are filled in the table below.',

  // 比价
  '价格直接改，失焦即保存。「{sym}/百万 token」是综合成本：输入按 25%、输出按 75% 加权。人民币标价的站按「基准价」页里的汇率折算成美元比较。':
    'Edit prices inline; saved on blur. {sym}/Mtok is a blended cost: 25% input, 75% output. CNY-priced sites convert at the rate on the Benchmarks page.',
  '{sym}/百万 token': '{sym}/Mtok',

  // 探针
  '主动探测': 'Active probing',
  '每个模型发 5 个请求：指纹 + 计费、截断、缓存（连发两次）、身份自述。结果进入评分，路由据此排除可疑的站。':
    'Five requests per model: fingerprint + billing, truncation, cache (twice), self-identification. The results feed the score that routing uses to exclude suspicious sites.',
  '探测全部（最多 5 个）': 'Probe all (max 5)',
  '指纹 100% 表示每次都精确返回了要求的内容，低于这个值说明上游可能把请求转给了别的模型。 截断一栏是「没被截断」的比例，计费一栏是「用量正常」的比例。':
    'Fingerprint 100% means the exact requested output came back every time; lower means the upstream may be rerouting. Truncation is the share not truncated; Billing is the share with normal usage.',

  // 网关
  '网关入口': 'Gateway endpoint',
  '路由决策': 'Routing decisions',

  // 用量
  '柱高按 token 总量，悬停看当天明细。': 'Bar height is total tokens; hover for that day.',
  '查看数据表': 'View data table',
  '调整站点顺序：方向键上移/下移，Home 置顶': 'Reorder sites: Arrow keys move, Home pins to top',
  '调整选站顺序：方向键上移/下移，Home 置顶': 'Reorder candidates: Arrow keys move, Home pins to top',
  '日期': 'Date',
  '合计': 'Total',
  '{day}：{total} token，{req} 次请求': '{day}: {total} tokens, {req} requests',

  // 基准价（<b>标题</b> 后面的片段）
  '：优先用「令牌」读该站的「可用渠道」（数据最全，不要求开广场），读不到再回落「模型广场」。只补空缺、不覆盖你已有的条目。':
    ': reads the site\u2019s available channels with a token (richest data, no plaza needed), falling back to the model plaza. Only fills gaps, never overwrites.',
  '：用工具内置的一份官方价（截至 ': ': uses the built-in official price list (as of ',
  '），价格常变，务必核对。': '). Prices change often — verify before relying on it.',

  // 站点页的令牌说明（整段走 t()，带 <code> 标记）

  // 概览的一句话结论（带 <strong>）
  '同样用 {model}，现在选「{provider}」最划算：{price}/百万 token，比最贵的站省 {pct}%。':
    'For {model}, {provider} is the best deal right now: {price}/Mtok — {pct}% less than the priciest site.',
})

// 第三遍：按真实渲染出来的原文校正（词典 key 必须是「空白已归一化」的原文）
Object.assign(EN, {
  '0 = 不限；超过上限的供给不参与路由': '0 = no limit; slower supplies are excluded from routing',
  '：把这个站已经填好的实际价整体设为基准，适合你确信它没虚标的情况。':
    ': takes this site\u2019s existing prices as the baseline — use it when you trust the site.',
  '：用工具内置的一份官方价（截至': ': uses the built-in official price list (as of',
  '给每个客户端单独一把 Key，用量才能分开统计；哪一把泄露了，单独轮换即可。':
    'One key per client so usage stays attributable; a leaked key can be rotated on its own.',
  '月 token 限额（可空）': 'Monthly token limit',
  '选一个站，一键拉取。有「令牌」读可用渠道、没令牌读模型广场。 只补空缺，不覆盖你已有的':
    'Pulls from one site. With a token it reads available channels, otherwise the model plaza. Only fills gaps, never overwrites.',
})

// 基准价三条说明整段走 t()（带 <b>/<br> 标记），避免按片段匹配出错
Object.assign(EN, {
  '<b>从站点导入官方价</b>：优先用「令牌」读该站的「可用渠道」（数据最全，不要求开广场），读不到再回落「模型广场」。只补空缺、不覆盖你已有的条目。<br />':
    '<b>Import official prices</b>: reads the site\u2019s available channels with a token (richest data, no plaza needed), falling back to the model plaza. Only fills gaps, never overwrites.<br />',
  '<b>以此站已填价为准</b>：把这个站已经填好的实际价整体设为基准，适合你确信它没虚标的情况。<br />':
    '<b>Use this site\u2019s prices</b>: takes this site\u2019s existing prices as the baseline — use it when you trust the site.<br />',
  '<b>载入内置参考价</b>：用工具内置的一份官方价（截至 {asOf}），价格常变，务必核对。':
    '<b>Load built-in prices</b>: uses the bundled official price list (as of {asOf}). Prices change often — verify before relying on it.',
})

Object.assign(EN, {
  '注意：<b>同一个模型在不同站的状态是各自独立的</b>（A 站健康、B 站掉包很正常），所以这里按「站 × 模型」逐条评估，状态下方会写明具体原因。':
    'Note: <b>the same model can be healthy on one site and swapped on another</b>, so each site × model is judged on its own. The reason appears under the status.',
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
  '已恢复自动排序': 'Back to automatic order',
  '已拉取站方数据': 'Pulled data from the site',
  '已轮换，记得更新客户端配置': 'Rotated — update your client config',
  '权重已更新': 'Weight updated',
  '正在探测，需要几秒到几十秒…': 'Probing… this takes a few seconds',
  '汇率已更新': 'FX rate updated',
  '站点已添加': 'Site added',
  '网关地址已复制': 'Gateway URL copied',
  'Anthropic 地址已复制': 'Anthropic URL copied',
  'Gemini 地址已复制': 'Gemini URL copied',
  '配置已复制到剪贴板': 'Config copied to clipboard',
  '已保存': 'Saved',
})

// 带变量的提示：整句用正则，避免在模板里塞 t()
const PATTERNS_MORE = [
  [/^导入 (\d[\d,]*) 条基准价$/, 'Imported $1 benchmark prices'],
  [/^已创建分组「(.+)」，记得填它的价格$/, 'Created group "$1" — remember to set its price'],
  [/^已复制「(.+)」的 Key$/, 'Copied the key for "$1"'],
  [/^拉到 (\d[\d,]*) 个模型，新增 (\d[\d,]*)（(.+)）$/, '$1 models fetched, $2 new ($3)'],
  [/^探测 (\d[\d,]*) 个，成功 (\d[\d,]*)$/, 'Probed $1, $2 succeeded'],
  [/^探测失败：(.+)$/, 'Probe failed: $1'],
  [/^评分有效期改为 (\d+) 小时$/, 'Score TTL set to $1 hours'],
  [/^复制失败，手动复制：(.+)$/, 'Copy failed — copy manually: $1'],
  // 概览页头与卡片的动态串（带「在售 / 站 / 首字」这几个界面独有的写法）
  [/^(\d[\d,]*) 个站点（在售 (\d[\d,]*)）\s*·\s*(\d[\d,]*) 条模型供给\s*·\s*(\d[\d,]*) 次探测$/, '$1 sites ($2 on sale) · $3 supplies · $4 probes'],
  [/^(\d+)\/(\d+) 站 · 快照 (.+) · ≈ (¥[\d.,]+)$/, '$1/$2 sites · snapshot $3 · ≈ $4'],
  [/^(\d[\d,]*) 站 · (\d[\d,]*) 次请求$/, '$1 sites · $2 requests'],
  [/^首字 (\d+)ms$/, 'TTFT $1ms'],
  [/^(.*) · 首字 (\d+)ms$/, '$1 · TTFT $2ms'],
  [/^全部站点 →$/, 'All sites →'],
  [/^(\d+) 条与本地供给相关 · 共 (\d+) 条$/, '$1 related to local supplies · $2 total'],
]
for (const row of PATTERNS_MORE) PATTERNS.push(row)

// 顶栏 / 侧边栏底部 / 通知中心
Object.assign(EN, {
  '文档': 'Docs',
  '深色模式': 'Dark mode',
  '浅色模式': 'Light mode',
  '收起': 'Collapse',
  '展开': 'Expand',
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
})

// 放行可疑供给（开关）
Object.assign(EN, {
  '已放行': 'allowed',
  '放行可疑供给': 'Allow suspicious supplies',
  '探针判定可疑（指纹不符 / 输出截断 / 用量虚报 / 评分过期）的站，也按有效成本正常参与路由':
    'Sites the probes flagged (fingerprint mismatch, truncated output, inflated usage, expired score) also compete on effective cost',
  '已放行：可疑的站会正常参与选站':
    'Enabled: suspicious sites now take part in routing',
  '它们仍然按「价格 ÷ 质量」排序——质量差一半，成本就翻倍，只有便宜到足够多才会被选中。快慢由体验分折算。如果你更在意输出是否可信，把这个开关关掉。':
    'They still sort by price ÷ quality, so half the quality doubles the cost — only a large enough discount wins. The TTFT limit still applies separately. Turn this off if you care more about trustworthy output.',
  '已放行可疑供给，它们会正常参与选站': 'Suspicious supplies are now allowed to compete',
  '已恢复：可疑供给只作为最后兜底': 'Restored: suspicious supplies are only a last resort',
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
  '去站点导入': 'Import from sites',

  '还没有连接平台': 'No platform connected',

})

// 免费页 · 闸门原因与平台卡片（web/free-relay.js、web/free-platform.js、core/rank-free.js）
Object.assign(EN, {
  '超出配额': 'Over quota',
  '额度用尽': 'Quota used up',
  '未探测': 'Not probed',
  '评分过期': 'Score expired',
  '没有可信样本': 'No usable samples',
  '证据不足': 'Not enough evidence',
  '花费': 'Spend',
  '真实花费': 'Actual spend',
  // 概览后两张卡（今日用量 / 平均响应）：数字来自本地记的 usage.json，
  // 含网关流量与插件推来的直连用量，口径说明写在卡底那行小字里
  '今日 Token': 'Tokens today',
  'Token 用量': 'Token usage',
  '平均响应': 'Avg response',
  '今天还没有请求': 'No requests today',
  '近7天还没有请求': 'No requests in the last 7 days',
  '近30天还没有请求': 'No requests in the last 30 days',
  '数字直接来自站点自己的账单接口，按天汇总，不是本地估算。':
    'The number comes straight from the site\u2019s own billing API, summed per day. It is not a local estimate.',
  '只有当站点开放用量接口、且填了有效令牌时才有数；读不到显示「读不到账单」，不会拿估算顶替。':
    'It only exists when the site exposes a usage API and a valid token is set; otherwise it shows "no bill" rather than substituting an estimate.',
  '它包含这个站当天的全部消耗，包括探针自检产生的请求。':
    'It covers everything this site charged that day, including the requests made by probing itself.',
  '和历史某天对不上时，是因为账单可回溯，而本工具只会保留最近 45 天。':
    'If an older day looks off, remember the site can bill retroactively while this tool only keeps the last 45 days.',
  // 词典补漏：t() 用到但此前缺失的条目（英文界面之前会回落成中文）
  '诊断信息': 'Diagnostics',
  '下面这段可以直接全选复制，发给开发者定位问题。': 'Select the block below and send it to the developer to help pin down the issue.',
  '还没有读到分组倍率。点「重新读取」从站点读一次，或在下面手动填。': 'No group rates yet. Click "Reload" to read them from the site, or fill them in manually below.',
  '/次': '/call',
  '已忽略 {n}': '{n} ignored',
  '没有匹配的模型。': 'No matching models.',
  '{n} 个账号': '{n} account(s)',
  '已打开授权页。在浏览器里登录，如果弹出「打开 WorkBuddy」，先点取消、留在网页上，直到页面显示授权成功。': 'Authorization page opened. Log in within the browser; if an "Open WorkBuddy" prompt appears, dismiss it and stay on the page until it shows success.',
  '「令牌」在站点卡片上（不在 Key 上）——它是站点后台的登录凭证，一个后台账号填一次，整站通用。获取：登录后台 → F12 → Network → 点任意 <code>/api/v1/</code> 请求 → 复制 Request Headers 里的 <code>Authorization</code>（去掉 <code>Bearer </code> 前缀）。令牌会过期，失效后重新复制。填了令牌后会自动识别这个站是哪一系。':
    'The "token" lives on the site card (not on a key) — it is the site dashboard login credential: one per dashboard account, shared by the whole site. To get it: log in → F12 → Network → click any <code>/api/v1/</code> request → copy <code>Authorization</code> from Request Headers (drop the <code>Bearer </code> prefix). Tokens expire; copy a fresh one when they do. Saving it also auto-detects which relay family the site is.',
  '余额合计': 'Total balance',
  '花费合计（站点账单）': 'Spend (site bill)',
  '花费（站点账单）': 'Spend (site bill)',
  '读不到账单': 'No bill',
  '{n} 个站点账单': 'Bills from {n} sites',
  '站点未提供账单接口或令牌无效': 'Site has no billing API or the token is invalid',
  '截至 {time}': 'as of {time}',
  '有明细未拉全': 'some records not fetched',
  '花费合计': 'Total spend',
  '余额': 'Balance',
  '全部站点': 'All sites',
  '只看这个站': 'Show only this site',
  '余额合计（{sym}，其他币种按汇率折算）': 'Total balance ({sym}, other currencies converted)',
  '该站余额（{sym}）': 'Site balance ({sym})',
  '各站花费（堆叠）': 'Spend by site (stacked)',
  '该站每日花费': 'Daily spend for this site',
  '充值汇率': 'Top-up rate',
  '令牌尾号': 'Token tail',
  '「令牌」是站点后台的登录凭证，一次填好整站通用，用来读余额、公告和分组': 'The token is the site login credential — fill it once per site for balance, announcements and groups',
  '未填站点令牌': 'No site token',
  '站点充值汇率：充 1 元到账多少站点额度。1:1 充值的站填 1；充 ¥100 到账 $120 填 0.83。留空 = 按市场汇率折算。「实际消费」用它把站点账单换算成人民币。': 'Top-up rate: how much site credit ¥1 buys. 1:1 sites enter 1; ¥100 for $120 → 0.83. Empty = market rate. Actual spend converts the site bill with it.',
  '今天': 'Today',
  '近7天': 'Last 7 days',
  '近30天': 'Last 30 days',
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
  // 冷却中的供给（额度不足 / 限流 / 模型不在分组）：不是坏了，只是此刻别派过去
  '额度不足': 'Out of credit',
  '单次预算超限': 'Request over budget',
  '限流中': 'Rate limited',
  '模型不可用': 'Model unavailable',
  '暂时不可用': 'Temporarily unavailable',
  '冷却中': 'cooling down',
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
  '本月': 'This month',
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
})

// 免费页 · 平台侧「手动添加」表单
Object.assign(EN, {
  '手动添加': 'Add manually',
  '连接平台': 'Connect platform',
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
})

Object.assign(EN, {
  '实验性': 'Experimental',
  '自动连接使用平台未公开接口，可能随平台升级失效':
    'Auto-connect uses an undocumented platform API and may break when the platform updates',
})

// 站点级令牌与余额
Object.assign(EN, {
  '站点余额': 'Site balance',
  '「令牌」在站点卡片上（不在 Key 上）——它是站点后台的登录凭证，一个后台账号填一次，整站通用。获取：登录后台 → F12 → Network → 点任意 <code>/api/v1/</code> 请求 → 复制 Request Headers 里的 <code>Authorization</code>（去掉 <code>Bearer </code> 前缀）。令牌会过期，失效后重新复制。':
    'The token lives on the site card, not on individual keys — it is the backend login credential, entered once per backend account and shared by the whole site. To get it: log in → F12 → Network → click any <code>/api/v1/</code> request → copy <code>Authorization</code> from Request Headers (drop the <code>Bearer </code> prefix). Tokens expire; copy a fresh one when they do.',
})

Object.assign(EN, {
  '识别分组': 'Detect groups',
})

Object.assign(EN, {
})

Object.assign(EN, {
  '免费池只收「实际价为 0」的模型。分组名叫「免费」但价格没填的，不算——空不等于 0。':
    'The free pool only takes models whose actual price is 0. A group named "free" with an empty price does not count — blank is not zero.',
  '去「比价」页把它的输入/输出价填 0，或直接点「标为免费」；也可以先在站点页读一次分组倍率，实际价算下来是 0 的会自动进来。':
    'Set its input/output price to 0 on the Pricing page, or click "Mark free". You can also reload group rates on the Sites page first — anything that works out to 0 lands here automatically.',
  '去比价页标免费': 'Mark free on Pricing',
  '去站点读倍率': 'Reload rates on Sites',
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
})

Object.assign(EN, {
  '剩余 {n} {unit}': '{n} {unit} left',
})

// 监控页
Object.assign(EN, {
  '监控': 'Monitor',
  '正在读取监控数据…': 'Loading monitor data…',
  '第一次打开会现采一轮，稍等一下。': 'The first open runs one collection round — give it a moment.',
  '还没有中转站': 'No upstream sites yet',
  '有余额数据': 'with balance data',
  '总余额': 'Total balance',
  '24 小时变动': 'Changes (24h)',
  '倍率 / 价格': 'rates / prices',
  '未读告警': 'Unread alerts',
  '还没有余额数据': 'no balance yet',
  '最低：{name} {amount}': 'Lowest: {name} {amount}',
  '余额概览': 'Balance overview',
  '总金额': 'Total balance',
  '元': 'CNY',
  '未采集': 'not collected',
  '还没有余额快照': 'no balance snapshot yet',
  '到「站点」页点「立即同步」后才读得到账单': 'Run “sync now” on the Sites tab to read the site bills',
  '正在读监控数据…': 'Reading monitor data…',
  '实时流量': 'Live traffic',
  '最近 {n} 次': 'last {n}',
  '首字 {n}ms': 'TTFT {n}ms',
  '尝试 {n}': 'attempt {n}',
  '还没有请求。网关接到第一单后就会出现在这里。': 'No requests yet. They show up here after the first gateway call.',
  '还没有同步到余额。点右上角「立即同步」跑一轮。':
    'No balance collected yet — hit "Collect now" to run a round.',
  // 图例符号是动态的（显示币种），用 {sym} 占位符；旧的整串 key 已对不上当前文案
  '总余额（{sym}，其他币种按汇率折算）': 'Total balance ({sym}; other currencies converted at the current rate)',
  '≈ ¥{cny}（按汇率折算）': '≈ ¥{cny} at the current rate',
  '显示币种': 'Display currency',
  '只影响价格显示，不影响比较口径（比较一律按美元）': 'Display only — comparisons always use USD',
  '只影响人民币标价/展示的折算': 'Only used to convert CNY prices for display',
  '显示币种已切换': 'Display currency switched',
  '余额与花费趋势': 'Balance and spend trend',
  '只采这个站': 'Collect this site',
  '无数据': 'no data',
  '最近倍率变动': 'Recent rate changes',
  '还没有变动。第一次同步只记基线，之后才开始比较。':
    'No changes yet — the first collection only records a baseline.',
  '低于阈值 {amount}': 'below threshold {amount}',
  '{n} 个模型有官方价': '{n} models with published prices',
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
  '同步只读站点公开/后台数据，不打真实对话请求，所以可以比探针勤。 余额要走站点后台接口，需要先在「站点」页填「令牌」。':
    'Collection only reads public or backend data and never sends a real chat request, so it can run more often than probes. Balances come from the site backend API — fill in the site token first.',
  '耗时': 'Took',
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
  '忽略后不再参与比价、智能决策、探针和网关': 'Ignored models are excluded from pricing, routing, probes and the gateway',
  '{n} / {total} 个模型': '{n} / {total} models',
  '{n} 个站': '{n} sites',
  '已不在榜单里': 'no longer ranked',
  '已忽略 {name}': 'Ignored {name}',
  '已恢复 {name}': 'Restored {name}',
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
  '已恢复「{name}」全部模型': 'Restored every {name} model',
  '收起 / 展开': 'Collapse / expand',
  '刚刚': 'just now',
  '手动汇率': 'Manual rate',
  '自动 · {ago}更新': 'Auto · updated {ago}',
  '还没拉取过自动汇率': 'No auto rate fetched yet',
  '刷新汇率': 'Refresh rate',
  '按原价重建': 'Rebuild from list prices',
  '校准为原价': 'Align to list prices',
  '导入': 'Import',
  '官方价（只补空缺）': 'List price (fill gaps)',
  '该站已填价（覆盖）': 'This site\'s prices (overwrite)',
  '内置参考价兜底': 'Built-in reference fallback',
  '引用': 'Used by',
  '未引用': 'unused',
  '缺输出价': 'no output price',
  '跟站点声明一致：{names} 的报价币种就是它。要改去站点卡片改「报价币种」。':
    'Matches the site declaration ({names}). Change it on the site card under "Price currency".',
  '引用它的站点声明了不同币种（{list}），只能由你定一个':
    'Sites using it declare different currencies ({list}); you have to pick one',
  '这条基准价跟引用站点的声明不一致（站点说 {c}）':
    'This base price disagrees with the site declaration (site says {c})',
  '新增基准价': 'Add base price',
  '某个模型没有任何站点提供价目表时，手动补一条参照价':
    'Add a reference price by hand when no site publishes one for a model',
  '模型名（如 deepseek-v4-pro）': 'Model name (e.g. deepseek-v4-pro)',
  '输入价': 'Input price',
  '输出价': 'Output price',
  '选币种': 'Pick currency',
  '保存': 'Save',
  '这条基准价的数字用什么币种写，必选': 'Currency this base price is written in (required)',
  '币种必选：没有站点可继承时按你选的算，选错差一个汇率（约 6.7 倍）':
    'Currency is required: with no site to inherit from, a wrong pick is off by one exchange rate (about 6.7x)',
  '先填模型名': 'Enter a model name first',
  '新增基准价必须选币种（USD 或 CNY）': 'A new base price needs a currency (USD or CNY)',
  '输入价和输出价至少填一个': 'Fill in at least one of input / output price',
  '已新增基准价 {k}': 'Added base price {k}',
  '手填条目，没有站点可依，币种由你定':
    'Hand-entered entry with no site to inherit from; the currency is yours to pick',
  '没有供给引用它，币种沿用导入时的站点声明（{c}），不影响任何价格':
    'No offer uses it; the currency stays as imported ({c}) and affects nothing',
  '引用它的站点（{names}）还没声明报价币种，这里沿用导入时的 {c}；去站点卡片声明后会自动对齐':
    'The sites using it ({names}) have not declared a price currency; it stays {c} until they do',
  '引用它的站点还没声明报价币种':
    'The sites using it have not declared a price currency yet',
  '先选一个站点': 'Pick a site first',
  '删除这条基准价': 'Delete this base price',
  '已用该站价格覆盖 {n} 条基准价': 'Overwrote {n} base prices with this site\'s prices',
  '这个站没有可用的已填价格': 'This site has no filled prices to copy',
  '从{via}导入 {n} 条官方价': 'Imported {n} list prices from {via}',
  '（跳过 {n} 条：已存在或无官方价）': ' (skipped {n}: already present or no list price)',
  '没有新增（都已有基准价，或{via}没给官方价）': 'Nothing new (all present, or {via} gave no list price)',
  '用该站现在填的价格覆盖同名基准价？已有条目会被替换，包括别的站导入的。': 'Overwrite base prices with this site\'s current prices? Existing entries will be replaced, including ones imported from other sites.',
  '基准价是「倍率」的换算参照：倍率供给的价格 = 基准价 × 倍率。币种跟站点卡片上的「报价币种」走——导入前先把它设好，没设就不让导入。':
    'Base prices are what ratios multiply: ratio offer price = base price × ratio. The currency follows the site card\'s "Price currency" — set it before importing, otherwise the import is refused.',
  '官方价＝读该站的可用渠道/模型广场；已填价＝抄这个站现在填的价格': 'List price = read this site\'s channels/plaza; filled = copy the prices this site already has',
  '把「广场/渠道/从站导入」这三种来源的条目按站点原价重算：历史数据里存的是乘过倍率之后的折后价，会让倍率供给被打两次折': 'Recompute entries from plaza/channels/site-import using each site\'s list price: old rows stored the already-discounted price, so ratio offers were discounted twice',
  '没有任何站点能读到价目表时的兜底：工具内置的一份官方价': 'Fallback when no site exposes a price list: a built-in copy of official prices',
  '手改这个数字会切成手动汇率，自动任务不再覆盖': 'Editing this switches to a manual rate; automatic refresh will stop overwriting it',
  '<b>导入</b>：「官方价」只补空缺、不动你已有的条目；「已填价」用这个站现在填的价格整体覆盖同名条目。<br />': '<b>Import</b>: "List price" only fills gaps; "This site\'s prices" overwrites entries with what this site currently has.<br />',
  '<b>校准为原价</b>：只改「广场 / 渠道 / 从站导入」这三种来源，手填与参考价不动。<br />': '<b>Align to list prices</b>: only touches plaza / channels / site-import sources; manual and reference entries stay.<br />',
  '<b>内置参考价兜底</b>：工具内置的官方价（截至 {asOf}），价格常变，务必核对。': '<b>Built-in reference</b>: official prices bundled with the tool (as of {asOf}); prices change often, verify before use.',
  '按站点当前价目表的原价重算基准价：只改「广场/渠道/从站导入」这三种来源，手填与参考价不动':
    'Recompute benchmark prices from each site’s current list prices (only plaza / channels / imported entries; manual and reference entries stay untouched)',
  '基准价已经都是原价口径了，没有要改的': 'Every benchmark price is already on list-price basis — nothing to change',
  '没读到任何站点的价目表原价，无法重建': 'Could not read any site’s list prices — nothing to rebuild',
  '这 {n} 条基准价存的是「乘过倍率之后」的价格，会让倍率供给被打两次折。按原价重算：':
    '{n} benchmark prices hold already-discounted prices, which double-discounts every ratio-based supply. Recompute from list prices:',
  '改完之后，用这些基准价的倍率供给价格会涨回真实水平。确认写入？':
    'After this, ratio-based supplies using these benchmarks will rise back to their real prices. Write the changes?',
  '基准价已重建 {n} 条': 'Rebuilt {n} benchmark prices',
  '，{m} 条倍率供给的币种标签已对齐': ', and aligned the currency label on {m} ratio-based supplies',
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
  '{n} 个模型': '{n} models',
  '正常': 'OK',
  '这个站采完了': 'Site collected',
  '同步完成': 'Synced',
  '完整同步': 'Full sync',
  '同步详情': 'Sync details',
  '再同步一次': 'Sync again',
  '价目表': 'Price table',
  '新导入': 'Imported',
  '用时': 'Elapsed',
  '提示': 'Note',
  '后台令牌列表里的名字': 'Name in the site admin token list',
  '站点后台给这把 Key 配的倍率': 'Rate the site assigns to this key',
  '站点给这把 Key 配的倍率': 'rate set for this key on the site',
  '站点公布的分组倍率（还没落到价格）': 'group rate published by the site (not yet applied to prices)',
  '手填价': 'manual price',
  '未落价': 'not priced yet',
  '这个分组下的供给还没落价': 'offers in this group have not been priced yet',
  '免费': 'free',
  '一键同步会读站点的自述信息、价目表与后台令牌列表，补录还没导入的 Key，同步模型并按分组落价，最后读余额。每一步独立容错，没读到的会列在上面。':
    'Full sync reads the site identity, price table and admin token list, imports missing keys, syncs models, applies group pricing and finally reads balance. Each step is independent; anything unreadable is listed above.',
  '同步完成，{n} 个站有问题：{error}': 'Synced — {n} sites had problems: {error}',
  '已全部标记为已读': 'Marked all as read',
  '全部站点': 'All sites',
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
  '同步模型 + 读余额 + 识别分组，一次跑完': 'Sync models + read balance + detect groups, in one go',
  '从站点读分组，选你买的那个，倍率自动填到下面所有模型': 'Read groups from the site, pick the one you bought, ratios fill in automatically',
  '用管理令牌拉站方用量，和我们的估算对比': 'Pull site-side usage with the admin token and compare with our estimate',
  '拖动这张卡片调整顺序': 'Drag to reorder this site',
  '暂停这个站点：不进比价、决策、探针和同步': 'Pause this site: excluded from pricing, decisions, probes and sync',
  '恢复这个站点': 'Resume this site',
  '删除站点': 'Delete site',
  '这把 Key 属于这个分组，点这里换': 'This key belongs to this group — click to change',
  '还没选分组，点这里选（会顺便把倍率填好）': 'No group yet — click to pick one (ratios fill in too)',
  '改这里就是自定义倍率，不影响站点原始值': 'Editing here makes it a custom ratio; the site value stays untouched',
  '恢复成站点公布的倍率': 'Restore the ratio published by the site',
  '忽略后不再参与比价、智能决策、探针和网关': 'Once ignored: excluded from pricing, decisions, probes and the gateway',
  '当前按倍率算，切到「价格」才能填': 'Priced by ratio now — switch to "Price" to edit',
  '当前按手填单价算，切到「倍率」才能填': 'Priced by manual unit price — switch to "Ratio" to edit',
  '优先用令牌读「可用渠道」，没有则用模型广场': 'Prefers channels API with a token; falls back to the model plaza',
  '同步间隔（分钟），0 = 关闭': 'Sync interval (minutes), 0 = off',
  '余额告警阈值（美元），0 = 不告警': 'Balance alert threshold (USD), 0 = off',
  '每 15 秒自动刷新一次': 'Auto-refresh every 15s',
  '这把 Key 属于站点的哪个分组，同步模型时会自动带上': 'Which site group this key belongs to; carried into model sync',
  '同步间隔（分钟）': 'Sync interval (min)',
  '代理（留空=自动）': 'Proxy (blank = auto)',
  '如果本机通过代理上网（Clash / FlClash），请确认代理已开启，或到「站点」页的代理栏填写代理地址。': 'If this machine goes online through a proxy (Clash / FlClash), make sure the proxy is running, or fill in the proxy address on the Sites page.',
  '出站代理：如 http://127.0.0.1:7890；留空 = 自动（环境变量 → 系统代理 → 直连），direct = 强制直连，system = 只跟随系统代理': 'Outbound proxy, e.g. http://127.0.0.1:7890; blank = auto (env → system proxy → direct), direct = always direct, system = follow system proxy only',
  '告警阈值（$）': 'Alert threshold ($)',
  '月 token 限额（可空）': 'Monthly token limit (optional)',
  'Key 名称，如 Cherry Studio': 'Key name, e.g. Cherry Studio',
  'sk-... 粘贴完整 Key': 'sk-... paste the full key',
  '分组（可选）': 'Group (optional)',
  '标签': 'Tags',
  '搜索模型名…': 'Search models…',
  // 页面词
  '上移': 'Up',
  '下移': 'Down',
  '刷新': 'Refresh',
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
  '同步记录': 'Sync log',
  '指纹不符': 'fingerprint mismatch',
  '身份自述': 'self-claimed identity',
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
  '这个站采完了': 'Site collected',
  '汇率已更新（手动）': 'FX rate updated (manual)',
  '配置已复制到剪贴板': 'Config copied to clipboard',
  'Key 已删除': 'Key deleted',
  '已恢复自动汇率': 'Back to auto FX',
})

// 打磨补漏（二）：模板整句与按钮 title
Object.assign(EN, {
  '同样用 {model}，现在选「{provider}」最划算：{price}/百万 token，比最贵的站省 {pct}%。':
    'Same {model} — "{provider}" is the cheapest now: {price}/M tok, {pct}% cheaper than the priciest.',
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

// ---------------------------------------------------------------- L2 补漏
// 弹窗、折叠详情、同步报告这些「要点开才看得见」的文案不会出现在
// check-i18n-leaks 的可见页扫描里，但英文界面下点开就是中文，所以逐条补上。
Object.assign(EN, {
  // 页面标题（<head> 里的 <title>，translateDom 只走 body）
  'ManageAPI · 个人专属API网关': 'ManageAPI · Personal API gateway',
  '更多': 'More',
  '人民币': 'Chinese yuan',
  '美元': 'US dollar',

  // 登录弹窗
  '用站点后台的账号密码登录，工具会自动获取并续期令牌（Sub2API / OneAPI / NewAPI 自动识别）。凭据加密存在本机，不上传。':
    'Sign in with the site account. The tool fetches and renews the token automatically (Sub2API / OneAPI / NewAPI are detected). Credentials are encrypted locally and never uploaded.',
  '账号（邮箱或用户名）': 'Account (email or username)',
  '密码': 'Password',
  '登录': 'Sign in',

  // 分组选择弹窗
  '正在从站点读取分组和倍率…': 'Reading groups and ratios from the site…',
  '这把 Key': 'this key',
  '（该站共 {n} 把）': ' ({n} keys on this site)',
  '共 {n} 个分组，数据来自{source}。': '{n} groups, from {source}.',
  '下面选的分组只作用于 {keys}，不会动其它 Key。':
    'The group you pick below only applies to {keys}; other keys are untouched.',
  '选你实际买的那个，倍率会立刻填到这把 Key 对应的模型上，比价和决策页同步更新。':
    'Pick the group you actually bought. Its ratio is applied to this key’s models right away and shows up in pricing and decisions.',
  '这个站没公布倍率，只能填绝对价。选完会按原价填入。':
    'This site publishes no ratios, so only absolute prices work. Your pick is filled in at list price.',
  '这个站的「{source}」里没有分组信息，只能手动填倍率或单价。':
    'This site’s {source} has no group info, so enter a ratio or unit price by hand.',
  '读不到也不影响用：可以在下面手动填倍率，或者在「基准价」页直接填价格。':
    'You can still use it: enter a ratio below by hand, or fill prices directly on the Benchmark page.',
  '应用中…': 'Applying…',
  '可用渠道': 'available channels',
  '模型广场': 'model plaza',
  // 带书名号的写法（分组弹窗「数据来自「可用渠道」」）：t() 只做整串匹配，
  // 带不带书名号是两个 key，不能指望 normalize 吃掉
  '「可用渠道」': '“available channels”',
  '「模型广场」': '“model plaza”',

  // 探针折叠详情
  '质量怎么算出来的': 'How quality is computed',
  '还没探测过，点右侧「探测」跑一次。': 'Not probed yet — click “Probe” on the right to run one.',
  '= 还没有完整性证据': '= no integrity evidence yet',
  '（没测到的项不参与）': ' (untested items excluded)',
  '指纹不符：要求精确输出固定内容，返回的不是——模型可能被掉包':
    'Fingerprint mismatch: asked for an exact fixed output and got something else — the model may have been swapped',
  '输出被截断：要求数到 120 没数完，上游压低了 max_tokens':
    'Output truncated: asked to count to 120 and it stopped early — upstream capped max_tokens',
  '计费异常：扣掉缓存命中后，上报的输入 token 仍远超实际请求规模':
    'Billing anomaly: even after removing cache hits, reported input tokens far exceed the request size',
  '固定开销约 {n} token：上报值含缓存部分，这段按缓存价计费，不算多收钱':
    'Fixed overhead ~{n} tokens: the reported count includes the cached part, billed at the cache rate, so it is not overcharging',
  '缓存数据可疑：命中量超过 prompt，或几乎全命中——可能被用来掩盖计费':
    'Suspicious cache numbers: hits exceed the prompt or nearly everything hits — possibly used to hide billing',
  '可用率过低（{pct}）': 'Uptime too low ({pct})',
  '评分已过期：超过有效期没重新探测': 'Score expired: not re-probed within the TTL',
  '= 探针 {probe} 次 + 真实流量 {traffic} 次的成功率':
    '= success rate over {probe} probes + {traffic} real requests',
  '通过率按 (通过+1)/(样本+1) 平滑：样本少时一次异常只轻微降权，判「结果可疑」另有更严的原始证据规则':
    'Pass rate is smoothed as (pass+1)/(samples+1): with few samples one failure barely moves it; flagging “suspicious” uses stricter raw evidence rules',
  '真实响应抽样 {n} 次': 'Real responses sampled: {n}',
  '异常 {detail}': 'anomalies {detail}',
  '样本不足，暂不判定': 'too few samples to judge',
  '（空回答 / 计费虚报）': ' (empty replies / inflated billing)',
  '= 可用率 × 完整性，低于 0.8 就不参与路由':
    '= uptime × integrity; below 0.8 it is not routed',
  '证据 {n} 个样本': 'Evidence: {n} samples',
  '（探针 {probe} + 真实调用 {traffic}）· 最近一次 {at} · 置信度 {conf}':
    '(probes {probe} + real calls {traffic}) · latest {at} · confidence {conf}',
  '最近一次探测的证据': 'Evidence from the latest probe',
  '模型自述：{claim}（仅供参考——模型经常认错自己，不能当作掉包证据）':
    'Model self-identification: {claim} (for reference only — models often get this wrong, so it is not evidence of substitution)',
  '缓存：{text}': 'Cache: {text}',
  '错误：{msg}': 'Error: {msg}',

  // 同步报告行标签与取值
  '标价币种': 'List currency',
  '按充值比例判的': 'From the top-up ratio',
  '按「成交价 ÷ 基准价 = 站点倍率」反推的': 'Backed out from price ÷ benchmark = site ratio',
  '站点自己在设置里声明的': 'Declared by the site in its settings',
  '按价格页上的货币符号': 'From the currency symbol on the price page',
  '按官方价比例（旁证）': 'From the official price ratio (corroborating)',
  '你手动设置的': 'Set by you',
  '沿用原值': 'Kept the previous value',
  '没判出来': 'Not determined',
  '页面数字即人民币': 'page numbers are CNY',
  '中位误差': 'median error',
  '· {n} 个模型 · 中位误差 {err}': ' · {n} models · median error {err}',
  '{cny} 票 ¥ / {usd} 票 $ · 中位误差 {err}': '{cny} votes ¥ / {usd} votes $ · median error {err}',
  '复核偏差 {n}%（站点可能改了标价方式）':
    'Recheck drift {n}% (the site may have changed how it lists prices)',
  '本次由': 'changed from',
  '改为': 'to',
  '，价格已按新币种重算': ', prices recalculated in the new currency',
  '提示': 'Notes',
  '没读到的': 'Not read',
  '未命名': 'Unnamed',
  '还没跑过完整同步': 'No full sync yet',
  '改过的分组': 'Renamed groups',
  '没认领的分组': 'Unclaimed groups',
  '合并重复行': 'Merged duplicates',
  '空': 'empty',
  '峰谷': 'Peak/off-peak',
  '读价可疑': 'Suspicious prices',
  '待补价': 'Missing prices',
  '与基准价不一致': 'Differs from benchmark',

  // 监控 / 用量 / 空态与 toast
  '监控数据读取失败': 'Could not read monitoring data',
  '站点卡片、余额与同步记录': 'Site cards, balances and sync history',
  '监控会定时读每个站的余额、倍率与公告。先添加一个站点开始。':
    'Monitoring reads each site’s balance, ratios and announcements on a schedule. Add a site to start.',
  '连不上本地服务': 'Cannot reach the local service',
  '请确认 daemon 还在运行：': 'Make sure the daemon is still running:',
  '没有匹配的模型，清除搜索再看看': 'No matching models — clear the search to see them all',
  '清除搜索': 'Clear search',
  '最近 {n} 天 · {req} 次请求 · {tok} token': 'Last {n} days · {req} requests · {tok} tokens',

  // 基准价页
  '缺输出价，综合成本会偏低': 'No output price — blended cost will read low',
  '入': 'in',
  '出': 'out',
  '空闲时段输入价（如 DeepSeek 半价时段），没有就留空':
    'Off-peak input price (e.g. DeepSeek off-peak); leave empty if none',
  '空闲时段输出价': 'Off-peak output price',
  '{n} 条与本地供给相关 · 共 {total} 条': '{n} related to local supplies · {total} total',
  '共 {n} 条': '{n} total',
})

// L2 补漏（二）：toast / confirm / 平台卡片与成本口径
Object.assign(EN, {
  '这个平台支持自动连接，额度等连上后从平台读':
    'This platform supports automatic connection; quota is read from it once connected',
  '已打开诊断信息，手动复制一下': 'Diagnostics opened — copy the text manually',
  '已标为免费，去「免费」页看看': 'Marked as free — check the Free page',
  '免费页还没有可探测的模型': 'No probeable models on the Free page yet',
  '先把站点登录接口返回的内容贴进来': 'Paste the site login response first',
  'API 端点已保存': 'API endpoint saved',
  '已经是第一页了，没有上一页可以放': 'Already on the first page',
  '已经是最后一页了，没有下一页可以放': 'Already on the last page',
  '这个平台': 'this platform',
  '主账号': 'Primary account',
  '已启用': 'Enabled',
  '已停用': 'Disabled',
  '网关已开启': 'Gateway is on',
  '未知系别': 'Unknown vendor type',
  '刷新令牌': 'Refresh token',
  '账号密码': 'Account password',
  '实测中…': 'Measuring…',
  '成本口径 = ×{u}：{why}': 'Billing unit = ×{u}: {why}',
  '没测出来：{why}': 'Could not measure: {why}',
  '未知原因': 'unknown reason',
  '实测失败：{err}': 'Measurement failed: {err}',
  '指纹异常': 'Fingerprint anomaly',
  '输出被截断': 'Output truncated',
  '探测完成：一切正常': 'Probe finished: all normal',
  '「{group}」已应用{rate}，价格本来就是这个数，没有需要重算的行':
    'Applied “{group}”{rate} — prices were already at that level, nothing to recalculate',
  '「{group}」已应用{rate}，{n} 个模型重算了价{miss}':
    'Applied “{group}”{rate} — recalculated {n} models{miss}',
  '在基准价页把缺的谷价补上': 'Fill the missing off-peak prices on the Benchmark page',
  '在站点卡上点「分组与价格」即可看单价、改价':
    'Open “Groups & prices” on the site card to see and edit unit prices',
  '已清除手填价：{model}': 'Cleared the manual price for {model}',
  '删除这个 Key？': 'Delete this key?',
  '删除这个账号？它的额度流水会一起删掉。': 'Delete this account? Its quota history is deleted too.',
  '导出内容会包含完整 API Key，确认？ 取消则导出脱敏版本。':
    'The export will contain full API keys. Continue? Cancel exports a redacted version instead.',
  '自动探测已关闭': 'Auto-probing is off',
  '已取消这个模型的配额': 'Quota cleared for this model',
  '站点单价已清空（按默认汇率折算）': 'Site unit price cleared (converted at the default rate)',
  '站点单价已保存': 'Site unit price saved',
  '没有可匹配的新模型（可能都已存在或不在内置列表里）':
    'No new models to match (they may already exist or not be in the built-in list)',
  '内置': 'Built-in',
  '还没有可探测的模型': 'No models to probe yet',
  '先在「站点」里同步模型列表，并加一个 Key。':
    'Sync the model list on the Sites page and add a key first.',
  '参考价 · {source}': 'Reference · {source}',
  '从站导入 · {name}': 'Imported from {name}',
})

// ---- 站点登录 / 自动登录 / 长期验证（移植自成熟分支）
Object.assign(EN, {
  "手动刷新一次": "Refresh once",
  "自动同步已开启（每 15 秒一次）": "Auto sync on (every 15s)",
  "自动同步已关闭": "Auto sync off",
  "自动同步：开着，每 15 秒一次；点一下关闭": "Auto sync: on, every 15s. Click to turn off",
  "自动同步已关，点一下开启": "Auto sync off. Click to turn on",
  "评分已过期：超过有效期没重新探测，首字是旧证据，不作数": "Score expired: not re-probed within the validity window; the TTFT is stale evidence and should not be trusted",
  "令牌 ✓": "Token ✓",
  "还没同步过模型，先去「一键同步」": "No models synced yet — run “Sync all” first",
  "余额里含赠金 {amount}，{date} 到期。赠金按站点自己的规则抵扣，到期后自动失效。": "Balance includes {amount} of gift credit, expiring {date}. Gift credit is deducted by the site’s own rules and lapses on expiry.",
  "填后台登录令牌后，可自动读余额": "Fill in a login token to read the balance automatically",
  "面板没有账号体系，局域网访问只靠下面这串令牌守门——令牌被人拿到，就等于交出全部上游 Key。": "The panel has no accounts: LAN access is protected only by the token below. Anyone who gets it gets every upstream key.",
  "复制带令牌的链接": "Copy link with token",
  "复制令牌": "Copy token",
  "在别的设备上打开那条「带令牌的链接」就进去了，令牌会存成 7 天 cookie；重置后旧链接立刻失效。": "Open the “link with token” on the other device and it signs you in; the token is kept as a 7-day cookie. Resetting invalidates the old link immediately.",
  "每个模型最多发 4 个请求：指纹 + 计费、截断、缓存（连发两次）。结果进入评分，路由据此排除可疑的站。手动探测可选：Lite 只发前 2 个（指纹+计费、截断），全量 4 个都发。定时/轮巡探测平时发 2 个，缓存数字满 2 小时过期的那一轮自动补成全量。自动路由开着时定时探针由轮巡接管，方案见下方。": "Up to four requests per model: fingerprint + billing, truncation, cache (twice). The results feed the score that routing uses to exclude suspicious sites. Manual probes come in two modes: Lite sends the first two (fingerprint + billing, truncation), Full sends all four. Scheduled and patrol probes send two by default and upgrade to the full set in the round where the cache number passes two hours old. While auto-route is on, the patrol takes over probing — see the note below.",
  "「令牌」是站点后台的登录凭证，只用来读余额、不参与对话。获取：登录后台 → F12 → Network → 点任意 <code>/api/v1/</code> 请求 → 复制 Request Headers 里的 <code>Authorization</code>（去掉 <code>Bearer </code> 前缀）。令牌会过期，失效后重新复制。": "The token is your site login credential — used only to read balance and usage, never for chat. To get it: log in → F12 → Network → click any <code>/api/v1/</code> request → copy <code>Authorization</code> from Request Headers (drop the <code>Bearer </code> prefix). Tokens expire in 7–30 days; copy a fresh one when they do.",
  "<b>从站点导入基准价</b>：优先用「令牌」读该站的「可用渠道」（数据最全，不要求开广场），读不到再回落「模型广场」。导入的是<b>中转站基准价</b>——站方自己标的、还没乘分组倍率的那层价，不是模型厂商的官方价。只补空缺、不覆盖你已有的条目。<br />": "<b>Import site benchmarks</b>: reads the site’s available channels with a token (richest data, no plaza needed), falling back to the model plaza. What gets imported is the <b>site’s own benchmark price</b> — its base layer before group ratios, not the model vendor’s official pricing. Only fills gaps, never overwrites.<br />",
  "打开后只显示准入通过的供给：慢速 / 结果可疑 / 不稳定 / 没有可信样本 / 冷却中（额度不足、限流）整行隐藏；评分过期、未探测的仍然显示（它们不是坏站）。随时可切。": "Show only supplies that pass admission: rows flagged slow, suspicious, unstable, without usable samples or cooling down (out of credit, rate limited) are hidden; stale and never-probed rows stay visible (they are not bad sites). Toggle any time.",
  "打开后只显示准入通过的供给：慢速 / 结果可疑 / 不稳定 / 没有可信样本 / 冷却中（额度不足、限流）整行隐藏；评分过期、未探测的仍然显示（它们不是坏站）。只是展示筛选，不影响网关派活和手动顺序。随时可切。": "Show only supplies that pass admission: rows flagged slow, suspicious, unstable, without usable samples or cooling down (out of credit, rate limited) are hidden; stale and never-probed rows stay visible (they are not bad sites). Display-only filter: routing and manual order are unaffected. Toggle any time.",
  "开启后，判定可疑（指纹不符 / 输出截断 / 用量虚报）的站，也可正常登场。若在意可信度，请关闭。": "When on, sites flagged as suspicious (fingerprint mismatch / truncated output / inflated usage) can also take part in routing. Turn this off if you care about trustworthiness.",
  "识别系别：用站点令牌探测这个站是哪一系（one-api / new-api / Sub2API）。匿名探测不出的站，带令牌再试一次往往就能识别": "Detect type: probe which type this site is (one-api / new-api / Sub2API) with its token. Sites that fail anonymous probing often succeed with a token",
  "用站点令牌探测这个站是哪一系（one-api / new-api / Sub2API）。匿名探测不出的站，带令牌再试一次往往就能识别": "Detect which type this site is (one-api / new-api / Sub2API). Sites that fail anonymous probing often succeed with a token",
  "上游账号冷却中": "Upstream account cooling down",
  "账号池与自动连接还在做，先用「手动添加」": "Account pool and auto-connect are still in progress — use manual entry for now",
  "账号池还在做，先一个账号够用": "Account pool is still in progress — one account is enough for now",
  "一个后台账号一套，整站通用": "One per backend account — shared by the whole site",
  "从站点后台的令牌列表读出每把 Key 属于哪个分组，自动按各自的分组应用倍率": "Reads each key’s group from the site’s token list and applies that group’s rate",
  "需要先填「令牌」。从站点后台的令牌列表读出每把 Key 属于哪个分组，按各自的分组自动应用倍率": "Needs a site token first. Reads each key’s group from the site token list and applies that group’s rate.",
  "只同步这个站": "Sync this site only",
  "同步间隔（分钟，0 = 关闭）": "Sync interval (minutes, 0 = off)",
  "模型、分组、价格、密钥，一键同步": "Models, groups, prices, keys — sync all in one go",
  "站点后台的登录令牌，一次填好整站通用，用来读余额和用量": "Admin token for the site backend — one per account, used for balance and usage",
  "自动同步": "Auto sync",
  "同步": "Sync",
  "自动同步间隔（分钟）：只读站点账户余额，不烧 token；0 = 关闭自动同步": "Auto-sync interval (minutes): only reads site account balances, no tokens burned; 0 = off",
  "自动同步间隔（分钟）": "Auto-sync interval (minutes)",
  "自动同步间隔要填 0（关闭）或正数（分钟）": "Auto-sync interval must be 0 (off) or a positive number of minutes",
  "自动同步间隔最大 1440 分钟（一天一次）；要关就填 0": "Auto-sync interval maxes out at 1440 minutes (once a day); enter 0 to turn it off",
  "已同步，新导入 {count} 把密钥": "Synced — imported {count} new keys from the site",
  "清掉 {count} 把失效密钥": "removed {count} stale keys",
  "这个站还没有同步过模型。": "No models synced for this site yet.",
  "点「一键同步」拉一次模型列表，再回来定价。": "Run “Sync all” to fetch the model list, then come back to price.",
  "这个分组还没同步过模型。": "No models synced for this group yet.",
  "点站点卡的「一键同步」，会按这把 Key 的分组拉一次。": "Hit \"Sync all\" on the site card — it pulls models under this key’s group.",
  "这个分组没有挂 Key（多半是比价页「＋」复制出来的），不会有模型同步进来。": "No key is attached to this group (it was probably copied with \"+\" on the pricing page), so no models will sync in.",
  "这把 Key 还没同步过模型。": "This key has not synced any models yet.",
  "点站点卡的「一键同步」，会按这把 Key 拉一次模型列表。": "Hit \"Sync all\" on the site card to pull the model list for this key.",
  "币种是你手选的，同步不会改它。点一下恢复跟随站点声明": "You picked this currency, so sync leaves it alone. Click to follow the site again.",
  "已恢复跟随站点：下次同步按站方声明的币种落价": "Following the site again — the next sync applies the currency the site declares.",
  "每种协议的全部能力逐项验证，能把翻译层装得像的地方全戳穿，代价是请求多、耗时长。": "Verifies every capability of every protocol — catches everything a translation layer can fake. More requests, more time.",
  "未判定": "Undetermined",
  "逐项验证原生能力…": "Verifying native capabilities…",
  "预警=同步时发现站点标价变了（近 7 天有调价记录的供给）。没有调价记录时勾选会校验 0 条。": "Warning = sync saw the site change its list price (repriced within the last 7 days). With no repricing records this filters down to zero targets.",
  "确认后点「开始校验」，每个供给发一次最小请求，再自动同步该站账单。": "Confirm with Start check: one minimal request per supply, then the site ledger is synced automatically.",
  "证据已过期，不是现状": "Evidence is stale",
  "账单是站点账号维度（能识别本站 Key 时已按 Key 过滤）；网关自动选站的请求也会记在这里，所以列表里出现的模型不一定是你手动点过的。标红只看「标价 vs 实付」是否超过阈值，输入、输出两列分开判断。": "The ledger is account-wide (filtered to this site's keys when they can be identified). Requests routed automatically by the gateway are recorded here too, so a model in the list was not necessarily picked by you. Red only means the list price and billed price differ beyond the threshold; input and output are judged separately.",
  "默认只显示本网关实际派过的供给。站点账单是账号维度的，可能混入同一账号其他客户端的用量。": "Shows only supplies this gateway actually routed. The site ledger is account-wide and may include usage from other clients on the same account.",
  "本站网关最近 {days} 天没有派过这些供给；取消「只看本站网关用过的」可以看整站账单（可能包含同账号其他客户端的用量）。": "This gateway did not route any of these supplies in the last {days} days. Uncheck \"Only routed by this gateway\" to see the full site ledger (including other clients on the same account).",
  "站点账单是账号维度：同一把 Key 被其他客户端使用也会记进来。「本站请求」是本网关同窗口实际派过的次数，默认只显示大于 0 的行；标红只看标价与实付是否超阈值，输入、输出分开判断。": "The site ledger is account-wide: other clients using the same key are recorded too. \"This gateway\" is how many times this gateway actually routed the supply in the same window, and only rows above zero are shown by default. Red only means the list price and billed price differ beyond the threshold; input and output are judged separately.",
  "未测 / 无法判定": "Untested / inconclusive",
  "无法判定": "Inconclusive",
  "待验证（曾余额不足）": "Unverified (was out of balance)",
  "正在刷新…": "Refreshing…",
  "正在读后台分组与令牌列表…": "Reading site groups and tokens…",
  "后台 Key 状态读取失败：{err}": "Could not read site key status: {err}",
  "按所选分组在站点后台创建 Key？一组一把，建好后自动导入到本地；已有 Key 的分组会跳过。": "Create site API keys for the selected groups? One key per group; new keys are imported locally right away. Groups that already have a key are skipped.",
  "这个分组已有 Key，或后台分组表里找不到对应 id": "This group already has a key, or has no matching site group id",
  "恢复这个站点：重新进入比价、决策、探针和同步": "Resume this site: re-enter price comparison, decisions, probes and sync",
  "删除所选并删站点令牌": "Delete selected & site tokens",
  "同时从站点后台删除这些 Key；按完整 Key / 尾号精确匹配令牌，匹配不到就不动站点": "Also delete these keys at the site. Tokens are matched by full key or tail; unmatched site tokens are left untouched",
  "这会同时从本地台账和站点后台删除选中的 {n} 把 Key，确定吗？": "Delete {n} selected keys from both the local ledger and the site backend?",
  "本地删了 {n} 把，站点删了 {m} 把；没匹配上的站点令牌没动": "Deleted {n} locally and {m} at the site; unmatched site tokens were left untouched",
  "站点后台近 24 小时真实用量": "Real usage from the site in the last 24 hours",
  "站点后台近 24 小时真实用量，更新于 {time}": "Real usage from the site in the last 24 hours, updated at {time}",
  "站点后台没有给出这一条的平均输出": "Site did not provide average output for this channel",
  "站点后台没有给出这一条的缓存命中率": "Site did not provide cache hit rate for this channel",
  "站点后台真实用量平均输出": "Average output from real site usage",
  "站点后台真实用量缓存命中率": "Cache hit rate from real site usage"
})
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
  "手动登录": "Manual login",
  "自动登录过不去时用：直接打开可见的浏览器窗口，自己完成登录/验证，程序会自动读回令牌并续期。不需要先填账号密码": "Use when auto-login fails: opens a visible browser window so you can sign in / verify yourself; the token is read back and renewed automatically. No need to fill in credentials first.",
  "点一下就够：能自动登录就直接登录；被验证码拦住时自动打开后台浏览器，能自动过验证的直接过，过不了的让你在窗口里完成验证。自动登录失败时窗口会保留下来，也可以随时点「手动登录」。浏览器里已有该站登录态时会直接复用，换账号请先点「清除浏览器配置」。": "One click is enough: it signs in directly when possible; if a captcha blocks it, a background browser opens and passes it automatically, or lets you finish it in the window. If auto-login fails the window stays open, and you can also click Manual login at any time. An existing login session in the browser is reused; to switch accounts, clear the browser profile first.",
  "粘贴令牌导入（兜底）": "Paste token (fallback)",
  "账号/浏览器登录都过不去、或已有现成令牌时用": "Use when account/browser login both fail, or you already have a token",
  "清除浏览器配置（换账号时用）": "Clear browser profile (for switching accounts)",
  "清除这个站的后台浏览器配置：换账号登录、或浏览器里残留旧登录态时用。不会动账号密码和站点令牌": "Clear this site's background browser profile: use to switch accounts or when an old login session is stuck. Account credentials and site tokens are untouched.",
  "什么时候用：账号密码登录和浏览器登录都过不去、站点没有密码登录，或你手上已经有别处拿到的令牌。只粘贴 access_token 可以临时登录，但通常不能自动续期；粘贴包含 refresh_token 的完整登录响应 JSON，导入后才可以自动续期。": "When to use: account login and browser login both fail, the site has no password login, or you already have a token from elsewhere. Pasting only an access_token works temporarily but usually cannot auto-renew; paste the full login response JSON including refresh_token to enable auto-renewal.",
  "正在打开手动登录窗口…": "Opening manual login window…",
  "正在打开浏览器窗口，请在窗口里手动完成登录/验证…（后台会自动读回令牌）": "Opening a browser window; please sign in / verify there… (the token is read back automatically)",
  "浏览器窗口已被关闭，已停止等待，可以重新登录": "The browser window was closed; stopped waiting, you can sign in again"
})

Object.assign(EN, {
  "自动登录失败时会保留窗口，也可随时点「手动登录」；浏览器已有登录态会直接复用，换账号请先点「清除浏览器配置」。": "If auto-login fails the window stays open and you can click Manual login at any time. An existing browser login session is reused directly; to switch accounts, clear the browser profile first."
})

Object.assign(EN, {
  "点击暂停网关": "Click to pause gateway",
  "点击开启网关": "Click to enable gateway"
})

Object.assign(EN, {
  "点击暂停网关（探针/采集停止，自动续期继续）": "Click to pause gateway (probes / collection stop, auto-renewal keeps running)"
})


Object.assign(EN, {
  "自动刷新续期（重登需验证码）": "Auto refresh renewal (captcha needed to re-login)",
  "自动刷新·重登验证": "Auto refresh · captcha to re-login"
})

Object.assign(EN, {
  "刷新令牌有效期间，到期前会自动用刷新令牌续期，不需要验证码，也不用你操作。只有刷新令牌本身失效或被站点拒绝时，重新登录才需要人工过一次验证码。": "While the refresh token is valid, it renews automatically before expiry — no captcha and no action needed. A captcha is only required to log in again if the refresh token itself expires or is rejected by the site.",
  "不用操作，到期前会自动刷新续上。": "No action needed; it refreshes automatically before expiry.",
  "刷新令牌失效后，点「登录并续期」过一次验证码即可恢复自动刷新续期。": "If the refresh token becomes invalid, click Log in & renew and complete one captcha to restore auto refresh renewal."
})

Object.assign(EN, {
  "站内访问令牌（推荐）": "Site access token (recommended)",
  "在站点「个人设置 → 访问令牌」创建一个令牌，勾选：个人资料-查看、API 密钥-查看 + 查看完整密钥、钱包-查看。保存后不需要登录，也不需要续期。": "Create a token under Site Settings → Access Tokens with these scopes: Profile-View, API Keys-View + Reveal full keys, Wallet-View. Once saved, no login or renewal is needed.",
  "访问令牌": "Access token",
  "粘贴站点生成的访问令牌（不是 sk- 模型 API Key）": "Paste the access token generated by the site (not an sk- model API key)",
  "验证并保存": "Verify and save",
  "保存后立即校验权限；不会自动执行完整同步": "Verifies permissions right after saving; does not run a full sync",
  "其他登录方式（备用）": "Other login methods (fallback)",
  "个人资料": "Profile",
  "令牌列表": "Token list",
  "查看完整密钥": "Reveal full keys",
  "权限校验通过": "Permission check passed",
  "权限不完整": "Permissions incomplete",
  "已保存站内访问令牌 · 无需登录和续期": "Site access token saved · no login or renewal needed",
  "访问令牌（无需续期）": "Access token (no renewal needed)",
  "无需续期": "No renewal",
  "更换": "Replace",
  "更换访问令牌": "Replace access token",
  "更换站内访问令牌": "Replace site access token",
  "访问令牌 · 无需续期": "Access token · no renewal needed",
  "站内访问令牌，无需续期": "Site access token, no renewal needed",
  "使用站点个人访问令牌调用管理接口，不需要登录和续期。": "Uses the site personal access token for admin APIs; no login or renewal needed.",
  "不用操作；令牌过期或失效时重新粘贴一次即可。": "No action needed; paste a new token if it expires or is revoked.",
  "访问令牌不自动续期；建议在站点里设置较长的有效期。": "Access tokens do not auto-renew; set a long expiry on the site.",
  "令牌失效后到站点重新生成/查看访问令牌，粘到「登录」弹窗里即可。": "If the token is revoked, generate/view a new access token on the site and paste it in the Login dialog.",
  "无需续期（以站点设置为准）": "No renewal (subject to site settings)",
  "访问令牌已保存，权限校验通过": "Access token saved; permission check passed",
  "访问令牌已保存，但权限不完整，请查看下方提示": "Access token saved, but permissions are incomplete — see the hints below",
  "访问令牌无效或已过期（401/403）": "Access token is invalid or expired (401/403)",
  "访问令牌缺少「API 密钥-查看」权限": "Access token is missing the \"API Keys - View\" permission",
  "缺少「查看完整密钥」权限：令牌列表只能读到掩码 Key，请在访问令牌里勾选该权限后重新保存": "Missing \"Reveal full keys\" permission: the token list returns masked keys. Enable it for the access token and save again.",
  "还没有填写访问令牌": "No access token entered yet",
  "「查看完整密钥」接口没有返回完整 Key，请确认该权限已勾选": "The reveal endpoint did not return a full key; make sure the permission is enabled.",
  "访问令牌权限不完整": "Access token permissions are incomplete"
})

Object.assign(EN, {
  "有明确单价，或可按基准价 × 倍率算价的模型数": "Models with an explicit price, or a price derivable from benchmark × ratio"
})
