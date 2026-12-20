/** 前端：无框架，全量状态 + 重渲染。 */
import { getLang, onLangChange, restoreDom, setLang, t, translateDom } from './i18n.js'
import { renderFreeRelayPane, vendorChipClass, vendorOf, vendorLabel, vendorKeyOf, vendorKeyLabel } from './free-relay.js'
import { renderFreePlatformPane } from './free-platform.js'
import { ensureProtocolView } from './protocol-view.js'
import { ensureProtocolRecordsView } from './protocol-records-view.js'
import { initInstanceEntry } from './instance-entry.js'
// 路由页的渲染代码（31KB）改成**按需加载**：它只有进「路由」页才用得上，
// 而首屏（概览/站点/决策）根本不需要它。
//
// 为什么不做全局拆包：本项目零构建（直接 ESM），所以「拆包」= 拆文件 +
// 动态 import。哪一块完全独立、且不是首屏必需，就值得这么拆一块。
// route-view.js 正好符合（依赖全靠注入，不碰全局 state）。
let routeViewMod = null
let routeViewLoading = null

/** 加载 route-view（并发调用共享同一个 Promise，不会重复下载） */
function loadRouteView() {
  if (routeViewMod) return Promise.resolve(routeViewMod)
  if (!routeViewLoading) {
    routeViewLoading = import('./route-view.js').then((m) => {
      routeViewMod = m
      return m
    })
  }
  return routeViewLoading
}

const $ = (sel, root = document) => root.querySelector(sel)

// 先把语言挂到 <html> 上，使用说明的中英双块靠它选显示哪一份
document.documentElement.dataset.lang = getLang()

let state = null
let activeTab = 'providers'
// 自动刷新：默认开，本地记住开关。轮询间隔 15s，页面在后台时暂停
const AUTOREFRESH_MS = 15000
const AUTOREFRESH_KEY = 'manageapi.autorefresh'
let autoRefresh = localStorage.getItem(AUTOREFRESH_KEY) !== '0'
let refreshTimer = null
// 自动同步（服务端站点采集）的默认间隔，只在 state 与监控接口都没给值时才用。
// 真源永远是服务端 settings.monitorIntervalMinutes——这里不做本地化，避免两处各记一份
const MONITOR_INTERVAL_DEFAULT = 10
// 比价页「只显示允许放行」：纯前端过滤，本地记住开关。默认关（保持原来的全表视图）
// 决策页「只显示可使用」：同款纯前端过滤，本地记住开关。默认关（保持原来的全表视图）。
// 只改展示不改派活：网关仍按 admission.ok 派活，手动顺序也照旧整表参与
const DECISION_ONLY_ADMITTED_KEY = 'manageapi.decisionOnlyAdmitted'
let decisionOnlyAdmitted = localStorage.getItem(DECISION_ONLY_ADMITTED_KEY) === '1'
/**
 * 「结论优先」档已删除（2026-12-12 用户要求）。
 *
 * 原来的设想是两个密度：结论优先 / 明细。实测结论优先里显示的东西和明细页几乎一样多，
 * 甚至更啰嗦——多一个切换只是多一份要维护的渲染分支。现在只有一种页面。
 */
// 这两个页签要看评分/候选明细，轮询时走完整 state；其它页只要轻量那份省带宽
// （比价页已并入智能决策，见 renderDecision）
const HEAVY_TABS = new Set(['decision'])

// ---------------------------------------------------------------- 列设置与 CSV 导出
// 参考外部网关日志页的「列设置 / 导出 Excel」动作组：列显示本地记住，导出走 CSV
// （带 BOM，Excel 双击打开不乱码；改 .xlsx 要引依赖，这个项目零依赖）。
const COLS_STORE_KEY = 'manageapi.cols'
// 各页可隐藏的列：键与 th/td 上的 data-col 一一对应，CSS 里有配套的 hide-col-<键> 规则
const DECISION_COLS = [
  ['ttft', '首字'],
  ['tps', '输出速度'],
  ['price', '价格'],
  ['quality', '质量'],
  ['sortkey', '排序键'],
  ['cachehit', '命中率'],
  ['effective', '有效成本'],
  ['score', '排序依据'],
  ['status', '状态'],
]
// 这两列默认收起：它们解释「分数怎么算的」，属于排障时才需要的细节，
// 常驻会把表格撑宽、把主数字挤小（用户 2026-12-12 的反馈：太挤）。
// 命中率也默认收起：这一版是按「保守价」选站的，缓存命中率不参与排序，
// 而且逐单样本还很稀疏（实测 22 条候选里只有 1 条有值），常驻就是一列「—」。
// 需要看的时候在「列设置」里打开，有真样本会显示百分比，没有就写「无样本」。
const DECISION_DEFAULT_HIDDEN = ['effective', 'score', 'cachehit']
// 用量页「最近请求」的可选列：默认全部收起，在「列设置」里按需勾选（空集合=不显示）
const USAGE_COLS = [
  ['toolCalls', '工具调用'],
  ['vision', '视觉'],
  ['thinking', '思考'],
  ['webSearch', '联网搜索'],
  ['streamed', '流式'],
  ['longContext', '长输入'],
]
const USAGE_DEFAULT_HIDDEN = USAGE_COLS.map(([key]) => key)
const GWLOG_COLS = [
  ['key', 'Key'],
  ['model', '模型'],
  ['site', '站点'],
  ['tokens', 'TOKEN'],
  ['cachehit', '命中率'],
  ['latency', '延迟'],
  ['outcome', '结果'],
]
let hiddenCols = (() => {
  // 没存过就用默认（明细档的「分组」默认收起）；存过就完全按用户的选择来，不覆盖
  try {
    const raw = JSON.parse(localStorage.getItem(COLS_STORE_KEY) || '{}')
    const base = typeof raw === 'object' && raw ? raw : {}
    // 没存过决策页的列设置时，先按默认收起那两列细节
    if (!base.decision) base.decision = DECISION_DEFAULT_HIDDEN.slice()
    // 用量页的能力列默认收起（想看时在列设置里勾）
    if (!base.usage) base.usage = USAGE_DEFAULT_HIDDEN.slice()
    return base
  } catch {
    return { decision: DECISION_DEFAULT_HIDDEN.slice(), usage: USAGE_DEFAULT_HIDDEN.slice() }
  }
})()

function saveHiddenCols() {
  try {
    localStorage.setItem(COLS_STORE_KEY, JSON.stringify(hiddenCols))
  } catch {
    /* 隐私模式下 localStorage 可能不可用 */
  }
}

/** 表格容器上的隐藏类（CSS 按 hide-col-<键> 整列藏掉） */
function colHideClass(page) {
  return (hiddenCols[page] || []).map((c) => `hide-col-${c}`).join(' ')
}

/** 「列设置」下拉：勾选 = 显示。勾选状态变化走 change 委托（data-colset） */
function colMenuHtml(page, cols) {
  const hidden = new Set(hiddenCols[page] || [])
  return `
    <span class="colmenu">
      <button class="ghost with-icon" data-act="colmenu" title="${esc(t('勾掉哪列就整列隐藏，只影响这一页的显示'))}">${icon('columns')}${t('列设置')}</button>
      <span class="colmenu-pop" hidden>
        <span class="colmenu-title">${t('显示的列')}</span>
        ${cols
          .map(
            ([key, label]) => `
          <label><input type="checkbox" data-colset="${esc(page)}" data-col="${esc(key)}" ${hidden.has(key) ? '' : 'checked'} /> ${esc(label)}</label>`,
          )
          .join('')}
      </span>
    </span>`
}

/**
 * 决策页工具栏的「更多」菜单。
 *
 * 用户 2026-12-12：「这块东西实在太多太乱了，都把字挤去了。」工具栏原来并排十颗按钮，
 * 窄屏下「重置」被压成竖排两字。这里按使用频率分家：
 * 常用的留在外面（搜索、两个准入开关、刷新、列设置），其余全进这个菜单——
 * 它们都是「设一次就不动」或「排障时才点」的东西，不该常驻。
 */
function moreMenuHtml() {
  return `
    <span class="colmenu moremenu">
      <button class="ghost" data-act="moremenu" aria-haspopup="true" title="${esc(t('低频操作都在这里：测出口、重新累积、模型能力、导出、重置'))}">${t('更多')} ▾</button>
      <span class="colmenu-pop moremenu-pop" hidden>
        <button class="ghost" data-act="egress-probe" title="${esc(t('跑一轮出口自检：拿三个和上游无关的公网地址试 DNS/TCP/TLS。几百毫秒、零 token、不打上游。'))}">${icon('refresh')}${t('测出口')}</button>
        <button class="ghost" data-act="evidence-reset" title="${esc(t('把这一页所有负面的标签重新开始累积：失败率、冷却、故障信号、临时改道一起清零。探针记录与历史账不动。'))}">${icon('refresh')}${t('重新累积')}</button>
        <button class="ghost" data-act="open-model-caps" title="${esc(t('手动改模型的上下文 / 最大输出 / 图片 / 推理档位（只影响能力声明，不改路由与计费）'))}">${icon('columns')}${t('模型能力')}</button>
        <button class="ghost" data-act="decision-export" title="${esc(t('把当前显示的模型与候选导出成 CSV，可用 Excel / 表格软件打开'))}">${icon('download')}${t('导出 CSV')}</button>
        <button class="ghost" data-act="decision-reset" title="${esc(t('清空搜索、恢复默认列显示并展开全部模型'))}">${t('重置')}</button>
      </span>
    </span>`
}

/** CSV 单元格转义：带逗号/引号/换行就整体加引号 */
function csvCell(value) {
  const s = value === null || value === undefined ? '' : String(value)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

/** 下载 CSV（\ufeff BOM 让 Excel 认 UTF-8） */
function downloadCsv(filename, header, rows) {
  const body = [header, ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')
  const blob = new Blob(['\ufeff' + body], { type: 'text/csv;charset=utf-8' })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}

/** 导出文件名里的时间戳：20261108-1259 */
function fileStamp() {
  const d = new Date()
  const p = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}`
}

/**
 * 价速比列：价格 ÷ 首字延迟，越小越优先（排序口径在 core/gateway/decision-mode.js#tierMetricOf，
 * 这里只负责展示）。排序按每毫秒算，展示换算成「每等 1 秒首字花多少钱」——
 * 每毫秒的比值太小会显示成 0.000，把同一比值 ×1000 后单调性不变、读起来像人话。
 * 缺价或缺首字的一律 —：不知道就是不冒充，与排序口径一致。
 * 评分过期同理：价速比是价格÷首字算出来的，首字都不作数了，它也不能拿旧数冒充。
 */
/**
 * 首字单元格：**真实流量优先**，探针值只作参考。
 *
 * 为什么必须分开：探针发的是 45 token 的小请求，量到 2 秒；你的真实负载是
 * 25 万 token 上下文，实测 8–12 秒。把两者平均成「5 秒」既不是探针也不是真实，
 * 会让用户以为这个站很快（2026-10-29 真实踩过：界面 2s、实际 9s）。
 *
 * 显示规则：
 *   - 真实样本 ≥ FAST_REAL_MIN（5 单）→ 显示真实首字 + 样本数
 *   - 有真实但不足 5 单 → 显示真实首字，标「样本少」
 *   - 完全没有真实流量 → 显示探针首字，并标「探针口径」
 * 悬浮提示永远同时给出两个值，方便对照。
 */
const REAL_TTFT_MIN = 5
const METRIC_SOURCE_LABEL = {
  real: '实测',
  probe: '探针',
  channel: '渠道状态',
  history: '历史平均',
}
function metricSourceLabel(source) {
  const label = METRIC_SOURCE_LABEL[source]
  return label ? t(label) : ''
}
function ttftCell(candidate, stale) {
  const metric = candidate?.metrics?.ttft
  const hasMetric = Boolean(
    metric &&
      metric.source &&
      metric.value !== null &&
      metric.value !== undefined &&
      Number.isFinite(Number(metric.value)),
  )
  if (stale && (!hasMetric || metric.source === 'real' || metric.source === 'probe')) {
    // 悬浮里直接给这一行的真实原因（后面那串备注原来另起一行写，把整列挤宽了）
    const why = String(candidate?.statusReason || '').trim()
    const tip = why || t('评分已过期：超过有效期没重新探测，首字是旧证据，不作数')
    return `<span class="badge" title="${esc(tip)}">${esc(t('评分过期'))}</span>`
  }
  if (hasMetric) {
    const value = Math.round(Number(metric.value))
    if (metric.source === 'real') {
      const n = Number(metric.samples) || Number(candidate?.realTtftSamples) || 0
      const probe = Number.isFinite(candidate?.ttftMs) ? candidate.ttftMs : null
      const probeTip = probe === null ? '无探针值' : `探针 ${probe}ms（45 token 小请求口径）`
      const tip =
        `${t('真实流量首字（{n} 单，你真实负载下的体感）', { n })} · ${probeTip}` +
        (n < REAL_TTFT_MIN ? ` · ${t('样本较少，仅供参考')}` : '')
      const sub = n < REAL_TTFT_MIN ? t('真实 {n} 单', { n }) : t('真实')
      return `<span title="${esc(tip)}">${value}ms<div class="sub">${esc(sub)}</div></span>`
    }
    if (metric.source === 'probe') {
      return `<span title="${esc(t('探针口径'))}">${value}ms<div class="sub">${esc(t('探针口径'))}</div></span>`
    }
    if (metric.source === 'channel') {
      const label = metric.label || t('首字延迟')
      const tip = [
        t('来自渠道状态（{label}）', { label }),
        metric.updatedAt ? t('更新于 {time}', { time: fmtDateTime(metric.updatedAt) }) : '',
        Number.isFinite(Number(metric.sampleCount)) ? t('样本 {n}', { n: metric.sampleCount }) : '',
      ]
        .filter(Boolean)
        .join(' · ')
      return `<span title="${esc(tip)}">${value}ms<div class="sub">${esc(t('渠道状态'))}</div></span>`
    }
    if (metric.source === 'history') {
      const tip = t('既往使用平均历史（{n} 条样本）', { n: Number(metric.samples) || 0 })
      return `<span title="${esc(tip)}">${value}ms<div class="sub">${esc(t('历史平均'))}</div></span>`
    }
  }
  const probe = Number.isFinite(candidate?.ttftMs) ? candidate.ttftMs : null
  const real = Number.isFinite(candidate?.realTtftMs) ? candidate.realTtftMs : null
  const realN = Number(candidate?.realTtftSamples) || 0
  const probeTip = probe === null ? '无探针值' : `探针 ${probe}ms（45 token 小请求口径）`
  if (real === null) {
    if (probe === null) return '—'
    return `<span title="${esc(probeTip)}">${probe}ms<div class="sub">${esc(t('探针口径'))}</div></span>`
  }
  const tip =
    `${t('真实流量首字（{n} 单，你真实负载下的体感）', { n: realN })} · ${probeTip}` +
    (realN < REAL_TTFT_MIN ? ` · ${t('样本较少，仅供参考')}` : '')
  const sub = realN < REAL_TTFT_MIN ? t('真实 {n} 单', { n: realN }) : t('真实')
  return `<span title="${esc(tip)}">${real}ms<div class="sub">${esc(sub)}</div></span>`
}

/**
 * 「排序分」列：自动路由真正用来排序的那个数。
 *
 * 为什么要把这个数显示出来：左边「首字」列显示的是**探针/真实首字**，
 * 而排序分是「(首字 + 生成耗时) × 余额 × 质量」——两者不同序是正常的，
 * 甚至很常见。不给这个数，用户就会觉得「明明它更快，为什么不选它」。
 */
function scoreCell(candidate) {
  const score = Number(candidate?.routeScore)
  if (!Number.isFinite(score)) return '<span style="color:var(--faint)">—</span>'
  // 百万级以上基本等于「速度未知」，用符号代替一长串数字更好读
  const text = score >= 1e6 ? '未知' : score >= 1000 ? (score / 1000).toFixed(1) + 's' : Math.round(score) + 'ms'
  const tip = Number.isFinite(score) ? t('排序分 {v}（越小越优先）', { v: Math.round(score) }) : ''
  return `<span title="${esc(tip)}">${esc(text)}</span>`
}

/**
 * 「依据」列：把这个分数是怎么算出来的摊开。
 *
 * 内容来自后端 scoreExplain，形如「实测 首字8330ms+生成5236ms · 余额×1.6 · 质量×1.05」。
 * 前端只做展示不做翻译——口径的唯一定义在 core/gateway/route-orchestrator.js#scoreRow，
 * 这里再算一遍必然会和网关派活的口径漂移。
 */
function basisCell(candidate) {
  const explain = String(candidate?.scoreExplain || '').trim()
  if (!explain) return '<span style="color:var(--faint)">—</span>'
  // 拆成小标签，比一整串好读
  const parts = explain.split(' · ')
  const speed = parts.shift() || ''
  const penalties = parts
  // 探针/标定/站点先验是「推出来的」，标成不同的色，和实测区分开
  const info = candidate?.speedInfo || {}
  const sourceCls =
    info.source === 'real' ? 'ok'
      : info.source === 'calibrated' ? 'warn'
        : info.source === 'probe' ? 'warn'
          : 'danger'
  const sourceTag = {
    real: t('实测'),
    calibrated: t('标定推算'),
    probe: t('仅探针'),
    'provider-prior': t('站点先验'),
  }[info.source] || ''
  return `
    <div class="basis-cell">
      ${sourceTag ? `<span class="badge ${sourceCls}" title="${esc(info.note || '')}">${esc(sourceTag)}</span>` : ''}
      <span class="basis-speed mono">${esc(speed)}</span>
      ${penalties.length ? `<div class="sub">${esc(penalties.join(' · '))}</div>` : ''}
    </div>`
}

/**
 * 「吐字」列：每秒多少 token（人习惯的单位，不是毫秒）。
 *
 * 数据来自真实流量的 genTimeSum / genOutSum（逐小时桶累加）。
 * **没有真实样本时显示「—」**，不拿探针冒充——探针发几十 token 的小请求，
 * 量不出稳定的吐字速度，填个数反而是假的。
 *
 * 用户 2026-11-02 原话：「实测不要写那种延迟形式，要写我们人类通用的那种
 * 「每秒多少 token」的形式，大家习惯那种，要不然看不懂。」
 */
function tpsCell(candidate) {
  if (candidate?.status === 'stale') return '—'
  const msPerToken = Number(candidate?.realMsPerToken)
  if (!Number.isFinite(msPerToken) || msPerToken <= 0) return '<span style="color:var(--faint)">—</span>'
  const tps = 1000 / msPerToken
  const tip = t('真实流量实测：每 token {ms}ms，折合 {n} token/秒', {
    ms: msPerToken.toFixed(1),
    n: tps.toFixed(0),
  })
  return `<span title="${esc(tip)}">${tps.toFixed(0)}<div class="sub">tok/s</div></span>`
}
// ------------------------------------------------------------------ 工具

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]))
}

/**
 * 从 baseUrl 取「协议 + 主机」，用于「打开站点后台」这类外链。
 *
 * 为什么必须有：`baseUrl` 存的是**API 地址**（本机实测每一条都带 `/v1`），
 * 直接把它当外链点开，落的是 `/v1` 端点——浏览器里看到的是一坨 JSON 错误
 * （或 404/405），而不是站点后台。
 *
 * 这类「同一个值两种用途」的坑在别处已经踩过一次：令牌面板
 * （`token-site-link`）用的是 `new URL(baseUrl).origin`，是对的；
 * 站点卡这一处忘了包，于是同一个站从两个入口点开是两个结果。
 *
 * 非法/缺失地址返回 ''，调用方据此不渲染按钮——不要抛异常，一块卡的 URL
 * 坏掉不该让整页渲染失败。
 *
 * @param {string} baseUrl 例：https://relay.example.com/v1
 * @returns {string} 例：https://relay.example.com（取不出时为空串）
 */
function siteOrigin(baseUrl) {
  const raw = String(baseUrl ?? '').trim()
  if (!raw) return ''
  try {
    return new URL(raw).origin
  } catch {
    // 用户可能填了不带协议的 `relay.example.com/v1`：补一个协议再试，仍然失败就放弃
    try {
      return new URL(`https://${raw.replace(/^\/+/, '')}`).origin
    } catch {
      return ''
    }
  }
}

function money(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  if (value >= 100) return value.toFixed(0)
  if (value >= 1) return value.toFixed(2)
  return value.toFixed(3)
}

/**
 * 显示单位：'USD'（站内美元，与人民币 1:1）/ 'RUSD'（真实美元，按汇率折算）。
 * CNY 已退出（计费口径与站内 USD 完全相同，迁移只是改名）；
 * 换单位真的会变数：R$ 下所有价格 ÷ 汇率。只影响渲染，不参与任何比较。
 */
function displayCur() {
  return String(state?.settings?.displayCurrency || 'USD').toUpperCase() === 'RUSD' ? 'RUSD' : 'USD'
}
function priceSym() {
  return displayCur() === 'RUSD' ? 'R$' : '$'
}
/** 1 USD = ? CNY。真源是 settings.fx.rates.CNY，fxUsdCny 只是兼容镜像 */
function rateCny() {
  const fromFx = Number(state?.settings?.fx?.rates?.CNY)
  if (Number.isFinite(fromFx) && fromFx > 0) return fromFx
  const legacy = Number(state?.settings?.fxUsdCny)
  return Number.isFinite(legacy) && legacy > 0 ? legacy : 7.2
}
/** 显示值：站内美元/CNY 与人民币 1:1，同一数值只换符号；真实美元按汇率折算 */
function dispPrice(cny) {
  if (cny === null || cny === undefined || !Number.isFinite(cny)) return null
  return displayCur() === 'RUSD' ? cny / rateCny() : cny
}
/** 价格文本，例：¥0.29 或 $0.041 */
function priceText(cny) {
  const v = dispPrice(cny)
  return v === null ? '—' : `${priceSym()}${money(v)}`
}
/** 细目数字的最简写法：0.300 → 0.3，1.00 → 1，不保留无意义的尾零。 */
function moneyPlain(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  return String(Number(value.toFixed(6)))
}

/**
 * 站点「1 个额度单位」值多少真实人民币。
 *
 * 中转站绝大多数是 1:1 充值（充 ¥1 到账 1 单位额度），这时额度数值本身就是人民币。
 * **默认就是 1**，不按市场汇率兜底——
 * 那个兜底假设「站内美元 = 真美元」，正是余额凭空 ×6.68 的根源。
 * 真按美元扣费的国外站，把充值汇率填成市场汇率（如 6.68）。
 * 与后端 core/probe/monitor.js 的 siteUnitPrice 同一口径。
 */
function siteUnitCny(p) {
  const own = Number(p?.unitPrice)
  if (Number.isFinite(own) && own > 0) return own
  const fallback = Number(state?.settings?.defaultUnitPrice)
  if (Number.isFinite(fallback) && fallback > 0) return fallback
  return 1
}

/**
 * 金额显示：余额这类「站点原生额度」的数值（p.quotaRemaining 是站点自己报的数）。
 * 先按站点单价折成真实人民币，再走 dispPrice 按全局显示币种出。
 *
 * 此前这里一律 × 汇率（`n * rateCny()`），把「站内美元」当成了真美元：
 * 1:1 充值的站余额 2.49 被显示成 $16.63，凭空放大 6.7 倍，阈值也跟着放大。
 * 官方的比价卡那次改动把**价格**统一成了 1:1 口径，余额这条链路漏了。
 */
function dispAmount(value, p) {
  const n = Number(value)
  if (value === null || value === undefined || !Number.isFinite(n)) return null
  return dispPrice(n * siteUnitCny(p))
}

/** 日期时间（本机时区，固定 MM-DD HH:mm）：路由日志可能跨天，只有时分秒没法分辨 */
function fmtDateTime(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '—'
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 续期方式：refresh=官方刷新令牌 / login=账号重登 / long=官方长期令牌 / manual=手动 / none=未配置 */
function tokenRenewalKind(p) {
  if (p?.tokenRenewal === 'refresh') return 'refresh'
  if (p?.tokenRenewal === 'login') return 'login'
  if (p?.adminTokenSource === 'long-lived') return 'long'
  return p?.hasAdminToken ? 'manual' : 'none'
}

function tokenRenewalBadge(p) {
  const kind = tokenRenewalKind(p)
  if (kind === 'refresh') return '<span class="badge ok">自动刷新</span>'
  if (kind === 'login') return '<span class="badge">账号重登</span>'
  if (kind === 'long') return '<span class="badge ok">官方长期</span>'
  if (kind === 'manual') return '<span class="badge warn">仅手动</span>'
  return '<span class="badge">未配置</span>'
}

/** 到期四态：有效 / 临期（<24h 黄）/ 已过期 / 未知 */
/**
 * 到期语义的一行话（后端 tokenDeadline 是唯一口径，前端不再重算）：
 * 能自动续的说「会自动续期」，不能自动续的才是「必须在该时间前重新登录」。
 */
function tokenDeadlineLine(p) {
  const d = p && p.tokenDeadline
  if (!d || !d.expiresAt) return null
  const at = fmtDateTime(d.expiresAt)
  if (d.autoRenewable) return { text: `访问令牌 ${at} 到期，系统会自动续期`, danger: false }
  const auto = (p && p.autoLogin) || {}
  // 验证码站：重试也没用，只能靠浏览器登录态静默同步——文案必须说清，不许报成普通失败
  if (auto.captchaBlocked) {
    return { text: `此站自动登录会被验证码拦（${at} 到期）——请在 Chrome 登录该站，daemon 会静默同步`, danger: true }
  }
  if (auto.canAutoLogin) {
    return { text: `必须在 ${at} 前续期一次（有凭据但上次失败，可点「测试续期」再试）`, danger: true }
  }
  return { text: `必须在 ${at} 前在浏览器重新登录该站，或先填写账号密码启用自动登录`, danger: true }
}

function tokenExpiryInfo(p) {
  const at = Date.parse(p?.adminTokenExpiresAt)
  if (!Number.isFinite(at)) return { state: 'unknown', label: '到期未知', cls: '', when: '' }
  const left = at - Date.now()
  const when = fmtDateTime(p.adminTokenExpiresAt)
  if (left <= 0) return { state: 'expired', label: '已过期', cls: 'danger', when }
  if (left < 24 * 3600 * 1000) return { state: 'expiring', label: '临期', cls: 'warn', when }
  return { state: 'valid', label: '有效', cls: 'ok', when }
}

/**
 * 刷新令牌的状态一句话：站点从不告诉我们 refresh_token 何时到期，
 * 我们只能如实说「上次刷新成功」还是「已被拒绝」，不能编一个到期时间。
 */
function refreshTokenStateText(p) {
  if (!p || !p.hasRefreshToken) return '没有（只能靠账号密码重登）'
  const err = String((p && p.tokenRenewError) || '')
  if (p.sessionDead || p.tokenStatus === 'invalid' || /invalid.?refresh|invalid_grant|HTTP 401|HTTP 403/i.test(err)) {
    return '已失效（站点拒绝）'
  }
  const at = p.tokenRenewedAt ? fmtDateTime(p.tokenRenewedAt) : ''
  return at ? `有效 · 上次刷新 ${at}` : '有效'
}

/** 上次续期：时间 + 方式 + 成功/失败；失败时错误原文整行显示 */
function renewMethodText(method) {
  if (method === 'refresh') return '自动刷新'
  if (method === 'login') return '账号登录'
  if (method === 'session-import') return '导入登录信息'
  if (method === 'official') return '长期令牌'
  if (method === 'browser-sync') return '浏览器登录状态'
  return method || '续期'
}

function tokenLastRenewText(p) {
  if (!p?.tokenRenewedAt) return ''
  return `上次续期 ${fmtDateTime(p.tokenRenewedAt)} · ${renewMethodText(p.tokenRenewMethod)} · 成功`
}

/**
 * 本线暂未接入出站代理设置：连接层错误原样显示，不提示不存在的代理栏。
 */
function withProxyHint(message) {
  return String(message || '')
}

/** 把站点返回的技术错误翻成一句人话；认不出的错误只截断显示。 */
function friendlyRenewError(message) {
  const text = String(message || '').trim()
  if (!text) return ''
  if (/冷却中/.test(text)) return ''
  if (/REFRESH_TOKEN_INVALID|invalid.?refresh|invalid_grant/i.test(text)) return '刷新令牌已失效，需要重新登录一次。'
  if (/ERR_INVALID_URL|站点地址未填写/i.test(text)) return '站点地址没填好，无法连接站点。'
  if (/HTTP 40[13]/.test(text)) return '站点拒绝了登录令牌（HTTP 401/403），需要重新登录。'
  if (/captcha|turnstile|人机验证|验证码/i.test(text)) return '站点登录需要人机验证。'
  return withProxyHint(text.length > 120 ? `${text.slice(0, 120)}…` : text)
}

/** 距离到期还有多久：让「12-17 11:27」这种绝对时间一眼能判断急不急。 */
function timeLeftText(iso) {
  const ms = Date.parse(iso) - Date.now()
  if (!Number.isFinite(ms)) return ''
  if (ms <= 0) return '已过期'
  // 不足 1 小时按分钟，1 天内按小时，超过 1 天按天
  if (ms < 3600_000) return `${Math.max(1, Math.ceil(ms / 60_000))} 分钟后`
  if (ms < 86_400_000) return `${Math.max(1, Math.floor(ms / 3_600_000))} 小时后`
  return `${Math.max(1, Math.round(ms / 86_400_000))} 天后`
}

/**
 * 长期验证分档的展示元信息（后端 longTerm 是唯一口径）：
 * auto=真正无人值守（绿）/ conditional=半自动（黄）/ manual=需手动（红）。
 */
/**
 * 档位归一成四档：silent（完全自动）/ background（后台静默登录）/ assisted（需人工辅助）/ manual（需手动）。
 * 优先读新字段 tier4；老 daemon 只有三档 tier，按 auto→silent、conditional→assisted、其余→manual 折算。
 * 这是唯一定档口径——徽章、总览、通知都从这里取，别在各处再写一遍判断。
 */
function longTermTier(p) {
  const lt = (p && p.longTerm) || {}
  const t4 = lt.tier4
  if (t4 === 'silent' || t4 === 'background' || t4 === 'assisted' || t4 === 'manual') return t4
  const tier = lt.tier
  if (tier === 'auto') return 'silent'
  if (tier === 'conditional') return 'assisted'
  return 'manual'
}

function longTermBadge(p) {
  const lt = (p && p.longTerm) || {}
  const tier = longTermTier(p)
  const hasTier4 = Boolean(lt.tier4)
  // 新后端给 reason4（四档专用原因）；老后端退回 reason
  const reason = (hasTier4 ? lt.reason4 : lt.reason) || ''
  const rootCause = lt.rootCause || null
  const note = lt.note || ''
  // 颜色即结论：绿=完全自动、蓝=后台静默登录、黄=需人工辅助、橙=需手动（红留给「已失效」，不混用）
  if (tier === 'silent') return { label: hasTier4 ? '已开启自动续期' : '长期自动', cls: 'ok', tier, reason, rootCause: null, note }
  if (tier === 'background') return { label: '已开启自动续期', cls: 'ok', tier, reason, rootCause, note }
  if (tier === 'assisted') return { label: hasTier4 ? '自动续期（可能要验证码）' : '半自动', cls: 'warn', tier, reason, rootCause, note }
  return { label: '未开启自动续期', cls: 'manual', tier, reason, rootCause, note }
}

/**
 * 根因一行话：为什么这一站做不到全自动（卡在哪一环），不是复述「失败了」。
 * 半自动/需手动必须写，长期自动不写。
 */
function longTermRootCauseText(p) {
  const badge = longTermBadge(p)
  return badge.rootCause && badge.rootCause.text ? badge.rootCause.text : ''
}

/**
 * 探测依据的一行话：把 evidence 三个标签翻成人话。
 * 只描述「测到了什么」，不猜——没测就是「账号未验证」。
 */
function longTermEvidenceText(probe) {
  if (!probe || !probe.evidence) return ''
  const ev = probe.evidence
  const browser = ev.browser === 'found-valid' ? 'Chrome 登录态有效'
    : ev.browser === 'found-invalid' ? 'Chrome 登录态已失效'
      : ev.browser === 'unknown' ? 'Chrome 登录态未验证'
        : ev.browser === 'not-found' ? 'Chrome 无登录态' : ''
  const refresh = ev.refresh === 'ok' ? 'refresh 正常' : ev.refresh === 'fail' ? 'refresh 失败' : ''
  const login = ev.login === 'ok' ? '账号登录成功'
    : ev.login === 'captcha' ? '账号登录被验证码拦'
      : ev.login === 'untested' ? '账号未验证'
        : ev.login === 'fail' ? '账号登录失败' : ''
  return [browser, refresh, login].filter(Boolean).join(' · ')
}

/**
 * 续期链（登录 → refresh → 重读 Chrome → 长期令牌 → 只读校验）的结果怎么讲：
 * 成功就说「已自动续期到 X」，失败就说「卡在哪一步、原文是什么」——不写「失败了」。
 */
function renewMethodLabel(method) {
  if (method === 'login') return '账号密码登录'
  if (method === 'refresh') return '刷新令牌'
  if (method === 'browser') return '浏览器登录态'
  if (method === 'long-lived') return '长期令牌'
  return method || '续期'
}

function renewChainSummary(chain) {
  if (!chain) return ''
  if (chain.final === 'renewed') {
    return chain.expiresAt ? `已自动续期到 ${fmtDateTime(chain.expiresAt)}（${renewMethodLabel(chain.method)}）` : `已续期（${renewMethodLabel(chain.method)}）`
  }
  const failed = (chain.steps || []).filter((s) => s.ok === false && s.error)
  const blocker = chain.error || (failed.length ? failed[failed.length - 1].error : '没有拿到新令牌')
  if (/冷却中/.test(String(blocker))) return '续期冷却中（10 分钟内已试过），稍后再试'
  return `全链失败，卡在：${blocker}`
}

/** 每步一行：✓/✗ + 步骤名 + 失败原文（没跑的步骤不显示，免得太长） */
function renewChainStepsLines(chain) {
  if (!chain || !Array.isArray(chain.steps)) return []
  const rename = { 'refresh 刷新': '刷新令牌', '重读浏览器登录态': '读取浏览器登录态', '只读校验': '验证令牌可用' }
  return chain.steps
    .filter((s) => s && (s.ok !== null || s.error))
    .map((s) => {
      const skipped = s.ok === false && /未执行|未使用/.test(s.error || '')
      const mark = s.ok === true ? '✓' : skipped || s.ok === null ? '·' : '✗'
      const error = String(s.error || '').replace('未执行（refresh 已成功）', '未使用（刷新令牌已成功）')
      return `${mark} ${rename[s.name] || s.name}${error ? `：${error}` : ''}`
    })
}

/**
 * 卡片上只放一行：超过 max 个字符就截断加省略号，全文另有 title 兜底。
 * 窄列里换行会把整块糊成一堵墙，所以宁可截断也不许 wrap。
 */
function shortText(text, max = 30) {
  const s = String(text || '').replace(/\s+/g, ' ').trim()
  if (!s) return ''
  return s.length > max ? `${s.slice(0, max)}…` : s
}

/** 站点区总览：真正长期 / 半自动 / 需手动 / 已过期 */
function tokenHealthSummary(providers) {
  const list = Array.isArray(providers) ? providers : []
  if (!list.length) return ''
  let silent = 0
  let background = 0
  let assisted = 0
  let manual = 0
  let expired = 0
  for (const p of list) {
    const tier = longTermTier(p)
    if (tier === 'silent') silent += 1
    else if (tier === 'background') background += 1
    else if (tier === 'assisted') assisted += 1
    else manual += 1
    if (tokenExpiryInfo(p).state === 'expired') expired += 1
  }
  return `长期验证：${silent} 完全自动 / ${background} 后台静默 / ${assisted} 需人工辅助 / ${manual} 需手动${expired ? ` / ${expired} 已过期` : ''}（共 ${list.length} 个站）`
}

function testRenewMessage(result, provider) {
  if (result?.ok) return `续期探测成功（${result.method === 'refresh' ? '官方刷新' : result.method || '刷新'}）${Number.isFinite(Date.parse(result.expiresAt)) ? `，新到期 ${fmtDateTime(result.expiresAt)}` : ''}`
  if (result?.reason === 'no-refresh-token') return '此站没有刷新令牌（当初只导入了访问令牌）——补导一次完整登录响应（含 refresh_token）才能自动续期'
  const reason = result?.error || result?.reason || '未知原因'
  const hasLogin = Boolean(provider?.autoLogin?.hasLoginCred || provider?.hasLoginCred)
  if (hasLogin && /invalid.?refresh|refresh.?token.?invalid|登录已失效|请重新登录/i.test(String(reason))) {
    return '刷新令牌已失效（这里只测刷新）。此站存了账号密码，续期链会自动改走账号登录，不用人工重登'
  }
  return `续期探测失败：${reason}`
}

/** 只取时分 HH:mm：给「截至 16:40」这类数据新鲜度用，日期部分没意义 */
function hmText(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return ''
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 站点登录态状态灯（卡片上站点名左边的小圆点）：
 *  与续期弹窗同一套结论（renewalGuide）：绿=可持久、黄=待持久/不能持久、红=续期失败或没登录 */
function loginLightDot(p) {
  const guide = renewalGuide(p)
  const cls = guide.tone === 'ok' ? 'green' : guide.tone === 'warn' ? 'yellow' : guide.tone === 'bad' ? 'red' : ''
  const tip = guide.why ? `${guide.title}：${guide.why}` : guide.title
  return `<span class="dot login-dot ${cls}" title="${esc(tip)}"></span>`
}

/** 卡片上的续期格：与续期弹窗同一套状态口径，只留结论、剩余时间和一个按钮。 */
function renewalTile(p) {
  const guide = renewalGuide(p)
  const title = guide.why ? `${guide.title}：${guide.why}` : guide.title
  if (!p.hasAdminToken) {
    return `<span class="k renewal-title" title="${esc(title)}">${t('自动续期')}</span>
            <span class="badge">${t('未登录')}</span>
            <button class="renewal-btn" data-act="open-login" data-provider="${esc(p.id)}" title="${esc(t('登录站点账号'))}">${t('登录')}<span class="renewal-btn-arrow" aria-hidden="true">›</span></button>`
  }
  const cls = guide.tone === 'ok' ? 'ok' : guide.tone === 'warn' ? 'warn' : guide.tone === 'bad' ? 'danger' : ''
  // 与续期弹窗同一个结论，只是缩短到卡片放得下
  const label = guide.title === '可持久续期' ? t('可持久')
    : guide.title === '待持久' ? t('待持久')
      : guide.title === '自动续期（可能要验证码）' ? t('自动续期·需验证码')
        : guide.title === '刷新令牌已失效' ? t('刷新已失效')
        : guide.title === '续期已失败' ? t('续期失败')
          : guide.title === '还没开启自动续期' ? t('未开启')
            : guide.title
  const left = p.tokenStatus === 'invalid' ? '' : timeLeftText(p.adminTokenExpiresAt)
  const leftText = left === '已过期' ? t('已过期') : left ? `${left}${t('到期')}` : ''
  const exactTip = p.adminTokenExpiresAt ? `${fmtDateTime(p.adminTokenExpiresAt)} ${t('到期')}${left ? `（${left}）` : ''}` : ''
  // 刷新令牌已失效但访问令牌还没过期：到期胶囊单独标一句，别让人以为还能自动续
  const refreshDead = guide.title === '刷新令牌已失效'
  return `<span class="k renewal-title" title="${esc(title)}">${t('自动续期')}</span>
            <span class="badge ${cls}" title="${esc(title)}">${esc(label)}</span>
            ${leftText ? `<span class="renewal-when${refreshDead ? ' is-dead' : ''}" title="${esc(exactTip)}">${esc(leftText)}</span>` : ''}
            <button class="renewal-btn" data-act="open-longterm" data-provider="${esc(p.id)}" title="${esc(t('自动续期状态、到期时间与续期操作'))}">${t('续期')}<span class="renewal-btn-arrow" aria-hidden="true">›</span></button>`
}

/** 余额状态徽章：档位全站统一——探底（≤0.01）红「余额不足」且整站离场、
 *  余额 0 红、低于阈值黄（该充值）、阈值关闭（0）不亮警告。此前站点页黄、监控页红，同一状态两种解读 */
function balanceBadge(balance, threshold, depleted = false) {
  if (depleted) {
    return `<span class="badge danger" title="${esc(t('余额已探底：这个站的全部模型已离场（不进比价、决策、探针和网关，也不再撞 403）。充值后点卡片上的「余额」数字重读，自动恢复'))}">${t('余额不足')}</span>`
  }
  if (balance === null || balance === undefined) return `<span class="badge">${t('无数据')}</span>`
  if (Number(threshold) > 0 && balance <= 0) return `<span class="badge danger">${t('余额不足')}</span>`
  if (Number(threshold) > 0 && balance <= threshold) return `<span class="badge warn">${t('低于阈值')}</span>`
  return `<span class="badge ok">${t('正常')}</span>`
}

/**
 * 倍率数字的颜色档位（全站三处共用：监控变动流、站点卡分组胶囊、分组倍率弹窗）。
 * 常态（含折扣）与分组文字同色、仅加粗——「颜色只用来表达状态，不用来分区」：
 * 折扣是常态不是警报，标绿会和分组身份色抢语义；只有加价才是需要提醒的异常。
 * 「哪档便宜」的判断交给数字本身和比价页的「最便宜」徽章。
 */
function ratioToneClass(rate) {
  const n = Number(rate)
  if (!Number.isFinite(n)) return ''
  if (n > 2) return 'bad'
  if (n > 1.2) return 'warn'
  return ''
}

/**
 * 「站点 × 分组」→ 胶囊色（聚合判定）：组内全部免费 → 免费紫（与「免费 N」徽章同款）；
 * 忽略识别不出前缀的模型后，全国产 → 国产蓝、恰好一家海外 → 该厂色；
 * 混合厂商 → 中性灰。识别不出的模型不参与判断（不把整组拖成灰色）。
 * **同一分组在所有页面必须同色**，所以只看聚合、不看单行模型——站点卡、Key 行、
 * 比价未定价块、智能决策、路由日志都调这一份。
 *
 * 证据来自 modelsByGroup（全量台账：含被忽略的模型，去掉已下线），不是 state.offers。
 * state.offers 只含「会参与路由」的供给（inv.routeableOffers）：一个分组的模型全被
 * 忽略时它会变成空数组，胶囊就掉回中性灰，看着像这个分组坏了。分组身份是「谁家的」，
 * 不该因为忽略模型而变——和 modelsByGroup 自己的注释是同一条道理。
 *
 * 免费判定用服务端 isFreeOffer 的结果（modelsByGroup 里的 free），前端不另算一份：
 * 以前按「倍率 0 或手填双零价」近似，和「免费 N」徽章、免费池的口径会对不上。
 */
function groupChipOf(providerId, groupName) {
  const g = String(groupName || '')
  const models = state.modelsByGroup?.[providerId]?.[g]
  // 旧后端没有 modelsByGroup 时退回在役供给：口径窄，但不至于整片灰
  const rows = Array.isArray(models) && models.length
    ? models
    : (state.offers || [])
        .filter((o) => o.providerId === providerId && (o.group || '') === g)
        .map((o) => ({
          name: o.modelKey || o.upstreamName,
          free:
            o.pricingMode === 'manual'
              ? Number(o.inPrice) === 0 && Number(o.outPrice) === 0
              : Number(o.ratio) === 0,
        }))
  if (rows.length === 0) return 'vchip-mixed'
  if (rows.every((r) => r.free)) return 'vchip-free'
  const chips = new Set()
  for (const r of rows) {
    const cls = vendorChipClass(r.name)
    if (cls) chips.add(cls)
  }
  if (chips.size === 0) return 'vchip-mixed'
  if ([...chips].every((c) => c === 'vchip-cn')) return 'vchip-cn'
  if (chips.size === 1) return [...chips][0]
  return 'vchip-mixed'
}
function groupAliasOf(providerId, group) {
  if (!group) return ''
  const map = state.settings?.groupAliases || {}
  const hit = map[`${providerId}::${group}`]
  return typeof hit === 'string' && hit.trim() ? hit.trim() : ''
}

/** 显示用分组名：有别名用别名，没有就是原名。 */
function groupDisplay(providerId, group) {
  if (!group) return ''
  return groupAliasOf(providerId, group) || group
}

/** 分组 chip 的 HTML：显示别名，title 里始终留原名，有别名时带一个小圆点标记。 */
function groupChipHtml(providerId, group, opts = {}) {
  const alias = groupAliasOf(providerId, group)
  const label = alias || group
  const title = alias ? `原名：${group}` : (opts.title || group)
  const cls = opts.pool === 'free' ? 'vchip-free' : groupChipOf(providerId, group)
  const extra = opts.extraClass ? ` ${opts.extraClass}` : ''
  const mark = alias ? '<i class="ga-dot" title="' + esc(t('已改名（原名 {name}）', { name: group })) + '"></i>' : ''
  // 铅笔只在 hover 出现（CSS 控制），点了就地改成输入框；不占位、不撑高行
  const pencil = opts.editable && group
    ? `<button type="button" class="ga-edit" data-act="rename-group" data-provider="${esc(providerId)}" data-group="${esc(group)}" title="${esc(t('改这个分组的显示名（只改显示，内部仍用原名）'))}">✎</button>`
    : ''
  return `<span class="badge ${cls}${extra}${opts.editable ? ' ga-editable' : ''}" title="${esc(title)}"${alias ? ' data-aliased="1"' : ''}><span class="ga-name">${esc(label || t('默认'))}</span>${mark}${pencil}</span>`
}

/** 保存分组显示名；站点卡双击、弹窗标题就地编辑都走这一条口径。 */
async function saveGroupAlias(providerId, group, nextRaw, { allowClear = true } = {}) {
  const next = String(nextRaw || '').trim()
  if (!providerId || !group) return false
  if (!next && !allowClear) return false
  try {
    const result = await api('PUT', `/api/providers/${encodeURIComponent(providerId)}/group-alias`, {
      group,
      alias: next || null,
    })
    // 接口返回的是 { 分组结果, state: 完整状态 }，完整状态在 result.state 里。
    // 直接合并 result 只会把 state.state 塞进本地 state，settings.groupAliases 还是旧的，
    // 下一帧 render 就把刚改的名字画回旧值（刷新后才对）。优先解包 result.state。
    state = mergeStatePatch(result.state || result)
    render()
    toast(next ? `已改名：${next}（原名 ${group}）` : `已恢复原名：${group}`)
    return true
  } catch (error) {
    toast(String(error && error.message ? error.message : error), true)
    return false
  }
}

/** 站点卡上的分组胶囊：双击改名（留空 = 清除别名）。 */
async function renameGroup(providerId, group) {
  if (!providerId || !group) return
  const current = groupAliasOf(providerId, group) || group
  const input = prompt(
    `修改这个分组的显示名（全站页面共用）：\n\n原名：${group}\n\n留空 = 清除别名，回到站点原名。`,
    current,
  )
  if (input === null) return // 取消
  await saveGroupAlias(providerId, group, input)
}


/** 内联改名：chip 上的名字就地换成输入框，Enter / 失焦保存，Esc 取消；不动行高。 */
function beginInlineGroupRename(chipEl, providerId, group) {
  if (!chipEl || !providerId || !group) return
  if (chipEl.querySelector('.ga-input')) return
  const label = chipEl.querySelector('.ga-name') || chipEl
  const input = document.createElement('input')
  input.className = 'ga-input'
  input.value = groupAliasOf(providerId, group) || ''
  input.placeholder = group
  input.size = Math.max(6, (input.value || group).length)
  let done = false
  const finish = async (save) => {
    if (done) return
    done = true
    const next = input.value
    input.replaceWith(label)
    if (save) await saveGroupAlias(providerId, group, next)
  }
  input.addEventListener('keydown', (event) => {
    if (event.key === 'Enter') { event.preventDefault(); void finish(true) }
    else if (event.key === 'Escape') { event.preventDefault(); void finish(false) }
  })
  input.addEventListener('blur', () => { void finish(true) })
  label.replaceWith(input)
  input.focus()
  input.select()
}
/**
 * 模型行的币种下拉 + 手选标记。
 *
 * 币种不是纯展示：core/pricing/pricing.js 的 offerCost 按它决定要不要折汇率
 * （标 USD 就原样当美元）。所以一旦用户自己选过（currencySource:'custom'），
 * 同步就不能再改——否则数字不动、标签变了，比价直接差一个汇率。
 * 标记点一下能重新跟随站点声明。
 */
function currencyCell(offer, width = 96) {
  const custom = offer.currencySource === 'custom'
  return `
    <select data-field="currency" style="width:${width}px" title="${t('真实美元 R.Dollar：国外模型专用，按汇率换算；站内美元与人民币 1:1')}">
      <option value="USD" ${offer.currency !== 'RUSD' ? 'selected' : ''}>USD</option>
      <option value="RUSD" ${offer.currency === 'RUSD' ? 'selected' : ''}>R.Dollar</option>
    </select>
    ${custom
      ? `<button class="badge currency-custom" data-act="reset-currency" data-offer="${esc(offer.id)}" title="${t('币种是你手选的，同步不会改它。点一下恢复跟随站点声明')}">${t('手选')}</button>`
      : ''}`
}

/**
 * 比价页分组列里哪些分组该给删除键：只给「没挂任何 Key 的分组」。
 * 这种分组只可能是比价页「＋」复制出来的（duplicateOffer 建组时刻意不挂 Key，
 * 见 core/model/inventory.js），除了这一行没有别的删除入口；挂了 Key 的分组去「站点」页删，
 * 别在比价表里每行都摆一个垃圾桶——那排垃圾桶占地方、还容易被当成「删这一条供给」。
 * 口径和站点卡分组胶囊、del-group 的确认文案保持一致：Key 决定分组归属。
 */

let toastTimer = null
function toast(message, isError = false) {
  const el = $('#toast')
  el.textContent = isError ? withProxyHint(message) : message
  el.className = `toast${isError ? ' error' : ''}`
  el.hidden = false
  translateDom(el)
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { el.hidden = true }, isError ? 4200 : 2200)
}

/**
 * 复制文本：三级降级，任何一级成功就返回 true。
 *
 * 为什么不能只用 `navigator.clipboard`：它只在**安全上下文**里存在。
 * 面板从局域网地址（`http://192.168.1.26:4319/`）打开时不是安全上下文
 * （只有 localhost / HTTPS 算），`navigator.clipboard` 直接是 undefined，
 * `navigator.clipboard.writeText(...)` 抛 TypeError——按了「复制」什么都不会发生，
 * 剪贴板里还是上一次的内容。用户看到的就是「复制密钥复制不上，粘贴出来是地址」
 * （地址是先复制的，Key 那次静默失败了）。
 *
 * 而「局域网访问」这个功能本身就是让人从别的设备用 `http://<IP>` 打开面板，
 * 所以这条路径必然踩到，不是小概率事件。
 */
async function copyText(text) {
  const value = String(text ?? '')
  if (!value) return false

  // 1. 标准 API：安全上下文（本机 localhost / HTTPS）才有
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(value)
      return true
    }
  } catch {
    // 没焦点 / 权限被拒：往下走回退，不要让异常冒出去把后续 toast 吞掉
  }

  // 2. 回退：临时 textarea + execCommand。非安全上下文里唯一可走的路。
  //    必须挂在 document 上并 select，否则 execCommand 拿不到选区。
  try {
    const area = document.createElement('textarea')
    area.value = value
    area.setAttribute('readonly', '')
    area.style.position = 'fixed'
    area.style.top = '-1000px'
    area.style.left = '-1000px'
    area.style.opacity = '0'
    document.body.appendChild(area)
    const selection = document.getSelection()
    const previous = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null
    area.select()
    area.setSelectionRange(0, value.length)
    const copied = document.execCommand('copy')
    area.remove()
    // 别把用户原来的选区弄丢
    if (previous && selection) {
      selection.removeAllRanges()
      selection.addRange(previous)
    }
    if (copied) return true
  } catch {
    // 继续降级到「摊开来让人自己复制」
  }

  return false
}

/**
 * 通用「手动复制」弹窗：复制真做不到的时候，把内容摊进一个可全选的输入框。
 * 关键是**不撒谎**——以前复制失败还是提示「已复制」，用户到别处一粘才发现不对。
 */
function showCopyBox({ title = '手动复制', hint = '剪贴板被浏览器拦住了，下面这段已经全选，按 Ctrl/⌘ + C 复制。', text = '', mono = true } = {}) {
  const old = document.getElementById('copy-box')
  if (old) old.remove()
  const wrap = document.createElement('div')
  wrap.id = 'copy-box'
  wrap.className = 'modal'
  wrap.innerHTML = `
    <div class="modal-backdrop" data-act="close-copy-box"></div>
    <div class="modal-panel" style="max-width:640px">
      <div class="modal-head">
        <b>${esc(t(title))}</b>
        <button class="ghost" data-act="close-copy-box">${t('关闭')}</button>
      </div>
      <div class="modal-body">
        <p class="hint" style="margin:0 0 8px">${esc(t(hint))}</p>
        <textarea class="copy-box-text" readonly rows="3"${mono ? ' style="font-family:var(--mono,monospace)"' : ''}></textarea>
      </div>
    </div>`
  const area = wrap.querySelector('.copy-box-text')
  area.value = text
  document.body.appendChild(wrap)
  wrap.addEventListener('click', (event) => {
    if (event.target.closest('[data-act="close-copy-box"]')) wrap.remove()
  })
  area.focus()
  area.select()
}

/**
 * 复制 + 反馈：成功给一句 toast，失败就弹手动复制框（不要静默）。
 * 返回是否真的复制进了剪贴板。
 */
async function copyWithFeedback(text, okMessage, boxTitle = '手动复制') {
  if (await copyText(text)) {
    toast(okMessage)
    return true
  }
  showCopyBox({ title: boxTitle, text: String(text ?? '') })
  return false
}

/** 账号登录的硬超时：站点挂住时按钮不能永远转圈，45 秒就放弃并说明原因 */
const LOGIN_REQUEST_TIMEOUT_MS = 45000
/** 后台浏览器登录：真实 Chrome 要起来 + 等 Turnstile 出 token（实测 13.7s 起），给足 2 分钟 */
const BROWSER_LOGIN_TIMEOUT_MS = 120000

/**
 * options.timeoutMs：给这一条请求加硬超时（AbortController）。
 * 不传就是老行为（无限等）——只有确实可能挂住的调用才传，别给轮询加。
 */
async function api(method, path, body, extraHeaders = null, options = null) {
  const timeoutMs = Number(options?.timeoutMs) || 0
  const controller = timeoutMs > 0 ? new AbortController() : null
  let timer = null
  let timedOut = false
  if (controller) {
    timer = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, timeoutMs)
  }
  try {
    const res = await fetch(path, {
      method,
      headers: { ...(body ? { 'Content-Type': 'application/json' } : {}), ...(extraHeaders || {}) },
      body: body ? JSON.stringify(body) : undefined,
      signal: controller ? controller.signal : undefined,
    })
    const data = await res.json().catch(() => ({}))
    if (!res.ok) {
      const error = new Error(withProxyHint(data.error || `请求失败（${res.status}）`))
      // 把响应体挂上去：调用方要判断 needConfirm 之类的结构化错误
      error.status = res.status
      error.data = data
      throw error
    }
    return data
  } catch (error) {
    if (timedOut || (error && error.name === 'AbortError')) {
      const timeoutError = new Error(`请求超过 ${Math.round(timeoutMs / 1000)} 秒没有响应，已取消`)
      timeoutError.timeout = timedOut
      timeoutError.aborted = true
      throw timeoutError
    }
    throw error
  } finally {
    if (timer) clearTimeout(timer)
  }
}

function providerName(id) {
  return state?.providers.find((p) => p.id === id)?.name || '未知站'
}

/** 供给 → 「站点 · 模型」：诊断页漂移卡和自动路由旁边的徽章共用，别各写一份 */
function offerDisplayLabel(offerId) {
  const offer = (state?.offers || []).find((x) => x.id === offerId)
  if (!offer) return offerId || '—'
  return `${providerName(offer.providerId)} · ${offer.modelKey || offer.upstreamName || '?'}`
}

/** 名字 → 模型身份键（后端给的表：同一模型的多种写法落到同一个键） */
function identityOf(name) {
  const raw = String(name || '').trim().toLowerCase()
  if (!raw) return ''
  return state?.modelIdentity?.[raw] || raw
}

/** 身份键 → 给人看的名字；单条模型没有合并组时就是它自己 */
function displayModel(idOrName) {
  const id = identityOf(idOrName)
  return state?.modelDisplay?.[id] || id || idOrName
}

/**
 * 把一组「模型名」按身份键合并：返回 [{ id, display, names: [...], count }]。
 * 用量、基准价这些页面本来是一行一个名字，合并后必须落到同一行，
 * 否则同一个模型在这里还是两条，和比价页对不上。
 */
function groupByModelIdentity(entries) {
  const groups = new Map()
  for (const entry of entries || []) {
    const id = identityOf(entry.name)
    if (!groups.has(id)) groups.set(id, { id, display: displayModel(id), names: [], rows: [] })
    const group = groups.get(id)
    group.names.push(entry.name)
    group.rows.push(entry)
  }
  return [...groups.values()]
}

// ------------------------------------------------------------------ 渲染

// --------------------------------------------------------------- 通知中心

const NOTIFY_STORE_KEY = 'manageapi.readNotifs'

function loadReadIds() {
  try {
    const raw = JSON.parse(localStorage.getItem(NOTIFY_STORE_KEY) || '[]')
    return new Set(Array.isArray(raw) ? raw : [])
  } catch {
    return new Set()
  }
}

function saveReadIds(ids) {
  try {
    localStorage.setItem(NOTIFY_STORE_KEY, JSON.stringify([...ids].slice(-300)))
  } catch {
    /* localStorage 满了就算了 */
  }
}

/**
 * 通知全部从当前状态派生，不额外存库。
 * 这样通知永远和数据一致，不会出现「已读的旧消息还挂着」。
 */
function buildNotifications() {
  const list = []
  const scores = state.scores || {}

  // 余额偏低（余额挂在站点上，一个站一条）。
  // 阈值与监控告警同一份（settings.balanceWarnUsd，单位是站内额度；0 = 关闭提醒），
  // 余额也是站内额度，同单位直接比——按币种乘汇率那套已去掉（1.5 会变成 10.03）
  for (const p of state.providers || []) {
    if (typeof p.quotaRemaining !== 'number') continue
    const currency = p.currency || 'CNY'
    const rawUsd = Number(state.settings?.balanceWarnUsd ?? state.settings?.balanceWarnCny)
    const warnUsd = Number.isFinite(rawUsd) && rawUsd >= 0 ? rawUsd : 10
    if (warnUsd === 0) continue
    // 站内额度 × 站点单价 = 真实人民币，再和 ¥阈值 比
    const realCny = p.quotaRemaining * siteUnitCny(p)
    if (realCny > warnUsd) continue
    list.push({
      id: `quota:${p.id}:${p.quotaRemaining}`,
      level: p.quotaRemaining <= 0 ? 'danger' : 'warn',
      title: t('{name} 余额偏低', { name: p.name }),
      // 金额用真实人民币（站内额度 × 站点单价），币种就是 ¥
      desc: t('剩余 {amount} {currency}，该充值了', { amount: Math.round(realCny * 100) / 100, currency: 'CNY' }),
    })
  }

  // 令牌到期（只在 72 小时内出）：能自动续的只是提醒，不能自动续的升为紧急并写明必须重登。
  // 派生式：续期成功后后端把 tokenDeadline 变回 ok，这条通知自己就消失了，不需要「已读」。
  for (const p of state.providers || []) {
    const deadline = p.tokenDeadline
    if (!deadline || !deadline.expiresAt) continue
    if (deadline.level !== 'warn' && deadline.level !== 'urgent') continue
    // 完全自动（无人值守）的站不打扰：另外三档才提醒
    if (longTermTier(p) === 'silent') continue
    const at = fmtDateTime(deadline.expiresAt)
    list.push({
      id: `token:${p.id}:${deadline.level}`,
      level: deadline.level === 'urgent' ? 'danger' : 'warn',
      title: longTermTier(p) === 'manual'
        ? t('{name} 需手动续期：访问令牌即将到期', { name: p.name })
        : deadline.autoRenewable
        ? t('{name} 的访问令牌即将到期（会自动续期）', { name: p.name })
        : t('{name} 的访问令牌即将到期，且无法自动续期', { name: p.name }),
      desc: [
        deadline.autoRenewable
          ? t('{at} 到期，系统会自动续期，无需处理', { at })
          : (p.autoLogin && p.autoLogin.captchaBlocked)
            ? t('此站自动登录会被验证码拦：请在 Chrome 登录该站，{at} 前完成一次即可静默同步', { at })
            : t('必须在 {at} 前到 Chrome 重新登录该站，或填写账号密码后由系统自动登录', { at }),
        // 为什么不能全自动：一句话根因（半自动/需手动才有）
        longTermRootCauseText(p) ? t('根因：{why}', { why: longTermRootCauseText(p) }) : '',
      ].filter(Boolean).join(' '),
    })
  }

  // 站点异常（按站聚合，避免刷屏）
  const health = new Map()
  for (const [offerId, score] of Object.entries(scores)) {
    if (!['degraded', 'unstable', 'stale'].includes(score.status)) continue
    const offer = state.offers.find((o) => o.id === offerId)
    if (!offer) continue
    const entry = health.get(offer.providerId) || { count: 0, severe: false, reasons: new Set() }
    entry.count += 1
    if (score.status === 'unstable') entry.severe = true
    if (score.status === 'degraded') entry.reasons.add(t('结果可疑'))
    if (score.status === 'stale') entry.reasons.add(t('评分过期'))
    health.set(offer.providerId, entry)
  }
  for (const [providerId, entry] of health) {
    const provider = state.providers.find((p) => p.id === providerId)
    list.push({
      id: `health:${providerId}:${[...entry.reasons].join(',')}`,
      level: entry.severe ? 'danger' : 'warn',
      title: t('{name} {state}', {
        name: provider?.name || t('站点'),
        state: entry.severe ? t('不稳定') : t('需要关注'),
      }),
      desc: t('{n} 个模型 · {reasons}', { n: entry.count, reasons: [...entry.reasons].join(' · ') }),
    })
  }

  // 最近的路由事件：自动切换 / 全部失败
  for (const r of (state.routing || []).slice(0, 12)) {
    if (r.outcome === 'failed') {
      list.push({
        id: `fail:${r.id}`,
        level: 'danger',
        title: t('请求全部失败'),
        desc: t('{model}：所有候选站都不可用', { model: r.model }),
      })
    } else if (r.attempts > 1) {
      list.push({
        id: `switch:${r.id}`,
        level: 'info',
        title: t('自动切换了站点'),
        desc: t('{model}：首选失败，第 {n} 次成功（{provider}）', {
          model: r.model,
          n: r.attempts,
          provider: r.chosenProviderName || '—',
        }),
      })
    }
  }

  const order = { danger: 0, warn: 1, info: 2 }
  return list.sort((a, b) => (order[a.level] ?? 3) - (order[b.level] ?? 3))
}

// 面板当前页签：'notif' = 通知，'alerts' = 告警。告警详情也在这个面板里看，
// 不再单独占页面一屏——之前告警只活在监控页第三屏，用户根本不知道它存在
let notifyTab = 'notif'

function unreadAlertCount() {
  return (monitorData?.alerts || []).filter((a) => !a.readAt).length
}

function markNotifsRead() {
  const ids = loadReadIds()
  for (const n of buildNotifications()) ids.add(n.id)
  saveReadIds(ids)
  renderNotifications()
}

// 告警「全部已读」：读状态存在服务端 db，标记后顺带拿回最新 monitor 视图
async function markAlertsReadRemote() {
  try {
    monitorData = await api('POST', '/api/monitor/alerts/read', {})
  } catch {
    /* 标不上就留着，下次再标 */
  }
  renderNotifications()
}

function paintNotifyTabs(unreadNotif, unreadAlerts) {
  for (const tab of document.querySelectorAll('.notify-tab')) {
    tab.classList.toggle('is-on', tab.dataset.notifyTab === notifyTab)
  }
  const notifCount = $('#notif-tab-count')
  if (notifCount) {
    notifCount.hidden = unreadNotif === 0
    notifCount.textContent = unreadNotif > 99 ? '99+' : String(unreadNotif)
  }
  const alertCount = $('#alert-tab-count')
  if (alertCount) {
    alertCount.hidden = unreadAlerts === 0
    alertCount.textContent = unreadAlerts > 99 ? '99+' : String(unreadAlerts)
  }
}

function renderNotifications() {
  const list = buildNotifications()
  const readIds = loadReadIds()
  const unreadNotif = list.filter((n) => !readIds.has(n.id))
  const unreadAlerts = unreadAlertCount()

  const dot = $('#notify-dot')
  if (dot) dot.hidden = unreadNotif.length === 0

  // 图标跟着未读种类变：有未读告警 → 告警标志；看过（标已读）后回到铃铛。
  // 通知未读照旧走红点，两套不互斥
  const btn = $('#notify-btn')
  if (btn) {
    btn.classList.toggle('is-alert', unreadAlerts > 0)
    const n = unreadNotif.length + unreadAlerts
    btn.title = n ? t('{n} 条未读', { n }) : t('通知')
  }

  paintNotifyTabs(unreadNotif.length, unreadAlerts)

  const container = $('#notify-list')
  if (!container) return
  if (notifyTab === 'alerts') {
    renderAlertsInPanel(container, monitorData?.alerts || [])
    return
  }
  if (list.length === 0) {
    container.innerHTML = '<div class="notify-empty">暂时没有通知</div>'
    translateDom(container)
    return
  }
  container.innerHTML = list
    .map(
      (n) => `
      <div class="notify-item ${n.level} ${readIds.has(n.id) ? 'read' : ''}">
        <span class="notify-bar"></span>
        <span class="notify-text"><b>${esc(n.title)}</b><span>${esc(n.desc)}</span></span>
      </div>`,
    )
    .join('')
  translateDom(container)
}

function renderAlertsInPanel(container, alerts) {
  if (!alerts.length) {
    container.innerHTML =
      '<div class="notify-empty">还没有告警。余额低于阈值、倍率变化、同步失败都会记在这里。</div>'
    translateDom(container)
    return
  }
  container.innerHTML = alerts
    .map(
      (a) => `
      <div class="notify-item ${a.level === 'danger' ? 'danger' : a.level === 'warn' ? 'warn' : 'info'} ${a.readAt ? 'read' : ''}">
        <span class="notify-bar"></span>
        <span class="notify-text"><b>${esc(a.title)}</b>${a.detail ? `<span>${esc(a.detail)}</span>` : ''}<span class="notify-meta">${esc(a.providerName || '')} · ${agoText(a.at)}</span></span>
      </div>`,
    )
    .join('')
  translateDom(container)
}

/**
 * 打开通知面板：告警数据在 monitor 视图里，没拉过就现拉（接口只读缓存，很轻）。
 * 默认落在有未读的那栏——图标都变成告警了，点进来就该直接看到告警。
 * 看哪栏就把哪栏标成已读，图标随之变回。
 */
async function openNotifyPanel() {
  if (!monitorData && !monitorLoading) {
    try {
      await loadMonitor()
    } catch {
      /* 拉不到也先把通知栏亮出来 */
    }
  }
  const hasUnreadAlerts = unreadAlertCount() > 0
  const hasUnreadNotifs = buildNotifications().some((n) => !loadReadIds().has(n.id))
  notifyTab = hasUnreadAlerts && !hasUnreadNotifs ? 'alerts' : 'notif'
  renderNotifications()
  if (notifyTab === 'notif') markNotifsRead()
  else void markAlertsReadRemote()
}

/**
 * 打开使用说明弹窗。
 * 内容从隐藏的 #view-help 页面复制过来——一份内容两处用，不用维护两份。
 * 说明有中英两份静态块（data-lang-block），按当前语言挑一份复制。
 */
function openHelpModal() {
  const source =
    document.querySelector(`#view-help .doc[data-lang-block="${getLang()}"]`) ||
    document.querySelector('#view-help .doc')
  const content = $('#help-content')
  const toc = $('#help-toc')
  if (!source || !content || !toc) return

  content.innerHTML = `<div class="doc">${source.innerHTML}</div>`

  const headings = [...content.querySelectorAll('h3, h4')]
  headings.forEach((h, i) => {
    h.id = `help-h-${i}`
  })

  toc.innerHTML = headings
    .map((h, i) => {
      const level = h.tagName === 'H3' ? 'lvl1' : 'lvl2'
      return `<button class="toc-item ${level}" data-target="help-h-${i}">${esc(h.textContent)}</button>`
    })
    .join('')

  content.scrollTop = 0
  toc.scrollTop = 0
  const modal = $('#help-modal')
  if (modal) modal.hidden = false
}

// --------------------------------------------------------------- 诊断系统
// v1：把错误指纹账本 + 供给表现时间序列摊开给人看；归因规则/异常判定后续逐步加。
// 数据源 /api/diagnosis/ledger，与决策日志同源，跟着真实流量自动长。

/** 诊断页当前展开的调试面板：'none'（默认收起）| 'book'（错误账本）| 'stats'（供给表现） */
let diagnosisPane = 'none'

let diagnosisData = null
/** 长期评价数据（站点/模型/分组三维聚合，按需拉取） */
let longTermData = null
/** 长期评价当前维度：'byProvider' | 'byModel' | 'byGroup' */
let longTermDim = 'byProvider'
let diagnosisHours = 48
/** 诊断引擎输出：{ findings, summary } */
let diagnosisFindings = null
/** 一键体检：正在跑 / 最近一次报告 */
let checkupRunning = false
let checkupReport = null
/** 故障处理状态（/api/faults）：截流/上报计数与最近事件 */
let faultData = null

/**
 * 故障处理卡：告诉用户「出错时系统替你挡了多少」——这是自动路由体验的底牌，
 * 不展示的话用户只会觉得「今天挺顺」，不知道背后发生了什么。
 */
function faultHtml() {
  if (!faultData) {
    return `<div class="card"><div class="notice calm"><span class="name">加载中…</span></div></div>`
  }
  const { stats = {}, config = {}, tokenReady, autoRouteTokenPresent, events = [] } = faultData
  const KIND_LABEL = {
    'stream-broken': '站方断流',
    // 客户端自己走的：标签就要直说是「客户端断开」，不能混在「断流」里
    'client-aborted': '客户端断开',
    'all-candidates-failed': '全部失败',
    'truncated-output': '输出截断',
    'degraded-quality': '降智',
    'thinking-stolen': '偷思考',
    slow: '变慢',
    degraded: '降质',
    // 我方缺陷：这单在网关内部就失败了，一个字节都没发到站点。
    // 单独一类，绝不能被显示成「全部失败」（那会把用户推去换站/充值）
    'local-defect': '网关自身缺陷',
    'connectivity-test': '连通性测试',
  }
  const STATUS_LABEL = {
    sent: ['已上报', 'warn'],
    absorbed: ['已截流', 'ok'],
    // 「不予处理」= 系统看懂了，但这件事不该处理（典型：客户端自己断开的）
    ignored: ['不予处理', 'ok'],
    // 我方缺陷：不是「已截流」——截流是善意的，这个是要修代码的，必须显眼
    local: ['我方缺陷', 'danger'],
    skipped: ['未上报', 'ok'],
    failed: ['上报失败', 'danger'],
  }
  const rows = events
    .slice(0, 12)
    .map(
      (e) => `
      <tr>
        <td class="mono">${esc(String(e.at).slice(5, 19).replace('T', ' '))}</td>
        <td><span class="badge ${(STATUS_LABEL[e.status] || ['异常', 'danger'])[1]}">${
          (STATUS_LABEL[e.status] || ['异常'])[0]
        }${e.hits > 1 ? ` ×${e.hits}` : ''}</span></td>
        <td>${esc(KIND_LABEL[e.kind] || e.kind || '—')}</td>
        <td class="desc" style="max-width:360px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(e.detail || e.message || e.error || '')}">${esc(e.detail || e.message || e.error || '—')}</td>
      </tr>`,
    )
    .join('')

  // 上报通道自检：自动路由那边没生成令牌、或开关关着，都会让故障永远报不上去
  const channelOk = config.enabled && tokenReady
  return `
    <div class="card">
      <div class="card-head">
        <h3>故障处理</h3>
        <span class="meta">出错时先把错误截流，再判断该不该叫自动路由换人</span>
      </div>
      <div class="stats" style="margin:12px 0 4px">
        <div class="stat">
          <div class="stat-main"><div class="k">已截流</div><div class="v">${stats.absorbed || 0}</div></div>
          <div class="stat-icon tint-accent">${icon('swap')}</div>
        </div>
        <div class="stat">
          <div class="stat-main"><div class="k">不予处理</div><div class="v">${stats.ignored || 0}</div></div>
          <div class="stat-icon tint-muted">${icon('eye-off')}</div>
        </div>
        <div class="stat">
          <div class="stat-main"><div class="k">我方缺陷</div><div class="v">${stats.local || 0}</div></div>
          <div class="stat-icon ${stats.local ? 'tint-warn' : 'tint-muted'}">${icon('alert')}</div>
        </div>
        <div class="stat">
          <div class="stat-main"><div class="k">已上报</div><div class="v">${stats.sent || 0}</div></div>
          <div class="stat-icon ${stats.sent ? 'tint-warn' : 'tint-muted'}">${icon('alert')}</div>
        </div>
        <div class="stat">
          <div class="stat-main"><div class="k">上报失败</div><div class="v">${stats.failed || 0}</div></div>
          <div class="stat-icon ${stats.failed ? 'tint-warn' : 'tint-muted'}">${icon('alert')}</div>
        </div>
        <div class="stat">
          <div class="stat-main"><div class="k">上报通道</div><div class="v" style="font-size:15px">${channelOk ? '畅通' : '未就绪'}</div></div>
          <div class="stat-icon ${channelOk ? 'tint-muted' : 'tint-warn'}">${icon('external')}</div>
        </div>
      </div>
      <p class="hint" style="margin:8px 0 12px">
        用户完全无感的失败（换站后成功）只记一笔、<b>不打扰自动路由</b>——否则它会为了无关痛痒的小问题在健康供给之间反复折腾。
        只有「真的没拿到东西」或「反复降质」才上报，让它做故障转移。
        <br /><b>「不予处理」</b>是客户端自己把连接关了（手动中断 / 客户端到点取消），不是站的错——不报故障，也不建议你去动站点。
        <br /><b>「我方缺陷」</b>是请求在网关内部就失败了、一个字节都没发到站点（网关 bug / 本机网络不通）。它同样不报故障转移——
        罚站解决不了代码问题，但也不许静默吞掉，否则你只能对着 502 反复试错。这类要修的是网关自己。
        ${!autoRouteTokenPresent ? '<br /><b>提示：</b>自动路由还没生成上报令牌，故障现在报不上去。' : ''}
      </p>
      <div style="display:flex;gap:8px;align-items:center;flex-wrap:wrap">
        <button class="ghost tiny" data-act="fault-test">测试上报通道</button>
        <span class="desc">${esc(config.url || '')} · 开关${config.enabled ? '已开' : '已关'}</span>
      </div>
      ${
        events.length
          ? `<table class="table" style="margin-top:12px">
              <thead><tr><th>时间</th><th>处置</th><th>类型</th><th>说明</th></tr></thead>
              <tbody>${rows}</tbody>
            </table>`
          : '<p class="hint">还没有故障记录——一切正常。</p>'
      }
    </div>`
}

async function loadFaults() {
  try {
    faultData = await api('GET', '/api/faults')
  } catch {
    faultData = null
  }
}
/** 诊断结论里「被折叠的派生症状」哪几条已展开（key = `rel:<findingId>`） */
const expandedFindings = new Set()

function checkupHtml() {
  if (checkupRunning) {
    return `<div class="card"><div class="notice calm"><span class="name">正在体检…</span><span class="grow"></span><span class="desc">对每条供给跑探针 + 拉模型列表 + 读余额，大约 30 秒</span></div></div>`
  }
  const r = checkupReport
  if (!r) return ''
  const VERDICT_CLASS = { ok: 'calm', warn: 'warn', bad: 'danger' }
  const rows = (r.rows || [])
    .map(
      (x) => `
      <tr>
        <td><span class="badge ${VERDICT_CLASS[x.verdict] === 'calm' ? 'ok' : VERDICT_CLASS[x.verdict]}">${esc(x.verdictLabel || x.verdict)}</span></td>
        <td style="max-width:200px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(x.label)}">${esc(x.label)}</td>
        <td class="mono">${x.ttftMs ? `${(x.ttftMs / 1000).toFixed(1)}s` : '—'}</td>
        <td class="desc" style="max-width:420px">${esc((x.reasons || []).join('；') || x.speedNote || '—')}</td>
      </tr>`,
    )
    .join('')
  return `
    <div class="card">
      <div class="card-head">
        <h3>体检报告${r.modelKey ? ` · ${esc(r.modelKey)}` : ''}</h3>
        <span class="meta">${esc(String(r.at).slice(5, 19).replace('T', ' '))} UTC · 正常 ${r.summary.ok} / 隐患 ${r.summary.warn} / 不可用 ${r.summary.bad}</span>
      </div>
      <table class="table">
        <thead><tr><th>结论</th><th>供给</th><th>首字</th><th>依据</th></tr></thead>
        <tbody>${rows || '<tr><td colspan="4" class="desc">没有可体检的供给</td></tr>'}</tbody>
      </table>
      ${r.findings && r.findings.length ? `<div class="notice-list" style="margin-top:12px">${r.findings.map((f) => `<div class="notice ${f.severity === 'danger' ? 'danger' : 'warn'} has-detail"><span class="name">${esc(f.title)}</span><span class="grow"></span><span class="desc">${esc(f.detail || '')}</span><div class="desc" style="flex-basis:100%;margin-top:4px">→ ${esc(f.action || '')}</div></div>`).join('')}</div>` : ''}
    </div>`
}

const DIAG_KIND_LABEL = {
  quota: '余额不足',
  budget: '单次请求超限',
  'rate-limit': '上游账号冷却中',
  'model-missing': '该分组没有这个模型',
  'protocol-unsupported': '不支持该协议',
  outage: '未归类故障',
  slow: '慢速/超时',
  // 我方缺陷：和上面六类并列，但它不该被当成站点的病——徽章用 danger 标出来
  local: '网关自身缺陷',
}

async function loadDiagnosis() {
  try {
    const [ledger, findings, faults, longTerm] = await Promise.all([
      api('GET', `/api/diagnosis/ledger?hours=${diagnosisHours}`),
      api('GET', '/api/diagnosis'),
      api('GET', '/api/faults'),
      // 长期评价：聚合 30 天小时桶，失败只让这张卡空着，不影响诊断主结论
      api('GET', '/api/diagnosis/longterm').catch(() => null),
    ])
    diagnosisData = ledger
    diagnosisFindings = findings
    faultData = faults
    longTermData = longTerm
  } catch {
    diagnosisData = null
    diagnosisFindings = null
  }
  renderDiagnosis()
  // renderDiagnosis 会重写整页 innerHTML（含守卫插槽），所以要把守卫重画一遍
  renderDiagnostics()
  translateDom($('#view-diagnosis') || document.body)
}

function diagKindBadge(kind) {
  const label = DIAG_KIND_LABEL[kind] || kind || '未知'
  const cls =
    kind === 'outage' || kind === 'local'
      ? 'danger'
      : kind === 'quota' || kind === 'rate-limit'
        ? 'warn'
        : 'info'
  return `<span class="badge ${cls}">${esc(label)}</span>`
}

/**
 * 漂移监视卡（诊断页）：真实速度漂移的现况 + 参数 + 算法说明。
 *
 * 为什么放这儿：这一页是「系统怎么判断、现在判断成什么样」的总台账，
 * 漂移监视是自动路由的眼睛，它的阈值、冷却、试跑窗必须和它的读数放在一起，
 * 否则用户只能看到结论看不到旋钮。
 */
function driftMonitorCard() {
  const snap = state.drift
  const st = state.settings || {}
  const enabled = st.driftEnabled !== false
  const threshold = Number(st.driftThresholdPct) || 30
  const cooldown = Number(st.driftCooldownMinutes) || 10
  const trial = Number(st.driftTrialSamples) || 10
  const autoOn = Boolean(state.autoRoute?.enabled)
  const scan = Array.isArray(snap?.scan) ? snap.scan : []
  const e = snap?.evaluation
  // 漂移幅度一律说人话：正 = 比基线慢（变差），负 = 比基线快（变好）。
  // 只写「+11%」会被读成「加了 11 分 / 变好了」，所以带上「慢/快」并上色。
  // 0.5% 以内算持平，免得 ±0% 这种噪声进视线。
  const driftWord = (v) => {
    if (!Number.isFinite(v)) return { text: '—', cls: '' }
    const r = Math.round(v * 100)
    if (r === 0) return { text: '持平', cls: 'flat' }
    return r > 0 ? { text: `慢 ${r}%`, cls: 'slower' } : { text: `快 ${-r}%`, cls: 'faster' }
  }
  const driftVal = (v) => {
    const w = driftWord(v)
    return `<span class="drift-val ${w.cls}">${w.text}</span>`
  }
  // 兼容原来的纯文本用法（title/徽章里不带 HTML）
  const pct = (v) => driftWord(v).text
  const ms = (v) => (Number.isFinite(v) ? `${(v / 1000).toFixed(1)}s` : '—')
  const tps = (v) => (Number.isFinite(v) ? `${Math.round(v * 1000)} tok/s` : '—')
  // 现值只用最近 10 分钟的真实请求。没流量时现值与两个分项必然空，
  // 但这不是「没数据」——两档基线照样在账上，所以把基线绝对值直接摆在分项格里
  const sampleNote = (row) => {
    if (!row) return ''
    if (row.samples > 0) return `近 10 分钟 ${row.samples} 单`
    if (Number.isFinite(row.lastSampleAt)) {
      const minAgo = Math.max(1, Math.round((Date.now() - row.lastSampleAt) / 60000))
      return `最近一单 ${minAgo} 分钟前`
    }
    return '这十分钟没有请求'
  }
  // 分项格：有判定漂移→ +12%（基线 5.7s）；没有判定但有一小时内参考→ 带上参考值；
  // 都没有→只摆基线绝对值。注意这些函数的参数必须是**数**，
  // 早在这里传了格式化好的 "5.7s"，Number.isFinite 永远 false，
  // 结果两项永远显示横线（首字/吐字分项「怎么不算」就是这个 bug）。
  const partValue = (row, drift, refDrift, baseValue, fmt) => {
    if (!row) return '—'
    const baseText = Number.isFinite(baseValue) ? fmt(baseValue) : null
    if (Number.isFinite(drift)) return `${driftVal(drift)}${baseText ? `<small>基线 ${baseText}</small>` : ''}`
    if (Number.isFinite(refDrift)) return `${driftVal(refDrift)}<small>近 1h 参考</small>`
    return baseText ? `<span class="drift-val flat">暂无对比</span><small>基线 ${baseText}</small>` : '—'
  }
  // 现值：快窗口优先；空着时用最近一小时顶上（只展示，不参与判定），
  // 总比摆个横线让人以为「系统没在工作」强
  const currentValue = (row) => {
    if (!row) return '—'
    if (Number.isFinite(row.current)) return ms(row.current)
    if (Number.isFinite(row.recent?.avgLatencyMs)) return `${ms(row.recent.avgLatencyMs)}<small>最近一小时 ${row.recent.samples} 单</small>`
    return '—'
  }
  // 「现值较常量」同理：现值缺失时用最近一小时算，标清是参考，别留一列横线
  const constantDiff = (row) => {
    if (!row) return '—'
    if (Number.isFinite(row.driftVsConstant)) return driftVal(row.driftVsConstant)
    if (
      Number.isFinite(row.recent?.avgLatencyMs) &&
      Number.isFinite(row.constant) &&
      row.constant > 0
    ) {
      return `${driftVal((row.recent.avgLatencyMs - row.constant) / row.constant)}<small>近 1h 参考</small>`
    }
    return '—'
  }
  const currentNote = (row) => {
    if (!row) return ''
    if (Number.isFinite(row.current)) return ''
    if (Number.isFinite(row.recent?.avgLatencyMs)) return ''
    return sampleNote(row)
  }
  // 常量基线是「日常攒出来的平时速度」：攒够 3 天才是中位数，不够就老实标出来
  const constantNote = (row) =>
    !row || !Number.isFinite(row.constant)
      ? '还没攒够'
      : row.constantSource === 'days'
        ? `${row.constantDays} 天中位`
        : `仅 ${Math.max(row.constantDays || 0, 1)} 天均值`
  const verdictText = (row) =>
    !row
      ? '—'
      : row.verdict === 'drifted'
        ? `漂移：比基线${pct(row.drift)}`
        : row.verdict === 'ok'
          ? `正常：比基线${pct(row.drift)}`
          : `样本不足 ${row.samples}/5`
  const verdictBadge =
    !e
      ? '<span class="badge">未判定</span>'
      : e.verdict === 'drifted'
        ? `<span class="badge warn">漂移：比基线${pct(e.drift)}</span>`
        : e.verdict === 'ok'
          ? `<span class="badge ok">正常：比基线${pct(e.drift)}</span>`
          : `<span class="badge">样本不足 ${e.samples}/5</span>`
  const demoted = Array.isArray(snap?.demoted) ? snap.demoted : []
  // 服务端扫描时会顺带算好标签（不在役/被忽略的供给前端查不到名字）
  const labelById = new Map((scan || []).filter((r) => r.label).map((r) => [r.offerId, r.label]))
  const offerName = (id) => labelById.get(id) || offerDisplayLabel(id)
  const lastSwitch = snap?.lastSwitch
  const trialInfo = snap?.trial
    ? `<span class="desc">试跑中：${esc(offerName(snap.trial.offerId))}（已 ${snap.trial.samples} 单，攒满 ${trial} 单或 5 分钟后才判它）</span>`
    : ''
  // 多条供给同时在监视时列个表：不开自动路由就是靠这张表看「哪条线最近不对劲」
  const rows =
    scan.length > 1
      ? `<table class="table" style="margin:2px 0 10px">
          <thead><tr><th>监视的供给</th><th>现值</th><th>6 小时基线</th><th>常量基线</th><th>现值较常量</th><th>判定</th></tr></thead>
          <tbody>${scan
            .map(
              (row) => `<tr>
              <td>${esc(offerName(row.offerId))}</td>
              <td>${currentValue(row)} <span class="desc">${esc(currentNote(row))}</span></td>
              <td>${ms(row.baseline)}</td>
              <td>${ms(row.constant)} <span class="desc">${esc(constantNote(row))}</span></td>
              <td>${constantDiff(row)}</td>
              <td>${esc(verdictText(row))}</td>
            </tr>`,
            )
            .join('')}</tbody>
        </table>`
      : ''
  return `
    <div class="card">
      <div class="card-head">
        <h3>漂移监视${enabled ? '' : '（已关闭）'}</h3>
        <span class="meta">真实流量算分 · 每分钟判一次 · ${verdictBadge}</span>
      </div>
      <div style="display:flex;gap:18px;flex-wrap:wrap;margin-bottom:10px">
        <div class="stat" style="flex:1;min-width:150px">
          <div class="stat-main"><div class="k">现值总耗时</div><div class="v">${currentValue(e)}<small>${esc(currentNote(e))}</small></div></div>
        </div>
        <div class="stat" style="flex:1;min-width:150px">
          <div class="stat-main"><div class="k">6 小时基线</div><div class="v">${e ? ms(e.baseline) : '—'}</div></div>
        </div>
        <div class="stat" style="flex:1;min-width:150px">
          <div class="stat-main"><div class="k">常量基线</div><div class="v">${e ? ms(e.constant) : '—'}<small>${e ? constantNote(e) : ''}</small></div></div>
        </div>
        <div class="stat" style="flex:1;min-width:150px">
          <div class="stat-main"><div class="k">首字分项</div><div class="v">${partValue(e, e?.ttftDrift, e?.reference?.ttftDrift, e?.baselineTtftMs, ms)}</div></div>
        </div>
        <div class="stat" style="flex:1;min-width:150px">
          <div class="stat-main"><div class="k">吐字分项</div><div class="v">${partValue(e, e?.tpsDrift, e?.reference?.tpsDrift, e?.baselineTps, tps)}</div></div>
        </div>
      </div>
      <div class="desc" style="margin-bottom:8px">
        ${autoOn ? '在岗供给' : '监视对象'}：${e ? esc(offerName(e.offerId)) : '—'} · 样本 ${e?.samples ?? 0} 单（10 分钟窗口，至少 5 单才判）
        ${e && Number.isFinite(e.driftVsConstant) ? ` · 现值较常量 ${pct(e.driftVsConstant)}` : ''}
        ${demoted.length ? ` · 降级 ${demoted.length} 条：${esc(demoted.map(offerName).join('、'))}` : ''}
        ${lastSwitch ? ` · 最近转移：${esc(offerName(lastSwitch.fromOfferId))} → ${esc(offerName(lastSwitch.toOfferId))}（${pct(lastSwitch.drift)}）` : ''}
        ${trialInfo}
      </div>
      ${autoOn
        ? ''
        : `<div class="desc" style="margin-bottom:8px">自动路由没开：照样记账、照样算两档基线并判漂移，只是不做改派（换不换站由你自己定）。</div>`}
      ${e && e.samples === 0
        ? `<div class="desc" style="margin-bottom:8px">现值只看最近 10 分钟的真实请求（进程重启会清空这段窗口），所以流量一断那一格就是空的；这时写成「最近一小时」的那个数是账本里最新小时桶，只用来补位、不参与漂移判定。基线是历史账，随时都在。</div>`
        : ''}
      ${rows}
      <div style="display:flex;gap:14px;flex-wrap:wrap;align-items:center">
        <label class="field-inline">漂移检测
          <select data-drift="enabled">
            <option value="1" ${enabled ? 'selected' : ''}>开启</option>
            <option value="0" ${enabled ? '' : 'selected'}>关闭</option>
          </select>
        </label>
        <label class="field-inline">阈值
          <input type="number" min="5" max="90" step="5" value="${threshold}" data-drift="threshold" style="width:64px" /> %
        </label>
        <label class="field-inline">冷却
          <input type="number" min="1" max="120" step="1" value="${cooldown}" data-drift="cooldown" style="width:64px" /> 分钟
        </label>
        <label class="field-inline">试跑窗
          <input type="number" min="1" max="100" step="1" value="${trial}" data-drift="trial" style="width:64px" /> 单
        </label>
      </div>
      <details style="margin-top:10px">
        <summary class="desc" style="cursor:pointer">算法说明（怎么算的、为什么这么定）</summary>
        <div class="desc" style="margin-top:6px;line-height:1.7">
          ① <b>现值</b>：最近 10 分钟真实请求的平均总耗时（首字 + 吐字，网关实测），至少 5 单才下结论。<br />
          ② <b>基线两档</b>：<b>6 小时基线</b> = 最近 6 小时小时桶的加权均值（优先用历史桶，排除正在写入的当前桶，
          防止自己跟自己比；每天头一个小时没有历史桶时退回当前桶，只会低估漂移，不会误报）；
          <b>常量基线</b> = 最近 30 天按天求均值后取<b>中位数</b>（每天至少 10 单才算一天，至少 3 天才取中位；今天不参与），
          就是「这条线平时到底多快」。攒够前的天数不足时退回全窗口加权均值，并标「仅 N 天均值」。
          为什么两档都要：整段慢慢变慢时现值会跟着 6 小时基线一起长，那一档看不出问题；
          跟常量一比就知道「最近一直比平时慢」。<br />
          ③ <b>判定</b>：现值比基线慢出阈值（默认 30%）即为漂移。用总耗时而不是「成本 ÷ 耗时」——
          后者会把「吐字被抽慢但价格没变」判成「每秒更便宜 = 变好」，方向是反的。<br />
          ④ <b>动作</b>：把漂移的供给降级（本轮周期内不当「最优」），自动路由改派探针价速比最优的备选；
          冷却期内不重复转移，新现役要先过试跑窗。改派只在自动路由开着时发生。<br />
          ⑤ <b>逃生舱</b>：备选挨个试完仍不达标 → 踢一轮 Lite 探针刷新基础分，清空降级名单开新周期。<br />
          ⑥ <b>分项</b>：首字 / 吐字各自和 6 小时基线比，只用于定位是哪半边烂，不单独触发。
          最近 10 分钟不够 5 单（判不了）时，分项改成拿「最近一小时」跟基线比，标「近 1h 参考」——
          它不是判定结果，只是提前告诉你漏在哪半边。<br />
          ⑦ <b>跟自动路由无关</b>：样本是网关每单顺路记的，两档基线都是日常用出来的账，
          不开自动路由也照常累积、照常判漂移（只是不做改派）。
        </div>
      </details>
    </div>`
}

/**
 * 长期评价卡（诊断页）：站点 / 模型 / 分组三个维度的 30 天长期表现。
 *
 * 数据全部来自 offerStats 小时桶（网关每单顺路记的账），没有额外请求。
 * 这一卡就是作者要的「站内各个站、各个模型、各个分组的长期评价」的起点：
 * 现在给的是可核对的原始指标，后续要加综合评分时从这里取数即可。
 */
function longTermCard() {
  const data = longTermData
  if (!data) {
    return `
      <div class="card">
        <div class="card-head"><h3>长期评价</h3><span class="meta">正在加载…</span></div>
      </div>`
  }
  const dim = longTermDim
  const rows = data[dim] || []
  const tabs = [
    ['byProvider', '站点'],
    ['byModel', '模型'],
    ['byGroup', '分组'],
  ]
  const pct = (v) => (Number.isFinite(v) ? `${Math.round(v * 100)}%` : '—')
  const ms = (v) => (Number.isFinite(v) ? `${(v / 1000).toFixed(1)}s` : '—')
  const tps = (v) => (Number.isFinite(v) ? (v * 1000).toFixed(1) : '—')
  const body = rows.length
    ? rows
        .map(
          (r) => `
      <tr>
        <td style="max-width:240px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(r.label)}">${esc(r.label)}</td>
        <td class="mono">${r.requests}</td>
        <td class="mono">${pct(r.okRate)}</td>
        <td class="mono">${ms(r.avgTtftMs)}</td>
        <td class="mono">${ms(r.avgLatencyMs)}</td>
        <td class="mono">${tps(r.tps)}</td>
        <td class="mono" title="${t('缓存读 {cached} ÷ 计费输入 {billed}', {
          cached: formatTokens(r.cachedTokens || 0),
          billed: formatTokens(r.billedInputTokens || 0),
        })}">${hitCell(r.cacheHitPct)}</td>
        <td class="mono">¥${r.estCostCny.toFixed(2)}</td>
        <td class="mono">${r.errors}</td>
        <td class="mono">${r.hours}</td>
        <td class="desc mono">${esc(String(r.lastHour || '').slice(5, 13).replace('-', '/').replace('T', ' '))}</td>
      </tr>`,
        )
        .join('')
    : '<tr><td colspan="11" class="desc">还没有真实流量——用起来之后这里会自动积累（保留 30 天）</td></tr>'
  return `
    <div class="card">
      <div class="card-head">
        <h3>长期评价</h3>
        <span class="meta">近 30 天 · 按 ${tabs.find(([k]) => k === dim)?.[1] || '站点'} 聚合 · 来自真实流量的逐小时账本</span>
      </div>
      <div style="display:flex;gap:6px;margin-bottom:10px">
        ${tabs
          .map(
            ([key, label]) =>
              `<button class="ghost tiny" data-act="longterm-dim" data-dim="${key}" style="${dim === key ? 'background:var(--hover);border-radius:6px' : ''}">${label}</button>`,
          )
          .join('')}
      </div>
      <table class="table">
        <thead><tr><th>${tabs.find(([k]) => k === dim)?.[1] || '对象'}</th><th>请求</th><th>成功率</th><th>首字</th><th>总耗时</th><th>吐字/s</th><th title="${esc(t('缓存读 ÷ 计费输入（净值 + 缓存读 + 缓存写）'))}">${t('缓存命中')}</th><th>费用</th><th>错误</th><th>覆盖小时</th><th>最近</th></tr></thead>
        <tbody>${body}</tbody>
      </table>
      <div class="desc" style="margin-top:8px">成功率 = 成功 / 已提交请求（已剔除客户端主动断开）；缓存命中 = 缓存读 ÷（净值 + 缓存读 + 缓存写）；总耗时与首字是真实请求实测；费用按当前报价估算（诊断级口径，非对账）。</div>
    </div>`
}

function renderDiagnosis() {
  const view = $('#view-diagnosis')
  if (!view) return
  if (!diagnosisData) {
    view.innerHTML = `
      <div class="card"><div class="notice calm"><span class="name">正在加载…</span></div></div>`
    return
  }
  const { errorbook, offerStats, totals } = diagnosisData

  // offerId → 「站点 · 模型」，给时间序列表加人话列
  const offerLabel = new Map()
  for (const o of state.offers || []) {
    const p = (state.providers || []).find((x) => x.id === o.providerId)
    offerLabel.set(o.id, `${p ? p.name : '?'} · ${o.modelKey || o.upstreamName || '?'}`)
  }

  const fmtTps = (b) =>
    b.genTimeSum > 0 && b.genOutSum > 0 ? `${(b.genOutSum / (b.genTimeSum / 1000)).toFixed(1)}` : '—'
  const fmtTtft = (b) => (b.ttftCount ? `${Math.round(b.ttftSum / b.ttftCount / 100) / 10}s` : '—')
  const fmtCache = (b) =>
    b.inputTokens > 0 ? `${Math.round((b.cachedTokens / b.inputTokens) * 100)}%` : '—'
  const fmtCost = (b) => (b.estCostCount ? `¥${b.estCostSum.toFixed(3)}` : '—')
  const fmtHour = (h) => `${h.slice(5, 10).replace('-', '/')} ${h.slice(11, 13)}时`

  // ---- 调试面板（默认收起）：错误账本 / 供给表现，给以后做准备
  const paneBtn = (pane, label, count) => `
    <button class="ghost" data-act="diagnosis-pane" data-pane="${pane}" style="${diagnosisPane === pane ? 'color:var(--text);background:var(--hover);border-radius:6px;' : ''}">
      ${label}${count !== null ? ` <small class="desc">${count}</small>` : ''}
    </button>`

  const errRows = errorbook
    .map(
      (e) => `
      <tr title="${esc(e.sample || e.template)}">
        <td>${diagKindBadge(e.kind)}</td>
        <td class="mono">${e.code ? `HTTP ${e.code}` : '—'}</td>
        <td class="mono" style="max-width:380px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(e.template)}</td>
        <td class="mono">${e.count}</td>
        <td>${esc(Object.entries(e.providers).map(([p, c]) => `${p}×${c}`).join('、') || '—')}</td>
        <td class="mono">${esc(e.lastAt.slice(5, 19).replace('T', ' '))}</td>
      </tr>`,
    )
    .join('')

  const statRows = offerStats
    .slice(0, 60)
    .map((b) => {
      const label = offerLabel.get(b.offerId) || b.offerId
      const topErr = Object.entries(b.errors)
        .sort((a, c) => c[1] - a[1])
        .slice(0, 2)
        .map(([k, v]) => `${DIAG_KIND_LABEL[k.split('/')[0]] || k}×${v}`)
        .join('、')
      return `
      <tr>
        <td class="mono">${esc(fmtHour(b.hour))} <span class="desc">UTC</span></td>
        <td style="max-width:220px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="${esc(label)}">${esc(label)}</td>
        <td class="mono">${b.requests}</td>
        <td class="mono">${b.ok}</td>
        <td class="mono">${b.broken || ''}</td>
        <td class="mono">${b.failed || ''}</td>
        <td class="mono" title="客户端自己关的连接（手动中断 / 客户端超时），不算站的断流">${b.clientAborts || ''}</td>
        <td class="mono" title="网关自身缺陷/本机网络：一个字节都没发到站点，不进失败、不进可用率">${b.localDefects || ''}</td>
        <td class="mono">${fmtTtft(b)}</td>
        <td class="mono">${fmtTps(b)}</td>
        <td class="mono">${fmtCache(b)}</td>
        <td class="mono">${fmtCost(b)}</td>
        <td class="desc">${esc(topErr || '—')}</td>
      </tr>`
    })
    .join('')

  const bookPane = `
    <div class="card">
      <div class="card-head"><h3>错误指纹账本</h3><span class="meta">报错原文归一化后永久沉淀，不受决策日志滚动窗口影响</span></div>
      <table class="table">
        <thead><tr><th>归类</th><th>状态码</th><th>错误模板（悬停看原文）</th><th>次数</th><th>涉及站点</th><th>最近一次</th></tr></thead>
        <tbody>${errRows || '<tr><td colspan="6" class="desc">还没有失败记录——网关遇到报错会自动归一化沉淀，无需手动操作</td></tr>'}</tbody>
      </table>
    </div>`

  const statsPane = `
    <div class="card">
      <div class="card-head"><h3>供给表现</h3><span class="meta">近 ${diagnosisHours} 小时 · 按小时聚合 · UTC · 「客户端断开」「我方缺陷」都不计入断流/失败 · 估算费用为诊断级非对账口径</span></div>
      <table class="table">
        <thead><tr><th>小时</th><th>供给</th><th>请求</th><th>成功</th><th>断流</th><th>失败</th><th>客户端断开</th><th>我方缺陷</th><th>首字</th><th>吐字/s</th><th>缓存命中</th><th>估算费用</th><th>错误</th></tr></thead>
        <tbody>${statRows || '<tr><td colspan="13" class="desc">暂无流量</td></tr>'}</tbody>
      </table>
    </div>`

  // ---- 主卡：系统自动诊断的结论（core/fault/diagnosis.js 的规则输出，按严重度排序）
  const findings = diagnosisFindings?.findings || []
  const errFindings = findings.filter((f) => (f.category || 'error') === 'error')
  const anomalyFindings = findings.filter((f) => f.category === 'anomaly')
  // 真实流量漂移单独列一条：它跟自动路由无关（账是网关每单记的），
  // 但必须跟其它异常一起出现在顶部结论里——否则上面写「一切正常」、
  // 下面漂移卡写「漂移 +134%」，同一页自相矛盾
  const driftAlerts = (state.drift?.scan || []).filter((r) => r.verdict === 'drifted')
  const hasFindings = findings.length + driftAlerts.length > 0
  const secs = (v) => (Number.isFinite(v) ? `${(v / 1000).toFixed(1)}s` : '—')
  const pctText = (v) => (Number.isFinite(v) ? `${v >= 0 ? '+' : ''}${Math.round(v * 100)}%` : '—')
  const driftRows = driftAlerts
    .map(
      (r) => `
      <div class="notice warn has-detail">
        <span class="name">真实流量变慢：${esc(offerDisplayLabel(r.offerId))}</span>
        <span class="grow"></span>
        <span class="desc">真实流量</span>
        <div class="desc" style="flex-basis:100%;margin-top:4px">
          现值 ${secs(r.current)}，比 6 小时基线 ${secs(r.baseline)} 慢 ${pctText(r.drift)}；
          常量基线 ${secs(r.constant)}（现值较常量 ${pctText(r.driftVsConstant)}）。
          　→ ${state.autoRoute?.enabled ? '已交给漂移转移处置' : '自动路由没开，只监视不改派'}
        </div>
      </div>`,
    )
    .join('')

  const LAYER_LABEL = {
    client: '客户端',
    network: '本机网络',
    gateway: '网关自身',
    site: '站点',
    upstream: '站点上游',
  }
  const FIND_CLASS = { danger: 'danger', warn: 'warn', info: 'calm' }

  const findingRows = (list) =>
    list
      .map((f) => {
        // 被归因收敛进来的派生症状：默认收起，点一下展开。收起来是因为它们
        // 都是同一个病的表象，展开看得到细节就够，不该跟根因抢注意力
        const related = Array.isArray(f.related) ? f.related : []
        const relKey = `rel:${f.id}`
        const relOpen = expandedFindings.has(relKey)
        return `
      <div class="notice ${FIND_CLASS[f.severity] || 'calm'} has-detail">
        <span class="name">${esc(f.title)}</span>
        <span class="grow"></span>
        <span class="desc">${esc(LAYER_LABEL[f.layer] || f.layer)}</span>
        ${
          f.detail || f.action
            ? `<div class="desc" style="flex-basis:100%;margin-top:4px">${esc(f.detail || '')}${
                f.action ? `　→ ${esc(f.action)}` : ''
              }</div>`
            : ''
        }
        ${
          related.length
            ? `<button class="notice-more inline" data-act="finding-related" data-key="${esc(relKey)}" style="flex-basis:100%;text-align:left">${
                relOpen ? '收起' : `展开看这 ${related.length} 项症状`
              }</button>
            ${
              relOpen
                ? `<div style="flex-basis:100%;margin-top:4px;padding-left:10px;border-left:2px solid var(--divider)">${related
                    .map(
                      (r) =>
                        `<div class="desc" style="margin-top:3px">· ${esc(r.title)}${r.detail ? `<span style="opacity:.75"> — ${esc(String(r.detail).slice(0, 80))}</span>` : ''}</div>`,
                    )
                    .join('')}</div>`
                : ''
            }`
            : ''
        }
      </div>`
      })
      .join('')

  const calmRow = (text, hint) => `
    <div class="notice calm">
      <span class="name">${esc(text)}</span>
      <span class="grow"></span>
      <span class="desc">${esc(hint)}</span>
    </div>`

  view.innerHTML = `
    <div class="stats">
      <div class="stat">
        <div class="stat-main"><div class="k">自动诊断</div><div class="v">${hasFindings ? `${findings.length + driftAlerts.length} 项结论` : '一切正常'}</div></div>
        <div class="stat-icon ${hasFindings && diagnosisFindings.summary.counts.danger > 0 ? 'tint-warn' : 'tint-accent'}">${icon('alert')}</div>
      </div>
      <div class="stat">
        <div class="stat-main"><div class="k">需处理</div><div class="v">${hasFindings ? diagnosisFindings.summary.counts.danger : 0}</div></div>
        <div class="stat-icon tint-warn">${icon('alert')}</div>
      </div>
      <div class="stat">
        <div class="stat-main"><div class="k">异常项</div><div class="v">${anomalyFindings.length + driftAlerts.length}</div></div>
        <div class="stat-icon ${anomalyFindings.length + driftAlerts.length ? 'tint-warn' : 'tint-muted'}">${icon('trend')}</div>
      </div>
      <div class="stat">
        <div class="stat-main"><div class="k">已自动诊断</div><div class="v">${totals.diagnosed}</div></div>
        <div class="stat-icon tint-muted">${icon('search')}</div>
      </div>
    </div>

    <h3 class="section-title"><span class="s-icon">${icon('alert')}</span>报错诊断${errFindings.length ? `（${errFindings.length}）` : ''}</h3>
    <div class="notice-list">
      ${
        errFindings.length
          ? findingRows(errFindings)
          : calmRow(
              '没有需要处理的报错',
              '网关报错时自动归因：是不是并发、该不该充值、是不是站点挂了，都会直接给结论',
            )
      }
    </div>

    <h3 class="section-title"><span class="s-icon">${icon('trend')}</span>异常诊断${anomalyFindings.length + driftAlerts.length ? `（${anomalyFindings.length + driftAlerts.length}）` : ''}</h3>
    <div class="notice-list">
      ${driftRows}
      ${
        anomalyFindings.length
          ? findingRows(anomalyFindings)
          : driftAlerts.length
            ? ''
            : calmRow(
                '表现没有异常波动',
                '没报错也可能在变差：变慢、偷思考、关缓存、输出变短、时好时坏，都拿它自己的历史基线比出来',
              )
      }
    </div>

    ${driftMonitorCard()}
    ${longTermCard()}

    <div style="display:flex;align-items:center;gap:8px;margin:18px 0 10px;flex-wrap:wrap">
      <button class="primary" data-act="checkup-run" ${checkupRunning ? 'disabled' : ''}>
        ${checkupRunning ? '体检中…' : '一键体检'}
      </button>
      <span class="desc">对当前模型的全部供给当场核实一遍（指纹/截断/计费/缓存/在售/余额）——会真的打上游，只在你点的时候跑</span>
    </div>
    ${checkupRunning || checkupReport ? checkupHtml() : ''}

    <h3 class="section-title"><span class="s-icon">${icon('swap')}</span>故障处理</h3>
    ${faultHtml()}

    <h3 class="section-title"><span class="s-icon">${icon('layers')}</span>空回合守卫</h3>
    <div id="diag-guard-slot"></div>

    <div style="display:flex;align-items:center;gap:8px;margin:18px 0 10px">
      <span class="desc">调试数据（给以后做准备）</span>
      ${paneBtn('book', '错误账本', totals.fingerprints)}
      ${paneBtn('stats', '供给表现', offerStats.length)}
    </div>
    ${diagnosisPane === 'book' ? bookPane : ''}
    ${diagnosisPane === 'stats' ? statsPane : ''}
  `
}

function render() {
  renderOverview()
  renderMonitor()
  renderFree()
  renderRoute()
  renderDecision()
  renderPriceBoard()
  renderProbes()
  renderGateway()
  renderUsage()
  renderChannels()
  renderBenchmark()
  renderDiagnosis()
  renderDiagnostics()
  // 分组抽屉挂在 body 上，不在任何 view 里；一键同步 / 改倍率 / 自动轮询改了 state，
  // 它得跟着重画（paintGroupModels 会保留滚动位置，不然 15 秒一跳回到顶部）
  paintGroupModels()

  // 顶栏只留「忽略模型 / 通知 / 刷新」；路由条数、网关状态、导出都收进各自的页面。
  const igCount = $('#topbar-ignore-count')
  if (igCount) {
    const n = (state.settings?.ignoredModels || []).length
    igCount.textContent = String(n)
    igCount.hidden = n === 0
  }
  renderNotifications()
  // 所有页面都渲染完之后统一过一遍文案，把中文换成英文（中文模式下是空操作）
  translateDom(document.body)
}

/** 只刷新数据时用：保住页面滚动位置，避免看起来像整页重新加载 */
function renderKeepScroll() {
  const scroller = $('.content')
  const top = scroller ? scroller.scrollTop : 0
  render()
  if (scroller) scroller.scrollTop = top
}

// --------------------------------------------------------------- 概览视图

/** 看板结论句里的模型下拉是否展开。放模块级：15 秒轮询会重绘看板，状态得活过重绘 */
let headlineModelsOpen = false

/** 三档 → 句子里的用词。档位跟着「智能决策」页走，这里只是翻译表 */
const HEADLINE_WORDS = {
  value: { basis: '性价比', verdict: '最划算', metric: '有效成本' },
  price: { basis: '价格', verdict: '最便宜', metric: '价格' },
  speed: { basis: '首字速度', verdict: '最快', metric: '首字' },
}

/** 结论句里那个数字：档位不同看的东西不同，拿不到就写「未知」而不是编一个 0 */
function headlineMetric(line, mode) {
  if (mode === 'speed') return line.ttftMs === null ? t('未知') : `${line.ttftMs}ms`
  const cny = mode === 'price' ? line.priceCny : line.effectiveCny
  return cny === null ? t('未知') : `${priceText(cny)}${t('/百万 token')}`
}

/**
 * 看板顶部结论句：用哪个站、按什么档算的、那个档的关键数字。
 *
 * 数据来自 state.headline —— 服务端在「能登场」的候选里按**看板自己的档位**
 * （settings.headlineMode）重排一遍，所以这句话是一面独立的镜子：
 * 句子中间那个三档小开关只改这句话怎么看，不改网关派活（那是智能决策页的事）。
 * 点模型名可以换一个模型看结论，选择落库在 settings.focusModel。
 */
/**
 * 三档开关的公共画法：两行结论句共用一套样式，只是 data-act / 当前档不同。
 * action 区分「上面那句的档位」和「下面那句全场冠军的档位」——各自独立落库，互不牵连。
 */
function headlineBasisHtml(mode, action, title) {
  return `<span class="headline-basis" role="tablist" title="${esc(title)}">${(
    state.decisionModes || []
  )
    .map(
      (item) => `<button class="headline-basis-item${item.key === mode ? ' active' : ''}" role="tab"
      aria-selected="${item.key === mode}" data-act="${esc(action)}" data-mode="${esc(item.key)}"
      title="${esc(item.desc || item.hint || '')}">${esc(item.label)}</button>`,
    )
    .join('')}</span>`
}

/**
 * 看板顶部第二句：全场冠军行。
 *
 * 上面那句是「你关注的模型谁当家」；这句把口径放大到全部模型——全站未被忽略的
 * 模型各自「能登场」的牌合在一起，按档位比出真正的第一名（数据由服务端算好放在
 * state.champion，排序口径和准入判定与路由同源）。和上面那句的区别：这里
 * **没有模型下拉**，你能选的只有 性价比 / 价格 / 首字速度 三档
 * （settings.championMode，与上面那句的 headlineMode 各存各的）。
 */
function championLineHtml() {
  const champ = state.champion
  if (!champ) return ''
  const mode = HEADLINE_WORDS[champ.mode] ? champ.mode : 'value'
  const words = HEADLINE_WORDS[mode]
  const basis = headlineBasisHtml(mode, 'set-champion-mode', t('只改这句全场冠军的算法，不影响上面那句'))
  const sentence = t('在全部模型中，{provider}的 {model} 按{basis}算{verdict}：{metric}', {
    provider: `<strong>${esc(champ.providerName || '—')}</strong>`,
    model: `<strong class="mono">${esc(champ.modelKey)}</strong>`,
    basis,
    verdict: `<strong>${t(words.verdict)}</strong>`,
    metric: `${t(words.metric)} <strong>${headlineMetric(champ, mode)}</strong>`,
  })
  return `<div class="line sub">${sentence}</div>`
}

function headlineHtml() {
  const line = state.headline
  if (!line) return ''
  const mode = HEADLINE_WORDS[line.mode] ? line.mode : 'value'
  const words = HEADLINE_WORDS[mode]
  const models = state.headlineModels || []

  // 三档直接长在句子里（「按[性价比|价格|速度]算…」）：
  // 省掉右边那条独立控件，一句话自己就是全部操作面；点它只改这句话的算法
  const basis = headlineBasisHtml(mode, 'set-headline-mode', t('只改这句结论的算法，不改网关派活'))

  const sentence = t('选用{provider}的 {model}，按{basis}算{verdict}：{metric}', {
    provider: `<strong>${esc(line.providerName || '—')}</strong>`,
    // 模型名可点：点开是本机未忽略的模型清单，选完整个句子重算
    model: `<button class="headline-model" data-act="toggle-headline-models" aria-expanded="${headlineModelsOpen}" title="${esc(t('换一个模型看结论'))}"><span class="hm-name">${esc(displayModel(line.modelKey))}</span><span class="caret">▾</span></button>`,
    basis,
    verdict: `<strong>${t(words.verdict)}</strong>`,
    metric: `${t(words.metric)} <strong>${headlineMetric(line, mode)}</strong>`,

  })

  const menu = !headlineModelsOpen
    ? ''
    : `
    <div class="headline-menu">
      <div class="headline-menu-head">${t('本机未被忽略的模型')}</div>
      ${models
        .map((row) => {
          const dead = row.available === 0
          return `<button class="headline-menu-item${row.modelKey === line.modelKey ? ' active' : ''}"
            ${dead ? 'disabled' : ''} data-act="pick-headline-model" data-model="${esc(row.modelKey)}"
            title="${esc(dead ? t('现在没有可用供给') : t('{n} / {total} 条供给可用', { n: row.available, total: row.total }))}">
            <span class="mono">${esc(row.modelKey)}</span>
            <span class="sub">${dead ? t('没有可用供给') : t('{n} 条可用', { n: row.available })}</span>
          </button>`
        })
        .join('')}
    </div>`

  return `
    <div class="headline">
      <div class="line">${sentence}</div>
      ${championLineHtml()}
      ${menu}
    </div>`
}

/**
 * 一组线条图标，只给「统计卡 / 版块标题」用。
 * 为什么不引图标库：全站只需要十来个形状，内联 SVG 比多一个 200KB 的依赖划算。
 */
function headlineSectionHtml() {
  return `<section class="headline-section">
    ${headlineHtml()}
  </section>`
}

const ICONS = {
  'eye-off': '<path d="M3 3l18 18"/><path d="M10.6 6.2A10.9 10.9 0 0 1 12 6c5 0 9 4.5 9 6 0 .6-.8 1.9-2.2 3.2"/><path d="M6.2 7.6C3.9 9 3 11.2 3 12c0 1.5 4 6 9 6 1 0 1.9-.2 2.8-.5"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  gift: '<rect x="3" y="8" width="18" height="13" rx="1.5"/><path d="M3 12h18M12 8v13"/><path d="M12 8c-2.5 0-4-1-4-2.6A1.9 1.9 0 0 1 12 5.4a1.9 1.9 0 0 1 4-.1C16 7 14.5 8 12 8z"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  play: '<path d="M8 5.5v13l11-6.5z"/>',
  grip: '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
  key: '<circle cx="8" cy="12" r="4"/><path d="M12 12h9M18 12v3M15 12v2"/>',
  trash: '<path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/><path d="M10 11v6M14 11v6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  x: '<path d="M6 6l12 12M18 6L6 18"/>',
  servers: '<rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5 9-5Z"/><path d="M3 13l9 5 9-5"/>',
  columns: '<rect x="3" y="5" width="5.5" height="14" rx="1.5"/><rect x="10" y="5" width="4" height="14" rx="1.5"/><rect x="16.5" y="5" width="4.5" height="14" rx="1.5"/>',
  trend: '<path d="M4 16l5-5 3 3 6-7"/><path d="M18 7h3v3"/>',
  table: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M9 10v10"/>',
  alert: '<path d="M12 4l9 16H3L12 4Z"/><path d="M12 10v4M12 17h.01"/>',
  chart: '<path d="M4 19V5M4 19h16"/><path d="M8 15l3-4 3 2 4-6"/>',
  wallet: '<rect x="3" y="6" width="18" height="13" rx="2"/><path d="M3 10h18"/><circle cx="16.5" cy="14.5" r="1"/>',
  receipt: '<path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3Z"/><path d="M9 8h6M9 12h6"/>',
  swap: '<path d="M7 20V4M7 4L4 7M17 4v16M17 20l3-3"/>',
  external: '<path d="M14 4h6v6"/><path d="M20 4l-8 8"/><path d="M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/>',
  'chevron-down': '<path d="M6 9l6 6 6-6"/>',
  'chevron-up': '<path d="M6 15l6-6 6 6"/>',
  refresh: '<path d="M20 12a8 8 0 1 1-2.6-5.9"/><path d="M20 4v5h-5"/>',
  download: '<path d="M12 4v10"/><path d="M8 11l4 4 4-4"/><path d="M4 19h16"/>',
  search: '<circle cx="11" cy="11" r="7"/><path d="M21 21l-4.3-4.3"/>',
  signal: '<circle cx="5" cy="19" r="1.4" fill="currentColor" stroke="none"/><path d="M5 12a7 7 0 0 1 7 7"/><path d="M5 6a13 13 0 0 1 13 13"/>',
}

// 站点系别徽章：vendor（厂商直连）与三系中转各一档，unknown 不显示（没信息不标）。
// 配色刻意不沿用分组胶囊的 .vchip-* 厂商品牌色——系别是「软件系」不是「模型厂商」，
// NewAPI 套 ChatGPT 绿之类会造成语义误导；vendor 用免费紫区分特殊类，三系统一蓝灰
const ID_PROVIDER_KIND = {
  vendor: { label: '厂商直连', cls: 'kindchip-vendor' },
  'one-api': { label: 'OneAPI', cls: 'kindchip-relay' },
  'new-api': { label: 'NewAPI', cls: 'kindchip-relay' },
  sub2api: { label: 'Sub2API', cls: 'kindchip-relay' },
}

function icon(name, cls = '') {
  const body = ICONS[name] || ''
  return `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6"
    stroke-linecap="round" stroke-linejoin="round"${cls ? ` class="${cls}"` : ''}>${body}</svg>`
}

function statsHtml() {
  const items = overviewCardItems()
  return `<div class="stats">${items
    .map(
      ([k, v, unit, ic, tint, sub, extra]) => `
    <div class="stat">
      <div class="stat-main">
        <div class="k">${k}</div>
        <div class="v">${esc(v)}${unit ? `<small>${unit}</small>` : ''}</div>
        ${sub ? `<div class="sub">${esc(t(sub))}</div>` : ''}
        ${extra || ''}
      </div>
      <div class="stat-icon ${tint}">${icon(ic)}</div>
    </div>`,
    )
    .join('')}</div>`
}

// ---------------------------------------------------------- 概览的监控数据
let overviewMonitor = null
let overviewMonitorAt = 0
let overviewLoading = false
let overviewDays = 14
let overviewSpendRange = 'today'
let overviewTokenRange = 'today'
const OVERVIEW_MONITOR_TTL = 60 * 1000
const SERIES_SLOTS = 18
let chartSite = 'ALL'

function seriesSlotOf(providerId) {
  const text = String(providerId || '')
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) % SERIES_SLOTS
}

function seriesHueMap(providerIds = []) {
  const ids = [...new Set(providerIds.filter(Boolean))].sort()
  const used = new Set()
  const map = new Map()
  for (const id of ids) {
    let slot = seriesSlotOf(id)
    let guard = 0
    while (used.has(slot) && guard < SERIES_SLOTS) {
      slot = (slot + 1) % SERIES_SLOTS
      guard += 1
    }
    used.add(slot)
    map.set(id, Math.round((slot * 360) / SERIES_SLOTS))
  }
  return map
}

function seriesColorOf(providerId, dark = false, hueMap = null) {
  const hue = hueMap?.get(providerId) ?? Math.round((seriesSlotOf(providerId) * 360) / SERIES_SLOTS)
  return dark ? `hsl(${hue} 62% 66%)` : `hsl(${hue} 52% 45%)`
}

function seriesVarsOf(providerId, hueMap = null) {
  return `--series:${seriesColorOf(providerId, false, hueMap)};--series-dark:${seriesColorOf(
    providerId,
    true,
    hueMap,
  )}`
}

function loadOverviewMonitor(force = false) {
  if (overviewLoading) return
  if (!force && overviewMonitor && Date.now() - overviewMonitorAt < OVERVIEW_MONITOR_TTL) return
  overviewLoading = true
  api('GET', `/api/monitor?days=${overviewDays}`)
    .then((data) => {
      overviewMonitor = data
      overviewMonitorAt = Date.now()
      if (activeTab === 'overview') {
        renderOverview()
        translateDom($('#view-overview') || document.body)
      } else {
        dirtyTabs.add('overview')
      }
    })
    .catch(() => {})
    .finally(() => {
      overviewLoading = false
    })
}

function latestBalancePoint(series) {
  const list = Array.isArray(series) ? series : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const point = list[i]
    if (point && typeof point.total === 'number') return point
  }
  return null
}

function siteSpendOf(range = overviewSpendRange) {
  const spend = overviewMonitor?.siteSpend
  const rows = Object.values(spend?.byProvider || {})
  const key = ['today', 'd7', 'd30'].includes(range) ? range : 'today'
  const legacyKey = { d7: 'week', d30: 'month' }[key]
  const fetched =
    key === 'today'
      ? rows.some((row) => row && row.todayFetchedAt)
      : rows.some((row) => row && Number(row.days) > 0)
  const row = spend?.[key] || (legacyKey ? spend?.[legacyKey] : null) || { actual: 0, requests: 0, providers: 0 }
  return { spend, fetched, key, row }
}

function spendRangeLabels(spend) {
  const rolling = Boolean(spend && (spend.d7 || spend.d30))
  return rolling
    ? { today: '今天', d7: '近7天', d30: '近30天' }
    : { today: '今天', d7: '本周', d30: '本月' }
}

function money2(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

function tokenUsageOf(range = overviewTokenRange) {
  const key = ['today', 'd7', 'd30'].includes(range) ? range : 'today'
  const precomputed = state.usageRanges?.[key]
  if (precomputed) return precomputed
  if (key === 'today') return state.usageToday
  const byDay = state.usage?.byDay
  if (!byDay) return null
  const days = Object.keys(byDay).sort().slice(-(key === 'd7' ? 7 : 30))
  const row = { requests: 0, input: 0, output: 0, cached: 0, cacheCreation: 0 }
  for (const day of days) {
    const value = byDay[day]
    if (!value) continue
    row.requests += value.requests || 0
    row.input += value.input || 0
    row.output += value.output || 0
    row.cached += value.cached || 0
    row.cacheCreation += value.cacheCreation || 0
  }
  return row
}

function overviewCardItems() {
  const s = state.summary
  const point = latestBalancePoint(overviewMonitor?.balanceSeries)
  const providerTotal = s.providerTotal ?? s.providerCount
  const counted = point ? Object.keys(point.perProvider || {}).length : 0
  const balanceValue = point === null ? '—' : `${priceSym()}${money2(dispPrice(point.total))}`
  const balanceSub =
    point === null
      ? '还没有余额快照'
      : `${counted}/${providerTotal} 站 · 快照 ${String(point.day || '').slice(5)} · ${
          priceSym() === '$' ? `≈ ¥${money(point.total)}` : `≈ $${money(point.total / rateCny())}`
        }`

  const { spend, fetched, row, key: spendKey } = siteSpendOf()
  const spendValue = fetched ? `${priceSym()}${money2(row.actual)}` : '未采集'
  const provs = (state.providers || []).filter((p) => !p.paused)
  const expired = provs.filter((p) => p.hasAdminToken && p.tokenStatus === 'invalid')
  const noSession = provs.filter((p) => !p.hasAdminToken)
  const noBillApi = provs.length - expired.length - noSession.length
  const spendSub = fetched
    ? `${row.providers} 站${spendKey === 'today' && row.requests ? ` · ${row.requests} 次请求` : ''}${
        spend?.anyTruncated && spendKey === 'today' ? ' · 有明细未拉全' : ''
      }`
    : expired.length > 0
      ? t('{n} 个站点登录态已失效，续上才读得到账单', { n: expired.length })
      : noSession.length === provs.length
        ? t('还没有站点登录态：先到站点页「账号登录」')
        : noBillApi > 0 && expired.length === 0
          ? t('有站点没开账单接口，读不到就显示未采集')
          : t('到「站点」页点「立即同步」后才读得到账单')
  const renewAllBtn =
    !fetched && expired.length > 0
      ? `<div class="seg seg-tiny"><button data-act="renew-all-tokens" title="${esc(t('把登录态失效的站点依次续期一次（刷新令牌优先），再重新采集账单'))}">${t('全部续期')}</button></div>`
      : ''
  const spendLabels = spendRangeLabels(overviewMonitor?.siteSpend)
  const spendSeg = `<div class="seg seg-tiny">${['today', 'd7', 'd30']
    .map(
      (value) =>
        `<button data-overview-spend="${value}" class="${spendKey === value ? 'active' : ''}">${t(spendLabels[value])}</button>`,
    )
    .join('')}</div>`

  const token = tokenUsageOf()
  const tokenTokens = token ? (token.input || 0) + (token.output || 0) + (token.cached || 0) : 0
  const tokenValue = token && token.requests ? formatTokens(tokenTokens) : '—'
  const tokenSub = token && token.requests
    ? t('输入 {a} / 输出 {b} / 缓存 {c}', {
        a: formatTokens(token.input || 0),
        b: formatTokens(token.output || 0),
        c: formatTokens((token.cached || 0) + (token.cacheCreation || 0)),
      })
    : overviewTokenRange === 'today'
      ? t('今天还没有请求')
      : t(overviewTokenRange === 'd7' ? '近7天还没有请求' : '近30天还没有请求')
  const tokenSeg = `<div class="seg seg-tiny">${[
    ['today', '今天'],
    ['d7', '近7天'],
    ['d30', '近30天'],
  ]
    .map(
      ([value, label]) =>
        `<button data-overview-token="${value}" class="${overviewTokenRange === value ? 'active' : ''}">${t(label)}</button>`,
    )
    .join('')}</div>`
  const today = state.usageToday
  const latencyValue = today && Number.isFinite(today.avgLatencyMs) ? msText(today.avgLatencyMs) : '—'
  const latencySub = today && today.requests
    ? t('今天 {n} 次请求的均值', { n: today.requests })
    : t('今天还没有请求')

  return [
    [t('站点'), providerTotal, t('个'), 'servers', 'tint-muted', t('在售 {n}', { n: s.providerCount })],
    [t('总金额'), balanceValue, '', 'wallet', 'tint-accent', balanceSub],
    [t('真实花费'), spendValue, '', 'receipt', 'tint-warn', spendSub, spendSeg + renewAllBtn],
    [t('Token 用量'), tokenValue, '', 'box', 'tint-accent', tokenSub, tokenSeg],
    [t('平均响应'), latencyValue, '', 'clock', 'tint-muted', latencySub],
  ]
}

function overviewFlowCard() {
  const rows = (state.routing || []).slice(0, 14)
  const badgeOf = (outcome) => {
    if (outcome === 'ok') return '<span class="badge ok">成功</span>'
    if (outcome === 'ok-cut') return '<span class="badge ok">已交付 · 客户端先关</span>'
    if (outcome === 'client-aborted') return '<span class="badge">取消</span>'
    if (outcome === 'stream-broken') return '<span class="badge danger">断流</span>'
    return '<span class="badge danger">失败</span>'
  }
  const body = rows
    .map(
      (row) => `<div class="monitor-flow-row">
        <div class="monitor-flow-top">
          <span class="monitor-flow-key">${esc(row.model || '—')}</span>
          ${badgeOf(row.outcome)}
        </div>
        <div class="monitor-flow-meta">
          <span>${esc(row.chosenProviderName || '—')}</span>
          ${row.ttftMs ? `<span>${t('首字 {n}ms', { n: row.ttftMs })}</span>` : ''}
          <span>${t('尝试 {n}', { n: row.attempts || 1 })}</span>
          <span>${agoText(row.ts)}</span>
        </div>
      </div>`,
    )
    .join('')
  return `<div class="card monitor-flow-card">
    <div class="card-head"><h3>${t('实时流量')}</h3><span class="hint">${t('最近 {n} 次', { n: rows.length })}</span></div>
    <div class="monitor-flow-list">
      ${body || '<div class="empty small"><p>还没有请求。网关接到第一单后就会出现在这里。</p></div>'}
    </div>
  </div>`
}

function overviewTrendCard() {
  const seg = [7, 14, 30]
    .map(
      (d) =>
        `<button data-overview-days="${d}" class="${d === overviewDays ? 'active' : ''}">${t('{n} 天', { n: d })}</button>`,
    )
    .join('')
  const head = `<div class="card-head"><h3>${t('余额概览')}</h3><div class="seg">${seg}</div></div>`
  const data = overviewMonitor
  if (!data) {
    const emptyText = overviewLoading ? t('正在读监控数据…') : t('还没有同步到余额')
    return `<div class="card monitor-chart-card">${head}<div class="empty small"><p>${emptyText}</p></div></div>`
  }

  const series = data.balanceSeries || []
  const spend = data.spendSeries || []
  const balanceRows = data.balanceByProvider || []
  const providerIds = balanceRows
    .filter(
      (row) =>
        row.balance !== null || spend.some((d) => (d.byProvider?.[row.providerId] || 0) > 0),
    )
    .map((row) => row.providerId)
  if (chartSite !== 'ALL' && !providerIds.includes(chartSite)) chartSite = 'ALL'
  const hueMap = seriesHueMap(providerIds)
  const chart = monitorChartSvg(series, spend, {
    selected: chartSite,
    providerIds,
    colorOf: (pid) => seriesColorOf(pid),
    seriesVarsOf: (pid) => seriesVarsOf(pid, hueMap),
    fx: rateCny(),
  })
  const chartCtx = {
    days: series.map((d) => d.day),
    balance: series.map((d) => {
      if (chartSite === 'ALL') return typeof d.total === 'number' ? d.total : null
      const raw = d.perProvider?.[chartSite]
      return typeof raw === 'number' ? raw * rateCny() : null
    }),
    spend: spend.map((d) => d.byProvider || {}),
    total: spend.map((d) => d.cny || 0),
    site: chartSite,
    names: Object.fromEntries(balanceRows.map((row) => [row.providerId, row.name])),
    providers: providerIds,
    colors: Object.fromEntries(providerIds.map((pid) => [pid, seriesColorOf(pid, false, hueMap)])),
  }
  const allChip = `<button class="monitor-chip${chartSite === 'ALL' ? ' is-on' : ''}" data-chart-site="ALL">${t('全部站点')}</button>`
  const siteChips = balanceRows
    .filter((row) => providerIds.includes(row.providerId))
    .map((row) => {
      const on = chartSite === row.providerId ? ' is-on' : ''
      return `<button class="monitor-chip${on}" data-chart-site="${esc(
        row.providerId,
      )}" style="${seriesVarsOf(row.providerId, hueMap)}" title="${t('只看这个站')}"><span class="dot"></span>${esc(row.name)}</button>`
    })
    .join('')
  return `<div class="card monitor-chart-card" data-chart-ctx="${esc(JSON.stringify(chartCtx))}">
    ${head}
    ${
      chart
        ? `<div class="chart-wrap">${chart}<div class="chart-tip" id="chart-tip" role="tooltip"></div></div>`
        : '<div class="empty small"><p>还没有同步到余额。</p></div>'
    }
    <div class="chart-legend">
      <span><i class="legend-line"></i>${
        chartSite === 'ALL'
          ? t('余额合计（{sym}，其他币种按汇率折算）', { sym: priceSym() })
          : t('该站余额（{sym}）', { sym: priceSym() })
      }</span>
      <span><i class="legend-bar"></i>${chartSite === 'ALL' ? t('各站花费（堆叠）') : t('该站每日花费')}</span>
    </div>
    <div class="monitor-chips">${allChip}${siteChips}</div>
  </div>`
}

function overviewCaptureRow() {
  const failed = (overviewMonitor?.runs || []).filter((run) => !run.ok)
  if (!failed.length) return ''
  const names = [...new Set(failed.map((run) => run.providerName).filter(Boolean))]
  const who = names.slice(0, 3).join('、')
  return `<div class="notice danger">
      <span class="name">采集失败</span>
      <span class="desc">${names.length} 个站点 · ${agoText(failed[0].at)}</span>
      <span class="grow"></span>
      <span class="desc">${esc(who)}${names.length > 3 ? ` 等 ${names.length} 个` : ''}：${esc(withProxyHint(failed[0].error || '读不到余额/账单'))}</span>
    </div>`
}

function overviewCardsHtml() {
  if (state.providers.length === 0) return ''
  return `<div class="monitor-cols monitor-cols--overview">${overviewTrendCard()}${overviewFlowCard()}</div>`
}

const OVERVIEW_BOARD_PREVIEW = 5
let overviewBoard = 'calls'
let overviewBoardOpen = false
let overviewBoardWindow = 'month'

const EXCLUDE_REASONS = {
  probes: '探测样本不足',
  quality: '质量不够高',
  availability: '可用性不够高',
  share: '调用占比已很高',
  noQuota: '没有余额数据',
  unpriced: '用量模型没有可计价供给',
  noSpend: '本窗口没有消耗',
}

function boardWindowOf(data) {
  const windows = Array.isArray(data?.windows) && data.windows.length
    ? data.windows
    : [{ id: 'days30', label: '近 30 天', boards: data?.boards || [] }]
  const win = windows.find((w) => w.id === overviewBoardWindow)
    || windows.find((w) => w.id === data?.defaultWindow)
    || windows[0]
  return { windows, win }
}

function boardBarPercent(row, board, rows) {
  if (board?.kind === 'days') {
    const max = Math.max(1, ...rows.map((r) => Number(r.daysLeft) || 0))
    return Math.max(2, Math.min(100, ((Number(row.daysLeft) || 0) / max) * 100))
  }
  if (board?.kind === 'score') return Math.max(2, Math.min(100, Number(row.score) || 0))
  if (board?.id === 'value') {
    const worst = Math.max(1, ...rows.map((r) => Number(r.premiumPct) || 0))
    return Math.max(2, 100 - ((Number(row.premiumPct) || 0) / worst) * 90)
  }
  const max = Math.max(1, ...rows.map((r) => Number(r.requests) || 0))
  return Math.max(2, ((Number(row.requests) || 0) / max) * 100)
}

const pctText = (value, digits = 1) => (typeof value === 'number' && Number.isFinite(value) ? `${(value * 100).toFixed(digits)}%` : '—')

function boardMainText(row, board) {
  if (board?.kind === 'days') {
    const d = Number(row.daysLeft)
    if (!Number.isFinite(d)) return '—'
    return d >= 365 ? `${(d / 365).toFixed(1)} ${t('年')}` : `${Math.round(d)} ${t('天')}`
  }
  if (board?.id === 'value') {
    const eff = Number(row.effectiveCny)
    if (!Number.isFinite(eff)) return '—'
    return `${priceSym()}${eff < 1 ? eff.toFixed(4) : money(dispPrice(eff))}/Mtok`
  }
  if (board?.kind === 'score') return `${row.score} ${t('分')}`
  return `${Number(row.requests || 0).toLocaleString('en-US')} ${t('次')}`
}

function boardSubText(row, board) {
  if (board?.id === 'calls') {
    const share = typeof row.share === 'number' ? Math.round(row.share * 100) : '—'
    const err = typeof row.errorRate === 'number' ? `${(row.errorRate * 100).toFixed(1)}%` : '—'
    const ttft = row.avgTtftMs ? t(' · 首字 {ms}ms', { ms: Math.round(row.avgTtftMs / 100) * 100 }) : ''
    return t('占 {pct}% · 错误 {err}', { pct: share, err }) + ttft
  }
  if (board?.id === 'value') {
    const premium = Number(row.premiumPct) || 0
    const tag = premium <= 0.1 ? t('同模型最省') : t('比最省贵 {pct}%', { pct: premium.toFixed(1) })
    return `${t('实付 {price}', { price: priceText(row.priceCny) })} · ${tag} · ${esc(row.modelKey || '')}`
  }
  if (board?.id === 'quality') {
    const err = typeof row.errorRate === 'number' ? `${(row.errorRate * 100).toFixed(1)}%` : '—'
    return t('探针 {q} · 可用 {avail} · 错误 {err}', {
      q: row.probeQuality ?? '—',
      avail: pctText(row.availability, 0),
      err,
    })
  }
  if (board?.id === 'stability') {
    return t('可用 {avail} · 成功率 {succ} · {n} 次', {
      avail: pctText(row.availability, 0),
      succ: pctText(row.successRate, 0),
      n: Number(row.requests || 0).toLocaleString('en-US'),
    })
  }
  if (board?.id === 'treasure') {
    return t('质量 {q} · 可用 {avail} · 占 {share}% 调用', {
      q: row.quality ?? '—',
      avail: pctText(row.availability, 0),
      share: typeof row.share === 'number' ? Math.round(row.share * 100) : '—',
    })
  }
  return t('余额 {quota} · 日均 {per} · 已用 {spend}', {
    quota: priceText(row.quotaCny),
    per: `${priceSym()}${Number(row.spendPerDay || 0).toFixed(3)}`,
    spend: priceText(row.spendCny),
  })
}

function boardExcludedText(board) {
  const excluded = Array.isArray(board?.excluded) ? board.excluded : []
  if (excluded.length === 0) return ''
  const parts = excluded.map((item) => {
    if (typeof item === 'string') return esc(item)
    const why = Array.isArray(item.reasons) && item.reasons.length
      ? item.reasons.map((code) => t(EXCLUDE_REASONS[code] || code)).join(t('、'))
      : t(item.why || '')
    return `${esc(item.providerName || item.name || '')}（${why}）`
  })
  return `<div class="board-foot"><span class="desc">${t('未上榜：{list}', { list: parts.join('、') })}</span></div>`
}

function overviewBoardsHtml() {
  const data = state.leaderboards
  if (!data) return ''
  const { windows, win } = boardWindowOf(data)
  if (!win) return ''
  const boards = Array.isArray(win.boards) ? win.boards : []
  if (boards.length === 0) return ''
  const board = boards.find((b) => b.id === overviewBoard) || boards[0]
  const rows = Array.isArray(board.rows) ? board.rows : []
  const shown = overviewBoardOpen ? rows : rows.slice(0, OVERVIEW_BOARD_PREVIEW)
  const tabs = boards
    .map((b) => `<button class="board-tab${b.id === board.id ? ' is-active' : ''}" data-act="board-pick" data-board="${esc(b.id)}">${t(b.title || b.id)}<span class="seg-count">${b.rows.length}</span></button>`)
    .join('')
  const windowChips = windows.length > 1
    ? `<div class="seg board-window">${windows
        .map((w) => `<button class="${w.id === win.id ? 'active' : ''}" data-act="board-window" data-window="${esc(w.id)}">${t(w.label)}</button>`)
        .join('')}</div>`
    : `<span class="desc board-window">${t(win.label)}</span>`
  const body = shown.length === 0
    ? `<div class="board-empty desc">${t('暂时没有满足条件的站点')}</div>`
    : shown.map((row) => {
        const bar = boardBarPercent(row, board, rows)
        const rank = row.rank || 0
        const rankClass = rank <= 3 ? ` board-rank--${rank}` : ''
        return `<div class="board-row" role="button" tabindex="0" data-goto="providers">
          <span class="board-rank${rankClass}">${rank}</span>
          <span class="board-name">${esc(row.providerName)}</span>
          <span class="board-bar"><i style="width:${bar.toFixed(1)}%"></i></span>
          <span class="board-main">${boardMainText(row, board)}</span>
          <span class="board-sub desc">${boardSubText(row, board)}</span>
        </div>`
      }).join('')
  const moreBtn = rows.length > OVERVIEW_BOARD_PREVIEW
    ? `<div class="board-foot"><button class="link-btn" data-act="board-more">${overviewBoardOpen ? t('收起') : t('展开全部 {n} 个', { n: rows.length })}</button></div>`
    : ''
  return `<h3 class="section-title">
    <span class="s-icon">${icon('chart')}</span>${t('站点排行榜')}
  </h3>
  <section class="board-card">
    <div class="board-head">
      <div class="seg board-tabs">${tabs}</div>
      ${windowChips}
    </div>
    <div class="board-note desc">${t(board.note)}</div>
    <div class="board-list">${body}</div>
    ${moreBtn}
    ${boardExcludedText(board)}
  </section>`
}

function showChartTip(hitEl) {
  const card = hitEl.closest('[data-chart-ctx]')
  const tip = document.getElementById('chart-tip')
  if (!card || !tip) return
  let ctx
  try {
    ctx = JSON.parse(card.dataset.chartCtx)
  } catch {
    return
  }
  const i = Number(hitEl.dataset.chartDay)
  if (!Number.isInteger(i) || i < 0) return

  // 注意不能叫 money：那会和模块级 money() 撞名，函数体里再调用就是
  // 自我引用的 TDZ 错误（整个 hover 处理器会静默失败）
  const fmtMoney = (v) => `${priceSym()}${money(dispPrice(v))}`
  const rows = []

  if (ctx.site === 'ALL') {
    const bal = ctx.balance[i]
    rows.push(`<div class="chart-tip-head">${esc(ctx.days[i])}</div>`)
    // 先给「这一天花了多少」，再拆到各站，最后才是余额：
    // 之前把余额放最上面，下面那排小数会被读成「各站余额」，和侧栏余额对不上。
    rows.push(`<div class="chart-tip-row"><span>${t('花费合计（站点账单）')}</span><b>${fmtMoney(ctx.total[i] || 0)}</b></div>`)
    const parts = ctx.providers
      .map((pid) => ({ pid, name: ctx.names[pid] || pid, value: ctx.spend[i]?.[pid] || 0 }))
      .filter((r) => r.value > 0)
      .sort((a, b) => b.value - a.value)
    for (const part of parts) {
      rows.push(
        `<div class="chart-tip-row"><span><i class="chart-tip-dot" style="background:${esc(ctx.colors[part.pid] || 'var(--faint)')}"></i>${esc(part.name)}</span><span>${fmtMoney(part.value)}</span></div>`,
      )
    }
    rows.push(
      `<div class="chart-tip-sep"></div><div class="chart-tip-row"><span>${t('余额合计')}</span><b>${bal === null ? '—' : fmtMoney(bal)}</b></div>`,
    )
  } else {
    const bal = ctx.balance[i]
    rows.push(`<div class="chart-tip-head">${esc(ctx.days[i])} · ${esc(ctx.names[ctx.site] || ctx.site)}</div>`)
    rows.push(`<div class="chart-tip-row"><span>${t('余额')}</span><b>${bal === null ? '—' : fmtMoney(bal)}</b></div>`)
    rows.push(`<div class="chart-tip-row"><span>${t('花费（站点账单）')}</span><b>${fmtMoney(ctx.spend[i]?.[ctx.site] || 0)}</b></div>`)
  }

  tip.innerHTML = rows.join('')
  tip.classList.add('is-on')

  // 定位：跟随光标所在列，靠右时翻到左侧
  const wrap = tip.parentElement
  const wrapRect = wrap.getBoundingClientRect()
  const hitRect = hitEl.getBoundingClientRect()
  const centerX = hitRect.left + hitRect.width / 2 - wrapRect.left
  const tipW = tip.offsetWidth
  let left = centerX + 14
  if (left + tipW > wrapRect.width) left = centerX - tipW - 14
  tip.style.left = `${Math.max(0, left)}px`
  tip.style.top = '12px'
}

const OVERVIEW_ISSUE_PREVIEW = 4
let overviewIssuesOpen = false
let overviewSub = ''

function monitorChartSvg(balanceSeries = [], spendSeries = [], options = {}) {
  const W = 760
  const H = 240
  const padL = 54
  const padR = 54
  const padT = 14
  const padB = 26
  const innerW = W - padL - padR
  const innerH = H - padT - padB
  const n = Math.max(balanceSeries.length, spendSeries.length)
  if (n === 0) return ''

  const {
    selected = 'ALL',
    providerIds = [],
    colorOf = () => 'var(--accent)',
    seriesVarsOf = () => '',
    fx = 7.2,
  } = options
  const isAll = selected === 'ALL'
  const accent = isAll ? 'var(--accent)' : colorOf(selected)
  // 深色主题下同一站用亮一档的色（切主题只换 CSS 变量，不重新渲染）
  const accentDark = isAll ? 'var(--accent)' : colorOf(selected, true)

  // 余额序列：全部用后端 total（人民币），单站用该站余额折人民币
  const balVals = balanceSeries.map((d) => {
    if (isAll) return typeof d.total === 'number' ? d.total : null
    const raw = d.perProvider?.[selected]
    return typeof raw === 'number' ? raw * fx : null
  })

  const known = balVals.filter((v) => v !== null).map((v) => dispPrice(v))
  const hasSpend = spendSeries.some((d) => {
    if (isAll) return providerIds.some((pid) => (d.byProvider?.[pid] || 0) > 0)
    return (d.byProvider?.[selected] || 0) > 0
  })
  if (known.length === 0 && !hasSpend) return ''

  let min = known.length ? Math.min(...known) : 0
  let max = known.length ? Math.max(...known) : 1
  if (min === max) {
    min = Math.max(0, min - 1)
    max += 1
  }
  max += (max - min) * 0.15

  // 花费：全部按当日所有站合计定轴，单站按该站
  const spendVals = spendSeries.map((d) => {
    const cny = isAll
      ? providerIds.reduce((sum, pid) => sum + (d.byProvider?.[pid] || 0), 0)
      : (d.byProvider?.[selected] || 0)
    return dispPrice(cny) ?? 0
  })
  const spendMax = Math.max(0.01, ...spendVals) * 1.15

  const x = (i) => padL + (n === 1 ? innerW / 2 : (i / (n - 1)) * innerW)
  const yBal = (v) => padT + innerH - ((v - min) / (max - min)) * innerH
  const ySpend = (v) => padT + innerH - (v / spendMax) * innerH
  const barW = Math.max(3, Math.min(24, (innerW / Math.max(n, 1)) * 0.5))

  // 网格 + 双轴刻度
  const grid = [0, 1, 2, 3]
    .map((i) => {
      const ratio = i / 3
      const py = padT + innerH * (1 - ratio)
      const balLabel = min + (max - min) * ratio
      const spendLabel = spendMax * ratio
      return `<line class="grid-line" x1="${padL}" x2="${W - padR}" y1="${py.toFixed(1)}" y2="${py.toFixed(1)}" />
      <text class="axis-label" x="${padL - 8}" y="${(py + 3.5).toFixed(1)}" text-anchor="end">${priceSym()}${money(balLabel)}</text>
      <text class="axis-label" x="${W - padR + 8}" y="${(py + 3.5).toFixed(1)}">${priceSym()}${money(spendLabel)}</text>`
    })
    .join('')

  // 柱子
  let bars = ''
  spendSeries.forEach((d, i) => {
    const cx = x(i)
    if (isAll) {
      let acc = 0
      for (const pid of providerIds) {
        const cny = d.byProvider?.[pid] || 0
        if (cny <= 0) continue
        const v = dispPrice(cny) ?? 0
        if (v <= 0) continue
        const y0 = ySpend(acc)
        const y1 = ySpend(acc + v)
        bars += `<rect class="spend-seg" style="${seriesVarsOf(pid)}" x="${(cx - barW / 2).toFixed(1)}" y="${y1.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0.8, y0 - y1).toFixed(1)}" rx="1" opacity="0.85" />`
        acc += v
      }
    } else {
      const v = spendVals[i]
      if (v <= 0) return
      const y1 = ySpend(v)
      bars += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${y1.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, padT + innerH - y1).toFixed(1)}" rx="1" fill="${accent}" opacity="0.3" />`
    }
  })

  // 余额折线（连续有效点才连）
  const segments = []
  let current = []
  balVals.forEach((raw, i) => {
    const v = raw === null ? null : dispPrice(raw)
    if (v === null) {
      if (current.length) segments.push(current)
      current = []
      return
    }
    current.push([x(i), yBal(v)])
  })
  if (current.length) segments.push(current)
  const linePaths = segments
    .filter((seg) => seg.length > 1)
    .map((seg) => `M${seg.map(([px, py]) => `${px.toFixed(1)} ${py.toFixed(1)}`).join('L')}`)
    .join(' ')
  const dots = segments
    .flat()
    .map(([px, py]) => `<circle cx="${px.toFixed(1)}" cy="${py.toFixed(1)}" r="2.6" />`)
    .join('')

  // 逐日命中区：悬停看当天明细（余额 + 各站花费）。
  // 同时做成可聚焦：键盘 Tab 到某一天也能看到同一份提示（焦点事件在上面的全局监听里）
  const hits = balanceSeries
    .map((d, i) => {
      const w = innerW / Math.max(n, 1)
      const spendValue = spendVals[i] || 0
      const balValue = balVals[i]
      const label = `${d.day}：${t('花费')} ${priceSym()}${money(spendValue)}${
        balValue === null || balValue === undefined
          ? ''
          : `，${t('余额')} ${priceSym()}${money(dispPrice(balValue) ?? 0)}`
      }`
      // pointer-events="all" 必须显式写：fill="transparent" 的 rect 在 SVG 里
      // 默认不接收指针事件（透明填充被当成不可见），悬停会直接穿透到 svg
      return `<rect x="${(x(i) - w / 2).toFixed(1)}" y="${padT}" width="${w.toFixed(1)}" height="${innerH}" fill="transparent" pointer-events="all" tabindex="0" role="img" aria-label="${esc(label)}" data-chart-day="${i}" />`
    })
    .join('')

  const step = Math.max(1, Math.ceil(n / 7))
  const dayLabels = balanceSeries
    .map((d, i) => {
      const keep = (i > 0 && i % step === 0) || (i === n - 1 && n > 1)
      if (!keep) return ''
      const anchor = i === n - 1 ? 'end' : 'middle'
      return `<text class="axis-label" x="${x(i).toFixed(1)}" y="${H - 8}" text-anchor="${anchor}">${esc(String(d.day).slice(5))}</text>`
    })
    .join('')

  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc(t('余额与花费趋势'))}" style="--chart-accent:${accent};--chart-accent-dark:${accentDark}">
    ${grid}
    ${bars}
    ${linePaths ? `<path class="line" d="${linePaths}" />` : ''}
    <g class="dots">${dots}</g>
    ${dayLabels}
    ${hits}
  </svg>`
}

function renderOverview() {
  const view = $('#view-overview')
  const scores = state.scores || {}
  const providers = state.providers
  loadOverviewMonitor()
  if (providers.length === 0) {
    overviewSub = '还没有数据'
    setPageSubFor('overview', overviewSub)
    view.innerHTML = `
      <div class="empty">
        <h3>从添加一个中转站开始</h3>
        <p>填上地址和一个 Key，同步模型列表，就能看到跨站比价。</p>
        <button class="primary" data-act="add-provider">${icon('plus')}新增站点</button>
      </div>`
    return
  }

  const issueMap = new Map()
  for (const [offerId, score] of Object.entries(scores)) {
    if (!['degraded', 'unstable', 'stale'].includes(score.status)) continue
    const offer = state.offers.find((o) => o.id === offerId)
    const provider = providers.find((p) => p.id === offer?.providerId)
    if (!provider) continue
    const entry =
      issueMap.get(provider.id) || { name: provider.name, count: 0, reasons: new Set(), severe: false }
    entry.count += 1
    if (score.status === 'unstable') entry.severe = true
    if (score.stale) entry.reasons.add('评分过期')
    if (score.availability !== null && score.availability < 0.8) entry.reasons.add('可用率低')
    if (score.fingerprintRate !== null && score.fingerprintRate < 1) entry.reasons.add('指纹不符')
    if (score.truncationRate !== null && score.truncationRate < 1) entry.reasons.add('输出截断')
    if (score.billingRate !== null && score.billingRate < 1) entry.reasons.add('计费异常')
    issueMap.set(provider.id, entry)
  }
  const issues = [...issueMap.values()]
  const issueRows = (list) =>
    list
      .map(
        (issue) => `
        <div class="notice ${issue.severe ? 'danger' : ''}">
          <span class="name">${esc(issue.name)}</span>
          <span class="desc">${issue.count} 个模型</span>
          <span class="grow"></span>
          <span class="desc">${[...issue.reasons].join(' · ')}</span>
        </div>`,
      )
      .join('')
  const captureRow = overviewCaptureRow()
  const hiddenCount = overviewIssuesOpen ? 0 : Math.max(0, issues.length - OVERVIEW_ISSUE_PREVIEW)
  const issueBlock =
    issues.length === 0
      ? `
    <h3 class="section-title"><span class="s-icon">${icon('alert')}</span>需要关注</h3>
    <div class="notice-list">
      ${captureRow}
      <div class="notice calm">
        <span class="name">一切正常</span>
        <span class="grow"></span>
        <span class="desc">所有探测过的供给都在正常范围</span>
      </div>
    </div>`
      : `
    <h3 class="section-title"><span class="s-icon">${icon('alert')}</span>需要关注（${issues.length} 个站点）</h3>
    <div class="notice-list">
      ${captureRow}
      ${issueRows(overviewIssuesOpen ? issues : issues.slice(0, OVERVIEW_ISSUE_PREVIEW))}
      ${
        hiddenCount > 0
          ? `<button class="notice-more" data-act="overview-issues-toggle">还有 ${hiddenCount} 个站点，展开全部</button>`
          : issues.length > OVERVIEW_ISSUE_PREVIEW
            ? `<button class="notice-more" data-act="overview-issues-toggle">收起</button>`
            : ''
      }
    </div>`

  const rankingMap = new Map((state.siteRanking || []).map((r) => [r.providerId, r]))
  const orderedProviders = [...providers].sort((a, b) => {
    const ra = rankingMap.get(a.id)?.score
    const rb = rankingMap.get(b.id)?.score
    return (rb ?? -1) - (ra ?? -1)
  })
  const siteRows = orderedProviders.map((provider) => {
    const offers = state.offers.filter((o) => o.providerId === provider.id)
    const healthy = offers.filter((o) => scores[o.id]?.routable).length
    const hasQuota = typeof provider.quotaRemaining === 'number'
    const rank = rankingMap.get(provider.id)
    const issue = issueMap.get(provider.id)
    const dotClass = issue ? (issue.severe ? 'red' : 'yellow') : rank ? 'green' : 'gray'
    const scoreCell = rank
      ? `<div class="score-wrap">
           <b>${rank.score}</b>
           <div class="score-bar"><i class="${rank.score >= 80 ? 'good' : rank.score >= 60 ? 'mid' : 'bad'}" style="width:${Math.min(rank.score, 100)}%"></i></div>
         </div>
         <div class="sub">可用 ${Math.round((rank.uptime ?? 0) * 100)}%${
           rank.avgQuality !== null ? ` · 质量 ${rank.avgQuality.toFixed(2)}` : ''
         }${rank.avgTtft ? ` · ${rank.avgTtft}ms` : ''}${rank.probes ? ` · ${rank.probes} 次` : ''}</div>`
      : '<span style="color:var(--faint)">未探测</span>'
    return `
      <tr>
        <td><span class="dot ${dotClass}"></span>${esc(provider.name)}</td>
        <td class="num">${scoreCell}</td>
        <td class="num">${offers.length}</td>
        <td class="num">${healthy ? `<span class="badge ok">${healthy}</span>` : '<span class="badge">0</span>'}</td>
        <td class="num">${hasQuota ? `${priceSym()}${money(dispAmount(provider.quotaRemaining, provider))}` : '<span style="color:var(--faint)">未录入</span>'}</td>
        <td class="num">${state.credentials.filter((c) => c.providerId === provider.id).length}</td>
      </tr>`
  }).join('')

  const summaryIgnored = state.summary.ignoredOfferCount || 0
  overviewSub = `${state.summary.providerTotal ?? state.summary.providerCount} 个站点（在售 ${state.summary.providerCount}） · ${state.summary.offerCount} 条模型供给${
    summaryIgnored > 0 ? `（另有 ${summaryIgnored} 条在忽略名单里）` : ''
  } · ${state.probeTotal} 次探测`
  setPageSubFor('overview', overviewSub)

  view.innerHTML = `
    ${statsHtml()}
    ${headlineSectionHtml()}
    ${overviewCardsHtml()}
    ${overviewBoardsHtml()}
    ${issueBlock}
    <h3 class="section-title">
      <span class="s-icon">${icon('table')}</span>站点速览
      <a class="link" data-goto="providers">全部站点 →</a>
    </h3>
    <div class="table-wrap">
      <table>
        <thead><tr>
          <th>站点</th><th class="num">长期评分</th><th class="num">模型</th><th class="num">健康供给</th>
          <th class="num">余额</th><th class="num">Key</th>
        </tr></thead>
        <tbody>${siteRows}</tbody>
      </table>
    </div>`
}

// --------------------------------------------------------------- 站点视图

const usageCheckResults = {}

/** 分组选择弹窗的状态 */
const groupPicker = {
  providerId: null,
  // 分组是「哪把 Key」的属性，弹窗必须记住是从哪一行点进来的
  credentialId: null,
  loading: false,
  error: null,
  data: null,
  selected: '',
  busy: false,
}

/**
 * 打开「选分组」弹窗：先把该站的分组拉下来，让用户点选，选中再应用。
 *
 * 为什么一定要让用户选：倍率是按分组定的，而「你买的是哪个分组」是商务事实，
 * 工具从 API 里读不出来（Key 只告诉你「能用哪些模型」，不告诉你「属于哪个分组」）。
 */
async function openGroupPicker(providerId, credentialId = null, { fresh = false } = {}) {
  groupPicker.providerId = providerId
  groupPicker.credentialId = credentialId
  groupPicker.loading = true
  groupPicker.error = null
  groupPicker.data = null
  groupPicker.selected = ''
  groupPicker.busy = false
  const modal = $('#group-modal')
  if (modal) modal.hidden = false
  renderGroupModal()

  try {
    const params = new URLSearchParams()
    if (credentialId) params.set('credentialId', credentialId)
    if (fresh) params.set('fresh', '1')
    const query = params.toString() ? `?${params.toString()}` : ''
    const data = await api('GET', `/api/providers/${providerId}/groups${query}`)
    groupPicker.data = data
    const names = data.groups.map((g) => g.name)
    groupPicker.selected = names.includes(data.current) ? data.current : names[0] || ''
  } catch (error) {
    groupPicker.error = error.message
  }
  groupPicker.loading = false
  renderGroupModal()
}

function renderGroupModal() {
  const body = $('#group-modal-body')
  if (!body) return
  paintGroupModal(body)
  translateDom(body)
}

function paintGroupModal(body) {
  if (groupPicker.loading) {
    body.innerHTML = '<p class="hint" style="margin:6px 0">正在从站点读取分组和倍率…</p>'
    return
  }
  if (groupPicker.error) {
    body.innerHTML = `
      <div class="alert danger" style="margin:0 0 12px">
        <div>
          <div class="name">读不到分组</div>
          <div class="desc">${esc(groupPicker.error)}</div>
        </div>
      </div>
      <p class="hint" style="margin:0">读不到也不影响用：可以在下面手动填倍率，或者在「基准价」页直接填价格。</p>
      <div class="group-pick-foot"><span class="grow"></span>
        <button class="ghost" data-act="retry-groups">重试</button>
        <button class="ghost" data-act="close-group-modal">知道了</button>
      </div>`
    return
  }

  const d = groupPicker.data
  if (!d) return

  if (!d.groups.length) {
    body.innerHTML = `
      <div class="alert" style="margin:0 0 12px">
        <div>
          <div class="name">站点没有返回分组</div>
          <div class="desc">这个站的「${d.source === 'channels' ? '可用渠道' : '模型广场'}」里没有分组信息，只能手动填倍率或单价。</div>
        </div>
      </div>
      <div class="group-pick-foot"><span class="grow"></span>
        <button class="ghost" data-act="close-group-modal">知道了</button>
      </div>`
    return
  }

  const provider = state.providers.find((p) => p.id === groupPicker.providerId)
  // 存着的分组名在站点分组表里找不到 = 站方改过分组名。不提示的话用户会以为
  // 「当前」就是这个分组，倍率却始终不生效（价格停在上一次的值上，不报错）
  const staleName = d.current && d.currentKnown === false
  const rows = d.groups
    .map((g) => {
      const on = g.name === groupPicker.selected
      const covered = g.modelCount
      // 分组里具体哪些模型 → 悬停就能看。以前只给一个数字，每个分组都是同一个数，
      // 根本看不出「GM1 里到底有没有 Deepseek」
      const names = Array.isArray(g.models) ? g.models : []
      const namesTitle = names.length ? ` title="${esc(names.join('、'))}"` : ''
      return `
        <label class="${on ? 'on' : ''}" data-act="pick-group" data-pick-group="${esc(g.name)}"${namesTitle}>
          <input type="radio" name="pick-group" value="${esc(g.name)}" ${on ? 'checked' : ''} />
          <span class="gname">${esc(groupDisplay(groupPicker.providerId, g.name))}${g.isCurrent ? ' <span class="badge">当前</span>' : ''}</span>
          <span class="grate">${g.rate === null ? '—' : `×${g.rate}`}</span>
          <span class="gcount">${covered} 个模型</span>
        </label>`
    })
    .join('')

  const noRate = d.groups.every((g) => g.rate === null)
  // 多 Key 时一定要写清「这次改的是哪一把」，否则用户会以为改错了 Key
  const keyLine = d.credentialLabel
    ? `<b>${esc(d.credentialLabel)}</b> 这把 Key${d.keyCount > 1 ? `（该站共 ${d.keyCount} 把）` : ''}`
    : ''
  body.innerHTML = `
    <p class="hint" style="margin:0 0 4px"
      title="${esc(`选你实际买的那个分组，倍率会立刻填到这把 Key 对应的模型上，比价和决策页同步更新。${keyLine ? '下面选的分组只作用于它，不会动其它 Key。' : ''}`)}">
      <b>${esc(provider?.name || '')}</b> ${d.groups.length} 个分组（${d.source === 'channels' ? '可用渠道' : '模型广场'}）${keyLine ? ` · 只作用于 ${keyLine}` : ''}</p>
    ${noRate ? '<p class="hint" style="color:var(--warn);margin:6px 0 0">这个站没公布倍率，只能填绝对价。选完会按原价填入。</p>' : ''}
    ${
      staleName
        ? `<div class="alert" style="margin:8px 0 0">
            <div>
              <div class="name">当前保存的分组名，站点上已经没有了</div>
              <div class="desc">存的是「${esc(groupDisplay(groupPicker.providerId, d.current))}」。站方改过分组名之后，倍率就查不到了，价格会停在上一次的值上。
              在下面重新选一次正确的分组（鼠标悬停能看到每个分组里有哪些模型）。</div>
            </div>
          </div>`
        : ''
    }
    <div class="group-pick">${rows}</div>
    <div class="group-pick-foot">
      <span class="hint" style="margin:0">选中的分组会记在这把 Key 上，下次不用再选</span>
      <span class="grow"></span>
      <button class="ghost" data-act="close-group-modal">取消</button>
      <button class="primary" data-act="apply-group" ${groupPicker.busy ? 'disabled' : ''}>
        ${groupPicker.busy ? '应用中…' : '应用倍率'}
      </button>
    </div>`
}

/**
 * 只更新选中态，不重建整个列表。
 *
 * 分组动辄二三十个，重渲染会把滚动位置弹回顶部——用户好不容易滚到 GM2，
 * 一选就跳回最上面，等于白找。所以选中态就地改。
 */
function markSelectedGroup() {
  const pick = document.querySelector('.group-pick')
  if (!pick) return
  for (const label of pick.children) {
    const on = label.dataset.pickGroup === groupPicker.selected
    label.classList.toggle('on', on)
    const radio = label.querySelector('input')
    if (radio) radio.checked = on
  }
}

/** 应用选中分组的倍率 */
async function applyPickedGroup(button) {
  const providerId = groupPicker.providerId
  if (!providerId) return
  groupPicker.busy = true
  renderGroupModal()
  try {
    const result = await api('POST', `/api/providers/${providerId}/apply-group`, {
      group: groupPicker.selected,
      credentialId: groupPicker.credentialId || undefined,
    })
    state = result
    const modal = $('#group-modal')
    if (modal) modal.hidden = true
    groupPicker.busy = false
    render()

    const r = result.groupResult
    // 多 Key 时必须点名改的是哪一把，否则用户分不清「第二把改了，第一把怎么没变」
    const keyPrefix = r.credentialLabel ? `${r.credentialLabel}：` : ''
    const displayGroup = r.group ? groupDisplay(providerId, r.group) : '未指定分组'
    const parts = [`${keyPrefix}「${displayGroup}」已应用`]
    if (r.rate !== null) parts.push(`倍率 ×${r.rate}`)
    parts.push(`${r.updated} 个模型`)
    // 分组删掉后重新导入：这个 Key 名下已经没有供给行，后端会按它重新拉一次模型
    if (r.resynced) parts.push(`重新拉回 ${r.resynced} 个模型`)
    // 按次计费的模型单价是「每次多少元」，和 token 口径分开报，免得用户以为漏了
    if (r.viaPercall) parts.push(`其中 ${r.viaPercall} 个按次计费`)
    if (r.unmatched?.length) parts.push(`${r.unmatched.length} 个未匹配`)
    toast(parts.join('，'))
    if (r.groupUnknown) {
      setTimeout(
        () =>
          toast(
            `「${displayGroup}」不在站点现在的分组列表里，倍率对不上，价格没有改动。站方多半改过分组名，去「选分组」重新选一次。`,
            true,
          ),
        1700,
      )
    }
    if (r.resyncError) {
      setTimeout(
        () =>
          toast(
            `分组已记在这把 Key 上，但拉模型失败：${r.resyncError}。点「一键同步」可以再试一次。`,
            true,
          ),
        1700,
      )
    }
    if (r.missingBench?.length) {
      setTimeout(
        () =>
          toast(
            `${r.missingBench.length} 个模型缺基准价，已按站点原价直接填。去「基准价」页核对，才能用倍率统一调整。`,
            true,
          ),
        1700,
      )
    }
  } catch (error) {
    groupPicker.busy = false
    renderGroupModal()
    toast(error.message, true)
  }
}

/**
 * 扣费核验：把「我们本地算的 token」和「站点上报的 token」摆在一起。
 *
 * 这才是能抓虚报的地方——站点虚报 prompt_tokens 时，我们的 usage 会跟着虚报，
 * 拿它和站点账单比永远一致；只有本地按请求体重新数一遍才有对照价值。
 */
function renderUsageCheck(providerId) {
  const check = usageCheckResults[providerId]
  if (!check) return ''
  const est = check.estimate || {}
  const verify = check.verify || {}
  const site = verify.site || null
  const samples = verify.samples || []
  const suspicious = samples.filter((x) => x.suspicious)

  const pct = (reported, local) => {
    if (!local || !reported) return ''
    const diff = (reported / local - 1) * 100
    return `${diff > 0 ? '+' : ''}${diff.toFixed(0)}%`
  }
  const toneOf = (reported, local) => {
    if (!local || !reported) return ''
    const ratio = reported / local
    return ratio > 2 ? 'danger' : ratio > 1.5 ? 'warn' : ''
  }

  const comparable = samples.filter((x) => typeof x.local === 'number' && x.local > 0)
  const sampleRows = comparable.slice(0, 8).map((x) => `
    <tr>
      <td class="mono" style="font-size:11px">${fmtDateTime(x.at)}</td>
      <td class="mono" style="font-size:11px">${esc(x.modelKey || '—')}</td>
      <td class="num">${x.local === null ? '—' : formatTokens(x.local)}</td>
      <td class="num">${x.reported === null ? '—' : formatTokens(x.reported)}</td>
      <td class="num ${toneOf(x.reported, x.local)}">${pct(x.reported, x.local) || '—'}</td>
    </tr>`).join('')

  return `
    <div class="keylist" style="border-top:1px solid var(--border);padding-top:10px">
      <div class="keyrow" style="border:none;padding-bottom:4px">
        <span style="color:var(--muted);font-size:12px">扣费核验</span>
        <span class="grow"></span>
        ${suspicious.length
          ? `<span class="badge danger">${suspicious.length} 条上报异常</span>`
          : comparable.length
            ? '<span class="badge ok">样本正常</span>'
            : '<span class="badge">还没有样本</span>'}
      </div>
      ${check.error ? `<div class="hint" style="padding:2px 0 6px">没拉到站方数据：${esc(check.error)}</div>` : ''}
      <div style="font-size:12px;line-height:1.9;padding:2px 0 4px">
        <div>我们记录的网关用量：<b>${priceText(est.cost)}</b>
          <span style="color:var(--faint)">（${est.requests || 0} 次 · 输入 ${formatTokens(est.input)} / 输出 ${formatTokens(est.output)}）</span></div>
        ${site ? `<div style="color:var(--muted)">站点全站账单：<b>${site.actualCost === null ? '—' : priceText(site.actualCost * siteUnitCny((state.providers || []).find((x) => x.id === providerId)))}</b>
          <span style="color:var(--faint)">（${site.requests ?? '—'} 次请求${site.truncated ? '，有明细未拉全' : ''}${site.fetchedAt ? ` · 截至 ${hmText(site.fetchedAt)}` : ''}）</span></div>` : ''}
      </div>
      ${comparable.length ? `
      <table class="mini-table" style="margin-top:6px">
        <thead><tr><th>时间</th><th>模型</th><th class="num">本地估算</th><th class="num">站点上报</th><th class="num">偏差</th></tr></thead>
        <tbody>${sampleRows}</tbody>
      </table>
      <div class="hint" style="margin:6px 0 0">
        本地估算 = 按请求体重新数的 token；站点上报 = 上游返回的 prompt_tokens。
        偏差超过 +100% 会标红——那说明站点在多算你的输入。缓存命中多时本地估算偏高是正常的（本地数不出缓存）。
      </div>` : '<div class="hint" style="padding:2px 0 6px">还没有样本：网关转发 20 次成功请求后会开始抽样。</div>'}
      <details style="margin-top:6px">
        <summary style="cursor:pointer;font-size:11px;color:var(--faint)">站点原始返回</summary>
        <pre class="raw-box">${esc(JSON.stringify(check.raw ?? null, null, 2))}</pre>
      </details>
    </div>`
}

/** 站点卡列表的 HTML（监控页专用；「站点」视图已并入监控页） */
function providersHtml({ withForm = true, panel = '', actions = '' } = {}) {
  const addForm = withForm ? $('#tpl-add-provider').innerHTML : ''

  if (state.providers.length === 0) {
    // 空状态也必须给出 actions（里面有「新增站点」按钮）：此前直接 return，
    // 按钮被丢掉，刚 clone 完的用户看到「还没有站点」却点不了任何东西
    return `
      ${actions ? `<div class="sync-actions" style="margin-bottom:12px">${actions}</div>` : ''}
      <div class="empty">
        <h3>还没有站点</h3>
        <p>先添加一个中转站，填上它的地址和一个 Key，就能拉取模型列表开始比价。</p>
        <button class="primary" data-act="add-provider">${icon('plus')}新增站点</button>
      </div>
      ${addForm}`
  }

  const query = siteQuery.trim().toLowerCase()
  // 暂停的站点不占正常列表的位置：统一收进翻页右侧的「暂停站点」抽屉。
  // 列表、搜索、分页只算在役站，免得暂停站把第一页挤满、搜一个站还要翻页。
  const activeProviders = state.providers.filter((p) => !p.paused)
  const pausedProviders = state.providers.filter((p) => p.paused)
  const matched = query
    ? activeProviders.filter(
        (p) => p.name.toLowerCase().includes(query) || String(p.baseUrl || '').toLowerCase().includes(query),
      )
    : activeProviders
  const pageCount = Math.max(1, Math.ceil(matched.length / SITE_PAGE_SIZE))
  sitePage = Math.min(Math.max(1, sitePage), pageCount)
  const visibleProviders = matched.slice((sitePage - 1) * SITE_PAGE_SIZE, sitePage * SITE_PAGE_SIZE)

  const cards = visibleProviders.map((p) => {
    const keys = state.credentials.filter((c) => c.providerId === p.id)
    // 全局名次（不按当前分页/搜索算），上下移动就是和相邻名次换位
    const rank = (state.providers || []).findIndex((item) => item.id === p.id) + 1
    const total = (state.providers || []).length
    const offers = state.offers.filter((o) => o.providerId === p.id)
    // 定价是数据维护，不能按「能不能路由」过滤：忽略/暂停的模型也要算进来，
    // 否则点一次「忽略全部」，定价卡就变成 0 / 0。modelsByGroup 是全量台账。
    const siteModels = Object.values(state.modelsByGroup?.[p.id] || {}).flat()
    const pricingTotal = siteModels.length || offers.length
    const pricingPriced = siteModels.length
      ? siteModels.filter((m) => m.ratio !== null || m.inCny !== null || m.outCny !== null || m.callCny !== null).length
      : offers.filter((o) => o.inPrice !== null || o.outPrice !== null || o.ratio !== null).length
    // 余额是站点级的：一个后台账号一套，跟下面挂几个 Key 无关
    const hasQuota = typeof p.quotaRemaining === 'number'
    // 余额是站点级「额度数值」，折真实人民币只乘站点单价（充值汇率），不乘市场汇率
    const quota = hasQuota ? p.quotaRemaining * siteUnitCny(p) : 0
    const tokenDead = p.tokenStatus === 'invalid'
    const balanceError = p.balanceSyncError || tokenDead
    // 不再单独占一行：余额旁的「未更新」徽章 + 长期验证里的「已失效」已经说明了，
    // 详情（上次成功时间、后端原文）收进徽章的 title。
    const balanceNotice = ''

    // 中转站的倍率按「分组」定，不是按模型——所以按分组给一个批量入口。
    // 倍率归并结果（统一/混合/站点值）算一次，分组胶囊与「分组倍率」弹窗共用，两边口径一致。
    // Key 上的分组也收进来：Key 选了分组但还没同步过模型时，这一行仍是可删的分组
    // （只是 0 个模型）——否则这种分组在界面上没有任何删它的入口
    const groupNames = [...new Set([
      ...offers.map((o) => o.group || ''),
      ...keys.map((k) => k.group || '').filter(Boolean),
    ])]
    // 同色的分组排在一起（颜色来自厂牌聚合），颜色内再按名字排
    groupNames.sort(
      (a, b) =>
        String(groupChipOf(p.id, a) || '').localeCompare(String(groupChipOf(p.id, b) || '')) ||
        a.localeCompare(b),
    )
    const groupStats = new Map(groupNames.map((groupName) => {
      const groupOffers = offers.filter((o) => (o.group || '') === groupName)
      // 模型数取台账全量（含被忽略的）：这里显示的数要和「点开分组看到的清单」对得上，
      // 用 filtered offers 的话，忽略了一堆模型的站会出现「1 个模型」却点开一堆。
      // 倍率同理：被整组忽略时 offers 里一条都不剩，只按 offers 算会让外层胶囊丢掉倍率、
      // 和内层清单里的 ×1.5 对不上；优先用全量台账，只在 Key 上有、还没同步过模型的分组再退回 offers。
      const listed = state.modelsByGroup?.[p.id]?.[groupName]
      const rows = Array.isArray(listed) && listed.length ? listed : groupOffers
      const ratioValues = new Set(rows.map((o) => (o.ratio === null || o.ratio === undefined ? '' : String(o.ratio))))
      const siteRatios = new Set(
        rows.map((o) => (o.siteRatio === null || o.siteRatio === undefined ? '' : String(o.siteRatio))),
      )
      return [groupName, {
        count: Array.isArray(listed) ? listed.length : groupOffers.length,
        uniform: ratioValues.size === 1 ? [...ratioValues][0] : '',
        mixed: ratioValues.size > 1,
        siteRatio: siteRatios.size === 1 ? [...siteRatios][0] : '',
        custom: rows.some((o) => o.ratioSource === 'custom'),
        chipClass: groupChipOf(p.id, groupName),
      }]
    }))
    // 分组胶囊按卡片可用高度自动收放：放得下就全铺，放不下就折成「还有 N 个」。
    // 固定 3 行高度（见 .prov-group-chips 的 max-height），下面的 6 个操作按钮
    // 永远贴在卡片底部，不再被分组数量把位置顶来顶去。
    const chipsOpen = openGroupChips.has(p.id)
    const chipsShown = groupNames
    const chipOf = (g) => {
      const st = groupStats.get(g) || {}
      // 倍率统一才敢标（混合分组标「混合」，未填只显示名字）——数字色是折扣语义
      const tag = st.mixed
        ? `<span class="chip-note">${t('混合')}</span>`
        : st.uniform !== '' && st.uniform !== undefined
          ? `<span class="ratio-tone ${ratioToneClass(st.uniform)}">×${esc(st.uniform)}</span>`
          : ''
      // 胶囊本身就是入口：点开弹出这个分组的模型清单。
      // 用 span + role 而不是 button，是因为里面还要嵌一个「删分组」按钮（button 不能套 button），
      // 点删除键时 closest('[data-act]') 命中的是里面的按钮，不会误开弹窗。
      const chipAlias = g ? groupAliasOf(p.id, g) : ''
      return `<span class="group-chip ${st.chipClass || ''}${g ? ' ga-editable' : ''}" role="button" tabindex="0" data-act="open-group-models" data-provider="${esc(p.id)}" data-group="${esc(g)}" title="${esc(
        g
          ? chipAlias
            ? t('原名：{name} · 点开看这个分组里的模型；点铅笔改名', { name: g })
            : t('点开看这个分组里的模型；点铅笔改名')
          : t('点开看这个分组里的模型'),
      )}"><span class="ga-name">${g ? esc(chipAlias || g) : t('未指定')}</span>${chipAlias ? '<i class="ga-dot"></i>' : ''}${tag}${
        g
          ? `<button type="button" class="ga-edit" data-act="rename-group" data-provider="${esc(p.id)}" data-group="${esc(g)}" title="${esc(t('改这个分组的显示名（只改显示，内部仍用原名）'))}">✎</button><button class="chip-x" data-act="del-group" data-provider="${esc(p.id)}" data-group="${esc(g)}" title="删掉这个分组（Key 保留，可重新导入）">${icon('trash')}</button>`
          : ''
      }</span>`
    }
    // 数量和是否显示由渲染后的 fitGroupChips 按实际高度算（这里先放一个占位）
    const moreChipHtml = groupNames.length
      ? `<button class="group-chip group-chip-more" data-act="toggle-group-chips" data-provider="${esc(p.id)}" title="${esc(
          t('点开看全部分组'),
        )}" hidden>${t('还有 0 个')}</button>`
      : ''
    const groupRows = [...groupStats.entries()].map(([groupName, st]) => {
      const { uniform, mixed, siteRatio, custom } = st
      return `
        <div class="keyrow" data-group-ratio="${esc(groupName)}">
          <span>${groupName ? groupChipHtml(p.id, groupName, { editable: true }) : '<span style="color:var(--faint)">未指定分组</span>'}</span>
          <button class="ghost tiny gs-count" data-act="open-group-models" data-provider="${esc(p.id)}" data-group="${esc(groupName)}" title="${esc(
            t('点开看这个分组里的模型'),
          )}">${st.count} 个模型</button>
          <span class="grow"></span>
          ${mixed ? '<span style="color:var(--warn);font-size:11px">混合</span>' : ''}
          ${
            custom
              ? '<span class="badge warn">自定义</span>'
              : siteRatio !== ''
                ? '<span class="badge">站点值</span>'
                : ''
          }
          ${
            siteRatio !== ''
              ? `<span style="color:var(--faint);font-size:11px">站点 <span class="ratio-tone ${ratioToneClass(siteRatio)}">×${esc(siteRatio)}</span></span>`
              : ''
          }
          ${
            st.count === 0
              ? `<span style="color:var(--faint);font-size:11px">${t('还没同步过模型，先去「一键同步」')}</span>`
              : `<input type="number" step="0.01" min="0" placeholder="倍率" value="${uniform}" data-act="group-ratio" style="width:86px" title="改这里就是自定义倍率，不影响站点原始值" />`
          }
          ${
            custom
              ? `<button class="ghost tiny" data-act="restore-ratio" data-group="${esc(groupName)}" title="恢复成站点公布的倍率">恢复</button>`
              : ''
          }
          ${
            groupName
              ? `<button class="ghost danger tiny" data-act="del-group" data-group="${esc(groupName)}" title="删掉这个分组（该分组下的模型记录删掉；挂在这个分组上的 Key 保留，之后在 Key 那行点「选分组」可以重新导入）">删除</button>`
              : ''
          }
        </div>`
    }).join('')
    const hasCustom = offers.some((o) => o.ratioSource === 'custom')

    const kindMeta = ID_PROVIDER_KIND[p.kind] || null
    const kindText = kindMeta?.label || ''
    // 这个站有多少模型落在免费池里（后端算好名字，这里只数）
    const freeNames = Array.isArray(p.freeModels) ? p.freeModels : []
    // 告警阈值是**真实人民币**，余额是站内额度：余额先乘站点单价折成人民币，阈值原样
    // 以前两边同乘站点单价，¥7=1 单位的站（格子API）阈值会被放大成 ¥10.5、
    // 余额 ¥7 反而报「低于阈值」——充完钱还是红的。
    const warnUsd = Number(state.settings.balanceWarnUsd ?? state.settings.balanceWarnCny) || 0
    const warnCny = warnUsd
    const statusBadge = hasQuota
      ? balanceBadge(quota, warnCny, Boolean(p.balanceDepleted))
      : '<span class="badge">余额未录入</span>'
    // 赠金（Sub2API 的「赠送额度」）：quotaRemaining 里已经含它，这里只把
    // 「其中多少是赠金、什么时候到期」说清楚——否则「余额 0 却还能用」看着像 bug
    const giftAmount = p.giftBalance === null || p.giftBalance === undefined ? NaN : Number(p.giftBalance)
    const giftText =
      Number.isFinite(giftAmount) && giftAmount > 0
        ? `${priceSym()}${money(dispAmount(giftAmount, p))}`
        : ''
    const giftHint = giftText
      ? `<span class="hint" title="${esc(
          t('余额里含赠金 {amount}，{date} 到期。赠金按站点自己的规则抵扣，到期后自动失效。', {
            amount: giftText,
            date: p.giftExpiry ? fmtDateTime(p.giftExpiry) : t('没有固定到期日'),
          }),
        )}">${t('其中赠金 {amount}', { amount: giftText })}</span>`
      : ''

    return `
      <div class="card prov-card${p.paused ? ' is-paused' : ''}" data-provider="${esc(p.id)}" data-has-token="${p.hasAdminToken ? '1' : '0'}">
        <div class="prov-head">
          <div class="prov-id">
            ${loginLightDot(p)}
            <b title="${esc(
              kindText
                ? t('{name} · 系别：{kind}（{src}）', {
                    name: p.name,
                    kind: kindText,
                    src: p.kindSource === 'manual' ? t('手动设置') : t('自动探测'),
                  })
                : p.name,
            )}">${esc(p.name)}</b>
            <span class="price-drift-dot" data-drift="${esc(p.id)}" hidden title="${esc(t('近 7 天有调价'))}"></span>
            ${(p.siteUrl || siteOrigin(p.baseUrl)) ? `<a class="icon-btn prov-open" href="${esc(p.siteUrl || siteOrigin(p.baseUrl))}" target="_blank" rel="noreferrer" title="${t('打开站点后台')}">${icon('external')}</a>` : ''}
            ${
              freeNames.length
                ? `<span class="badge prov-free" title="${esc(t('免费模型：{list}', { list: freeNames.join('、') }))}">${icon('gift')}${t('免费 {n}', { n: freeNames.length })}</span>`
                : ''
            }
            ${p.paused ? `<span class="badge warn">${t('已暂停')}</span>` : ''}
          </div>
          <div class="prov-head-right">
            <span class="hint">${p.quotaUpdatedAt ? agoText(p.quotaUpdatedAt) : '还没同步过'}</span>
            <span class="edit-warn prov-warn-head" data-act="edit-warn" data-provider="${esc(p.id)}"
              title="${esc(t('余额阈值：全站统一一条线，按站内额度单位计；点击修改，0 = 关闭告警'))}">${t('阈值')} ${warnUsd > 0 ? `${priceSym()}${money(dispPrice(warnCny))}` : t('关')}</span>
            <span class="prov-pri" draggable="true" data-provider="${esc(p.id)}" title="${t('拖动这张卡片调整顺序')}">
              <span class="prov-pri-no">${rank}</span>
              <span class="prov-pri-grip">${icon('grip')}</span>
            </span>
            <button class="icon-btn prov-pause" data-act="prov-toggle-pause" data-provider="${esc(p.id)}" title="${p.paused ? t('恢复这个站点') : t('暂停这个站点：不进比价、决策、探针和同步')}">${p.paused ? icon('play') : icon('pause')}</button>
            <button class="icon-btn prov-del-icon" data-act="del-provider" title="${t('删除站点')}">${icon('trash')}</button>
          </div>
        </div>

        ${balanceNotice}
        <div class="prov-tiles prov-tiles--duo">
          <div class="prov-tile-duo" data-provider="${esc(p.id)}">
            <div>
              <span class="k">${t('余额')} ${statusBadge}${
                balanceError
                  ? ` <span class="badge warn" title="${esc([
                      hasQuota ? '当前显示上次记录' : '余额未读取',
                      p.balanceSyncError || (tokenDead ? '后台令牌已失效' : ''),
                      p.quotaUpdatedAt ? `上次成功：${fmtDateTime(p.quotaUpdatedAt)}` : '',
                    ].filter(Boolean).join('；'))}">未更新</span>`
                  : ''
              }</span>
              <b class="edit-warn" data-act="prov-read-balance" data-provider="${esc(p.id)}" title="${esc(t('点这里重新读一次余额（充值后读完，探底离场的站当场回场）'))}">${hasQuota ? `${priceSym()}${money(dispAmount(p.quotaRemaining, p))}` : '—'}</b>
              ${giftHint}
            </div>
          </div>
          <div>
            <button class="tile-feature" data-act="open-pricing-sheet" data-provider="${esc(p.id)}" title="${esc(t('点这里改每个模型的价格：没定价的排最前面，点数字或横杠就能填'))}">
              <span class="k">${t('定价修改')}</span>
              <b>${pricingPriced} <span class="of">/ ${pricingTotal}</span></b>
            </button>
          </div>
          <div>
            <span class="k">Key</span>
            <b>${keys.length} <span class="of">把</span></b>
          </div>
        </div>

        ${(() => {
          // 卡片只放结论：自动续期这一格与续期弹窗同一套状态口径，细节点「续期」弹窗
          // 已人工标注验证码类型的站，把标注并进 title
          const captchaMark = p.captchaKind ? `已标注验证码类型：${captchaKindInfo(p.captchaKind).label}` : ''
          const guide = renewalGuide(p)
          const tileTitle = [guide.title, guide.why, captchaMark].filter(Boolean).join(' / ')
          return `<div class="prov-tiles">
          <div class="lt-wide renewal-tile" title="${esc(tileTitle)}">
            ${renewalTile(p)}
          </div>
        </div>`
        })()}

        <div class="prov-groups">
          <span class="k">${groupNames.length ? `${groupNames.length} 个分组` : '还没有分组'}</span>
          <span class="prov-group-chips${chipsOpen ? ' is-open' : ''}">
            ${chipsShown.map(chipOf).join('')}
            ${moreChipHtml}
          </span>
        </div>

        <div class="prov-actions">
          <button data-act="open-login" title="登录站点账号 / 导入令牌">${icon('key')}登录</button>
          <button data-act="prov-sync-all" title="模型、分组、价格、密钥，一键同步">${icon('refresh')}一键同步</button>
          <button data-act="prov-panel" data-panel="keys">${icon('key')}密钥</button>
          <button data-act="open-rate-check" data-provider="${esc(p.id)}" title="核对每个分组：站点公布的倍率 vs 你实际应用的倍率，是否一致、各有多少模型">${icon('columns')}倍率核对</button>
          <button data-act="open-site-catalog" data-provider="${esc(p.id)}" title="站点定价：把站点公布的分组、模型和单价拉过来，按 平台 → 分组 → 模型 浏览">${icon('table')}站点定价</button>
          <button data-act="usage-check" title="用管理令牌拉站方用量，和我们的估算对比">${icon('receipt')}用量核对</button>
        </div>

        <div class="prov-detail" hidden>
        <div data-pane="keys">
        ${
          keys.length === 0
            ? ''
            : (() => {
                const checked = keys.filter((k) => keyChecked.has(k.id)).length
                return `<div class="key-bulkbar">
                  <label class="hint"><input type="checkbox" data-key-check-all ${checked === keys.length ? 'checked' : ''} /> ${t('全选')}</label>
                  <span class="hint" data-key-checked-count>${t('已选 {n} 把', { n: checked })}</span>
                  <button class="ghost tiny" data-act="del-keys-selected" ${checked ? '' : 'disabled'}>${t('删除所选')}</button>
                  <button class="ghost tiny danger" data-act="del-keys-selected-remote" ${checked ? '' : 'disabled'} title="${esc(t('同时从站点后台删除这些 Key；按完整 Key / 尾号精确匹配令牌，匹配不到就不动站点'))}">${t('删除所选并删站点令牌')}</button>
                  <button class="ghost tiny danger" data-act="del-keys-all">${t('全部删除')}</button>
                </div>`
              })()
        }
        <div class="keylist">
          ${keys.length === 0 ? '<div class="hint">还没有 Key，加一个才能拉模型。</div>' : keys.map((k) => {
            return `
            <div class="keyrow" data-credential="${esc(k.id)}">
              <input type="checkbox" class="key-check" data-key-check="${esc(k.id)}" ${keyChecked.has(k.id) ? 'checked' : ''} aria-label="${esc(t('选中这把 Key'))}" />
              <span class="key-cdk">
                <button class="tail key-reveal" data-act="reveal-key" data-credential="${esc(k.id)}"
                  title="${esc(t('点一下复制完整 Key（不在界面上明文显示）'))}">sk-••••${esc(k.tail || '????')}</button>
                <button class="chip-x key-del" data-act="del-key" title="${esc(t('删除这把 Key'))}">${icon('trash')}</button>
              </span>
              <button class="ghost tiny group-chip ${groupChipOf(p.id, k.group)}" data-act="open-group-picker" title="${k.group ? esc(k.group === groupDisplay(p.id, k.group) ? t('这把 Key 属于这个分组，点这里换') : t('原名：{name} · 点这里换', { name: k.group })) : t('还没选分组，点这里选（会顺便把倍率填好）')}">
                ${k.group ? esc(groupDisplay(p.id, k.group)) : t('选分组')}
              </button>
              <span class="grow"></span>
              <button class="key-label key-label-edit" data-act="edit-key-label" data-credential="${esc(k.id)}"
                data-label="${esc(k.label || '')}" title="${esc(t('点击改这把 Key 的名字'))}">${esc(k.label || '默认')}</button>
            </div>`
          }).join('')}
          <form class="inline-form" data-form="add-key" style="order:-2">
            <input name="label" placeholder="标签" />
            <input name="secret" placeholder="sk-... 粘贴完整 Key" autocomplete="off" required />
            <button type="submit">添加 Key</button>
          </form>
          <details class="token-advanced" style="order:-1;margin:6px 0 2px">
            <summary>${t('高级：自定义 API 端点')}</summary>
            <form class="inline-form" data-form="api-base" data-provider="${p.id}" style="margin-top:8px">
              <input name="apiBase" value="${esc(p.apiBase || p.baseUrl || '')}" placeholder="https://api.example.com/v1"
                style="flex:1" title="真正发请求的地址（多数中转站是网站地址 + /v1）。和 Key 无关，整站共用一个" />
              <button type="submit">存端点</button>
            </form>
            <p class="hint" style="margin:6px 0 0">${t('只有站点「网站地址」和工作地址不同的时候才需要改；多数站保持默认即可。')}</p>
          </details>
          ${p.hasAdminToken ? '' : `<div class="hint" style="margin-top:2px">
            ${t('「令牌」在站点卡片上（不在 Key 上）——它是站点后台的登录凭证，一个后台账号填一次，整站通用。获取：登录后台 → F12 → Network → 点任意 <code>/api/v1/</code> 请求 → 复制 Request Headers 里的 <code>Authorization</code>（去掉 <code>Bearer </code> 前缀）。令牌会过期，失效后重新复制。')}
          </div>`
          }
        </div>
        </div>
        ${groupRows ? `
        <div data-pane="rates" class="keylist" style="border-top:1px solid var(--border);padding-top:10px">
          <div class="keyrow" style="border:none;padding-bottom:2px">
            <span style="color:var(--muted);font-size:12px">分组倍率</span>
            <span class="grow"></span>
            ${
              hasCustom
                ? `<button class="ghost tiny" data-act="restore-ratio-all" title="把这个站所有自定义倍率改回站点公布的值">全部恢复为站点值</button>`
                : '<span style="color:var(--faint);font-size:11px">改一次，该分组所有模型一起变</span>'
            }
          </div>
          ${groupRows}
        </div>` : ''}
        <div data-pane="usage">${renderUsageCheck(p.id)}</div>
        </div>
      </div>`
  }).join('')

  // 站点多了以后一屏放不下：搜索 + 分页（每页 9 张，和 upstream-ops 一样）
  // 翻页信息跟着搜索框走，不单独占一行
  const pager = `<span class="site-pager">
      <span class="hint range">${t('显示 {from}-{to}，共 {n} 个', {
        from: matched.length ? (sitePage - 1) * SITE_PAGE_SIZE + 1 : 0,
        to: Math.min(sitePage * SITE_PAGE_SIZE, matched.length),
        n: matched.length,
      })}</span>
      <button class="ghost tiny" data-act="site-page" data-page="${sitePage - 1}" ${sitePage <= 1 ? 'disabled' : ''}>上一页</button>
      <span class="hint">${t('{a} / {b}', { a: sitePage, b: pageCount })}</span>
      <button class="ghost tiny" data-act="site-page" data-page="${sitePage + 1}" ${sitePage >= pageCount ? 'disabled' : ''}>下一页</button>
      <button class="ghost tiny" data-act="toggle-paused-sites" title="${esc(t('已暂停的站点不进比价/决策/探针/同步，点这里集中查看或恢复'))}">${t('暂停站点')} ${pausedProviders.length ? `(${pausedProviders.length})` : ''}</button>
    </span>`

  // 头部两行：标题 + 说明 / 右侧「配置卡 + 按钮组」；第二行搜索框 + 分页
  const header = state.providers.length > 0
    ? `<div class="sites-head">
        <div class="sites-bar">
          <input id="site-search" type="search" placeholder="${t('搜索站点名或地址')}" value="${esc(siteQuery)}" />
          ${pager}
          <span class="grow"></span>
          ${panel}
          <div class="sites-actions">${actions}</div>
        </div>
      </div>`
    : ''

  return `
    ${header}
    <div class="drop-zone" data-drop="prev" ${sitePage <= 1 ? 'hidden' : ''}>${t('放到上一页')}</div>
    <div class="site-cards">${matched.length ? cards : `<div class="empty small"><p>${t('没有匹配的站点。')}</p></div>`}</div>
    <div class="drop-zone" data-drop="next" ${sitePage >= pageCount ? 'hidden' : ''}>${t('放到下一页')}</div>
    ${pausedSitesDrawer(pausedProviders)}
    ${addForm}`
}

/** 同步设置面板与「立即同步 / 新增站点」按钮：renderMonitor 与 refreshSiteCards
 *  共用——此前 refreshSiteCards（搜索/翻页局部重绘）不带这两块，搜索一敲字面板就消失 */
function syncPanelHtml(data = monitorData || {}) {
  // 间隔可改（默认 10 分钟）。值优先取监控接口，接口还没回来时退回 state，
  // 两处都缺才用默认——否则首屏会闪一个空框
  const intervalValue =
    data.settings?.monitorIntervalMinutes ?? state?.settings?.monitorIntervalMinutes ?? MONITOR_INTERVAL_DEFAULT
  return `
    <div class="sync-panel">
      <label class="sync-interval" title="${esc(t('自动同步间隔（分钟）：只读站点账户余额，不烧 token；0 = 关闭自动同步'))}">
        <span>${t('同步')}</span>
        <input type="number" min="0" max="1440" step="1" id="monitor-interval"
          aria-label="${esc(t('自动同步间隔（分钟）'))}"
          value="${esc(String(intervalValue))}" />
        <span class="sync-interval-unit">${t('分钟')}</span>
      </label>
    </div>`
}

function syncActionsHtml() {
  return `
    <button data-act="monitor-collect">${icon('refresh')}立即同步</button>
    <button class="primary" data-act="add-provider">${icon('plus')}新增站点</button>
    <span class="export-wrap"><button data-act="export-menu" title="${esc(t('导出用量 / 路由历史 / 故障 / 探针 / 供给（CSV 或 JSON）'))}">${icon('table')}${t('导出')}</button></span>`
}

/**
 * 分组胶囊按实际高度自动收放：放得下就全铺，放不下就把多出来的折进「还有 N 个」。
 * 依赖 DOM 布局（宽度定了才知道一行能放几个），所以必须在 innerHTML 之后跑。
 */
// 字体晚到、窗口改宽、网格行高变化都会让第一次量出来的高度不准；
// 折叠后再量一遍，避免胶囊被裁掉却没有「还有 N 个」入口。
let groupChipsRefitTimer = null
function refitGroupChipsSoon(root = document) {
  clearTimeout(groupChipsRefitTimer)
  groupChipsRefitTimer = setTimeout(() => fitGroupChips(root), 120)
}

function fitGroupChips(root) {
  for (const box of root.querySelectorAll('.prov-group-chips')) {
    // 还没完成布局（display:none / 高度为 0）时不要下结论：等下一轮再量
    if (!box.getClientRects().length || box.clientHeight === 0) continue
    const more = box.querySelector('.group-chip-more')
    const chips = [...box.querySelectorAll('.group-chip:not(.group-chip-more)')]
    if (!chips.length) continue
    const open = box.classList.contains('is-open')
    for (const chip of chips) chip.hidden = false
    if (open) {
      if (more) {
        more.hidden = false
        more.textContent = '收起'
      }
      continue
    }
    if (more) more.hidden = true
    let hidden = 0
    const fits = () => box.scrollHeight <= box.clientHeight + 1
    for (let i = chips.length - 1; i >= 0 && !fits(); i -= 1) {
      chips[i].hidden = true
      hidden += 1
    }
    if (hidden === 0) continue
    if (more) {
      more.hidden = false
      more.textContent = `还有 ${hidden} 个`
      let guard = 0
      // 「还有 N 个」自己也可能放不下：再收掉最后一条，直到整块装进 3 行
      while (!fits() && guard < chips.length) {
        const last = [...chips].reverse().find((chip) => !chip.hidden)
        if (!last) break
        last.hidden = true
        hidden += 1
        more.textContent = `还有 ${hidden} 个`
        guard += 1
      }
    }
  }
}

// 窗口宽度变化会改变胶囊换行；字体加载完也会改行高——两处都补一次量高。
// 页面在后台/隐藏时首次量高会拿到 0，必须在重新可见/切回站点页时再量一次。
window.addEventListener('resize', () => refitGroupChipsSoon())
window.addEventListener('focus', () => refitGroupChipsSoon())
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) refitGroupChipsSoon()
})
if (document.fonts && document.fonts.ready) {
  document.fonts.ready.then(() => refitGroupChipsSoon()).catch(() => {})
}

/** 只重画监控页里的站点卡（搜索、翻页时用，不重新拉数据） */
function refreshSiteCards() {
  const host = $('#monitor-sites-host')
  if (!host) return
  host.innerHTML = providersHtml({ withForm: false, panel: syncPanelHtml(), actions: syncActionsHtml() })
  fitGroupChips(host)
  injectFeedCards(host)
  refitGroupChipsSoon(host)
  bindSiteSearch()
  translateDom(host)
}

function bindSiteSearch() {
  const input = $('#site-search')
  if (!input || input.dataset.bound) return
  input.dataset.bound = '1'
  input.addEventListener('input', () => {
    if (imeComposing) return // 拼音组合中不重绘（见 document input 委托处的说明）
    siteQuery = input.value
    sitePage = 1
    refreshSiteCards()
    const again = $('#site-search')
    if (again) { again.focus(); again.setSelectionRange(again.value.length, again.value.length) }
  })
}

function bindAddProviderForm() {
  const form = $('#form-add-provider')
  if (!form || form.dataset.bound) return
  form.dataset.bound = '1'

  // 预置站点：选中就填好名称和地址，省掉手打；地址留空的（拿不准的厂商）不填，让人自己补
  const preset = $('#preset-site', form)
  const sites = state.catalog?.sites || []
  if (preset && sites.length) {
    preset.innerHTML =
      `<option value="">（手动填写）</option>` +
      sites
        .map(
          (s) =>
            `<option value="${esc(s.id)}" data-name="${esc(s.name)}" data-url="${esc(s.baseUrl)}">${esc(s.name)}${s.baseUrl ? '' : ' · 地址待填'}</option>`,
        )
        .join('')
    preset.addEventListener('change', () => {
      const opt = preset.selectedOptions[0]
      if (!opt || !opt.value) return
      const nameInput = form.elements.name
      const urlInput = form.elements.siteUrl
      if (nameInput) nameInput.value = opt.dataset.name || ''
      if (urlInput && opt.dataset.url) urlInput.value = opt.dataset.url
      if (urlInput && !opt.dataset.url) urlInput.focus()
    })
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault()
    const data = Object.fromEntries(new FormData(form))
    // preset 只用于填表，不是站点字段
    delete data.preset
    try {
      state = await api('POST', '/api/providers', data)
      closeAddProvider()
      render()
      toast('站点已添加')
    } catch (error) {
      toast(error.message, true)
    }
  })
}

/** 账号密码登录弹窗：登录产物写入 adminToken，现有读取逻辑全部复用 */
/**
 * 「浏览器自动同步」一行文案：daemon 从本机 Chrome 的 Local Storage 里读该站登录态。
 * 只显示状态与原因，永远不显示令牌内容。
 */
function browserSyncText(p) {
  const sync = p && p.browserSync ? p.browserSync : null
  const phase = sync && sync.phase ? String(sync.phase) : ''
  if (phase === 'synced') return `浏览器同步：已同步 ${sync.at ? fmtDateTime(sync.at) : ''}${sync.source ? `（${sync.source}）` : ''}`
  if (phase === 'failed') return `浏览器同步：失败（${sync.error || '未知原因'}）`
  if (phase === 'not-found') return '浏览器同步：未找到登录态（在 Chrome 里登录该站一次即可）'
  return '浏览器同步：还没同步过'
}

/**
 * 「模型能力」编辑面板：上下文 / 最大输出 / 输入模态 / 推理档位。
 *
 * 为什么要有这一层：DSH 的模型编辑页只对 llm-pi-ai / llm-deepseek 两个命名空间
 * 渲染可编辑字段（ProviderEditor.tsx:162-165），我们的命名空间落到 unknown →
 * 只有一行提示。所以「能手动改」只能由我们自己的面板提供，写进 settings.modelOverrides，
 * /v1/models 实时读，不用重启。
 */
let modelCapsData = null

function closeModelCapabilities() {
  const modal = $('#model-caps-modal')
  if (modal) modal.hidden = true
}

function renderModelCapabilities() {
  const box = $('#model-caps-list')
  if (!box) return
  const data = modelCapsData || { models: [], overrides: {} }
  const overrides = data.overrides || {}
  const sourceText = { catalog: '来自目录', site: '来自站点', override: '覆盖中', unknown: '未知' }
  box.innerHTML = (data.models || []).map((m) => {
    const ov = overrides[m.id] || {}
    const overridden = Object.keys(ov).length > 0
    const badge = `<span class="badge ${overridden ? 'ok' : ''}">${overridden ? '覆盖中' : sourceText[m.source] || '未知'}</span>`
    const value = (field, current) => (ov[field] !== undefined ? ov[field] : '')
    const hasImage = Array.isArray(m.inputModalities) ? m.inputModalities.includes('image') : false
    const imageOn = ov.inputModalities ? ov.inputModalities.includes('image') : hasImage
    const efforts = ov.reasoningEfforts !== undefined ? ov.reasoningEfforts : (m.reasoningEfforts || [])
    return `<div class="keyrow" data-model-row="${esc(m.id)}" style="display:flex;flex-wrap:wrap;gap:8px;align-items:center;padding:8px 0;border-bottom:1px solid var(--border)">
      <b style="min-width:180px">${esc(m.name || m.id)}</b>${badge}
      <label>上下文 <input type="number" min="1" step="1" style="width:110px" data-field="contextWindow" value="${value('contextWindow')}" placeholder="${m.contextWindow ?? '未知'}"></label>
      <label>最大输出 <input type="number" min="1" step="1" style="width:100px" data-field="maxTokens" value="${value('maxTokens')}" placeholder="${m.maxTokens ?? '未知'}"></label>
      <label><input type="checkbox" data-field="image" ${imageOn ? 'checked' : ''}> 支持图片</label>
      <label>推理档位 <input type="text" style="width:170px" data-field="efforts" value="${esc((efforts || []).join(','))}" placeholder="low,high,max"></label>
      <label><input type="checkbox" data-field="noReasoning" ${ov.reasoningEfforts && ov.reasoningEfforts.length === 0 ? 'checked' : ''}> 不支持推理</label>
      <span class="grow"></span>
      <button class="ghost tiny" data-act="save-model-caps" data-model="${esc(m.id)}">保存</button>
      <button class="ghost tiny" data-act="clear-model-caps" data-model="${esc(m.id)}">清除覆盖</button>
    </div>`
  }).join('') || '<p class="hint">还没有模型清单</p>'
}

/** 把一行输入读成 override 条目；非法值前端先拦，空值不写（= 用目录）。 */
function readModelOverrideRow(row) {
  const entry = {}
  const readNum = (field) => {
    const raw = row.querySelector(`[data-field="${field}"]`)?.value?.trim()
    if (!raw) return undefined
    const n = Number(raw)
    if (!Number.isFinite(n) || n <= 0 || !Number.isInteger(n)) throw new Error('上下文/最大输出必须是正整数')
    return n
  }
  const ctx = readNum('contextWindow')
  if (ctx !== undefined) entry.contextWindow = ctx
  const max = readNum('maxTokens')
  if (max !== undefined) entry.maxTokens = max
  const image = Boolean(row.querySelector('[data-field="image"]')?.checked)
  // 只要用户碰过这一行就明确写模态：勾选=文字+图片，不勾=仅文字
  entry.inputModalities = image ? ['text', 'image'] : ['text']
  const noReasoning = Boolean(row.querySelector('[data-field="noReasoning"]')?.checked)
  const effortsText = String(row.querySelector('[data-field="efforts"]')?.value || '').trim()
  if (noReasoning) entry.reasoningEfforts = []
  else if (effortsText) entry.reasoningEfforts = effortsText.split(',').map((s) => s.trim()).filter(Boolean)
  return entry
}

async function openModelCapabilities() {
  try {
    modelCapsData = await api('GET', '/api/model-capabilities')
    renderModelCapabilities()
    const modal = $('#model-caps-modal')
    if (modal) modal.hidden = false
  } catch (error) {
    toast(error.message, true)
  }
}

async function saveModelOverride(modelId, entry, { clear = false } = {}) {
  const next = { ...((modelCapsData && modelCapsData.overrides) || {}) }
  if (clear) delete next[modelId]
  else next[modelId] = entry
  state = await api('PATCH', '/api/settings', { modelOverrides: next })
  modelCapsData = await api('GET', '/api/model-capabilities')
  renderModelCapabilities()
  toast(clear ? '已清除覆盖，回落到目录值' : '已保存，/v1/models 立即生效')
}

/**
 * 「长期令牌 / 续期」详情弹窗：把卡片那一行装不下的东西全收进来——
 * 状态摘要、根因全文、怎么变绿、续期链每步结果（可折叠）、以及全部操作入口。
 * 卡片只留结论，排障时才点进来，两者不再同时刷屏。
 */
/**
 * 续期弹窗的说明模型：
 *   - title/desc/why：现在是什么状态、为什么
 *   - now：你现在要做什么
 *   - before：到期前系统会做什么（为了什么）
 *   - fail：如果没续上，你要做什么
 */
function renewalGuide(p) {
  const tier = longTermTier(p)
  const expiry = tokenExpiryInfo(p)
  const hasToken = Boolean(p && p.hasAdminToken)
  const longLived = Boolean(p && p.adminTokenSource === 'long-lived' && p.tokenStatus !== 'invalid')
  const captchaKind = String((p && p.captchaKind) || '')
  const hardCaptcha = ['image', 'slider', 'altcha'].includes(captchaKind)
  const turnstile = captchaKind === 'turnstile'
  const captcha = Boolean(p && p.autoLogin && p.autoLogin.captchaBlocked) || hardCaptcha
  const hasLogin = Boolean(p && p.hasLoginCred)
  const hasRefresh = Boolean(p && p.hasRefreshToken)
  const browserLoginOk = Boolean(p && p.browserLogin && p.browserLogin.phase === 'captured')
  const rootCode = p && p.longTerm && p.longTerm.rootCause ? p.longTerm.rootCause.code : ''
  const relogin = hasLogin && turnstile && browserLoginOk
    ? '浏览器自动登录（过 Turnstile）'
    : hasLogin && !hardCaptcha
      ? '账号密码登录'
      : null

  if (!hasToken) {
    return {
      tone: 'idle',
      title: '还没登录',
      why: '还没有这个站点的登录凭据，因此无法续期。',
      now: '点「登录」，用账号密码登录一次。',
      before: '登录后系统会保存令牌，到期前会自动续期。',
      fail: '没有可用的登录凭据时才需要你重新登录。',
      primary: { act: 'open-login', label: '登录' },
      secondary: null,
    }
  }
  if (longLived) {
    return {
      tone: 'ok',
      title: '可持久续期',
      why: '使用的是官方长期令牌，没有过期时间。',
      now: '不用操作，已是最佳状态。',
      before: '没有到期时间，不需要续期。',
      fail: '站点撤销令牌后，需要重新登录一次。',
      primary: null,
      secondary: { act: 'open-login', label: '登录 / 更换凭据' },
    }
  }
  const refreshFailed = Boolean(p && p.sessionDead)
    || (p && p.tokenStatus === 'invalid')
    || /invalid.?refresh|invalid_grant|HTTP 401|HTTP 403/i.test(String((p && p.tokenRenewError) || ''))
  if (refreshFailed) {
    const needsCaptcha = captcha || turnstile
    // 刷新令牌已失效，但访问令牌还在有效期内：如实标成「刷新令牌已失效」而不是笼统的「续期已失败」，
    // 并把还能用到什么时候写出来——这是当前唯一还能用的凭证。
    const accessLeftMs = p.adminTokenExpiresAt ? Date.parse(p.adminTokenExpiresAt) - Date.now() : NaN
    const accessStillValid = Number.isFinite(accessLeftMs) && accessLeftMs > 0
    const accessLeftText = accessStillValid
      ? `访问令牌还能用到 ${expiry.when}（${timeLeftText(p.adminTokenExpiresAt)}）`
      : (expiry.when ? `访问令牌已在 ${expiry.when} 过期` : '访问令牌已过期')
    const title = accessStillValid ? '刷新令牌已失效' : '续期已失败'
    const reloginNow = needsCaptcha
      ? '点「登录并续期」重新登录一次：程序会先直连，被验证码拦住就自动开后台浏览器，能自动过就直接过，过不了的让你在窗口里完成验证。'
      : '点「登录并续期」重新登录一次，恢复后即可继续自动续期。'
    const reloginFail = needsCaptcha ? '重新登录时需要你过一次验证码。' : '登录失败时按页面提示核对账号密码。'
    return {
      tone: accessStillValid ? 'warn' : 'bad',
      title,
      why: `${accessStillValid ? '刷新令牌已被站点拒绝（invalid refresh token），无法再自动续期；' : '刷新令牌已失效，'} ${accessLeftText}。`,
      now: reloginNow,
      before: '登录成功后会拿到新的刷新令牌，之后到期前会自动续期。',
      fail: reloginFail,
      primary: { act: 'open-login', label: '登录并续期' },
      secondary: { act: 'renew-chain', label: '立即续期' },
    }
  }
  if (tier === 'silent' || tier === 'background') {
    if (!hasLogin && hasRefresh) {
      return {
        tone: 'warn',
        title: '待持久',
        why: '只保存了刷新令牌，没有保存账号密码；保存账号密码后可升级为可持久续期。',
        now: '点「登录 / 更换凭据」保存账号密码，升级为可持久续期（不点也不影响当前自动续期）。',
        before: '到期前会自动用刷新令牌换新，延长登录有效期。',
        fail: '刷新令牌失效后，点「登录 / 更换凭据」重新登录一次。',
        primary: { act: 'open-login', label: '登录 / 更换凭据' },
        secondary: { act: 'renew-chain', label: '立即续期' },
      }
    }
    const steps = []
    if (hasRefresh) steps.push('刷新令牌')
    if (relogin) steps.push(relogin)
    const before = steps.length
      ? `到期前会依次自动：${steps.join(' → ')}，不用你操作。`
      : '到期前会自动续期，不用你操作。'
    const why = hasLogin && turnstile
      ? '已保存账号密码，站点登录的 Turnstile 可交给浏览器自动通过。'
      : hasLogin && !captcha
        ? '已保存账号密码，且站点登录不需要验证码，到期前能自动重新登录。'
        : hasRefresh
          ? '已保存刷新令牌，到期前会自动换新。'
          : '已有可自动续期的登录凭据。'
    return {
      tone: 'ok',
      title: '可持久续期',
      why,
      now: '不用操作，已是最佳状态。',
      before,
      fail: '正常情况下不需要你处理。',
      primary: { act: 'renew-chain', label: '立即续期' },
      secondary: { act: 'open-login', label: '登录 / 更换凭据' },
    }
  }
  if (tier === 'assisted') {
    if (hasLogin && hardCaptcha) {
      return {
        tone: 'warn',
        title: '自动续期（可能要验证码）',
        why: '刷新令牌有效期间，到期前会自动续期，不用你操作。只有刷新令牌本身失效或被站点拒绝时，重新登录需要人工过一次验证码。',
        now: '不用操作，到期前会自动续上。',
        before: '到期前会自动用刷新令牌续期，每次都会把有效期往后延。',
        fail: '刷新令牌失效后，点「登录并续期」过一次验证码即可恢复自动续期。',
        primary: { act: 'renew-chain', label: '立即续期' },
        secondary: { act: 'open-login', label: '登录并续期' },
      }
    }
    if (hasLogin && turnstile) {
      return {
        tone: 'warn',
        title: '待持久',
        why: '站点登录有 Turnstile；已保存账号密码，但还没实测跑通自动登录。跑通后即可升级为可持久续期。',
        now: '点「立即续期」验证一次，跑通后即可自动续期。',
        before: '验证通过后，到期前会自动续期；届时也可用浏览器自动登录过 Turnstile。',
        fail: '验证不通过时，点「登录 / 更换凭据」重新登录一次。',
        primary: { act: 'renew-chain', label: '立即续期' },
        secondary: { act: 'open-login', label: '登录 / 更换凭据' },
      }
    }
    if (hasLogin) {
      return {
        tone: 'warn',
        title: '待持久',
        why: '已保存账号密码，但还没实测跑通自动续期。跑通后即可升级为可持久续期。',
        now: '点「立即续期」验证一次，跑通后即可自动续期。',
        before: '验证通过后，到期前会自动续期。',
        fail: '验证不通过时，点「登录 / 更换凭据」重新登录一次。',
        primary: { act: 'renew-chain', label: '立即续期' },
        secondary: { act: 'open-login', label: '登录 / 更换凭据' },
      }
    }
    if (rootCode === 'browser-session-only') {
      return {
        tone: 'warn',
        title: '待持久',
        why: '只有浏览器里的登录状态，没有保存账号密码；保存账号密码后可升级为可持久续期。',
        now: '点「登录 / 更换凭据」保存账号密码，升级为可持久续期。',
        before: '到期前会自动读取浏览器里的登录状态续期。',
        fail: '浏览器登录失效后，点「登录 / 更换凭据」重新登录一次。',
        primary: { act: 'open-login', label: '登录 / 更换凭据' },
        secondary: { act: 'renew-chain', label: '立即续期' },
      }
    }
    return {
      tone: 'warn',
      title: '待持久',
      why: rootCode === 'short-refresh' || hasRefresh
        ? '只保存了刷新令牌，没有保存账号密码；刷新令牌失效后需要重新登录。保存账号密码后可升级为可持久续期。'
        : '只有临时续期凭据，失效后需要重新登录。保存账号密码后可升级为可持久续期。',
      now: '点「登录 / 更换凭据」保存账号密码，升级为可持久续期。',
      before: '到期前会自动用已保存的续期凭据续期。',
      fail: '失效后，点「登录 / 更换凭据」重新登录一次。',
      primary: { act: 'open-login', label: '登录 / 更换凭据' },
      secondary: { act: 'renew-chain', label: '立即续期' },
    }
  }
  if (hasLogin && turnstile) {
    return {
      tone: 'bad',
      title: '续期已失败',
      why: '续期暂时没成功；站点登录有 Turnstile，可用浏览器自动登录过验证。',
      now: '点「登录并续期」重新登录一次：能自动过验证就直接过，过不了的会让你在窗口里完成。',
      before: '登录成功后，到期前会自动续期。',
      fail: '还是过不去时，再点一次「登录并续期」，在弹窗里按提示核对账号密码。',
      primary: { act: 'open-login', label: '登录并续期' },
      secondary: null,
    }
  }
  const why = captcha
    ? '站点登录需要人工验证码，程序无法自动重登。'
    : hasLogin
      ? '保存了账号密码，但登录换不到新令牌（账号可能失效或被站点拒绝）。'
      : hasRefresh
        ? '刷新令牌已失效，且没有保存账号密码可以自动重登。'
        : '没有保存账号密码或刷新令牌，过期后只能手动登录。'
  return {
    tone: 'bad',
    title: '还没开启自动续期',
    why,
    now: hasLogin || hasRefresh ? '点「立即续期」试一次。' : '点「登录 / 更换凭据」填写账号密码并登录。',
    before: '续期跑通后，到期前会自动续上，不用你操作。',
    fail: hasLogin || hasRefresh ? '还是不行就点「登录 / 更换凭据」重新登录一次。' : '登录后就能开启自动续期。',
    primary: hasLogin || hasRefresh
      ? { act: 'renew-chain', label: '立即续期' }
      : { act: 'open-login', label: '登录 / 更换凭据' },
    secondary: hasLogin || hasRefresh ? { act: 'open-login', label: '登录 / 更换凭据' } : null,
  }
}

function openLongTermModal(providerId) {
  const modal = $('#longterm-modal')
  if (!modal) return
  const provider = (state.providers || []).find((p) => p.id === providerId)
  if (!provider) return
  modal.dataset.provider = providerId
  const title = $('#longterm-modal-title')
  if (title) title.textContent = `${provider.name || '站点'} · 续期`
  const expiry = tokenExpiryInfo(provider)
  const lastRenew = tokenLastRenewText(provider).replace(/^上次续期\s*/, '')
  const guide = renewalGuide(provider)
  const body = $('#longterm-modal-body')
  if (!body) return
  const bodyTop = body.scrollTop || 0
  const left = expiry.when ? timeLeftText(provider.adminTokenExpiresAt) : ''
  const expiryText = expiry.when ? `${expiry.when}${left ? `（${left}）` : ''}` : expiry.label
  const errLine = friendlyRenewError(provider.tokenRenewError)
  const btn = (spec, cls) =>
    spec
      ? `<button class="${cls}" data-act="${esc(spec.act)}" data-focus="login" data-provider="${esc(provider.id)}">${esc(spec.label)}</button>`
      : ''
  const cancelBtn = guide.primary && guide.primary.act === 'browser-login'
    ? '<button type="button" class="ghost" data-act="cancel-browser-login" data-provider="' + esc(provider.id) + '" hidden>取消后台登录</button>'
    : ''

  body.innerHTML = `
    <div class="lt-status lt-status--${guide.tone}">
      <span class="lt-light" aria-hidden="true"></span>
      <div class="lt-status-main">
        <div class="lt-status-title">${esc(guide.title)}</div>
      </div>
    </div>
    ${errLine ? `<div class="lt-warn">上次失败：${esc(errLine)}</div>` : ''}
    ${provider.sessionRenewWarning ? '<div class="lt-warn">此站只能撑到过期，无法自动续期——请重新登录一次。</div>' : ''}
    <div class="lt-facts">
      <div><span class="lt-k">到期时间</span><b>${esc(expiryText)}</b></div>
      <div><span class="lt-k">上次续期</span><b>${esc(lastRenew || '暂无记录')}</b></div>
      <div><span class="lt-k">刷新令牌</span><b>${esc(refreshTokenStateText(provider))}</b></div>
      <div><span class="lt-k">续期方式</span><b>${esc(renewMethodText(provider.tokenRenewMethod) || '—')}</b></div>
    </div>
    <div class="lt-timeline">
      ${guide.why ? `<div><span class="lt-tl-k">为什么</span><span class="lt-tl-v">${esc(guide.why)}</span></div>` : ''}
      <div><span class="lt-tl-k">下一步</span><span class="lt-tl-v">${esc(guide.now || '')}</span></div>
      <div><span class="lt-tl-k">到期前</span><span class="lt-tl-v">${esc(guide.before || '')}</span></div>
      <div><span class="lt-tl-k">续期失败时</span><span class="lt-tl-v">${esc(guide.fail || '')}</span></div>
    </div>
    ${guide.primary || guide.secondary ? `<div class="lt-primary-actions">
      ${btn(guide.primary, 'primary')}
      ${btn(guide.secondary, 'ghost')}
      ${cancelBtn}
    </div>` : ''}`
  modal.hidden = false
  body.scrollTop = bodyTop
  translateDom(modal)
}

function closeLongTermModal() {
  const modal = $('#longterm-modal')
  if (modal) modal.hidden = true
}

/**
 * 「打开站点完成验证并自动导入」用的令牌指纹：只比「变了没」，
 * 绝不把令牌本身带进前端比较、界面或日志。
 */
function captureLoginFingerprint(p) {
  if (!p) return ''
  return [p.adminTokenTail || '', p.adminTokenExpiresAt || '', p.tokenRenewedAt || '', p.adminTokenSource || ''].join('|')
}

/**
 * 「（到期 MM-DD HH:mm）」：按顺序挑第一个能解析的时间，解析不出来就整段不写。
 * 这里必须自己判一次——fmtDateTime 对非法值返回「—」，直接拼就会写成「到期 —」（已踩过）。
 */
function captureExpiryText(...candidates) {
  for (const value of candidates) {
    if (!value) continue
    if (!Number.isFinite(Date.parse(value))) continue
    return `（到期 ${fmtDateTime(value)}）`
  }
  return ''
}

function setCaptureLoginStatus(text, tone = '') {
  const box = $('#capture-login-status')
  if (!box) return
  box.hidden = !text
  box.textContent = text || ''
  box.style.color = tone === 'bad' ? 'var(--danger)'
    : tone === 'ok' ? 'var(--accent)'
      : tone === 'warn' ? 'var(--manual)' : 'var(--muted)'
}

/**
 * 「自动登录（后台浏览器）」把人交给窗口之后的轮询。
 *
 * POST 返回 needs-manual 只代表「窗口已弹出、等你验证」；真正把令牌捡回来的是后端接管循环。
 * 前端拿到 needs-manual 就撒手的话，用户明明在窗口里验证成功、库里令牌也导入了，面板还停在
 * 「请完成验证」，只有切走再切回来（visibilitychange）才补刷一次——用户实测就是这么被坑的。
 */
const BROWSER_LOGIN_POLL_MS = 2500
const BROWSER_LOGIN_POLL_MAX_MS = 600000
let browserLoginPollTimer = null

/** 停表：任何离开「等你验证」的路径都要先停，别留一个没人管的定时器 */
function stopBrowserLoginPoll() {
  if (browserLoginPollTimer) clearTimeout(browserLoginPollTimer)
  browserLoginPollTimer = null
}

const LOGIN_MODAL_OPEN = () => Boolean($('#login-modal') && !$('#login-modal').hidden)

/** 关掉「网站令牌」弹窗——成功收工时唯一的出口，别留半开状态 */
function closeLoginModalOnSuccess() {
  const modal = $('#login-modal')
  if (!modal || modal.hidden) return false
  modal.hidden = true
  delete modal.dataset.provider
  return true
}

function providerNameOf(providerId) {
  return ((state.providers || []).find((p) => p.id === providerId) || {}).name || '这个站'
}

/**
 * 登录成功后的统一收工：刷新卡片 → 关框 → 一条悬浮提示。
 * POST 直接返回 captured 与「交人验证后轮询发现 captured」两条路都必须走这里，
 * 否则就会出现「一条关框、另一条不关」（用户实测：轮询那条没关框）。
 */
function finishLoginSuccess(providerId, expiresText) {
  renderKeepScroll()
  closeLoginModalOnSuccess()
  if (!$('#longterm-modal')?.hidden) openLongTermModal(providerId)
  toast(`${providerNameOf(providerId)} 登录成功，令牌已更新${expiresText || ''}`)
}

function startBrowserLoginPoll(providerId, baseline) {
  stopBrowserLoginPoll()
  const startedAt = Date.now()
  // 弹窗关掉也继续盯到出结果：人关弹窗往往正是「验证做完了、去看别处」
  const balanceBaseline = providerBalanceSignature((state.providers || []).find((p) => p.id === providerId))
  const tick = async () => {
    browserLoginPollTimer = null
    if (Date.now() - startedAt >= BROWSER_LOGIN_POLL_MAX_MS) {
      setCaptureLoginStatus('10 分钟内没检测到验证完成，可再点一次「登录并续期」', 'warn')
      return
    }
    const fresh = await api('GET', '/api/state', null, null, { timeoutMs: 10000 }).catch(() => null)
    const provider = fresh ? (fresh.providers || []).find((p) => p.id === providerId) : null
    if (fresh) state = fresh
    if (provider) {
      const bl = provider.browserLogin || {}
      // 余额也变了同样算登录成功：交人接管那条路是后端每 2 秒读令牌并顺手同步余额，
      // 令牌字段有时（同尾号/同到期）看不出变化，只盯指纹会一直干等。
      const balanceMoved = providerBalanceSignature(provider) !== balanceBaseline
      const captured = captureLoginFingerprint(provider) !== baseline.fingerprint
        || (bl.phase === 'captured' && String(bl.at || '') !== baseline.browserLoginAt)
        || balanceMoved
      if (captured) {
        const form = document.querySelector('#form-login')
        if (form?.elements?.password) form.elements.password.value = ''
        // 和 POST 成功那条完全一样地收工：刷新 → 关框 → 提示（这条以前漏了关框）
        finishLoginSuccess(providerId, captureExpiryText(provider.adminTokenExpiresAt))
        setCaptureLoginStatus(`已导入${captureExpiryText(provider.adminTokenExpiresAt)}；正在同步余额…`, 'warn')
        // 交人验证这条路径同样要补刷 + 盯余额，否则卡片一直停在旧数
        const synced = await syncBalanceAfterLogin(providerId, balanceBaseline)
        const balanceText = balanceTextOf(synced || (state.providers || []).find((p) => p.id === providerId))
        setCaptureLoginStatus(
          synced
            ? `已导入${captureExpiryText(provider.adminTokenExpiresAt)}；余额 ${balanceText || '已更新'}`
            : `已导入${captureExpiryText(provider.adminTokenExpiresAt)}；余额还没同步上，可点卡片上的「立即同步」`,
          synced ? 'ok' : 'warn',
        )
        // 框已关：余额到了再补一条轻提示（只成功才弹）
        if (synced && !LOGIN_MODAL_OPEN()) {
          toast(`${providerNameOf(providerId)} 余额已同步${balanceText ? `：${balanceText}` : ''}`)
        }
        return
      }
      if (bl.phase === 'failed' || bl.phase === 'timeout') {
        render()
        setCaptureLoginStatus(`没拿到新令牌：${bl.detail || bl.reason || bl.phase}，可再点一次「登录并续期」`, 'bad')
        return
      }
      const leftMin = Math.max(1, Math.ceil((BROWSER_LOGIN_POLL_MAX_MS - (Date.now() - startedAt)) / 60000))
      setCaptureLoginStatus(`正在等你完成验证…（还剩 ${leftMin} 分钟；验证完会自动刷新）`, 'warn')
    }
    browserLoginPollTimer = setTimeout(tick, BROWSER_LOGIN_POLL_MS)
  }
  browserLoginPollTimer = setTimeout(tick, BROWSER_LOGIN_POLL_MS)
}

/**
 * 自动登录（后台浏览器）：后端在屏幕外起独立 Chrome、自动填账号密码、等 Turnstile 自己过，
 * 拿到令牌就导入并跑一次续期链。四态都要落到界面：captured / needs-manual / failed / 超时(含 404 未升级)。
 * 任何一条路径走出按钮都恢复（finally）。
 */
// ── 后台登录的异步启动 + 状态轮询 ────────────────────────────────
// 后端 POST 现在**立刻**返回 { phase:'starting' }，真正的流程在后台跑；
// 前端每 2 秒读一次 status，不再在请求上干等十几秒（用户实测「点完 10 多秒才有反应」）。
const BROWSER_LOGIN_STATUS_POLL_MS = 2000
// POST 的超时：新后端立刻返回 starting，感觉不到这 120 秒；
// 万一还在跑老同步实现，给足时间也不会把一次正常登录误判成「启动失败」。
const BROWSER_LOGIN_START_TIMEOUT_MS = 120000
const BROWSER_LOGIN_WAIT_MAX_MS = 600000 // 与后端「交人接管 10 分钟」对齐

const BROWSER_LOGIN_FINAL_PHASES = ['captured', 'needs-manual', 'needs-credentials', 'failed', 'cancelled', 'timeout']

/** 从 status 响应里取最终结果；还在跑就返回 null。 */
function browserLoginStatusResult(status) {
  if (!status || typeof status !== 'object') return null
  const inner = status.result && typeof status.result === 'object' ? status.result : null
  const phase = (inner && inner.phase) || status.phase || ''
  if (inner && BROWSER_LOGIN_FINAL_PHASES.includes(String(inner.phase || ''))) return inner
  if (BROWSER_LOGIN_FINAL_PHASES.includes(String(phase))) return inner || { phase }
  return null
}

/**
 * 轮询直到出最终态。取消（run.cancelled）或超过 5 分钟就收手。
 * 启动阶段文案要能看出在干嘛：启动中 → 加载登录页 → 等待你验证 → 已导入。
 */
async function pollBrowserLoginStatus(providerId, run) {
  const startedAt = Date.now()
  let sawRunning = false
  while (true) {
    if (run && run.cancelled) return { phase: 'cancelled' }
    if (Date.now() - startedAt > BROWSER_LOGIN_WAIT_MAX_MS) {
      return { phase: 'failed', reason: '前端等待超时（10 分钟）', detail: '后端可能还在跑；可点「取消后台登录」停掉它，或稍后看状态。' }
    }
    await new Promise((resolve) => setTimeout(resolve, BROWSER_LOGIN_STATUS_POLL_MS))
    let status = null
    try {
      status = await api('GET', `/api/providers/${providerId}/browser-login/status`, null, null, { timeoutMs: 8000 })
    } catch (error) {
      if (error?.status === 404) {
        throw new Error('当前网关还没有「后台浏览器登录状态」这个能力（升级网关后可用）；可以先点「打开站点完成验证并自动导入」手动过一次。')
      }
      // 单次读失败不算失败：继续轮，直到出最终态或超时
      continue
    }
    if (run && run.cancelled) return { phase: 'cancelled' }
    const done = browserLoginStatusResult(status)
    if (done) return done
    const phase = String(status?.phase || '')
    if (phase === 'running' || phase === 'starting') {
      sawRunning = true
      // 已经在跑 = 浏览器起了、正在加载登录页；连续两次还在 running 就把话说得更具体
      setCaptureLoginStatus(
        sawRunning && Date.now() - startedAt > 8000
          ? '独立浏览器已启动，正在加载登录页并尝试自动过验证…（要你动手时会弹到屏幕中间）'
          : '正在启动独立浏览器…（后台进行，随时可以点「取消后台登录」）',
        'warn',
      )
    }
  }
}

/**
 * 登录成功后余额不会立刻就有（后端是异步触发采集），所以这里短暂轮询到余额变化为止。
 * 用户实测「登录完显示余额未同步」就是卡在这一步：令牌好了但卡片还是旧数。
 */
const BALANCE_SYNC_POLL_MS = 2000
const BALANCE_SYNC_MAX_MS = 40000

function providerBalanceSignature(p) {
  if (!p) return ''
  const q = typeof p.quotaRemaining === 'number' ? p.quotaRemaining : 'na'
  // 只看余额字段：登录会改 tokenStatus，那不代表余额已经更新
  return `${q}|${p.quotaUpdatedAt || p.balanceCheckedAt || p.balanceUpdatedAt || p.quotaCheckedAt || ''}|${p.balanceSyncError || ''}`
}

function balanceTextOf(p) {
  if (!p || typeof p.quotaRemaining !== 'number') return ''
  return `${priceSym()}${money(dispAmount(p.quotaRemaining, p))}`
}

/** 轮询到该站余额相对点击前发生变化；超时返回 null（不是失败，只是还没同步上）。 */
async function waitBalanceSynced(providerId, baselineSignature, run = null) {
  const startedAt = Date.now()
  while (Date.now() - startedAt < BALANCE_SYNC_MAX_MS) {
    // 弹窗关不关都要继续：余额是后端异步采到的，人一关弹窗就不刷就是「余额未同步」的真因
    if (run && run.cancelled) return null
    await new Promise((resolve) => setTimeout(resolve, BALANCE_SYNC_POLL_MS))
    const fresh = await api('GET', '/api/state', null, null, { timeoutMs: 10000 }).catch(() => null)
    if (fresh) state = fresh
    render()
    const p = (state.providers || []).find((x) => x.id === providerId) || null
    if (p && providerBalanceSignature(p) !== baselineSignature) return p
  }
  return null
}

// 最近一次登录成功的时间：切回页面时据此补一次静默刷新
const lastLoginSuccessAt = new Map()

/**
 * 登录成功之后统一走这里：
 *  ① autoRefresh 关着也强制静默刷一次（只这一次，不改用户的开关）
 *  ② 盯着余额，最多 40 秒；弹窗关了也照样盯（余额是后端异步采的）
 * 返回同步到的 provider，或 null（还没采到）。
 */
async function noteLoginSuccess(providerId) {
  lastLoginSuccessAt.set(providerId, Date.now())
  if (!autoRefresh) {
    const fresh = await api('GET', '/api/state', null, null, { timeoutMs: 10000 }).catch(() => null)
    if (fresh) {
      state = fresh
      render()
    }
  }
}

async function syncBalanceAfterLogin(providerId, baselineSignature, run = null) {
  await noteLoginSuccess(providerId)
  return waitBalanceSynced(providerId, baselineSignature, run)
}

// ── 长流程的可取消状态 ─────────────────────────────────────────
// 「自动登录（后台浏览器）」（最多 2 分钟）与「打开站点完成验证」（最多 3 分钟）
// 都是一次不可中断的长等待——用户误点或发现填错账号密码时必须能立刻停下。
const longRunState = {
  'browser-login': null, // { providerId, cancelled }
}

const LONG_RUN_CANCEL_ACT = {
  'browser-login': 'cancel-browser-login',
}

function setLongRunCancelVisible(kind, visible, providerId) {
  const act = LONG_RUN_CANCEL_ACT[kind]
  if (!act) return
  document.querySelectorAll(`[data-act="${act}"]`).forEach((btn) => {
    btn.hidden = !visible
    if (visible && providerId) btn.dataset.provider = providerId
    if (!visible) btn.disabled = false
  })
}

function beginLongRun(kind, providerId) {
  const run = { providerId, cancelled: false }
  longRunState[kind] = run
  setLongRunCancelVisible(kind, true, providerId)
  return run
}

function endLongRun(kind, run) {
  // 只清自己这一轮：别把别人刚起来的那次顺手清掉
  if (longRunState[kind] === run) longRunState[kind] = null
  setLongRunCancelVisible(kind, false)
}

async function runBrowserLogin(providerId, button, options = {}) {
  if (!providerId || (button && button.disabled)) return
  // 再来一次就把上一轮的等待停掉，别让两个轮询同时改状态行
  stopBrowserLoginPoll()
  const beforeLogin = (state.providers || []).find((p) => p.id === providerId) || null
  // 基线要带 browserLogin.at：phase='captured' 是**持久字段**，上一次成功留下的那个还在库里，
  // 只比 phase 的话点击后第一次轮询就会谎报「已导入」（库里现在 codexpert/rapid 都还挂着旧 captured）
  const browserLoginBaseline = {
    fingerprint: captureLoginFingerprint(beforeLogin),
    browserLoginAt: (beforeLogin && beforeLogin.browserLogin && beforeLogin.browserLogin.at) || '',
  }
  // 用户刚在输入框里填的账号密码要一起带上：凭据只有点「登录并启用续期」才会存库，
  // 所以「自动登录」不能只看库里有没有（用户填了却被回「请先填账号密码」，已踩过）。
  const loginForm = document.querySelector('#form-login')
  const typedUser = String(loginForm?.elements?.user?.value ?? '').trim()
  // 密码不做 trim：合法密码可能有首尾空格，trim 掉就是「密码错」的静默 bug
  const typedPassword = String(loginForm?.elements?.password?.value ?? '')
  // 只填账号 = 沿用已保存的密码（后端拿 user 配存量密码）；两样都空才完全交给库里
  const typedCred = typedUser
    ? (typedPassword ? { user: typedUser, password: typedPassword } : { user: typedUser })
    : null
  // 空凭据就别开始了：用户误点一次会白转 2 分钟，而且起一个后台 Chrome（已踩过）
  if (!typedCred && !beforeLogin?.hasLoginCred) {
    setCaptureLoginStatus('请先填账号密码：输入框里没有，库里也没有保存过。', 'warn')
    toast('请先填账号密码', true)
    document.querySelector('#form-login input[name="user"]')?.focus()
    return
  }
  const originalLabel = button ? button.innerHTML : ''
  if (button) {
    button.disabled = true
    button.classList.add('is-busy')
    button.textContent = '后台浏览器登录中…'
  }
  const run = beginLongRun('browser-login', providerId)
  // 弹窗开着时结果已经写在行内了，再弹一条同样的 toast 就是重复刷屏（用户截图里那条红字出现过两次）
  const inlineShown = () => {
    const box = $('#capture-login-status')
    return Boolean(box && !box.hidden && box.offsetParent !== null)
  }
  // title 放长内容（续期链每步、失败原因原文），正文只留一句结论——截图上那句拼了整条链，太长
  const say = (line, isError = false, titleText = '') => {
    setCaptureLoginStatus(line, isError ? 'bad' : 'ok')
    const box = $('#capture-login-status')
    if (box) box.title = titleText || line
    if (!inlineShown()) toast(line, isError)
  }
  // 进入余额同步阶段：按钮别再写「登录中」，取消按钮也收起来（登录那步已经结束了）
  const enterBalanceSyncStage = () => {
    if (button) {
      button.classList.remove('is-busy')
      button.disabled = false
      button.textContent = '同步余额中…'
    }
    setLongRunCancelVisible('browser-login', false)
  }
  try {
    const fallbackNote = String(options.fallbackNote || '').trim()
    setCaptureLoginStatus(
      fallbackNote
        ? `账号密码直连没成功（${fallbackNote}），正在启动后台浏览器…（后台进行，随时可以点「取消后台登录」）`
        : '正在启动独立浏览器…（后台进行，随时可以点「取消后台登录」）',
      'warn',
    )
    let result = null
    let started = null
    try {
      // 异步启动：后端应该立刻回 { phase:'starting' }，不在请求上等浏览器起好
      started = await api('POST', `/api/providers/${providerId}/browser-login`, typedCred || {}, null, { timeoutMs: BROWSER_LOGIN_START_TIMEOUT_MS })
    } catch (error) {
      if (error?.status === 404) {
        throw new Error('当前网关还没有「后台浏览器登录」这个能力（升级网关后可用）；可以先展开下方「导入令牌」粘贴登录响应。')
      }
      if (error?.timeout) {
        throw new Error('后台浏览器登录超时（2 分钟）：可能 Turnstile 没出 token，或 Chrome 起不来。请稍后再点一次「登录并续期」。')
      }
      throw error
    }
    // 老网关（或 ?sync=1）会直接给最终态；新网关给 starting/running，需要自己轮询
    result = browserLoginStatusResult(started)
    if (!result) {
      const earlyPhase = String((started && started.phase) || '')
      if (earlyPhase && !['starting', 'running', 'idle'].includes(earlyPhase)) {
        result = started
      } else {
        setCaptureLoginStatus('独立浏览器已启动，正在加载登录页…（要你动手验证时会弹到屏幕中间）', 'warn')
        result = await pollBrowserLoginStatus(providerId, run)
      }
    }
    const phase = result?.phase || 'failed'
    // 无论成没成，都刷一次 state：结果行要按 state 里的 browserLogin 说「后台浏览器已关闭」
    const reloadProvider = async () => {
      const fresh = await api('GET', '/api/state', null, null, { timeoutMs: 10000 }).catch(() => null)
      if (fresh) state = fresh
      render()
      return (state.providers || []).find((p) => p.id === providerId) || {}
    }
    // 后端关了 Chrome 才写 closed:true；交人接管期间窗口是留着的，不能谎称已关闭
    const closedNote = (now) => (now && now.browserLogin && now.browserLogin.closed === true ? '，后台浏览器已关闭' : '')
    if (phase === 'captured') {
      const now = await reloadProvider()
      // 成功即已保存：把密码框清掉，别让它一直挂明文
      if (loginForm?.elements?.password) loginForm.elements.password.value = ''
      const expiresText = captureExpiryText(
        result && result.expiresAt,
        now.adminTokenExpiresAt,
        now.tokenDeadline && now.tokenDeadline.expiresAt,
        result && result.chain && result.chain.expiresAt,
      )
      const summary = result && result.chain ? renewChainSummary(result.chain) : ''
      // 正文一句话：到期 +（可选）关窗提示；续期链的每步细节收进 title，别糊在脸上
      const head = `已导入${expiresText}${closedNote(now)}`
      const detailTitle = [
        `已自动登录并导入${expiresText}${closedNote(now)}`,
        summary ? `续期链：${summary}` : '',
        result && result.chain ? renewChainStepsLines(result.chain).join(' / ') : '',
      ].filter(Boolean).join('\n')
      // 把面板窗口要回来：那个独立 Chrome 关掉后焦点可能留在别处（浏览器可能拒绝，best-effort）
      try { window.focus() } catch {}
      // 成功就收工：先 render 让卡片当场变，再关框，最后一条悬浮提示（留框反而像没登上）
      // 例外：后端说「读到的令牌站点不认」时不算成功，框要留着让人过验证
      const tokenRejected = String((result && result.reason) || '') === 'captured-token-invalid'
      if (!tokenRejected) finishLoginSuccess(providerId, expiresText)
      // 令牌好了但余额要后端异步采一遍才有：这里盯着它，别让人以为「余额未同步」是失败
      const baseBalance = providerBalanceSignature(beforeLogin)
      if (providerBalanceSignature(now) === baseBalance) {
        enterBalanceSyncStage()
        setCaptureLoginStatus(`${head}；正在同步余额…`, 'warn')
        const synced = await syncBalanceAfterLogin(providerId, baseBalance, run)
        const balanceText = balanceTextOf(synced)
        say(
          synced
            ? `${head}；余额 ${balanceText || '已更新'}`
            : `${head}；余额还没同步上，可点卡片上的「立即同步」`,
          false,
          detailTitle,
        )
        // 框已经关了：余额到了再补一条轻量提示（只成功才弹，失败/超时静默）
        if (synced && !LOGIN_MODAL_OPEN()) {
          toast(`${providerNameOf(providerId)} 余额已同步${balanceText ? `：${balanceText}` : ''}`)
        }
      } else {
        // 余额已经是新的：仍然记一次「刚登录过」并按需补刷，保证关掉自动刷新时页面也不落伍
        await noteLoginSuccess(providerId)
        const balanceText = balanceTextOf(now)
        say(balanceText ? `${head}；余额 ${balanceText}` : head, false, detailTitle)
      }
    } else if (phase === 'needs-manual') {
      const now = await reloadProvider()
      // keepOpen=true 表示我们自己的窗口已经弹出来并留着：这时必须在「这个窗口」里完成验证，
      // 不能再把人引到「站点验证」——那是用户日常 Chrome，读不到 sessionStorage 里的令牌（已踩过）。
      const keepOpen = result && result.keepOpen === true
      const line = keepOpen
        ? `窗口已弹出（标题含「ManageAPI 站点验证」），请在这个窗口里完成验证；完成后会自动读取令牌，最多 10 分钟${closedNote(now)}`
        : `后台浏览器没能自动完成登录，窗口已关闭；请检查账号密码后再点一次「登录并续期」${closedNote(now)}`
      setCaptureLoginStatus(line, 'warn')
      if (!inlineShown()) toast(keepOpen ? '窗口已弹出，请在这个窗口里完成验证' : '后台浏览器没能自动完成登录，请检查账号密码后重试', true)
      // 窗口留给人了：后端正在每 2 秒读 token，前端必须自己发现它成功了
      if (keepOpen) startBrowserLoginPoll(providerId, browserLoginBaseline)
    } else if (phase === 'needs-credentials') {
      // 只有「输入框与库里都没有」才会到这里：后端不会为此启动任何浏览器
      const line = '请先填账号密码：输入框里没有，库里也没有保存过。'
      setCaptureLoginStatus(line, 'warn')
      if (!inlineShown()) toast('请先填账号密码', true)
      document.querySelector('#form-login input[name="user"]')?.focus()
    } else if (phase === 'cancelled') {
      // 用户点了取消：后端已关掉那个 Chrome，令牌一个字节没改
      setCaptureLoginStatus('已取消（后台浏览器已关，令牌没有改动）', '')
      if (!inlineShown()) toast('已取消，令牌没有改动')
    } else if (phase === 'timeout') {
      // 人工接管超时：窗口已被后端关掉，别再让用户干等
      setCaptureLoginStatus('10 分钟内没检测到验证完成，已关闭窗口，可再点一次。', 'bad')
      if (!inlineShown()) toast('10 分钟内没检测到验证完成，已关闭窗口，可再点一次', true)
    } else {
      const detail = (result && (result.error || result.reason)) || '后台浏览器登录失败'
      setCaptureLoginStatus(`自动登录失败：${detail}`, 'bad')
      if (!inlineShown()) toast(`自动登录失败：${detail}`, true)
    }
  } catch (error) {
    // 取消请求会让正在等的那次 POST 直接失败：这不算错误，如实说取消了
    if (run.cancelled) setCaptureLoginStatus('已取消（后台浏览器已关，令牌没有改动）', '')
    else setCaptureLoginStatus(error.message, 'bad')
  } finally {
    endLongRun('browser-login', run)
    if (button) {
      button.disabled = false
      button.classList.remove('is-busy')
      button.innerHTML = originalLabel
    }
  }
}

/**
 * 登录弹窗的唯一主按钮：先拿账号密码直连登录（能自动登录就当场成功并保存凭据）；
 * 被验证码 / 风控拦住（或站点拒绝直连）就自动改用后台浏览器：
 * 能在后台自动过验证的直接过，过不了的把窗口弹出来、填好账号密码让人过一次。
 * 原先的「登录并保存」「自动登录」「用浏览器手动登录」三个入口合并成这一个动作。
 */
async function runUnifiedLogin(providerId, button) {
  if (!providerId || (button && button.disabled)) return
  const form = document.querySelector('#form-login')
  const data = form ? Object.fromEntries(new FormData(form)) : {}
  let user = String(data.user || '').trim()
  let password = String(data.password || '') // 密码不做 trim：首尾空格可能是密码的一部分
  const provider = (state.providers || []).find((p) => p.id === providerId) || null
  const errBox = $('#token-login-error')
  const showError = (text) => {
    if (!errBox) return
    errBox.hidden = false
    errBox.textContent = withProxyHint(String(text || ''))
    errBox.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
  }
  if (errBox) {
    errBox.hidden = true
    errBox.textContent = ''
  }
  // 账号或密码框留空但库里存过：读回保存的那份再直连，别因为回填慢半拍就直接跳去开浏览器
  if ((!user || !password) && provider?.hasLoginCred) {
    try {
      const saved = await api('GET', `/api/providers/${providerId}/login-credential`, null, null, { timeoutMs: 8000 })
      if (!user && saved && saved.user) {
        user = String(saved.user).trim()
        if (form?.elements?.user && !form.elements.user.value) form.elements.user.value = user
      }
      if (!password && saved && typeof saved.password === 'string' && saved.password) {
        password = saved.password
        if (form?.elements?.password && !form.elements.password.value) form.elements.password.value = password
      }
    } catch { /* 读不到就交给后台浏览器用库里的凭据 */ }
  }
  if (!user) {
    showError('账号和密码都不能为空')
    form?.elements?.user?.focus()
    return
  }
  if (!password && !provider?.hasLoginCred) {
    showError('请先填账号密码：输入框里没有，库里也没有保存过。')
    form?.elements?.password?.focus()
    return
  }
  const baselineBalance = providerBalanceSignature(provider)
  const originalLabel = button ? button.innerHTML : ''
  const restoreButton = () => {
    if (!button) return
    button.disabled = false
    button.classList.remove('is-busy')
    button.innerHTML = originalLabel
  }
  const loginErrorText = (error) => error?.timeout
    ? `登录超时：${Math.round(LOGIN_REQUEST_TIMEOUT_MS / 1000)} 秒内没收到站点响应，已取消。`
    : error?.name === 'TypeError'
      ? `网络请求失败：${error.message}`
      : (error?.data?.error || error?.message || '登录失败')
  let fallbackNote = ''
  if (password) {
    if (button) {
      button.disabled = true
      button.classList.add('is-busy')
      button.textContent = '正在自动登录…'
    }
    const doLogin = (confirmUnknown = false) =>
      api('POST', `/api/providers/${providerId}/login`, {
        user,
        password,
        ...(confirmUnknown ? { confirmUnknown: true } : {}),
      }, null, { timeoutMs: LOGIN_REQUEST_TIMEOUT_MS })
    try {
      let result
      try {
        result = await doLogin(false)
      } catch (error) {
        // 系别识别不出：先让用户确认双协议试探；用户取消就停在这里，不再开浏览器
        if (!error?.timeout && error?.data?.needConfirm) {
          if (!confirm(error.message)) {
            showError(error.message)
            return
          }
          result = await doLogin(true)
        } else {
          throw error
        }
      }
      state = result
      if (form?.elements?.password) form.elements.password.value = ''
      closeLoginModal()
      render()
      // 系别在登录内部就探测过了（detectProviderKind），这里直接报结果——
      // 卡片上的系别徽章同时会更新，不需要单独的「识别系别」按钮
      const kind = state.loginResult?.kind
      const kindLabel = ID_PROVIDER_KIND[kind]?.label || (kind === 'unknown' ? '未知系别' : String(kind || '未知系别'))
      const via = state.loginResult?.via === 'sub2api' ? 'Sub2API' : 'OneAPI/NewAPI'
      toast(`登录成功 · 识别为 ${kindLabel}（${via} 协议），令牌已自动获取并开始续期`)
      lastLoginSuccessAt.set(providerId, Date.now())
      const now = (state.providers || []).find((p) => p.id === providerId) || null
      if (now && providerBalanceSignature(now) === baselineBalance) {
        // 后端等余额没等到（慢站/接口失败）：后台继续盯到变化，不阻塞登录结果
        syncBalanceAfterLogin(providerId, baselineBalance).then((synced) => {
          if (synced && !LOGIN_MODAL_OPEN()) {
            const text = balanceTextOf(synced)
            toast(`${providerNameOf(providerId)} 余额已同步${text ? `：${text}` : ''}`)
          }
        }).catch(() => {})
      }
      return
    } catch (error) {
      // 网络不通 / 超时：浏览器同样打不开站点，直接留在弹窗里说清楚
      if (error?.timeout || error?.name === 'TypeError') {
        showError(loginErrorText(error))
        return
      }
      // 其余失败（验证码、风控、账号密码被拒等）：自动改用后台浏览器，能自动过就直接过，过不了弹窗口让人登录
      fallbackNote = String(loginErrorText(error)).slice(0, 160)
    } finally {
      restoreButton()
    }
  } else {
    fallbackNote = '使用已保存的账号密码'
  }
  await runBrowserLogin(providerId, button, { fallbackNote })
}

// ── 验证码类型（人工标注）────────────────────────────────────
// 用户第一次登录后就知道这站是什么类型，标一次，以后后台登录不再重复探测。
const CAPTCHA_KIND_META = {
  '': { label: '自动探测', note: '还没标注：每次登录会先探一次类型（探错会白等，比如把图片验证认成没有）' },
  none: { label: '没有验证码', note: '已标注为没有验证码，登录不再探测' },
  turnstile: { label: '等待即可自动过', note: '已标注为 Cloudflare Turnstile：登录时会先用账号密码直连，被拦时后台浏览器自动等它过，全程不用你动手' },
  image: { label: '图片 / 点选验证', note: '已标注为需要人过：点「登录并续期」会直接打开窗口并填好账号密码，你过完验证就行' },
  slider: { label: '滑块 / 拼图', note: '已标注为需要人过：点「登录并续期」会直接打开窗口并填好账号密码，你拖一下就行' },
  altcha: { label: 'ALTCHA 计算', note: '已标注为 ALTCHA：程序会自己算，算不出来才交给你' },
}

function captchaKindInfo(value) {
  return CAPTCHA_KIND_META[String(value || '')] || CAPTCHA_KIND_META['']
}

/** 标成「只能人过」的几类：按钮提示要提前说清楚，别让人干等。 */
function captchaNeedsHuman(value) {
  return ['image', 'slider', 'altcha'].includes(String(value || ''))
}

function refreshCaptchaKindHint() {
  const sel = $('#captcha-kind-select')
  if (!sel) return
  const info = captchaKindInfo(sel.value)
  sel.title = info.note || ''
  // 说明直接写在选择框下方；保存成功/失败的短反馈也复用这个节点
  const hint = $('#captcha-kind-hint')
  if (hint) hint.textContent = info.note || ''
  const btn = $('#form-login')?.querySelector('button[type="submit"]')
  if (btn) {
    btn.title = captchaNeedsHuman(sel.value)
      ? `已标注为「${info.label}」：点「登录并续期」会直接打开窗口并填好账号密码，等你过完验证（不再重复探测）`
      : '点「登录并续期」：先尝试账号密码直连；被验证码拦住时自动打开后台浏览器并等它自己过，过不了的让你在窗口里完成验证'
  }
}

/**
 * 把库里保存的密码填进密码框（用户：「库里有密码，就让它显示出来呀」）。
 * 走单独的 GET /login-credential，不放进 /api/state——状态接口每 15 秒刷一次，不该带明文。
 * 用户已经自己改过这个框就不再覆盖（异步回来晚于输入是常事）。
 */
function bindSavedPasswordEditFlag(form) {
  const pw = form?.elements?.password
  if (!pw || pw.dataset.editBound === '1') return
  pw.dataset.editBound = '1'
  pw.addEventListener('input', () => { form.dataset.passwordEdited = '1' })
}

async function fillSavedPassword(providerId, provider, form) {
  const hint = $('#login-cred-hint')
  const showHint = (text) => {
    if (!hint) return
    hint.textContent = text || ''
    hint.hidden = !text
  }
  // 弹窗已经换站/关掉了就别再往里写
  const stillMine = () => form?.dataset?.provider === providerId && $('#login-modal') && !$('#login-modal').hidden
  let cred = null
  try {
    cred = await api('GET', `/api/providers/${providerId}/login-credential`, null, null, { timeoutMs: 8000 })
  } catch (error) {
    // 404 = 网关还没升级：退回「留空沿用」的老行为，不报错、不弹 toast
    if (error?.status === 404) return
    showHint('读不到已保存的密码，可以直接在框里填一次')
    return
  }
  if (!stillMine()) return
  const pw = form?.elements?.password
  if (!pw) return
  const saved = cred && typeof cred.password === 'string' ? cred.password : ''
  if (cred?.user && !form.elements.user?.value) form.elements.user.value = String(cred.user)
  if (!saved) {
    // 库里确实没有（或解不开）：保持留空，占位按实际情况说
    pw.placeholder = provider?.hasLoginCred ? '留空 = 沿用已保存的密码' : '首次登录请填密码'
    if (cred?.error) showHint(cred.error)
    return
  }
  // 用户已经在打字了：别抢他输入的内容
  if (form.dataset.passwordEdited === '1' || pw.value) return
  pw.value = saved
  pw.placeholder = '已填入库里保存的密码，要换新的就直接改这个框'
  showHint('已填入库里保存的密码；要换成新的就直接改这个框')
}

function openLoginModal(providerId) {
  const modal = $('#login-modal')
  if (!modal) return
  const provider = (state.providers || []).find((p) => p.id === providerId)
  $('#login-modal-title').textContent = `${provider?.name || '站点'} · 登录`
  modal.dataset.provider = providerId
  const stateLine = $('#login-current-state')
  if (stateLine) {
    const expiry = tokenExpiryInfo(provider)
    stateLine.textContent = !provider?.hasAdminToken
      ? '还没登录 · 登录后系统会自动保存令牌并续期'
      : `已登录${expiry.when ? ` · 到期 ${expiry.when}` : ''} · 重新登录会更新令牌`
    stateLine.hidden = false
  }
  const renewResult = $('#token-renew-result')
  if (renewResult) {
    renewResult.hidden = true
    renewResult.textContent = ''
  }
  $('#token-site-link').href = siteOrigin(provider?.baseUrl) || '#'
  $('#browser-login-site-link').href = $('#token-site-link').href
  $('#token-login-error').hidden = true
  $('#token-login-error').textContent = ''
  // 换站/重开弹窗时，上一次捕获的进度别留在新站的界面上
  setCaptureLoginStatus('')
  // 令牌导入/长期令牌默认收起，要看再展开（原先这些占了大半屏）
  const advanced = $('#token-advanced')
  if (advanced) advanced.open = false
  const sessionForm = $('#form-import-session')
  sessionForm.hidden = !['sub2api', 'one-api', 'new-api', 'unknown'].includes(provider?.kind)
  sessionForm.style.display = sessionForm.hidden ? 'none' : ''
  $('#legacy-token-options').hidden = provider?.kind === 'sub2api'
  $('#legacy-token-options').style.display = provider?.kind === 'sub2api' ? 'none' : ''
  sessionForm.dataset.provider = providerId
  sessionForm.reset()
  modal.querySelector('[data-act="get-long-token"]').disabled = !provider?.hasAdminToken || !['one-api', 'new-api'].includes(provider?.kind)
  const renewBtn = modal.querySelector('[data-act="renew-site-token"]')
  if (renewBtn) renewBtn.disabled = !provider?.tokenRenewal
  const form = $('#form-login')
  form.dataset.provider = providerId
  // 账号预填（后端只回用户名，密码永远不回前端）；
  // 密码框留空 = 沿用已保存的密码，用户不用每次重敲
  form.elements.user.value = provider?.loginUserName || ''
  form.elements.password.value = ''
  form.elements.password.placeholder = provider?.hasLoginCred
    ? '已保存（留空即沿用上次密码）'
    : '首次登录请填密码'
  // 每次打开都是新一轮：清掉上一轮的「用户改过密码」标记与提示，然后异步把库里的密码填进来
  form.dataset.passwordEdited = ''
  $('#login-cred-hint') && ($('#login-cred-hint').hidden = true, $('#login-cred-hint').textContent = '')
  bindSavedPasswordEditFlag(form)
  // 验证码类型回填：库里标了就用标的，没标就是「自动探测」
  const captchaSel = $('#captcha-kind-select')
  if (captchaSel) {
    captchaSel.value = String(provider?.captchaKind || '')
    captchaSel.dataset.provider = providerId
    captchaSel.dataset.prev = captchaSel.value
    refreshCaptchaKindHint()
  }
  modal.hidden = false
  translateDom(modal)
  // 弹窗已经可见再拉：异步回来时 stillMine() 才不会误判成「已经关掉了」
  fillSavedPassword(providerId, provider, form).catch(() => {})
  setTimeout(() => form.elements.user?.focus(), 60)
}

function closeLoginModal() {
  const modal = $('#login-modal')
  if (modal) {
    modal.hidden = true
    $('#form-import-session')?.reset()
    $('#form-login')?.reset()
  }
}

/** 新增站点：把模板塞进弹窗，弹窗关掉再清空（避免旧输入残留） */
function openAddProvider() {
  const modal = $('#add-provider-modal')
  const body = $('#add-provider-body')
  const tpl = $('#tpl-add-provider')
  if (!modal || !body || !tpl) return
  body.innerHTML = ''
  body.appendChild(tpl.content.cloneNode(true))
  // 弹窗标题已经写了「新增站点」，里面那块卡片和重复标题都去掉
  body.querySelector('#form-add-provider')?.classList.remove('card', 'form-card')
  body.querySelector('#form-add-provider > h3')?.remove()
  bindAddProviderForm()
  modal.hidden = false
  translateDom(modal)
  setTimeout(() => body.querySelector('input[name="name"]')?.focus(), 60)
}

function closeAddProvider() {
  const modal = $('#add-provider-modal')
  const body = $('#add-provider-body')
  if (modal) modal.hidden = true
  if (body) body.innerHTML = ''
}

/** 卡片上的「密钥 / 分组倍率」：把卡片里藏着的详情按 pane 取出来放进弹窗 */
/**
 * 诊断信息只读框：剪贴板不可用时的兜底，让用户自己选中复制。
 * 不走 console，避免把可能含站点信息的原文留在控制台。
 */
function showDiagnoseBox(text) {
  const old = document.getElementById('diagnose-box')
  if (old) old.remove()
  const wrap = document.createElement('div')
  wrap.id = 'diagnose-box'
  wrap.className = 'modal'
  wrap.innerHTML = `
    <div class="modal-backdrop" data-act="close-diagnose"></div>
    <div class="modal-panel" style="max-width:760px">
      <div class="modal-head">
        <b>${t('诊断信息')}</b>
        <button class="ghost" data-act="close-diagnose">${t('关闭')}</button>
      </div>
      <div class="modal-body">
        <p class="hint" style="margin:0 0 8px">${t('下面这段可以直接全选复制，发给开发者定位问题。')}</p>
        <textarea class="diagnose-text" readonly rows="15"></textarea>
      </div>
    </div>`
  wrap.querySelector('.diagnose-text').value = text
  document.body.appendChild(wrap)
  wrap.addEventListener('click', (event) => {
    if (event.target.closest('[data-act="close-diagnose"]')) wrap.remove()
  })
  const area = wrap.querySelector('.diagnose-text')
  area.focus()
  area.select()
}

function openProvPanel(button, pane) {
  // 允许直接传卡片：删完 Key 后要重开面板，手上只有卡片没有按钮
  const card = button.classList?.contains('prov-card') ? button : button.closest('.prov-card')
  const source = card?.querySelector('.prov-detail')
  const modal = $('#prov-modal')
  const body = $('#prov-modal-body')
  const title = $('#prov-modal-title')
  if (!source || !modal || !body) return
  const name = card.querySelector('.prov-id b')?.textContent?.trim() || '站点'
  const fragment = source.cloneNode(true)
  // 源节点是 hidden 的（详情现在只在弹窗里出现），克隆品要显示出来
  fragment.hidden = false
  // 克隆体脱离了站点卡的 [data-provider] 祖先；不补上的话弹窗里的
  // 添加 Key 表单、分组倍率行内编辑都会 closest 不到站点 id 而抛错
  fragment.dataset.provider = card.dataset.provider
  for (const node of fragment.querySelectorAll('[data-pane]')) {
    if (node.dataset.pane !== pane) node.remove()
  }
  // 分组倍率那一块只在读到倍率时才渲染；没有就明说怎么办，别给一个空弹窗
  if (pane === 'rates' && !fragment.querySelector('[data-pane="rates"]')) {
    fragment.innerHTML = `<div class="hint">${t('还没有读到分组倍率。点「导入倍率」从站点读一次，或在下面手动填。')}</div>`
  }
  body.innerHTML = ''
  body.appendChild(fragment)
  // 「最近调价」按需拉：展开某个站时才请求这个站，不塞进 /api/state、不一次拉全部站
  const changesBox = fragment.querySelector('[data-changes]')
  if (changesBox && changesBox.dataset.loaded !== '1') loadPriceChanges(changesBox)
  const paneTitle = { keys: '密钥', rates: '分组倍率', usage: '用量核对' }[pane] || '详情'
  if (title) title.textContent = `${name} · ${paneTitle}`
  modal.hidden = false
  translateDom(modal)
}

/**
 * 拉一个站的最近调价并渲染进展开区。
 * 只展示，不改任何价格；空态明说「近 30 天无调价」，不给空白。
 */
async function loadPriceChanges(box) {
  const providerId = box.dataset.changes
  if (!providerId) return
  box.dataset.loaded = '1'
  const list = box.querySelector('.prov-changes-list')
  try {
    const res = await api('GET', `/api/price-changes?providerId=${encodeURIComponent(providerId)}&days=30&limit=30`)
    const rows = (res && res.changes) || []
    if (rows.length === 0) {
      list.innerHTML = '<span class="hint">近 30 天无调价</span>'
      return
    }
    const fmt = (v) => (v === null || v === undefined ? '—' : Number(v).toFixed(v >= 1 ? 2 : 3))
    const head = rows.slice(0, 5).map((r) =>
      `<div class="hint">${esc(r.modelKey)}${r.group ? ' · ' + esc(groupDisplay(providerId, r.group)) : ''} · ${esc(r.field)} ${fmt(r.from)} → ${fmt(r.to)} · ${String(r.at).slice(5, 10)}</div>`,
    ).join('')
    list.innerHTML = head + (rows.length > 5 ? `<div class="hint">还有 ${rows.length - 5} 条</div>` : '')
  } catch (error) {
    box.dataset.loaded = ''
    list.innerHTML = `<span class="hint">读取失败：${esc(error.message || '')}</span>`
  }
}

/**
 * 行头小标记：近 7 天有调价的站点点一下亮一个点。
 * 一次请求（days=7），30 秒节流；不参与轮询数据。
 */
let driftMarkAt = 0
async function refreshDriftMarks() {
  if (Date.now() - driftMarkAt < 30000) return
  driftMarkAt = Date.now()
  try {
    const res = await api('GET', '/api/price-changes?days=7&limit=500')
    const ids = new Set(((res && res.changes) || []).map((r) => r.providerId))
    document.querySelectorAll('[data-drift]').forEach((dot) => {
      dot.hidden = !ids.has(dot.dataset.drift)
    })
  } catch {
    /* 标价变更标记拿不到不影响页面 */
  }
}

function closeProvPanel() {
  const modal = $('#prov-modal')
  const body = $('#prov-modal-body')
  if (modal) modal.hidden = true
  if (body) body.innerHTML = ''
}

/**
 * 重开一次当前的站点面板。
 *
 * 面板内容是 cloneNode 复制进弹窗的，render() 只重绘页面上的站点卡，
 * 弹窗里那份克隆不会跟着变——所以弹窗内增删（Key、分组倍率）之后必须
 * 重新克隆一次，否则列表还停在旧数据上（删掉的 Key 还在、新加的看不到）。
 */
function reopenProvPanel(node, pane = 'keys') {
  const providerId = node?.closest?.('[data-provider]')?.dataset?.provider
  if (!providerId) return
  const card = document.querySelector(`.prov-card[data-provider="${CSS.escape(providerId)}"]`)
  if (card) openProvPanel(card, pane)
}

// --------------------------------------------------------- 模型清单弹窗
//
// 两个入口共用这一张居中卡片（.modal / .modal-panel，圆角居中）：
//   · 站点卡上的分组胶囊、「分组倍率」里的「N 个模型」→ 这个分组里到底有哪些模型
//   · 密钥面板里 Key 那行的「总 / 忽略 / 可用」→ 这把 Key 同步回来哪些模型
//
// 站点接口只给「分组名录」+「平台级模型表」，两者并列，谁属于哪个分组它没说——
// 交叉相乘会编出不存在的组合。真正把模型绑到分组/Key 上的，是「同步回来了哪些模型」，
// 所以数据只认后端算好的 state.modelsByGroup / state.modelsByCredential，前端不再自己拼一份。

/** 当前打开的弹窗：{ kind: 'group' | 'key', providerId, group?, credentialId?, filter? }；null = 关闭 */
let modelsSheet = null
/** 定价弹窗当前页签：pricing / verify / bill */
let pricingSheetTab = 'pricing'
/**
 * 两个工具页签的最近结果：按站点缓存。
 * 切页签会重建 DOM，不缓存的话校验报告/账单比对会在切走再切回时消失；
 * 也让「点开页签自动读一次」只在第一次发生，来回切不会反复打接口。
 */
const pricingToolCache = { providerId: '', verify: '', verifyReady: false, bill: '', billData: null }

function openGroupModels(providerId, group = '') {
  openModelsSheet({ kind: 'group', providerId, group: group || '' })
}

/** Key 那行的「总 / 忽略 / 可用」：filter = all | ignored | avail */
function openKeyModels(providerId, credentialId, filter = 'all') {
  openModelsSheet({ kind: 'key', providerId, credentialId, filter })
}

/** 站点卡「已定价 9 / 9」的入口：这站全部模型的定价清单，没定价的就地补 */
/**
 * 定价弹窗的数据源：按需拉「这个站全部未下线供给」。
 * 不用 state.offers——那份按路由口径过滤过（忽略/暂停的都不在），
 * 忽略全部之后定价页会整片空掉。定价是数据维护，和忽略状态无关。
 */
let pricingOffers = { providerId: '', offers: null, loading: false, error: '' }
async function loadPricingOffers(providerId) {
  try {
    const res = await api('GET', `/api/providers/${providerId}/pricing-offers`)
    if (pricingOffers.providerId !== providerId) return
    pricingOffers = { providerId, offers: Array.isArray(res.offers) ? res.offers : [], loading: false, error: '' }
  } catch (error) {
    if (pricingOffers.providerId !== providerId) return
    // 老后端没有这个接口：退回 state.offers（至少能改未忽略的那些），不假装成功
    pricingOffers = {
      providerId,
      offers: (state.offers || []).filter((o) => o.providerId === providerId),
      loading: false,
      error: error.message || String(error),
    }
  }
  paintGroupModels()
}

function openPricingSheet(providerId, filter = 'all') {
  pricingOffers = { providerId, offers: null, loading: true, error: '' }
  // 定价页里自带价格校验：换站点必须丢掉上一个站点的预览，否则会拿旧目标去跑
  calibPreview = null
  calibJudged = []
  // 每次打开都从空开始：calibPreview（开始校验要用的目标）没有跨会话缓存，
  // 留着旧报告会让「开始校验」按钮亮着却点了没反应
  pricingToolCache.providerId = providerId
  pricingToolCache.verify = ''
  pricingToolCache.verifyReady = false
  pricingToolCache.bill = ''
  pricingToolCache.billData = null
  pricingSheetTab = 'pricing'
  openModelsSheet({ kind: 'pricing', providerId, filter, q: '' })
  void loadPricingOffers(providerId)
}

/**
 * 倍率核对：站点每个分组「公布的倍率」vs「你实际应用的倍率」。
 *
 * 应用倍率只认已同步的模型台账（state.modelsByGroup）：同一分组里所有模型的
 * ratio 一致才算「已应用 ×N」；混合/手填价会明确标出来，不拿一个数字冒充。
 * 站点侧的分组清单实时从 /api/providers/:id/groups 读，和导入倍率同一份来源。
 */
let rateCheck = { providerId: '', data: null, error: '', loading: false, openGroup: '' }

const RATE_CHECK_CACHE_MS = 7 * 24 * 60 * 60 * 1000
function rateCheckCacheKey(providerId) {
  return `manageapi.rateCheck.${providerId}`
}
function readRateCheckCache(providerId) {
  try {
    const raw = localStorage.getItem(rateCheckCacheKey(providerId))
    if (!raw) return null
    const parsed = JSON.parse(raw)
    if (!parsed || !parsed.at || !parsed.data) return null
    return parsed
  } catch {
    return null
  }
}

async function loadRateCheck(providerId, { force = false } = {}) {
  const cached = readRateCheckCache(providerId)
  rateCheck.error = ''
  if (cached) {
    rateCheck.data = cached.data
    rateCheck.loading = false
    rateCheck.openGroup = rateCheck.openGroup || cached.data.current || ''
    paintGroupModels()
    // 7 天内不再重新拉；过期或用户点「重新读取」才去站点读
    if (!force && Date.now() - Number(cached.at || 0) < RATE_CHECK_CACHE_MS) return
  } else {
    rateCheck.loading = true
    paintGroupModels()
  }
  try {
    const data = await api('GET', `/api/providers/${providerId}/groups?fresh=1`)
    if (rateCheck.providerId !== providerId) return
    rateCheck.data = data
    if (!rateCheck.openGroup) rateCheck.openGroup = data.current || ''
    try {
      localStorage.setItem(rateCheckCacheKey(providerId), JSON.stringify({ at: Date.now(), data }))
    } catch {
      /* 隐私模式写不进去也不影响本次 */
    }
  } catch (error) {
    if (rateCheck.providerId === providerId) {
      rateCheck.error = cached ? '' : error.message || String(error)
      if (cached) toast(t('倍率核对刷新失败，先显示上次缓存：{err}', { err: error.message || error }), true)
    }
  }
  rateCheck.loading = false
  paintGroupModels()
}

function rateCheckView() {
  const providerId = modelsSheet.providerId
  const provider = (state.providers || []).find((p) => p.id === providerId)
  if (!provider) return null
  const appliedRateOf = (group) => {
    const entries = state.modelsByGroup?.[providerId]?.[group] || []
    const ratios = [...new Set(
      entries
        .map((e) => (e.ratio === null || e.ratio === undefined ? null : Number(e.ratio)))
        .filter((v) => v !== null && Number.isFinite(v)),
    )]
    if (ratios.length === 0) return { kind: 'none', value: null }
    if (ratios.length === 1) return { kind: 'single', value: ratios[0] }
    return { kind: 'mixed', value: null }
  }
  const ratioText = (v) => `×${Math.round(v * 1e4) / 1e4}`
  const body = (() => {
    if (rateCheck.loading) return `<div class="empty small"><p>${t('正在从站点读取分组和倍率…')}</p></div>`
    if (rateCheck.error) {
      return `<div class="empty small"><p>${esc(t('读不到分组：{err}', { err: rateCheck.error }))}</p>
        <p class="hint">${t('不影响定价：点「重新读取」再试，或直接去「定价修改」手填价格。')}</p></div>`
    }
    const d = rateCheck.data
    if (!d) return `<div class="empty small"><p>${t('还没读取分组')}</p></div>`
    if (!d.groups?.length) return `<div class="empty small"><p>${t('站点没有返回分组，只能按单价对比。')}</p></div>`
    // 只显示已经拉进本地的分组；之后导入新分组，state 更新后会自然出现
    const visibleGroups = (d.groups || []).filter(
      (g) => (state.modelsByGroup?.[providerId]?.[g.name] || []).length > 0,
    )
    if (visibleGroups.length === 0) {
      return `<div class="empty small"><p>${t('还没有拉进本地的分组')}</p>
        <p class="hint">${t('先点「一键同步」，或在「导入 / 应用倍率」里选一个分组；导入后这里会自动出现。')}</p></div>`
    }
    const rows = visibleGroups.map((g) => {
      const applied = appliedRateOf(g.name)
      const localModels = state.modelsByGroup?.[providerId]?.[g.name] || []
      const imported = localModels.length > 0
      const siteRate = Number.isFinite(g.rate) ? Number(g.rate) : null
      const appliedRate = applied.kind === 'single' ? applied.value : null
      const agree =
        !imported
          ? null
          : siteRate !== null && appliedRate !== null && siteRate > 0
            ? Math.abs(appliedRate - siteRate) / siteRate < 0.05
            : null
      const appliedText = !imported
        ? '—'
        : applied.kind === 'mixed'
          ? t('混合')
          : applied.kind === 'none'
            ? t('未按倍率')
            : ratioText(applied.value)
      const open = rateCheck.openGroup === g.name
      const models = state.modelsByGroup?.[providerId]?.[g.name] || []
      return `
        <button class="rate-row${open ? ' open' : ''}" data-act="rate-check-toggle" data-group="${esc(g.name)}">
          <span class="rate-name">${esc(groupDisplay(providerId, g.name))}${g.isCurrent ? ` <span class="badge">${t('当前')}</span>` : ''}</span>
          <span class="grow"></span>
          <span class="rate-kv" title="${esc(t('站点公布的分组倍率'))}">${t('站点')} ${siteRate === null ? '—' : ratioText(siteRate)}</span>
          <span class="rate-kv" title="${esc(t('你当前应用的倍率（同组模型一致才算数）'))}">${t('已应用')} ${appliedText}</span>
          <span class="rate-kv">${t('{n} 个模型', { n: g.modelCount })}</span>
          ${
            agree === null
                ? `<span class="badge">${t('无法核对')}</span>`
                : agree
                  ? `<span class="badge ok">${t('一致')}</span>`
                  : `<span class="badge warn">${t('不一致')}</span>`
          }
          <span class="pb-caret">${open ? '▾' : '▸'}</span>
        </button>
        ${
          open
            ? `<div class="rate-models">${
                models.length
                  ? models
                      .map(
                        (e) => `<div class="rate-model">
                          <span class="mono">${esc(e.name)}</span>
                          <span class="grow"></span>
                          ${e.perCall ? `<span>${priceText(e.callCny)}/次</span>` : `<span>${priceText(e.inCny)} / ${priceText(e.outCny)}</span>`}
                        </div>`,
                      )
                      .join('')
                  : `<p class="hint">${t('这个分组还没有同步到模型。')}</p>`
              }</div>`
            : ''
        }`
    }).join('')
    return `<div class="rate-check">${rows}</div>`
  })()
  const d = rateCheck.data
  return {
    title: t('倍率核对'),
    site: provider.name,
    seg: '',
    meta: d
      ? `${t('{n} 个分组', { n: d.groups?.length || 0 })}${d.current ? ` · ${t('当前 Key 分组：{g}', { g: groupDisplay(providerId, d.current) })}` : ''}`
      : t('按分组核对站点倍率'),
    models: [],
    customBody: `
      <div class="gs-meta">
        <span class="hint">${t('核对站点公布的分组倍率和你实际应用的倍率；点分组看该组模型和单价。')}</span>
        <span class="grow"></span>
        <button class="ghost tiny" data-act="rate-check-reload">${t('重新读取')}</button>
        <button class="ghost tiny" data-act="open-group-picker" data-provider="${esc(providerId)}">${t('导入 / 应用倍率')}</button>
      </div>
      ${body}`,
  }
}

/**
 * 站点定价（只读）：把站点公布的价目表按 平台 → 分组 → 模型 展示。
 * 数据来自 /api/providers/:id/site-pricing（可用渠道优先，回落模型广场）；
 * 本地缓存 7 天，打开先用缓存，点「重新读取」才强制刷新。
 */
let siteCatalog = { providerId: '', data: null, error: '', loading: false, openPlatform: '', openGroup: '', initialized: false }
/**
 * 站点定价页的批量建 Key 选择：按分组名记住，换平台不清空。
 * 这里只存「选了哪些组」，不存站点 Key 原文——Key 只在创建响应里出现一次。
 */
const siteCatalogKeySelection = new Set()
/** 后台分组 id / 已建 Key 数：来自 key-groups，决定哪些分组能勾 */
let siteCatalogKeyGroups = { providerId: '', groups: [], error: '', loading: false }

const SITE_CATALOG_CACHE_MS = 7 * 24 * 60 * 60 * 1000
function siteCatalogCacheKey(providerId) {
  // v3：价目表开始带分组倍率（rate）与宽表字段；v2 缓存里没有 rate，
  // 不换键的话打开还是一片「没有折后价」的旧数据，看起来像改动没上线
  // v5：站点没公布价格的分组，本地建 Key / 同步 / 落价后用本地供给补价
  return `manageapi.siteCatalog.v5.${providerId}`
}
function readSiteCatalogCache(providerId) {
  try {
    const parsed = JSON.parse(localStorage.getItem(siteCatalogCacheKey(providerId)) || 'null')
    if (!parsed || !parsed.at || !parsed.data) return null
    return parsed
  } catch {
    return null
  }
}
async function loadSiteCatalog(providerId, { force = false } = {}) {
  const cached = readSiteCatalogCache(providerId)
  siteCatalog.error = ''
  if (cached) {
    // 先用缓存立刻渲染，再后台刷新一次：建好 Key / 同步 / 落价之后再打开，
    // 不能一直停在 7 天前的旧价格上（用户会以为新分组还是没定价）
    siteCatalog.data = cached.data
    siteCatalog.loading = false
    paintGroupModels()
  } else {
    siteCatalog.loading = true
    paintGroupModels()
  }
  try {
    const data = await api('GET', `/api/providers/${providerId}/site-pricing?fresh=1`)
    if (siteCatalog.providerId !== providerId) return
    siteCatalog.data = data
    try {
      localStorage.setItem(siteCatalogCacheKey(providerId), JSON.stringify({ at: Date.now(), data }))
    } catch {
      /* 隐私模式写不进去也不影响本次 */
    }
  } catch (error) {
    if (siteCatalog.providerId === providerId) {
      siteCatalog.error = cached ? '' : error.message || String(error)
      if (cached) toast(t('刷新站点定价失败，先显示上次缓存：{err}', { err: error.message || error }), true)
    }
  }
  siteCatalog.loading = false
  paintGroupModels()
}

async function loadSiteCatalogKeyGroups(providerId) {
  siteCatalogKeyGroups = { providerId, groups: [], error: '', loading: true }
  paintGroupModels()
  try {
    const data = await api('GET', `/api/providers/${providerId}/key-groups`)
    if (siteCatalogKeyGroups.providerId !== providerId) return
    siteCatalogKeyGroups = { providerId, groups: data.groups || [], error: '', loading: false }
  } catch (error) {
    if (siteCatalogKeyGroups.providerId !== providerId) return
    siteCatalogKeyGroups = { providerId, groups: [], error: error.message || String(error), loading: false }
  }
  paintGroupModels()
}

function siteCatalogView() {
  const providerId = modelsSheet.providerId
  const provider = (state.providers || []).find((p) => p.id === providerId)
  if (!provider) return null
  const body = (() => {
    if (siteCatalog.loading) return `<div class="empty small"><p>${t('正在从站点读取价目表…')}</p></div>`
    if (siteCatalog.error) {
      return `<div class="empty small"><p>${esc(t('读不到站点价目表：{err}', { err: siteCatalog.error }))}</p>
        <p class="hint">${t('站点可能没有开放「可用渠道 / 模型广场」，这不影响本地定价。')}</p></div>`
    }
    const d = siteCatalog.data
    if (!d) return `<div class="empty small"><p>${t('还没读取站点价目表')}</p></div>`
    const models = Array.isArray(d.models) ? d.models : []
    // 分组目录 = 站点价目表里的组 + 后台分组表 + 渠道状态里的组。
    // 模型广场只公布有模型的组，不能拿它当全集，否则后台有、广场没列的组既看不到也勾不上。
    const directory = new Map()
    for (const g of Array.isArray(d.groups) ? d.groups : []) {
      const name = String(g?.name || '')
      if (!name) continue
      directory.set(name, {
        ...g,
        name,
        rate: g?.rate ?? null,
        groupIds: Array.isArray(g?.groupIds) ? [...g.groupIds] : [],
        platforms: Array.isArray(g?.platforms) ? [...g.platforms] : [],
        sources: Array.isArray(g?.sources) ? [...g.sources] : [],
        channel: g?.channel || null,
      })
    }
    for (const g of siteCatalogKeyGroups.groups || []) {
      const name = String(g?.name || '')
      if (!name) continue
      const cur = directory.get(name) || {
        name,
        rate: null,
        groupIds: [],
        platforms: [],
        sources: [],
        channel: null,
      }
      directory.set(name, {
        ...cur,
        rate: cur.rate ?? g.rate ?? null,
        groupIds: Array.isArray(g.groupIds) && g.groupIds.length ? g.groupIds : cur.groupIds,
        existingKeys: g.existingKeys ?? cur.existingKeys ?? 0,
        selectable: g.selectable ?? cur.selectable,
        reason: g.reason || cur.reason || '',
        sources: [...new Set([...(cur.sources || []), ...(Array.isArray(g.sources) ? g.sources : [])])],
        platforms: [...new Set([...(cur.platforms || []), ...(Array.isArray(g.platforms) ? g.platforms : [])])],
        channel: g.channel || cur.channel || null,
      })
    }
    if (models.length === 0 && directory.size === 0) {
      return `<div class="empty small"><p>${t('站点没有公布任何模型价格')}</p></div>`
    }
    // 平台 → 分组 → 模型：平台用站点自己公布的口径（广场 groups.platform /
    // 渠道 platform / new-api vendors），不再按模型名前缀猜厂家
    const OTHER_PLATFORM = '__no_models__'
    const OTHER_LABEL = t('未公布模型')
    const platforms = new Map()
    for (const m of models) {
      const platform = String(m.platform || '').trim() || t('其它')
      const group = String(m.group || t('默认'))
      if (!directory.has(group)) {
        directory.set(group, {
          name: group,
          rate: m.rate ?? null,
          groupIds: [],
          platforms: [],
          sources: [],
          channel: null,
        })
      }
      if (!platforms.has(platform)) platforms.set(platform, { groups: new Map(), modelCount: 0 })
      const bucket = platforms.get(platform)
      if (!bucket.groups.has(group)) bucket.groups.set(group, [])
      bucket.groups.get(group).push(m)
      bucket.modelCount += 1
    }
    // 没有公布模型的分组也要进清单：有渠道平台就归到对应平台，否则放「未公布模型」
    for (const meta of directory.values()) {
      const name = meta.name
      const hasModels = [...platforms.values()].some((bucket) => bucket.groups.has(name))
      if (hasModels) continue
      let placed = false
      for (const p of meta.platforms || []) {
        const platform = String(p || '').trim()
        if (!platform) continue
        if (!platforms.has(platform)) platforms.set(platform, { groups: new Map(), modelCount: 0 })
        const bucket = platforms.get(platform)
        if (!bucket.groups.has(name)) bucket.groups.set(name, [])
        placed = true
      }
      if (placed) continue
      if (!platforms.has(OTHER_PLATFORM)) platforms.set(OTHER_PLATFORM, { groups: new Map(), modelCount: 0 })
      const bucket = platforms.get(OTHER_PLATFORM)
      if (!bucket.groups.has(name)) bucket.groups.set(name, [])
    }
    // 站点标价的原样展示：数字收敛到 6 位小数，别把 0.7999999999999999 这种浮点尾巴带出来
    const num = (v) => (v === null || v === undefined ? '—' : String(Math.round(Number(v) * 1e6) / 1e6))
    // 平台和分组都用站点分组胶囊那套厂牌颜色，不再是整片白
    const platformChip = (platform) => {
      if (platform === OTHER_PLATFORM) return 'vchip-mixed'
      const key = String(platform || '').toLowerCase()
      if (key === 'openai') return 'vchip-openai'
      if (key === 'anthropic') return 'vchip-anthropic'
      if (key === 'gemini' || key === 'google') return 'vchip-google'
      if (['deepseek', 'kimi', 'moonshot', 'zhipu', 'glm', 'domestic', 'qwen', 'minimax', 'hunyuan', 'doubao', 'typesafe'].includes(key)) return 'vchip-cn'
      return vendorChipClass(key) || 'vchip-mixed'
    }
    // 分组配色：本地台账能认出这一组的厂牌就用它；认不出（站点新分组还没同步到本地）
    // 就退回平台色，别整片灰——站点定价是只读浏览，不该受本地是否导入过影响
    const groupChip = (platform, group) => {
      const local = groupChipOf(providerId, group)
      return local && local !== 'vchip-mixed' ? local : platformChip(platform)
    }
    const platformEntries = [...platforms.entries()].sort((a, b) => {
      if (a[0] === OTHER_PLATFORM && b[0] !== OTHER_PLATFORM) return 1
      if (b[0] === OTHER_PLATFORM && a[0] !== OTHER_PLATFORM) return -1
      return String(a[0]).localeCompare(String(b[0]))
    })
    // 第一次打开默认选中第一个平台：照模型广场的版式，平台是一排胶囊，
    // 选中后下面直接是分组胶囊 + 该平台的各组宽表。仍然不是「全部分组默认铺开」。
    if (!siteCatalog.initialized) {
      siteCatalog.initialized = true
      if (!siteCatalog.openPlatform && platformEntries.length) siteCatalog.openPlatform = platformEntries[0][0]
    }
    const selectedPlatform = platforms.has(siteCatalog.openPlatform)
      ? siteCatalog.openPlatform
      : platformEntries[0]?.[0] || ''
    if (selectedPlatform) siteCatalog.openPlatform = selectedPlatform
    const bucket = platforms.get(selectedPlatform) || { groups: new Map(), modelCount: 0 }
    const rateOf = (v) =>
      v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v)
    const metaOf = (group) => directory.get(group) || { name: group, sources: [], platforms: [], channel: null }
    const SOURCE_LABEL = {
      admin: t('后台分组'),
      channelStatus: t('渠道状态'),
      channels: t('可用渠道'),
      plaza: t('模型广场'),
      pricing: t('公开价格表'),
      local: t('本地已落价'),
    }
    const sourceText = (meta) => {
      const parts = (meta?.sources || []).map((s) => SOURCE_LABEL[s] || s).filter(Boolean)
      const ch = meta?.channel
      if (ch && ch.total > 0) {
        parts.push(
          ch.bad > 0
            ? t('渠道 {total} 条（异常 {bad}）', { total: ch.total, bad: ch.bad })
            : t('渠道 {total} 条', { total: ch.total }),
        )
      }
      return parts.join(' · ')
    }
    const groupEntries = [...bucket.groups.entries()].sort((a, b) => {
      const ra = rateOf(a[1][0]?.rate ?? metaOf(a[0]).rate)
      const rb = rateOf(b[1][0]?.rate ?? metaOf(b[0]).rate)
      if (ra !== null && rb !== null && ra !== rb) return ra - rb
      return a[0].localeCompare(b[0])
    })
    if (siteCatalog.openGroup && !groupEntries.some(([group]) => group === siteCatalog.openGroup)) {
      siteCatalog.openGroup = ''
    }
    const q = String(siteCatalog.q || '').trim().toLowerCase()
    const matchesQ = (m) => !q || String(m.name || '').toLowerCase().includes(q)
    const visibleGroups = groupEntries.filter(([group]) => !siteCatalog.openGroup || group === siteCatalog.openGroup)

    const buildGroupSection = (platform, group, list, meta = metaOf(group)) => {
      const rate = rateOf(list[0]?.rate ?? meta.rate)
      const sourceMeta = sourceText(meta)
      const sourceTag = sourceMeta ? `<span class="rate-kv catalog-sources">${esc(sourceMeta)}</span>` : ''
      if (list.length === 0) {
        const existing = Number(meta.existingKeys) > 0
          ? t('；已有 {n} 把 Key', { n: meta.existingKeys })
          : ''
        return `<div class="catalog-group">
          <div class="catalog-group-head">
            <b class="catalog-group-name group-chip ${groupChip(platform, group)}">${esc(groupDisplay(providerId, group))}</b>${rate === null ? '' : `<span class="rate-kv catalog-rate-chip">×${Math.round(rate * 1e4) / 1e4}</span>`}
            <span class="grow"></span>${sourceTag}
          </div>
          <div class="empty small"><p><span>${t('站点没有公布这个分组的模型价格')}</span>${rate === null ? '' : `<span>${t('，只知道分组倍率 {rate}', { rate: `×${Math.round(rate * 1e4) / 1e4}` })}</span>`}${existing ? `<span>${existing}</span>` : ''}</p>
          <p class="hint">${t('可以先建 Key，同步后再按这个倍率落价')}</p></div>
        </div>`
      }
      const mult = rate === null ? 1 : rate
      const paidPrice = (v) => (v === null || v === undefined ? '—' : num(Number(v) * mult))
      const officialPrice = (v) => (v === null || v === undefined ? '—' : num(v))
      const cacheCell = (read, write, paid) => {
        if ((read === null || read === undefined) && (write === null || write === undefined)) {
          return '<td class="catalog-cache' + (paid ? ' catalog-paid' : '') + '">—</td>'
        }
        const lines = []
        if (write !== null && write !== undefined) lines.push(`写 ${paid ? paidPrice(write) : num(write)}`)
        if (read !== null && read !== undefined) lines.push(`读 ${paid ? paidPrice(read) : num(read)}`)
        return `<td class="catalog-cache${paid ? ' catalog-paid' : ''}">${lines.join('<br>')}</td>`
      }
      const rows = list
        .filter(matchesQ)
        .slice()
        .sort((a, b) => String(a.name).localeCompare(String(b.name)))
        .map((m) => {
          const perCall = Boolean(m.billingMode && m.billingMode !== 'token')
          const modelCell = `<td class="mono catalog-model-name">${esc(m.name)}${perCall ? ' <span class="badge">按次</span>' : ''}${m.local ? ' <span class="badge">本地</span>' : ''}</td>`
          if (perCall) {
            return `<tr>${modelCell}
              <td class="num catalog-paid">${esc(num(m.callPrice))} / 次</td><td class="num catalog-paid">—</td><td class="catalog-cache catalog-paid">—</td>
              <td class="num">—</td><td class="num">—</td><td class="catalog-cache">—</td>
              <td class="num catalog-rate">${rate === null ? '—' : `×${Math.round(rate * 1e4) / 1e4}`}</td></tr>`
          }
          return `<tr>${modelCell}
            <td class="num catalog-paid">${paidPrice(m.inPrice)}</td>
            <td class="num catalog-paid">${paidPrice(m.outPrice)}</td>
            ${cacheCell(m.cacheReadPrice, m.cacheWritePrice, true)}
            <td class="num">${officialPrice(m.inPrice)}</td>
            <td class="num">${officialPrice(m.outPrice)}</td>
            ${cacheCell(m.cacheReadPrice, m.cacheWritePrice, false)}
            <td class="num catalog-rate">${rate === null ? '—' : `×${Math.round(rate * 1e4) / 1e4}`}</td></tr>`
        })
        .join('')
      if (!rows) return ''
      return `<div class="catalog-group">
        <div class="catalog-group-head">
          <b class="catalog-group-name group-chip ${groupChip(platform, group)}">${esc(groupDisplay(providerId, group))}</b>${rate === null ? '' : `<span class="rate-kv catalog-rate-chip">×${Math.round(rate * 1e4) / 1e4}</span>`}
          <span class="grow"></span>${sourceTag}<span class="rate-kv">${t('{n} 个模型', { n: list.length })}</span>
        </div>
        <div class="catalog-table-wrap"><table class="catalog-price-table">
          <thead>
            <tr>
              <th rowspan="2">${t('模型')}</th>
              <th colspan="3" class="catalog-paid-head">${t('实付价格（折后）$/1M token')}</th>
              <th colspan="3">${t('官方价格 $/1M token')}</th>
              <th rowspan="2">${t('折扣倍率')}</th>
            </tr>
            <tr>
              <th class="num catalog-paid-head">${t('输入')}</th><th class="num catalog-paid-head">${t('输出')}</th><th class="num catalog-paid-head">${t('缓存')}</th>
              <th class="num">${t('输入')}</th><th class="num">${t('输出')}</th><th class="num">${t('缓存')}</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table></div>
      </div>`
    }

    const platformChips = platformEntries
      .map(([platform, b]) => {
        const label = platform === OTHER_PLATFORM ? OTHER_LABEL : platform
        const count = b.modelCount > 0 ? b.modelCount : b.groups.size
        return `<button type="button" class="group-chip catalog-pick-chip ${platformChip(platform)}${platform === selectedPlatform ? ' is-on' : ''}" data-act="catalog-pick-platform" data-platform="${esc(platform)}">${esc(label)} <span class="catalog-chip-count">${count}</span></button>`
      })
      .join('')
    const groupChips = groupEntries
      .map(([group, list]) => {
        const info = metaOf(group)
        // 这个 chip 同时是「看这个分组模型」的筛选入口，不能因为已有 Key 就禁用。
        // 已有 Key 只影响创建：允许勾选，真正创建时后端会跳过。
        const checked = siteCatalogKeySelection.has(group)
        const stat = info && info.existingKeys > 0
          ? `<span class="catalog-chip-count" title="${t('这个分组已经有 {n} 把 Key，创建时会自动跳过', { n: info.existingKeys })}">已有 ${info.existingKeys}</span>`
          : `<span class="catalog-chip-count">${list.length}</span>`
        const src = sourceText(info)
        const title = `${t('点开看这个分组里的模型；勾选后创建 Key，已有 Key 会自动跳过')}${src ? ` · ${src}` : ''}`
        return `<button type="button" class="group-chip catalog-pick-chip ${groupChip(selectedPlatform, group)}${siteCatalog.openGroup === group ? ' is-on' : ''}${checked ? ' is-key-picked' : ''}" data-act="catalog-pick-group-key" data-group="${esc(group)}" title="${esc(title)}">${checked ? '☑' : '☐'} ${esc(groupDisplay(providerId, group))} ${stat}</button>`
      })
      .join('')
    const sections = visibleGroups.map(([group, list]) => buildGroupSection(selectedPlatform, group, list, metaOf(group))).join('')
    const selectedPlatformLabel = selectedPlatform === OTHER_PLATFORM ? OTHER_LABEL : selectedPlatform || t('其它')
    return `
      <div class="catalog-chips">
        <span class="catalog-chip-label">${t('平台')}</span>
        <div class="catalog-chip-list">${platformChips}</div>
      </div>
      <div class="catalog-chips">
        <span class="catalog-chip-label">${t('分组')}</span>
        <div class="catalog-chip-list">
          <button type="button" class="group-chip catalog-pick-chip${siteCatalog.openGroup ? '' : ' is-on'}" data-act="catalog-pick-group" data-group="">${t('全部')} <span class="catalog-chip-count">${groupEntries.length}</span></button>
          ${groupChips}
        </div>
      </div>
      <div class="catalog-chips catalog-search-row">
        <span class="catalog-chip-label">${t('模型')}</span>
        <input id="catalog-model-search" class="search" type="search" placeholder="${t('搜索模型名称')}" value="${esc(siteCatalog.q || '')}" />
      </div>
      <div class="catalog-section-title"><b>${esc(selectedPlatformLabel)}</b><span class="hint">${t('{n} 个分组', { n: visibleGroups.length })}</span></div>
      <div class="catalog-groups">${sections || `<div class="empty small"><p>${q ? t('没有匹配的模型') : t('这个平台没有公布模型价格')}</p></div>`}</div>`
  })()
  return {
    title: t('站点定价'),
    site: provider.name,
    seg: '',
    meta: siteCatalog.data
      ? `${t('来源：{src}', {
          src:
            siteCatalog.data.source === 'channels'
              ? t('可用渠道')
              : siteCatalog.data.source === 'pricing'
                ? t('公开价格表')
                : siteCatalog.data.source === 'plaza+channels'
                  ? t('模型广场 + 可用渠道')
                  : t('模型广场'),
        })}`
      : t('站点公布的分组与单价'),
    models: [],
    customBody: `
      <div class="gs-meta catalog-toolbar">
        <span class="hint">${siteCatalogKeyGroups.loading
          ? t('正在读后台分组与令牌列表…')
          : siteCatalogKeyGroups.error
            ? t('后台 Key 状态读取失败：{err}', { err: siteCatalogKeyGroups.error })
            : t('勾选分组后创建 Key（一组一把）：已选 {n} 个', { n: siteCatalogKeySelection.size })}</span>
        <span class="grow"></span>
        <button class="ghost tiny" data-act="catalog-create-selected-keys" ${siteCatalogKeySelection.size ? '' : 'disabled'}>${t('创建所选分组的 Key')}</button>
        <button class="ghost tiny" data-act="catalog-reload">${t('重新读取')}</button>
      </div>
      ${body}`,
  }
}

function openModelsSheet(next) {
  const sheet = $('#group-models')
  if (!sheet) return
  // 换目标 / 换筛选就从头看：沿用上一次的滚动位置会让人以为还在同一个清单里往下滑
  modelsSheet = next
  const body = $('#group-models-body')
  if (body) {
    // 同一份内容也要重画一次：标题、筛选按钮的选中态会变
    body.dataset.sig = ''
    body.scrollTop = 0
  }
  paintGroupModels()
  sheet.hidden = false
  translateDom(sheet)
}

function closeGroupModels() {
  const sheet = $('#group-models')
  if (sheet) sheet.hidden = true
  modelsSheet = null
}

/**
 * 一行模型：名字 + 倍率/标记 + 右侧价格。分组弹窗和 Key 弹窗共用，两处口径不能分家。
 *
 * 忽略状态是一个可点的开关徽章（分组页和 Key 页都能用）：
 *   已忽略 = 灰色，不参与比价、决策、探针和网关；已显示 = 橙黄。
 * 点一下只切**这一行**——这个站的这个分组里的这个模型（作用域 = 站 + 分组 + 模型名），
 * 别的站/分组里的同名模型不受影响；同一类的写法变体也不受影响。
 * 「整类忽略」在「忽略模型」管理面板（身份键名单，跨站跨分组全局）。判定规则在服务端。
 *
 * @param {object} m 模型行
 * @param {{providerId:string, group:string}} scope 这一行的位置；缺省则不传作用域（全局）
 */
function modelRowHtml(m, scope = {}) {
  const flags = [
    m.free ? `<span class="badge ok">${t('免费')}</span>` : '',
    m.perCall ? `<span class="badge">${t('按次')}</span>` : '',
    m.name
      ? `<button type="button" class="badge ig-chip${m.ignored ? ' ig-on' : ' ig-off'}"
          data-act="toggle-sheet-ignore" data-name="${esc(m.name)}"
          data-provider="${esc(scope.providerId || '')}" data-group="${esc(scope.group || '')}"
          aria-pressed="${Boolean(m.ignored)}"
          title="${
            m.ignored
              ? esc(t('点击显示：只恢复这一行（这个站的这个分组），别的站不受影响'))
              : esc(t('点击忽略：只忽略这一行（这个站的这个分组），别的站不受影响'))
          }"
        >${m.ignored ? t('已忽略') : t('已显示')}</button>`
      : '',
  ]
    .filter(Boolean)
    .join('')
  const ratio =
    m.ratio === null || m.ratio === undefined
      ? ''
      : `<span class="ratio-tone ${ratioToneClass(m.ratio)}">×${esc(m.ratio)}</span>`
  // 价格用后端算好的实际价（已乘倍率）：原价 × 倍率是计费口径，显示原价会骗人
  const price = m.perCall
    ? m.callCny === null || m.callCny === undefined
      ? '<span class="gs-unpriced">—</span>'
      : `${priceText(m.callCny)}<span class="sub">/次</span>`
    : m.inCny === null && m.outCny === null
      ? `<span class="gs-unpriced">${t('未定价')}</span>`
      : `${priceText(m.inCny)}<span class="gs-sep"> / </span>${priceText(m.outCny)}`
  return `<div class="gs-row${m.ignored ? ' is-ignored' : ''}">
        <span class="gs-name mono">${esc(m.name)}</span>
        ${ratio}${flags}
        <span class="grow"></span>
        <span class="gs-price">${price}</span>
      </div>`
}

/**
 * 定价视图：这个站全部模型，哪些已定价、哪些没有，就地改价。
 *
 * 行内改价完全照搬比价页的管线（data-offer + data-field → stagePriceEdit）：
 * 暂存、去抖、焦点保护（表格带 .pricing-table 类）全部原样生效，两边口径不会分家。
 * 未定价的排前面：这个弹窗的主要用途就是补价，欠账的要一眼看到。
 */
function pricingSheetView() {
  const { providerId, filter, q } = modelsSheet
  const provider = (state.providers || []).find((p) => p.id === providerId)
  if (!provider) return null
  if (pricingOffers.providerId === providerId && pricingOffers.loading && !pricingOffers.offers) {
    return {
      title: t('定价'),
      site: provider.name,
      seg: '',
      meta: t('正在读取这个站的全部模型…'),
      models: [],
      customBody: `<div class="empty small"><p>${t('正在读取…')}</p></div>`,
    }
  }
  const all =
    pricingOffers.providerId === providerId && pricingOffers.offers
      ? pricingOffers.offers
      : (state.offers || []).filter((o) => o.providerId === providerId)
  const isPriced = (o) => o.inPrice !== null || o.outPrice !== null || o.ratio !== null
  const priced = all.filter(isPriced)
  const unpriced = all.filter((o) => !isPriced(o))
  const query = String(q || '').trim().toLowerCase()
  const matchQ = (o) =>
    !query ||
    String(o.upstreamName || '').toLowerCase().includes(query) ||
    String(o.group || '').toLowerCase().includes(query) ||
    String(groupDisplay(providerId, o.group || '')).toLowerCase().includes(query)
  const groupOpts = [...new Set(all.map((o) => o.group || ''))].filter(Boolean).sort()
  const modelOpts = [...new Set(all.map((o) => o.upstreamName || ''))].filter(Boolean).sort()
  const selGroup = String(modelsSheet.group || '')
  const selModel = String(modelsSheet.model || '')
  const base = filter === 'unpriced' ? unpriced : filter === 'priced' ? priced : all
  const byGroupOrModel = (o) =>
    selModel ? String(o.upstreamName || '') === selModel : !selGroup || (o.group || '') === selGroup
  const models = base.filter(byGroupOrModel).filter(matchQ).sort((a, b) => {
    const pa = isPriced(a) ? 1 : 0
    const pb = isPriced(b) ? 1 : 0
    if (pa !== pb) return pa - pb
    return String(a.upstreamName || '').localeCompare(String(b.upstreamName || ''))
  })
  const segBtn = (id, label, n) =>
    `<button type="button" data-act="pricing-sheet-filter" data-filter="${id}" class="${
      filter === id ? 'active' : ''
    }">${label}<span class="seg-count">${n}</span></button>`
  const groupSel = `
    <select id="pricing-sheet-group" aria-label="${esc(t('按分组看'))}" style="width:190px">
      <option value="">${t('全部分组')}</option>
      ${groupOpts.map((g) => `<option value="${esc(g)}"${g === selGroup ? ' selected' : ''}>${esc(groupDisplay(providerId, g))}</option>`).join('')}
    </select>`
  const modelSel = `
    <select id="pricing-sheet-model" aria-label="${esc(t('按模型看'))}" style="width:190px">
      <option value="">${t('全部模型')}</option>
      ${modelOpts.map((m) => `<option value="${esc(m)}"${m === selModel ? ' selected' : ''}>${esc(m)}</option>`).join('')}
    </select>`
  const empty = `<div class="empty small"><p>${
    all.length === 0 ? t('这个站还没有同步过模型。') : t('没有匹配的模型。')
  }</p>${
    all.length === 0 ? `<p class="hint">${t('点「一键同步」拉一次模型列表，再回来定价。')}</p>` : ''
  }</div>`
  const table = `<div class="table-wrap"><table class="pricing-table ps-table">
      <thead><tr><th>${t('模型')}</th><th class="num">${t('输入 / 输出 / 倍率')}</th><th>${t('币种')}</th><th></th></tr></thead>
      <tbody>${models.map(pricingSheetRowHtml).join('')}</tbody>
    </table></div>`
  const filterSeg = `<div class="seg gs-seg pricing-filter-seg">${segBtn('all', t('全部'), all.length)}${segBtn(
    'unpriced',
    t('未定价'),
    unpriced.length,
  )}${segBtn('priced', t('已定价'), priced.length)}</div>`
  const head = `
    <div class="pricing-filterbar">
      ${filterSeg}
      <span class="grow"></span>
      ${groupSel}
      ${modelSel}
      <input id="pricing-sheet-search" class="search" type="search" placeholder="${esc(t('搜索模型名…'))}" value="${esc(modelsSheet.q || '')}" style="width:170px" />
    </div>`
  const verifyPanel = `
    <div class="pricing-tool">
      <div class="pricing-tool-head">
        <h4>${t('价格校验')}</h4>
        <p class="hint">${t('给这个站的每条供给各发一次最小请求，用站点账单反推单价，再和标价比对；只读，不改任何价格。先预览目标与花费，确认后再开始。')}</p>
      </div>
      <select id="calib-target-provider" hidden>
        <option value="${esc(providerId)}" selected>${esc(provider.name)}</option>
      </select>
      <div class="pricing-tool-row">
        <input id="calib-model-filter" class="search" type="search" placeholder="${t('模型名筛选（留空=全部）')}" />
        <label class="hint pricing-check" title="${esc(t('预警=同步时发现站点标价变了（近 7 天有调价记录的供给）。没有调价记录时勾选会校验 0 条。'))}"><input type="checkbox" id="calib-only-drifted" /> ${t('只校验近 7 天调过价的')}</label>
        <button id="btn-calib-preview" class="ghost">${t('预览目标与花费')}</button>
        <button id="btn-calib-run" class="primary" ${pricingToolCache.verifyReady ? '' : 'disabled'}>${t('开始校验')}</button>
      </div>
      <div id="calib-report" class="pricing-tool-result">${pricingToolCache.verify}</div>
    </div>`
  const billPanel = `
    <div class="pricing-tool">
      <div class="pricing-tool-head">
        <h4>${t('从账单核对')}</h4>
        <p class="hint">${t('标价 = 站点承诺收多少；实付 = 它在账单里实际扣了多少。只读比对、不改价格；差异在 10% 以内不必管。')}</p>
      </div>
      <select id="calib-provider" hidden>
        <option value="${esc(providerId)}" selected>${esc(provider.name)}</option>
      </select>
      <div class="pricing-tool-row">
        <select id="calib-days" style="width:140px">
          <option value="7">${t('最近 7 天')}</option>
          <option value="30">${t('最近 30 天')}</option>
        </select>
        <button id="btn-calibrate" class="primary">${t('开始比对')}</button>
        <label class="hint pricing-check" title="${esc(t('默认只显示本网关实际派过的供给。站点账单是账号维度的，可能混入同一账号其他客户端的用量。'))}"><input type="checkbox" id="calib-gateway-only" checked /> ${t('只看本站网关用过的')}</label>
      </div>
      <div id="calib-result" class="pricing-tool-result">${pricingToolCache.bill}</div>
    </div>`
  const tabBtn = (id, label) =>
    `<button type="button" class="${pricingSheetTab === id ? 'active' : ''}" data-act="pricing-sheet-tab" data-pricing-tab="${id}">${label}</button>`
  const tabBar = `<div class="pricing-tabs">
    ${tabBtn('pricing', t('定价清单'))}
    ${tabBtn('verify', t('价格校验'))}
    ${tabBtn('bill', t('账单核对'))}
  </div>`
  const activeBody =
    pricingSheetTab === 'verify'
      ? verifyPanel
      : pricingSheetTab === 'bill'
        ? billPanel
        : all.length === 0
          ? empty
          : `${head}${models.length ? table : empty}`
  return {
    title: t('定价'),
    seg: tabBar,
    meta: `${t('{n} 个模型', { n: models.length })} · ${t('已定价 {priced} / {total}', {
      priced: priced.length,
      total: all.length,
    })}`,
    models,
    customBody: activeBody,
  }
}

/**
 * 定价清单里的一行：三个数字（输入 / 输出 / 倍率）直接摆出来，不写已定价/未定价。
 * 空档显示横杠，点数字或横杠就地变输入框（edit-price-slot）。
 * 语义与比价页一致：倍率填了按倍率走，不填按输入/输出单价走。
 */
function pricingSheetRowHtml(offer) {
  const priced = offer.inPrice !== null || offer.outPrice !== null || offer.ratio !== null
  const perCall = offer.priceUnit === 'per_call'
  const slot = (field, title, off = false) => {
    if (off) return `<span class="price-slot is-off" title="${esc(title)}">—</span>`
    const v = offer[field]
    const empty = v === null || v === undefined || v === ''
    return `<button type="button" class="price-slot${empty ? ' is-empty' : ''}" data-act="edit-price-slot" data-offer="${esc(offer.id)}" data-field="${field}" title="${esc(title)}">${empty ? '—' : esc(v)}</button>`
  }
  return `
  <tr data-offer="${esc(offer.id)}"${priced ? '' : ' class="is-unpriced"'}>
    <td class="mono"><span class="offer-name" title="${esc(offer.upstreamName)}">${esc(offer.upstreamName)}</span>${
      offer.group
        ? ` ${groupChipHtml(offer.providerId, offer.group, { extraClass: 'offer-group' })}`
        : ''
    }${perCall ? ' <span class="badge">按次</span>' : ''}</td>
    <td class="num"><span class="price-trio">${
      slot('inPrice', perCall ? t('每次请求的价格。点击修改') : t('输入价（每百万 token）。点击修改'))
    }<span class="ps-sep">/</span>${
      slot('outPrice', t('输出价。点击修改'), perCall)
    }<span class="ps-sep">/</span>${
      slot('ratio', t('倍率：填了按倍率走（实际价 = 这里 × 输入/输出），不填按输入/输出单价走。点击修改'))
    }</span></td>
    <td>
      <div class="unit-cell">${currencyCell(offer)}</div>
    </td>
    <td><button class="ghost tiny" data-act="mark-free" data-offer="${esc(offer.id)}" title="${esc(t('把输入/输出价都设为 0，这条就进免费池（不进比价和自动选站）'))}">${t('标为免费')}</button></td>
  </tr>`
}

/** 分组视图：这个分组里有哪些模型。分组没了返回 null（弹窗自己收起） */
function groupSheetView() {
  const { providerId, group } = modelsSheet
  const site = state.modelsByGroup?.[providerId]
  const models = site?.[group] || []
  const keys = (state.credentials || []).filter(
    (c) => c.providerId === providerId && (c.group || '') === group,
  )
  // 分组被删掉了（卡片垃圾桶 / 分组倍率面板 / 比价页都能删）
  if (!site || (!(group in site) && keys.length === 0)) return null
  const ignoredCount = models.filter((m) => m.ignored).length
  return {
    // 这一弹窗里所有行共用一个作用域：这个站 + 这个分组
    scope: { providerId, group: group || '' },
    title: group ? groupDisplay(providerId, group) : t('未指定分组'),
    titleRename:
      modelsSheet.kind === 'group' && group
        ? { providerId, group }
        : null,
    meta: `${t('总 {n}', { n: models.length })} · ${t('忽略 {n}', { n: ignoredCount })} · ${t('可用 {n}', { n: Math.max(0, models.length - ignoredCount) })}${
      keys.length ? ` · ${t('{n} 把 Key 在这个分组', { n: keys.length })}` : ''
    }`,
    models,
    emptyTitle: t('这个分组还没同步过模型。'),
    emptyHint: keys.length
      ? t('点站点卡的「一键同步」，会按这把 Key 的分组拉一次。')
      : t('这个分组没有挂 Key（多半是比价页「＋」复制出来的），不会有模型同步进来。'),
    foot: ignoredCount > 0 ? t('其中 {n} 个已忽略：不参与比价、决策、探针和网关。', { n: ignoredCount }) : '',
  }
}

/** Key 视图：这把 Key 同步回来哪些模型，可按 总 / 忽略 / 可用 筛。Key 没了返回 null */
function keySheetView() {
  const { providerId, credentialId, filter } = modelsSheet
  const credential = (state.credentials || []).find(
    (c) => c.id === credentialId && c.providerId === providerId,
  )
  if (!credential) return null
  const all = state.modelsByCredential?.[credentialId] || []
  const ignored = all.filter((m) => m.ignored)
  const avail = all.filter((m) => !m.ignored)
  const models = filter === 'ignored' ? ignored : filter === 'avail' ? avail : all
  const segBtn = (id, label, n) =>
    `<button type="button" data-act="key-models-filter" data-filter="${id}" class="${
      filter === id ? 'active' : ''
    }">${label}<span class="seg-count">${n}</span></button>`
  const provider = (state.providers || []).find((p) => p.id === providerId)
  return {
    scope: { providerId, group: credential.group || '' },
    title: credential.group ? `${credential.label} · ${groupDisplay(providerId, credential.group)}` : credential.label,
    // 站点名后面补 Key 尾号：同一个站点常挂好几把 Key，只看标题分不清是哪一把
    site: `${provider?.name || ''} · sk-••••${credential.tail || '????'}`,
    seg: `<div class="seg gs-seg">${segBtn('all', t('总'), all.length)}${segBtn(
      'ignored',
      t('忽略'),
      ignored.length,
    )}${segBtn('avail', t('可用'), avail.length)}</div>`,
    meta:
      t('{n} 个模型', { n: models.length }) +
      (filter === 'ignored' ? ` · ${t('忽略的模型不参与比价、决策、探针和网关')}` : ''),
    models,
    emptyTitle:
      filter === 'ignored'
        ? t('这把 Key 没有忽略的模型。')
        : filter === 'avail'
          ? t('这把 Key 的模型全被忽略了。')
          : t('这把 Key 还没同步过模型。'),
    emptyHint:
      filter === 'all'
        ? t('点站点卡的「一键同步」，会按这把 Key 拉一次模型列表。')
        : filter === 'avail'
          ? t('去「放行总控」里取消勾选，它们就会回到可用。')
          : t('这把 Key 的模型都还在用，没有被忽略的。'),
    foot: '',
  }
}

/** 重画弹窗内容：自动轮询、一键同步、改倍率、改忽略之后都得跟着变 */
function paintGroupModels() {
  if (!modelsSheet) return
  const sheet = $('#group-models')
  const body = $('#group-models-body')
  if (!sheet || !body) return

  // 定价清单四列（模型/三数字/币种单位/操作），默认 520px 装不下；其余清单维持窄面板
  const panel = sheet.querySelector('.modal-panel')
  if (panel) {
    panel.classList.toggle('gs-panel-wide', ['pricing', 'ratecheck', 'catalog'].includes(modelsSheet.kind))
    panel.classList.toggle('gs-panel-catalog', modelsSheet.kind === 'catalog')
    panel.classList.toggle('gs-panel-pricing', modelsSheet.kind === 'pricing')
  }

  const provider = (state.providers || []).find((p) => p.id === modelsSheet.providerId)
  const view =
    modelsSheet.kind === 'key'
      ? keySheetView()
      : modelsSheet.kind === 'pricing'
        ? pricingSheetView()
        : modelsSheet.kind === 'ratecheck'
          ? rateCheckView()
          : modelsSheet.kind === 'catalog'
            ? siteCatalogView()
            : groupSheetView()
  // 目标没了（分组被删 / Key 被删）→ 弹窗没有存在意义，直接收起
  if (!view) {
    closeGroupModels()
    return
  }

  const siteText = view.site ?? provider?.name ?? ''
  const siteEl = $('#group-models-site')
  const titleEl = $('#group-models-title')
  if (siteEl) siteEl.textContent = siteText
  if (titleEl) {
    titleEl.textContent = view.title
    if (view.titleRename) {
      titleEl.dataset.renameProvider = view.titleRename.providerId
      titleEl.dataset.renameGroup = view.titleRename.group
      titleEl.setAttribute('contenteditable', 'true')
      const originalGroup = view.titleRename.group
      titleEl.title = originalGroup && originalGroup !== view.title
        ? `${t('原名')}：${originalGroup} · ${t('点进框里直接改名；点框外自动保存，Esc 取消')}`
        : t('点进框里直接改名；点框外自动保存，Esc 取消')
    } else {
      delete titleEl.dataset.renameProvider
      delete titleEl.dataset.renameGroup
      titleEl.setAttribute('contenteditable', 'false')
      titleEl.title = ''
    }
  }

  // 内容没变就不重写：15 秒自动轮询会重画页面，每次重建 DOM 会把滚动位置打回顶部。
  // （语言、显示币种、汇率也算进签名，它们一变价格文字就该跟着变。）
  const sig = JSON.stringify([
    getLang(),
    displayCur(),
    rateCny(),
    siteText,
    view.title,
    view.seg || '',
    view.meta,
    // 定价视图的行是可编辑输入框，整段 HTML 进签名；清单视图仍是只读行，用 models 就够
    view.customBody ?? view.models,
    view.foot,
  ])
  if (body.dataset.sig === sig) return
  body.dataset.sig = sig

  const scrollTop = body.scrollTop
  let inner
  if (view.customBody !== undefined) {
    // 定价视图：自带表格（可编辑输入框），不再套 gs-list 只读行
    inner = `${view.seg || ''}${view.customBody}`
  } else {
    const rows = view.models.map((m) => modelRowHtml(m, view.scope || {})).join('')
    const head = `
      <div class="gs-meta">
        <span class="hint">${view.meta}</span>
        <span class="grow"></span>
        <span class="hint">${t('价格：输入 / 输出，每百万 token')}</span>
      </div>`
    const empty = `<div class="empty small"><p>${view.emptyTitle}</p><p class="hint">${view.emptyHint}</p></div>`
    inner = `${view.seg || ''}${view.models.length ? head : ''}${
      view.models.length ? `<div class="gs-list">${rows}</div>` : empty
    }${view.foot ? `<p class="hint gs-foot">${view.foot}</p>` : ''}`
  }
  body.innerHTML = inner
  body.scrollTop = scrollTop
  translateDom(body)
}

// 定价弹窗里的搜索：只过滤本弹窗的行，不动全局筛选。
// 重画会丢焦点，画完把焦点和光标还回去，不然打一个字就得重新点输入框
document.addEventListener('change', async (event) => {
  if (event.target.id === 'monitor-interval') {
    const raw = String(event.target.value || '').trim()
    const interval = raw === '' ? MONITOR_INTERVAL_DEFAULT : Number(raw)
    if (!Number.isFinite(interval) || interval < 0) {
      toast(t('自动同步间隔要填 0（关闭）或正数（分钟）'), true)
      return
    }
    if (interval > 1440) {
      toast(t('自动同步间隔最大 1440 分钟（一天一次）；要关就填 0'), true)
      return
    }
    try {
      state = await api('PATCH', '/api/settings', { monitorIntervalMinutes: interval })
      await loadMonitor(monitorDays)
      render()
      toast(t('已保存同步间隔'))
    } catch (error) {
      toast(error.message || String(error), true)
    }
    return
  }
  if (event.target.id === 'default-unit-price') {
    const raw = String(event.target.value || '').trim()
    try {
      state = await api('PATCH', '/api/settings', { defaultUnitPrice: raw === '' ? null : Number(raw) })
      render()
      toast(t('已保存默认充值汇率'))
    } catch (error) {
      toast(error.message || String(error), true)
    }
    return
  }
  const id = event.target.id
  if (id !== 'pricing-sheet-group' && id !== 'pricing-sheet-model') return
  if (!modelsSheet || modelsSheet.kind !== 'pricing') return
  if (id === 'pricing-sheet-group') {
    modelsSheet.group = event.target.value || ''
    modelsSheet.model = ''
  } else {
    modelsSheet.model = event.target.value || ''
    modelsSheet.group = ''
  }
  paintGroupModels()
})

document.addEventListener('input', (event) => {
  if (event.target.id !== 'pricing-sheet-search') return
  if (!modelsSheet || modelsSheet.kind !== 'pricing') return
  modelsSheet.q = event.target.value
  paintGroupModels()
  const el = $('#pricing-sheet-search')
  if (el) {
    el.focus()
    el.setSelectionRange(el.value.length, el.value.length)
  }
})

// --------------------------------------------------------------- 免费池视图

/** 两栏共用的边界说明。放在切换控件上方，一次说清。 */
function freeNoteHtml() {
  // 整段交给 t()：句子里有 <code> 会被拆成多个文本节点，
  // 逐节点匹配翻不了，只能整段翻（和基准价页那三条说明同一个做法）。
  const inner =
    '<b>免费池独立于付费比价</b><span class="desc" style="display:block;margin-top:2px">这里的供给不参与「最便宜」判断和自动选站。只有你在客户端写 <code>free/</code> 前缀，或把地址换成 <code>/free/v1</code> 时才会用到。</span>'
  return `<div class="note-card">${t(inner)}</div>`
}

function freeSegHtml(relayCount, platformCount) {
  const btn = (pane, label, count) => `
    <button type="button" data-act="free-pane" data-pane="${pane}" class="${freePane === pane ? 'active' : ''}">
      ${label}<span class="seg-count">${count}</span>
    </button>`
  return `<div class="seg">${btn('relay', '中转站免费模型', relayCount)}${btn('platform', '平台积分', platformCount)}</div>`
}

/** 中转站侧：交给 web/free-relay.js 渲染（闸门与排序在 core/pricing/rank-free.js） */
function freeRelayPane(offers) {
  return renderFreeRelayPane({
    offers,
    providers: state.providers,
    crossPane: state.freePool?.crossPane || 'remaining',
    esc,
    t,
  })
}

/** 平台侧：交给 web/free-platform.js 渲染 */
function freePlatformPane(platforms) {
  return renderFreePlatformPane({
    platforms,
    accounts: state.freePool?.accounts || [],
    esc,
    t,
    formOpen: platformFormOpen,
    presets: state.catalog?.platforms || [],
    pending: platformConnectPending,
    icon,
  })
}

/** 发起一次平台授权：拿 authUrl → 开浏览器 → 轮询结果 */
async function connectPlatform(platformId) {
  try {
    const result = await api(`POST`, `/api/free/platforms/${platformId}/connect`, {})
    const connect = result.connect
    // 有些平台没有网页授权（ZCode 走桌面协议），连接器会标 local：读本机客户端即可，
    // 这种情况下没有 authUrl 是正常的，别当成错误。
    if (!connect?.authUrl && !connect?.local) throw new Error('平台没有返回授权地址')
    state = result
    // 记下等待状态：卡片上会显示「等待授权…已 N 秒」和服务端最近一次回应
    platformConnectPending = {
      platformId,
      authUrl: connect.authUrl || '',
      local: Boolean(connect.local),
      startedAt: Date.now(),
      elapsedMs: 0,
      reason: '',
    }
    connectCancelled = false
    render()
    if (connect.authUrl) {
      window.open(connect.authUrl, '_blank', 'noopener,noreferrer')
      toast('已打开授权页，完成后会自动回来')
    } else {
      toast('正在读本机客户端里的登录态…')
    }
    await waitForConnect(platformId, connect.state, connect.accountId)
  } catch (error) {
    finishConnect(error.message, true)
  }
}

/** 轮询授权结果：服务端说 ready 之前一直等，最长 5 分钟（与连接器的超时一致） */
async function waitForConnect(platformId, authState, accountId) {
  const deadline = Date.now() + 5 * 60 * 1000
  let ticks = 0
  while (Date.now() < deadline) {
    if (connectCancelled) return finishConnect(null, false)
    await new Promise((resolve) => setTimeout(resolve, 1500))
    if (connectCancelled) return finishConnect(null, false)

    let result
    try {
      result = await api(`POST`, `/api/free/platforms/${platformId}/connect/poll`, {
        state: authState,
        accountId,
      })
    } catch (error) {
      return finishConnect(error.message, true)
    }

    if (result.connectPoll?.ready) {
      state = result
      // 连上了但账号信息没读到：把原因带出去，别让用户以为一切完美
      return finishConnect(result.connectPoll.warning || null, false, true)
    }

    // 把服务端每次的回应显示出来：到底是「等浏览器授权」还是「正在读账号信息」
    if (platformConnectPending) {
      platformConnectPending.elapsedMs = Date.now() - platformConnectPending.startedAt
      platformConnectPending.reason = result.connectPoll?.reason || ''
      // 每 4 次（约 6 秒）重绘一次，避免每 1.5 秒重建 DOM 造成闪烁
      ticks += 1
      if (ticks % 4 === 0) render()
    }
  }
  finishConnect('授权超时，重新点一次「连接」', true)
}

/** 收尾：清掉等待状态并重绘 */
function finishConnect(message, isError, ok = false) {
  platformConnectPending = null
  connectCancelled = false
  render()
  if (ok) {
    toast('已连接')
    // 警告不是错误：连上了但昵称/额度暂时没读到，用普通提示而不是红色报错
    if (message) setTimeout(() => toast(message), 1500)
  } else if (message) {
    toast(message, isError)
  }
}

// ------------------------------------------------------- 免费池 · 平台账号

let pfAccountsPlatformId = null

const PF_STATUS_TEXT = { ok: '正常', expired: '已过期', error: '异常' }

function quotaSummary(quota) {
  if (!quota) return '—'
  const parts = []
  // 本周期剩余才是现在能用的量，包内剩余只作补充，别把两个数并排摆着让人挑
  const cycle = Number(quota.cycleRemaining)
  const size = Number(quota.cycleSize)
  if (Number.isFinite(cycle)) {
    parts.push(Number.isFinite(size) && size > 0 ? `本周期 ${cycle}/${size}` : `本周期 ${cycle}`)
  } else if (Number.isFinite(Number(quota.remaining))) {
    parts.push(`剩 ${quota.remaining}`)
  }
  if (Number.isFinite(cycle) && Number.isFinite(Number(quota.remaining)) && quota.remaining !== cycle) {
    parts.push(`套餐 ${quota.remaining}`)
  }
  if (quota.resetAt) parts.push(`重置 ${String(quota.resetAt).slice(0, 10)}`)
  return parts.join(' · ') || '—'
}

function openPfAccounts(platformId) {
  pfAccountsPlatformId = platformId
  const modal = $('#pf-accounts-modal')
  if (modal) modal.hidden = false
  renderPfAccounts()
}

function closePfAccounts() {
  const modal = $('#pf-accounts-modal')
  if (modal) modal.hidden = true
  pfAccountsPlatformId = null
}

function renderPfAccounts() {
  const body = $('#pf-accounts-body')
  if (!body) return
  const platform = (state?.freePool?.platforms || []).find((p) => p.id === pfAccountsPlatformId)
  if (!platform) {
    body.innerHTML = '<p class="hint">平台已经删掉了。</p>'
    return
  }
  const accounts = platform.accounts || []
  const head = `<p class="hint" style="margin:0 0 10px">${esc(platform.label || platform.connectorId)} · ${accounts.length} 个账号</p>`
  if (!accounts.length) {
    body.innerHTML = `${head}<p class="hint">还没有账号。点「连接」授权成功后会自己建一个。</p>`
    translateDom(body)
    return
  }
  body.innerHTML = `
    ${head}
    <table class="table">
      <thead>
        <tr><th>账号</th><th>状态</th><th>额度</th><th>最近签到</th><th></th></tr>
      </thead>
      <tbody>
        ${accounts
          .map(
            (account) => `
          <tr>
            <td>${esc(account.label || '—')}${account.hasSecret ? '' : ' <span class="badge warn">无凭据</span>'}</td>
            <td>${esc(t(PF_STATUS_TEXT[account.status] || account.status || '—'))}</td>
            <td>${esc(quotaSummary(account.quota))}</td>
            <td>${esc(account.lastCheckinAt ? String(account.lastCheckinAt).slice(0, 10) : '—')}</td>
            <td class="num"><button class="ghost danger" data-act="pf-account-delete" data-account="${esc(account.id)}">删除</button></td>
          </tr>`,
          )
          .join('')}
      </tbody>
    </table>`
  translateDom(body)
}

function renderFree() {
  const view = $('#view-free')
  if (!view) return
  const pool = state.freePool || {}
  const relay = pool.relay || []
  const platforms = pool.platforms || []

  // 分段控件永远显示：它是这一页的导航，藏起来会让用户以为「没有免费模型就没有平台栏」。
  // 每栏各自处理空态，各给各的下一步动作。
  view.innerHTML = `
    ${freeNoteHtml()}
    ${freeSegHtml(relay.length, platforms.length)}
    <div style="margin-top:16px">
      ${freePane === 'relay' ? freeRelayPane(relay) : freePlatformPane(platforms)}
    </div>`
}

// --------------------------------------------------------------- 比价视图

/** 官方有效成本的混合权重（与 offerCost 同一默认与限幅） */
function blendWeight() {
  const raw = Number(state?.settings?.blendInputWeight)
  return Number.isFinite(raw) ? Math.min(Math.max(raw, 0), 1) : 0.25
}

/**
 * 官方参照胶囊：基准价表里没有这个模型就不显示（不硬凑）。
 * 有效成本口径与站内供给一致（offerCost 同一算法，质量按 1），只是来源是官方价。
 */
function officialChipHtml(official) {
  if (!official || official.blendedCnyPerMtok === null) return ''
  // 只标原厂价。中转站里「站内美元」和人民币本来就是 1:1，把原厂价再折成一个
  // 站内价，只是同一个东西多乘一次汇率——看着像两个价，反而更乱。
  // 「这家站相对原厂打了几折」由价格列的「原厂 x%」回答，那里才是用来比的数。
  // 币种符号：¥ = 官方人民币价，$ = 站内美元，R$ = 真实美元（国外官方价）
  const cur = official.currency === 'CNY' ? '¥' : official.currency === 'RUSD' ? 'R$' : '$'
  const num = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : String(v))
  const title = t('原厂价（{cur}，每百万 token）：输入 {i} · 输出 {o}{peak}', {
    cur,
    i: num(official.in),
    o: num(official.out),
    peak: official.hasOffPeak ? t('；这个模型有峰谷价，站点是按其中一侧标倍率的') : '',
  })
  // 单位只写一次：两个数字共用结尾的 /M，每个数后面都挂一遍太碎
  return `<span class="official-chip" title="${esc(title)}">${t('原厂')} ${cur}${num(official.in)}/${cur}${num(official.out)} <span class="unit">/M</span></span>`
}

/**
 * 基准价口径角标：**这个站的原价是按官方峰价标的，还是按谷价标的**。
 *
 * 为什么必须标：中转站玩文字游戏——拿峰价当基准的站（峰价 2 × 0.07 = 0.14）倍率只有
 * 0.07，拿谷价当基准的站（谷价 1 × 0.14 = 0.14）倍率 0.14。**实际同一个价，倍率看着
 * 差一半**。角标把「基准是谁」摆在价格右上角，倍率就骗不了人了。
 *
 * 判定在服务端（core/pricing/peak-basis.js）：账单优先 → 标价兜底 → 模型没有官方
 * 峰谷价则不标。自定价（custom）**不标**——那是「跟峰谷无关」，标出来只是噪音。
 * 纯展示：不参与排序、有效成本、准入；offerCost 乘完倍率的价格一个字都不受影响。
 */
function baseBasisTitle(basis) {
  const o = basis?.official || null
  const fmt = (v) => (v === null || v === undefined || !Number.isFinite(Number(v)) ? '—' : String(v))
  const l = basis?.listed || {}
  const src = basis?.source === 'ledger'
    ? t('判据：账单原价 {a}/{b}', { a: fmt(basis?.ledger?.baseIn), b: fmt(basis?.ledger?.baseOut) })
    : t('判据：站上标价 {a}/{b}（未乘倍率）', { a: fmt(l.in), b: fmt(l.out) })
  const cmp = basis?.kind === 'peak'
    ? t('与官方峰价 {a}/{b} 一致', { a: fmt(o?.in), b: fmt(o?.out) })
    : t('与官方谷价 {a}/{b} 一致', { a: fmt(o?.offPeakIn), b: fmt(o?.offPeakOut) })
  const warn = basis?.conflict ? t('（标价与账单结论不同，以账单为准）') : ''
  return t('基准价口径：{cmp}{warn} · {src} · 倍率不可直接横向比较——同样实际单价，拿峰价当基准的站倍率天然只有拿谷价的一半', { cmp, warn, src })
}

/**
 * 峰谷双格角标：这家站这个模型按「峰价 / 谷价」两套计费。
 *
 * 两个小方框，当前时段那个亮绿、另一个灰——一眼看出现在按哪一侧算钱。
 * 时段由服务端 core/pricing/peak-slot.js 判定（api state 的 slot 字段），
 * 前端不自己算时间，避免两台机器的时钟/时区给出不同结论。
 */
function slotPairHtml(candidate) {
  if (!candidate?.hasOffPeak) return ''
  const now = state?.slot?.slot === 'peak' ? 'peak' : 'offpeak'
  const windows = (state?.slot?.windows || []).map(([a, b]) => `${String(a).padStart(2, '0')}–${String(b).padStart(2, '0')}`).join(' / ')
  const tip = t('这个模型按峰谷价计费：现在{label}时，按{label}价算。峰段：工作日 {w}（{clock} 判定）', {
    label: now === 'peak' ? t('峰') : t('谷'),
    w: windows || t('09–12 / 14–18'),
    clock: state?.slot?.clock || '',
  })
  const on = (k) => (now === k ? ' on' : ' off')
  return `<span class="slot-pair" title="${esc(tip)}"><i class="slot-chip${on('peak')}">${t('峰')}</i><i class="slot-chip${on('offpeak')}">${t('谷')}</i></span>`
}

/** 角标本体：只有 peak / offpeak 画（custom、none 一律不画） */
function baseBasisChipHtml(basis) {
  if (!basis || (basis.kind !== 'peak' && basis.kind !== 'offpeak')) return ''
  const label = basis.kind === 'peak' ? t('峰') : t('谷')
  return `<sup class="base-chip ${basis.kind}" title="${esc(baseBasisTitle(basis))}">${label}</sup>`
}

/**
 * DeepSeek V4.1 Flash 版本徽章（1214 / 1017 / 0910 / 人工版本 / 未标注）。
 *
 * 同一版本自动并到同一组；不同版本并存才报 conflict。
 * 判定在服务端 core/pricing/flash-version.js。
 */
function flashVersionChipHtml(info, target = null) {
  if (!info || !info.version) return ''
  const v = info.version
  const versionText = String(v).replace(/^v/, '')
  if (v === 'conflict') {
    const parts = Object.entries(info.parts || {}).map(([k, names]) => `${k}:${names.join('/')}`).join(' · ')
    return `<span class="ver-chip conflict" title="${esc(t('这一组里混了多个版本（{parts}）——不同代不能混，得分开', { parts }))}">${t('版本混了')}</span>`
  }
  const label = v === 'unknown' ? t('未标注') : versionText
  // 依据来源要写明：同一个「1017」可能是名字里带的、站点描述里写的，或人工指定的
  const srcLabel =
    info.source === 'manual'
      ? t('人工指定')
      : info.source === 'group'
        ? t('分组名')
        : info.source === 'site'
        ? t('站点描述')
        : info.source === 'name'
          ? t('模型名')
          : t('无依据')
  const manualMark = `${info.manual ? '*' : ''}${info.partial ? '?' : ''}`
  const clickable = target?.providerId
    ? ` data-act="set-flash-version" data-provider="${esc(target.providerId)}" data-model="${esc(target.modelKey || '')}" data-group="${esc(target.group || '')}" role="button" tabindex="0"`
    : ''
  const title =
    v === 'unknown'
      ? t('站点未声明版本（裸名 / -hc 这类）。官方 API 的 deepseek-flash 指向最新版，但中转站常不跟随更新，无法从名称判定{manual}', { manual: info.manual ? t(' · 人工指定') : '' })
      : t('版本 {v}{manual}；相同版本会自动合并为一组', { v: versionText, manual: info.manual ? t(' · 人工指定') : '' })
  const conflictNote = info.nameGroupConflict
    ? t(' · 分组名标注 {g} 与模型名 {n} 冲突，以模型名为准', { g: info.nameGroupConflict.group, n: info.nameGroupConflict.name })
    : ''
  const partialNote = info.partial
    ? t(' · 另有 {n} 条供给站点没写版本（未标注），这一行不是全都确定', { n: info.unknownCount ?? 0 })
    : ''
  const hint = `${conflictNote}${partialNote}${target?.providerId ? t(' · 点一下可人工指定任意 4 位版本（如 1214 / 1017 / 0910）；相同版本会自动合并') : ''}`
  return `<span class="ver-chip ${v}"${clickable} title="${esc(`${title} · 依据：${srcLabel}${hint}`)}">${label}${manualMark}</span>`
}

// --------------------------------------------------------------- 刷新

function paintAutoRefresh() {
  const btn = $('#autorefresh-btn')
  if (!btn) return
  btn.classList.toggle('is-off', !autoRefresh)
  const dot = $('#autorefresh-dot')
  if (dot) dot.style.background = autoRefresh ? 'var(--success)' : 'var(--faint)'
  btn.title = autoRefresh ? t('自动同步：开着，每 15 秒一次；点一下关闭') : t('自动同步已关，点一下开启')
}

/**
 * 重新拉一次 state 并重绘。
 * - 正在输入（焦点在表单元素里）时跳过，避免打断填写
 * - 比价/决策页用完整 state，其它页用 ?light=1（服务端只裁掉 decisions 这一大块；
 *   scores 保留——概览/探针/网关页和通知中心都靠它，停在这些页时评分才会跟着轮询更新）
 * - 重绘后恢复滚动位置
 */
// --------------------------------------------- 改价暂存（2 秒去抖）

/**
 * 比价页改价的烦恼：填完输入价，表格歋地就重排了，还没来得及改输出价就找不到行了。
 *
 * 规矩：输入价 / 输出价 / 倍率 / 单位 / 币种都算「改价行为」。改一下先落本地、
 * 不提交不重排；停手 2 秒才一次性提交，然后才计入真实价格变动（重排）。
 * 2 秒内接着改同一行，计时器重置——直到改完为止整张表纹丝不动。
 */
const PRICE_EDIT_DEBOUNCE_MS = 2000
const pendingPriceEdits = new Map() // offerId → { fields, timer }
let pendingSortRender = false

/** 把一次改动暂存起来：本地先生效（界面反映你输的值），提交和重排都推迟 */
function stagePriceEdit(offerId, field, value) {
  // 本地先生效：任何原因触发重绘（另一行 flush、切页）都不会丢你刚输的值。
  // 定价弹窗读的是 pricingOffers（全量清单），state.offers 里没有被忽略的行，
  // 所以两份都要同步改，否则重画后定价页还是旧值。
  for (const list of [state.offers, state.unpriced, pricingOffers.offers]) {
    const local = list?.find?.((o) => o.id === offerId)
    if (local) local[field] = value
  }
  const entry = pendingPriceEdits.get(offerId) || { fields: {}, timer: null }
  clearTimeout(entry.timer)
  entry.fields[field] = value
  entry.timer = setTimeout(() => void flushPriceEdits(offerId), PRICE_EDIT_DEBOUNCE_MS)
  pendingPriceEdits.set(offerId, entry)
}

/** 停手 2 秒：把这一行的所有暂存改动一次性提交，然后才重排 */
async function flushPriceEdits(offerId) {
  const entry = pendingPriceEdits.get(offerId)
  if (!entry) return
  pendingPriceEdits.delete(offerId)
  clearTimeout(entry.timer)
  try {
    state = await api('PATCH', `/api/offers/${offerId}`, entry.fields)
    scheduleSortRender()
  } catch (error) {
    toast(error.message, true)
  }
}

/** 暂存改动落库后要重排上屏；但焦点还在比价表里就先等它离开，别把正在编辑的下一行打飞 */
function scheduleSortRender() {
  pendingSortRender = true
  trySortRender()
}
function trySortRender() {
  if (!pendingSortRender) return
  const el = document.activeElement
  if (el && el.closest && el.closest('.pricing-table')) return
  pendingSortRender = false
  render()
}
// 焦点一离开比价表就把欠着的重排补上（点别处、切页都会触发 focusout）
document.addEventListener('focusout', () => setTimeout(trySortRender, 0))

// 关页面前的兜底：暂存中（还没到 2 秒）的改价用 keepalive 补发，尽力而为
window.addEventListener('beforeunload', () => {
  for (const [offerId, entry] of pendingPriceEdits) {
    clearTimeout(entry.timer)
    try {
      fetch(`/api/offers/${offerId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(entry.fields),
        keepalive: true,
      })
    } catch {
      /* 尽力而为，失败就丢这最后 2 秒内的改动 */
    }
  }
})

function mergeStatePatch(patch) {
  if (!patch || typeof patch !== 'object') return state
  const next = { ...state }
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) continue
    next[key] = value
  }
  return next
}

async function refreshState({ silent = false } = {}) {
  const focused = document.activeElement
  if (focused && /^(INPUT|TEXTAREA|SELECT)$/.test(focused.tagName)) return
  // 改价暂存中：轮询拿回的是没含暂存改动的服务端状态，会把正在编辑的值冲掉；
  // 停手 2 秒后 flushPriceEdits 自己会拉新状态并重排。
  // 价格单位切换的 2 秒暂存同理：服务端还是旧单位，拉回来会把刚选的冲掉
  if (pendingPriceEdits.size > 0) return
  if (pendingDisplayCurrency !== null) return
  const scroller = $('.content')
  const scrollTop = scroller ? scroller.scrollTop : 0
  const light = !HEAVY_TABS.has(activeTab)
  try {
    const next = await api('GET', `/api/state${light ? '?light=1' : ''}`)
    state = light && state ? mergeStatePatch(next) : next
    // 用量页默认 30 天与 state.usage 同口径：清掉旧快照轮询才能生效
    // （此前点过范围按钮后快照永不清空，用量页一直渲染旧数据）
    if (usageRange === 30 && !usageCustom) usageData = null
    render()
    if (scroller) scroller.scrollTop = scrollTop
  } catch (error) {
    if (!silent) toast(String(error), true)
  }
}

function scheduleRefresh() {
  if (refreshTimer) clearInterval(refreshTimer)
  refreshTimer = null
  if (!autoRefresh) return
  refreshTimer = setInterval(() => {
    if (document.visibilityState === 'hidden') return
    void refreshState({ silent: true })
  }, AUTOREFRESH_MS)
}

function setAutoRefresh(next) {
  autoRefresh = Boolean(next)
  localStorage.setItem(AUTOREFRESH_KEY, autoRefresh ? '1' : '0')
  paintAutoRefresh()
  scheduleRefresh()
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState !== 'visible') return
  // 回到前台立刻补一次，别让人盯着切走前的旧数据
  if (autoRefresh) {
    void refreshState({ silent: true })
    if (activeTab === 'channels') void loadChannels({ silent: true })
    return
  }
  // 关掉自动刷新时：刚登录过（5 分钟内）也要补一次——那次的余额是后端后到的
  const recent = [...lastLoginSuccessAt.values()].some((at) => Date.now() - at < 5 * 60 * 1000)
  if (recent) void refreshState({ silent: true })
})

// --------------------------------------------------------------- 忽略模型

let ignoredQuery = ''
// 右栏多选（身份键）、筛选（all/ignored/allowed）、通配输入
let igChecked = new Set()
let igFilter = 'all'
let igGlob = ''

/**
 * 通配匹配：`*` 代表任意串，其余字符按**字面量**比对（绝不当正则用，用户输 `qwen*` 就是 qwen 开头）。
 * 大小写不敏感。空模式不命中任何东西。
 */
function igGlobMatch(pattern, text) {
  const raw = String(pattern || '').trim()
  if (!raw) return false
  const target = String(text || '')
  if (!raw.includes('*')) return target.toLowerCase() === raw.toLowerCase()
  const body = raw
    .split('*')
    .map((seg) => seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('.*')
  return new RegExp(`^${body}$`, 'i').test(target)
}

/** 通配能命中哪些模型：身份键、展示名、任一写法都算 */
function igGlobHits(pattern, rows) {
  return (rows || []).filter(
    (row) =>
      igGlobMatch(pattern, row.id) ||
      igGlobMatch(pattern, row.display) ||
      (row.names || []).some((name) => igGlobMatch(pattern, name)),
  )
}

/** 当前「对外放行」的模型身份键；null = 全部放行 */
function exposedModelKeys() {
  const ex = state.settings?.gateway?.expose
  if (!ex || ex.mode !== 'custom') return null
  return (ex.rules || []).filter((r) => r && r.type === 'model').map((r) => r.modelKey)
}

let igGroupNames = new Map()
// 左栏当前选中的模型组（重画面板后保持选中）
let igSelected = null

// 厂牌前缀表与 vendorOf / vendorLabel 移到了 free-relay.js（胶囊配色与这里共用一份）

/**
 * 当前所有出现过的模型（**按身份键合并**）+ 覆盖站点数 + 各站写法。
 *
 * 忽略是按身份键生效的（忽略一个写法 = 忽略整个模型），所以列表也必须按身份键
 * 列一条——否则用户会看到两行「同一个模型」，勾掉一行另一行还在比价里，
 * 与忽略的实际效果自相矛盾。
 */
function knownModels() {
  const rows = new Map() // identity → { id, display, providers:Set, names:Set }
  const touch = (name) => {
    const raw = String(name || '').trim()
    if (!raw) return null
    const id = identityOf(raw)
    let row = rows.get(id)
    if (!row) {
      row = { id, display: displayModel(id), providers: new Set(), names: new Set() }
      rows.set(id, row)
    }
    row.names.add(raw)
    return row
  }
  // 站点数按 providerId 去重：一个站同时列了两种写法也只算一个站
  for (const offer of state.offers || []) {
    const row = touch(offer.modelKey || offer.upstreamName)
    if (row) row.providers.add(offer.providerId)
  }
  // 被忽略 / 已下线的名字不在 offers 里了，但还得出现在列表里（否则没法取消忽略）
  for (const entry of state.modelIndex || []) {
    const row = touch(entry.name)
    if (!row) continue
    if (row.providers.size === 0) row.sites = Math.max(row.sites || 0, entry.sites)
  }
  for (const name of state.settings?.ignoredModels || []) touch(name)
  return [...rows.values()]
    .map((row) => ({
      ...row,
      sites: row.providers.size || row.sites || 0,
      names: [...row.names].sort(),
    }))
    .sort((a, b) => a.display.localeCompare(b.display))
}

/** 按厂牌分组，组内按名字排；组按「未忽略数量多的在前」排，方便先处理没管过的 */
function groupModels(rows) {
  const ignored = new Set((state.settings?.ignoredModels || []).map(identityOf))
  const groups = new Map()
  for (const row of rows) {
    const key = vendorOf(row.display)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(row)
  }
  return [...groups.entries()]
    .map(([key, items]) => ({
      key,
      label: vendorLabel(key),
      items,
      ignoredCount: items.filter((row) => ignored.has(row.id)).length,
    }))
    .sort((a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label))
}

/**
 * 忽略模型面板：左右两栏（2026-10-29 重做，旧的复选框树太臃肿）。
 *
 *   左栏：厂牌模型组，一张张圆角卡，默认不展开任何一组；
 *   右栏：点中组里的模型逐行开关——灰「已忽略」/ 橙黄「已显示」，
 *          与分组/Key 弹窗的开关徽章同款；另有「整组忽略 / 全部显示」。
 *
 * 这里的开关仍是**身份键口径**（整类）：面板管的是「一类模型」的全局忽略，
 * 变体一起消失；要「这一行就是这一行」的单行例外，去分组弹窗（modelOverrides）。
 */
function openIgnoredModels() {
  const modal = $('#prov-modal')
  const title = $('#prov-modal-title')
  const body = $('#prov-modal-body')
  if (!modal || !body) return
  // 忽略名单里可能存着历史写法（未合并前的名字），统一映射到身份键再比对
  const ignored = new Set((state.settings?.ignoredModels || []).map(identityOf))
  const rows = knownModels()
  igGlob = String($('#ig-glob')?.value ?? igGlob ?? '')
  const q = ignoredQuery.trim().toLowerCase()
  // 搜索要匹配展示名和它的所有写法
  const exposedKeys = exposedModelKeys()
  const exposedSet = exposedKeys ? new Set(exposedKeys.map(identityOf)) : null
  // 单行放行/忽略（分组/Key 弹窗里勾的那些）：键是「站点::分组::模型」，
  // 不是纯模型名——必须按结尾的模型名去配，否则面板里永远看不到这些手动设置。
  const overrides = state.settings?.modelOverrides || {}
  const overrideEntries = Object.entries(overrides)
  const overrideOf = (row, value) =>
    overrideEntries.find(([key, val]) => {
      if (val !== value) return false
      const model = key.split('::').pop()
      return row.names.includes(model) || identityOf(model) === row.id
    })?.[0] || ''
  const overrideShownIds = new Set(
    overrideEntries
      .filter(([, val]) => val === 'shown')
      .map(([key]) => identityOf(key.split('::').pop())),
  )
  // 「只看已放行」既认对外输出白名单，也认分组弹窗里的单行放行——两处都是「放行」，
  // 用户不会区分它们存在哪个设置里。
  const isAllowedRow = (row) => !ignored.has(row.id) || overrideShownIds.has(row.id)
  // 已不在榜单里的行默认不展示：后台忽略记录保留，模型回榜后自动重新出现
  const shownRows = rows.filter((row) => Number(row.sites) > 0)
  const shown = shownRows.filter((row) => {
    const hitSearch =
      !q ||
      row.display.toLowerCase().includes(q) ||
      row.names.some((name) => name.toLowerCase().includes(q))
    // 筛选与搜索叠加：两个开关只收窄，不替代搜索
    const hitFilter =
      igFilter === 'all' ||
      (igFilter === 'ignored' ? ignored.has(row.id) : isAllowedRow(row))
    return hitSearch && hitFilter
  })
  const groups = groupModels(shown)
  igGroupNames = new Map(groups.map((g) => [g.key, g.items.map((row) => row.id)]))
  // 搜索后选中的组可能被滤掉：滤没了就回落到未选中（右侧给提示）
  const selected = groups.find((g) => g.key === igSelected) || null
  title.textContent = t('放行总控')
  const exceptionOf = (row) => overrideOf(row, 'shown')
  const exceptionCount = rows.filter((row) => exceptionOf(row)).length
  const chipOf = (row) => {
    const classIgnored = ignored.has(row.id)
    const exception = exceptionOf(row)
    const on = classIgnored
    if (exception) {
      return `<button type="button" class="badge ig-chip ig-exc"
        data-act="toggle-ig-model" data-id="${esc(row.id)}" data-exc="${esc(exception)}" aria-pressed="false"
        title="${esc(t('这一行在分组弹窗里手动放行过（{key}）；点一下取消放行，回到整类口径', { key: exception }))}"
      >${t('单行放行 · 在用')}</button>`
    }
    return `<button type="button" class="badge ig-chip${on ? ' ig-on' : ' ig-off'}"
      data-act="toggle-ig-model" data-id="${esc(row.id)}" aria-pressed="${on}"
      title="${on ? esc(t('点击显示：恢复参与比价、决策、探针和网关')) : esc(t('点击忽略：不参与比价、决策、探针和网关'))}"
    >${on ? t('已忽略') : t('已显示')}</button>`
  }
  body.innerHTML = `
    <p class="hint" style="margin:0 0 10px"
      title="${esc(t('点左边的模型组，在右边逐个开关：灰「已忽略」不参与比价、决策、探针和网关；橙黄「已显示」在用。'))}">
      ${t('灰=已忽略（不参与比价/决策/探针/网关），橙=在用。')}
      ${exceptionCount > 0 ? `<b>${t('另有 {n} 个单行放行仍在用。', { n: exceptionCount })}</b>` : ''}
    </p>
    <div class="toolbar" style="margin-bottom:8px;flex-wrap:wrap;gap:8px">
      <input id="ig-search" class="search" type="search" placeholder="${t('搜索模型名…')}" value="${esc(ignoredQuery)}" />
      <input id="ig-glob" class="search" type="text" placeholder="${t('通配：qwen* 或 *-preview')}" value="${esc(igGlob)}" style="max-width:180px" />
      <button class="ghost tiny" data-ig-glob-run>${t('按此通配忽略')}</button>
      <button class="ghost tiny" data-act="merge-models" title="${esc(t('把同一个模型的不同写法归到一起（少个 v、点写成横线、带日期尾巴）'))}">${icon('swap')}${t('同模型合并')}</button>
      <span class="grow"></span>
      <span class="hint" style="margin:0">${t('{n} / {total} 个模型', { n: shown.length, total: shownRows.length })}</span>
    </div>
    <div class="toolbar" style="margin-bottom:4px;flex-wrap:wrap;gap:6px">
      ${['all', 'ignored', 'allowed']
        .map(
          (key) =>
            `<button class="ghost tiny${igFilter === key ? ' is-on' : ''}" data-ig-filter="${key}" aria-pressed="${igFilter === key}">${
              key === 'all' ? t('全部') : key === 'ignored' ? t('只看已忽略') : t('只看已放行')
            }</button>`,
        )
        .join('')}
    </div>
    <div class="toolbar" style="margin-bottom:8px;flex-wrap:wrap;gap:6px">
      <span class="hint" style="margin:0" data-ig-checked-count>${t('已勾选 {n} 个', { n: igChecked.size })}</span>
      <button class="ghost tiny" data-ig-bulk-checked="ignore" ${igChecked.size ? '' : 'disabled'}>${t('忽略所选（{n}）', { n: igChecked.size })}</button>
      <button class="ghost tiny" data-ig-bulk-checked="show" ${igChecked.size ? '' : 'disabled'}>${t('恢复所选（{n}）', { n: igChecked.size })}</button>
      <button class="ghost tiny" data-act="ignore-all-models">${t('忽略全部')}</button>
      <span class="grow"></span>
      <button class="ghost tiny" data-act="expose-reset">${t('恢复全部放行')}</button>
    </div>
    <div class="ig-split">
      <div class="ig-pane-left">
        ${groups
          .map(
            (group) => `
          <button type="button" class="ig-vendor-row${group.key === igSelected ? ' active' : ''}"
            data-ig-pick="${esc(group.key)}">
            <span class="ig-vendor">${esc(group.label)}</span>
            <span class="hint">${t('{n} 个模型', { n: group.items.length })}${
              group.ignoredCount ? ` · ${t('已忽略 {n}', { n: group.ignoredCount })}` : ''
            }</span>
          </button>`,
          )
          .join('')}
      </div>
      <div class="ig-pane-right">
        ${!selected
          ? `<p class="hint" style="margin:10px 4px">${t('点一个模型组，看里面的模型。')}</p>`
          : `
          <div class="ig-detail-head">
            <b>${esc(selected.label)}</b>
            <span class="hint">${t('{n} 个模型 · 已忽略 {m}', { n: selected.items.length, m: selected.ignoredCount })}</span>
            <span class="grow"></span>
            <button class="ghost tiny" data-ig-bulk="ignore" data-group="${esc(selected.key)}">${t('整组忽略')}</button>
            <button class="ghost tiny" data-ig-bulk="show" data-group="${esc(selected.key)}">${t('全部显示')}</button>
          </div>
          ${selected.items
            .map((row) => {
              // 放行状态（对外输出白名单）：非白名单模式不显示，避免每行都挂一个没有信息的徽章
              const exposeChip = exposedSet
                ? exposedSet.has(row.id)
                  ? `<span class="badge ok" title="${esc(t('这个模型在「对外输出」白名单里：网关会放行它'))}">${t('已放行')}</span>`
                  : `<span class="badge muted" title="${esc(t('这个模型不在「对外输出」白名单里：网关不会暴露它'))}">${t('未放行')}</span>`
                : ''
              return `
            <div class="ig-model-row" title="${esc(row.names.join(' / '))}">
              <input type="checkbox" class="ig-check" data-ig-check="${esc(row.id)}" ${
                igChecked.has(row.id) ? 'checked' : ''
              } aria-label="${esc(t('选中 {name}', { name: row.display }))}" />
              <span class="mono">${esc(row.display)}${
                row.names.length > 1
                  ? ` <span class="badge">${t('合并 {n} 种写法', { n: row.names.length })}</span>`
                  : ''
              }</span>
              <span class="hint">${row.sites ? t('{n} 个站', { n: row.sites }) : t('已不在榜单里')}</span>
              ${exposeChip}
              ${chipOf(row)}
            </div>`
            })
            .join('')}`}
      </div>
    </div>`
  modal.hidden = false
}

/** 整组忽略 / 全部显示：一次 PATCH，不打断在输入框里的搜索词 */
async function bulkIgnoreGroup(key, ignore) {
  const ids = igGroupNames.get(key) || []
  const current = new Set((state.settings?.ignoredModels || []).map(identityOf))
  for (const id of ids) (ignore ? current.add : current.delete).call(current, id)
  try {
    // enforceIgnored：这次点的这一类「必须消失」——服务端会顺手清掉它上面遗留的
    // 单行显示例外（否则整组忽略之后还会单蹦一行出来）
    const body = { ignoredModels: [...current] }
    if (ignore) body.enforceIgnored = [...ids]
    state = await api('PATCH', '/api/settings', body)
    render()
    openIgnoredModels()
    toast(
      ignore
        ? t('已忽略「{name}」全部模型', { name: vendorLabel(key) })
        : t('已恢复「{name}」全部模型', { name: vendorLabel(key) }),
    )
  } catch (error) {
    toast(String(error), true)
  }
}

/**
 * 批量操作：勾选的模型一次忽略/恢复。
 * 模型一多，逐个点开关就是折磨（用户原话「好几十个模型，一个个点进去能累死」）。
 */
async function bulkIgnoreChecked(ignore) {
  const ids = [...igChecked]
  if (!ids.length) return
  const rows = knownModels().filter((row) => igChecked.has(row.id))
  const names = rows.map((row) => row.display)
  const preview = names.slice(0, 6).join('、') + (names.length > 6 ? ' 等' : '')
  if (!confirm(
    ignore
      ? `将忽略 ${ids.length} 个模型：${preview}。\n它们会退出比价、决策、探针和网关。继续？`
      : `将恢复 ${ids.length} 个模型：${preview}。\n它们会重新参与比价、决策、探针和网关。继续？`,
  )) return
  const current = new Set((state.settings?.ignoredModels || []).map(identityOf))
  for (const id of ids) {
    if (ignore) current.add(id)
    else current.delete(id)
  }
  try {
    const body = { ignoredModels: [...current] }
    if (ignore) body.enforceIgnored = ids
    state = await api('PATCH', '/api/settings', body)
    igChecked = new Set()
    render()
    openIgnoredModels()
    toast(ignore ? `已忽略 ${ids.length} 个模型` : `已恢复 ${ids.length} 个模型`)
  } catch (error) {
    toast(String(error && error.message ? error.message : error), true)
  }
}

/**
 * 一次忽略榜单里的全部模型。
 * 「恢复全部放行」的反向操作，同样要确认——改的是全局设置，不能静默执行。
 */
async function ignoreAllModels() {
  const rows = knownModels().filter((row) => Number(row.sites) > 0)
  if (!rows.length) return
  const ids = rows.map((row) => row.id)
  if (!confirm(`将忽略全部 ${ids.length} 个模型。\n它们会退出比价、决策、探针和网关；之后可以逐个或整组恢复。继续？`)) return
  const current = new Set((state.settings?.ignoredModels || []).map(identityOf))
  for (const id of ids) current.add(id)
  // 勾选可以压过忽略（「我单独勾的必须收到流量」），不清掉的话决策页会留下已勾选的那几条
  const pinned = (state.decisions || []).filter((d) => d.pinnedOfferId).length
  try {
    if (pinned > 0) await api('POST', '/api/decisions/clear-pins', {})
    state = await api('PATCH', '/api/settings', { ignoredModels: [...current], enforceIgnored: ids })
    igChecked = new Set()
    render()
    openIgnoredModels()
    toast(`已忽略全部 ${ids.length} 个模型${pinned ? `，并清除了 ${pinned} 个手动勾选` : ''}`)
  } catch (error) {
    toast(error.message || String(error), true)
  }
}

/** 按通配忽略：先本地试算命中多少个，弹一句确认，绝不盲改 */
async function ignoreByGlob() {
  const input = $('#ig-glob')
  const pattern = String((input && input.value) || igGlob || '').trim()
  igGlob = pattern
  if (!pattern) {
    toast('先填一个通配，例如 qwen* 或 *-preview', true)
    return
  }
  const rows = knownModels()
  const hits = igGlobHits(pattern, rows)
  if (!hits.length) {
    toast(`「${pattern}」没有命中任何模型，什么都没改`, true)
    return
  }
  const names = hits.map((row) => row.display)
  const preview = names.slice(0, 6).join('、') + (names.length > 6 ? ` 等 ${names.length} 个` : '')
  if (!confirm(`「${pattern}」将忽略 ${hits.length} 个模型：${preview}。\n它们会退出比价、决策、探针和网关。继续？`)) return
  const current = new Set((state.settings?.ignoredModels || []).map(identityOf))
  const ids = hits.map((row) => row.id)
  for (const id of ids) current.add(id)
  try {
    state = await api('PATCH', '/api/settings', { ignoredModels: [...current], enforceIgnored: ids })
    igChecked = new Set()
    render()
    openIgnoredModels()
    toast(`已按「${pattern}」忽略 ${ids.length} 个模型`)
  } catch (error) {
    toast(String(error && error.message ? error.message : error), true)
  }
}

/** 只放行勾选的模型（对外输出白名单）；不动路由与计费 */
async function exposeOnlyChecked() {
  const ids = [...igChecked]
  if (!ids.length) return
  const names = knownModels().filter((row) => igChecked.has(row.id)).map((row) => row.display)
  if (!confirm(`只对外放行 ${ids.length} 个模型：${names.slice(0, 6).join('、')}${names.length > 6 ? ' 等' : ''}。\n外部 /v1/models 将只看到这些；路由、计费不变。继续？`)) return
  try {
    state = await api('PUT', '/api/gateway/expose', {
      mode: 'custom',
      rules: ids.map((modelKey) => ({ type: 'model', modelKey })),
    })
    render()
    openIgnoredModels()
    toast(`已只放行 ${ids.length} 个模型`)
  } catch (error) {
    toast(String(error && error.message ? error.message : error), true)
  }
}

/** 恢复全部放行 */
async function exposeReset() {
  const ignoredCount = (state.settings?.ignoredModels || []).length
  if (!confirm(`全部放行：取消全部 ${ignoredCount} 个模型的忽略，并把对外输出恢复为「全部放行」。继续？`)) return
  try {
    // 单行忽略（modelOverrides=ignored）一起清掉；单行放行（shown）留着不影响
    const overrides = { ...(state.settings?.modelOverrides || {}) }
    for (const [key, value] of Object.entries(overrides)) {
      if (value === 'ignored') delete overrides[key]
    }
    state = await api('PATCH', '/api/settings', { ignoredModels: [], modelOverrides: overrides })
    state = await api('PUT', '/api/gateway/expose', { mode: 'all', rules: [] })
    render()
    openIgnoredModels()
    toast('已全部放行：忽略名单已清空')
  } catch (error) {
    toast(String(error && error.message ? error.message : error), true)
  }
}

async function toggleIgnoredModel(name, checked) {
  // name 传进来就是身份键；名单统一存身份键，忽略才会「一处生效到所有写法」
  const current = new Set((state.settings?.ignoredModels || []).map(identityOf))
  if (checked) current.add(identityOf(name))
  else current.delete(identityOf(name))
  try {
    const body = { ignoredModels: [...current] }
    if (checked) body.enforceIgnored = [identityOf(name)]
    state = await api('PATCH', '/api/settings', body)
    render()
    const label = displayModel(name)
    toast(checked ? t('已忽略 {name}', { name: label }) : t('已显示 {name}', { name: label }))
  } catch (error) {
    toast(String(error), true)
  }
}

// --------------------------------------------------------------- 同模型合并

/**
 * 合并弹窗。
 *
 * 两块内容：
 *   1. 已归并：规则（大小写 / 4-5 ↔ 4.5 / v 前缀 / 日期尾巴）自动归到一起的名字，可单个拆开
 *   2. 疑似：形状被剥到「同一族」但规则没合的名字（典型：-thinking / -highspeed 尾巴），
 *      给个一键合并——这类可能真不是同一个模型（高速版常贵一倍），所以要人点确认
 */
function openModelMerge() {
  const modal = $('#prov-modal')
  const title = $('#prov-modal-title')
  const body = $('#prov-modal-body')
  if (!modal || !body) return
  const data = state.modelMerge || { groups: [], suggestions: [], aliasCount: 0, aliases: {} }
  const aliasCount = Number(data.aliasCount) || 0
  title.textContent = t('同模型合并')

  const siteCount = (offers) => new Set((offers || []).map((o) => o.providerId)).size

  const groupHtml = data.groups.length
    ? data.groups
        .map((group) => {
          const members = group.members
            .map((m) => {
              const manual = Object.prototype.hasOwnProperty.call(data.aliases || {}, m.name)
              return `<div class="ig-row ig-child">
                <span class="mono" style="flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(m.name)}</span>
                <span class="hint">${t('{n} 个站', { n: m.sites })}</span>
                <button class="ghost tiny" data-act="merge-split" data-name="${esc(m.name)}" title="${t('让它自成一档，不再和别的写法合并')}">拆开</button>
                ${manual ? `<span class="badge">${t('手动')}</span>` : ''}
              </div>`
            })
            .join('')
          return `<div class="ig-group">
            <div class="ig-row ig-group-head">
              <span class="mono" style="flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(group.display || group.id)}</span>
              <span class="hint">${t('{n} 种写法 · {s} 个站', { n: group.members.length, s: siteCount(group.offers) })}</span>
            </div>
            <div class="ig-children">${members}</div>
          </div>`
        })
        .join('')
    : `<p class="hint" style="margin:6px 0 0">${t('没有需要归并的名字：每个模型在名下都只有一种写法。')}</p>`

  const suggestionHtml = data.suggestions.length
    ? data.suggestions
        .map((sug) => {
          const target = sug.target || sug.loose
          const speed = sug.reason === 'speed'
          // 按「当前身份」分组显示：用户要看清「现在它是几个模型，合并后变成一个」，
          // 平铺一串名字会让人以为所有名字都要重组
          const byId = new Map()
          for (const m of sug.members) {
            if (!byId.has(m.id)) byId.set(m.id, [])
            byId.get(m.id).push(m)
          }
          const rows = [...byId.entries()]
            .map(([id, list]) => {
              const names = list.map((m) => m.name).join(' / ')
              const sites = list.reduce((sum, m) => sum + m.sites, 0)
              const already = id === target
              return `<div class="ig-row ig-child">
                <span class="mono" style="flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(names)}</span>
                <span class="hint">${t('{n} 个站', { n: sites })}</span>
                ${already ? `<span class="badge ok">${t('已在此组')}</span>` : ''}
              </div>`
            })
            .join('')
          const names = sug.members.map((m) => m.name)
          return `<div class="ig-group">
            <div class="ig-row ig-group-head">
              <span class="mono" style="flex:1 1 auto;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(target)}</span>
              ${speed ? `<span class="badge warn" title="${t('高速版/极速版通常单独计价，合并前先确认价格')}">${t('可能不同价')}</span>` : ''}
              <span class="hint">${t('{n} 个模型 · {m} 种写法', { n: byId.size, m: sug.members.length })}</span>
              <button class="ghost tiny" data-act="merge-do" data-names="${esc(JSON.stringify(names))}" data-target="${esc(target)}">${t('合并成一个')}</button>
            </div>
            <div class="ig-children">${rows}</div>
          </div>`
        })
        .join('')
    : `<p class="hint" style="margin:6px 0 0">${t('没有疑似未合并的写法。')}</p>`

  body.innerHTML = `
    <p class="hint" style="margin:0 0 12px">
      ${t('同一个模型在不同站写法不一（少个 v、点写成横线、带日期尾巴）时，网关会把它们当成两个模型。已归并的名字在比价、智能决策和网关模型清单里当作同一个模型。写给上游的模型名不受影响。')}
    </p>
    <h4 class="section-title" style="margin-top:0">${t('已归并')}${data.groups.length ? `（${data.groups.length}）` : ''}</h4>
    <div class="ig-list">${groupHtml}</div>
    <h4 class="section-title">${t('疑似还没合并')}${data.suggestions.length ? `（${data.suggestions.length}）` : ''}</h4>
    <p class="hint" style="margin:0 0 8px">
      ${t('这些名字差在 -thinking / -preview / -highspeed / -high / -low / -medium 这类尾巴上：可能只是叫法不同，也可能是真的不同型号（高速版常贵一倍）。确认价格后再合。')}
    </p>
    <div class="ig-list">${suggestionHtml}</div>
    ${aliasCount ? `<p class="hint" style="margin-top:12px">${t('当前有 {n} 条手动合并。', { n: aliasCount })}<button class="ghost tiny" data-act="merge-reset">${t('全部恢复自动')}</button></p>` : ''}`
  modal.hidden = false
}

/** 执行合并：把 data-names 里的名字全指到 target（target 是规整后的合并键） */
async function doMergeModels(button) {
  const names = JSON.parse(button.dataset.names || '[]')
  const target = button.dataset.target || names[0]
  if (!names.length || !target) return
  await withBusy(button, async () => {
    try {
      state = await api('POST', '/api/models/merge', { names, target })
      render()
      openModelMerge()
      toast(t('已合并 {n} 种写法到「{name}」', { n: names.length, name: target }))
    } catch (error) {
      toast(String(error), true)
    }
  })
}

// --------------------------------------------------------------- 决策视图

// 不可用的原因。「冷却」只留给真正的上游冷却（限流）：余额不足是账单问题，
// 写成「冷却中」等于把「去充值」藏起来，用户根本不知道该干什么。
const BLOCKED_LABEL = {
  quota: '余额不足',
  budget: '单次请求超限',
  'rate-limit': '上游账号冷却中',
  'model-missing': '该分组没有这个模型',
  'protocol-unsupported': '不支持该协议',
  'error-rate': '失败率过高',
  // 预检 auth 层：Key 无效/无权限。站点是通的，问题在凭据——别让人去充值或换站
  credential: 'Key 无效或没权限',
}
/**
 * 不可用状态的徽章文案：原因 + 该做什么。
 *
 * pending=false —— 等待窗口内，等时间到
 * pending=true  —— 窗口到了，等一次成功调用确认恢复（路由仍然不放行）
 */
function blockedLabel(blocked, { pending = false } = {}) {
  const kind = blocked?.kind
  const label = BLOCKED_LABEL[kind] || '暂时不可用'
  // 余额不足：不叫冷却，直接告诉人该去充值
  if (kind === 'quota') return t(pending ? '余额不足 · 等确认恢复' : '余额不足 · 请充值')
  return `${t(label)} · ${t(pending ? '等确认恢复' : '冷却中')}`
}

// 状态标签的文案与配色。kind 由 core/gateway/router.js#admissionTags 判定，这里只负责画——
// 判定不留第二份，否则两个页面迟早对不上。
// 一条供给可能同时有好几条毛病（又慢又掉包），所以状态是一串标签，不是单选。
const STATUS_TAG = {
  slow: { label: '慢速', cls: 'danger' },
  degraded: { label: '结果可疑', cls: 'warn' },
  unstable: { label: '不稳定', cls: 'danger' },
  'no-evidence': { label: '没有可信样本', cls: 'warn' },
  // 预检层失败（连不上 / Key 无效 / 入口坏）：生成层一次都没跑，所以这既不是
  // 「站点不可用」也不是「没有可信样本」——是我方这一侧没打通。用 warn 而非
  // danger：它要人去看链路或 Key，不该和「站点坏了」共用同一个红标。
  'preflight-only': { label: '没打到生成层', cls: 'warn' },
  unverified: { label: '待验证（曾余额不足）', cls: '' },
  inconclusive: { label: '证据不足', cls: '' },
  blocked: { label: '冷却中', cls: 'warn' },
  depleted: { label: '余额不足', cls: 'danger' },
  detoured: { label: '临时改道', cls: 'warn' },
  billing: { label: '余额不足 · 请充值', cls: 'danger' },
  'awaiting-recovery': { label: '等确认恢复', cls: 'warn' },
  // 半开：冷却时间已过、失败率仍偏高。只在没有更好候选时试一条，
  // 所以既不是「可用」也不是「冷却中」——它是一条待验证的路
  'half-open': { label: '半开试运行', cls: 'warn' },
  fallback: { label: '兜底', cls: '' },
  // 余额：来自站点余额读数（持久化数据），欠费红、预警黄；欠费已挡准入
  'balance-empty': { label: '余额不足', cls: 'danger' },
  'balance-warn': { label: '余额告警', cls: 'warn' },
  // 空回复：近 1 小时发生过空回合（含补全救回来的）。只是给人看的提醒，
  // 本地补全还在正常给出结果，不因此改道
  'empty-reply': { label: '空回复', cls: 'warn' },
  // 渠道主模型探测报错，接入准入失败：已带「渠道」来源徽章时前端不再重复画这枚通用标签
  'channel-unavailable': { label: '渠道不可用', cls: 'danger' },
  ok: { label: '可用', cls: 'ok' },
}

/**
 * 把服务端给的标签清单画成一串徽章：该标的都标，不是挑一个。
 *
 * @param {string[]} tags core/gateway/router.js#admissionTags 的返回
 * @param {{blocked?:object, hide?:string[]}} options
 *   blocked  —— 冷却/待复测的具体原因（额度不足 / 限流中…），措辞统一走 blockedLabel；
 *               待复测时传 pendingRecovery 那个对象也行（blockedLabel 只读 kind）
 *   hide     —— 不画的标签。比价页那种价格表里「可用」是默认状态、「兜底」是
 *               决策页的概念（谁先派活），标在价目表上只是噪声
 */
function statusBadges(tags, { blocked = null, hide = [], reason = '' } = {}) {
  const kinds = Array.isArray(tags) ? tags : []
  // reason：这一行为什么长这样。以前它是徽章下面另起一行的小字，一行就占掉
  // 半行高度、还把整列挤宽；改成徽章的悬浮提示——想看的人悬停就看得到，
  // 不想看的人不必为它付版面（2026-12-12 用户要求）。
  const tip = reason ? ` title="${esc(reason)}"` : ''
  const html = kinds
    .filter((kind) => !hide.includes(kind))
    .map((kind) => {
      const spec = STATUS_TAG[kind]
      if (!spec) return `<span class="badge"${tip}>${esc(kind)}</span>`
      const label =
        kind === 'blocked'
          ? blockedLabel(blocked)
          : kind === 'awaiting-recovery'
            ? blockedLabel(blocked, { pending: true })
            : t(spec.label)
      return `<span class="badge${spec.cls ? ` ${spec.cls}` : ''}"${tip}>${label}</span>`
    })
  return html.join(' ')
}

/**
 * 路由页（实时）。
 *
 * 连接的生命周期挂在这里：只有路由页可见时才连 SSE——其他页面开着时
 * 没必要一直占一条长连接（也不会有人看那些帧）。
 *
 * 依赖注入而不是全局引用，和 free-relay.js / free-platform.js 一样，
 * 这样 route-view.js 在 Node 里也能跑（自检脚本要用）。
 */
function renderRoute() {
  const view = $('#view-route')
  if (!view) return
  // 不在路由页就完全跳过：连模块都不下载。
  //
  // 否则 render() 会调到这里，首屏就把 route-view.js（31KB）拉下来了，
  // 「按需加载」等于没做（实测：首屏 1 次请求，点进去还是 1 次）。
  if (view.hidden && !routeViewMod) return
  const visible = !view.hidden
  loadRouteView().then((m) => {
    m.bindRouteView({ state, t, esc, icon, $ })
    // 可见性在加载期间可能变了，重新取一次
    if (!view.hidden) m.routeConnect()
    else m.routeDisconnect()
    m.routePaint()
  }).catch((error) => {
    // 加载失败要说出来，否则用户看到空白页不知道发生了什么
    view.innerHTML = `<div class="empty"><h3>路由页加载失败</h3><p>${esc(error.message)}</p></div>`
  })
  return
}

/**
 * 出口状态条已下线（2026-12-12 用户要求）。
 *
 * 原来这里会显示「出口正常：3/3 个对照地址通」这类结论。对普通用户来说
 * 「对照地址」「出口自检」全是黑话，看懂了也不知道该做什么；它诊断的那个场景
 * （全线失败到底是我断网还是站坏了）在「诊断系统」页有完整的对照，那里才是
 * 需要判断的人会去的地方。所以这一页不再渲染任何出口状态。
 */

function renderDecision() {
  const view = $('#view-decision')
  const decisions = state.decisions || []

  if (state.providers.length === 0) {
    view.innerHTML = `
      <div class="empty">
        <h3>还没有站点</h3>
        <p>先添加站点并同步模型，这里会显示路由怎么选。</p>
        <button class="primary" data-act="add-provider">${icon('plus')}新增站点</button>
      </div>`
    return
  }

  if (decisions.length === 0) {
    view.innerHTML = `
      <div class="empty"><h3>还没有可决策的模型</h3><p>先去站点卡的「定价修改」给模型填上价格。</p></div>`
    return
  }

  // 同模型合并 / 放行总控都在顶栏「放行总控」里，决策页工具栏不再重复挂入口
  const filterText = filters.decision.trim().toLowerCase()
  // 搜索要能搜到任何一种写法：合并后 modelKey 是身份键，用户记住的多半是站上那个名字
  const matchedDecisions = decisions.filter((decision) => {
    if (!filterText) return true
    const haystack = [decision.modelKey, decision.display, ...(decision.variants || [])]
    return haystack.filter(Boolean).some((name) => String(name).toLowerCase().includes(filterText))
  })
  // 「只显示可使用」按服务端下发的 admission 过滤：门禁结论只有
  // core/gateway/router.js#admissionOf 一份，前端不自己再拼一遍「什么算不可用」。
  // admission 缺失时（旧后端）不隐藏：宁可多显示，也不要静默吞掉供给。
  let hiddenCandidates = 0
  let visibleDecisions = matchedDecisions
  if (decisionOnlyAdmitted) {
    visibleDecisions = []
    for (const decision of matchedDecisions) {
      const candidates = decision.candidates.filter((candidate) => {
        const ok = candidate.admission?.ok !== false
        if (!ok) hiddenCandidates += 1
        return ok
      })
      // 候选全被隐藏的模型整块收起，不然满屏都是「没有可用供给」的空壳
      if (candidates.length > 0) visibleDecisions.push({ ...decision, candidates })
    }
  }
  // 当前决策侧重：三档只改排序口径，准入规则不跟着变（见 core/gateway/decision-mode.js）
  const mode = state.decisionMode || state.settings?.decisionMode || 'value'
  const sortMark = (key) => (mode === key ? ' sort-by' : '')


  const blocks = visibleDecisions.map((decision) => {
    const panelKey = `decision:${decision.modelKey}`
    const isCollapsed = collapsedPanels.has(panelKey)
    // 「合并后这个模型到底有几种写法、分别是谁」必须在决策页也能看见：
    // 同一行里 8 条候选来自两个站名，不标出来用户会以为候选重复了。
    // 展示名用来比对，命中说明这一站的写法就是常用写法，没必要在行里重复一遍
    const shownName = decision.display || decision.modelKey
    const variants = decision.variants || []
    // 多数派写法：行内只标少数派（哪种写法是「另一种叫法」得一眼看出来，
    // 而 8 行重复同一个名字纯属噪音）
    const spellingCount = new Map()
    for (const c of decision.candidates) {
      const name = String(c.upstreamName || '')
      if (!name) continue
      spellingCount.set(name, (spellingCount.get(name) || 0) + 1)
    }
    let dominant = ''
    let dominantCount = -1
    for (const [name, count] of spellingCount) {
      if (count > dominantCount) {
        dominant = name
        dominantCount = count
      }
    }
    // 当前档位：表里「排序键」列必须显示这一档真正用来排序的那个值，
    // 否则用户切档后会看到数字和名次对不上，以为排序坏了（档位来源与网关同一个 settings.decisionMode）
    const decisionModeNow = state.decisionMode || state.settings?.decisionMode || 'value'
    const decisionModeLabel =
      (state.decisionModes || []).find((m) => m.key === decisionModeNow)?.label || decisionModeNow
    const sortKeyOf = (c) => {
      if (!c) return null
      if (decisionModeNow === 'price') return Number.isFinite(c.price) ? c.price : null
      if (decisionModeNow === 'quality') return Number.isFinite(c.quality) ? c.quality : null
      if (decisionModeNow === 'value') return Number.isFinite(c.effective) ? c.effective : null
      if (decisionModeNow === 'speed' || decisionModeNow === 'realSpeed') {
        const v = Number.isFinite(c.realTtftMs) ? c.realTtftMs : c.ttftMs
        return Number.isFinite(v) ? v : null
      }
      // 流畅度这类复合档：直接给后端算好的排序分，不在这里另算一遍
      return Number.isFinite(c.routeScore) ? c.routeScore : null
    }
    const sortKeyText = (v) => {
      if (v === null) return '—'
      if (decisionModeNow === 'quality') return v.toFixed(2)
      if (decisionModeNow === 'speed' || decisionModeNow === 'realSpeed') return msText(v)
      // 流畅度档的排序分本身是「首字 + 生成耗时」折算的毫秒量级，按它自己的单位显示
      if (decisionModeNow === 'flow') return msText(v)
      return priceText(v)
    }

    // 本档最优值：小字拿它当参照物。
    // 原来是「跟上一条比」——上一条是谁取决于排序，读者根本无从对照，而且第一行
    // 之外每行都是相对量，看不出离最优差多远（用户 2026-12-12 指出）。
    // 改成「跟本档最优比」：价格档比最便宜的、性价比档比最省的、质量档比最好的。
    const skBest = (() => {
      const vals = decision.candidates.map(sortKeyOf).filter((v) => v !== null && v !== undefined)
      if (!vals.length) return null
      return decisionModeNow === 'quality' ? Math.max(...vals) : Math.min(...vals)
    })()

    const rows = decision.candidates.map((candidate, index) => {
      // 评分过期：首字是旧证据，不作数——列里不给数字，给一个灰色「评分过期」，
      // 免得人拿一个过期值当现状（准入是放行的，真实调用本身就是刷新证据）
      const stale = candidate.status === 'stale'
      // 渠道状态：只作显示，不改 candidate.tags / admission。状态来源互斥（2026-12-19）：
      // 1 小时内探过 → 只认探针，渠道徽章不出现；1 小时内没探过 → 只认渠道状态。
      const channelStatus = candidate.channelStatus || null
      const channelSpec = channelStatus ? channelModelStatusOf(channelStatus.status) : null
      const probeFresh = probeIsFresh(candidate)
      const channelAsPrimary = Boolean(channelSpec) && !probeFresh
      const channelBadgeHtml = channelAsPrimary ? channelStatusBadge(channelStatus) : ''
      const siblingStatus = probeFresh ? null : (candidate.channelSiblingStatus || null)
      const siblingBadgeHtml = channelSiblingBadge(siblingStatus)
      const hasChannelBadge = Boolean(channelBadgeHtml || siblingBadgeHtml)
      const channelOnly = !probeFresh && Boolean(channelSpec || siblingStatus)
      // 探针侧的状态标签：渠道为主状态时不叠这些（互斥，不同时出现探针与渠道状态）
      const PROBE_SIDE_TAGS = new Set([
        'fallback', 'ok', 'unstable', 'degraded', 'no-evidence', 'slow',
        'preflight-only', 'blocked', 'awaiting-recovery', 'half-open', 'inconclusive', 'unverified',
      ])
      const tagsForBadges = (candidate.tags || []).filter((kind) => {
        // 渠道徽章已经带完整来源和悬浮说明，通用的准入失败标签不再重复画一遍
        if (hasChannelBadge && kind === 'channel-unavailable') return false
        // 1 小时内没探过 → 状态列只认渠道：探针侧标签不叠上去
        if (channelOnly && PROBE_SIDE_TAGS.has(kind)) return false
        // 探针新鲜时以探针为准：渠道不可用标签也不重复画（避免渠道状态混进探针状态）
        if (probeFresh && kind === 'channel-unavailable') return false
        return true
      })
      const badges = statusBadges(tagsForBadges, {
        blocked: candidate.blocked || candidate.pendingRecovery,
        reason: candidate.statusReason || '',
      })
      const statusBadgeHtml = [badges, channelBadgeHtml, siblingBadgeHtml].filter(Boolean).join(' ')
      const isChosen = candidate.offerId === decision.chosenOfferId
      // 官方参照：本行价格是原厂有效成本的几折。
      //
      // 2026-11-12 改口径：优先用账单实测价（candidate.effIn，不含缓存），
      // 没有账单才退回 blended（offerCost 估算）。
      //
      // 为什么不能继续只用 blended：实测 24 条可比供给里 23 条与真实扣费
      // 偏差 >30%（主因是估算把 94.9% 的缓存读当成原价输入算），
      // 拿它算「几折」会给出系统性错误的结论，进而误导用户选站。
      //
      // 为什么分子不用 paidPerMtok（实付）：它含缓存效应——同一条线价格没变，
      // 缓存命中率从 43% 涨到 99% 就能让 paidPerMtok 差 16 倍。
      // 拿它做分子会算出 0.2% 这种毫无意义的「折扣」。
      // 正确做法：分子分母都取「不含缓存」的挂牌价，同口径才有意义。
      const officialPct = (() => {
        const oc = decision.official
        if (!oc || !(oc.blendedCnyPerMtok > 0)) return null
        // 分子：**站点标价的输入单价**（candidate.inCnyPerMtok），
        // 不是账单实测——网关实际按标价扣费，折扣比要回答「标价是原厂几折」。
        // 实测价只在旁边做校验提示（见下方 verify 徽章）。
        const numerator = candidate.inCnyPerMtok != null
          ? candidate.inCnyPerMtok
          : candidate.blendedCnyPerMtok
        if (numerator == null) return null
        // 分母：官方的「输入价」而非 blended——分子是输入单价，量纲要对齐。
        // officialCost 的 blended 是输入25%/输出75%加权，拿它除输入单价会偏。
        // 官方 in 若非人民币口径（RUSD），officialCost 已把 blended 换算过，
        // 这里用 blended 与其原币种 blended 之比还原出同口径的输入价。
        const officialInCny = (() => {
          const rawIn = oc.in
          const rawOut = oc.out == null ? rawIn : oc.out
          if (rawIn == null) return null
          const w = 0.25
          const rawBlend = rawIn * w + rawOut * (1 - w)
          if (!(rawBlend > 0)) return null
          const factor = oc.blendedCnyPerMtok / rawBlend
          return rawIn * factor
        })()
        if (officialInCny == null || officialInCny <= 0) return null
        return (numerator / officialInCny) * 100
      })()
      const officialPctText =
        officialPct === null
          ? ''
          : officialPct < 1
            ? '<1%'
            : officialPct < 10
              ? `${officialPct.toFixed(1)}%`
              : `${Math.round(officialPct)}%`
      // 校验徽章：价格一律是**站点标价**，这里只表达「标价与站点账单是否一致」。
      //   已核对  = 有账单且偏差 <5% → 标价可信
      //   不符    = 有账单但偏差 >5% → 站点页面标价与实际记账不一致，要查
      //   未核对  = 没有账单数据 → 无从校验，但标价仍然是网关扣费的依据
      const priceCheckBadge = (() => {
        const hasLedger = candidate.priceSource === 'ledger'
        // 「未核对」几乎每条都挂，零信息量（要核价去「数据比价」页）——不再显示
        if (!hasLedger) return ''
        const diff = candidate.verifyDiffPct
        const thin = candidate.ledgerThin
        const tok = formatTokens(candidate.ledgerTokens || 0)
        const days = candidate.ledgerDays || 0
        // 样本不足同样只是「没核对」，不再占位
        if (diff == null) return ''
        if (Math.abs(diff) <= 5) {
          // 「已核对」也删：用户要的是每格一个数。核对结论保留在悬停里（价格数字本身带 title）
          return ''
        }
        // 偏差正好是汇率倍数 → 几乎必然是基准价币种标错（RUSD/CNY 混淆），
        // 这比「价格不符」更具体也更可修，所以优先报这个。
        if (candidate.verifyCurrencySuspect) {
          return `<span class="badge danger" title="${esc(t('疑似基准价币种标错：账单反推价与标价差 {d}%，接近汇率倍数。请检查基准价页该模型的币种（RUSD / CNY）', { d: diff }))}">${t('币种疑似标错')}</span>`
        }
        return `<span class="badge danger" title="${esc(t('标价与站点账单不符：账单反推单价与标价差 {d}%（{tok} token / {days} 天）{thin}', { d: diff, tok, days, thin: thin ? '，样本偏薄仅供参考' : '' }))}">${t('不符 {d}%', { d: diff })}</span>`
      })()
      // 价格细目只写数字：列头已经写明这是中转站挂牌价，不必每行再重复「中转站」。
      // moneyPlain 去掉固定小数尾巴：0.300 就是 0.3，不占空间。
      // ---- 合并版列：每格一个主数字 + 最多一行小字，第三层信息进 title ----
      // 首字/TPS 的来源：探针、标定推算、站点先验这些「推出来的」必须写清楚，
      // 否则用户会拿一个推算值当实测值用
      const speedInfo = candidate.speedInfo || {}
      const speedSrcLabel =
        {
          real: t('实测'),
          calibrated: t('标定推算'),
          probe: t('仅探针'),
          'provider-prior': t('站点先验'),
        }[speedInfo.source] || ''
      // 价格：主数字是挂牌价，小字只留一条最有用的（实付优先，其次原厂折扣）。
      // 「未核对/已核对」收进悬浮提示——每一行都挂个灰徽章等于没信息；
      // 只有真正对不上（danger）时徽章才留在行内。
      const priceWarnBadge = priceCheckBadge && priceCheckBadge.includes('danger') ? ` ${priceCheckBadge}` : ''
      // 基准价口径角标（峰 / 谷）：跟着「原厂 x%」走，不贴价格主数字
      const basisChip = candidate.hasOffPeak ? slotPairHtml(candidate) : baseBasisChipHtml(candidate.baseBasis)
      // 价格列三行一个口径，从上到下：中转站给付的输入/输出价 → 我们算出来的均价 → 原厂百分之几。
      // 以前主数字只显示均价、小字只有原厂百分比，用户看不到中转站原始输入/输出价。
      const priceDetailLine =
        candidate.perCall && candidate.callPriceCny !== null && candidate.callPriceCny !== undefined
          ? `${t('按次')} ${priceText(candidate.callPriceCny)}`
          : candidate.inCnyPerMtok != null || candidate.outCnyPerMtok != null
            ? `${t('站点输入')} ${moneyPlain(candidate.inCnyPerMtok)} · ${t('站点输出')} ${moneyPlain(candidate.outCnyPerMtok)}`
            : candidate.blendedCnyPerMtok != null
              ? priceText(candidate.blendedCnyPerMtok)
              : ''
      const priceAvgLine = candidate.price === null
        ? ''
        : `${t('均价')} ${priceText(candidate.price)}`
      const priceSubLine =
        officialPct !== null
          ? `${t('原厂')} ${officialPctText}`
          : candidate.paidPerMtok != null
            ? `${t('实付')} ${priceText(candidate.paidPerMtok)}`
            : ''
      // 悬浮提示里只说「这台 API 在站内卖多少」和标价核对结果。
      // 「相当于原厂价的百分之多少」这件事价格列右边那行小字已经写了，
      // 提示里再重复一遍只是同一句话读两遍（用户 2026-12-12 明确要求删掉）。
      const priceTitle = [
        priceCheckBadge ? priceCheckBadge.replace(/<[^>]*>/g, '').trim() : '',
        priceDetailLine ? t('站内挂牌价 {v}', { v: priceDetailLine }) : '',
        candidate.paidPerMtok != null ? t('实付（含缓存命中）{v}', { v: priceText(candidate.paidPerMtok) }) : '',
      ]
        .filter(Boolean)
        .join(' · ')
      // 排序键：当前档位真正用来排序的值；小字是与上一条的差距（第一名标「最低/最高」）
      const skVal = sortKeyOf(candidate)
      let skSub = ''
      if (skVal !== null && skBest !== null) {
        const bestText = sortKeyText(skBest)
        if (Math.abs(skVal - skBest) < 1e-9) {
          skSub = `<div class="cell-subline">${t(decisionModeNow === 'quality' ? '最高' : '最低')}</div>`
        } else if (skBest !== 0) {
          const pct = Math.abs(((skVal - skBest) / Math.abs(skBest)) * 100)
          // 「贵」只用于价格档；其余档位统一写「高 / 低」，避免把成本高低说成贵贱
          const word =
            decisionModeNow === 'price' ? t('贵') : decisionModeNow === 'quality' ? t('低') : t('高')
          // 列很窄，只写「贵 12%」；完整说法（跟谁比、最优是多少）进悬浮提示
          const short = pct < 0.5 ? t('≈最优') : `${word} ${pct.toFixed(0)}%`
          const full =
            decisionModeNow === 'price'
              ? t('比最便宜的贵 {p}%（最便宜 {best}）', { p: pct.toFixed(1), best: bestText })
              : decisionModeNow === 'quality'
                ? t('比质量最高的低 {p}%（最高 {best}）', { p: pct.toFixed(1), best: bestText })
                : t('比最省的高 {p}%（最省 {best}）', { p: pct.toFixed(1), best: bestText })
          skSub = `<div class="cell-subline" title="${esc(full)}">${esc(short)}</div>`
        }
      }
      // 首字格：先渲染一次，好判断「到底有没有数」——空值和「—」要长得不一样
      const ttftHtml = ttftCell(candidate, stale)
      const ttftEmpty = ttftHtml.replace(/<[^>]*>/g, '').trim() === '—'
      // 命中率：有实测用实测，没有依次退回探针 / 渠道状态 / 既往平均历史。
      // 来源必须写在格子里，不拿低置信数据冒充实测。
      const cacheMetric = candidate?.metrics?.cache
      const cacheMetricOk = Boolean(
        cacheMetric &&
          cacheMetric.source &&
          cacheMetric.value !== null &&
          cacheMetric.value !== undefined &&
          Number.isFinite(Number(cacheMetric.value)),
      )
      const cacheRate = cacheMetricOk
        ? Number(cacheMetric.value)
        : Number.isFinite(candidate.cacheHitRate)
          ? candidate.cacheHitRate
          : null
      const cacheSource = cacheMetricOk ? cacheMetric.source : cacheRate !== null ? 'real' : null
      const cacheSourceText = cacheSource ? metricSourceLabel(cacheSource) : ''
      const cacheMain =
        cacheRate === null
          ? '<span style="color:var(--faint)">—</span>'
          : `${Math.round(cacheRate * 100)}%`
      const cacheTip = cacheMetricOk
        ? [
            cacheSourceText,
            cacheSource === 'channel' && cacheMetric.label ? cacheMetric.label : '',
            cacheMetric.updatedAt ? t('更新于 {time}', { time: fmtDateTime(cacheMetric.updatedAt) }) : '',
            Number.isFinite(Number(cacheMetric.samples)) && cacheSource !== 'channel'
              ? t('样本 {n}', { n: cacheMetric.samples })
              : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : cacheRate === null
          ? t('没有缓存命中率样本')
          : t('来自本地真实流量')
      const cacheSub =
        cacheRate === null
          ? `<div class="cell-subline">${t('无样本')}</div>`
          : `<div class="cell-subline" title="${esc(cacheTip)}">${esc(cacheSourceText || t('实测'))}</div>`
      // 可用率/实时状态：同样按来源优先级取，显示在状态列下方的小字里。
      // 没数据就不画，避免一个空行。
      const availMetric = candidate?.metrics?.availability
      const availOk = Boolean(
        availMetric &&
          availMetric.source &&
          availMetric.value !== null &&
          availMetric.value !== undefined &&
          Number.isFinite(Number(availMetric.value)),
      )
      const availText = availOk
        ? `${t('可用')} ${(Number(availMetric.value) * 100).toFixed(1)}%${
            metricSourceLabel(availMetric.source) ? ` · ${metricSourceLabel(availMetric.source)}` : ''
          }`
        : ''
      const availTip = availOk
        ? [
            metricSourceLabel(availMetric.source),
            availMetric.source === 'channel' && availMetric.window
              ? t(availMetric.window === '7d' ? '可用率 · 7 天' : '可用率 · 1 小时')
              : '',
            availMetric.updatedAt ? t('更新于 {time}', { time: fmtDateTime(availMetric.updatedAt) }) : '',
            Number.isFinite(Number(availMetric.sampleCount)) && availMetric.source === 'channel'
              ? t('样本 {n}', { n: availMetric.sampleCount })
              : '',
          ]
            .filter(Boolean)
            .join(' · ')
        : ''

      // 整行可点 = 勾它为当前使用（点选逻辑见文件尾部的 pointerup 分支）：
      // 只改勾选，顺序不动；能不能真发出去看状态列，失败了网关会往后转移
      return `
        <tr class="dec-row${isChosen ? ' cheapest' : ''}" data-offer="${esc(candidate.offerId)}" title="${t('点击勾选这一行为当前使用（再点一下取消勾选），顺序不动')}">
          <td class="num dec-no" style="color:var(--faint)" title="${t('按住这个数字可以拖动调整顺序')}">${index + 1}</td>
          <td data-col="site"><span class="cell-main">${esc(candidate.providerName || '—')}</span>${
            candidate.upstreamName
              ? ` <span class="cell-name mono" title="${esc(t('这个站实际提供的原始模型名（站点后台/模型广场里看到的名字）'))}">${esc(candidate.upstreamName)}</span>`
              : ''
          }
            <div class="cell-subline">${candidate.group ? groupChipHtml(candidate.providerId, candidate.group) : '<span style="color:var(--faint)">默认</span>'}</div>${isChosen ? ' <span class="badge ok">当前</span>' : ''}${
            candidate.faulted ? ` <span class="badge danger failover-badge" title="${t('外部监控上报了真实故障（探针没测到也以监控为准），已故障转移；保持期过后若仍是全场第一会自动提回')}">${t('故障转移')}</span>` : ''
          }${
            // 只标少数派写法：多数派每行重复一遍没信息量，
            // 而少数派恰恰是「为什么要合并」的证据，不能省
            candidate.upstreamName && dominant && candidate.upstreamName !== dominant
              ? `<div class="cell-subline mono">${t('该站写作 {name}', { name: candidate.upstreamName })}</div>`
              : ''
          }</td>
          <td class="num" data-col="ttft">${ttftHtml}${
            // 没有数字时不再挂「站点先验」这种来源小字——一个「—」下面跟一行来源，
            // 只会让人以为有数据没显示出来。来源进悬浮提示。
            // 新后端已在 ttftCell 里标过指标来源，就不再叠一层排序口径来源。
            speedSrcLabel && !ttftEmpty && !candidate?.metrics?.ttft?.source
              ? `<div class="cell-subline" title="${esc(speedInfo.note || '')}">${esc(speedSrcLabel)}</div>`
              : ''
          }</td>
          <td class="num" data-col="tps">${tpsCell(candidate)}</td>
          <td class="num dec-price-cell" data-col="price" title="${esc(priceTitle)}">${
            priceDetailLine ? `<div class="cell-subline dec-price-detail">${esc(priceDetailLine)}</div>` : ''
          }<div class="cell-main dec-price-avg"><span class="num${sortMark('price')}">${
            candidate.price === null ? '—' : priceText(candidate.price)
          }</span>${priceWarnBadge}</div>${
            // 「峰 / 谷」是**基准价口径**，说的是「这家站的标价按官方哪一侧算的」，
            // 贴副行「原厂 x%」才对——那个百分比正是按这一侧算出来的。
            // 贴在价格主数字上会让人以为「当前时段是峰价」（用户 2026-12-12 指出）。
            priceSubLine || basisChip
              ? `<div class="cell-subline">${esc(priceSubLine)}${basisChip}</div>`
              : ''
          }</td>
          <td class="num" data-col="quality">${candidate.quality === null ? '—' : candidate.quality.toFixed(2)}${
            candidate.samples
              ? `<div class="cell-subline">${candidate.samples} ${t('样本')}</div>`
              : ''
          }</td>
          <td class="num" data-col="sortkey" title="${esc(candidate.scoreExplain || '')}">${sortKeyText(skVal)}${skSub}</td>
          <td class="num" data-col="cachehit" title="${esc(cacheTip)}">${cacheMain}${cacheSub}</td>
          <td class="num" data-col="effective"><span class="num${sortMark('value')}">${candidate.effective === null ? '—' : priceText(candidate.effective)}</span>${
            officialPct === null
              ? ''
              : `<div class="cell-subline" title="${esc(candidate.priceSource === 'ledger' ? t('账单实测口径，不含缓存') : t('估算口径，不含缓存'))}">${t('原厂')} ${officialPctText}</div>`
          }</td>
          <td data-col="score">${scoreCell(candidate)}${basisCell(candidate)}</td>
          <td data-col="status">${statusBadgeHtml}${
            availOk
              ? `<div class="cell-subline" title="${esc(availTip)}">${esc(availText)}</div>`
              : ''
          }${
            (candidate.blocked?.kind === 'error-rate' || candidate.pendingRecovery?.kind === 'error-rate')
              ? `<div><button class="ghost tiny" data-act="clear-block" data-offer="${esc(candidate.offerId)}" title="${esc(t('清除这条供给的失败计数，让它立刻重新参与路由'))}">${t('解除封禁')}</button></div>`
              : ''
          }</td>
        </tr>`
    }).join('')


    return `
      <div class="table-wrap ${colHideClass('decision')}" data-model="${esc(decision.modelKey)}">
        <div class="group-head">
          <button class="ghost tiny" data-act="toggle-panel" data-panel="${esc(panelKey)}">${isCollapsed ? '▸' : '▾'}</button>
          <span class="model mono">${esc(shownName)}</span>${flashVersionChipHtml(decision.flashVersion, { providerId: decision.chosenProviderId, modelKey: decision.modelKey, group: decision.chosenGroup })}
          ${variants.length > 1 ? `<span class="badge" title="${t('这些站里同一个模型有 {n} 种写法，已合并成一个模型一起排序', { n: variants.length })}：${esc(variants.join(' / '))}">${t('已合并 {n} 种写法', { n: variants.length })}</span>` : ''}
          <span class="spread">${decision.chosenProviderName
            ? `${esc(decision.chosenProviderName)}${
                decision.chosenGroup ? ` ${groupChipHtml(decision.chosenProviderId, decision.chosenGroup)}` : ''
              }`
            : '没有可用供给'}</span>
          ${pinnedWarnChip(decision)}
          ${officialChipHtml(decision.official)}
          ${autorouteScopeButton(decision)}
          ${decision.manual ? '<button class="ghost tiny" data-act="reset-order">恢复自动</button>' : ''}
        </div>
        ${isCollapsed ? '' : `
        <table class="dec-table">
          <thead><tr>
            <th class="num dec-no-th" style="width:3%">#</th><th data-col="site" style="width:21%">站点</th>
            <th class="num" data-col="ttft" style="width:11%" title="${esc(t('从发出请求到看见第一个字。实测优先，没有真实流量时用探针值，小字标明来源'))}">${t('首字 TTFS')}<div class="sub">${t('等第一个字')}</div></th>
            <th class="num" data-col="tps" style="width:12%" title="${esc(t('第一个字到了之后每秒输出多少 token，只认真实流量'))}">${t('输出速度 TPS')}<div class="sub">${t('每秒多少字')}</div></th>
            <th class="num${sortMark('price')}" data-col="price" style="width:14%" title="${esc(t('从上到下：中转站标价（输入/输出）、我们算出的均价、相当于原厂价的百分比。悬浮可看标价与账单是否对得上'))}">${t('价格')}<div class="sub">${t('站价 / 均价 / 原厂')}</div></th>
            <th class="num" data-col="quality" style="width:10%" title="${esc(t('可靠性 × 快慢，综合成一个 0–1 的数；小字是参与计算的样本数'))}">${t('质量')}<div class="sub">${t('可靠度 × 快慢')}</div></th>
            <th class="num" data-col="sortkey" style="width:12%" title="${esc(t('当前档位真正用来排序的值；小字是与上一条的差距，第一名写「最低」'))}">${t('排序键')}<div class="sub">${esc(decisionModeLabel)}</div></th>
            <th class="num" data-col="cachehit" style="width:10%" title="${esc(t('缓存命中率。有实测用实测，没有依次退回探针、渠道状态、既往平均历史；小字标明来源'))}">${t('命中率')}<div class="sub">${t('缓存')}</div></th>
            <th class="num" data-col="effective" style="width:10%">${t('有效成本')}</th>
            <th data-col="score" style="width:12%" title="${esc(t('自动路由真正用来排序的分数，越小越优先；小字写明它是怎么算出来的'))}">${t('排序依据')}</th>
            <th data-col="status" style="width:12%">状态</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>`}
      </div>`
  }).join('')

  // 有多个模型是被合并过的：说明这里的候选池跨了站点的不同写法，
  // 否则用户看到同一模型 8 条候选里有两套名字会以为是重复数据
  const mergedCount = decisions.filter((d) => (d.variants || []).length > 1).length
  const mergedHint = mergedCount
    ? `<p class="hint" title="${esc(t('其中 {n} 个模型在不同站写法不一（少个 v、点写成横线等），已按同一个模型合并排序——候选里会标出「该站写作…」的那种少数派写法。要调整合并关系，点顶栏「放行总控」里的「同模型合并」。', { n: mergedCount }))}">${t('{n} 个模型跨站写法不一，已合并排序。', { n: mergedCount })}</p>`
    : ''

  view.innerHTML = `
    ${modeCard(mode)}
    ${gateCard()}
    <div class="toolbar">
      <input id="decision-search" class="search" type="search" placeholder="搜索模型名…" value="${esc(filters.decision)}" />
      <span class="hint" style="margin:0">${
        decisionOnlyAdmitted && hiddenCandidates
          ? t('{shown} / {total} 个模型 · 已隐藏 {n} 条供给', {
              shown: visibleDecisions.length,
              total: decisions.length,
              n: hiddenCandidates,
            })
          : t('{shown} / {total} 个模型', { shown: visibleDecisions.length, total: decisions.length })
      }</span>
      <div class="dec-switch-col">
        <label class="switch switch-inline" title="${t('打开后只显示准入通过的供给：慢速 / 结果可疑 / 不稳定 / 没有可信样本 / 冷却中（额度不足、限流）整行隐藏；评分过期、未探测的仍然显示（它们不是坏站）。只是展示筛选，不影响网关派活和手动顺序。随时可切。')}">
          <input type="checkbox" id="decision-only-admitted" ${decisionOnlyAdmitted ? 'checked' : ''} />
          <span class="switch-track"><span class="switch-knob"></span></span>
          <span class="switch-text"><b>${t('只显示可使用')}</b></span>
        </label>
        ${allowUntrustedSwitch()}
      </div>
      <span class="grow"></span>
      <button class="ghost with-icon" data-act="refresh-state" title="${t('重新拉取评分、状态与当前选')}">${icon('refresh')}${t('刷新')}</button>
      ${colMenuHtml('decision', DECISION_COLS)}
      ${moreMenuHtml()}
    </div>
    ${mergedHint}
    ${blocks ||
    (decisionOnlyAdmitted && hiddenCandidates
      ? `<div class="empty"><h3>${t('没有允许放行的供给')}</h3><p>${t('当前范围内有 {n} 条供给被这个开关隐藏了：慢速、结果可疑、不稳定、没有可信样本或冷却中。关掉开关就能看到它们。', { n: hiddenCandidates })}</p></div>`
      : '')}`
}


/**
 * 决策侧重四档：性价比 / 价格 / 首字速度 / 价速比。
 *
 * 形态上刻意和「慢速档位限制」那条刻度条不一样：那边是 20 格的滑轨（同一个维度上的
 * 程度），这边是四段长条（互斥的四种价值观）——档位不是程度，分段比滑轨诚实，
 * 也不会让人以为四档之间还有「半档」这种不存在的东西。
 *
 * 标签和说明由服务端 /api/state 的 decisionModes 下发，浏览器不另抄一份。
 * 自动路由接管中，档位条旁直接显示当前被派活的模型：接管的意义就是
 * 「这个档位选出的全场最优」，不告诉用户是哪个，开关就和黑盒没两样。
 */
function modeCard(mode) {
  // 档位表只从服务端取（core/gateway/decision-mode.js 是唯一实现），不写兜底副本。
  // 形态对齐朋友那版：一行「决策侧重 + 三颗药丸」（价格 / 性价比 / 质量），
  // 每颗只写名字，口径说明进 title——两行式的「标题 + 小字」在这页已经够挤了。
  // 这一页只摆三档（价格 / 性价比 / 质量），和朋友那版一致。
  // 其它档位（首字速度 / 实速 / 流畅度）仍然存在，路由组和概览的结论句还在用，
  // 只是不再挤在这一行里。如果当前档恰好在别的档位上，额外补一颗，
  // 否则会出现「选中态一颗都没有」的错觉。
  const PILL_KEYS = ['price', 'value', 'quality']
  const modes = (state.decisionModes || []).filter(
    (m) => PILL_KEYS.includes(m.key) || m.key === mode,
  )
  const pills = modes
    .map(
      (item) => `<button class="mode-pill${item.key === mode ? ' active' : ''}" role="tab"
        aria-selected="${item.key === mode}" data-act="set-decision-mode" data-mode="${esc(item.key)}"
        title="${esc(item.desc || item.hint || item.label)}">${esc(item.label)}</button>`,
    )
    .join('')
  return `
    <div class="card mode-card">
      <div class="mode-head">
        <span class="mode-label" title="${esc(t('只改「谁排前面」，不放开准入'))}">${t('决策侧重')}</span>
        <span class="mode-pills" role="tablist" aria-label="${esc(t('决策侧重'))}">${pills}</span>
        ${lockFailoverInline()}
        <span class="grow"></span>
        ${ttftInline()}
      </div>
    </div>`
}

/**
 * 慢速档位限制（内联进「决策侧重」那一行的右侧空白）。
 * 20 档刻度 + 数值框，具体档位说明进 title，不再单占一张卡。
 */
function ttftInline() {
  const maxTtft = Number(state.settings.maxTtftMs) || 0
  const tiers = state.ttftTiers || []
  return `<span class="ttft-inline" title="${esc(t('按首字耗时筛掉慢站：1000–20000ms 共 20 档，慢速即不可用；填 0 或留空 = 不限'))}">
      <span class="mode-label">${t('慢速档位限制')}</span>
      <span class="ttft-ticks">
        <button class="ttft-tick off${maxTtft === 0 ? ' active' : ''}" data-act="set-ttft" data-ms="0" title="不限：不按首字筛掉任何供给">不限</button>
        ${tiers
          .map(
            (tier) =>
              `<button class="ttft-tick lv-${tier.levelCls}${tier.ms === maxTtft ? ' active' : ''}" data-act="set-ttft" data-ms="${tier.ms}" title="第 ${tier.tier} 档 · ${tier.seconds}s · ${tier.level}"></button>`,
          )
          .join('')}
      </span>
      <label class="field-inline ttft-field">
        <input id="max-ttft" type="number" min="0" max="20000" step="100" inputmode="numeric"
          value="${maxTtft || ''}" placeholder="不限" style="width:74px"
          title="填 0 或留空 = 不限；按 500 为界就近取档，最大 20000ms" /> ms
      </label>
      <span class="ttft-scale-now">${esc(state.ttftLimitText || t('不限'))}</span>
    </span>`
}

/**
 * 「放行可疑供给」开关：挪到「显示」那一栏右侧。
 *
 * 它原来在准入门禁的折叠区里，得先展开才看得见——但它直接决定下面这张表里
 * 谁能被选，属于「看一眼就想改」的开关，不该藏在两级之下。
 */
function allowUntrustedSwitch() {
  const allowUntrusted = Boolean(state.settings.allowUntrusted)
  return `<label class="switch switch-inline" title="${esc(t('开启后，判定可疑（指纹不符 / 输出截断 / 用量虚报）的站，也可正常登场。若在意可信度，请关闭。'))}">
        <input type="checkbox" id="allow-untrusted" ${allowUntrusted ? 'checked' : ''} />
        <span class="switch-track"><span class="switch-knob"></span></span>
        <span class="switch-text"><b>${t('放行可疑供给')}</b></span>
      </label>`
}

/** 锁定失败后转移：内联小下拉（八档横排会把这一行挤爆，用 select 最省地方） */
function lockFailoverInline() {
  const modes = state.lockFailoverModes || []
  if (!modes.length) return ''
  const current = state.lockFailover || state.settings?.lockFailover || 'none'
  const def = modes.find((m) => m.key === current) || modes[0]
  const pinnedHint = state.decisions?.some((d) => d.pinnedOfferId)
    ? ''
    : t('（你还没有在任何模型上勾选供给，这一档暂时不生效）')
  return `<span class="lockfail-inline-wrap">
      <span class="mode-label">${t('故障转移')}</span>
      <select data-act="set-lock-failover" class="lockfail-inline"
        title="${esc(`${t(def.desc || '')}${pinnedHint ? ` ${pinnedHint}` : ''}`)}">
        ${modes
          .map(
            (m) =>
              `<option value="${esc(m.key)}"${m.key === current ? ' selected' : ''} title="${esc(m.desc || '')}">${esc(t(m.label))}</option>`,
          )
          .join('')}
      </select>
    </span>`
}


/**
 * 缓存亲和面板 —— 这段对话要不要钉住上次那个站。
 *
 * 为什么值得单独一块 UI：亲和是自动路由里**优先级最高**的一步（在选优之前），
 * 它的档位直接决定「会不会经常换站、缓存能不能保住」。藏在 API 里只能靠 curl
 * 设，等于这个能力对用户不存在。
 *
 * 档位语义见 core/gateway/affinity.js#AFFINITY_LABELS。这里不重复定义，只展示。
 */
/**
 * 缓存亲和档位（内联在灰栏右侧）。
 *
 * 用户 2026-11-02：「这块也就是那 5 个选项，直接挪到上面那个排序算法那块灰栏里，
 * 左边是排序算法，右边不还有空地吗？把缓存策略放右边。具体每个档位是什么意思，
 * 鼠标悬浮上去就能看见。」
 *
 * 所以档位按钮只留短标签，完整说明放 title——灰栏高度不能因为多一行说明而变高。
 */
function affinitySegsInline() {
  const ar = state.autoRoute || {}
  const modes = state.affinityModes || []
  const current = ar.affinity || ''
  if (!modes.length) return ''
  // 用户 2026-11-02：「缓存亲和在前面也要有一个胶囊式的小标题；
  // 剩下这些选项也都是胶囊式的。注意要有颜色区分，要不然根本不知道这块可以选。」
  //
  // 所以：标题用 .pill-label（灰底不可点），档位用 .aff-inline-seg（带边框+底色，
  // hover 变主色，选中态主色填充）——一眼能看出这是可点的控件。
  return `
    <span class="aff-group">
      <span class="pill-label">${t('缓存亲和')}</span>
      <span class="aff-inline" role="tablist" aria-label="${esc(t('缓存亲和'))}">
        ${modes
          .map(
            (m) => `<button class="aff-inline-seg${(current || '') === m.id ? ' active' : ''}" role="tab"
              aria-selected="${(current || '') === m.id}"
              data-act="set-affinity" data-mode="${esc(m.id)}"
              title="${esc(m.hint ? `${m.label} — ${m.hint}` : m.label)}">${esc(affinityShortLabel(m))}</button>`,
          )
          .join('')}
      </span>
    </span>`
}

/**
 * 档位短标签：灰栏宽度有限，长说明留给 tooltip。
 *
 * 「只在单个 turn 内」→「只在单个会话内」：用户 2026-11-02 指出 turn 是行话，
 * 中文界面里应该是「会话」。语义上 tur​n 指一次用户发言到模型回答，
 * 这里沿用「会话内」表达「这次对话进行中」，与相邻的「整段会话」形成对照。
 */
function affinityShortLabel(mode) {
  const map = {
    '只在单个 turn 内': t('只在会话内'),
  }
  return map[mode.label] || mode.label
}

function affinityCard() {
  const ar = state.autoRoute || {}
  const modes = state.affinityModes || []
  const current = ar.affinity || ''

  // 当前档位的说明
  const cur = modes.find((m) => m.id === current) || modes.find((m) => m.id === '') || null
  const curLabel = current === '' || current === 'auto'
    ? t('自动：一个 turn 内必钉；跨 turn 只要缓存新鲜就钉')
    : (cur?.label || current)

  // 2026-11-02 用户反馈的整理：
  //   · 「两个自动挨着完全是重复」——前端原来硬编码了一个 { id:'', label:'自动' }，
  //     而后端 AFFINITY.AUTO='auto' 也叫「自动」，于是并排出现两个。现在只用后端那份。
  //   · 「第二个头边那个标题那一栏也删掉，跟左边保持风格一致」——去掉 group-head，
  //     标题直接用正常卡标题字号。
  //   · 「最近钉住的对话、忘记所有对话都可以不用」——这些是自动处理的，
  //     用户不需要手动清；也省掉一大块高度。
  //   · 「把每次重挑改成轮流」——在 core/gateway/affinity.js 的 label 里改（唯一实现）。
  return `
    <div class="card affinity-card">
      <div class="aff-body">
        <div class="gate-title">${t('缓存亲和')}</div>
        <div class="aff-modes" role="tablist">
          ${modes
            .map(
              (m) => `
            <button class="aff-seg${(current || '') === m.id ? ' active' : ''}" role="tab"
              aria-selected="${(current || '') === m.id}"
              data-act="set-affinity" data-mode="${esc(m.id)}"
              title="${esc(m.hint || m.label)}">
              <span class="aff-seg-label">${esc(m.label)}</span>
            </button>`,
            )
            .join('')}
        </div>
        <div class="aff-now">
          <span class="v">${esc(curLabel)}</span>
        </div>
        <details class="aff-details">
          <summary>${esc(t('原理'))}</summary>
          <p class="hint" style="margin:6px 0 0">
            ${t('上游的 prompt 缓存绑在「模型 + 分组 + 账号」上。换站 = 上下文要从头重算，缓存读取那部分账单（通常占输入 80~95%）直接归零。所以<b>亲和排在「选最优」之前</b>——能钉就钉。')}
          </p>
        </details>
      </div>
    </div>`
}

/**
 * 算法说明卡 —— 回答「为什么首字快的站没被选」。
 *
 * 这个卡片是 2026-10-31 用户明确要求的：「具体的算法写清楚，要不然使用会蒙，
 * 为什么探测速度的这个速度很高，然后智能路由还不给我选这个」。
 *
 * 设计原则：**不只写抽象的规则，要带上这台机器此刻的真实系数**。
 * 比如标定比值是 2.5 倍——不说这个数，用户看到「探针 2 秒、排序按 5 秒算」
 * 会以为系统坏了；说了就能自己推算。
 */
function algorithmCard() {
  // 只回答问题，不铺开讲。
  // 用户 2026-12-12：「那块写的太唠叨了……就写悬浮问号，点那个问号展示一个悬浮卡片，
  // 不要写那么多，也不要直接塞到原本的卡片里。」所以改成：一个问号 + 一张浮层。
  const health = state.routingHealth || {}
  const cal = health.calibration || {}
  const ratio = Number(cal.ratio)
  const calText =
    cal.available && Number.isFinite(ratio) ? t('本机标定：真实速度约为探针的 {r} 倍', { r: ratio.toFixed(1) }) : ''
  return `
    <span class="algo-help" tabindex="0">
      <span class="algo-q" aria-hidden="true">?</span>
      <span class="algo-pop" role="tooltip">
        <span class="row"><b>${t('顺序')}</b>${t('亲和优先 → 余额守卫 → 真实优先 → 兜底阶梯 → 迟滞 15%')}</span>
        <span class="row"><b>${t('亲和')}</b>${t('上次服务这轮对话的站还能用就直接用它，不重新选——缓存才保得住。')}</span>
        <span class="row"><b>${t('没选中探针最快的？')}</b>${t('多半是真实首字更慢、吐字慢、余额偏低，或者它不是上次那个（新站要好过 15% 才换）。')}</span>
        ${calText ? `<span class="row muted">${esc(calText)}</span>` : ''}
      </span>
    </span>`
}

/** 把余额状态压成一句人话（只报低的和空的，全健康就不占篇幅）。 */
function healthyBalanceLine(balances) {
  const list = Array.isArray(balances) ? balances : []
  if (!list.length) return ''
  const bad = list.filter((b) => b.state === 'empty' || b.state === 'critical' || b.state === 'low')
  if (!bad.length) return t('{n} 个站点余额都健康', { n: list.length })
  return bad
    .map((b) => {
      const tag = { empty: t('已排除'), critical: t('仅兜底'), low: t('降优先级') }[b.state] || b.state
      const days = b.daysLeft === null ? '' : ` ${b.daysLeft}${t('天')}`
      return `${b.name}: ${tag}${days}`
    })
    .join(' · ')
}

/**
 * 「正在使用」胶囊：接管记录里的模型 + 它此刻的实际选中供给（决策快照同一份）。
 * 放在自动路由开关旁边（慢速档位条右侧）——开关开不在开、在开什么，一眼看完。
 * 供给在快照里找不到（刚下线 / 还没发过请求）时只报模型名，不硬编。
 */
function routeNowPill() {
  if (!state.autoRoute?.enabled) return ''
  const takeover = state.autoRoute
  // 决策页的 modelKey 是**身份键**（deepseek-4.1-flash），自动路由记录的是
  // **存储键**（deepseek-v4.1-flash）：两边先过身份键再比，否则永远匹配不上，
  // 站名和分组就一直是空的（2026-10-29 实测）
  const want = identityOf(takeover.modelKey || '')
  const decision = (state.decisions || []).find(
    (d) => identityOf(d.modelKey) === want && (!takeover.offerId || d.chosenOfferId === takeover.offerId),
  ) || (state.decisions || []).find((d) => identityOf(d.modelKey) === want)
  const winner = decision
    ? (decision.candidates || []).find((c) => c.offerId === decision.chosenOfferId)
    : null
  // 站名 + 分组是「到底在用谁」的关键：只给模型名等于没说（同名模型散在
  // 十几个分组里，价和速度能差几倍）
  const provider = winner?.providerName || null
  const group = winner?.group || ''
  const groupLabel = group ? groupDisplay(winner.providerId, group) : ''
  const where = provider
    ? `<span class="route-now-where">${esc(provider)}${groupLabel ? ` · ${esc(groupLabel)}` : ''}</span>`
    : `<span class="route-now-where dim">${t('定位中…')}</span>`
  const tip = t('自动路由正在把全部请求派给这条供给（当前档位下全场最优）')
  return `<span class="route-now" title="${esc(tip)}">${t('正在使用')}<b class="mono">${esc(takeover.modelKey || '—')}</b>${where}</span>`
}

/**
 * 决策页分组头上的自动路由范围按钮（加号）。
 *
 * 默认（一个都不勾）自动路由在**全场所有模型**里挑最优；点加号勾上这个模型后，
 * 自动路由只在勾选的那几个里挑。再点一次移出。勾选的是分组键（身份键口径），
 * 服务端按身份键匹配——站点把同一模型写成别的名字也能勾得住。
 */
/**
 * 「勾了但派不到」的警示徽章。
 *
 * 为什么必须有：勾选的供给被「忽略模型」整类挡掉 / 站点被暂停 / 供给被删之后，
 * 它根本不在候选里，网关只能回落到自动第一名。旧页面照样把这行写成「当前选」，
 * 用户只能靠对用量才看得出两边不一致（2026-11-12 现场：claude-opus-5.5 勾的是
 * 秋的那条，被忽略后页面一直写「当前选 秋」，网关一直派 rapid）。
 *
 * 判定全部由服务端给（decision.pinnedApplied / decision.pinnedState），
 * 浏览器不重新推一遍——这类「两边各判一次」正是本项目头号 bug 类型。
 */
function pinnedWarnChip(decision) {
  if (!decision.pinnedOfferId) return ''
  // 勾选确实生效：不画徽章（正常状态不该有噪音）
  if (decision.pinnedApplied) return ''
  const reason = decision.pinnedState?.text || t('勾选的供给现在派不到，网关按自动顺序派活')
  return `<span class="badge danger" title="${esc(reason)}">${t('勾选未生效')}</span>`
}

function autorouteScopeButton(decision) {
  // 2026-11-02：不再按「自动路由是否开着」藏这个加号。
  //
  // 原来只在开关生效时才露出一排加号，理由是「开关不在台面上时，一排加号会让人
  // 猜它在加什么」。但用户 2026-11-02 反馈「找不到编制路由组的功能」——那排加号
  // 正是**路由组的编制入口**，藏起来等于功能不存在。
  //
  // 现在改成常驻：加号的 title 已经写明「勾选后自动路由只在勾选的模型里挑」，
  // 自己解释自己，不需要靠开关来暗示。没开自动路由时勾选也不会立刻生效，
  // 但范围记在 settings.autoRoute.scope 里，开开关那一刻就用上——这是用户
  // 一个个勾出来的偏好，不该因为开关状态被丢掉（同 createAutoRoute 的注释）。
  const scope = Array.isArray(state.autoRoute?.scope) ? state.autoRoute.scope : []
  const enrolled = scope.includes(decision.modelKey)
  const title = enrolled
    ? t('已加入自动路由：自动路由只在勾选的模型里挑。点击移出')
    : t('加入自动路由：勾选后自动路由只在勾选的模型里挑；一个都不勾 = 全场都参选')
  return `
    <button class="ghost tiny ar-scope${enrolled ? ' active' : ''}" data-act="toggle-autoroute"
      data-model="${esc(decision.modelKey)}" title="${esc(title)}"
      aria-pressed="${enrolled}">${icon('plus')}</button>
    ${enrolled ? `<span class="badge ok" title="${esc(title)}">${t('自动路由')}</span>` : ''}`
}

/**
 * 漂移监视器状态行：真实价速比现值 vs 基线的漂移幅度，供作者直接看到
 * 「后台实打实的分」和探针基础分的关系。数据来自 daemon/drift-watcher.js
 * 的快照（tick 每分钟算一次，这里纯展示）。
 */
function driftStatusLine() {
  const snap = state.drift
  if (!snap?.evaluation) return ''
  const e = snap.evaluation
  // 和诊断页漂移卡同一套说法：慢 / 快，不用裸的 ±%（会被读成加减分）
  const pct = (v) => {
    if (!Number.isFinite(v)) return ''
    const r = Math.round(v * 100)
    if (r === 0) return t('持平')
    return r > 0 ? t('慢 {n}%', { n: r }) : t('快 {n}%', { n: -r })
  }
  // 没开自动路由时也必须把话说清：这个数是真实流量算出来的，只是不会自动改派
  const watching = state.autoRoute?.enabled
    ? ''
    : t(' · 仅监视 {name}（未开自动路由，不改派）', { name: offerDisplayLabel(e.offerId) })
  if (e.verdict === 'insufficient') {
    return `<span class="sub" title="${esc(
      t('真实价速比每 10 分钟一窗，窗口内至少 5 单才开始判漂移；探针开工全量 + 每小时 Lite 负责基础分') + watching,
    )}">${t('实时分样本 {n}/5', { n: e.samples })}</span>`
  }
  // 分项定位：综合漂移里首字和吐字各贡献多少（解耦型劣化一眼看出烂在哪半边）
  const parts = []
  if (Number.isFinite(e.ttftDrift)) parts.push(`${t('首字')} ${pct(e.ttftDrift)}`)
  if (Number.isFinite(e.tpsDrift)) parts.push(`${t('吐字')} ${pct(e.tpsDrift)}`)
  const tip = esc(
    t('真实总耗时（首字+吐字）比 {n} 小时基线的漂移；慢出 30% 自动改派', { n: 6 }) +
      (parts.length > 0 ? ` · ${parts.join(' / ')}` : '') +
      watching,
  )
  if (e.verdict === 'drifted') {
    const demotedNote = (snap.demoted || []).length > 0 ? t('，降级 {n} 条', { n: snap.demoted.length }) : ''
    // 没开自动路由时得把话说在明面上：这个漂移不会自动换站，只是盯上了
    const label = state.autoRoute?.enabled
      ? t('比基线慢 {n}%', { n: Math.round(e.drift * 100) })
      : t('比基线慢 {n}%（仅监视）', { n: Math.round(e.drift * 100) })
    return `<span class="sub"><span class="badge warn" title="${tip}">${label}</span>${esc(demotedNote)}</span>`
  }
  const head = pct(e.drift)
  return `<span class="sub"><span class="badge ok" title="${tip}">${head === t('持平') ? t('与基线持平') : t('比基线{n}', { n: head })}</span></span>`
}

/**
 * 自动路由（一键接管）：权限在决策侧重之上的总开关。
 *
 * 形态是小开关，塞在慢速档位条右侧的空档里——它不是又一个档位，不值得单独
 * 一张卡；但它是「要不要把派活权整个拿走」，所以开关旁带个问号圈，悬浮
 * 就能看到完整介绍。接管之后档位条仍然可切（切了会立刻按新档位重选），
 * 但客户端请求什么模型就再也不重要了。免费入口不接管：把免费请求偷偷
 * 改派到付费模型等于静默扣钱。
 */
/**
 * 探针**现在实际在怎么跑**——一处写成，说明行/徽章/tooltip 都从这儿取。
 *
 * 以前这套规则只活在代码注释里：用户要么看到「已由自动路由接管」但不知道
 * 探几条、花多少，要么定时探针关着却不知道还能手动跑。数字全部从服务端下发
 * 的 state.probePatrol / settings 读，不在前端另写一份——否则改一处另一处就飘了。
 */
function autoRouteProbeSchemeText() {
  const p = state.probePatrol || {}
  const minutes = Math.round((Number(p.passIntervalMs) || 60 * 60_000) / 60000)
  const windowMin = Math.round((Number(p.activityWindowMs) || 10 * 60_000) / 60000)
  return t(
    '自动路由开着时定时探针不跑，改由轮巡接管：① 网关来真实流量时先全量探一遍「现役模型 + 可能接替它的几个」（每模型 4 发）打基础分；② 之后还在接流量就每 {m} 分钟续一轮 Lite（每模型 2 发），缓存命中率不是每轮都测，满 2 小时的那一轮自动补一次；③ 静默超过 {w} 分钟就不探，一分钱不花；④ 欠费站直接跳过。',
    { m: minutes, w: windowMin },
  )
}

/** 「定时探针」这一档实际在干嘛：开着 / 关着 / 被自动路由接管，三种说法 */
function scheduledProbeSchemeText(intervalMinutes) {
  if (state.autoRoute?.enabled) return autoRouteProbeSchemeText()
  const minutes = Number(intervalMinutes) || 0
  if (minutes > 0) {
    return t(
      '定时探针每 {n} 分钟跑一轮：每个模型发 2 个请求（指纹 + 计费、截断）；某条供给的缓存数字满 2 小时时，它那一轮自动补成 4 发。上面的 Lite / 全量是手动点的那一下，不受这个间隔管。',
      { n: minutes },
    )
  }
  return t(
    '定时探针现在是关的（自动探测 0 分钟）：不点就不探，一分钱不花。要跑就选上面的 Lite 或全量，或者在表格里点单条「探测」。',
  )
}

/**
 * 轮巡进度：自动路由开着时，探测由轮巡接管，一轮 60 秒起步。
 * 不做这个指示，用户在探针页看到的是一片静止，会以为「没在跑」。
 */
function patrolBadge() {
  const p = state.probePatrol
  if (!state.autoRoute?.enabled) return ''
  if (!p) return ''
  const minAgo = (ts) => Math.max(0, Math.round((Date.now() - ts) / 60000))
  if (p.running) {
    return `<span class="badge" title="${esc(t('轮巡正在进行：按节奏探测「现役模型 + 可能接替它的几个」的供给'))}">${t('轮巡中 {n} 条…', { n: p.passTargets || 0 })}</span>`
  }
  if (p.lastDoneAt) {
    const st = p.lastDoneTotal > 0 ? `${p.lastDoneOk}/${p.lastDoneTotal}` : '—'
    // 预计下一轮 = 上一轮完成 + 轮巡间隔（间隔由服务端下发，不在前端另写一份）
    const nextAt = p.passIntervalMs ? p.lastDoneAt + p.passIntervalMs : null
    const nextIn = nextAt ? Math.max(0, Math.round((nextAt - Date.now()) / 60000)) : null
    const nextText =
      nextIn === null
        ? ''
        : nextIn <= 0
          ? t('· 下一轮随时开始')
          : t('· 下一轮约 {n} 分钟后', { n: nextIn })
    return `<span class="badge ok" title="${esc(t('上一轮轮巡 {m} 分钟前完成：成功 {ok} / 共 {n} 条。{next}', { m: minAgo(p.lastDoneAt), ok: st, n: p.lastDoneTotal, next: nextText }))}">${t('轮巡 {m} 分钟前 · {ok}/{n}', { m: minAgo(p.lastDoneAt), ok: st, n: p.lastDoneTotal })}${esc(nextText)}</span>`
  }
  return `<span class="badge" title="${esc(t('轮巡待命：自动路由在等真实流量，第一条请求进来几秒后自动开跑'))}">${t('轮巡待命')}</span>`
}

function autoRouteSwitch() {
  const enabled = Boolean(state.autoRoute?.enabled)
  // 界面暂藏（见 AUTO_ROUTE_UI_HIDDEN）：整个开关连同接管范围、钉住的模型、
  // 漂移状态行一并收起来。
  // 但**已经在接管中**时不能藏：那是正在生效的行为（网关在改派请求），
  // 藏了就没有任何地方能把它关掉，只能去翻 db.json。所以只藏「怎么开」。
  if (AUTO_ROUTE_UI_HIDDEN && !enabled) return ''
  const scope = Array.isArray(state.autoRoute?.scope) ? state.autoRoute.scope : []
  const scopeHint =
    scope.length > 0
      ? `<span class="sub" title="${t('没有勾选的模型 = 回到全场。去智能决策页每个模型组上的加号增减')}">${t('接管范围：{n} 个勾选模型，其余不参选', { n: scope.length })}</span>`
      : ''
  // 客户端拨过开关的痕迹：它是真实发生的事，必须让人看得见——
  // 否则「我没动过开关，怎么就关了」这类现象根本无从解释
  const pinned = state.pinnedModelKey || null
  const pinnedHint =
    pinned && !enabled
      ? `<span class="sub" title="${esc(
          t('客户端拉了模型清单后选了 {name}：那一下等于关掉自动路由、就派这个模型。点旁边的叉回到「谁都不钉」', { name: pinned }),
        )}">${t('客户端停在 {name}', { name: pinned })}<button class="ghost tiny" data-act="clear-pinned" title="${esc(t('解除：让客户端下一次选什么就派什么，不再钉在这一个'))}">${icon('x')}</button></span>`
      : ''
  return `
    <label class="switch switch-inline auto-route-inline">
      <input type="checkbox" id="auto-route-switch" ${enabled ? 'checked' : ''} />
      <span class="switch-track"><span class="switch-knob"></span></span>
      <span class="switch-text"><b>${t('自动路由')}</b></span>
    </label>
    ${scopeHint}
    ${pinnedHint}
    ${driftStatusLine()}
    <span class="algo-help help-left" tabindex="0" aria-label="${t('自动路由功能介绍')}">
      <span class="algo-q" aria-hidden="true">?</span>
      <span class="algo-pop" role="tooltip">
        <span class="row"><b>${t('自动路由')}</b>${t('客户端点什么模型都一样，网关只派当前档位下最优的那一个。更好的模型要领先 15% 以上才换，避免来回横跳。免费入口不受影响。')}</span>
        <span class="row"><b>${t('探针')}</b>${t('开着自动路由时，定时探针改为轮巡：有流量时先全量拍一轮，之后 Lite 续拍。')}</span>
      </span>
    </span>
    <span class="sub" title="${esc(
      t('网关模型清单里一直摆着一个 AutoThink，其余是全场模型。客户端点 AutoThink = 打开自动路由；点别的模型 = 关掉自动路由，就派那一个。所以在本机换档不用反复改 Key'),
    )}">${state.virtualAutoThink === false ? '' : t('· 客户端点 AutoThink = 开，点别的模型 = 关（客户端的点名会覆盖上面这个开关）')}</span>`
}

/**
 * 准入开关卡：慢速档位限制 + 放行可疑供给。
 *
 * 放这里的理由：智能决策就是「最后哪些模型能登场」的界面，门槛、候选、状态、
 * 排序应该在同一屏里，用户才能立刻看到「调高门槛之后还剩谁」。
 * 探针页只管取证（探什么、多久探一次），不碰准入——可疑供给放不放行
 * 曾经长在探针页，但它是准入开关，归这里管。
 */
// 准入门禁折叠区的展开状态：15 秒轮询会整页重绘，状态得放在模块级活过重绘
let gateAdvOpen = false

/**
 * 准入门禁卡。
 *
 * `withAutoRoute:false` 用于简洁版：自动路由开关已经画在顶部状态条上，
 * 这里再画一次会出现两个 id="auto-route-switch"——label 与 input 的
 * 关联和 change 监听都会错乱。同一个控件在一页里只画一份。
 */
function gateCard({ withAutoRoute = true } = {}) {
  // 缓存亲和与算法说明只在自动路由开着时才有意义：没接管流量就没有「钉住哪一站」
  const autoOn = Boolean(state.autoRoute?.enabled)
  return `
    <div class="card gate-card">
      ${withAutoRoute
        ? `<div class="gate-switches">
        <div class="gate-switch-left">
          ${autoRouteSwitch()}
          ${routeNowPill()}
          ${patrolBadge()}
        </div>
      </div>`
        : ''}
      ${autoOn ? `<div class="gate-affinity">${affinitySegsInline()}${algorithmCard()}</div>` : ''}
    </div>`
}

// --------------------------------------------------------------- 探针视图

const PROBE_STATUS = {
  healthy: { label: '健康', cls: 'ok' },
  degraded: { label: '结果可疑', cls: 'warn' },
  unstable: { label: '不稳定', cls: 'danger' },
  // 样本不足的失败：不参与路由，但不算「确定坏了」——不该催用户去修
  inconclusive: { label: '证据不足', cls: '' },
  // 评分过期不是「坏」，是「证据老了」：灰色小徽标就够，满屏黄标反而把
  // 真正要看的「结果可疑 / 不稳定」淹掉
  stale: { label: '评分过期', cls: 'muted' },
  unknown: { label: '未探测', cls: '' },
}

// 置信度：同样的「健康」，1 个样本和 10 个样本的确定性差很多
const CONFIDENCE_LABEL = { high: '置信度高', medium: '置信度中', low: '置信度低（样本少）' }
function confidenceLabel(level) {
  return t(CONFIDENCE_LABEL[level] || '置信度低（样本少）')
}

function pct(value) {
  if (value === null || value === undefined) return '—'
  return `${Math.round(value * 100)}%`
}

/**
 * 百分比单元格：数字 + 底下一条迷你比例条。
 *
 * 探针表里四列全是百分比，一排 100% 里找一个 67% 靠读数字太费劲；
 * 一条 3px 的小条让「哪行哪项不满」变成看得见的长度差。null 就只有「—」，
 * 没有数据不画空条冒充。
 */
function pctCell(value) {
  if (value === null || value === undefined) return '—'
  const width = Math.max(0, Math.min(100, Math.round(value * 100)))
  return `<span class="pct-num">${width}%</span><span class="pct-bar"><i style="width:${width}%"></i></span>`
}

function relTime(iso) {
  if (!iso) return '—'
  const diff = Date.now() - new Date(iso).getTime()
  if (diff < 60000) return '刚刚'
  if (diff < 3600000) return `${Math.floor(diff / 60000)} 分钟前`
  if (diff < 86400000) return `${Math.floor(diff / 3600000)} 小时前`
  return `${Math.floor(diff / 86400000)} 天前`
}

// 探针数据的新鲜窗口：1 小时内探过就以探针为准，超过 1 小时以渠道状态为准
const PROBE_RECENT_MS = 60 * 60 * 1000
/** 这条供给 1 小时内做过探针（有探针记录）——状态列与指标列共用这一份判断。 */
function probeIsFresh(score) {
  const ts = Date.parse(score?.lastProbeAt || score?.lastProbe?.ts || '')
  return Number.isFinite(ts) && Date.now() - ts <= PROBE_RECENT_MS
}
/**
 * 探针页一行的指标来源优先级（2026-12-18 用户澄清）：
 *   1. 本地真实实测数据（realTtftMs / realTtftSamples）—— 真实用过好用，优先级最高
 *   2. 探针数据 —— 自己探出来能用，比渠道说不能用更靠谱
 *   3. 渠道状态数据（站点渠道监控）—— 没有实测/探针时才用渠道的延迟与可用率兜底
 * 实测覆盖探针，探针覆盖渠道。渠道数据仍会在徽章和展开详情里完整呈现。
 */
function probeRowMetrics(score) {
  const channel = score?.channelStatus || score?.channelFallback || null
  const chLatencyRaw =
    channel?.firstTokenMs !== null && channel?.firstTokenMs !== undefined
      ? channel.firstTokenMs
      : channel?.latencyMs
  const chLatency =
    chLatencyRaw !== null && chLatencyRaw !== undefined && Number.isFinite(Number(chLatencyRaw))
      ? Number(chLatencyRaw)
      : null
  const chLabel =
    channel?.firstTokenLabel ||
    (channel?.firstTokenMs !== null && channel?.firstTokenMs !== undefined
      ? t('首字延迟')
      : t('对话延迟'))
  const chAvailRaw =
    channel?.availability1h !== null && channel?.availability1h !== undefined
      ? channel.availability1h
      : channel?.availability
  const chAvail =
    chAvailRaw !== null && chAvailRaw !== undefined && Number.isFinite(Number(chAvailRaw))
      ? Number(chAvailRaw) / 100
      : null
  const probeFresh = probeIsFresh(score) && (Number(score?.samples) || 0) > 0
  // 超过 1 小时的探针数据不再显示：不然后面挂着「1 天前」的 100% / 3271ms 会误导成当前状态
  const probeTtftRaw = Number.isFinite(Number(score?.ttftMs)) && score?.ttftMs !== null ? Number(score.ttftMs) : null
  const probeTtft = probeFresh ? probeTtftRaw : null
  const realTtft =
    Number(score?.realTtftSamples) > 0 && score?.realTtftMs !== null && Number.isFinite(Number(score?.realTtftMs))
      ? Number(score.realTtftMs)
      : null
  const ttft = (() => {
    if (realTtft !== null) {
      return {
        value: realTtft,
        source: 'real',
        sourceLabel: t('实测'),
        note: [
          t('来自本地真实流量'),
          t('样本 {n}', { n: score.realTtftSamples }),
          score?.realTtftHoursAgo !== null && score?.realTtftHoursAgo !== undefined
            ? t('最近 {n} 小时前', { n: score.realTtftHoursAgo })
            : '',
        ]
          .filter(Boolean)
          .join(' · '),
      }
    }
    if (probeTtft !== null) {
      return {
        value: probeTtft,
        source: 'probe',
        sourceLabel: t('探针'),
        note: `${t('探针')}：${relTime(score?.lastProbeAt)}`,
      }
    }
    if (chLatency !== null) {
      return {
        value: chLatency,
        source: 'channel',
        sourceLabel: t('渠道'),
        note: [
          t('来自渠道状态（{label}）', { label: chLabel }),
          channel?.channelName || '',
          channel?.updatedAt ? t('更新于 {time}', { time: fmtDateTime(channel.updatedAt) }) : '',
        ]
          .filter(Boolean)
          .join(' · '),
      }
    }
    return { value: null, source: null, sourceLabel: '', note: '' }
  })()
  const availability = (() => {
    const probeAvailRaw =
      score?.availability !== null && score?.availability !== undefined && Number.isFinite(Number(score.availability))
        ? Number(score.availability)
        : null
    const probeAvail = probeFresh ? probeAvailRaw : null
    if (probeAvail !== null) {
      return {
        value: probeAvail,
        source: 'probe',
        sourceLabel: t('探针'),
        note: `${t('探针')}：${relTime(score?.lastProbeAt)}`,
      }
    }
    if (chAvail !== null) {
      return {
        value: chAvail,
        source: 'channel',
        sourceLabel: t('渠道'),
        note: [
          t('渠道状态'),
          t('可用率 · 1 小时'),
          channel?.channelName || '',
          channel?.updatedAt ? t('更新于 {time}', { time: fmtDateTime(channel.updatedAt) }) : '',
        ]
          .filter(Boolean)
          .join(' · '),
      }
    }
    return { value: null, source: null, sourceLabel: '', note: '' }
  })()
  const evidenceTime = score?.evidenceAt || channel?.updatedAt || null
  const evidenceNote = score?.evidenceAt
    ? `${t('探针：')}${relTime(score?.lastProbeAt)}${probeFresh ? '' : ` · ${t('探针证据已过期（超过 1 小时），数值已隐藏')}`}`
    : channel?.updatedAt
      ? t('渠道状态更新于 {time}', { time: fmtDateTime(channel.updatedAt) })
      : ''
  return { channel, channelLatency: chLatency, channelLabel: chLabel, availability, ttft, evidenceTime, evidenceNote, probeFresh }
}

function channelProbeDetailHtml(channel) {
  if (!channel) return ''
  const spec = channelModelStatusOf(channel.status)
  const hasFirst = channel.firstTokenMs !== null && channel.firstTokenMs !== undefined
  const latencyRaw = hasFirst ? channel.firstTokenMs : channel.latencyMs
  const latencyText =
    latencyRaw !== null && latencyRaw !== undefined && Number.isFinite(Number(latencyRaw))
      ? `${Math.round(Number(latencyRaw))} ms`
      : '—'
  const availInfo = channelAvailabilityOf(channel)
  const lines = [
    `<div class="detail-line">渠道状态 <b>${esc(spec ? t(spec.label) : channel.status || '—')}</b>${
      channel.model ? ` · 探测模型 <span class="mono">${esc(channel.model)}</span>` : ''
    }${channel.match === 'group' ? ` · ${esc(t('分组级记录'))}` : ''}</div>`,
    `<div class="detail-line">${esc(hasFirst ? channel.firstTokenLabel || t('首字延迟') : t('对话延迟'))} <b>${esc(latencyText)}</b>${
      availInfo.value !== null
        ? ` · ${esc(channelAvailabilityLabel(availInfo.window))} <b>${esc(channelPct(availInfo.value))}</b>`
        : ''
    }${channel.cacheHitRate !== null && channel.cacheHitRate !== undefined ? ` · ${esc(t('缓存命中率'))} <b>${esc(channelPct(channel.cacheHitRate))}</b>` : ''}${
      channel.outputTps !== null && channel.outputTps !== undefined
        ? ` · ${esc(t('平均输出'))} <b>${Number(channel.outputTps).toFixed(1)} Token/s</b>`
        : ''
    }</div>`,
    channel.channelName || channel.group
      ? `<div class="detail-line dim">${[
          channel.channelName ? `${t('渠道')}：${channel.channelName}` : '',
          channel.group ? `${t('渠道分组')}：${groupDisplay(channel.providerId || '', channel.group)}` : '',
        ]
          .filter(Boolean)
          .join(' · ')}</div>`
      : '',
    channel.timeline && channel.timeline.total
      ? `<div class="detail-line dim">${esc(
          t('近 {n} 次记录：正常 {ok} · 异常 {bad}', {
            n: channel.timeline.total,
            ok: channel.timeline.ok,
            bad: channel.timeline.bad,
          }),
        )}</div>`
      : '',
    channel.updatedAt
      ? `<div class="detail-line dim">${esc(t('更新于 {time}', { time: fmtDateTime(channel.updatedAt) }))}</div>`
      : '',
  ]
    .filter(Boolean)
    .join('')
  return `<div class="detail-title">${esc(t('渠道状态（站点探测）'))}</div>${lines}`
}

/** 展开行：把「质量怎么算的」和「为什么判它可疑」摊开给人看。 */
function probeDetailHtml(score) {
  const channel = score?.channelStatus || score?.channelFallback || null
  const sibling = score?.channelSiblingStatus || null
  if (!score || (score.samples === 0 && !channel && !sibling)) {
    return '<div class="detail-grid"><div class="detail-line dim">还没探测过，点右侧「探测」跑一次。</div></div>'
  }
  if (!score || score.samples === 0) {
    return `<div class="detail-grid"><div>${channelProbeDetailHtml(channel)}${channelSiblingDetailHtml(sibling)}<div class="detail-line dim">还没探测过，点右侧「探测」跑一次。</div></div></div>`
  }
  const p = score.lastProbe || {}
  const fmt = (v) => (v === null || v === undefined ? '—' : v.toFixed(2))
  const pctv = (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`)

  const reasons = []
  if (p.fingerprintOk === false) reasons.push('指纹不符：要求精确输出固定内容，返回的不是——模型可能被掉包')
  if (p.truncated === true) reasons.push('输出被截断：要求数到 120 没数完，可能是上游压低 max_tokens')
  if (p.reasoningOk === false) reasons.push('推理测试不达标：随机短题答错 2 道以上，模型可能被降智/量化')
  if (p.billingInflated === true) reasons.push('用量虚报：返回的 prompt_tokens 远超实际请求规模')
  if (score.availability !== null && score.availability < 0.8) reasons.push(`可用率过低（${pctv(score.availability)}）`)
  if (score.stale) reasons.push('评分已过期：超过有效期没重新探测')

  return `
    <div class="detail-grid">
      <div>
        <div class="detail-title">质量怎么算出来的</div>
        <div class="detail-line">可用率 <b>${pctv(score.availability)}</b>
          <span class="dim">= 探针 ${score.samples} 次 + 真实流量 ${score.trafficSamples} 次的成功率</span></div>
        <div class="detail-line">完整性 <b>${fmt(score.integrity)}</b>
          <span class="dim">= 指纹 ${pctv(score.fingerprintRate)}×0.5 + 未截断 ${pctv(score.truncationRate)}×0.3 + 计费正常 ${pctv(score.billingRate)}×0.2</span></div>
        <div class="detail-line dim">通过率按 (通过+1)/(样本+1) 平滑：样本少时一次异常只轻微降权，判「结果可疑」另有更严的原始证据规则</div>
        ${score.realQualitySamples
          ? `<div class="detail-line">真实响应抽样 <b>${score.realQualitySamples}</b> 次
              <span class="dim">异常 ${score.realBadRate === null ? '样本不足，暂不判定' : `${pctv(score.realBadRate)}（空回答 / 计费虚报）`}</span></div>`
          : ''}
        <div class="detail-line">质量 <b>${fmt(score.quality)}</b>
          <span class="dim">= 可用率 × 完整性，低于 0.8 就不参与路由</span></div>
        <div class="detail-line">证据 <b>${(score.samples || 0) + (score.trafficSamples || 0)}</b> 个样本
          <span class="dim">（探针 ${score.samples || 0} + 真实调用 ${score.trafficSamples || 0}）·
          最近一次 ${relTime(score.evidenceAt)} · 置信度 ${confidenceLabel(score.confidence)}</span></div>
      </div>
      <div>
        ${channelProbeDetailHtml(channel)}
        ${channelSiblingDetailHtml(sibling)}
        <div class="detail-title">最近一次探测的证据</div>
        ${reasons.length
          ? reasons.map((r) => `<div class="detail-line danger">· ${esc(r)}</div>`).join('')
          : '<div class="detail-line dim">各项正常</div>'}
        ${p.fingerprintRaw ? `<div class="detail-line mono dim">实际返回：${esc(p.fingerprintRaw)}</div>` : ''}
        ${p.truncationDetail ? `<div class="detail-line mono dim">${esc(p.truncationDetail)}</div>` : ''}
        ${p.reasoningDetail ? `<div class="detail-line mono dim">推理：${esc(p.reasoningDetail)}</div>` : ''}
        ${score.reasoningSamples
          ? `<div class="detail-line">推理通过率 <b>${pctv(score.reasoningRate)}</b>
              <span class="dim">（${score.reasoningSamples} 个样本，每题答对 2/3 才算通过）</span></div>`
          : ''}
        ${p.cacheDetail ? `<div class="detail-line mono dim">缓存：${esc(p.cacheDetail)}</div>` : ''}
        ${p.error ? `<div class="detail-line danger">错误：${esc(p.error)}</div>` : ''}
      </div>
    </div>`
}

/** 改完暂停时段后的一句反馈：现在到底停不停、几点翻转 */
function pauseToast(pause) {
  if (!pause || !pause.count) return '已取消定时关闭，探测全天运行'
  if (pause.paused) return pause.until ? `已保存：现在暂停中，${pause.until} 恢复` : '已保存：全天暂停'
  return pause.next ? `已保存：现在照常探测，${pause.next} 起暂停` : '已保存'
}

/**
 * 探针筛选后的目标：三个条件取交集，与表格展示同一份 state.offers（在役供给），口径一致。
 * 没有手动筛选时，默认只探测「对外放行」的模型——没放出来给客户端用的供给不主动花钱探；
 * 要探别的，打开筛选器选站点/分组/模型即可。
 */
function probeFilteredOffers() {
  const hasFilter = probeFilterActive()
  const exposed = exposedModelKeys()
  const exposedSet = exposed ? new Set(exposed.map(identityOf)) : null
  return state.offers.filter((o) => {
    if (!hasFilter && exposedSet && !exposedSet.has(identityOf(o.upstreamName || o.modelKey))) return false
    return (
      (probeFilters.providerIds.size === 0 || probeFilters.providerIds.has(o.providerId)) &&
      (probeFilters.groups.size === 0 || probeFilters.groups.has(o.group || '')) &&
      (probeFilters.models.size === 0 || probeFilters.models.has(o.upstreamName))
    )
  })
}

/**
 * 1 小时内探过、且证据明确「不好用」的供给：
 *   - Key 无效 / 无权限（manualFailureReason / preflightOnly / lastProbe.ok=false）
 *   - 冷却中 / 待复测（额度不足、限流、模型不在分组等 blocked）
 *   - 手动探测判定不可用（manualRoutable === false）
 *   - 已判定不稳定 / 结果可疑（unstable / degraded / integrityFaults）
 * 只有「明确坏」才跳过；未探测、证据过期、证据不足 (inconclusive) 都会继续探。
 * 窗口选 1 小时：与探针新鲜窗口、渠道状态 1 小时口径一致；超过 1 小时自动重探。
 */
function probeFreshUnavailable(offer, score, now = Date.now()) {
  if (!score) return false
  // 渠道主模型已报不可用：站点自己刚判定的实时状态，直接算明确不可用
  if (score.channelUnavailable) return true
  const ts = Date.parse(score?.lastProbeAt || score?.lastProbe?.ts || '')
  if (!Number.isFinite(ts) || now - ts > PROBE_SKIP_BAD_MS) return false
  if (score.blocked || score.pendingRecovery) return true
  if (score.manualRoutable === false || score.manualFailureReason) return true
  if (score.lastProbe && score.lastProbe.ok === false) return true
  if (score.status === 'unstable' || score.status === 'degraded') return true
  if (Array.isArray(score.integrityFaults) && score.integrityFaults.length > 0) return true
  if (score.preflightOnly) return true
  return false
}

/** 本次「探测全部」实际要探的清单：默认跳过 1 小时内明确不可用的，开关在探针页。 */
function probeRunTargetsOf(allTargets) {
  if (!probeSkipBad) return allTargets
  const scores = state.scores || {}
  return allTargets.filter((o) => !probeFreshUnavailable(o, scores[o.id]))
}

/**
 * 探针表列宽（probe-table-align）：每站一张表，宽度必须由列定义撑、不能由内容撑。
 * 以前是默认的 table-layout:auto，模型名一长第一列就变宽，状态和后面四个百分比列
 * 整体往右挪——同一个页面上各站点分组对不齐，看着歪。现在除了模型列吃剩余宽度，
 * 其余列全部钉成 px，所有站点表的列边界一致。
 */
const PROBE_COLS = `<colgroup>
            <col /><col style="width:176px" />
            <col style="width:78px" /><col style="width:78px" />
            <col style="width:78px" /><col style="width:78px" />
            <col  /><col style="width:96px" /><col style="width:170px" />
          </colgroup>`

// ------------------------------------------------------------- 数据比价视图
//
// 这一页只回答一个问题：**同一个模型，到底哪家实惠**。
//
// 它和「智能决策」的分工：决策页回答「这一单派谁」，会被准入、探针、余额、
// 亲和一堆因素影响，是**执行**视角；本页回答「谁的价格实在」，是**采购**视角。
// 所以这一页刻意不画质量分、不画首字、不画排序分——那些都是「派谁」的输入，
// 放进采购视角只会让「哪家便宜」这个结论被稀释。
//
// 口径（两档开关，默认全站）：
//   all    全站：只要站没暂停、供给没下线就算，**不套忽略名单**。
//          忽略是「别拿它派活」，不是「别让我看见价格」——藏价格恰好废掉本页用途。
//   routed 只统计参与智能决策的：与决策页/网关同一份 routeableOffers。
// 两档都在后端 core/pricing/price-board.js#offersForScope 收口，前端不自己过滤。

/** 口径开关记在本地，和决策页「只显示可使用」同款。默认全站。 */
const PRICE_BOARD_SCOPE_KEY = 'manageapi.priceBoardScope'
let priceBoardScope = localStorage.getItem(PRICE_BOARD_SCOPE_KEY) === 'routed' ? 'routed' : 'all'
/** 后端按需拉回来的数据。不塞进 state：全站口径 99 个模型约 165KB。 */
let priceBoardData = null
/**
 * 手动价格对比（2026-11-12）。
 *
 * 用户要的三种对比对象，统一成「一个对象 = 一个价格数字」：
 *   model:<key>    另一个模型（取它在全站的最低价）
 *   site:<id>      某个站点（该站所有模型最低价里的中位数，代表这个站的整体价位）
 *   official:<key> 基准价表的原厂有效成本（officialCost 已含汇率）
 *
 * base 是「当前模型」，从折叠行点「设为基准」进来；没设就默认第一个模型。
 * 纯价格对比，不含证据数/线路数/含缓存列——用户明确说「只看价格」。
 */
let pbCompareBase = null        // modelKey
const pbComparePicked = new Set()   // 'model:xxx' | 'site:xxx' | 'official:xxx'
let pbCompareOpen = false

let priceBoardLoading = null
let priceBoardError = null
/**
 * 选中的厂牌（多选筛选）。**空集合 = 全部显示**。
 *
 * 为什么空集代表「全部」而不是「一个都不显示」：进页面第一眼该看到全貌，
 * 而不是一个空列表等着用户去点。点第一个标签才进入「只看这几家」的筛选态，
 * 再点掉最后一个又回到全貌——这样「全部」不需要单独一个按钮。
 */
const priceBoardVendorPicked = new Set()

/** 对比项变化后重新拉一次（后端算好 compare.rows），拉完重绘 */
async function reloadPriceCompare() {
  priceBoardData = null
  await loadPriceBoard({ force: true })
  renderPriceBoard()
  translateDom($('#view-priceboard') || document.body)
}

async function loadPriceBoard({ force = false } = {}) {
  if (!force && priceBoardData && priceBoardData.scope === priceBoardScope) return priceBoardData
  if (priceBoardLoading) return priceBoardLoading
  priceBoardError = null
  const wanted = priceBoardScope
  priceBoardLoading = (async () => {
    try {
      // 手动对比的选中项随请求带上，后端用同一套口径算好 compare.rows 返回。
      // 前端不自己算价格，避免汇率/倍率口径散落两处。
      const cmpQ = pbComparePicked.size > 0
        ? `&compare=${encodeURIComponent([...pbComparePicked].join(','))}`
        : ''
      const baseQ = pbCompareBase ? `&compareBase=${encodeURIComponent(pbCompareBase)}` : ''
      const res = await api('GET', `/api/price-board?scope=${encodeURIComponent(wanted)}${cmpQ}${baseQ}`)
      // 请求期间用户可能又切了口径：只认最后想要的那一份，否则界面会闪回旧口径
      // 表格默认铺开由渲染侧保证（collapsedPanels 里没有 key = 展开），这里不再额外登记
      if (wanted === priceBoardScope) priceBoardData = res
      return res
    } catch (error) {
      if (wanted === priceBoardScope) priceBoardError = error.message || String(error)
      return null
    } finally {
      priceBoardLoading = null
    }
  })()
  return priceBoardLoading
}

/**
 * 一行一个模型太占地方（106 个模型 = 106 个整屏行），所以这一页用**两段式密度**：
 *
 *   1. 折叠态：一行一个模型，但压成紧凑的一行（模型 / 最低价 / 领先 / 实测），
 *      一个厂牌一张卡，同厂牌的模型排在同一张卡里。
 *   2. 展开态：点这一行，下拉出**全部线路**（站 × 分组，按价升序），
 *      每站几组、每组多少钱、各自测过没有，一次看全。
 *
 * 厂牌分类直接复用 free-relay.js 的 vendorOf / vendorLabel（忽略模型弹窗用的同一份），
 * 不在这里另写一套前缀表——两处口径不一致，用户会看到同一个模型在 A 页归 OpenAI、
 * 在 B 页归「其它」。
 */
function priceBoardVendorOf(board) {
  // 用展示名判厂牌：modelKey 是身份键（可能被改写过），display 才是站上的写法
  return vendorKeyOf(board.display || board.modelKey)
}

/**
 * 按厂牌分组，并标出哪些被选中。
 *
 * 排序：**选中的排前面**（用户点了就是要看它），其余按模型数降序——
 * 模型多的厂牌更可能是用户想找的。和忽略模型弹窗同一套「多的在前」口径。
 */
function priceBoardVendorGroups(boards) {
  const groups = new Map()
  for (const board of boards) {
    const key = priceBoardVendorOf(board)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push(board)
  }
  return [...groups.entries()]
    .map(([key, items]) => ({
      key,
      label: vendorKeyLabel(key),
      chip: vendorChipClass(items[0]?.display || key),
      items,
      comparable: items.filter((b) => b.comparable).length,
      picked: priceBoardVendorPicked.has(key),
    }))
    .sort(
      (a, b) =>
        Number(b.picked) - Number(a.picked) ||
        b.items.length - a.items.length ||
        a.label.localeCompare(b.label),
    )
}

/** 按当前多选筛选出要显示的模型行。空选 = 全部 */
function priceBoardFilteredBoards(boards) {
  if (priceBoardVendorPicked.size === 0) return boards
  return boards.filter((board) => priceBoardVendorPicked.has(priceBoardVendorOf(board)))
}

/**
 * 展开后的「全部线路」表：一行一条线路（站 × 分组），按价格升序。
 *
 * 版式（2026-12-13，照朋友那版重做）：标准表格，首行淡绿高亮 = 最便宜，
 * 列依次是 站点 / 上游模型名 / 缓存 / 分组 / 输入价 / 输出价 / 倍率 /
 * 标价折算 / 实测成本 / 价差。价格列全部右对齐、等宽数字。
 *
 * 「实测成本」= 按这条线路自己的缓存命中率折算后的成本，**只做参考，不参与排序**。
 * 命中率有真实样本就用实测，没有才用先验参考值——来源必须写在单元格里，
 * 先验不能冒充实测。
 */
function priceBoardLinesHtml(board) {
  const lines = board.allLines || []
  if (lines.length === 0) return ''
  const cheapestPrice = lines[0].blendedCnyPerMtok
  const rows = lines
    .map((line, i) => {
      const isCheapest = i === 0
      // 价差照朋友那版一律给百分比（不换「N 倍」的说法），和手动对比面板的
      // 「贵 N 倍」口径分开：这里只求一眼扫出各条线的相对价位。
      const deltaPct =
        cheapestPrice > 0 ? Math.round((line.blendedCnyPerMtok / cheapestPrice - 1) * 100) : null
      const delta = deltaPct === null ? '' : `${deltaPct > 0 ? '+' : ''}${deltaPct}%`
      // 缓存命中率：实测（这条线路记过逐单命中率）或先验（没样本时的参考值）
      const hitPct = Number.isFinite(line.cacheHitRate) ? Math.round(line.cacheHitRate * 100) : null
      const hitSource =
        line.cacheHitSource === 'prior'
          ? t('先验')
          : line.cacheHitSource === 'probe'
            ? t('探针')
            : t('实测')
      const hitTitle =
        line.cacheHitSource === 'prior'
          ? t('这条线路还没有缓存命中样本，按先验参考值折算——不是实测，别当准数')
          : t('命中率来自这条线路的逐单记账与探针样本')
      const groupCell = line.group
        ? `<span class="group-chip-cell">${groupChipHtml(line.providerId, line.group)}</span>`
        : `<span style="color:var(--faint)" title="${esc(t('该行的 Key 没有分组'))}">${t('默认')}</span>`
      const withCache = Number.isFinite(line.priceWithCache) ? priceText(line.priceWithCache) : '—'
      return `<tr class="${isCheapest ? 'cheapest' : ''}">
        <td>${esc(line.providerName || '—')}</td>
        <td class="mono">${esc(line.upstreamName || line.modelKey || '—')}</td>
        <td class="num sub-cell">${hitPct === null ? '—' : `<span title="${esc(hitTitle)}">${hitPct}%</span>`}</td>
        <td class="pb-l-group">${groupCell}</td>
        <td class="num">${priceText(line.inCnyPerMtok)}</td>
        <td class="num">${priceText(line.outCnyPerMtok)}</td>
        <td class="num">${line.ratio === null || line.ratio === undefined ? '—' : esc(line.ratio)}</td>
        <td class="num">${priceText(line.blendedCnyPerMtok)}</td>
        <td class="num">${withCache}${
          hitPct === null ? '' : `<div class="sub" title="${esc(hitTitle)}">${hitPct}% ${hitSource}</div>`
        }</td>
        <td class="num">${isCheapest ? `<span class="badge ok">${t('最便宜')}</span>` : esc(delta)}</td>
      </tr>`
    })
    .join('')
  return `<table class="pricing-table">
      <thead><tr>
        <th>${t('站点')}</th>
        <th>${t('上游模型名')}</th>
        <th class="num" title="${esc(t('按逐单记账加权的缓存命中率；没有样本时用先验参考值'))}">${t('缓存')}</th>
        <th>${t('分组')}</th>
        <th class="num">${t('输入价')}</th>
        <th class="num">${t('输出价')}</th>
        <th class="num" title="${esc(t('站点自己标的分组倍率；空值=按站点申报的单价直接算'))}">${t('倍率')}</th>
        <th class="num" title="${esc(t('按输入/输出权重折算的混合价，就是这一轮的排序口径'))}">${t('标价折算')}<div class="sub">${t('{sym}/M', { sym: priceSym() })}</div></th>
        <th class="num" title="${esc(t('按这条线路自己的缓存命中率折算后的成本；只做参考，不参与排序'))}">${t('实测成本')}<div class="sub">${t('{sym}/M · 含缓存', { sym: priceSym() })}</div></th>
        <th class="num">${t('价差')}</th>
      </tr></thead>
      <tbody>${rows}</tbody>
    </table>`
}

/**
 * 手动价格对比：把「基准模型」和任意多个对象并排放成一张纯价格表。
 *
 * 价格数字全部来自后端 compareOptions / boards，前端不做任何换算——
 * 尤其官方价，汇率只在 officialCost 一处，前端再乘一次就会错 6.69 倍。
 *
 * 站点对象的价格 = 该站所有模型最低价的**中位数**。为什么不用最低价：
 * 一个站有便宜的国产模型不代表它整体便宜，中位数更能代表「这个站的价位」。
 * （这是产品判断，不是数学结论，注释写清楚免得后来的人以为算错了。）
 */
/**
 * 手动价格对比面板（纯展示）。
 *
 * 价格对比的计算**全部在后端** buildPriceCompare / compareOptions 完成，
 * 前端只负责渲染与收集 token。理由：汇率只在 officialCost 一处，倍率只在
 * offerCost 一处，前端再算一遍必然出现「两处口径」的老问题。
 */
function priceBoardCompareHtml(data, boards) {
  const opts = data.compareOptions || { models: [], sites: [], officials: [] }
  const baseKey = pbCompareBase || boards[0]?.modelKey || null
  const base = boards.find((b) => b.modelKey === baseKey)
  const basePrice = base?.cheapest?.rankPrice ?? null

  // 已选对象只用来画 chip；价格表用后端返回的 data.compare.rows
  const resolveLabel = (token) => {
    const i = token.indexOf(':')
    if (i < 0) return token
    const kind = token.slice(0, i), key = token.slice(i + 1)
    if (kind === 'model') return (opts.models || []).find((x) => x.key === key)?.label || key
    if (kind === 'site') return (opts.sites || []).find((x) => x.id === key)?.label || key
    if (kind === 'official') return (opts.officials || []).find((x) => x.key === key)?.label || key
    return token
  }

  const cmpRows = (data.compare?.rows || []).map((r) => {
    let delta = ''
    const bp = data.compare?.base?.price
    if (r.kind !== 'base' && bp > 0) {
      const ratio = r.price / bp
      delta = ratio >= 3 ? t('贵 {n} 倍', { n: Math.round(ratio) })
        : ratio > 1 ? t('贵 {p}%', { p: Math.round((ratio - 1) * 100) })
          : ratio < 1 ? t('便宜 {p}%', { p: Math.round((1 - ratio) * 100) })
            : t('持平')
    }
    const label = r.kind === 'official' && r.currency
      ? t('{name}（原厂 {c}）', { name: r.label, c: r.currency })
      : r.label
    return `<tr class="${r.kind === 'base' ? 'pb-cmp-base' : ''}">
      <td>${esc(label)}</td>
      <td class="num">${priceText(r.price)}</td>
      <td class="pb-cmp-delta">${esc(delta)}</td>
    </tr>`
  }).join('')

  const optionList = (kind, items, valueKey, labelKey) =>
    items.map((it) => `<option value="${esc(kind + ':' + it[valueKey])}">${esc(it[labelKey])}</option>`).join('')

  return `<div class="card pb-compare">
    <button class="pb-compare-toggle" data-act="toggle-price-board-compare">
      ${t('手动价格对比')} <span class="pb-caret">${pbCompareOpen ? '▾' : '▸'}</span>
      ${pbComparePicked.size > 0 ? `<span class="badge">${t('已选 {n} 个', { n: pbComparePicked.size })}</span>` : ''}
    </button>
    ${pbCompareOpen ? `<div class="pb-compare-body">
      <div class="pb-compare-base">
        <span class="hint">${t('基准模型')}</span>
        <select id="pb-compare-base-sel" style="max-width:220px">
          ${boards.map((b) => `<option value="${esc(b.modelKey)}" ${b.modelKey === baseKey ? 'selected' : ''}>${esc(b.display || b.modelKey)}</option>`).join('')}
        </select>
        <span class="hint">${basePrice !== null ? priceText(basePrice) : '—'}</span>
      </div>
      <div class="pb-compare-add">
        <select id="pb-compare-model-sel" style="max-width:190px"><option value="">${t('选模型…')}</option>${optionList('model', opts.models, 'key', 'label')}</select>
        <select id="pb-compare-site-sel" style="max-width:150px"><option value="">${t('选站点…')}</option>${optionList('site', opts.sites, 'id', 'label')}</select>
        <select id="pb-compare-official-sel" style="max-width:190px"><option value="">${t('选官方价…')}</option>${optionList('official', opts.officials, 'key', 'label')}</select>
        <button class="ghost tiny" data-act="price-board-compare-add">${t('加入对比')}</button>
      </div>
      ${pbComparePicked.size > 0 ? `<div class="pb-compare-chips">${[...pbComparePicked].map((tok) =>
        `<button class="badge" data-act="price-board-compare-remove" data-token="${esc(tok)}" title="${esc(t('点一下移除'))}">${esc(resolveLabel(tok))} ×</button>`
      ).join('')}</div>` : ''}
      ${cmpRows ? `<table class="pb-compare-table"><thead><tr>
        <th>${t('对象')}</th><th>${t('混合价')}</th><th>${t('相对基准')}</th>
      </tr></thead><tbody>${cmpRows}</tbody></table>` : `<p class="hint">${t('从上面选模型、站点或官方价加入对比。')}</p>`}
      ${pbComparePicked.size > 0 ? `<button class="ghost tiny" data-act="price-board-compare-clear">${t('清空对比')}</button>` : ''}
    </div>` : ''}
  </div>`
}


function renderPriceBoard() {
  const view = $('#view-priceboard')
  if (!view) return
  if (state.providers.length === 0) {
    view.innerHTML = `
      <div class="empty">
        <h3>还没有站点</h3>
        <p>先添加站点并同步模型，这里会显示每个模型哪家实惠。</p>
        <button class="primary" data-act="add-provider">${icon('plus')}新增站点</button>
      </div>`
    return
  }

  void ensurePriceBoard()

  const scopeSwitch = `
    <div class="pb-scope">
      <span class="pb-scope-label">${t('统计范围')}</span>
      <div class="viewswitch-seg">
        <button class="${priceBoardScope === 'all' ? 'active' : ''}" data-act="set-price-board-scope" data-scope="all"
          title="${esc(t('所有未暂停站点、未下线的供给都算进来，包括你在智能决策里忽略掉的模型'))}">${t('全站')}</button>
        <button class="${priceBoardScope === 'routed' ? 'active' : ''}" data-act="set-price-board-scope" data-scope="routed"
          title="${esc(t('只统计参与智能决策的供给：忽略掉的模型、暂停的站都不算'))}">${t('只看在用的')}</button>
      </div>
    </div>`

  if (priceBoardError) {
    view.innerHTML = `${scopeSwitch}
      <div class="empty"><h3>读取失败</h3><p>${esc(priceBoardError)}</p>
      <button class="ghost" data-act="reload-price-board">${t('重试')}</button></div>`
    return
  }

  if (!priceBoardData || priceBoardData.scope !== priceBoardScope) {
    view.innerHTML = `${scopeSwitch}<div class="empty"><h3>${t('正在统计…')}</h3></div>`
    return
  }

  const boards = priceBoardData.boards || []
  const summary = priceBoardData.summary
  if (boards.length === 0) {
    view.innerHTML = `${scopeSwitch}
      <div class="empty"><h3>${t('没有可比的供给')}</h3>
      <p>${priceBoardScope === 'routed' ? t('当前没有参与智能决策的供给，试试切到「全站」') : t('先给模型填上价格')}</p></div>`
    return
  }

  const groups = priceBoardVendorGroups(boards)
  const picked = priceBoardVendorPicked
  const visible = priceBoardFilteredBoards(boards)

  // 筛选条：一排厂牌标签，可多选。空选 = 全部（不需要单独的「全部」按钮——
  // 把选中的都点掉就回到全部，少一个按钮少一份困惑）。
  const filterChips = groups
    .map(
      (group) => `<button class="pb-chip${group.picked ? ' on' : ''}${group.chip ? ` ${group.chip}` : ''}"
        data-act="pick-price-board-vendor" data-vendor="${esc(group.key)}"
        title="${esc(t('{n} 个模型，{c} 个可比', { n: group.items.length, c: group.comparable }))}">
        <span class="pb-chip-label">${esc(group.label)}</span>
        <span class="pb-chip-count">${group.items.length}</span>
      </button>`,
    )
    .join('')

  const filterBar = `
    <div class="pb-filter">
      <div class="pb-filter-chips">${filterChips}</div>
      ${picked.size > 0 ? `<button class="ghost tiny pb-filter-clear" data-act="clear-price-board-vendor">${t('清除筛选')}</button>` : ''}
    </div>`

  // 模型表格（照朋友那版）：一个模型一张标准表格卡（table-wrap + group-head），
  // 表格默认铺开、点标题前的箭头可收起——不再藏在「一行摘要」后面。
  // 只画选中厂牌下的模型；厂牌筛选、统计范围、手动对比都是本页自己的功能。
  const cards = groups
    .filter((group) => picked.size === 0 || picked.has(group.key))
    .flatMap((group) => group.items)
    .map((board) => {
      const lines = board.allLines || []
      const panelKey = `priceboard:${board.modelKey}`
      const isCollapsed = collapsedPanels.has(panelKey)
      // 「价差」= 同一模型最贵与最便宜线路的差幅（朋友那版标题行的写法）
      const prices = lines.map((l) => l.blendedCnyPerMtok).filter((v) => Number.isFinite(v) && v > 0)
      const spreadPct =
        prices.length > 1 ? Math.round((Math.max(...prices) / Math.min(...prices) - 1) * 100) : null
      return `
        <div class="table-wrap">
          <div class="group-head">
            <button class="ghost tiny" data-act="toggle-panel" data-panel="${esc(panelKey)}"
              title="${esc(t('收起 / 展开这个模型的表格'))}" aria-label="${esc(t('收起 / 展开这个模型的表格'))}">${isCollapsed ? '▸' : '▾'}</button>
            <span class="model mono">${esc(board.display || board.modelKey)}</span>
            ${spreadPct === null ? '' : `<span class="spread">${t('价差')} ${spreadPct}%</span>`}
            <span class="count">${t('{n} 个站', { n: board.siteCount })} · ${t('{n} 条供给', { n: lines.length })}</span>
          </div>
          ${isCollapsed ? '' : priceBoardLinesHtml(board)}
        </div>`
    })
    .join('')

  const emptyFiltered = visible.length === 0
    ? `<div class="empty"><h3>${t('这些厂牌下没有模型')}</h3></div>`
    : ''

  view.innerHTML = `
    ${scopeSwitch}
    <div class="pb-summary">${esc(summary?.text || '')}${picked.size > 0 ? ` · ${t('已筛 {n} 家', { n: picked.size })}` : ''}</div>
    ${
      // 这一页只读价格；定价动作在「站点 → 定价」里（点数字就地改、停手 2 秒才提交）。
      // 与其在这儿再做一套一样的输入框，不如给一个明确出口。
      (priceBoardData.unpricedCount || 0) > 0
        ? `<div class="pb-unpriced-note">${t('还有 {n} 条供给没定价，它们不进比价', { n: priceBoardData.unpricedCount })}<button class="ghost tiny" data-goto="providers" title="${esc(t('去「站点」页，每个站点卡片右上角有「定价」：点数字或横杠就能填'))}">${t('去定价')}</button></div>`
        : ''
    }
    ${priceBoardCompareHtml(priceBoardData, boards)}
    ${filterBar}
    ${cards}${emptyFiltered}
    <div class="pb-foot">
      ${t('价格是「每百万 token 混合价」（输入 {w}% / 输出 {r}%），按站方标价与倍率换算。每个模型的表格默认展开，点标题前的箭头可收起。', {
        w: Math.round((Number(state.settings?.blendInputWeight) || 0.25) * 100),
        r: Math.round((1 - (Number(state.settings?.blendInputWeight) || 0.25)) * 100),
      })}
    </div>`
}

/** 进页面时拉一次；和探针花费一样按需，不参与 15 秒轮询 */
async function ensurePriceBoard() {
  if (priceBoardData && priceBoardData.scope === priceBoardScope) return
  await loadPriceBoard()
  if (activeTab === 'priceboard') {
    renderPriceBoard()
    translateDom($('#view-priceboard') || document.body)
  }
}

function renderProbes() {
  const view = $('#view-probes')
  const providersWithOffers = state.providers.filter((p) => state.offers.some((o) => o.providerId === p.id))
  // 探针花费按需拉、半小时刷一次（见 loadProbeSpend）。没数据时先渲染个占位。
  void ensureProbeSpend()

  if (providersWithOffers.length === 0) {
    view.innerHTML = `
      <div class="empty">
        <h3>还没有可探测的模型</h3>
        <p>先在「站点」里同步模型列表，并加一个 Key。</p>
      </div>`
    return
  }

  const interval = Number(state.settings.probeIntervalMinutes) || 0
  // 连锁机制：自动路由开着时，定时探针由轮巡接管——下拉禁用 + 徽章说明，
  // 改了也不会跑（调度器侧有同一个门），不如不让人改
  const autoRouteOn = Boolean(state.autoRoute?.enabled)
  const maxAge = Number(state.settings.scoreMaxAgeHours) || 6
  const allowUntrusted = Boolean(state.settings.allowUntrusted)

  // 定时显示：整小时数用「小时」档，其余用「分钟」档；0 = 关闭
  const intervalUnit = interval > 0 && interval % 60 === 0 ? 60 : 1
  const intervalValue = intervalUnit === 60 ? interval / 60 : interval
  const intervalLock = autoRouteOn
    ? `disabled title="${esc(t('自动路由开着时定时探针不跑，改由轮巡接管（方案见下方说明）；关掉自动路由后这里自动恢复生效'))}"`
    : ''
  const pause = state.probePause || { paused: false, until: null, next: null, count: 0 }
  // 暂停状态由服务端算（state.probePause），这里只管显示，跨夜 / 多段重叠的判断
  // 不在浏览器里再写一遍。控件和「自动探测 / 评分有效期」同一行：什么时候探、
  // 证据活多久、什么时候不探

  const pauseWindows = Array.isArray(state.settings.probePauseWindows) ? state.settings.probePauseWindows : []
  const pauseBadge = pause.paused
    ? `<span class="badge warn">暂停中</span><span class="pause-note">${
        pause.until ? `将于 ${pause.until} 自动恢复探测` : '全天暂停，改配置才会恢复'
      }</span>`
    : pause.next
      ? `<span class="badge ok">探测中</span><span class="pause-note">下次暂停 ${pause.next}</span>`
      : `<span class="badge">无时段</span><span class="pause-note">全天运行</span>`
  const pauseRows = pauseWindows
    .map(
      (w) => `
        <span class="pause-row" data-pause="${esc(w.id)}">
          <input type="time" data-pause-field="start" value="${esc(w.start)}" title="${esc(t('暂停开始'))}" />
          <span class="sep">–</span>
          <input type="time" data-pause-field="end" value="${esc(w.end)}" title="${esc(t('恢复时间（不含）'))}" />
          <button class="ghost tiny danger" data-act="del-pause-window" title="${esc(t('删除这一段'))}">×</button>
        </span>`,
    )
    .join('')

  // 筛选选项做级联：勾了站点，分组/模型只列这些站点下的；勾了分组，模型只列这些分组下的。
  // 三类之间取交集，可以只勾一类，也可以叠到「某站 × 某分组 × 模型」= 精确瞄准。
  const groupOpts = [...new Set(state.offers
    .filter((o) => probeFilters.providerIds.size === 0 || probeFilters.providerIds.has(o.providerId))
    .map((o) => o.group || ''))].filter(Boolean).sort()
  const modelOpts = [...new Set(state.offers
    .filter((o) => probeFilters.providerIds.size === 0 || probeFilters.providerIds.has(o.providerId))
    .filter((o) => probeFilters.groups.size === 0 || probeFilters.groups.has(o.group || ''))
    .map((o) => o.upstreamName))].sort()
  const probeTargets = probeFilteredOffers()
  const probeSkipped = probeTargets.filter((o) => probeFreshUnavailable(o, (state.scores || {})[o.id]))
  const probeRunTargets = probeRunTargetsOf(probeTargets)
  const probeFiltered = probeFilterActive()
  const filterSummary = [
    probeFilters.providerIds.size ? t('{n} 个站点', { n: probeFilters.providerIds.size }) : '',
    probeFilters.groups.size ? t('{n} 个分组', { n: probeFilters.groups.size }) : '',
    probeFilters.models.size ? t('{n} 个模型', { n: probeFilters.models.size }) : '',
  ].filter(Boolean).join(' · ')
  // 多选：每组是可勾的复选项（站点 / 分组 / 模型各自可多选，一条不用逐个探）
  // 复选项用 label 包一层是为了点击整行都能勾；span 必须允许收缩，长名字省略号。
  const filterChecks = (field, label, picked, options) => `
    <div class="probe-filter-group">
      <div class="probe-filter-head">${esc(label)}${picked.size ? `<span class="hint"> · ${esc(t('已选 {n}', { n: picked.size }))}</span>` : ''}</div>
      <div class="probe-filter-opts">
        ${
          options.length
            ? options
                .map(
                  ({ v, label: text }) =>
                    `<label class="probe-filter-opt" title="${esc(text)}"><input type="checkbox" data-probe-filter="${field}" value="${esc(v)}" ${picked.has(v) ? 'checked' : ''} /><span>${esc(text)}</span></label>`,
                )
                .join('')
            : `<span class="hint">${t('无可选项')}</span>`
        }
      </div>
    </div>`

  // 版面：上面几行是标题，下面左右两栏——左栏从上到下是筛选/设置与开关，
  // 右栏原先整块空着，探针花费卡就落在那儿（底部对齐，贴住卡片右下角）
  //
  // 「探测全部」下面那块空档用来摆方案选择：Lite 和 全量 差一倍钱，
  // 不写出来用户根本不知道有这两种、也不知道自己点的那下花了几分钱。
  const liteTip = t(
    'Lite 探测：每个模型只发 2 个请求——① 指纹 + 计费（固定小题目，看输出是不是精确匹配、用量有没有虚报）② 截断（让它数到 120，看会不会被提前掉断）。缓存命中率这一项跳过，沿用上次的数字。用一半的钱看清「可不可信」，适合整场巡检。',
  )
  const fullTip = t(
    '全量探测：每个模型发 4 个请求——Lite 的两发之外，再连发两次同一段长前缀测缓存命中率（看第二次报的 cached_tokens / prompt_tokens），中间等 1.5 秒让上游把缓存写进去。最贵的是截断那一发（最多 1500 token）。探完评分里「缓存」那栏才有新数字。',
  )
  // 原生 title 只在悬停一两秒后冒一行小字，Mate 40 上根本看不清。
  // 方案按钮做成「自己包一组」：按钮旁挂一个 ⓘ，鼠标 / 键盘聚焦都展开完整方案卡，
  // title 保留给纯文字环境（测试、无障碍），两处文案同源，不另抄一份。
  const probeRunMode = (action, label, tip) => `
    <span class="probe-run-mode">
      <button class="primary" data-act="${action}" ${probeRunTargets.length === 0 ? 'disabled' : ''} title="${esc(tip)}">${esc(label)}</button>
      <button class="probe-scheme-btn" type="button" aria-label="${esc(t('查看{name}方案', { name: label }))}" title="${esc(tip)}">?</button>
      <span class="probe-scheme-card" role="tooltip">${esc(tip)}</span>
    </span>`
  const siteModeActive = probeViewMode === 'site'
  const intro = `
    <div class="card">
      <div class="probe-top">
        <div class="probe-top-main">
          <div style="display:flex;align-items:center;gap:14px;flex-wrap:wrap">
            <div style="font-weight:500">${t('主动探测')}</div>
            <div class="probe-run-modes">
              ${probeRunMode('probe-all-lite', t('Lite 探测（{n} 个）', { n: probeRunTargets.length }), liteTip)}
              ${probeRunMode('probe-all-full', t('全量探测（{n} 个）', { n: probeRunTargets.length }), fullTip)}
            </div>
            <label class="probe-skip-bad" title="${esc(t('1 小时内探过且明确不可用（Key 无效、冷却中、不可用、结果可疑）的模型跳过不探；超过 1 小时或没有明确失败证据的照常探'))}">
              <input type="checkbox" id="probe-skip-bad" ${probeSkipBad ? 'checked' : ''} />
              <span>${t('跳过 1 小时内明确不可用')}</span>
              <span class="hint">${t('{n} / {total} 个', { n: probeSkipped.length, total: probeTargets.length })}</span>
            </label>
          </div>
          <div class="probe-body-main">
          <div class="probe-filter-row">
            <span class="colmenu probe-filter-menu">
              <button class="ghost" data-act="colmenu" data-probe-filter-menu title="${esc(t('筛选探测范围：站点 / 分组 / 模型，均可多选'))}">${t('筛选')}${filterSummary ? `：${esc(filterSummary)}` : ''} ▾</button>
              <span class="colmenu-pop"${probeFilterOpen ? '' : ' hidden'}>
                <div class="probe-filter-pop">
                  ${filterChecks('providerId', t('站点（可多选）'), probeFilters.providerIds, providersWithOffers.map((p) => ({ v: p.id, label: p.name })))}
                  ${filterChecks('group', t('分组（可多选）'), probeFilters.groups, groupOpts.map((g) => ({ v: g, label: g })))}
                  ${filterChecks('model', t('模型（可多选）'), probeFilters.models, modelOpts.map((m) => ({ v: m, label: m })))}
                  ${probeFiltered ? `<button class="ghost tiny" data-act="clear-probe-filter">${t('清除筛选')}</button>` : ''}
                </div>
              </span>
            </span>
            <span class="probe-view-switch" role="tablist" aria-label="${esc(t('展示方式'))}">
              <button class="${siteModeActive ? 'active' : ''}" data-act="set-probe-view" data-mode="site" role="tab" aria-selected="${siteModeActive}"
                title="${esc(t('按站点分组：每个站点一张表，看哪家状态异常最直观'))}">${t('站点模式')}</button>
              <button class="${siteModeActive ? '' : 'active'}" data-act="set-probe-view" data-mode="model" role="tab" aria-selected="${!siteModeActive}"
                title="${esc(t('按模型整合：同一个模型跨站点的供给并成一张表，和智能决策页一样'))}">${t('模型模式')}</button>
            </span>
          </div>
          <div class="probe-settings">
            <label class="field-inline">自动探测
              ${autoRouteOn ? `<span class="badge" title="${esc(autoRouteProbeSchemeText())}">${t('已由自动路由接管')}</span>` : ''}
              <input id="probe-interval-num" type="number" min="0" step="1" value="${intervalValue}" style="width:64px"
                aria-label="${esc(t('自动探测间隔数值'))}" ${intervalLock} />
              <select id="probe-interval-unit" aria-label="${esc(t('自动探测间隔单位'))}" ${intervalLock}>
                <option value="1" ${intervalUnit === 1 ? 'selected' : ''}>${t('分钟')}</option>
                <option value="60" ${intervalUnit === 60 ? 'selected' : ''}>${t('小时')}</option>
              </select>
            </label>
            <label class="field-inline">评分有效期
              <input id="score-age" type="number" min="1" max="72" value="${maxAge}" style="width:68px" /> 小时
            </label>
            <div class="field-inline pause-inline" title="${esc(t('到点自动停、到点自动恢复；跨夜直接填大的那个时间'))}">
              <span class="pause-title">定时关闭检测</span>
              ${pauseBadge}
              ${pauseRows}
              <button class="ghost tiny" data-act="add-pause-window">${icon('plus')}${t('添加时段')}</button>
            </div>
          </div>
        </div>
        </div>
        ${probeSpendCardHtml()}
      </div>
    </div>`

  // 两种展示口径共用下面这套行渲染：site = 每站一张表，model = 跨站按身份键合并。
  // model 分组走 identityOf/displayModel（与智能决策、比价页同一份合并表），
  // 不再自己写一份 trim / 小写归一化——口径漂移是这项目最容易踩的坑。
  const groups = []
  if (siteModeActive) {
    for (const provider of providersWithOffers) {
      groups.push({
        key: provider.id,
        title: provider.name,
        sub: t('{n} 个模型', { n: state.offers.filter((o) => o.providerId === provider.id).length }),
        offers: state.offers.filter((o) => o.providerId === provider.id),
      })
    }
  } else {
    const byModel = new Map()
    for (const offer of state.offers) {
      const id = identityOf(offer.modelKey || offer.upstreamName) || offer.upstreamName
      const bucket = byModel.get(id) || { key: id, offers: [] }
      bucket.offers.push(offer)
      byModel.set(id, bucket)
    }
    for (const [id, bucket] of byModel) {
      if (!bucket.offers.length) continue
      groups.push({
        key: id,
        title: displayModel(id),
        sub: t('{n} 条供给 · {m} 个站点', {
          n: bucket.offers.length,
          m: new Set(bucket.offers.map((o) => o.providerId)).size,
        }),
        offers: bucket.offers,
      })
    }
    groups.sort((a, b) => String(a.title).localeCompare(String(b.title)))
  }

  const blocks = groups.map((group) => {
    const offers = group.offers
    const rows = offers.map((offer) => {
      const score = state.scores[offer.id]
      const probeMetrics = probeRowMetrics(score)
      const lastProbe = score?.lastProbe || score?.last || null
      const manualUnavailable = Boolean(score?.manualFailureReason) &&
        (lastProbe === null || lastProbe?.ok === false || lastProbe?.error)
      const status = manualUnavailable
        ? { label: '不可用', cls: 'danger' }
        : PROBE_STATUS[score?.status || 'unknown']
      const hasDetail = Boolean(
        score &&
          (score.samples > 0 ||
            score.channelStatus ||
            score.channelFallback ||
            score.channelSiblingStatus),
      )
      // 冷却中（额度不足/限流/模型不在分组）单独标出来：可用率看不出问题，
      // 但路由会跳过它。冷却到期但还没探到成功也一样（待复测），两种都标
      const cool = score?.blocked || score?.pendingRecovery || null
      // 状态来源互斥（2026-12-19 用户口径）：1 小时内探过 → 状态只认探针，渠道状态
      // 完全退出状态列（不并排出现两枚）；1 小时内没探过 → 状态只认渠道状态。
      // 渠道状态不进 score.status / tags / admission / routable，网关派活仍只听探针与真实流量。
      const channel = score?.channelStatus || score?.channelFallback || null
      const channelSpec = channel ? channelModelStatusOf(channel.status) : null
      const probeFresh = probeIsFresh(score)
      const channelAsPrimary = Boolean(channelSpec) && !probeFresh
      const channelBadge = channelSpec ? channelStatusBadge(channel) : ''
      const siblingStatus = probeFresh ? null : (score?.channelSiblingStatus || null)
      const siblingBadge = channelSiblingBadge(siblingStatus)
      // 「样本」口径：有效样本 = 探针成功 + 真故障 + 近 1 小时真实调用成功/失败
      // （Lite 一轮 2 个请求、全量一轮 4 个请求都合记 1 条；预检未过 / 限流冷却不算）。
      // 「不稳定 / 证据不足」那 3 个样本的分界线用的就是这个数，界面显示的也必须是同一个数，
      // 否则会出现「显示 3 样本却写证据不足」的自相矛盾。
      const sampleCount = score?.availabilitySamples ?? ((score?.samples || 0) + (score?.trafficSamples || 0))
      const sampleOk = Math.max(0, (score?.samples || 0) - (score?.outageSamples || 0) - (score?.unavailableSamples || 0) - (score?.preflightSamples || 0))
      const sampleTip = `${t('有效样本 = 探针有效轮次（Lite 每轮 2 个请求、全量每轮 4 个请求，都合记 1 条）+ 近 1 小时真实调用成功/失败次数；预检未过、限流冷却不算')}（${t('探针成功 {ok} + 探针故障 {out} + 真实调用 {traffic}', { ok: sampleOk, out: score?.outageSamples || 0, traffic: score?.trafficSamples || 0 })}）`
      const statusTip = manualUnavailable
        ? t('这次手动探测没有成功：{reason}。它不进可用率分母，但这一条供给此刻不可用', { reason: String(score.manualFailureReason).slice(0, 160) })
        : score?.status === 'inconclusive'
          ? t('可用率低于 80%，但有效样本不足 3 个（目前 {n} 个）——样本太少，暂不下「不稳定」的结论；手动点一轮探测失败会直接下结论', { n: sampleCount })
          : ''
      const lastErrNote = score?.lastProbe?.error
        ? `${t('最近一次探针失败')}：${String(score.lastProbe.error).slice(0, 160)}`
        : (score?.lastError ? `${t('最近失败')}：${String(score.lastError).slice(0, 160)}` : '')
      // 最近探针都停在预检层（连不上 / TLS 超时 / Key 无效）：生成层一次没跑，不该显示成「未探测」
      const preflightOnlyNow = Boolean(score?.preflightOnly) && !cool && !channelAsPrimary && (score?.status === 'unknown' || score?.status === 'inconclusive')
      const integrityNote = (score?.integrityFaults || []).length
        ? `${t('可疑原因')}：${score.integrityFaults.map((x) => t(x)).join('、')}`
        : ''
      const badgeTitle = [
        score?.preflightOnly ? t('最近探针停在预检层（连不上 / TLS 超时 / Key 无效）：生成层一次没跑，不是模型本身失败') : '',
        integrityNote,
        (manualUnavailable || score?.status === 'inconclusive') ? statusTip : '',
        lastErrNote,
      ].filter(Boolean).join(' · ')
      const sampleSub = score && score.confidence !== 'high' && sampleCount > 0
        ? `<div class="sub" title="${esc(sampleTip)}">${sampleCount} ${t('样本')}</div>`
        : ''
      const probeBadgeHtml = `<span class="badge ${preflightOnlyNow ? 'warn' : status.cls}"${badgeTitle ? ` title="${esc(badgeTitle)}"` : ''}>${preflightOnlyNow ? esc(t('没打到生成层')) : status.label}</span>`
      const siblingInline = siblingBadge ? ` ${siblingBadge}` : ''
      // 互斥：探针新鲜时只画探针状态（不再并排渠道徽章）；探针不新鲜时只画渠道状态
      // （自己没渠道记录、但同组主模型报错时画「可能不可用」渠道提示，不再叠探针的「评分过期」）
      const channelOnlyHtml = channelAsPrimary
        ? `${channelBadge}${siblingInline}`
        : siblingBadge
          ? siblingInline
          : ''
      const statusCell = manualUnavailable
        ? `<span class="badge danger" title="${esc(badgeTitle)}">${esc(t(status.label))}</span>${siblingInline}${sampleSub}`
        : probeFresh
          ? cool
            ? `<span class="badge warn">${esc(blockedLabel(cool, { pending: !score.blocked }))}</span>${sampleSub}`
            : `${probeBadgeHtml}${sampleSub}`
          : channelOnlyHtml
            ? `${channelOnlyHtml}${sampleSub}`
            : cool
              ? `<span class="badge warn">${esc(blockedLabel(cool, { pending: !score.blocked }))}</span>${sampleSub}`
              : `${probeBadgeHtml}${sampleSub}`
      return `
        <tr data-offer="${esc(offer.id)}" ${hasDetail ? 'data-act="toggle-detail" tabindex="0" style="cursor:pointer"' : ''}>
          <td class="mono"><span class="probe-model" title="${esc(offer.upstreamName)}"><span class="probe-name">${esc(offer.upstreamName)}${hasDetail ? ' <span style="color:var(--faint);font-size:10px">▾</span>' : ''}</span><span class="probe-site-group">${siteModeActive ? '' : `<span class="probe-site-line">${esc(providerName(offer.providerId))}</span>`}${offer.group ? groupChipHtml(offer.providerId, offer.group) : `<span class="probe-no-group">${esc(t('默认分组'))}</span>`}</span></span></td>
          <td>${statusCell}</td>
          <td class="num" title="${esc(probeMetrics.availability.note || '')}">${pctCell(probeMetrics.availability.value)}${
            probeMetrics.availability.sourceLabel
              ? `<div class="sub">${esc(probeMetrics.availability.sourceLabel)}</div>`
              : ''
          }</td>
          <td class="num">${probeMetrics.probeFresh ? pctCell(score?.fingerprintRate) : '—'}</td>
          <td class="num">${probeMetrics.probeFresh ? pctCell(score?.truncationRate) : '—'}</td>
          <td class="num">${probeMetrics.probeFresh ? pctCell(score?.billingRate) : '—'}</td>
          <td class="num" title="${esc(probeMetrics.ttft.note || '')}">${
            probeMetrics.ttft.value === null ? '—' : `${Math.round(probeMetrics.ttft.value)}ms`
          }${
            probeMetrics.ttft.sourceLabel
              ? `<div class="sub">${esc(probeMetrics.ttft.sourceLabel)}</div>`
              : ''
          }</td>
          <td style="color:var(--faint)" title="${esc(probeMetrics.evidenceNote || '')}">${relTime(probeMetrics.evidenceTime)}</td>
          <td class="num">${probeActionHtml(offer.id)}</td>
        </tr>
        <tr class="detail-row" data-detail-for="${esc(offer.id)}" ${new URLSearchParams(location.search).has('expand') ? '' : 'hidden'}>
          <td colspan="9">${probeDetailHtml(score)}</td>
        </tr>`
    }).join('')

    const panelKey = `probe:${siteModeActive ? 'site' : 'model'}:${group.key}`
    const isCollapsed = collapsedPanels.has(panelKey)

    return `
      <div class="table-wrap">
        <div class="group-head">
          <button class="ghost tiny" data-act="toggle-panel" data-panel="${esc(panelKey)}">${isCollapsed ? '▸' : '▾'}</button>
          <span class="model">${esc(group.title)}</span>
          <span class="count">${esc(group.sub)}</span>
        </div>
        ${isCollapsed ? '' : `
        <table class="probe-table">
          ${PROBE_COLS}
          <thead><tr>
            <th>${esc(siteModeActive ? t('模型 / 分组') : t('站点 / 模型'))}</th><th>状态</th>
            <th class="num">可用率</th><th class="num">指纹</th>
            <th class="num">截断</th><th class="num">计费</th>
            <th class="num">TTFT</th><th title="${esc(t('最近一次有效证据（探针或真实调用）'))}">${t('最近证据')}</th><th></th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>`}
      </div>`
  }).join('')

  view.innerHTML = `${intro}
    ${blocks}`
  // 重绘会把行内进度块冲掉：按当前 probeProgress 再刷上（探测进行中时 15 秒轮询会走到这儿）
  paintProbeProgress()
}

// --------------------------------------------------------------- 探测进度（逐模型）
//
// 探测一轮可能几十秒到几分钟（每个模型 2~4 个真实请求、站点限流时更久）。
// 之前上面只有一条总进度条，看不出是哪几个模型在跑、各自到了哪一步——
// 现在改成**每个被探测的模型行末尾各自显示小进度**：排队 → 连接站点/检查 Key →
// 发请求 → 完成（✗ 失败）。SSE 每帧带 offerId，按行更新，不整表重绘。
let probeProgress = null // { offers: { [offerId]: { stage, message, ok, jobId, step, steps } } }
const probeProgressTimers = new Set()

/** 各阶段在行内小进度条上的位置（百分比只是示意进度，不保证时长等分） */
const PROBE_ROW_STAGE = {
  start: { pct: 8 },
  preflight: { pct: 35 },
  requests: { pct: 40 },
}

/** 某一行的探测进度块（没有在探这一行就返回空串）。 */
function probeRowProgressHtml(offerId) {
  const p = probeProgress && probeProgress.offers ? probeProgress.offers[offerId] : null
  if (!p) return `<button class="ghost probe-action-btn" data-act="probe" title="${esc(t('单条探测走全量：发 4 个请求（指纹 + 计费、截断、缓存×2），要的就是完整证据'))}">${esc(t('探测'))}</button>`
  const done = p.stage === 'done'
  const failed = done && p.ok === false
  const spec = PROBE_ROW_STAGE[p.stage] || { pct: 15 }
  const pct = done
    ? 100
    : p.stage === 'requests' && p.step && p.steps
      ? Math.min(95, Math.max(spec.pct, Math.round(spec.pct + ((p.step - 1) / p.steps) * 55)))
      : spec.pct
  const stageText = String(p.message || '').trim()
  const runningText = stageText || (p.stage === 'start'
    ? t('开始探测')
    : p.stage === 'preflight'
      ? t('连接站点 / 检查 Key')
      : p.stage === 'requests'
        ? t('发送探测请求')
        : t('探测中'))
  const text = done ? (failed ? '探测失败' : '探测完成') : runningText
  const cls = done ? (failed ? 'bad' : 'ok') : 'running'
  // 进度就长在原来的探测按钮位置；文字实时显示当前阶段（见 p.message），悬停看完整原文。
  const tip = stageText || text
  return `<button class="probe-action-btn probe-row-prog ${cls}" data-act="probe" disabled title="${esc(tip)}"><span class="probe-row-prog-bar"><i style="width:${pct}%"></i></span><span class="probe-row-prog-text">${done ? (failed ? '✗ ' : '✓ ') : ''}${esc(t(text))}</span></button>`
}

/** 整行探测操作区：空闲是「探测」按钮，进行中/刚结束时原位变进度条。 */
function probeActionHtml(offerId) {
  return `<span class="probe-action-cell" data-probe-action="${esc(offerId)}">${probeRowProgressHtml(offerId)}</span>`
}

/** 逐行刷新操作区（不重建整张表，保留展开行与滚动位置）。 */
function paintProbeProgress() {
  const view = $('#view-probes')
  if (!view || activeTab !== 'probes') return
  for (const cell of view.querySelectorAll('[data-probe-action]')) {
    const html = probeRowProgressHtml(cell.dataset.probeAction)
    if (cell.innerHTML !== html) cell.innerHTML = html
  }
}

/** 接 SSE 流；服务端推 close 后显式关掉，任务出最终结果时 resolve。 */
function watchProbeJob(jobId, { onDone } = {}) {
  return new Promise((resolve) => {
    const source = new EventSource(`/api/probes/stream/${encodeURIComponent(jobId)}`)
    let settled = false
    const finish = (result) => {
      if (settled) return
      settled = true
      try { source.close() } catch { /* 已关闭 */ }
      resolve(result)
    }
    const handle = (event) => {
      if (settled) return
      let data = {}
      try { data = JSON.parse(event.data || '{}') } catch { return }
      const type = data.type || event.type
      if (type === 'stage') {
        const offers = { ...((probeProgress && probeProgress.offers) || {}) }
        if (data.offerId) {
          offers[data.offerId] = {
            stage: data.stage || 'start',
            message: data.message || '',
            ok: data.ok,
            jobId,
            step: data.step,
            steps: data.steps,
          }
        }
        probeProgress = {
          ...(probeProgress || { total: 0, done: 0, finished: null }),
          total: data.total || (probeProgress && probeProgress.total) || 0,
          offers,
        }
        paintProbeProgress()
      } else if (type === 'done') {
        const results = Array.isArray(data.results) ? data.results : []
        const okCount = results.filter((r) => r && r.ok).length
        probeProgress = {
          ...(probeProgress || { total: 0, offers: {} }),
          done: data.total || results.length,
          finished: { ...data, okCount },
        }
        paintProbeProgress()
        if (typeof onDone === 'function') {
          try { onDone(data) } catch { /* 结果处理失败不阻塞收尾 */ }
        }
        finish(data)
      } else if (type === 'close') {
        finish(null)
      }
    }
    // 服务端每帧同时写「具名事件」和「无名 data」两份：只监听具名事件，
    // 否则同一帧会进两次（done 计数翻倍、结果处理跑两遍）。
    for (const type of ['start', 'stage', 'done', 'close']) {
      source.addEventListener(type, handle)
    }
    source.onerror = () => {
      // 网络抖动时 EventSource 自己会重连；这里不提前判失败
    }
  })
}

/** 一个任务收尾后只清掉它自己的行，其他并发探测（单条/批量）的进度继续保留。 */
function scheduleProbeProgressClear(jobId, offerIds = []) {
  const timer = setTimeout(() => {
    probeProgressTimers.delete(timer)
    if (!probeProgress) return
    const offers = { ...probeProgress.offers }
    let changed = false
    for (const [offerId, entry] of Object.entries(offers)) {
      const mine = jobId ? entry?.jobId === jobId : (!entry?.jobId && offerIds.includes(offerId))
      if (mine) {
        delete offers[offerId]
        changed = true
      }
    }
    if (changed) probeProgress = { ...probeProgress, offers }
    if (activeTab === 'probes') paintProbeProgress()
  }, 3000)
  probeProgressTimers.add(timer)
}

/** 统一的手动探测入口：单条和批量都走异步 job + 每行各自的进度。 */
async function runProbeJob(payload, { label, button, lite } = {}) {
  // 不重置整个 offers：多个模型可以同时各探各的，后点的任务不能把前一个的进度抹掉
  probeProgress = probeProgress
    ? { ...probeProgress, finished: null }
    : { total: 0, done: 0, offers: {}, finished: null }
  paintProbeProgress()
  if (button) {
    button.disabled = true
    button.classList.add('is-busy')
  }
  const targetOfferIds = payload.offerId
    ? [payload.offerId]
    : Array.isArray(payload.offerIds)
      ? payload.offerIds.filter(Boolean)
      : []
  let started = null
  try {
    started = await api('POST', '/api/probes/run', { ...payload, asyncJob: true })
    // 先给本次目标挂上「开始探测」，同一行再次探测时立刻覆盖旧的完成态
    const offers = { ...((probeProgress && probeProgress.offers) || {}) }
    for (const offerId of targetOfferIds) {
      offers[offerId] = { stage: 'start', message: '开始探测', jobId: started.jobId }
    }
    probeProgress = { ...(probeProgress || { total: 0, done: 0, finished: null }), offers }
    paintProbeProgress()
    const done = await watchProbeJob(started.jobId, {
      onDone: (result) => {
        if (result && result.ok && result.state) state = result.state
      },
    })
    if (done && done.ok) {
      const results = done.results || []
      const okCount = results.filter((r) => r && r.ok).length
      toast(`${label}${t('完成 {n} 个，成功 {m} 个', { n: results.length, m: okCount })}`)
      render()
      void refreshProbeSpendNow()
    } else if (done && done.error) {
      toast(done.error, true)
    } else if (!done && probeProgress && !(probeProgress.finished && probeProgress.finished.error)) {
      // 连接被服务端关掉但没收到 done：别让人对着行上的「探测中…」发呆
      probeProgress = { ...(probeProgress || { offers: {} }), finished: { error: '探测连接中断，请重新发起探测' } }
      toast('探测连接中断，请重新发起探测', true)
    }
    return done
  } catch (error) {
    probeProgress = { ...(probeProgress || { offers: {} }), finished: { error: (error && error.message) || String(error) } }
    paintProbeProgress()
    toast((error && error.message) || String(error), true)
    return null
  } finally {
    if (button) {
      button.disabled = false
      button.classList.remove('is-busy')
    }
    // 留 3 秒让人看清本次任务的 ✓/✗，然后只清掉本次任务的行，其他任务继续跑
    scheduleProbeProgressClear(started?.jobId || null, targetOfferIds)
  }
}

// --------------------------------------------------------------- 探针花费

/**
 * 探针花费统计。
 *
 * 数据来源是 core/probe/probe-spend.js —— 只统计**探针自己发的请求**花了多少钱，
 * 不看站点账单（那是全站口径，会把同时段的真实流量也算进来）。
 *
 * 刷新节奏：半小时一次。不用 15 秒的状态轮询去带这个数，否则就变成实时了。
 */
const PROBE_SPEND_REFRESH_MS = 30 * 60 * 1000
let probeSpend = null
let probeSpendAttemptAt = 0
let probeSpendLoading = null
let probeSpendTimer = null

async function loadProbeSpend({ force = false } = {}) {
  // 没到半小时就用缓存；失败也记时间，避免轮询把坏接口打成每秒一击
  if (!force && probeSpendAttemptAt && Date.now() - probeSpendAttemptAt < PROBE_SPEND_REFRESH_MS) return probeSpend
  if (probeSpendLoading) return probeSpendLoading
  probeSpendAttemptAt = Date.now()
  probeSpendLoading = (async () => {
    try {
      const res = await api('GET', '/api/probes/spend')
      probeSpend = res.probeSpend || null
    } catch {
      // 读不到就先不显示，探针页其余部分照常能用；1 分钟后再试，
      // 不把失败也锁半小时（否则接口修好了卡片还停在「读取中…」）
      probeSpendAttemptAt = Date.now() - PROBE_SPEND_REFRESH_MS + 60000
    } finally {
      probeSpendLoading = null
    }
    return probeSpend
  })()
  return probeSpendLoading
}

/** 首次取到数据后重绘一次；再挂一个半小时的定时器保持新鲜。 */
async function ensureProbeSpend() {
  if (!probeSpend) {
    const data = await loadProbeSpend()
    if (data && activeTab === 'probes') {
      renderProbes()
      translateDom($('#view-probes') || document.body)
    }
  }
  if (!probeSpendTimer) {
    probeSpendTimer = setInterval(async () => {
      if (document.visibilityState === 'hidden' || activeTab !== 'probes') return
      await loadProbeSpend({ force: true })
      if (activeTab === 'probes') {
        renderProbes()
        translateDom($('#view-probes') || document.body)
      }
    }, PROBE_SPEND_REFRESH_MS)
  }
}

/**
 * 钱很小（一针探针通常不到一分钱），通用 money() 会把 0.0004 显示成 0.000。
 * 这里按量级选小数位，小到看不见就给个下限，不假装是 0。
 */
function probeMoneyText(cny) {
  const v = dispPrice(cny)
  if (v === null || !Number.isFinite(v)) return '—'
  if (v === 0) return `${priceSym()}0`
  if (v < 0.0001) return `${priceSym()}<0.0001`
  if (v < 0.01) return `${priceSym()}${v.toFixed(4)}`
  if (v < 1) return `${priceSym()}${v.toFixed(3)}`
  return `${priceSym()}${v.toFixed(2)}`
}

function dayClockOf(ms) {
  const d = new Date(ms)
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 最近 24 小时的半小时柱（48 个），一眼看出「什么时候在烧钱」。 */
function probeSpendBarsHtml(buckets = []) {
  const bucketMs = probeSpend?.bucketMs || 1800000
  const count = 48
  const current = Math.floor(Date.now() / bucketMs) * bucketMs
  const byAt = new Map(buckets.map((b) => [b.at, b]))
  const cells = []
  let max = 0
  for (let i = count - 1; i >= 0; i -= 1) {
    const at = current - i * bucketMs
    const bucket = byAt.get(at)
    // 柱子跟总额同口径：都看钱包里真少掉的钱（站点单价折算后）
    const value = Number(bucket?.paidCny ?? bucket?.cny ?? 0) || 0
    if (value > max) max = value
    cells.push({ at, value })
  }
  // 高度直接给像素：药水条是 flex item，百分比高度在 flex 容器里会被算成 0
  // （实测 48 根柱子全是 0px，整排看不见）——所以在这里换算成 px
  const MAX_H = 22
  return `<div class="ps-bars" role="img">${cells
    .map(({ at, value }) => {
      const h = max > 0 && value > 0 ? Math.max(3, Math.round((value / max) * MAX_H)) : 3
      const cls = value > 0 ? 'ps-bar' : 'ps-bar is-empty'
      const title = `${dayClockOf(at)} · ${value > 0 ? probeMoneyText(value) : t('无花费')}`
      return `<span class="${cls}" style="height:${h}px" title="${esc(title)}"></span>`
    })
    .join('')}</div>`
}

/**
 * 探针花费：中等大小的圆角卡，放在「主动探测」卡右下角那块空地。
 *
 * 只显示一件事：**探针花了多少钱**。不做「模型消费 / 实际消费」双口径——
 * 作者的原话是「我不懂模型消费、实际消费是啥意思，我只想看我探针真花了多少钱」。
 * 所以取的是实际扣钱的那个数（按站点单价折算后的 paidCny），下面按站点列金额。
 */
function probeSpendCardHtml() {
  if (!probeSpend) {
    return `<div class="ps-card"><div class="ps-card-head"><span class="ps-card-title">探针花费</span></div><div class="ps-card-meta">读取中…</div></div>`
  }
  const total = probeSpend.total || {}
  const sites = probeSpend.byProvider || []
  // 钱包里真少掉的钱；站点没填单价时后端让 paidCny = cny
  const money = Number.isFinite(Number(total.paidCny)) ? Number(total.paidCny) : Number(total.cny) || 0
  const since = probeSpend.since ? dayClockOf(new Date(probeSpend.since).getTime()) : null

  // 每个探过的站都列一行（按花得多到少），鼠标悬停能看这个站探了几次、最近一次什么时候。
  // 行是横向流式排的（见 .ps-rows），1600 宽下 5 个站一行、540px 卡最多容两行。
  // 站再多也不让卡往上长：超过 PS_MAX_SITES 个时，前 PS_MAX_SITES-1 个照列，
  // 剩下的合成一格「另 N 个站 ¥合计」，悬停列出全部明细——钱最少的那批本来也看不见
  const PS_MAX_SITES = 8
  const siteRowOf = (row) => {
    const tip = [
      t('{n} 次探测 · {m} 个请求', { n: row.probes || 0, m: row.requests || 0 }),
      row.lastAt ? `${t('最近一次')}：${relTime(row.lastAt)}` : null,
    ]
      .filter(Boolean)
      .join(' · ')
    return `<div class="ps-row" title="${esc(tip)}">
      <span class="ps-row-name">${esc(row.name)}</span>
      <b class="ps-row-money">${probeMoneyText(row.paidCny)}</b>
    </div>`
  }
  const hiddenSites = sites.length > PS_MAX_SITES ? sites.slice(PS_MAX_SITES - 1) : []
  const hiddenMoney = hiddenSites.reduce((sum, row) => sum + (Number(row.paidCny) || 0), 0)
  const hiddenTip = hiddenSites.map((row) => `${row.name} ${probeMoneyText(row.paidCny)}`).join(' · ')
  const siteRows = sites.length
    ? sites.slice(0, PS_MAX_SITES - 1).map(siteRowOf).join('') +
      (hiddenSites.length
        ? `<div class="ps-row" title="${esc(hiddenTip)}">
      <span class="ps-row-name dim">${esc(t('另 {n} 个站', { n: hiddenSites.length }))}</span>
      <b class="ps-row-money">${probeMoneyText(hiddenMoney)}</b>
    </div>`
        : '')
    : `<div class="ps-row"><span class="ps-row-name dim">${t('还没有探针花费')}</span></div>`

  // 一条探测记录都没有时趋势条整排是空的灰点，白白撑高卡片、把左边筛选行
  // 和上面标题隔出一条大空隙——没花过钱就不画趋势条，卡压到最矮
  const hasSpend = (total.probes || 0) > 0 || money > 0 || sites.length > 0

  return `
    <div class="ps-card">
      <div class="ps-card-head">
        <span class="ps-card-title">探针花费</span>
        <button class="icon-btn ps-card-trash" data-act="probe-spend-clear" title="${esc(t('清除探针花费统计'))}">${icon('trash')}</button>
      </div>
      <div class="ps-total">${probeMoneyText(money)}</div>
      <div class="ps-card-meta">
        ${since ? `${esc(t('统计自 {since} 起', { since }))} · ` : ''}${esc(t('共 {n} 次探测', { n: total.probes || 0 }))}
      </div>
      ${hasSpend ? probeSpendBarsHtml(probeSpend.buckets || []) : ''}
      <div class="ps-rows">${siteRows}</div>
      ${total.unpriced > 0 ? `<div class="ps-card-meta ps-unpriced">${esc(t('有 {n} 次探测算不出金额', { n: total.unpriced }))}</div>` : ''}
    </div>`
}

/** 刚跑完探针：钱马上变了，不能等半小时，强制刷一次。 */
async function refreshProbeSpendNow() {
  await loadProbeSpend({ force: true })
  if (activeTab === 'probes') {
    renderProbes()
    translateDom($('#view-probes') || document.body)
  }
}

// --------------------------------------------------------------- 网关视图

function formatTokens(value) {
  const n = Number(value) || 0
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(n)
}

let lastCreatedGatewayKey = null

// ---------------------------------------------------------------- 最近请求（参考版式）
// 数据走 /api/usage/detail（逐条账本，字段最全：输入/输出/缓存、首字/总耗时/吐字、
// 换站过程、协议与流式）。账本没数据时服务端自动退回决策日志，window.source 标明来源。
// 只在网关页可见时拉一次（点「刷新」可强制重拉）；自动轮询仍走轻量 state.routing，
// 不给每次 15 秒轮询都加一个明细请求。
let gwLog = { data: null, loading: false, loadedOnce: false, error: null, seq: 0 }
/** 网关最近请求的筛选条件（照中转站用量页：站点 / Key / 模型 / 分组 / 类型 / 类别 / 计费） */
const gwFilters = { provider: '', key: '', model: '', group: '', type: '', kind: '', billing: '' }

async function loadGatewayLog({ force = false } = {}) {
  if (gwLog.loading) return
  if (!force && gwLog.loadedOnce) return
  const view = $('#view-gateway')
  if (!view || view.hidden) return
  const seq = ++gwLog.seq
  gwLog.loading = true
  renderGateway()
  try {
    const res = await api('GET', '/api/usage/detail?days=7&limit=500')
    if (seq !== gwLog.seq) return
    gwLog.data = res
    gwLog.error = null
    gwLog.loadedOnce = true
  } catch (error) {
    if (seq !== gwLog.seq) return
    gwLog.error = error.message
    gwLog.loadedOnce = true
  } finally {
    if (seq === gwLog.seq) {
      gwLog.loading = false
      renderGateway()
    }
  }
}

/** 智能决策页导出：把当前全部模型块的候选摊成 CSV（无服务端端点，前端拼）。
 * 数字用原值不格式化，表格软件里才能继续算。 */
function exportDecisionCsv() {
  const rows = []
  for (const decision of state.decisions || []) {
    for (const [index, c] of (decision.candidates || []).entries()) {
      rows.push([
        decision.display || decision.modelKey,
        index + 1,
        c.providerName || '',
        c.group || '',
        c.upstreamName || '',
        c.price ?? '',
        c.inCnyPerMtok ?? '',
        c.outCnyPerMtok ?? '',
        c.quality ?? '',
        c.samples ?? '',
        c.effective ?? '',
        c.ttftMs ?? '',
        c.realTtftMs ?? '',
        c.realMsPerToken ? Math.round((1000 / c.realMsPerToken) * 10) / 10 : '',
        c.routeScore ?? '',
        c.scoreExplain || '',
        c.status || '',
        c.statusReason || '',
      ])
    }
  }
  if (!rows.length) {
    toast('没有可导出的决策', true)
    return
  }
  downloadCsv(
    `智能决策-${fileStamp()}.csv`,
    [
      '模型',
      '名次',
      '站点',
      '分组',
      '站上写法',
      '综合价(元/百万token)',
      '输入(元/百万token)',
      '输出(元/百万token)',
      '质量',
      '样本',
      '有效成本(元/百万token)',
      '探针首字ms',
      '真实首字ms',
      '吐字tok/s',
      '排序分',
      '依据',
      '状态',
      '原因',
    ],
    rows,
  )
  toast(t('已导出 {n} 条候选', { n: rows.length }))
}

function renderGateway() {
  const view = $('#view-gateway')
  const gateway = state.gateway
  if (!Array.isArray(gateway?.keys)) {
    view.innerHTML = `<div class="empty"><h3>网关未初始化</h3><p>重启 daemon 会自动初始化。</p></div>`
    return
  }

  const baseUrl = `${location.origin}/v1`
  const routing = state.routing || []
  const okCount = routing.filter((r) => r.outcome === 'ok').length
  const healthyModels = Object.values(state.scores || {}).filter((s) => s.routable).length
  const usage = state.usage || { totals: {}, byKey: {}, byModel: {} }
  const byKey = usage.byKey || {}

  const createdBanner = !lastCreatedGatewayKey ? '' : `
    <div class="card" style="border-color:var(--accent-mid);background:var(--accent-soft)">
      <div style="font-weight:500;margin-bottom:8px">Key「${esc(lastCreatedGatewayKey.name)}」已创建，现在复制保存</div>
      <div class="keyrow" style="border:none;padding:0">
        <span class="mono grow">${esc(lastCreatedGatewayKey.key)}</span>
        <button data-act="copy-new-gwkey">复制</button>
        <button class="ghost" data-act="dismiss-new-gwkey">关闭</button>
      </div>
      <div class="hint">关闭后列表里只显示尾号，仍可通过「复制」取回。</div>
    </div>`

  // 局域网访问：默认关。开关放在「网关入口」卡右下角；关闭时下面不再占一整张卡
  const lan = state.lan || {}
  const lanToken = String(lan.token || '')
  const lanUrl = lan.url || (lan.address ? `http://${lan.address}:${location.port || 4319}/` : null)
  const lanLink = lan.enabled && lanToken && lanUrl ? `${lanUrl}?token=${encodeURIComponent(lanToken)}` : null

  const entryCard = `
    <div class="card">
      <div class="card-head">
        <div>
          <h3>网关入口</h3>
          <div class="meta">客户端填这个地址和任意一把 Key，就能访问全部站点</div>
        </div>
        <div class="card-actions">
          <button data-act="toggle-gateway">${gateway.enabled ? '关闭网关' : '开启网关'}</button>
        </div>
      </div>
      <div class="keyrow">
        <span style="width:52px;color:var(--muted)">地址</span>
        <span class="mono grow">${esc(baseUrl)}</span>
        <button class="ghost" data-act="copy-base">复制</button>
      </div>
      <div class="badges">
        <span class="badge ${gateway.enabled ? 'ok' : 'warn'}">${gateway.enabled ? '运行中' : '已关闭'}</span>
        <span class="badge">${gateway.keys.length} 把 Key</span>
        <span class="badge">${healthyModels} 条供给可路由</span>
        ${
          routing.length
            ? `<span class="badge ${okCount === routing.length ? 'ok' : 'warn'}" title="${t('最近经过网关的请求里，正常返回的单数（客户端自己断开的不算失败）')}">${t('近期')} ${okCount}/${routing.length} ${t('成功')}</span>`
            : ''
        }
        <button data-act="toggle-lan" style="margin-left:auto" class="${lan.enabled ? '' : 'primary'}"
          title="${esc(t('仅局域网内使用；公网部署请务必关闭。同一局域网里的设备可以打开这个面板，只靠令牌守门。'))}">${lan.enabled ? t('关闭局域网访问') : t('开启局域网访问')}</button>
      </div>
    </div>`

  // 局域网访问：默认关。开关在「网关入口」卡右下角；关闭时下面不占一张卡。
  // 面板没有账号体系，打开后靠一把令牌守门（令牌说明在下面这张卡的 title / 提示里）。
  const lanCard = !lan.enabled
    ? ''
    : `
    <div class="card">
      <div class="card-head">
        <div>
          <h3>${t('局域网访问')}</h3>
          <div class="meta">${t('同一局域网内的设备可以用下面的地址打开面板')}</div>
        </div>
      </div>
      ${!lan.open
        ? `<p class="hint">${esc(lan.error || t('监听器没起来：可能需要指定网卡（--lan 192.168.x.x）'))}</p>`
        : `
      <div class="keyrow">
        <span style="width:52px;color:var(--muted)">${t('地址')}</span>
        <span class="mono grow">${esc(lanUrl || '')}</span>
        <button class="ghost" data-act="copy-lan-link">${t('复制带令牌的链接')}</button>
      </div>
      <div class="keyrow">
        <span style="width:52px;color:var(--muted)">${t('令牌')}</span>
        <span class="mono grow">mapi-lan-••••${esc(lanToken.slice(-4))}</span>
        <button class="ghost" data-act="copy-lan-token">${t('复制令牌')}</button>
        <button class="ghost danger" data-act="rotate-lan-token">${t('重置')}</button>
      </div>
      <p class="hint">${t('在别的设备上打开那条「带令牌的链接」就进去了，令牌会存成 7 天 cookie；重置后旧链接立刻失效。')}</p>`}
    </div>`

  const keyRows = gateway.keys.map((record) => {
    const used = byKey[record.id] || {}
    const total = (used.input || 0) + (used.output || 0)
    // 参考版式：名称为主行、Key 掩码为次行；用量列带月限额进度条。
    // 口径沿用旧表并在表头写明：分子是近 30 天用量，分母是「月限额」——
    // 两个口径不同就不装作相同，超过 100% 时进度条变红
    const limit = record.monthlyTokenLimit || 0
    const pctUsed = limit > 0 ? Math.min(100, Math.round((total / limit) * 100)) : 0
    const access = record.modelAccess
    const accessCount = gatewayAccessModelIds(access || {}, state.gateway.modelOptions?.sites || []).size
    const mode = gatewayKeyModeOf(record)
    const manualActive = gatewayKeyManualActiveOf(record) && accessCount > 0
    return `
      <tr data-gwkey="${esc(record.id)}">
        <td>
          <span class="cell-main">${esc(record.name)}</span>
          <div class="cell-subline mono">sk-mapi-••••${esc(String(record.key).slice(-4))}</div>
        </td>
        <td class="num">
          <span class="num">${formatTokens(total)}</span>
          <div class="cell-subline">${limit ? t('月限额 {n}', { n: formatTokens(limit) }) : t('不限')}</div>
          ${limit ? `<div class="qbar${pctUsed >= 100 ? ' over' : ''}" title="${t('近 30 天用量 ÷ 月限额')}"><i style="width:${pctUsed}%"></i></div>` : ''}
        </td>
        <td>
          <button class="ghost" data-act="toggle-gwkey" style="padding:0">
            <span class="badge ${record.enabled ? 'ok' : ''}">${record.enabled ? '启用' : '停用'}</span>
          </button>
        </td>
        <td class="num">
          <div class="gw-key-mode-picker">
            <button class="gw-key-mode manual${manualActive ? ' active' : ''}${(mode === 'smart' || mode === 'optionalSmart') ? ' ghost-active' : ''}"
              data-act="gwkey-manual-mode" title="${esc(t('自己勾选站点、分组和模型；只有这里选中的才会输出'))}">${t('选择模型')}${manualActive ? ` <span>${accessCount}</span>` : ''}</button>
            <button class="gw-key-mode smart${mode === 'smart' ? ' active' : ''}${manualActive ? ' ghost-active' : ''}"
              data-act="gwkey-smart-mode" title="${esc(t('按智能决策选模型；同一模型换站时，客户端重新拉取模型列表后会看到新的站点名'))}">${t('智能决策')}</button>
            <button class="gw-key-mode optional${mode === 'optionalSmart' ? ' active' : ''}${accessCount > 0 && mode === 'optionalSmart' ? ' has-count' : ''}"
              data-act="gwkey-optional-smart-mode" title="${esc(t('在智能决策放出的模型里只选一部分；不勾就是智能决策全量，选中模型内部的排序和切站与智能决策一致'))}">${t('可选智能')}${mode === 'optionalSmart' && accessCount > 0 ? ` <span>${accessCount}</span>` : ''}</button>
          </div>
          <button class="ghost" data-act="edit-gwkey-models" title="${esc(t('设置此 Key 输出的模型'))}">${icon('filter')}${manualActive || mode === 'optionalSmart' ? t('编辑所选') : t('选择')}</button>
          <button class="ghost" data-act="copy-gwkey">复制</button>
          <button class="ghost danger" data-act="del-gwkey">删除</button>
        </td>
      </tr>`
  }).join('')

  const keyBlock = `
    <h3 class="section-title">API Keys</h3>
    <div class="table-wrap">
      <form class="inline-form" data-form="add-gwkey"
        style="margin:0;padding:10px 12px;border:0;border-bottom:1px solid var(--divider);border-radius:0;background:var(--surface-2)">
        <input name="name" placeholder="Key 名称，如 Cherry Studio" required style="max-width:300px" />
        <input name="monthlyTokenLimit" type="number" min="0" placeholder="月 token 限额（可空）" style="width:180px" />
        <button type="submit" class="primary">新建 Key</button>
      </form>
      <table>
        <thead><tr>
          <th>Key</th>
          <th class="num" title="${t('分子是近 30 天 token 用量；进度条拿它除以月限额，两个口径不同，仅供参考')}">${t('近 30 天用量 / 月限额')}</th>
          <th>${t('状态')}</th><th></th>
        </tr></thead>
        <tbody>${keyRows}</tbody>
      </table>
    </div>`

  // ---- 最近请求：参考调用日志页的富行版式 ----
  // 主行身份（Key/模型/站点），次行细节（上游模型、换站过程）；TOKEN 与延迟两列
  // 纵向堆叠「小标签 + 值」。数据来自 /api/usage/detail（loadGatewayLog 拉一次）。
  const gwAll = gwLog.data?.requests || []
  const gwWin = gwLog.data?.window || {}
  const gwFilter = (filters.gwlog || '').trim().toLowerCase()
  const kindOf = (r) => (r.outcome === 'ok' ? 'ok' : r.outcome === 'client-aborted' ? 'client-aborted' : r.outcome === 'stream-broken' ? 'stream-broken' : 'failed')
  const gwRows = gwAll.filter((r) => {
    if (gwFilter) {
      const groupLabel = r.group ? groupDisplay(r.providerId, r.group) : ''
      const hay = [r.model, r.keyName, r.providerName, r.group, groupLabel, r.upstreamModel]
        .filter(Boolean)
        .some((s) => String(s).toLowerCase().includes(gwFilter))
      if (!hay) return false
    }
    if (gwFilters.provider && r.providerId !== gwFilters.provider) return false
    if (gwFilters.key && r.keyId !== gwFilters.key) return false
    if (gwFilters.model && r.model !== gwFilters.model) return false
    if (gwFilters.group && (r.group || '') !== gwFilters.group) return false
    if (gwFilters.type === 'stream' && r.stream !== true) return false
    if (gwFilters.type === 'non' && r.stream !== false) return false
    if (gwFilters.kind && kindOf(r) !== gwFilters.kind) return false
    if (gwFilters.billing && r.billingMode !== gwFilters.billing) return false
    return true
  })
  const gwOkShown = gwRows.filter((r) => r.outcome === 'ok').length
  const sourceNote =
    gwWin.source === 'log'
      ? t('逐条账本没数据，明细退回决策日志（最近 500 单）')
      : gwWin.capped
        ? t('近 7 天共 {n} 单，只展示最新 {m} 单', { n: gwWin.available, m: gwWin.shown })
        : ''
  // 下拉选项都从当前这批复请求里取：筛出「0 条」说明真的没有，不拿全库列表骗人
  const optionPairs = (pairs) => {
    const seen = new Map()
    for (const [value, label] of pairs) {
      if (value && !seen.has(value)) seen.set(value, label || value)
    }
    return [...seen.entries()]
  }
  const gwSelect = (field, label, options) => `
    <label class="gwf-field">
      <span>${label}</span>
      <select data-gwfilter="${field}">
        <option value="">${t('请选择')}</option>
        ${options.map(([value, text]) => `<option value="${esc(value)}" ${gwFilters[field] === value ? 'selected' : ''}>${esc(text)}</option>`).join('')}
      </select>
    </label>`
  const gwfBar = `
    <div class="card gwf-card">
      <div class="gwf-grid">
        ${gwSelect('provider', t('站点'), optionPairs(gwAll.map((r) => [r.providerId, r.providerName])))}
        ${gwSelect('key', t('API 密钥'), optionPairs(gwAll.map((r) => [r.keyId, r.keyName])))}
        ${gwSelect('model', t('模型'), optionPairs(gwAll.map((r) => [r.model, r.model])))}
        ${gwSelect('group', t('分组'), optionPairs(gwAll.map((r) => [r.group, r.group ? groupDisplay(r.providerId, r.group) : r.group])))}
        ${gwSelect('type', t('类型'), [['stream', t('流式')], ['non', t('非流式')]])}
        ${gwSelect('kind', t('请求类别'), [['ok', t('成功')], ['failed', t('失败')], ['client-aborted', t('客户端断开')], ['stream-broken', t('断流')]])}
        ${gwSelect('billing', t('计费模式'), [['token', t('按量')], ['per_call', t('按次')]])}
        <span class="grow"></span>
        <div class="gwf-actions">
          <button class="ghost tiny with-icon" data-act="gwlog-refresh" title="${t('重新载入最近请求（含明细字段）')}">${icon('refresh')}${t('刷新')}</button>
          <button class="ghost tiny" data-act="gwlog-filter-reset">${t('重置')}</button>
          ${colMenuHtml('gwlog', GWLOG_COLS)}
          <button class="ghost tiny with-icon" data-act="gwlog-export" title="${esc(t('导出路由历史全字段（最近 500 单），CSV 可用 Excel 打开'))}">${icon('download')}${t('导出 CSV')}</button>
        </div>
      </div>
    </div>`
  const logRows = gwLog.error
    ? `<tr><td colspan="14" style="text-align:center;color:var(--danger);padding:24px">${esc(gwLog.error)}</td></tr>`
    : gwLog.loading && !gwRows.length
      ? `<tr><td colspan="14" style="text-align:center;color:var(--faint);padding:24px">${t('正在载入最近请求…')}</td></tr>`
      : gwRows.length === 0
        ? `<tr><td colspan="14" style="text-align:center;color:var(--faint);padding:28px">${gwFilter ? t('没有匹配的请求') : t('还没有请求经过网关')}</td></tr>`
        : gwRows
            .map((r) => {
              const ok = r.outcome === 'ok'
              const clientAborted = r.outcome === 'client-aborted'
              const failures = r.failures || []
              const failureTip = failures
                .map((f) => `${f.providerName}: ${f.error}${f.ms ? ` (${f.ms}ms)` : ''}`)
                .join('\n')
              const failureSub = failures.length
                ? `<div class="cell-subline" title="${esc(failureTip)}">${t('先试 {name}', { name: failures[0].providerName })}：${esc(String(failures[0].error || '').slice(0, 42))}${failures.length > 1 ? t('（共 {n} 站）', { n: failures.length }) : ''}</div>`
                : ''
              const streamErrSub =
                r.outcome === 'stream-broken' && r.streamError
                  ? `<div class="cell-subline" title="${esc(String(r.streamError))}">${esc(String(r.streamError).slice(0, 60))}</div>`
                  : ''
              const tokens =
                r.input === null || r.input === undefined
                  ? `<span class="badge warn">${t('无 usage')}</span>`
                  : `<div class="stack-cell">
                      <span class="stack-line"><span class="k">${t('输入')}</span><span class="v">${formatTokens(r.input)}</span></span>
                      <span class="stack-line"><span class="k">${t('输出')}</span><span class="v">${r.output === null || r.output === undefined ? '—' : formatTokens(r.output)}</span></span>
                      ${r.cached !== null && r.cached !== undefined ? `<span class="stack-line"><span class="k">${t('缓存')}</span><span class="v" title="${t('缓存读 token（命中率 {pct}）', { pct: r.cacheHitRate === null || r.cacheHitRate === undefined ? '—' : Math.round(r.cacheHitRate) + '%' })}">${formatTokens(r.cached)}</span></span>` : ''}
                    </div>`
              // 命中率单独一列：以前它藏在「缓存」那格 tooltip 里，要悬停才看得见，
              // 而这一栏正好是「这家站到底有没有真的开缓存」最直接的证据。
              // 分母口径见 core/ledger/usage.js#finalize（缓存读 ÷ 计费输入），null 就是「—」
              const cacheHit =
                r.cacheHitRate === null || r.cacheHitRate === undefined
                  ? '—'
                  : pctCell(r.cacheHitRate)
              const latency = `<div class="stack-cell">
                      <span class="stack-line"><span class="k">${t('首字')}</span><span class="v">${msText(r.ttftMs)}</span></span>
                      <span class="stack-line"><span class="k">${t('总耗时')}</span><span class="v">${msText(r.latencyMs)}</span></span>
                      <span class="stack-line"><span class="k">${t('吐字')}</span><span class="v">${r.tps === null || r.tps === undefined ? '—' : `${r.tps} tok/s`}</span></span>
                    </div>`
              return `<tr class="${ok || clientAborted ? '' : 'ud-bad'}">
        <td><span class="mono" style="font-size:12px">${fmtDateTime(r.ts)}</span></td>
        <td data-col="key"><span class="cell-main">${esc(r.keyName || '—')}</span>${r.attempts > 1 ? ` <span class="badge" title="${t('含换站在内一共试了 {n} 次', { n: r.attempts })}">×${r.attempts}</span>` : ''}</td>
        <td data-col="model"><span class="mono cell-main">${esc(r.model)}</span>${
                r.autoRoute
                  ? ` <span class="badge" title="${t('这一单是被自动路由改派的，不是客户端真的点名了这个模型')}">${t('接管')}</span>`
                  : ''
              }${
                r.upstreamModel && r.upstreamModel !== r.model
                  ? `<div class="cell-subline mono">${t('上游 {name}', { name: r.upstreamModel })}</div>`
                  : ''
              }</td>
        <td class="gwf-effort">${
                r.reasoningEffort
                  ? `<span class="badge">${esc({ high: 'High', medium: 'Medium', low: 'Low' }[String(r.reasoningEffort).toLowerCase()] || r.reasoningEffort)}</span>`
                  : '—'
              }</td>
        <td class="mono gwf-endpoint" title="${esc(r.endpoint || '')}">${esc(r.endpoint || '—')}</td>
        <td class="mono gwf-ip">${esc(r.clientIp || '—')}</td>
        <td data-col="site">${r.providerName ? `${esc(r.providerName)}${r.group ? ` ${groupChipHtml(r.providerId, r.group, { pool: r.pool })}` : ''}` : `<span class="badge danger">${t('全部失败')}</span>`}${failureSub}${streamErrSub}</td>
        <td class="gwf-type">${
                r.stream === true ? `<span class="badge">${t('流式')}</span>` : r.stream === false ? `<span class="badge">${t('非流式')}</span>` : '—'
              }${r.protocol ? ` <span class="badge" title="${t('客户端进站走的协议')}">${esc(r.protocol)}</span>` : ''}</td>
        <td class="gwf-billing">${
                r.billingMode === 'per_call' ? t('按次') : r.billingMode === 'token' ? t('按量') : '—'
              }</td>
        <td class="num" data-col="tokens">${tokens}</td>
        <td class="num gwf-cost" title="${t('按站点标价与 token 估算')}">${
                r.costCny === null || r.costCny === undefined ? '—' : priceText(r.costCny)
              }</td>
        <td class="num" data-col="cachehit">${cacheHit}</td>
        <td data-col="latency">${latency}</td>
        <td data-col="outcome">${ok ? `<span class="badge ok">${t('成功')}</span>` : clientAborted ? `<span class="badge" title="${t('客户端主动断开请求，不予处理')}">${t('客户端断开')}</span>` : `<span class="badge danger" title="${esc(r.outcome)}">${esc(OUTCOME_LABEL[r.outcome] ? t(OUTCOME_LABEL[r.outcome]) : r.outcome)}</span>`}</td>
      </tr>`
            })
            .join('')

  const logBlock = `
    <h3 class="section-title">${t('最近请求')}</h3>
    ${gwfBar}
    <div class="table-wrap ${colHideClass('gwlog')}">
      <div class="gwlog-toolbar" style="margin-bottom:10px">
        <span class="hint" style="margin:0">${t('{ok} / {total} 单成功', { ok: gwOkShown, total: gwRows.length })}${gwFilter ? t('（已筛选）') : ''}${sourceNote ? ` · ${sourceNote}` : ''}</span>
        <span class="grow"></span>
        <input id="gwlog-search" class="search" type="search" placeholder="${t('搜模型 / Key / 站点…')}" value="${esc(filters.gwlog)}" />
      </div>
      <table class="gwlog-table">
        <thead><tr>
          <th>${t('时间')}</th>
          <th data-col="key">${t('API 密钥')}</th>
          <th data-col="model">${t('模型')}</th>
          <th>${t('推理强度')}</th>
          <th>${t('端点')}</th>
          <th>${t('IP')}</th>
          <th data-col="site">${t('站点 / 分组')}</th>
          <th>${t('类型')}</th>
          <th>${t('计费')}</th>
          <th class="num" data-col="tokens">TOKEN</th>
          <th class="num">${t('费用')}</th>
          <th class="num" data-col="cachehit" title="${esc(t('缓存读 ÷（输入 + 缓存读 + 缓存写）'))}">${t('命中率')}</th>
          <th data-col="latency">${t('延迟')}</th>
          <th data-col="outcome">${t('结果')}</th>
        </tr></thead>
        <tbody>${logRows}</tbody>
      </table>
      ${gwLog.loading && gwRows.length ? `<p class="hint" style="margin:6px 0 0">${t('正在刷新…')}</p>` : ''}
    </div>`

  view.innerHTML = `${createdBanner}${entryCard}${lanCard}${keyBlock}${logBlock}`
  if (!view.hidden) void loadGatewayLog()
}

function gatewayKeyModeOf(record) {
  if (['manual', 'smart', 'optionalSmart'].includes(record?.modelAccessMode)) return record.modelAccessMode
  return record?.modelAccess?.enabled ? 'manual' : 'smart'
}
function gatewayKeyManualActiveOf(record) {
  return gatewayKeyModeOf(record) === 'manual' && Boolean(record?.modelAccess?.enabled)
}

function gatewayAccessModelIds(access, sites) {
  const selected = new Set(access.models || [])
  // 行级范围（站点 + 分组 + 模型）：计数按模型名去重，按钮上显示「N 个模型」
  for (const scope of Array.isArray(access.scopes) ? access.scopes : []) {
    if (scope?.model) selected.add(scope.model)
  }
  const providers = new Set(access.providerIds || [])
  const groups = new Set((access.groups || []).map((group) => JSON.stringify([group.providerId, group.name])))
  for (const site of sites) {
    for (const group of site.groups || []) {
      if (providers.has(site.id) || groups.has(JSON.stringify([site.id, group.name]))) {
        for (const model of group.models || []) selected.add(model.id)
      }
    }
  }
  return selected
}

function openGatewayModelAccess(id, modalOptions = {}) {
  const record = state.gateway?.keys?.find((k) => k.id === id)
  if (!record) return
  const options = state.gateway.modelOptions || { sites: [] }
  const sites = options.sites || []
  const access = record.modelAccess || { enabled: false, models: [] }
  // 行级选择：一条 = 站点 + 分组 + 模型。同名模型在别的分组是另一行，互不联动
  const rowKeyOf = (site, group, model) => JSON.stringify([site.id, group.name, model.id])
  const rowsOf = (groups, site) =>
    groups.flatMap((group) => (group.models || []).map((model) => rowKeyOf(site, group, model)))
  const selectedRows = new Set()
  if (modalOptions.clearSelection) {
    // 切到可选智能时从空名单开始，空名单 = 智能决策全量；用户勾几类就只放几类。
    access.models = []
    access.scopes = []
  }
  for (const scope of Array.isArray(access.scopes) ? access.scopes : []) {
    selectedRows.add(JSON.stringify([scope.providerId, scope.group || '', scope.model]))
  }
  // 旧数据（模型名级名单）展开成所有同名行：取消勾选才真的能取消
  const legacyModels = new Set(access.models || [])
  if (legacyModels.size) {
    for (const site of sites) {
      for (const group of site.groups || []) {
        for (const model of group.models || []) {
          if (legacyModels.has(model.id)) selectedRows.add(rowKeyOf(site, group, model))
        }
      }
    }
  }
  const treeHtml = sites.map((site) => {
    const siteGroups = site.groups || []
    const groupHtml = siteGroups.map((group) => {
      const groupKey = JSON.stringify([site.id, group.name])
      const modelHtml = (group.models || []).map((model) => {
        const rowKey = rowKeyOf(site, group, model)
        return `
        <label class="gw-model-option gw-model-leaf">
          <input type="checkbox" name="modelRows" value="${esc(rowKey)}" data-gw-model-kind="model" data-row-key="${esc(rowKey)}">
          <span>${esc(model.name)}</span>
        </label>`
      }).join('') || `<div class="hint">${t('暂无可选项')}</div>`
      return `
        <div class="gw-model-node gw-model-group">
          <div class="gw-model-row">
            <button type="button" class="gw-model-expand" data-gw-toggle-group="${esc(groupKey)}" aria-expanded="false" title="${esc(t('展开分组'))}">›</button>
            <label class="gw-model-option">
              <input type="checkbox" data-gw-model-kind="group" data-site-id="${esc(site.id)}" data-group-name="${esc(group.name)}">
              <span>${esc(groupDisplay(site.id, group.name))}</span>
            </label>
            <span class="gw-model-count" data-gw-count-group="${esc(groupKey)}"></span>
          </div>
          <div class="gw-model-children" data-gw-children-group="${esc(groupKey)}" hidden>${modelHtml}</div>
        </div>`
    }).join('') || `<div class="hint">${t('暂无可选项')}</div>`
    return `
      <div class="gw-model-node gw-model-site">
        <div class="gw-model-row">
          <button type="button" class="gw-model-expand" data-gw-toggle-site="${esc(site.id)}" aria-expanded="false" title="${esc(t('展开站点'))}">›</button>
          <label class="gw-model-option">
            <input type="checkbox" data-gw-model-kind="site" data-site-id="${esc(site.id)}">
            <span>${esc(site.name)}</span>
          </label>
          <span class="gw-model-count" data-gw-count-site="${esc(site.id)}"></span>
        </div>
        <div class="gw-model-children" data-gw-children-site="${esc(site.id)}" hidden>${groupHtml}</div>
      </div>`
  }).join('') || `<div class="hint">${t('暂无可选项')}</div>`
  const wrap = document.createElement('div')
  wrap.className = 'modal'
  wrap.id = 'gateway-model-access-modal'
  wrap.innerHTML = `
    <div class="modal-backdrop" data-act="close-gw-model-access"></div>
    <form class="modal-panel gw-model-panel" data-form="gateway-model-access" data-key-id="${esc(id)}" data-smart-mode="${modalOptions.smartMode ? '1' : ''}" data-optional-smart-mode="${modalOptions.optionalSmartMode ? '1' : ''}" role="dialog" aria-modal="true">
      <div class="modal-head"><h3>${esc(record.name)} · ${t('模型')}</h3><button type="button" class="ghost" data-act="close-gw-model-access">${t('关闭')}</button></div>
      <div class="modal-body">
        <div class="gw-model-toolbar">
          <strong><span data-gw-selected-count>${selectedRows.size}</span> ${t('个模型')}</strong>
        </div>
        ${modalOptions.smartMode ? `<p class="hint gw-key-mode-note">${t('从智能类模式切到手动选择：请勾选要固定输出的模型；取消可回到原模式。')}</p>` : ''}
        ${modalOptions.optionalSmartMode ? `<p class="hint gw-key-mode-note">${t('可选智能：只勾选智能决策放出的模型中的一部分；一个都不勾等于智能决策全量。选中模型内部仍按智能决策排序、准入和切站。')}</p>` : ''}
        <p class="hint" title="${t('关闭时保持原有模型列表；选中的站点或分组会勾选其下全部模型。只列出智能决策中的未忽略模型。')}">${t('只列未忽略的模型')}</p>
        <div class="gw-model-tree">${treeHtml}</div>
      </div>
      <div class="modal-foot"><button type="button" class="ghost" data-act="close-gw-model-access">${t('取消')}</button><button type="submit" class="primary">${t('保存模型')}</button></div>
    </form>`
  document.body.appendChild(wrap)
  const selectedCount = wrap.querySelector('[data-gw-selected-count]')
  const syncTree = () => {
    for (const input of wrap.querySelectorAll('[data-gw-model-kind="model"]')) {
      input.checked = selectedRows.has(input.dataset.rowKey)
    }
    const updateCheckbox = (input, rowKeys) => {
      const count = rowKeys.reduce((sum, key) => sum + Number(selectedRows.has(key)), 0)
      input.checked = rowKeys.length > 0 && count === rowKeys.length
      input.indeterminate = count > 0 && count < rowKeys.length
      return { count, total: rowKeys.length }
    }
    for (const input of wrap.querySelectorAll('[data-gw-model-kind="group"]')) {
      const site = sites.find((item) => item.id === input.dataset.siteId)
      const group = site?.groups.find((item) => item.name === input.dataset.groupName)
      const counts = updateCheckbox(input, group && site ? rowsOf([group], site) : [])
      input.closest('.gw-model-group').querySelector('.gw-model-count').textContent = `${counts.count}/${counts.total}`
    }
    for (const input of wrap.querySelectorAll('[data-gw-model-kind="site"]')) {
      const site = sites.find((item) => item.id === input.dataset.siteId)
      const counts = updateCheckbox(input, site ? rowsOf(site.groups || [], site) : [])
      input.closest('.gw-model-site').querySelector('.gw-model-count').textContent = `${counts.count}/${counts.total}`
    }
    selectedCount.textContent = String(selectedRows.size)
  }
  syncTree()
  wrap.addEventListener('click', (event) => {
    if (event.target.closest('[data-act="close-gw-model-access"]')) {
      wrap.remove()
      return
    }
    const siteToggle = event.target.closest('[data-gw-toggle-site]')
    const groupToggle = event.target.closest('[data-gw-toggle-group]')
    const toggle = siteToggle || groupToggle
    if (!toggle) return
    const isSite = Boolean(siteToggle)
    const node = toggle.closest(isSite ? '.gw-model-site' : '.gw-model-group')
    const children = node?.querySelector(':scope > .gw-model-children')
    if (!children) return
    children.hidden = !children.hidden
    toggle.setAttribute('aria-expanded', String(!children.hidden))
    toggle.textContent = children.hidden ? '›' : '⌄'
  })
  wrap.addEventListener('change', (event) => {
    const input = event.target.closest('[data-gw-model-kind]')
    if (!input) return
    const kind = input.dataset.gwModelKind
    let rowKeys = []
    if (kind === 'model') rowKeys = [input.dataset.rowKey]
    else if (kind === 'site') {
      const site = sites.find((item) => item.id === input.dataset.siteId)
      rowKeys = site ? rowsOf(site.groups || [], site) : []
    } else {
      const site = sites.find((item) => item.id === input.dataset.siteId)
      const group = site?.groups.find((item) => item.name === input.dataset.groupName)
      rowKeys = site && group ? rowsOf([group], site) : []
    }
    for (const key of rowKeys) {
      if (input.checked) selectedRows.add(key)
      else selectedRows.delete(key)
    }
    syncTree()
  })
}

// --------------------------------------------------------------- 用量视图

// 用量区间：'1' / '7' / '30' 天，或 { from, to } 自定义起止（本地日期 YYYY-MM-DD，两端都含）
const USAGE_PRESETS = [1, 7, 30]
let usageRange = 30
// 自定义区间（选了「自定义」才有值）。null 表示走 usageRange
let usageCustom = null
let usageData = null

/**
 * 拉用量页数据：汇总（全量聚合 + 费用）与逐条明细（端点/趋势）。
 * 明细只用于分布图与趋势，拉不到时整页照常显示，只是那两块空着。
 */
async function loadUsageData(days = usageRange) {
  const query = usageCustom?.from && usageCustom?.to ? usageRangeQuery() : `days=${days}`
  const res = await api('GET', `/api/usage?${query}`)
  const detail = await api('GET', `/api/usage/detail?${query}&limit=10000`).catch(() => null)
  usageData = {
    ...res.usage,
    cost: res.cost || null,
    dash: detail
      ? { byEndpoint: detail.byEndpoint || [], trend: detail.trend || [], cost: detail.cost || null, requests: detail.requests || [] }
      : null,
  }
  return usageData
}

/** 区间参数的查询串：自定义优先 */
function usageRangeQuery() {
  if (usageCustom?.from && usageCustom?.to) {
    return `from=${encodeURIComponent(usageCustom.from)}&to=${encodeURIComponent(usageCustom.to)}`
  }
  return `days=${usageRange}`
}

/** 区间的人话描述（副标题 / 按钮标题共用） */
function usageRangeLabel() {
  if (usageCustom?.from && usageCustom?.to) return `${usageCustom.from} 至 ${usageCustom.to}`
  return `最近 ${usageRange} 天`
}

/** 本地今天的日期键，给「自定义」的默认起止用 */
function todayKey() {
  const d = new Date()
  const pad = (n) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`
}

function tokenTotal(row) {
  return (row?.input || 0) + (row?.output || 0)
}
/** 用量页的「总 Token」口径：输入 + 输出 + 缓存读（和中转站的统计一致） */
function usageTokenTotal(row) {
  return (row?.input || 0) + (row?.output || 0) + (row?.cached || 0)
}

const USAGE_COLORS = ['var(--accent)', '#3b82f6', '#f59e0b', '#8b5cf6', '#ef4444', '#14b8a6', '#ec4899', '#64748b']

/** 环形图：按 value 占比画，中心留白放总数 */
function usageDonutSvg(items) {
  const list = (items || []).filter((item) => Number(item.value) > 0)
  const total = list.reduce((sum, item) => sum + Number(item.value), 0)
  if (!total) return `<div class="usage-chart-empty">${t('暂无数据')}</div>`
  const r = 54
  const circ = 2 * Math.PI * r
  let offset = 0
  const arcs = list
    .map((item, index) => {
      const len = (Number(item.value) / total) * circ
      const html = `<circle cx="70" cy="70" r="${r}" fill="none" stroke="${item.color || USAGE_COLORS[index % USAGE_COLORS.length]}" stroke-width="18" stroke-dasharray="${len} ${circ - len}" stroke-dashoffset="${-offset}" />`
      offset += len
      return html
    })
    .join('')
  return `<svg class="usage-donut" viewBox="0 0 140 140" role="img" aria-label="${esc(t('分布图'))}">
    <circle cx="70" cy="70" r="${r}" fill="none" stroke="var(--divider)" stroke-width="18" />
    <g transform="rotate(-90 70 70)">${arcs}</g>
  </svg>`
}

/** Token 趋势：输入/输出/缓存三条折线 + 命中率虚线（右轴 0-100%） */
function usageTrendSvg(points) {
  const list = (points || []).filter(Boolean)
  if (list.length < 2) return `<div class="usage-chart-empty">${t('数据点不够，先积累一些请求')}</div>`
  const width = 620
  const height = 190
  const pad = { l: 44, r: 38, t: 12, b: 30 }
  const innerW = width - pad.l - pad.r
  const innerH = height - pad.t - pad.b
  const maxToken = Math.max(1, ...list.map((p) => Math.max(p.input || 0, p.output || 0, p.cached || 0)))
  const x = (i) => pad.l + (innerW * i) / (list.length - 1)
  const y = (v) => pad.t + innerH - (innerH * (Number(v) || 0)) / maxToken
  const line = (field) =>
    list
      .map((p, i) => `${x(i)},${y(p[field])}`)
      .join(' ')
  const grid = [0, 0.25, 0.5, 0.75, 1]
    .map((frac) => {
      const yy = pad.t + innerH * frac
      return `<line x1="${pad.l}" y1="${yy}" x2="${width - pad.r}" y2="${yy}" stroke="var(--divider)" stroke-dasharray="3 4" />`
    })
    .join('')
  const labels = list
    .map((p, i) => {
      if (list.length > 8 && i % Math.ceil(list.length / 6) !== 0 && i !== list.length - 1) return ''
      const label = String(p.label || p.key || '')
      const text = label.length > 10 ? label.slice(5) : label
      return `<text x="${x(i)}" y="${height - 8}" text-anchor="middle" font-size="9" fill="var(--faint)">${esc(text)}</text>`
    })
    .join('')
  const hitLine = list
    .map((p, i) => {
      const pct = p.cacheHitRate === null || p.cacheHitRate === undefined ? null : Number(p.cacheHitRate)
      return pct === null ? null : `${x(i)},${pad.t + innerH - (innerH * pct) / 100}`
    })
    .filter(Boolean)
    .join(' ')
  return `<svg class="usage-trend" viewBox="0 0 ${width} ${height}" role="img" aria-label="${esc(t('Token 使用趋势'))}">
    ${grid}
    <polyline fill="none" stroke="${USAGE_COLORS[1]}" stroke-width="2" points="${line('input')}" />
    <polyline fill="none" stroke="${USAGE_COLORS[2]}" stroke-width="2" points="${line('output')}" />
    <polyline fill="none" stroke="${USAGE_COLORS[3]}" stroke-width="2" points="${line('cached')}" />
    ${hitLine ? `<polyline fill="none" stroke="${USAGE_COLORS[0]}" stroke-width="1.6" stroke-dasharray="4 3" points="${hitLine}" />` : ''}
    ${labels}
  </svg>`
}

/** 分布卡里的表格行 */
function usageDistRows(items, { nameOf, costOf }) {
  return (items || [])
    .map((item, index) => {
      const cost = costOf ? costOf(item) : null
      return `<tr>
        <td class="usage-dist-name"><span class="usage-dot" style="background:${item.color || USAGE_COLORS[index % USAGE_COLORS.length]}"></span>${esc(nameOf(item))}</td>
        <td class="num">${formatTokens(item.requests || 0)}</td>
        <td class="num">${formatTokens(usageTokenTotal(item))}</td>
        <td class="num usage-cost">${cost && cost.actual !== undefined ? priceText(cost.actual) : '—'}</td>
        <td class="num usage-standard">${cost && cost.standard !== undefined ? priceText(cost.standard) : '—'}</td>
      </tr>`
    })
    .join('')
}

/** 用量页的分布卡片（模型 / 分组 / 端点） */
function usageDistCard({ title, items, costOf }) {
  const rows = usageDistRows(items, { nameOf: (item) => item.label, costOf })
  return `<div class="card usage-dist-card">
    <div class="card-head"><h3>${title}</h3></div>
    <div class="usage-dist-body">
      ${usageDonutSvg(items)}
      <div class="usage-dist-table">
        <table class="mini-table">
          <thead><tr><th>${t('名称')}</th><th class="num">${t('请求')}</th><th class="num">Token</th><th class="num">${t('实际')}</th><th class="num">${t('标准')}</th></tr></thead>
          <tbody>${rows || `<tr><td colspan="5" class="usage-chart-empty">${t('暂无数据')}</td></tr>`}</tbody>
        </table>
      </div>
    </div>
  </div>`
}

/**
 * 命中率单元格：百分比 + 一条迷你比例条（样式复用探针页的 .pct-num / .pct-bar）。
 *
 * 为什么用比例条：这一列九成是 90% 以上，一排相近的数字靠读数字找不出「哪家没开
 * 缓存」；一条 3px 的条让差距变成看得见的长度。null 就只画「—」，不画空条冒充。
 */
function hitCell(rate) {
  if (rate === null || rate === undefined) return '—'
  return pctCell(rate)
}

// --------------------------------------------------------------- 渠道状态

let channelsData = null
let channelsLoading = false
let channelsRefreshing = false
let channelsError = ''
let channelsFetchedAt = 0
let channelsPendingStale = false
let channelsAutoTimer = null
let channelsDays = 7
let channelsProvider = ''
let channelsQuery = ''
// 可用率过滤：只筛已经下发的渠道数据，不重新打站点接口。
// 'all' / 'low' / 'ok'；低于 95% 视为低可用率（与站点后台常见的健康线一致）。
let channelsAvailabilityFilter = 'all'

const CHANNEL_STATUS = {
  operational: { label: '正常', cls: 'ok' },
  degraded: { label: '降级', cls: 'warn' },
  error: { label: '错误', cls: 'danger' },
  failed: { label: '失败', cls: 'danger' },
  offline: { label: '离线', cls: 'danger' },
  unknown: { label: '未知', cls: '' },
}
function channelStatusOf(status) {
  return CHANNEL_STATUS[String(status || 'unknown').toLowerCase()] || { label: status, cls: '' }
}
// 渠道状态应用到「模型「状态」列」时的口径：渠道报错/失败/离线统一显示「不可用」，
// 降级显示「降级」。站点那张卡片上仍保留「错误 / 失败 / 离线」更细的原始标签。
const CHANNEL_MODEL_STATUS = {
  operational: { label: '正常', cls: 'ok' },
  healthy: { label: '正常', cls: 'ok' },
  degraded: { label: '降级', cls: 'warn' },
  warning: { label: '降级', cls: 'warn' },
  error: { label: '不可用', cls: 'danger' },
  failed: { label: '不可用', cls: 'danger' },
  offline: { label: '不可用', cls: 'danger' },
  critical: { label: '不可用', cls: 'danger' },
}
function channelModelStatusOf(status) {
  return CHANNEL_MODEL_STATUS[String(status || 'unknown').toLowerCase()] || null
}
/** 渠道状态徽章的悬浮说明：来源、渠道名、对应渠道分组、7 天可用率、近期时间线与更新时间。 */
function channelStatusTip(channel) {
  if (!channel) return ''
  const spec = channelModelStatusOf(channel.status)
  const raw = String(channel.status || '').toLowerCase()
  const note = ['error', 'failed', 'offline', 'critical'].includes(raw)
    ? (channel.match === 'group'
      ? t('分组级渠道记录，仅提示，不阻断准入')
      : t('渠道主模型探测报错，按准入失败处理'))
    : ['degraded', 'warning'].includes(raw)
      ? t('探测成功但延迟偏高；只提示，不阻断准入')
      : ''
  return [
    t('来自渠道状态：主模型报错接入准入失败，降级只提示；不改探针评分'),
    spec ? t('状态：{label}', { label: t(spec.label) }) : '',
    note,
    channel.channelName ? `${t('渠道')}：${channel.channelName}` : '',
    channel.model ? `${t('探测模型')}：${channel.model}` : '',
    channel.group
      ? `${t('渠道分组')}：${groupDisplay(channel.providerId || '', channel.group)}`
      : '',
    (() => {
      const info = channelAvailabilityOf(channel)
      if (info.value === null) return ''
      return `${channelAvailabilityLabel(info.window)}：${channelPct(info.value)}`
    })(),
    channel.timeline && channel.timeline.total
      ? t('近 {n} 次记录：正常 {ok} · 异常 {bad}', {
          n: channel.timeline.total,
          ok: channel.timeline.ok,
          bad: channel.timeline.bad,
        })
      : '',
    channel.updatedAt ? t('更新于 {time}', { time: fmtDateTime(channel.updatedAt) }) : '',
  ]
    .filter(Boolean)
    .join(' · ')
}
/** 模型行上的渠道状态徽章：渠道报错→不可用、降级→降级、正常→正常；来源写在悬浮说明里，徽章只留状态。 */
function channelStatusBadge(channel) {
  const spec = channel ? channelModelStatusOf(channel.status) : null
  if (!spec) return ''
  const tip = channelStatusTip(channel)
  return `<span class="badge from-channel ${spec.cls}" title="${esc(tip)}">${icon('signal')}${esc(t(spec.label))}</span>`
}
/** 同分组其他模型是否只是「可能降级」（主模型 degraded/warning，而不是直接报错）。 */
function channelSiblingDegraded(info) {
  if (!info) return false
  return info.status === 'possible-degraded' || ['degraded', 'warning'].includes(String(info.primaryStatus || '').toLowerCase())
}
/**
 * 同分组其他模型的渠道提示：主模型在渠道状态里报错→可能不可用，降级→可能降级；
 * 此模型没有单独渠道记录。只提示，不写准入、不影响决策是否可用。
 */
function channelSiblingTip(info) {
  if (!info) return ''
  const degraded = channelSiblingDegraded(info)
  const avail = channelAvailabilityOf(info)
  return [
    degraded
      ? t('来自渠道状态：同一分组的 {model} 在渠道状态里降级；此模型没有单独渠道记录，只提示可能降级，不阻断准入', {
          model: info.model || '—',
        })
      : t('来自渠道状态：同一分组的 {model} 在渠道状态里报错；此模型没有单独渠道记录，只提示可能不可用，不阻断准入', {
          model: info.model || '—',
        }),
    info.channelName ? `${t('渠道')}：${info.channelName}` : '',
    info.group ? `${t('渠道分组')}：${groupDisplay(info.providerId || '', info.group)}` : '',
    avail.value === null ? '' : `${channelAvailabilityLabel(avail.window)}：${channelPct(avail.value)}`,
    info.timeline && info.timeline.total
      ? t('近 {n} 次记录：正常 {ok} · 异常 {bad}', {
          n: info.timeline.total,
          ok: info.timeline.ok,
          bad: info.timeline.bad,
        })
      : '',
    info.updatedAt ? t('更新于 {time}', { time: fmtDateTime(info.updatedAt) }) : '',
  ]
    .filter(Boolean)
    .join(' · ')
}
function channelSiblingBadge(info) {
  if (!info) return ''
  if (channelSiblingDegraded(info)) {
    return `<span class="badge from-channel warn" title="${esc(channelSiblingTip(info))}">${icon('signal')}${esc(t('可能降级'))}</span>`
  }
  return `<span class="badge from-channel possible" title="${esc(channelSiblingTip(info))}">${icon('signal')}${esc(t('可能不可用'))}</span>`
}
function channelSiblingDetailHtml(info) {
  if (!info) return ''
  const degraded = channelSiblingDegraded(info)
  const avail = channelAvailabilityOf(info)
  return `<div class="detail-title">${esc(t('渠道提示（同分组主模型）'))}</div>
    <div class="detail-line">主模型 <b class="mono">${esc(info.model || '—')}</b> 在渠道状态里${degraded ? '降级' : '报错'}；此模型未单独探测，<b>${degraded ? '可能降级' : '可能不可用'}</b>（仅提示，不阻断准入）</div>
    ${
      info.channelName || info.group
        ? `<div class="detail-line dim">${[
            info.channelName ? `${t('渠道')}：${info.channelName}` : '',
            info.group ? `${t('渠道分组')}：${groupDisplay(info.providerId || '', info.group)}` : '',
          ]
            .filter(Boolean)
            .join(' · ')}</div>`
        : ''
    }
    ${avail.value === null ? '' : `<div class="detail-line dim">${esc(channelAvailabilityLabel(avail.window))}：${esc(channelPct(avail.value))}</div>`}
    ${info.updatedAt ? `<div class="detail-line dim">${esc(t('更新于 {time}', { time: fmtDateTime(info.updatedAt) }))}</div>` : ''}`
}
/** 渠道接口给的是百分数（97.81），个别站给 0-1；两种都归一成带 % 的文本 */
function channelPct(value) {
  if (value === null || value === undefined) return '—'
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return `${(n <= 1 ? n * 100 : n).toFixed(1)}%`
}
/** 可用率统一口径：优先站点时间线现算的近 1 小时可用率，没有时间线才退回 7 天值。 */
function channelAvailabilityOf(item) {
  const oneHour = item?.availability1h
  if (oneHour !== null && oneHour !== undefined && Number.isFinite(Number(oneHour))) {
    return { value: Number(oneHour), window: '1h' }
  }
  const sevenDay = item?.availability
  if (sevenDay !== null && sevenDay !== undefined && Number.isFinite(Number(sevenDay))) {
    return { value: Number(sevenDay), window: '7d' }
  }
  return { value: null, window: null }
}
function channelAvailabilityLabel(win) {
  return win === '7d' ? t('可用率 · 7 天') : t('可用率 · 1 小时')
}
function channelDisplayName(name) {
  return String(name || '').replace(/^【[0-9]+(?:\.[0-9]+)?】/, '')
}

/** 正在输入/展开下拉时先不重绘渠道页，免得自动刷新把光标和下拉打断。 */
function channelsViewEditing() {
  const view = $('#view-channels')
  const el = document.activeElement
  return Boolean(view && el && view.contains(el) && /^(INPUT|SELECT|TEXTAREA)$/.test(el.tagName))
}

async function loadChannels({ force = false, silent = false } = {}) {
  if (channelsLoading) return
  channelsLoading = true
  channelsRefreshing = true
  if (!silent || !channelsData) renderChannels()
  try {
    // 手动刷新 / 切换范围带 refresh=1 让服务端绕过节流缓存；自动轮询拿内存快照，
    // 服务端会在后台补新值，下一次轮询自然看到最新状态
    const res = await api('GET', `/api/channels/status?days=${channelsDays}${force ? '&refresh=1' : ''}`)
    channelsData = res
    channelsError = ''
    channelsFetchedAt = Date.now()
  } catch (error) {
    if (!channelsData) channelsError = error.message || String(error)
    else if (!silent) toast(error.message || String(error), true)
  } finally {
    channelsLoading = false
    channelsRefreshing = false
    if (silent && channelsViewEditing()) {
      channelsPendingStale = true
    } else {
      channelsPendingStale = false
      renderChannels()
      translateDom($('#view-channels') || document.body)
    }
  }
}

/** 渠道状态页每 15 秒自动拉一次；切到别的页或页面隐藏时跳过。 */
function scheduleChannelsAutoRefresh() {
  if (channelsAutoTimer) return
  channelsAutoTimer = setInterval(() => {
    if (activeTab !== 'channels' || document.hidden || channelsLoading) return
    if (channelsPendingStale && !channelsViewEditing()) {
      channelsPendingStale = false
      renderChannels()
      translateDom($('#view-channels') || document.body)
    }
    if (channelsData && Date.now() - channelsFetchedAt < 10_000) return
    void loadChannels({ silent: true })
  }, 15_000)
}

// 智能决策页要用渠道状态补「未实测模型」的指标，但 /api/state 自己不打站点。
// daemon 后台每 30 秒刷新渠道状态，这里进页再 warm 一次（共用服务端缓存/内存表），
// 再刷一次 state 就能在表格里看到渠道状态/历史平均这两层兜底。失败静默，不影响决策本身。
// 探针页的无探针显示兜底走同一条 warm 路径，别各写一份抓取逻辑。
let decisionChannelFetchAt = 0
let decisionChannelFetching = false
function ensureDecisionChannelMetrics() {
  if (decisionChannelFetching) return
  if (Date.now() - decisionChannelFetchAt < 30_000) return
  decisionChannelFetching = true
  decisionChannelFetchAt = Date.now()
  api('GET', '/api/channels/status?days=7', null, null, { timeoutMs: 20_000 })
    .then(() => refreshState({ silent: true }))
    .catch(() => {
      decisionChannelFetchAt = 0
    })
    .finally(() => {
      decisionChannelFetching = false
    })
}

function renderChannels() {
  const view = $('#view-channels')
  if (!view) return
  const data = channelsData
  const providers = data?.providers || []
  const q = channelsQuery.trim().toLowerCase()
  const siteOpts = (state.providers || []).map((p) => ({ id: p.id, name: p.name }))
  const filtered = providers
    .filter((p) => !channelsProvider || p.providerId === channelsProvider)
    .map((p) => ({
      ...p,
      items: (p.items || []).filter((item) => {
        const availability = channelAvailabilityOf(item).value
        const low = availability !== null && availability < 95
        if (channelsAvailabilityFilter === 'low' && !low) return false
        if (channelsAvailabilityFilter === 'ok' && low) return false
        if (!q) return true
        const groupLabel = item.group ? groupDisplay(p.providerId, item.group) : ''
        return [item.name, item.group, groupLabel, item.primaryModel, ...(item.extraModels || [])]
          .filter(Boolean)
          .some((value) => String(value).toLowerCase().includes(q))
      }),
    }))
  const allItems = filtered.flatMap((p) => p.items)
  const lowCount = allItems.filter((item) => {
    const availability = channelAvailabilityOf(item).value
    return availability !== null && availability < 95
  }).length
  const healthy = allItems.filter((item) => channelStatusOf(item.status).cls === 'ok').length
  const bad = allItems.filter((item) => channelStatusOf(item.status).cls === 'danger').length
  const updated = data?.at ? fmtDateTime(data.at) : ''

  const toolbar = `
    <div class="card ch-toolbar-card">
      <div class="ch-toolbar">
        <label class="gwf-field"><span>${t('站点')}</span>
          <select id="ch-provider">
            <option value="">${t('全部站点')}</option>
            ${siteOpts.map((p) => `<option value="${esc(p.id)}" ${channelsProvider === p.id ? 'selected' : ''}>${esc(p.name)}</option>`).join('')}
          </select>
        </label>
        <label class="gwf-field"><span>${t('时间范围')}</span>
          <select id="ch-days">
            ${[7, 15, 30].map((d) => `<option value="${d}" ${channelsDays === d ? 'selected' : ''}>${t('近 {n} 天', { n: d })}</option>`).join('')}
          </select>
        </label>
        <label class="gwf-field ch-search-field"><span>${t('搜索')}</span>
          <input id="ch-search" class="search" type="search" placeholder="${t('搜分组 / 渠道 / 模型…')}" value="${esc(channelsQuery)}" />
        </label>
        <label class="gwf-field"><span>${t('可用率')}</span>
          <select id="ch-availability-filter" title="${esc(t('低于 95% 算低可用率（按近 1 小时）；只筛渠道状态列表，不改网关派活'))}">
            <option value="all" ${channelsAvailabilityFilter === 'all' ? 'selected' : ''}>${t('全部')}</option>
            <option value="low" ${channelsAvailabilityFilter === 'low' ? 'selected' : ''}>${t('低于 95%')}</option>
            <option value="ok" ${channelsAvailabilityFilter === 'ok' ? 'selected' : ''}>${t('95% 以上')}</option>
          </select>
        </label>
        <span class="grow"></span>
        <div class="ch-toolbar-actions">
          <span class="hint">${t('{ok} 正常 · {bad} 错误 · {low} 低可用率 · 共 {n} 条', { ok: healthy, bad, low: lowCount, n: allItems.length })}${updated ? ` · ${t('更新于 {time}', { time: updated })}` : ''}${channelsRefreshing ? ` · ${t('正在刷新…')}` : ''} · ${t('每 30 秒自动更新')}</span>
          <button class="ghost tiny with-icon" data-act="channels-refresh">${icon('refresh')}${t('刷新')}</button>
        </div>
      </div>
    </div>`

  const body = () => {
    if (channelsLoading && !data) return `<div class="empty"><h3>${t('正在读取各站渠道状态…')}</h3><p>${t('需要站点后台令牌；第一次打开会逐站拉一次。')}</p></div>`
    if (channelsError) return `<div class="empty"><h3>${t('读取失败')}</h3><p>${esc(channelsError)}</p><button class="primary" data-act="channels-refresh">${t('重试')}</button></div>`
    if (!data) return ''
    if (!filtered.some((p) => p.items.length || p.error || p.pending)) return `<div class="empty"><h3>${t('没有匹配的渠道')}</h3></div>`
    return filtered
      .map((p) => {
        if (!p.ok) {
          return `<div class="card ch-site-block">
            <div class="card-head"><h3>${esc(p.providerName)}</h3><span class="badge warn">${p.unavailable ? t('不支持') : t('读取失败')}</span></div>
            <p class="hint" style="margin:0">${esc(p.error || '')}</p>
          </div>`
        }
        if (p.pending) {
          return `<div class="card ch-site-block">
            <div class="card-head"><h3>${esc(p.providerName)}</h3><span class="badge">${t('读取中…')}</span></div>
            <p class="hint" style="margin:0">${esc(t('站点响应较慢，后台仍在拉取，稍后自动刷新'))}</p>
          </div>`
        }
        const cards = p.items
          .map((item) => {
            const st = channelStatusOf(item.status)
            const timeline = (item.timeline || [])
              .map((point) => {
                const ps = channelStatusOf(point.status)
                const title = `${point.at ? fmtDateTime(point.at) : ''} · ${ps.label}${point.latencyMs === null ? '' : ` · ${point.latencyMs}ms`}`
                return `<i class="ch-bar ${ps.cls}" title="${esc(title)}"></i>`
              })
              .join('')
            const showRate = Number.isFinite(Number(item.rate)) && Number(item.rate) > 0
            const availInfo = channelAvailabilityOf(item)
            const availLabel = channelAvailabilityLabel(availInfo.window)
            const availTip = availInfo.window === '1h'
              ? t('近 60 次探测（约 1 小时）的可用率')
              : t('站点监控没有给出时间线，退回 7 天可用率')
            const metricTime = item.metricUpdatedAt || item.updatedAt || null
            const hasFirstToken = item.firstTokenMs !== null && item.firstTokenMs !== undefined && Number.isFinite(Number(item.firstTokenMs))
            const firstTokenLabel = item.firstTokenLabel || t('首字延迟')
            const firstTokenText = hasFirstToken
              ? Number(item.firstTokenMs) >= 1000
                ? `${(Number(item.firstTokenMs) / 1000).toFixed(1)}s`
                : `${Math.round(Number(item.firstTokenMs))} ms`
              : '—'
            const firstTokenTip = hasFirstToken
              ? [
                  t('来自渠道状态（{label}）', { label: firstTokenLabel }),
                  metricTime ? t('更新于 {time}', { time: fmtDateTime(metricTime) }) : '',
                  Number.isFinite(Number(item.sampleCount)) ? t('样本 {n}', { n: item.sampleCount }) : '',
                ]
                  .filter(Boolean)
                  .join(' · ')
              : t('站点没有给出这一条的首字延迟')
            const fallbackLatencyText = item.latencyMs === null || item.latencyMs === undefined ? '—' : `${item.latencyMs} ms`
            const outputTip = item.outputTps !== null && item.outputTps !== undefined
              ? [
                  t('站点后台真实用量平均输出'),
                  metricTime ? t('更新于 {time}', { time: fmtDateTime(metricTime) }) : '',
                ]
                  .filter(Boolean)
                  .join(' · ')
              : t('站点后台没有给出这一条的平均输出')
            const cacheTip = item.cacheHitRate !== null && item.cacheHitRate !== undefined
              ? [
                  t('站点后台真实用量缓存命中率'),
                  metricTime ? t('更新于 {time}', { time: fmtDateTime(metricTime) }) : '',
                  Number.isFinite(Number(item.sampleCount)) ? t('样本 {n}', { n: item.sampleCount }) : '',
                ]
                  .filter(Boolean)
                  .join(' · ')
              : t('站点后台没有给出这一条的缓存命中率')
            return `<div class="ch-card">
              <div class="ch-head">
                <span class="ch-status ${st.cls}">${st.label}</span>
                <div class="ch-title">
                  <b title="${esc(item.name)}">${esc(channelDisplayName(item.name))}</b>
                  <div class="ch-sub">${item.group ? esc(groupDisplay(p.providerId, item.group)) : t('未标注分组')}</div>
                </div>
                ${showRate ? `<span class="ch-rate">×${Math.round(Number(item.rate) * 1e4) / 1e4}</span>` : ''}
              </div>
              <div class="ch-model mono">${esc(item.provider || '—')} · ${esc(item.primaryModel || '—')}${(item.extraModels || []).length ? ` <span class="badge">+${item.extraModels.length}</span>` : ''}</div>
              <div class="ch-stats">
                <div title="${esc(hasFirstToken ? firstTokenTip : t('站点没有给出首字延迟，退回基础探测延迟'))}"><span>${esc(hasFirstToken ? firstTokenLabel : t('对话延迟'))}</span><b>${hasFirstToken ? esc(firstTokenText) : esc(fallbackLatencyText)}</b></div>
                <div title="${esc(availTip)}"><span>${esc(availLabel)}</span><b>${availInfo.value === null ? '—' : channelPct(availInfo.value)}</b></div>
                <div title="${esc(outputTip)}"><span>${t('平均输出')}</span><b>${item.outputTps === null || item.outputTps === undefined ? '—' : `${Number(item.outputTps).toFixed(1)} <small>Token/s</small>`}</b></div>
                <div title="${esc(cacheTip)}"><span>${t('缓存命中率')}</span><b>${channelPct(item.cacheHitRate)}</b></div>
              </div>
              <div class="ch-timeline-wrap">
                <span class="ch-timeline-label">${t('近 60 次记录')}</span>
                <div class="ch-timeline">${timeline || `<span class="hint">${t('还没有探测记录')}</span>`}</div>
              </div>
            </div>`
          })
          .join('')
        return `<div class="ch-site-block">
          <div class="ch-site-head"><b>${esc(p.providerName)}</b><span class="hint">${t('{n} 条渠道', { n: p.items.length })}</span></div>
          <div class="ch-grid">${cards || `<div class="empty small"><p>${t('没有匹配的渠道')}</p></div>`}</div>
        </div>`
      })
      .join('')
  }

  view.innerHTML = `${toolbar}${body()}`
}

function renderUsage() {
  const view = $('#view-usage')
  if (!view) return
  const usage = usageData || state.usage || {}
  const totals = usage.totals || {}
  const dayEntries = Object.entries(usage.byDay || {}).sort((a, b) => a[0].localeCompare(b[0]))

  if (!totals.requests) {
    // 副标题只在当前页是 usage 时显示；这里曾误写成 'gateway'，导致空态副标题永远不出现
    setPageSubFor('usage', '还没有请求经过网关')
    view.innerHTML = `
      <div class="empty">
        <h3>暂无用量数据</h3>
        <p>在客户端里把 Base URL 指向网关、填上 Key 之后，这里会开始记录。</p>
        <button class="primary" data-goto="gateway">去配置网关</button>
      </div>`
    return
  }

  const customOpen = Boolean(usageCustom?.open)
  // 自定义起止：和区间按钮同一行、同一尺寸的一小条，不另占一块面板
  const customBar = !customOpen
    ? ''
    : `<span class="usage-custom" title="${esc(t('两端都包含；起止写反了会自动调正'))}">
        <input type="date" data-usage-custom="from" value="${esc(usageCustom.from || '')}" max="${esc(todayKey())}" />
        <span style="color:var(--faint)">—</span>
        <input type="date" data-usage-custom="to" value="${esc(usageCustom.to || '')}" max="${esc(todayKey())}" />
        <button class="primary" data-act="usage-custom-apply">${t('查询')}</button>
        <button class="ghost" data-act="usage-custom-cancel">${t('取消')}</button>
      </span>`

  const seg = `
    <div class="usage-head">
      <div class="usage-left">
        <div class="seg">
          ${USAGE_PRESETS.map(
            (d) =>
              `<button data-range="${d}" class="${!usageCustom?.from && d === usageRange ? 'active' : ''}">${d} 天</button>`,
          ).join('')}
          <button data-act="usage-custom-toggle" class="${usageCustom?.from ? 'active' : ''}"
            title="${esc(t('自己选起止日期，两端都包含'))}">${t('自定义')}</button>
        </div>
        ${customBar}
      </div>
      <div style="display:flex;gap:8px;align-items:center">
        ${colMenuHtml('usage', USAGE_COLS)}
        <button data-act="open-usage-detail" title="${esc(
          t('每次请求的 token、缓存读/写、首字、生成速度、换站原因'),
        )}">${icon('table')}${t('详细用量')}</button>
        <button class="ghost danger" data-act="usage-clear" title="${esc(
          t('清空全部用量统计（按天 / 按 Key / 模型 / 站点），不影响站点与 Key'),
        )}">${icon('trash')}${t('清空统计')}</button>
      </div>
    </div>`

  const maxTokens = Math.max(1, ...dayEntries.map(([, row]) => tokenTotal(row)))
  const showLabels = dayEntries.length <= 10
  const bars = dayEntries.map(([day, row], index) => {
    const total = tokenTotal(row)
    const height = total ? Math.max(Math.round((total / maxTokens) * 100), 3) : 1
    const label = showLabels || index % 5 === 0 || index === dayEntries.length - 1 ? day.slice(5) : ''
    return `<div class="bar-item ${total ? '' : 'zero'}" title="${day} · ${total} token · ${row.requests || 0} ${t('次请求')}${row.cacheHitRate === null || row.cacheHitRate === undefined ? '' : ` · ${t('命中率')} ${pct(row.cacheHitRate)}`}">
      <div class="bar" style="height:${height}%"></div>
      <span class="bar-label">${label}</span>
    </div>`
  }).join('')

  const keyRows = Object.entries(usage.byKey || {})
    .sort((a, b) => tokenTotal(b[1]) - tokenTotal(a[1]))
    .map(([keyId, row]) => {
      const record = state.gateway?.keys?.find((k) => k.id === keyId)
      const name = record?.name || (keyId === '-' ? '（未认证）' : keyId)
      return `<tr>
        <td>${esc(name)}</td>
        <td class="num">${row.requests}</td>
        <td class="num">${formatTokens(row.input)}</td>
        <td class="num">${formatTokens(row.output)}</td>
        <td class="num">${formatTokens(row.cached)}</td>
        <td class="num">${hitCell(row.cacheHitRate)}</td>
        <td class="num">${row.avgTtftMs ? `${row.avgTtftMs}ms` : '—'}</td>
      </tr>`
    }).join('')

  const modelRows = Object.entries(usage.byModel || {})
    .sort((a, b) => tokenTotal(b[1]) - tokenTotal(a[1]))
    .slice(0, 15)
    .map(([model, row]) => `<tr>
      <td class="mono">${esc(displayModel(model))}</td>
      <td class="num">${row.requests}</td>
      <td class="num">${formatTokens(row.input)}</td>
      <td class="num">${formatTokens(row.output)}</td>
      <td class="num">${formatTokens(row.cached)}</td>
      <td class="num">${hitCell(row.cacheHitRate)}</td>
      <td class="num">${row.avgTtftMs ? `${row.avgTtftMs}ms` : '—'}</td>
    </tr>`).join('')

  const providerRows = Object.entries(usage.byProvider || {})
    .sort((a, b) => tokenTotal(b[1]) - tokenTotal(a[1]))
    .map(([providerId, row]) => {
      const name =
        state.providers.find((p) => p.id === providerId)?.name ||
        (providerId === '-' ? '（未成功）' : providerId)
      return `<tr>
        <td>${esc(name)}</td>
        <td class="num">${row.requests}</td>
        <td class="num">${formatTokens(row.input)}</td>
        <td class="num">${formatTokens(row.output)}</td>
        <td class="num">${formatTokens(row.cached)}</td>
        <td class="num">${hitCell(row.cacheHitRate)}</td>
        <td class="num">${row.avgLatencyMs ? `${row.avgLatencyMs}ms` : '—'}</td>
      </tr>`
    }).join('')

  const emptyRow = (cols) =>
    `<tr><td colspan="${cols}" style="text-align:center;color:var(--faint);padding:20px">无数据</td></tr>`

  setPageSubFor(
    'usage',
    `${usageRangeLabel()} · ${totals.requests} 次请求 · ${formatTokens(tokenTotal(totals))} token`,
  )


  const clearedNote = !usage.clearedAt
    ? ''
    : `<div class="hint" style="margin-top:6px">${t('统计已于 {time} 清空，更早的请求不再计入。', {
        time: fmtDateTime(usage.clearedAt),
      })}</div>`

  // 分布数据：模型 / 分组 / 端点（端点来自逐条明细，历史行没有就标「未知」）
  const costData = usage.cost || {}
  const dash = usage.dash || {}
  const modelItems = Object.entries(usage.byModel || {})
    .sort((a, b) => usageTokenTotal(b[1]) - usageTokenTotal(a[1]))
    .slice(0, 8)
    .map(([model, row], index) => ({
      key: model,
      label: displayModel(model),
      ...row,
      value: usageTokenTotal(row),
      color: USAGE_COLORS[index % USAGE_COLORS.length],
    }))
  const groupCostMap = new Map(
    Object.entries(costData.byGroup || {}).map(([key, value]) => [key.replace('||', '\u0001'), value]),
  )
  const groupItems = Object.entries(usage.byGroup || {})
    .sort((a, b) => usageTokenTotal(b[1]) - usageTokenTotal(a[1]))
    .slice(0, 8)
    .map(([key, row], index) => {
      const providerName = state.providers.find((p) => p.id === row.providerId)?.name || row.providerId
      return {
        key,
        label: `${providerName} · ${row.group ? groupDisplay(row.providerId, row.group) : t('未分组')}`,
        ...row,
        value: usageTokenTotal(row),
        color: USAGE_COLORS[index % USAGE_COLORS.length],
      }
    })
  const endpointItems = (dash.byEndpoint || [])
    .slice(0, 8)
    .map((row, index) => ({
      ...row,
      label: row.key || t('未知'),
      value: usageTokenTotal(row),
      color: USAGE_COLORS[index % USAGE_COLORS.length],
    }))
  const trendPoints = (dash.trend && dash.trend.length ? dash.trend : dayEntries.map(([day, row]) => ({ key: day, ...row })))
  const recentRequests = Array.isArray(dash.requests) ? dash.requests.slice(0, 30) : []
  const usageRecentRows = recentRequests
    .map((r) => {
      const ok = r.outcome === 'ok'
      const aborted = r.outcome === 'client-aborted'
      const label = ok ? t('成功') : aborted ? t('客户端断开') : t('失败')
      const cls = ok ? 'ok' : aborted ? '' : 'danger'
      return `<tr>
        <td class="mono" style="font-size:11px">${fmtDateTime(r.ts)}</td>
        <td class="mono">${esc(displayModel(r.model || ''))}</td>
        <td>${r.providerName ? `${esc(r.providerName)}${r.group ? ` ${groupChipHtml(r.providerId, r.group, { pool: r.pool })}` : ''}` : '—'}</td>
        <td>${r.stream === true ? t('流式') : r.stream === false ? t('非流式') : '—'}</td>
        <td class="num">${r.input === null || r.input === undefined ? '<span class="badge warn">无 usage</span>' : `${formatTokens(r.input)} / ${formatTokens(r.output)} / ${formatTokens(r.cached)}`}</td>
        <td class="num usage-cost">${r.costCny === null || r.costCny === undefined ? '—' : priceText(r.costCny)}</td>
        <td>${msText(r.ttftMs)} / ${msText(r.latencyMs)}</td>
        <td><span class="badge ${cls}">${label}</span></td>
        <td data-col="toolCalls" class="num">${r.toolCalls ? '<span class="badge ok">✓</span>' : '<span style="color:var(--faint)">—</span>'}</td>
        <td data-col="vision" class="num">${r.vision ? '<span class="badge ok">✓</span>' : '<span style="color:var(--faint)">—</span>'}</td>
        <td data-col="thinking" class="num">${r.thinking ? '<span class="badge ok">✓</span>' : '<span style="color:var(--faint)">—</span>'}</td>
        <td data-col="webSearch" class="num">${r.webSearch ? '<span class="badge ok">✓</span>' : r.webSearchDeclared ? `<span class="badge warn" title="${esc(t('请求声明了搜索工具但响应没有执行证据'))}">!</span>` : '<span style="color:var(--faint)">—</span>'}</td>
        <td data-col="streamed" class="num">${r.streamed ? '<span class="badge ok">✓</span>' : '<span style="color:var(--faint)">—</span>'}</td>
        <td data-col="longContext" class="num">${r.longContext ? '<span class="badge ok">✓</span>' : '<span style="color:var(--faint)">—</span>'}</td>
      </tr>`
    })
    .join('')
  const costTotal = costData.total || {}
  const costText = (value) => (value === null || value === undefined ? '—' : priceText(value))

  view.innerHTML = `
    ${seg}
    ${clearedNote}
    <div class="usage-stats">
      <div class="usage-stat-card">
        <div class="usage-stat-icon">▤</div>
        <div><div class="k">${t('总请求数')}</div><div class="v">${formatTokens(totals.requests || 0)}</div><div class="s">${t('所选范围内')}</div></div>
      </div>
      <div class="usage-stat-card">
        <div class="usage-stat-icon">▦</div>
        <div><div class="k">${t('总 Token')}</div><div class="v">${formatTokens(usageTokenTotal(totals))}</div>
          <div class="s">${t('输入 {i} / 输出 {o} / 缓存 {c}', {
            i: formatTokens(totals.input),
            o: formatTokens(totals.output),
            c: `${formatTokens(totals.cached)}（${pct(totals.cacheHitRate)}）`,
          })}</div></div>
      </div>
      <div class="usage-stat-card">
        <div class="usage-stat-icon">$</div>
        <div><div class="k">${t('总消费')}</div><div class="v usage-cost">${costText(costTotal.actual)}</div>
          <div class="s">${t('标准 {v}', { v: costText(costTotal.standard) })}</div></div>
      </div>
      <div class="usage-stat-card">
        <div class="usage-stat-icon">◷</div>
        <div><div class="k">${t('平均耗时')}</div><div class="v">${msText(totals.avgLatencyMs)}</div>
          <div class="s">${t('首字 {t} · 平均 {s} tok/s', { t: msText(totals.avgTtftMs), s: totals.avgTps === null ? '—' : tpsText(totals.avgTps) })}</div></div>
      </div>
    </div>
    <div class="hint" style="margin-top:8px" title="${esc(t('计费输入 = 输入 + 缓存读 + 缓存写。缓存读按站方上报计入；超过输入的那部分视为上报异常，按输入截断。'))}">${t('这里的 token 总量 = 输入 + 输出，不含缓存读/写（缓存读单列：{cached}）。站点上报的缓存读超过输入总量时视为上报异常，按输入总量截断。', { cached: formatTokens(totals.cached) })}</div>

    <div class="usage-dash-grid">
      ${usageDistCard({ title: t('模型分布'), items: modelItems, costOf: (item) => costData.byModel?.[item.key] })}
      ${usageDistCard({ title: t('分组使用分布'), items: groupItems, costOf: (item) => groupCostMap.get(item.key) })}
      ${usageDistCard({
        title: t('端点分布'),
        items: endpointItems,
        costOf: (item) => ({ actual: item.costCny, standard: item.standardCny }),
      })}
      <div class="card usage-trend-card">
        <div class="card-head">
          <h3>${t('Token 使用趋势')}</h3>
          <div class="usage-legend">
            <span><i style="background:${USAGE_COLORS[1]}"></i>${t('输入')}</span>
            <span><i style="background:${USAGE_COLORS[2]}"></i>${t('输出')}</span>
            <span><i style="background:${USAGE_COLORS[3]}"></i>${t('缓存')}</span>
            <span><i class="dash" style="background:${USAGE_COLORS[0]}"></i>${t('命中率')}</span>
          </div>
        </div>
        ${usageTrendSvg(trendPoints)}
      </div>
    </div>

    <h3 class="section-title">${t('按 Key')}</h3>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Key</th><th class="num">${t('请求')}</th><th class="num">${t('输入')}</th><th class="num">${t('输出')}</th><th class="num" title="${esc(t('缓存读 ÷（输入 + 缓存读 + 缓存写）'))}">${t('缓存读')}</th><th class="num">${t('命中率')}</th><th class="num">${t('平均首字')}</th></tr></thead>
        <tbody>${keyRows || emptyRow(7)}</tbody>
      </table>
    </div>

    <h3 class="section-title">${t('最近请求')}</h3>
    <div class="table-wrap ${colHideClass('usage')}">
      <table class="usage-recent-table">
        <thead><tr>
          <th>${t('时间')}</th><th>${t('模型')}</th><th>${t('站点 / 分组')}</th>
          <th>${t('类型')}</th><th class="num">TOKEN</th><th class="num">${t('费用')}</th>
          <th>${t('延迟')}</th><th>${t('结果')}</th>
          <th data-col="toolCalls" class="num" title="${esc(t('响应里真的返回了工具调用（tool_calls / tool_use / functionCall）'))}">${t('工具调用')}</th>
          <th data-col="vision" class="num" title="${esc(t('请求带图片块并成功返回'))}">${t('视觉')}</th>
          <th data-col="thinking" class="num" title="${esc(t('响应里出现思考 / reasoning 内容'))}">${t('思考')}</th>
          <th data-col="webSearch" class="num" title="${esc(t('响应里有服务端联网搜索执行证据；! = 请求声明了搜索工具但结果没有执行证据'))}">${t('联网搜索')}</th>
          <th data-col="streamed" class="num" title="${esc(t('流式请求并成功返回'))}">${t('流式')}</th>
          <th data-col="longContext" class="num" title="${esc(t('请求体达到约 2 万字符并成功返回'))}">${t('长输入')}</th>
        </tr></thead>
        <tbody>${usageRecentRows || emptyRow(14)}</tbody>
      </table>
    </div>

    ${renderSiteLedger()}`
}

// ------------------------------------------------------- 站点原始走账清单

/**
 * 账单视图的折叠状态与同步中标记。
 *
 * 为什么不直接铺在页面上：这张表回答的是「我到底花了多少钱、真实单价是多少」，
 * 和上面「网关自己数了多少 token」是两个口径。混在一起看会重现那个经典误判
 * （GPT 看着比 DeepSeek 便宜，实际贵 1.6 倍）。所以默认折叠、单独一块，
 * 标题就把两个口径的差别写清楚。
 */
let ledgerOpen = false
let ledgerSyncing = false
/** 同步结果横幅：{ ok:boolean, text:string } */
let ledgerNotice = null

/**
 * 账单表的单价格式：这类数字动辄 0.006 与 0.010 相邻，用 money() 的三位小数
 * 会把 1.6 倍的差距显示成「看着差不多」（实测 0.006234 和 0.010097 都被舍成
 * $0.006 / $0.010 但更小的值会舍成 $0.006/$0.006）。所以这里按量级给精度：
 *   ≥1      → 2 位
 *   ≥0.01   → 3 位
 *   <0.01   → 4 位（账单里最常见的量级）
 */
function ledgerPrice(cny) {
  const v = dispPrice(cny)
  if (v === null) return '—'
  const abs = Math.abs(v)
  const digits = abs >= 1 ? 2 : abs >= 0.01 ? 3 : 4
  return `${priceSym()}${v.toFixed(digits)}`
}

/**
 * 渲染「站点原始账单」这一块。
 *
 * 数据来自 /api/state 的 ledger 视图（daemon/ledger-runner.js#buildLedgerView）：
 *   providers —— 各站今天/七天花了多少
 *   cheapest  —— 同模型按**真实实付单价**排（已跨天加权合并）
 *   drift     —— 账单反推的原价 vs 台账，差在哪
 *
 * 三种单价要分清，界面上必须各自标名：
 *   挂牌 blended（比价页那列）= 输入×0.25 + 输出×0.75，**不算缓存价**
 *   折后单价 eff*             = 站点原价 × 分组倍率
 *   真实实付 paidPerMtok      = 站点实扣 ÷ 全部 token（含缓存命中率），这才是花了多少
 */
function renderSiteLedger() {
  const ledger = state?.ledger
  if (!ledger) return ''
  const providers = ledger.providers || []
  const withLedger = providers.filter((p) => p.hasLedger)
  const without = providers.filter((p) => !p.hasLedger)

  const head = `
    <h3 class="section-title" style="display:flex;align-items:center;gap:10px">
      <button class="ghost" data-act="ledger-toggle" style="padding:2px 8px">
        ${ledgerOpen ? '▾' : '▸'} ${t('站点原始账单')}
      </button>
      <span class="hint" style="font-weight:400">
        ${t('站点自己算的账，含缓存读价——「实际花了多少」只认这个')}
      </span>
      <button class="ghost" data-act="ledger-sync" ${ledgerSyncing ? 'disabled' : ''} style="margin-left:auto">
        ${ledgerSyncing ? t('同步中…') : t('立即同步')}
      </button>
      <button class="ghost" data-act="ledger-heal" ${ledgerSyncing ? 'disabled' : ''}
        title="${esc(t('用账单反推出的站点原价，确诊并纠正「输入框存了折后价」的供给。只改能精确对上账的行，手改过的价格一律不动。'))}">
        ${t('治折后价')}
      </button>
    </h3>`

  const notice = !ledgerNotice
    ? ''
    : `<div class="hint" style="margin:6px 0 10px;color:${ledgerNotice.ok ? 'var(--ok, #2a7)' : 'var(--danger, #c33)'}">${esc(ledgerNotice.text)}</div>`

  // 折叠时只留一行摘要：今天 + 七天合计，够回答「最近花了多少」
  if (!ledgerOpen) {
    const today = withLedger.reduce((s, p) => s + (Number(p.todayActual) || 0), 0)
    const week = withLedger.reduce((s, p) => s + (Number(p.weekActual) || 0), 0)
    const summary = withLedger.length
      ? `${t('今天')} ${priceText(today)} · ${t('近七天')} ${priceText(week)} · ${withLedger.length} ${t('个站点有账单')}`
      : t('还没有账单数据，点「立即同步」拉一次')
    return `${head}${notice}<div class="hint" style="margin-bottom:10px">${esc(summary)}</div>`
  }

  // ---- 展开：各站花费
  const providerRows = providers
    .map((p) => {
      if (!p.hasLedger) {
        return `<tr class="muted">
          <td>${esc(p.providerName)}</td>
          <td colspan="5" class="hint">${esc(t('读不到账单（令牌过期 / 该站没有 usage 接口），比价仍走网关估算'))}</td>
        </tr>`
      }
      return `<tr>
        <td>${esc(p.providerName)}</td>
        <td class="num">${priceText(p.todayActual)}</td>
        <td class="num">${priceText(p.weekActual)}</td>
        <td class="num">${formatTokens(p.tokens)}</td>
        <td class="num">${p.requests}</td>
        <td class="num">${p.lastAt ? fmtDateTime(p.lastAt) : '—'}</td>
      </tr>`
    })
    .join('')

  // ---- 展开：同模型真实实付排序
  const cheapest = ledger.cheapest || {}
  const cheapestBlocks = Object.entries(cheapest)
    .sort((a, b) => a[0].localeCompare(b[0]))
    .map(([model, list]) => {
      const rows = (list || [])
        .map((r, i) => `<tr class="${i === 0 ? 'is-best' : ''}">
          <td>${i === 0 ? '★ ' : ''}${esc(r.providerName)}</td>
          <td title="${esc(groupDisplay(r.providerId, r.group || r.groupLabel) || r.groupLabel || '')}">${esc(groupDisplay(r.providerId, r.group || r.groupLabel) || r.groupLabel || r.group || '—')}</td>
          <td class="num">${r.rate === null || r.rate === undefined ? '—' : r.rate}</td>
          <td class="num"><b>${ledgerPrice(r.paidPerMtok)}</b></td>
          <td class="num">${ledgerPrice(r.effIn)}</td>
          <td class="num">${ledgerPrice(r.effOut)}</td>
          <td class="num">${formatTokens(r.tokens)}</td>
          <td class="num">${r.days || '—'}</td>
        </tr>`)
        .join('')
      return `
        <h4 class="ledger-model">${esc(model)}</h4>
        <div class="table-wrap">
          <table>
            <thead><tr>
              <th>${t('站点')}</th><th>${t('分组')}</th><th class="num">${t('倍率')}</th>
              <th class="num" title="${esc(t('站点实扣 ÷ 全部 token，已含缓存命中率——这是你真正花的钱'))}">${t('真实实付/Mtok')}</th>
              <th class="num" title="${esc(t('站点原价 × 分组倍率，不含缓存命中率'))}">${t('折后输入')}</th>
              <th class="num">${t('折后输出')}</th>
              <th class="num">${t('样本 token')}</th>
              <th class="num">${t('天数')}</th>
            </tr></thead>
            <tbody>${rows}</tbody>
          </table>
        </div>`
    })
    .join('')

  // ---- 展开：台账差异
  const drift = ledger.drift || []
  const kindLabel = {
    'rate-drift': t('倍率过期'),
    'price-drift': t('原价不符'),
    'group-gone': t('分组已消失'),
    fillable: t('可补价'),
  }
  const driftRows = drift
    .map(
      (d) => `<tr>
        <td><span class="badge">${esc(kindLabel[d.kind] || d.kind)}</span></td>
        <td>${esc(d.providerName)}</td>
        <td>${esc(d.modelKey)}</td>
        <td>${esc(d.group ? groupDisplay(d.providerId, d.group) : '—')}</td>
        <td class="hint">${esc(d.note || '')}</td>
      </tr>`,
    )
    .join('')

  return `${head}${notice}
    <h4 class="ledger-model">${t('各站花费')}</h4>
    <div class="table-wrap">
      <table>
        <thead><tr>
          <th>${t('站点')}</th><th class="num">${t('今天')}</th><th class="num">${t('近七天')}</th>
          <th class="num">${t('token')}</th><th class="num">${t('请求')}</th><th class="num">${t('最后同步')}</th>
        </tr></thead>
        <tbody>${providerRows || `<tr><td colspan="6" style="text-align:center;color:var(--faint);padding:20px">${t('无数据')}</td></tr>`}</tbody>
      </table>
    </div>

    <h4 class="ledger-model">${t('同模型真实实付（越低越便宜）')}</h4>
    <div class="hint" style="margin-bottom:8px">
      ${t('按站点实扣 ÷ 全部 token 排，跨天按 token 加权合并。带 ★ 的是这个模型真正最便宜的供给。')}
      ${t('注意：这和上面「按模型」表的 token 数不是一回事——那张表数的是网关记到的量，这张表数的是站点认的量。')}
    </div>
    ${cheapestBlocks || `<div class="hint">${t('无数据')}</div>`}

    ${
      drift.length === 0
        ? ''
        : `<h4 class="ledger-model">${t('台账与账单不一致')}（${drift.length}）</h4>
           <div class="hint" style="margin-bottom:8px">
             ${t('拿账单反推出的原价回头核对台账。分组已消失 = 站方删了/改了名，那几条供给的价格已经不可信。')}
           </div>
           <div class="table-wrap">
             <table>
               <thead><tr><th>${t('类型')}</th><th>${t('站点')}</th><th>${t('模型')}</th><th>${t('台账分组')}</th><th>${t('说明')}</th></tr></thead>
               <tbody>${driftRows}</tbody>
             </table>
           </div>`
    }`
}

/** 同步账单：全站或单站。跑完刷新 state，横幅报结果 */
async function syncSiteLedger(providerId = '', { healPrices = false } = {}) {
  if (ledgerSyncing) return
  ledgerSyncing = true
  ledgerNotice = null
  renderUsage()
  try {
    const path = providerId ? `/api/ledger/sync/${providerId}` : '/api/ledger/sync'
    const res = await api('POST', path, { ...(healPrices ? { healPrices: true } : {}) })
    // 同步结果在 ledgerResult 里，**不能读 res.providers**——那是 state 的站点列表
    // （同名键，读错会得到「6 个失败、providerName undefined」）
    const r = res.ledgerResult
    const results = r ? (r.providers || [r]) : []
    const ok = results.filter((r) => r.ok)
    const bad = results.filter((r) => !r.ok)
    // 失败原因只取第一条、并截断：站点报错原文可能带整段 JSON 和多个日期，
    // 全塞进横幅会把版面撑破，而且真正要看的是「哪家为什么不行」
    const whyOf = (r) => {
      const raw = String(r.error || '未知原因')
      const first = raw.split(';')[0].trim()
      const short = first.replace(/^\d{4}-\d{2}-\d{2}:\s*/, '')
      return short.length > 60 ? `${short.slice(0, 60)}…` : short
    }
    // 折后价自愈结果：只报「确诊几条」，不报「改了什么」——明细在下方差异表里
    const healedRows = results.flatMap((r) => r.priceHeal?.healed || [])
    const healText = healPrices
      ? healedRows.length > 0
        ? t('；顺手治好了 {n} 条折后价（输入框存的是折后价，已改回站点原价）', { n: healedRows.length })
        : t('；没有发现折后价残留')
      : ''
    ledgerNotice = {
      ok: ok.length > 0,
      text: (bad.length === 0
        ? t('已同步 {n} 个站点', { n: ok.length })
        : t('已同步 {ok} 个站点，{bad} 个读不到账单：{why}', {
            ok: ok.length,
            bad: bad.length,
            why: bad.map((r) => `${r.providerName}（${whyOf(r)}）`).join('、'),
          })) + healText,
    }
    // 服务端同步接口已经把新 state 一起返回了，直接用，省一次往返
    if (res.settings) {
      // 同步接口把新 state 一起返回了，直接用，省一次往返
      state = res
      render()
    } else {
      await refreshState({ silent: true })
    }
  } catch (error) {
    ledgerNotice = { ok: false, text: error.message || String(error) }
  } finally {
    ledgerSyncing = false
    renderUsage()
  }
}


// ------------------------------------------------------------- 详细用量

let usageDetail = null
let usageDetailDays = 7
// 区间切换得很快时，先发后到的响应会把新数据盖回去——用序号丢弃过期响应
let usageDetailSeq = 0
// 明细筛选：站点 / 分组 / 模型（与的关系）。分组带 providerId，因为不同站有同名分组
let usageDetailFilter = { providerId: '', group: null, model: '' }
// 分组下拉的选项（value 是下标，因为分组名里什么都可能有，不往 value 里塞）
let usageDetailGroupOptions = []

/** 毫秒：拿不到就显示「—」，不要用 0 冒充（0ms 首字是假的） */
function msText(value) {
  const n = Number(value)
  if (!Number.isFinite(n) || n <= 0) return '—'
  return n >= 1000 ? `${(n / 1000).toFixed(1)}s` : `${Math.round(n)}ms`
}

/** 生成速度：token/秒。保留一位小数，拿不到给「—」 */
function tpsText(value) {
  const n = Number(value)
  return Number.isFinite(n) && n > 0 ? n.toFixed(1) : '—'
}

/** 明细筛选 → 查询串。筛选在服务端算（小计必须和汇总同源，见 sumBuckets） */
function detailFilterQuery() {
  const f = usageDetailFilter
  if (!f.providerId && !f.group && !f.model) return ''
  const parts = []
  if (f.providerId) parts.push(`providerId=${encodeURIComponent(f.providerId)}`)
  if (f.group) {
    parts.push(`group=${encodeURIComponent(f.group.name)}`)
    parts.push(`groupProviderId=${encodeURIComponent(f.group.providerId)}`)
  }
  if (f.model) parts.push(`model=${encodeURIComponent(f.model)}`)
  return `&${parts.join('&')}`
}

async function openUsageDetail(days = usageDetailDays) {
  const sheet = $('#usage-detail')
  if (!sheet) return
  const seq = ++usageDetailSeq
  usageDetailDays = days
  // 先开弹窗再拉数据：本地接口很快，但先给个壳子比让人以为没点上好
  sheet.hidden = false
  usageDetail = null
  paintUsageDetail()
  translateDom(sheet)
  let res = null
  try {
    res = await api('GET', `/api/usage/detail?days=${days}${detailFilterQuery()}`)
  } catch (error) {
    if (seq === usageDetailSeq) {
      closeUsageDetail()
      toast(`详细用量读取失败：${error.message}`, true)
    }
    return
  }
  if (seq !== usageDetailSeq) return
  usageDetail = res
  paintUsageDetail()
  // paintUsageDetail 内部不走 t()，英文界面下靠这层 DOM 翻译兜底
  translateDom($('#usage-detail') || document.body)
}

function closeUsageDetail() {
  const sheet = $('#usage-detail')
  if (sheet) sheet.hidden = true
  usageDetail = null
  usageDetailSeq += 1
  // 筛选不跨次保留：下次打开多半是想从头看
  usageDetailFilter = { providerId: '', group: null, model: '' }
  usageDetailGroupOptions = []
}

// 结果列的短标签：决策日志里存的是英文 outcome（stream-broken / failed / client-abort），
// 直接铺在表里会把列撑到溢出；原文放到 title 里，想对日志还能对上
// 结局标签只有一份：站方断流 vs 客户端自己断开必须一眼分清，否则用户会以为站坏了
const OUTCOME_LABEL = {
  ok: '成功',
  'stream-broken': '站方断流',
  'client-aborted': '客户端断开',
  failed: '全部失败',
}

// 明细表最多画多少行：筛选在**全部**明细上做，只是不把 500 行一次性塞进 DOM
const UD_ROW_LIMIT = 500

function paintUsageDetail() {
  const sheet = $('#usage-detail')
  const body = $('#usage-detail-body')
  const sub = $('#usage-detail-sub')
  if (!sheet || !body) return

  const seg = `<div class="seg ud-seg">${[1, 7, 30]
    .map(
      (d) =>
        `<button data-act="usage-detail-range" data-days="${d}" class="${d === usageDetailDays ? 'active' : ''}">${t('{n} 天', { n: d })}</button>`,
    )
    .join('')}</div>`

  if (!usageDetail) {
    if (sub) sub.textContent = ''
    body.innerHTML = `${seg}<p class="hint">${t('正在读取…')}</p>`
    return
  }

  const totals = usageDetail.totals || {}
  const win = usageDetail.window || {}
  const requests = usageDetail.requests || []
  if (sub) sub.textContent = t('最近 {n} 天', { n: usageDetail.days })

  const stat = (k, v, note = '') =>
    `<div class="stat"><div class="k">${k}</div><div class="v">${v}${
      note ? `<small>${note}</small>` : ''
    }</div></div>`

  // 汇总里的生成速度只统计流式请求（见 core/ledger/usage.js 的 genSum 注释）。老数据分不出
  // 非流式请求的耗时，补不出来时用下面明细窗口的速度兜底——那是逐请求算的，准确，
  // 只是窗口不同，所以必须写清楚。
  const windowTps = (() => {
    let out = 0
    let gen = 0
    for (const r of requests) {
      if (!r.genMs || !r.output) continue
      out += r.output
      gen += r.genMs
    }
    return gen > 0 ? Math.round((out / (gen / 1000)) * 10) / 10 : null
  })()
  const tpsFromWindow = totals.avgTps === null && windowTps !== null

  const stats = `<div class="stats ud-stats">
    ${stat(t('请求数'), totals.requests || 0, totals.errors ? t('错误 {n}', { n: totals.errors }) : '')}
    ${stat(t('输入'), formatTokens(totals.input))}
    ${stat(t('缓存读'), formatTokens(totals.cached))}
    ${stat(t('缓存写'), formatTokens(totals.cacheCreation))}
    ${stat(t('输出'), formatTokens(totals.output))}
    ${stat(t('思考'), formatTokens(totals.reasoning || 0))}
    ${stat(t('命中率'), pct(totals.cacheHitRate))}
    ${stat(t('平均首字'), msText(totals.avgTtftMs))}
    ${stat(t('平均耗时'), msText(totals.avgLatencyMs))}
    ${stat(
      t('生成速度'),
      tpsText(totals.avgTps ?? windowTps),
      (totals.avgTps ?? windowTps) === null ? '' : t('tok/s'),
    )}
  </div>`

  // ---- 筛选与小计：全部由服务端在全量聚合上算好（见 /api/usage/detail）。
  // 这里只负责展示。小计永远从全量桶求和，与上面的总计同源。
  const facets = usageDetail.facets || { providers: [], groups: [], models: [] }
  const subtotal = usageDetail.subtotal || null
  const filtering = Boolean(
    usageDetailFilter.providerId || usageDetailFilter.group || usageDetailFilter.model,
  )

  if (
    usageDetailFilter.providerId &&
    !facets.providers.some((p) => p.id === usageDetailFilter.providerId)
  ) {
    usageDetailFilter.providerId = ''
    usageDetailFilter.group = null
  }
  if (
    usageDetailFilter.group &&
    !facets.groups.some(
      (g) =>
        g.providerId === usageDetailFilter.group.providerId &&
        g.name === usageDetailFilter.group.name,
    )
  ) {
    usageDetailFilter.group = null
  }
  if (usageDetailFilter.model && !facets.models.some((m) => m.name === usageDetailFilter.model)) {
    usageDetailFilter.model = ''
  }

  const providerName = (id) =>
    state.providers.find((p) => p.id === id)?.name || (id === '-' ? '（未成功）' : id)
  usageDetailGroupOptions = facets.groups

  const shownRows = requests.slice(0, UD_ROW_LIMIT)

  const option = (value, label, selected) =>
    `<option value="${esc(value)}"${selected ? ' selected' : ''}>${esc(label)}</option>`

  const filters = `<div class="ud-filters">
    <label class="ud-filter">${t('站点')}
      <select data-usage-filter="provider">
        ${option('', t('全部'), !usageDetailFilter.providerId)}
        ${facets.providers
          .map((p) =>
            option(
              p.id,
              `${providerName(p.id)}（${p.requests} ${t('次请求')}）`,
              p.id === usageDetailFilter.providerId,
            ),
          )
          .join('')}
      </select>
    </label>
    <label class="ud-filter">${t('分组')}
      <select data-usage-filter="group">
        ${option('', t('全部'), !usageDetailFilter.group)}
        ${facets.groups
          .map((g, index) =>
            option(
              String(index),
              `${g.name ? groupDisplay(g.providerId, g.name) : t('未指定分组')}（${g.requests} ${t('次请求')}）`,
              Boolean(usageDetailFilter.group) &&
                g.providerId === usageDetailFilter.group?.providerId &&
                g.name === usageDetailFilter.group?.name,
            ),
          )
          .join('')}
      </select>
    </label>
    <label class="ud-filter">${t('模型')}
      <select data-usage-filter="model">
        ${option('', t('全部'), !usageDetailFilter.model)}
        ${facets.models
          .map((m) =>
            option(m.name, `${m.name}（${m.requests} ${t('次请求')}）`, m.name === usageDetailFilter.model),
          )
          .join('')}
      </select>
    </label>
    ${
      filtering
        ? `<button class="ghost tiny" data-act="usage-detail-clear">${t('清除筛选')}</button>`
        : ''
    }
  </div>`

  const subChip = (k, v) => `<span class="ud-sub"><b>${v}</b> ${k}</span>`
  const subtotalHtml = subtotal
    ? `<div class="ud-subtotal">
        <span class="ud-subtotal-title">${t('筛选命中的流量小计', { n: subtotal.requests })}</span>
        ${subChip(t('输入'), formatTokens(subtotal.input))}
        ${subChip(t('缓存读'), formatTokens(subtotal.cached))}
        ${subChip(t('缓存写'), formatTokens(subtotal.cacheCreation))}
        ${subChip(t('输出'), formatTokens(subtotal.output))}
        ${subChip(t('命中率'), pct(subtotal.cacheHitRate))}
        ${subChip(t('平均首字'), msText(subtotal.avgTtftMs))}
        ${subChip(
          t('速度'),
          subtotal.avgTps === null ? '—' : `${tpsText(subtotal.avgTps)} ${t('tok/s')}`,
        )}
      </div>`
    : ''

  const notes = []
  if (win.source === 'ledger') {
    notes.push(
      t('明细来自逐条账本（保留 {retention} 天）：区间内 {available} 条，这里列出最近 {shown} 条。', {
        retention: win.retentionDays || 30,
        available: win.available || 0,
        shown: win.shown || 0,
      }),
    )
  } else {
    notes.push(
      t('明细暂时来自决策日志（最近 {limit} 条）：区间内 {available} 条。账本从这次更新后开始积累。', {
        limit: win.logLimit || 500,
        available: win.available || 0,
      }),
    )
  }
  notes.push(
    win.missingUsage > 0
      ? t('其中 {n} 条上游没有返回 usage：token 记作「—」，汇总里的 token 也不含它们。', {
          n: win.missingUsage,
        })
      : '',
  )
  notes.push(
    win.clearedAt
      ? t('统计已于 {time} 清空：更早的请求不再计入上面的汇总，也不在下面的明细里。', {
          time: fmtDateTime(win.clearedAt),
        })
      : '',
  )
  notes.push(
    t(
      '上面的汇总是全量聚合；筛选时中间那行小计也是同一份聚合按条件求和的——两处永远对得上。下面的明细只是逐条展开，条数多少不代表流量大小。',
    ),
  )
  notes.push(
    t(
      '输入为净值（prompt_tokens 减掉缓存读和缓存写）；命中率 = 缓存读 ÷（输入 + 缓存读 + 缓存写）；速度 = 输出 token ÷（总耗时 − 首字），只对流式请求计算。',
    ),
  )

  const notesHtml = notes
    .filter(Boolean)
    .map((line) => `<p class="ud-note">${line}</p>`)
    .join('')

  const rows = shownRows
    .map((r) => {
      const ok = r.outcome === 'ok'
      // 客户端自己断开的：不是失败，不能刷成红行——否则用户会以为站又坏了
      const clientAborted = r.outcome === 'client-aborted'
      const tip = [
        r.protocol
          ? `${r.protocol}${r.stream === true ? ' · 流式' : r.stream === false ? ' · 非流式' : ''}`
          : '',
        `${t('尝试')} ${r.attempts}`,
        r.upstreamModel && r.upstreamModel !== r.model ? `上游模型 ${r.upstreamModel}` : '',
        ...r.failures.map((f) => `${f.providerName}: ${f.error}${f.ms ? ` (${f.ms}ms)` : ''}`),
      ]
        .filter(Boolean)
        .join(' · ')
      const site = r.providerName
        ? `${esc(r.providerName)}${
            r.group
              ? ` ${groupChipHtml(r.providerId, r.group, { pool: r.pool })}`
              : ''
          }`
        : `<span class="badge danger">${t('全部失败')}</span>`
      return `<tr class="${ok || clientAborted ? '' : 'ud-bad'}" title="${esc(tip)}">
        <td style="color:var(--faint)">${fmtDateTime(r.ts)}</td>
        <td>${esc(r.keyName || '—')}</td>
        <td class="mono ud-model">${esc(r.model)}</td>
        <td>${site}</td>
        <td class="num">${msText(r.ttftMs)}</td>
        <td class="num">${msText(r.latencyMs)}</td>
        <td class="num">${msText(r.genMs)}</td>
        <td class="num">${r.input === null ? `<span class="badge warn">${t('无 usage')}</span>` : formatTokens(r.input)}</td>
        <td class="num">${r.cached === null ? '—' : formatTokens(r.cached)}</td>
        <td class="num">${r.cacheCreation === null ? '—' : formatTokens(r.cacheCreation)}</td>
        <td class="num">${r.output === null ? '—' : formatTokens(r.output)}</td>
        <td class="num">${r.reasoning === null ? '—' : formatTokens(r.reasoning)}</td>
        <td class="num">${pct(r.cacheHitRate)}</td>
        <td class="num">${tpsText(r.tps)}</td>
        <td>${ok ? `<span class="badge ok">${t('成功')}</span>` : clientAborted ? `<span class="badge" title="${t('客户端主动断开请求，不予处理')}">${t('客户端断开')}</span>` : `<span class="badge danger" title="${esc(r.outcome)}">${esc(
          OUTCOME_LABEL[r.outcome] ? t(OUTCOME_LABEL[r.outcome]) : r.outcome,
        )}</span>`}${r.attempts > 1 ? ` <span class="badge">${r.attempts}</span>` : ''}</td>
      </tr>`
    })
    .join('')

  const emptyText = filtering
    ? t('没有符合筛选的明细。')
    : t('这段时间没有经过网关的请求。')

  body.innerHTML = `${seg}${stats}${filters}${subtotalHtml}${notesHtml}
    <div class="table-wrap ud-table">
      <table>
        <thead><tr>
          <th>${t('时间')}</th><th>Key</th><th>${t('模型')}</th><th>${t('站点')}</th>
          <th class="num">${t('首字')}</th><th class="num">${t('耗时')}</th><th class="num">${t('生成')}</th>
          <th class="num">${t('输入')}</th><th class="num">${t('缓存读')}</th><th class="num">${t('缓存写')}</th>
          <th class="num">${t('输出')}</th><th class="num">${t('思考')}</th>
          <th class="num">${t('命中率')}</th><th class="num">${t('速度')}</th><th>${t('结果')}</th>
        </tr></thead>
        <tbody>${rows || `<tr><td colspan="15" class="ud-empty">${emptyText}</td></tr>`}</tbody>
      </table>
    </div>`
}

// ------------------------------------------------------------- 基准价视图

/** 汇率状态：手动 / 自动 + 更新时间 */
function fxState() {
  const raw = state?.settings?.fx
  return {
    manual: Boolean(raw?.manual),
    source: raw?.source || 'default',
    updatedAt: raw?.updatedAt || null,
    rates: raw?.rates || {},
  }
}

function fxNoteHtml() {
  const fx = fxState()
  if (fx.manual) return `<span class="hint">${t('手动汇率')}</span>`
  if (!fx.updatedAt) return `<span class="hint">${t('还没拉取过自动汇率')}</span>`
  const days = (Date.now() - Date.parse(fx.updatedAt)) / 86400000
  const when = agoText(fx.updatedAt)
  const text = t('自动 · {ago}更新', { ago: when })
  return `<span class="hint ${days > 7 ? 'warn-text' : ''}">${text}</span>`
}

// 基准价分层：默认只展开「与本地供给相关」（模型在比价/路由里用得到）
// 和「手动改过」的条目，其余（导入后没用上的）收进折叠区
let benchShowAll = false

/**
 * 价格校准的前端逻辑。
 *
 * 三段式，刻意不合成一步：
 *   1. 预览 —— 先算目标和花费，**不花钱**。用户看到「要校准 228 个、约 ¥0.021」才决定。
 *   2. 校准 —— 真正发请求。每个目标一次，约 ¥0.0001。
 *   3. 判定 —— 校准后自动同步账单，再比对。
 *
 * 为什么不合成一步：站点导进来可能几百个模型，一键跑掉就是几百次上游请求。
 * 用户明确要求手动控制，所以「预览」这一步是硬门槛，未预览时「开始校验」是禁用的。
 */
let calibPreview = null
/** 上一轮校准的判定结果，供「一键修复」复用（不重新发请求） */
let calibJudged = []
/** 待写入的修复计划（预览后才有） */
let calibPendingFixes = []

function calibTargetsPayload() {
  const pid = $('#calib-target-provider')?.value || ''
  const modelText = ($('#calib-model-filter')?.value || '').trim()
  return {
    providerIds: pid ? [pid] : undefined,
    modelKeys: modelText ? [modelText] : undefined,
    onlyDrifted: $('#calib-only-drifted')?.checked ? true : undefined,
  }
}

function renderCalibReport(html) {
  const el = $('#calib-report')
  if (el) el.innerHTML = html
}

function calibVerdictBadge(v) {
  if (v === 'ok') return `<span class="badge ok">${t('一致')}</span>`
  if (v === 'mismatch') return `<span class="badge danger">${t('不符')}</span>`
  if (v === 'currency') return `<span class="badge danger">${t('币种疑似标错')}</span>`
  if (v === 'error') return `<span class="badge danger">${t('请求失败')}</span>`
  return `<span class="badge">${t('未知')}</span>`
}

async function calibPreviewRun() {
  const btn = $('#btn-calib-preview')
  const pid = $('#calib-target-provider')?.value || pricingToolCache.providerId
  if (btn) btn.disabled = true
  const payload = calibTargetsPayload()
  try {
    const res = await api('POST', '/api/price-calibrate/preview', payload)
    // 等请求回来时可能已经换了站点：旧站点的目标不能写进新面板
    if (pricingToolCache.providerId !== pid) return
    calibPreview = res
    const c = res.cost || {}
    const n = c.count ?? 0
    const warn = res.warning || null
    const driftOnly = Boolean(payload.onlyDrifted)
    const rows = (res.targets || []).slice(0, 12).map((x) => `
      <tr><td>${esc(x.providerName || '—')}</td><td><span class="calib-group" title="${esc(x.group ? groupDisplay(x.providerId, x.group) : '—')}">${esc(x.group ? groupDisplay(x.providerId, x.group) : '—')}</span></td><td class="calib-model">${esc(x.upstreamName || '')}</td></tr>`).join('')
    const chips = [
      `<span class="calib-chip"><b>${n}</b> ${t('条供给')}</span>`,
      `<span class="calib-chip">${t('预估')} <b>¥${Number(c.estimateCny ?? 0).toFixed(4)}</b></span>`,
      `<span class="calib-chip">${t('每条约')} <b>¥${Number(c.perItemCny ?? 0).toFixed(6)}</b></span>`,
      warn
        ? `<span class="calib-chip is-warn">${t('近 {days} 天调价预警 <b>{n}</b> 条', { days: warn.days || 7, n: warn.offers ?? 0 })}</span>`
        : '',
    ].join('')
    const emptyNote = n === 0
      ? driftOnly
        ? `<p class="calib-note">${t('近 {days} 天没有调价记录，预警名单是空的；取消勾选可校验全部供给。', { days: warn?.days || 7 })}</p>`
        : `<p class="calib-note">${t('没有可校验的供给（可能都被忽略了，或都是按次计费）。')}</p>`
      : ''
    const html = `
      <div class="calib-summary">${chips}</div>
      ${emptyNote}
      ${rows ? `<div class="calib-table-wrap"><table class="calib-table">
        <thead><tr><th>${t('站点')}</th><th>${t('分组')}</th><th>${t('模型')}</th></tr></thead>
        <tbody>${rows}</tbody></table></div>` : ''}
      ${n > 12 ? `<p class="calib-note">${t('… 还有 {n} 个，点「开始校验」会全部跑到。', { n: n - 12 })}</p>` : ''}
      ${n > 0 ? `<p class="calib-note">${t('确认后点「开始校验」，每个供给发一次最小请求，再自动同步该站账单。')}</p>` : ''}
    `
    pricingToolCache.verify = html
    pricingToolCache.verifyReady = Boolean(c.count > 0)
    renderCalibReport(html)
    const runBtn = $('#btn-calib-run')
    if (runBtn) runBtn.disabled = !(c.count > 0)
  } catch (error) {
    if (pricingToolCache.providerId !== pid) return
    const html = `<div class="banner danger">${esc(error.message || String(error))}</div>`
    pricingToolCache.verify = html
    pricingToolCache.verifyReady = false
    renderCalibReport(html)
  } finally {
    if (btn) btn.disabled = false
  }
}

/**
 * 一键修复：两阶段，先看计划再写入。
 *
 * 为什么强制两段：这是**写基准价表**的操作，一旦写错会连带影响全部比价与派活。
 * 所以第一段只调 fix-preview（零写入）把 diff 摆出来，用户确认后才 apply。
 *
 * 后端已经保证「只修有问题的」（verdict 为 mismatch / currency），
 * 这里不额外过滤——过滤规则只该有一份，写在后端 planBenchmarkFixes 里。
 */
async function calibFixPreview() {
  if (!calibJudged.length) return
  const btn = $('#btn-calib-fix')
  if (btn) btn.disabled = true
  try {
    const res = await api('POST', '/api/price-calibrate/fix-preview', { results: calibJudged })
    const fixes = res.fixes || []
    if (!fixes.length) {
      renderCalibReport(`<div class="hint">${t('没有需要修复的条目（一致的不会动）')}</div>`)
      return
    }
    const rows = fixes.map((f) => `
      <tr>
        <td class="mono">${esc(f.modelKey)}</td>
        <td>${f.kind === 'currency'
          ? `<span class="badge danger">${t('币种')}</span>`
          : `<span class="badge danger">${t('价格')}</span>`}</td>
        <td class="num">${f.kind === 'currency'
          ? `${esc(f.prevCurrency || '—')} → <b>${esc(f.nextCurrency)}</b>`
          : `${f.prevIn ?? '—'} → <b>${f.nextIn}</b>`}</td>
        <td class="num">${f.kind === 'currency' ? '—' : `${f.prevOut ?? '—'} → <b>${f.nextOut ?? '—'}</b>`}</td>
        <td class="mono">${esc(f.providerName || '')}</td>
      </tr>`).join('')
    renderCalibReport(`
      <div class="hint" style="margin-bottom:8px">
        ${t('将修改 <b>{n}</b> 条基准价。一致的条目不会动。确认无误后点「确认写入」。', { n: fixes.length })}
      </div>
      <table class="table-wrap"><thead><tr>
        <th>${t('模型')}</th><th>${t('类型')}</th><th>${t('输入价')}</th><th>${t('输出价')}</th><th>${t('来源站')}</th>
      </tr></thead><tbody>${rows}</tbody></table>
      <div style="margin-top:10px">
        <button id="btn-calib-fix-apply" class="ghost danger">${t('确认写入这 {n} 条', { n: fixes.length })}</button>
      </div>
    `)
    calibPendingFixes = fixes
  } catch (error) {
    renderCalibReport(`<div class="banner danger">${esc(error.message || String(error))}</div>`)
  } finally {
    if (btn) btn.disabled = false
  }
}

async function calibFixApply() {
  const btn = $('#btn-calib-fix-apply')
  if (btn) { btn.disabled = true; btn.textContent = t('写入中…') }
  try {
    const res = await api('POST', '/api/price-calibrate/fix-apply', {
      results: calibJudged,
      confirm: true,
    })
    renderCalibReport(`<div class="banner ok">${t('已写入 {n} 条基准价。', { n: res.applied || 0 })}</div>`)
    calibPendingFixes = []
    await refresh()
  } catch (error) {
    renderCalibReport(`<div class="banner danger">${esc(error.message || String(error))}</div>`)
  } finally {
    if (btn) { btn.disabled = false }
  }
}

async function calibRun() {
  if (!calibPreview || !(calibPreview.cost?.count > 0)) return
  const btn = $('#btn-calib-run')
  if (btn) { btn.disabled = true; btn.textContent = t('校准中…') }
  renderCalibReport(`<div class="hint">${t('正在校验 {n} 个供给，每个发一次请求后会自动同步该站账单…', { n: calibPreview.cost.count })}</div>`)
  try {
    const payload = calibTargetsPayload()
    const run = await api('POST', '/api/price-calibrate/run', { ...payload, settleMs: 0 })
    const results = run.results || []
    const okResults = results.filter((r) => r.ok)
    // 账单已经由后端同步过了，这里直接判定
    let judged = []
    if (okResults.length) {
      try {
        const j = await api('POST', '/api/price-calibrate/judge', { results: okResults })
        judged = j.results || []
      } catch { /* 判定失败不影响校准本身 */ }
    }
    const rows = (judged.length ? judged : results).map((r) => `
      <tr>
        <td>${esc(r.providerName || '—')}</td>
        <td class="mono">${esc(r.group ? groupDisplay(r.providerId, r.group) : '—')}</td>
        <td class="mono">${esc(r.upstreamName || '')}</td>
        <td class="num">${r.listPrice != null ? priceText(r.listPrice) : '—'}</td>
        <td class="num">${r.diffPct != null ? `${r.diffPct}%` : '—'}</td>
        <td>${calibVerdictBadge(r.verdict)}</td>
      </tr>`).join('')
    const bad = judged.filter((r) => r.verdict === 'mismatch' || r.verdict === 'currency').length
    const synced = Object.entries(run.ledgerSynced || {}).filter(([, v]) => v.ok).length
    // 记住这一轮判定结果，「一键修复」要用它算出计划（不重新校准）
    calibJudged = judged
    renderCalibReport(`
      <div class="hint" style="margin-bottom:8px">
        ${t('校验完成：{ok}/{n} 成功，账单同步 {s} 个站点，{bad} 个有问题。花费约 ¥{cost}。', {
          ok: okResults.length, n: results.length, s: synced, bad,
          cost: Number(run.cost?.estimateCny ?? 0).toFixed(4),
        })}
      </div>
      ${bad > 0 ? `<div class="hint" style="margin-bottom:8px">${t('{n} 个不一致。请在上方定价表里手动改，或用「以站点价同步」更新。', { n: bad })}</div>` : ''}
      ${rows ? `<table class="table-wrap"><thead><tr>
        <th>${t('站点')}</th><th>${t('分组')}</th><th>${t('模型')}</th>
        <th>${t('标价')}</th><th>${t('偏差')}</th><th>${t('结论')}</th>
      </tr></thead><tbody>${rows}</tbody></table>` : ''}
    `)
  } catch (error) {
    renderCalibReport(`<div class="banner danger">${esc(error.message || String(error))}</div>`)
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = t('开始校验') }
  }
}

/**
 * 标题后面的小问号：默认只占一个 16px 的圆点，点开/悬浮才显示说明。
 * 说明文字别写太长——这里的目的就是「不占地方」。
 */
function qHint(text, title = '') {
  return `<details class="q-hint"><summary title="${esc(title || text)}">?</summary><div class="hint q-body">${text}</div></details>`
}

function renderBenchmark() {
  const view = $('#view-benchmark')
  const filterText = filters.benchmark.trim().toLowerCase()

  // 同一个模型在基准价表里可能有多条（claude-opus-4-5 与 claude-opus-4.5 各一条，
  // 来自「从站导入」和「载入参考价」两条路）。合并之后它们是一个模型，
  // 这里必须收成一行，否则用户以为表里有两份价，改动也只改到其中一份。
  const allGroups = groupByModelIdentity(
    Object.entries(state.benchmarks)
      .filter(([key, entry]) => {
        if (!filterText) return true
        return (
          key.toLowerCase().includes(filterText) ||
          String(entry.display || '').toLowerCase().includes(filterText)
        )
      })
      .map(([key, entry]) => ({ name: key, key, entry })),
  )
  // 组内挑一条当「主行」：手填的优先（那是用户确信的数），其次有输入价的
  const primaryOf = (group) =>
    [...group.rows].sort((a, b) => {
      const score = (r) => [
        String(r.entry.source || '') === 'manual' ? 1 : 0,
        r.entry.in !== null && r.entry.in !== undefined ? 1 : 0,
      ]
      const sa = score(a)
      const sb = score(b)
      return sb[0] - sa[0] || sb[1] - sa[1]
    })[0]

  const entries = allGroups
    .map((group) => ({ group, primary: primaryOf(group) }))
    .sort((a, b) => String(a.group.display).localeCompare(String(b.group.display)))

  // 与本地供给相关的判定：这一组里的**任何一个写法**被供给引用就算相关
  // （合并之后供给上的名字可能是组里的少数派写法）
  const usedIdentities = new Set()
  for (const o of state.offers || []) {
    for (const k of [o.benchmarkKey, o.modelKey, o.upstreamName]) {
      if (k) usedIdentities.add(identityOf(k))
    }
  }
  const isRelevant = ({ group, primary }) =>
    usedIdentities.has(group.id) ||
    group.rows.some((r) => String(r.entry.source || '') === 'manual') ||
    String(primary.entry.source || '') === 'manual'
  // 搜索时强制看全部（搜索意图就是找，别再分层）
  const layering = !filterText && !benchShowAll
  let matching = layering ? entries.filter(isRelevant) : entries
  // 相关条目为空时不分层：新用户还没有供给，全部折叠会让页面空白，
  // 看起来像「导入失败」——直接展示全部
  if (layering && matching.length === 0 && entries.length > 0) matching = entries
  const relevantCount = entries.filter(isRelevant).length
  const restCount = entries.length - (layering ? matching.length : relevantCount)

  // 来源值的展示友好化（来源是低频诊断信息，降为模型列的小字，省一列宽度）。
  // imported: 带站点名——「从站导入」不说是哪个站，用户对不上号
  const sourceLabel = (source) => {
    const s = String(source || 'manual')
    if (s === 'manual') return ''
    if (s === 'seed') return '内置'
    if (s.startsWith('reference:')) return `参考价 · ${s.slice('reference:'.length)}`
    if (s.startsWith('imported:')) {
      const pid = s.slice('imported:'.length)
      return `从站导入 · ${state.providers.find((p) => p.id === pid)?.name || pid}`
    }
    return s
  }

  const rows = matching.map(({ group, primary }) => {
    const key = primary.key
    const entry = primary.entry
    // 次要信息合并成一行小字（显示名 · 来源 · 合并了哪几种写法）
    const extras = []
    const display = String(entry.display || '')
    if (display && display !== key) extras.push(display)
    const src = sourceLabel(entry.source)
    if (src) extras.push(src)
    const spellings = group.names.filter((name) => name !== key)
    // 保留组里所有写法：改价要同时写进去，否则按另一种写法查表的那条供给拿不到价
    const aliasAttr = spellings.length ? esc(JSON.stringify(group.rows.map((r) => r.key))) : ''
    return `
    <tr data-benchmark="${esc(key)}"${aliasAttr ? ` data-benchmark-group="${aliasAttr}"` : ''}>
      <td class="mono">
        ${esc(key)}
        ${spellings.length ? `<span class="badge" title="${t('同一个模型的其它写法，改价会一起写进去')}：${esc(spellings.join(' / '))}">${t('合并 {n} 种写法', { n: group.names.length })}</span>` : ''}
        ${extras.length ? `<div class="sub" style="color:var(--faint)">${esc(extras.join(' · '))}</div>` : ''}
      </td>
      <td class="num"><input type="number" step="0.001" placeholder="—" value="${entry.in ?? ''}" data-field="in" /></td>
      <td class="num"><input type="number" step="0.001" placeholder="—" value="${entry.out ?? ''}" data-field="out" /></td>
      <td class="num" style="white-space:nowrap">
        <input type="number" step="0.001" placeholder="入" value="${entry.offPeakIn ?? ''}" data-field="offPeakIn" style="width:62px" title="空闲时段输入价（如 DeepSeek 半价时段），没有就留空" />
        <input type="number" step="0.001" placeholder="出" value="${entry.offPeakOut ?? ''}" data-field="offPeakOut" style="width:62px" title="空闲时段输出价" />
      </td>
      <td>
        <select data-field="currency" style="width:88px">
          <option value="USD" ${entry.currency !== 'RUSD' ? 'selected' : ''}>USD</option>
          <option value="RUSD" ${entry.currency === 'RUSD' ? 'selected' : ''}>R.Dollar</option>
        </select>
      </td>
      <td class="num"><button class="ghost danger" data-act="del-benchmark">删除</button></td>
    </tr>`
  }).join('')

  const providerOptions = state.providers
    .map((p) => `<option value="${esc(p.id)}">${esc(p.name)}</option>`).join('')

  // 官方成本表单的候选：站内已有模型（比价 + 未定价）+ 已有基准价 key。
  // datalist 只是提示不是限制：直接输入新名字就是新条目 —— 导了站内没有的
  // 模型时，在这里填官方输入/输出就能算出它的有效成本
  const modelCandidates = [...new Set([
    ...(state.ranked || []).map((g) => g.modelKey),
    ...(state.unpriced || []).map((o) => o.modelKey || o.upstreamName).filter(Boolean),
    ...Object.keys(state.benchmarks),
  ])].sort((a, b) => a.localeCompare(b))

  view.innerHTML = `
    <div class="card" id="price-calibrate-card">
      <div class="card-head">
        <b>${t('基准价')}</b>
        ${qHint(
          t('<b>从站点导入</b>：优先读该站「可用渠道」，没有则回落「模型广场」；导入的是中转站基准价，只补空缺不覆盖。<br /><b>以此站已填价为准</b>：把该站实际价整体设为基准。<br /><b>载入内置参考价</b>：补模型厂商官方价的空缺（截至 {asOf}），不覆盖手填或站内导入的。<br /><b>同步官方参考价</b>：从 OpenRouter 拉最新美元价，只给还没有基准价的模型补空缺，已有条目一律不覆盖；写入为 R.Dollar（真实美元，按汇率折算），不会被当成站内 1:1 美元。', {
            asOf: esc(state.reference?.asOf || '—'),
          }),
          t('基准价的三个来源：从站点导入 / 以此站已填价为准 / 载入内置参考价'),
        )}
      </div>
      <div class="inline-form" style="border-top:none;margin-top:0;padding-top:0">
        <select id="import-provider" style="max-width:210px">${providerOptions || '<option value="">还没有站点</option>'}</select>
        <button id="btn-plaza-benchmark" title="优先用令牌读「可用渠道」，没有则用模型广场；导入的是中转站基准价，不是模型厂商的官方价" ${state.providers.length ? '' : 'disabled'}>从站点导入基准价</button>
        <button id="btn-import-benchmark" ${state.providers.length ? '' : 'disabled'}>以此站已填价为准</button>
        <span style="color:var(--faint);font-size:12px;margin:0 2px">或</span>
        <button id="btn-seed-benchmark">载入内置参考价</button>
        <button id="btn-sync-reference-benchmark" title="从 OpenRouter 拉最新官方美元价：只给还没有基准价的模型补空缺，已有条目（含内置国内官方人民币价、手填、站内导入）一律不覆盖。写入标 R.Dollar（真实美元，按汇率折算）">同步官方参考价</button>
      </div>

    </div>
    <div class="card" id="bench-official-card">
      <h3>${t('模型厂商官方价（原厂价）')}${qHint(
        t('「官方」指模型厂商（OpenAI、Anthropic、DeepSeek）自己公布的定价，不是中转站价。<br />中转站 1 美元 = 1 人民币；国外模型原厂价用「真实美元 R.Dollar」填，按汇率折算。<br />填好输入 / 输出价保存后，比价页组头会显示原厂有效成本供参照。'),
        t('原厂价：模型厂商公布的定价，用于比价参照'),
      )}</h3>
      <div class="inline-form" style="border-top:none;margin-top:8px;padding-top:0">
        <input id="bench-add-model" list="bench-model-list" placeholder="${t('模型名（如 gpt-5.5）')}" style="min-width:220px" spellcheck="false" />
        <datalist id="bench-model-list">${modelCandidates.map((k) => `<option value="${esc(k)}"></option>`).join('')}</datalist>
        <span class="hint" style="margin:0">${t('波峰')}</span>
        <input id="bench-add-in" type="number" step="0.001" min="0" placeholder="${t('原厂输入价')}" style="width:110px" />
        <input id="bench-add-out" type="number" step="0.001" min="0" placeholder="${t('原厂输出价')}" style="width:110px" />
        <select id="bench-add-currency" style="width:88px" title="${t('真实美元 R.Dollar = 国外模型原厂价专用，按汇率换算；站内美元与人民币 1:1')}">
          <option value="USD">USD</option>
          <option value="RUSD">R.Dollar</option>
        </select>
        <span id="bench-add-preview" class="hint" style="margin:0"></span>
        <button id="btn-bench-add" class="primary" disabled>${t('保存原厂价')}</button>
      </div>
      <div class="inline-form" style="border-top:none;margin-top:4px;padding-top:0">
        <span class="hint" style="margin:0 0 0 0">${t('波谷')}</span>
        <input id="bench-add-offin" type="number" step="0.001" min="0" placeholder="${t('波谷输入价')}" style="width:110px" />
        <input id="bench-add-offout" type="number" step="0.001" min="0" placeholder="${t('波谷输出价')}" style="width:110px" />
        <span class="hint" style="margin:0">${t('两格都留空 = 默认计价（无峰谷）；填了则比价组头分「峰 / 谷」展示两个有效成本。通用字段，任何模型都能用。')}</span>
      </div>
    </div>
    <div class="toolbar" style="margin:18px 0 10px">
      <input id="benchmark-search" class="search" type="search" placeholder="搜索模型名…" value="${esc(filters.benchmark)}" />
      <span class="hint" style="margin:0">${layering ? `${matching.length} 条与本地供给相关 · 共 ${entries.length} 条` : `共 ${entries.length} 条`}</span>
      <span style="flex:1"></span>
      <label class="field-inline" title="${t('所有站口径一致时只填一次：充 1 元到账 1 单位额度填 1（绝大多数中转站）；充 ¥100 到账 $120 填 0.83。留空 = 1:1')}">
        <span>${t('默认充值汇率')}</span>
        <input id="default-unit-price" type="number" step="0.01" min="0" placeholder="1"
          value="${state?.settings?.defaultUnitPrice ?? ''}" style="width:82px" />
      </label>
      <label class="field-inline" title="${t('站内 $ 与人民币 1:1；R$（真实美元）按汇率折算，切过去所有价格变小（除以汇率）')}">
        <span>${t('价格单位')}</span>
        <select id="display-currency" data-act="display-currency" style="width:110px">
          <option value="USD" ${state.settings.displayCurrency !== 'RUSD' ? 'selected' : ''}>USD $</option>
          <option value="RUSD" ${state.settings.displayCurrency === 'RUSD' ? 'selected' : ''}>R$ R.Dollar</option>
        </select>
      </label>
      <label class="field-inline" title="${t('只用于「真实美元 R.Dollar」的换算（国外模型原厂价）；站内价格不受影响')}">
        <span data-i18n="汇率 USD→CNY">汇率 USD→CNY</span>
        <input id="fx-input" data-act="fx" type="number" step="0.0001" min="1" value="${esc(rateCny())}" style="width:96px" />
      </label>
      <span class="fx-note">${fxNoteHtml()}</span>
      <button class="ghost tiny" data-act="fx-refresh">${t('刷新汇率')}</button>
      ${fxState().manual
        ? `<button class="ghost tiny" data-act="fx-auto">${t('恢复自动')}</button>`
        : ''}
    </div>
    <div class="table-wrap">
      <table>
        <thead><tr>
          <th>模型 <span style="color:var(--faint);font-weight:400">（小字为显示名 / 来源）</span></th>
          <th class="num">输入价</th><th class="num">输出价</th>
          <th class="num">空闲价（入 / 出）</th>
          <th>币种</th><th></th>
        </tr></thead>
        <tbody>${rows || '<tr><td colspan="6" style="color:var(--faint);text-align:center;padding:24px">还没有基准价</td></tr>'}</tbody>
        ${
          layering && restCount > 0
            ? `<tr><td colspan="6" style="text-align:center;padding:10px;border-top:1px dashed var(--border)">
                 <button class="ghost tiny" data-act="bench-show-all">${t('显示其余 {n} 条（未匹配本地供给）', { n: restCount })}</button>
               </td></tr>`
            : benchShowAll && !filterText && relevantCount < entries.length
              ? `<tr><td colspan="6" style="text-align:center;padding:10px;border-top:1px dashed var(--border)">
                   <button class="ghost tiny" data-act="bench-show-all">${t('收起，只看与本地供给相关的 {n} 条', { n: relevantCount })}</button>
                 </td></tr>`
              : ''
        }
      </table>
    </div>`
}

// ------------------------------------------------------------- 异常诊断视图
// 异常诊断页 空回合守卫：中转站吞掉工具调用时静默断线的现场就在这里。

/**
 * 异常诊断页：目前只放「空回合守卫」这一件事。
 *
 * 数据不塞进 state：空回合记录会一直长，而 state 每 15 秒被轮询整体重取一遍，
 * 把它塞进去等于每轮都搬一遍几百条历史。这里单独按需拉。
 */
let diagnosticsData = null

async function loadDiagnostics() {
  try {
    diagnosticsData = await api('GET', '/api/diagnostics')
  } catch (error) {
    diagnosticsData = { error: error.message }
  }
  renderDiagnostics()
  translateDom($('#diag-guard-slot') || document.body)
}

function fmtAgo(iso) {
  if (!iso) return t('—')
  const ms = Date.now() - Date.parse(iso)
  if (!Number.isFinite(ms)) return t('—')
  if (ms < 60_000) return t('刚刚')
  const min = Math.floor(ms / 60_000)
  if (min < 60) return t('{n} 分钟前', { n: min })
  const hour = Math.floor(min / 60)
  if (hour < 24) return t('{n} 小时前', { n: hour })
  return t('{n} 天前', { n: Math.floor(hour / 24) })
}

/** 处置结果 → 徽章配色：救回来的绿、白忙一场的黄、关着的灰 */
const EMPTY_ACTION_STYLE = {
  'repaired-local': 'ok',
  'retry-same': 'ok',
  'retry-switch': 'ok',
  'repair-failed': 'warn',
  'no-retry': 'warn',
  'gave-up': 'warn',
  off: '',
}

const EMPTY_ACTION_TEXT = {
  'repaired-local': '本地重建',
  'retry-same': '同站补问',
  'retry-switch': '换一家补问',
  'repair-failed': '标记解析失败',
  'no-retry': '没别家可换',
  'gave-up': '补问后仍空',
  off: '守卫关闭，未处置',
}

function renderDiagnostics() {
  // 空回合守卫是诊断系统的一个分段：渲染进诊断页里的插槽，不再单独占一个 tab
  const view = $('#diag-guard-slot')
  if (!view) return
  const data = diagnosticsData
  if (!data) {
    view.innerHTML = `<div class="empty"><h3>${t('正在读取…')}</h3></div>`
    return
  }
  if (data.error) {
    view.innerHTML = `<div class="empty"><h3>${t('读取失败')}</h3><p>${esc(data.error)}</p></div>`
    return
  }

  const guard = data.guard || { enabled: false, mode: 'same' }
  const summary = data.summary || {}
  const tiers = data.tiers || []
  const events = data.events || []
  const detours = data.detours || []

  const tierRows = tiers
    .map(
      (tier) => `
      <tr>
        <td>${esc(tier.label)}</td>
        <td class="num">${tier.retries === 0 ? t('不补问') : t('{n} 次', { n: tier.retries })}</td>
        <td class="num">${tier.waitMs ? `${Math.round(tier.waitMs / 1000)}s` : t('—')}</td>
      </tr>`,
    )
    .join('')

  const faultSummary = data.faults?.summary || { active: 0, faulty: 0, degraded: 0, subscribers: 0 }
  const faultList = data.faults?.active || []
  const FAULT_LEVEL_TEXT = { faulty: 'faulty', degraded: 'degraded', notice: 'notice' }
  const faultRows = faultList.length
    ? faultList
        .map(
          (signal) => `
        <tr>
          <td>${esc(signal.scope?.model || signal.scope?.modelKey || '')}</td>
          <td>${esc(signal.scope?.providerName || t('未知站'))}</td>
          <td><span class="badge ${signal.level === 'faulty' ? 'warn' : ''}">${
            signal.level === 'faulty' ? t('严重') : t('降级')
          }</span></td>
          <td style="max-width:320px">${esc(t(signal.reason || ''))}</td>
          <td>${esc(signal.suggested === 'avoid' ? t('避开') : signal.suggested === 'deprioritize' ? t('降优先级') : t('无'))}</td>
          <td style="white-space:nowrap">${esc(signal.expiresAt ? fmtAgo(signal.expiresAt).replace('前', '后') : t('不过期'))}</td>
        </tr>`,
        )
        .join('')
    : `<tr><td colspan="6" class="muted" style="text-align:center;padding:14px">${t('当前没有生效中的故障信号')}</td></tr>`

  const detourRows = detours.length
    ? detours
        .map(
          (row) => `
        <tr>
          <td>${esc(row.model || '')}</td>
          <td>${esc(row.providerName || t('未知站'))}</td>
          <td><span class="badge ok">${esc(row.replacedByProviderName || t('已切走'))}</span></td>
          <td>${esc(fmtAgo(row.since).replace('前', ''))}</td>
          <td class="num">${row.checkCount || 0}</td>
          <td>
            <button class="ghost tiny" data-act="diag-resolve-detour" data-offer="${esc(row.offerId)}" title="不等复检，立刻把流量切回原站">${t('立即切回')}</button>
          </td>
        </tr>`,
        )
        .join('')
    : `<tr><td colspan="6" class="muted" style="text-align:center;padding:14px">${t('当前没有改道，流量都在原站上')}</td></tr>`

  const eventRows = events.length
    ? events
        .slice(0, 80)
        .map((event) => {
          const style = EMPTY_ACTION_STYLE[event.action] ?? ''
          const actionText = EMPTY_ACTION_TEXT[event.action] || event.action
          const recovered = event.recovered ? `<span class="badge ok">${t('已救回')}</span>` : ''
          return `
        <tr>
          <td style="white-space:nowrap">${esc(fmtAgo(event.ts))}</td>
          <td>${esc(event.model || '')}</td>
          <td>${esc(event.providerName || '')}</td>
          <td><span class="badge ${style}">${esc(t(actionText))}</span> ${recovered}</td>
          <td class="num">${event.textChars}</td>
          <td class="num">${event.wastedInput + event.wastedOutput}</td>
        </tr>`
        })
        .join('')
    : `<tr><td colspan="6" class="muted" style="text-align:center;padding:14px">${t('还没遇到过空回合')}</td></tr>`

  view.innerHTML = `
    <div class="card">
      <div class="card-head">
        <div>
          <h3>${t('空回合守卫')}</h3>
          <div class="meta">${t('中转站把模型想调的工具吞掉时，这一轮会「什么都没说」就结束——客户端只能安静地停下。这个开关会在检测到空回合后自动补问一次。')}</div>
        </div>
      </div>
      <div class="switch-row">
        <label class="switch">
          <input type="checkbox" id="empty-guard-enabled" ${guard.enabled ? 'checked' : ''} />
          <span class="switch-track"><span class="switch-knob"></span></span>
          <span class="switch-text">
            <b>${t('启用空回合守卫')}</b>
            <span>${t('默认关闭。遇到「跑着跑着自己断了、也不汇报」时打开它；不想让网关替你重发就关掉。关闭时仍然记录每一次空回合，只是不补问。')}</span>
          </span>
        </label>
      </div>
      <div class="switch-row" style="margin-top:14px">
        <div class="field-inline" style="display:flex;align-items:center;gap:10px">
          <span>${t('补问模式')}</span>
          <div class="seg" role="group">
            <button type="button" data-act="diag-set-mode" data-mode="same" class="${guard.mode === 'same' ? 'active' : ''}">${t('同站补问')}</button>
            <button type="button" data-act="diag-set-mode" data-mode="switch" class="${guard.mode === 'switch' ? 'active' : ''}">${t('换一家补问')}</button>
          </div>
        </div>
        <div class="hint" style="margin-top:8px">
          ${guard.mode === 'same'
            ? t('同站补问：拿同一个问题再问原来那家。便宜、上下文不变，适合偶发抽风。')
            : t('换一家补问：从智能决策判完之后能打的站里，挑价格和速度都最接近的一家顶上。原站会被临时改道，每 20 分钟复检一次，连续正常就自动切回。')}
        </div>
      </div>
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h3>${t('故障信号')}</h3>
          <div class="meta">${t('诊断系统发现「这家供给真的不能用」时会向外发一条信号，自动路由收到后自己决定怎么处理。救回来了的不发——不影响你干活就不打扰它。')}</div>
        </div>
      </div>
      <div class="badges" style="margin-bottom:10px">
        <span class="badge ${faultSummary.active > 0 ? 'warn' : 'ok'}">${t('生效中 {n} 条', { n: faultSummary.active || 0 })}</span>
        <span class="badge">${t('严重 {n}', { n: faultSummary.faulty || 0 })}</span>
        <span class="badge">${t('降级 {n}', { n: faultSummary.degraded || 0 })}</span>
        <span class="badge ${faultSummary.subscribers > 0 ? 'ok' : ''}" title="${esc(t('0 表示现在没有模块在接收这些信号（自动路由没开或没接上）'))}">
          ${faultSummary.subscribers > 0 ? t('{n} 个接收方', { n: faultSummary.subscribers }) : t('无人接收')}
        </span>
      </div>
      <table class="table">
        <thead><tr>
          <th>${t('模型')}</th><th>${t('站点')}</th><th>${t('严重度')}</th>
          <th>${t('原因')}</th><th>${t('建议')}</th><th>${t('到期')}</th>
        </tr></thead>
        <tbody>${faultRows}</tbody>
      </table>
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h3>${t('补问档位')}</h3>
          <div class="meta">${t('补问要花多久是能估出来的：用这一轮的思考量 ÷ 这家站的实测速度，再加上首字延迟。预计越贵，补得越少。')}</div>
        </div>
      </div>
      <table class="table">
        <thead><tr><th>${t('预计补问耗时')}</th><th class="num">${t('最多补问')}</th><th class="num">${t('单次上限')}</th></tr></thead>
        <tbody>${tierRows}</tbody>
      </table>
      <p class="hint" style="margin:10px 0 0">
        ${t('另外两条硬规则：同一个站 5 分钟内已经空过 2 次，就不再问它（直接换一家）；单次上限到了还没见到正文就放弃，不会无限等。')}
      </p>
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h3>${t('临时改道')}</h3>
          <div class="meta">${t('原站被挂起后，流量先走别家。每 {n} 分钟带工具复检原站一次，连续两次正常就自动切回。', { n: data.recheckMinutes || 20 })}</div>
        </div>
      </div>
      <table class="table">
        <thead><tr>
          <th>${t('模型')}</th><th>${t('原站')}</th><th>${t('当前走')}</th>
          <th>${t('开始于')}</th><th class="num">${t('复检次数')}</th><th></th>
        </tr></thead>
        <tbody>${detourRows}</tbody>
      </table>
    </div>

    <div class="card">
      <div class="card-head">
        <div>
          <h3>${t('发生记录')}</h3>
          <div class="meta">
            ${t('共 {total} 次：工具调用被吞 {dropped} 次、纯空 {empty} 次；补问救回 {recovered} 次；最近一次 {ago}。', {
              total: summary.total || 0,
              dropped: summary.toolCallDropped || 0,
              empty: summary.noContent || 0,
              recovered: summary.recovered || 0,
              ago: fmtAgo(summary.lastAt),
            })}
          </div>
        </div>
        <div class="card-actions">
          <button class="ghost tiny" data-act="diag-refresh">${t('刷新')}</button>
          <button class="ghost tiny" data-act="diag-clear-events">${t('清空记录')}</button>
        </div>
      </div>
      <table class="table">
        <thead><tr>
          <th>${t('时间')}</th><th>${t('模型')}</th><th>${t('站点')}</th>
          <th>${t('处置')}</th><th class="num">${t('正文')}</th><th class="num">${t('白烧 token')}</th>
        </tr></thead>
        <tbody>${eventRows}</tbody>
      </table>
    </div>`
}

// --------------------------------------------- 官方有效成本表单（基准价页）

/** 表单数字框读值：空/非法 → null */
function benchAddNum(id) {
  const raw = $(id)?.value
  if (raw === undefined || raw === '') return null
  const n = Number(raw)
  return Number.isFinite(n) ? n : null
}

/**
 * 现场预览有效成本：与 core/pricing/pricing.js#officialCost 同一口径
 * （混合权重 + 汇率），纯前端估算，保存后以后端算的为准。
 */
function paintBenchAddPreview() {
  const preview = $('#bench-add-preview')
  const saveBtn = $('#btn-bench-add')
  if (!preview || !saveBtn) return
  const modelKey = $('#bench-add-model')?.value.trim() || ''
  const inP = benchAddNum('#bench-add-in')
  const outP = benchAddNum('#bench-add-out')
  saveBtn.disabled = !modelKey || (inP === null && outP === null)
  if (!modelKey || (inP === null && outP === null)) {
    preview.textContent = ''
    return
  }
  const w = blendWeight()
  // 缺一侧回落到另一侧（与 offerCost 同一回落）
  const blend = (a, b) =>
    a !== null && b !== null ? a * w + b * (1 - w) : a !== null ? a : b
  const currency = $('#bench-add-currency')?.value === 'RUSD'
    ? 'RUSD'
    : $('#bench-add-currency')?.value === 'CNY' ? 'CNY' : 'USD'
  // 与 offerCost 同一条换算：只有真实美元乘汇率，站内美元/CNY 1:1
  const rate = currency === 'RUSD' ? rateCny() : 1
  const peak = blend(inP, outP) * rate
  // 波谷行：两格都空 = 默认计价；缺一格回落用波峰值
  const offIn = benchAddNum('#bench-add-offin')
  const offOut = benchAddNum('#bench-add-offout')
  const hasOff = offIn !== null || offOut !== null
  const off = hasOff ? blend(offIn ?? inP, offOut ?? outP) * rate : null
  preview.textContent = hasOff
    ? `${t('有效成本')} ${t('峰')}${priceText(peak)} / ${t('谷')}${priceText(off)}/M`
    : `${t('有效成本')} ${priceText(peak)}/M`
}

/** 选中的是已有基准价条目时，把它的官方价带回表单（只填空框，不覆盖已输的） */
function benchAddPrefill() {
  const modelKey = $('#bench-add-model')?.value.trim() || ''
  const entry = modelKey ? state.benchmarks[modelKey] : null
  if (!entry) return
  const set = (id, v) => {
    const el = $(id)
    if (el && el.value === '' && v !== null && v !== undefined) el.value = v
  }
  set('#bench-add-in', entry.in)
  set('#bench-add-out', entry.out)
  set('#bench-add-offin', entry.offPeakIn)
  set('#bench-add-offout', entry.offPeakOut)
  const cur = $('#bench-add-currency')
  if (cur && (entry.currency === 'CNY' || entry.currency === 'RUSD')) cur.value = entry.currency
}

// 官方有效成本表单：现场预览 + 选中已有条目回填（事件委托，表单随页面重画）
document.addEventListener('input', (event) => {
  const box = document.getElementById('bench-official-card')
  if (!box || !box.contains(event.target)) return
  if (event.target.id === 'bench-add-model') benchAddPrefill()
  paintBenchAddPreview()
})

// --------------------------------------------------------------- 监控视图

let monitorData = null
let monitorDays = 7
let monitorLoading = false
/** 公告面板当前选中的站点；'all' = 不分站。切站点只重渲染，不重新拉数据 */
let noticeSite = 'all'
/** 右窄栏两张卡（倍率变动/上游公告）的折叠状态，本地记住 */
const FLOW_FOLD_KEY = 'manageapi.monitorFlowFold'
let flowFold = { changes: false, notices: false }
try {
  flowFold = { ...flowFold, ...(JSON.parse(localStorage.getItem(FLOW_FOLD_KEY)) || {}) }
} catch {
  /* 坏了就当全展开 */
}

/** 相对时间：监控页到处都是「3 分钟前」，比 ISO 串好读得多 */
function agoText(iso) {
  if (!iso) return t('还没采过')
  const ms = Date.now() - new Date(iso).getTime()
  if (!Number.isFinite(ms)) return '—'
  if (ms < 60 * 1000) return t('刚刚')
  const minutes = Math.floor(ms / 60000)
  if (minutes < 60) return t('{n} 分钟前', { n: minutes })
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return t('{n} 小时前', { n: hours })
  return t('{n} 天前', { n: Math.floor(hours / 24) })
}

/**
 * 上游公告大多是 Markdown：标题井号、加粗星号、链接、列表符号。
 * 这里只做「去掉标记、保留文字」的降噪，不解析成 HTML——不引入渲染器，也不给自己找 XSS。
 */
function plainNotice(text) {
  return String(text || '')
    .replace(/!\[[^\]]*\]\([^)]*\)/g, '')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/^\s{0,3}#{1,6}\s*/gm, '')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/^\s*[-*+]\s+/gm, '· ')
    .replace(/^\s*>\s?/gm, '')
    .replace(/\|/g, ' ')
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function feedAnnouncementRow(row) {
  const content = plainNotice(row.content)
  // 站点名已经在分组标题上了，行里不再重复，只留时间
  return `<div class="monitor-feed-row ${row.readAt ? 'read' : ''}">
    <div class="monitor-feed-body">
      <div class="monitor-feed-title">${esc(row.title)}</div>
      ${content ? `<div class="monitor-feed-detail">${esc(content)}</div>` : ''}
      <div class="monitor-feed-meta">${agoText(row.publishedAt)}</div>
    </div>
  </div>`
}

const SPEND_RANGES = [
  { key: 'today', label: '今天' },
  { key: 'week', label: '本周' },
  { key: 'month', label: '本月' },
]
/** 花费小框当前选的时间段：只影响这个框，不碰别的卡片 */
let spendRange = 'today'

/** 顶栏花费小框：实际消费（站点账单口径），点开可选今天/本周/本月。没数据就藏起来 */
function paintTopSpend() {
  const btn = $('#top-spend')
  if (!btn) return
  const site = monitorData?.siteSpend?.[spendRange] || null
  const hasSite = site && site.providers > 0
  btn.hidden = !hasSite
  if (!hasSite) return
  const label = SPEND_RANGES.find((r) => r.key === spendRange)?.label || '今天'
  const labelEl = $('#top-spend-label')
  if (labelEl) labelEl.textContent = `${t('花费')} · ${t(label)}`
  const value = $('#top-spend-value')
  if (value) value.textContent = `${priceSym()}${money(dispPrice(siteSpendCny(site, spendRange)))}`
  btn.title = t('实际消费 · {range}（{n} 个站点账单）', { range: t(label), n: site.providers })
}

function paintSpendMenu() {
  for (const item of document.querySelectorAll('.top-spend-menu .spend-item')) {
    item.classList.toggle('is-on', item.dataset.spendRange === spendRange)
  }
}

function closeSpendMenu() {
  const menu = $('#top-spend-menu')
  if (menu) menu.hidden = true
  document.querySelector('.top-spend-wrap')?.classList.remove('open')
}

/**
 * 汇总站点账单时用的单价：站点自己填的 → 全局默认 → 1。
 * 与 spendFactorOf 不同：这里账单已经是「站点货币」，直接乘单价就是人民币，
 * 不再和市场汇率比（账单不是按美元定价的估算值）。
 */
function siteSpendCny(site, range) {
  const byProvider = site?.byProvider || {}
  const providers = new Map((state.providers || []).map((p) => [p.id, p]))
  let total = 0
  let seen = 0
  for (const [pid, row] of Object.entries(byProvider)) {
    const value = Number(row?.[range])
    if (!Number.isFinite(value) || value === 0) continue
    total += value * siteUnitCny(providers.get(pid))
    seen += 1
  }
  // 旧后端只给总额、没有分站数据时，退回总额 × 默认单价
  if (seen === 0) return Number(site?.actual) * siteUnitCny(null)
  return total
}

/**
 * 倍率变动 + 上游公告 两张信息卡。不单独成排，而是插进站点卡的网格：
 * 公告占第一行第一格，倍率变动占第二行第一格，站点卡从旁边接着平铺。
 * renderMonitor 首次渲染和 refreshSiteCards（搜索/翻页局部重绘）都要注回去。
 */
function feedCardsHtml(data) {
  // 公告按站点分组：顶部一排站点胶囊，下面只显示这一家的公告
  const allAnnouncements = data.announcements || []
  const noticeGroups = []
  for (const row of allAnnouncements) {
    let group = noticeGroups.find((item) => item.id === row.providerId)
    if (!group) {
      group = { id: row.providerId, name: row.providerName || row.providerId, rows: [], unread: 0 }
      noticeGroups.push(group)
    }
    group.rows.push(row)
    if (!row.readAt) group.unread += 1
  }
  if (noticeSite !== 'all' && !noticeGroups.some((group) => group.id === noticeSite)) noticeSite = 'all'

  const noticeTabs = [
    `<button class="monitor-notice-tab" data-act="monitor-notice-site" data-site="all" aria-pressed="${noticeSite === 'all'}">${t('全部站点')}（${allAnnouncements.length}）</button>`,
    ...noticeGroups.map(
      (group) =>
        `<button class="monitor-notice-tab" data-act="monitor-notice-site" data-site="${esc(group.id)}" aria-pressed="${noticeSite === group.id}">${esc(group.name)}（${group.rows.length}）</button>`,
    ),
  ].join('')

  const shownGroups = noticeSite === 'all' ? noticeGroups : noticeGroups.filter((group) => group.id === noticeSite)
  const shownUnread = shownGroups.reduce((sum, group) => sum + group.unread, 0)
  const noticeRows = shownGroups
    .map(
      (group) => `
        <div class="monitor-feed-group">
          <span>${esc(group.name)}</span>
          <span class="hint">${t('{n} 条', { n: group.rows.length })}${group.unread ? ` · ${t('{n} 条未读', { n: group.unread })}` : ''}</span>
        </div>
        ${group.rows.map(feedAnnouncementRow).join('')}`,
    )
    .join('')

  const announcementsCard = `
    <div class="card monitor-feed-card monitor-notice-card${flowFold.notices ? ' is-folded' : ''}">
      <div class="card-head">
        <h3>上游公告</h3>
        <div class="monitor-head-actions">
          <span class="hint">${t('{n} 条未读', { n: shownUnread })}</span>
          <button class="ghost tiny" data-act="monitor-read-announcements">全部已读</button>
          <button class="flow-fold" type="button" data-act="flow-toggle" data-flow="notices" title="${t('收起 / 展开')}">${icon('chevron-down')}</button>
        </div>
      </div>
      ${noticeGroups.length ? `<div class="monitor-notice-tabs">${noticeTabs}</div>` : ''}
      <div class="monitor-feed-scroll">
        ${noticeRows || '<div class="empty small"><p>还没有读到公告。多数站点是公共接口，加了站点就会自动拉。</p></div>'}
      </div>
    </div>`

  // ---------------------------------------------------------- 倍率变动
  const changeRows = (data.changes || [])
    .slice(0, 12)
    .map((row) => {
      const dir = typeof row.pct === 'number' ? (row.pct > 0 ? 'up' : row.pct < 0 ? 'down' : 'flat') : 'flat'
      const label = typeof row.pct === 'number' ? `${row.pct > 0 ? '+' : ''}${row.pct}%` : '—'
      return `<div class="monitor-flow-row">
        <div class="monitor-flow-top">
          <span class="monitor-flow-key">${esc(row.kind === 'group' ? groupDisplay(row.providerId, row.key) : row.key)}</span>
          <span class="badge ${dir === 'up' ? 'danger' : dir === 'down' ? 'ok' : ''}">${label}</span>
        </div>
        <div class="monitor-flow-meta">
          <span>${esc(row.providerName || '')}</span>
          <span>${money(row.from)} → ${money(row.to)}</span>
          ${row.priceSynced > 0 ? `<span class="badge ok">${t('已同步')}</span>` : ''}
          <span>${agoText(row.at)}</span>
        </div>
      </div>`
    })
    .join('')

  const changesCard = `
    <div class="card monitor-flow-card${flowFold.changes ? ' is-folded' : ''}">
      <div class="card-head">
        <h3>最近倍率变动</h3>
        <div class="monitor-head-actions">
          <span class="hint">${t('{n} 条', { n: (data.changes || []).length })}</span>
          <button class="flow-fold" type="button" data-act="flow-toggle" data-flow="changes" title="${t('收起 / 展开')}">${icon('chevron-down')}</button>
        </div>
      </div>
      <div class="monitor-flow-list">
        ${changeRows || '<div class="empty small"><p>还没有变动。第一次同步只记基线，之后才开始比较。</p></div>'}
      </div>
    </div>`

  return announcementsCard + changesCard
}

/** 把两张信息卡插进站点卡网格的开头（已在就不重复插） */
function injectFeedCards(host) {
  const grid = host?.querySelector('.site-cards')
  if (!grid || grid.classList.contains('has-feed')) return
  grid.classList.add('has-feed')
  grid.insertAdjacentHTML('afterbegin', feedCardsHtml(monitorData || {}))
}

function renderMonitor() {
  // 行头「近 7 天有调价」小点：一次请求 + 30 秒节流，不参与轮询数据
  setTimeout(() => { refreshDriftMarks() }, 0)
  const view = $('#view-monitor')
  if (!view) return

  if (!monitorData) {
    if (!monitorLoading) void loadMonitor()
    view.innerHTML = `<div class="empty"><h3>正在读取监控数据…</h3><p>第一次打开会现采一轮，稍等一下。</p></div>`
    return
  }

  const data = monitorData
  const providers = state?.providers || []

  if (providers.length === 0) {
    // 这里必须是「新增站点」而不是 data-goto="providers"：站点页已经并入
    // 监控页，跳 #providers 等于跳回本页，点了没有任何反应（刚 clone 后
    // 唯一能进入的页面就是这里，按钮不通就等于整个工具无法使用）
    view.innerHTML = `
      <div class="empty">
        <h3>还没有中转站</h3>
        <p>监控会定时读每个站的余额、倍率与公告。先添加一个站点开始。</p>
        <button class="primary" data-act="add-provider">${icon('plus')}新增站点</button>
      </div>`
    return
  }

  // ---------------------------------------------------------- 余额告警条
  // 余额告警此前只落在「未读告警」那个数字和下面第三屏的「告警动态」卡片里，
  // 阈值压线时首屏什么都看不出来——站点断供往往是事后才发现的。
  // 只要有站低于阈值，就在 KPI 正下方压一条实心红条：站名 + 剩余 + 阈值。
  // 判定口径与站点卡徽章、后端告警一致：阈值 > 0 且余额 <= 阈值（阈值为 0 即关闭提醒）
  // 不加 role="alert"：整页每 15 秒重渲染一次，读屏会被同一条公告反复打断
  // 余额用**真实人民币**（balanceCny = 站内额度 × 站点单价），阈值本来就是人民币：
  // ¥7=1 单位的站，站内 1.00 是 ¥7，不能拿去和 ¥1.5 比
  const cnyOf = (row) => (typeof row.balanceCny === 'number' ? row.balanceCny : row.balance)
  const lowBalanceRows = (data.balanceByProvider || []).filter(
    (row) => typeof cnyOf(row) === 'number' && Number(row.threshold) > 0 && cnyOf(row) <= Number(row.threshold),
  )
  // balanceByProvider 已按余额升序，最危险的站排最前，不用再排
  const balanceAlarmRows = lowBalanceRows
    .map((row) => {
      const depleted = cnyOf(row) <= 0
      return `<span class="balance-alarm-row">
        <button class="balance-alarm-site" data-balance-alarm-site="${esc(row.providerId)}" title="${t('看这个站的卡片')}">${esc(row.name)}</button>
        <b>¥${money(cnyOf(row))}</b>
        <span class="balance-alarm-th">${t('阈值 {amount}', { amount: money(row.threshold) })}</span>
        ${depleted ? `<span class="balance-alarm-tag">${t('已用尽')}</span>` : ''}
      </span>`
    })
    .join('')
  const balanceAlarmHtml = lowBalanceRows.length === 0
    ? ''
    : `<div class="balance-alarm">
        <span class="balance-alarm-icon">${icon('alert')}</span>
        <div class="balance-alarm-body">
          <div class="balance-alarm-head">
            <b>${t('余额告警 · {n} 个站点低于阈值', { n: lowBalanceRows.length })}</b>
            <span class="balance-alarm-hint">${t('余额见底会直接断供，尽快充值')}</span>
          </div>
          <div class="balance-alarm-rows">${balanceAlarmRows}</div>
        </div>
      </div>`

  // ------------------------------------------------------------ 站点卡
  // 版式照 upstream-ops 的渠道卡：头行（站名 + 类型 + 时间/外链）、三格统计、
  // 两格「阈值·状态 / 上次同步」、分组 chips、底部动作按钮。
  // 同步设置不单独占一行，挂在「站点余额与分组」的卡片头上——
  // 它和下面那排站点卡是同一件事：改完间隔/阈值，顺手就在这儿点「立即同步」。
  const syncPanel = syncPanelHtml(data)
  const syncActions = syncActionsHtml()

  const sitesCard = `
    <div class="sites-section">
      <div class="monitor-sites" id="monitor-sites-host"></div>
    </div>`

  // 同步设置不单独占一行，挂在「站点余额与分组」的卡片头上——
  // 它和下面那排站点卡是同一件事：改完间隔/阈值，顺手就在这儿点「立即同步」。

  setPageSubFor(
    'monitor',
    data.kpi?.lastRunAt ? t('上次同步 {ago}', { ago: agoText(data.kpi.lastRunAt) }) : '还没有同步过',
  )
  // 两张信息卡插进站点卡的网格：上游公告占第一行第一格，最近倍率变动占第二行
  // 第一格，站点卡从旁边的格子接着平铺（显式定位见 .site-cards.has-feed）。
  // 两栏布局会把窄栏叠到站点卡头上，作者已经否了三次，别再试
  view.innerHTML = `
    ${balanceAlarmHtml}
    ${sitesCard}`

  // 站点卡与「添加站点」表单复用站点页的那一套，避免两处各写一份
  const sitesHost = $('#monitor-sites-host')
  if (sitesHost) {
    sitesHost.innerHTML = providersHtml({ withForm: false, panel: syncPanel, actions: syncActions })
    injectFeedCards(sitesHost)
    fitGroupChips(sitesHost)
    refitGroupChipsSoon(sitesHost)
  }
  bindSiteSearch()
  paintTopSpend()
}

async function loadMonitor(days = monitorDays) {
  if (monitorLoading) return
  monitorLoading = true
  try {
    monitorData = await api('GET', `/api/monitor?days=${days}`)
    monitorDays = Number(days) || 7
  } catch (error) {
    toast(error.message, true)
  } finally {
    monitorLoading = false
  }
  renderMonitor()
  translateDom($('#view-monitor') || document.body)
}

// ------------------------------------------------------------------ 事件

/** 按钮级 busy 包装：只禁用 + 加转圈样式，不动节点内容。
 *  此前保存/恢复 textContent——API 报错时不走 render，SVG 图标和
 *  chips 里的 span 结构会被拍平成纯文本且不再自愈 */
async function withBusy(button, fn) {
  if (button) {
    button.disabled = true
    button.classList.add('is-busy')
  }
  try {
    await fn()
  } catch (error) {
    toast(error.message, true)
  } finally {
    if (button) {
      button.disabled = false
      button.classList.remove('is-busy')
    }
  }
}

/**
 * 联系方式 —— 开源前把 value 改成你自己的。
 * type: github / blog / qq / email / link
 * qq 和 email 点击是复制，其余点击是打开链接。value 留空则该项不显示。
 */
const CONTACTS = [
  { type: 'github', label: 'GitHub', value: 'https://github.com/ZYH1207/ManageAPI', desc: '源码与更新' },
  { type: 'blog', label: '博客', value: 'https://zyh1207.github.io/', desc: '使用笔记与踩坑记录' },
  { type: 'qq', label: 'QQ 群', value: '361801207', desc: '问题交流' },
  { type: 'email', label: '邮箱', value: '2385377554@qq.com', desc: '合作与反馈' },
]

const CONTACT_ICONS = {
  github:
    '<path d="M9 19c-5 1.5-5-2.5-7-3m14 6v-3.87a3.37 3.37 0 0 0-.94-2.61c3.14-.35 6.44-1.54 6.44-7A5.44 5.44 0 0 0 20 4.77 5.07 5.07 0 0 0 19.91 1S18.73.65 16 2.48a13.38 13.38 0 0 0-7 0C6.27.65 5.09 1 5.09 1A5.07 5.07 0 0 0 5 4.77a5.44 5.44 0 0 0-1.5 3.78c0 5.42 3.3 6.61 6.44 7A3.37 3.37 0 0 0 9 18.13V22"/>',
  blog:
    '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/><line x1="16" y1="13" x2="8" y2="13"/><line x1="16" y1="17" x2="8" y2="17"/>',
  qq:
    '<path d="M21 11.5a8.38 8.38 0 0 1-.9 3.8 8.5 8.5 0 0 1-7.6 4.7 8.38 8.38 0 0 1-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 0 1-.9-3.8 8.5 8.5 0 0 1 4.7-7.6 8.38 8.38 0 0 1 3.8-.9h.5a8.48 8.48 0 0 1 8 8v.5z"/>',
  email:
    '<path d="M4 4h16c1.1 0 2 .9 2 2v12c0 1.1-.9 2-2 2H4c-1.1 0-2-.9-2-2V6c0-1.1.9-2 2-2z"/><polyline points="22,6 12,13 2,6"/>',
  link:
    '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71"/><path d="M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
}

function renderContacts() {
  const grid = $('#contact-grid')
  if (!grid) return
  const items = CONTACTS.filter((c) => c.value && String(c.value).trim())
  if (items.length === 0) {
    grid.innerHTML = `<p class="contact-empty">还没有配置联系方式。开源前在 <code>web/app.js</code> 顶部的 <code>CONTACTS</code> 里填上你的 GitHub / 博客 / QQ 群。</p>`
    return
  }
  grid.innerHTML = items
    .map((c) => {
      const copyable = c.type === 'qq' || c.type === 'email'
      return `
      <div class="contact-card" role="button" tabindex="0" data-act="${copyable ? 'copy-contact' : 'open-contact'}" data-value="${esc(c.value)}">
        <span class="contact-icon"><svg viewBox="0 0 24 24">${CONTACT_ICONS[c.type] || CONTACT_ICONS.link}</svg></span>
        <span class="contact-text">
          <b>${esc(c.label)}</b>
          <span>${esc(c.desc || c.value)}</span>
        </span>
      </div>`
    })
    .join('')
  translateDom(grid)
}

// ------------------------------------------------------------- 主题与折叠

const THEME_KEY = 'manageapi.theme'
const SIDEBAR_KEY = 'manageapi.sidebarCollapsed'

;(function initAppearance() {
  try {
    const forced = new URLSearchParams(location.search).get('theme')
    if (forced === 'dark') {
      document.documentElement.dataset.theme = 'dark'
    } else if (forced === 'light') {
      document.documentElement.removeAttribute('data-theme')
    } else {
      const saved = localStorage.getItem(THEME_KEY)
      if (saved === 'dark' || (!saved && matchMedia('(prefers-color-scheme: dark)').matches)) {
        document.documentElement.dataset.theme = 'dark'
      }
    }
    const collapsedParam = new URLSearchParams(location.search).get('collapsed') === '1'
    if (collapsedParam || localStorage.getItem(SIDEBAR_KEY) === '1') {
      document.querySelector('.sidebar')?.classList.add('collapsed')
    }
  } catch {
    /* 隐私模式下 localStorage 可能不可用 */
  }
})()

const TABS = ['overview', 'monitor', 'route', 'decision', 'priceboard', 'probes', 'protocol', 'gateway', 'usage', 'channels', 'benchmark', 'diagnosis']

/** 暂时隐藏但代码全部保留的 tab：恢复 = index.html 取消导航注释 + 从这里移除。
 *  隐藏视图的循环必须包含它们，否则切页时 #view-free 不会被动收起来。 */
const HIDDEN_TABS = ['free']

/**
 * 自动路由的界面入口是否藏起来。
 *
 * ── 历史（2026-10-30 → 11-02）────────────────────────────────────────
 *
 * 2026-10-30 藏过一次（提交 b5d488c），理由是：接管后网关无视客户端点的模型，
 * 一律派「当前档位的最优」。而模型的 KV 缓存是**按模型（还有上游分组）绑的**——
 * 每换一次模型，客户端那几十万 token 的上下文都要在上游重新算一遍，缓存命中率
 * 直接掉到接近 0。省钱逻辑赢了、变慢和变贵却没人记账。
 *
 * 2026-10-31 提交 01619c0「缓存亲和」**专门解决了这个理由**：
 *   core/gateway/affinity.js 把「换人的缓存代价」算进决策，缓存新鲜就钉住不换
 *   （reason='kept-best'）。迟滞 AUTO_ROUTE_SWITCH_GAIN=0.15 也在。
 *
 * 所以 2026-11-02 重新打开：**当初藏它的理由已经不成立了**。
 *
 * ── 现在露出什么 ────────────────────────────────────────────────────
 *
 * 打开后智能决策页会出现：
 *   1. 自动路由开关（接管全场）
 *   2. 每个模型组上的「+」→ **接管范围（scope）**：勾选的模型才参选，
 *      一个都不勾 = 全场。这就是「在选好的几个模型之间自动切换」。
 *   3. 「客户端停在 X」的痕迹与解除按钮（pinnedModelKey）
 *
 * 后端能力一直没删（AutoThink、轮巡、漂移转移、failover 全在跑）。
 * 想再藏回去：把下面这行改成 true 即可，不用改别的。
 */
const AUTO_ROUTE_UI_HIDDEN = false

/** 折叠状态：'provider:xxx' / 'pricing:模型名' / 'probe:站点id' */
const collapsedPanels = new Set()
/** 与 route-view 的 expandedGroups 同步的本地镜像（判断用） */
const expandedGroupsLocal = new Set()

/** 探针页的展示口径：site = 每站一张表（默认），model = 跨站按同一个模型整合。
 *  和智能决策页一样按模型聚合，但这里只换分组方式，准入/评分口径一点不动。 */
const PROBE_VIEW_MODE_KEY = 'manageapi.probeViewMode'
let probeViewMode = localStorage.getItem(PROBE_VIEW_MODE_KEY) === 'model' ? 'model' : 'site'
/** 探测全部时跳过「1 小时内明确不可用」的模型：默认开，可在探针页关掉。 */
const PROBE_SKIP_BAD_KEY = 'manageapi.probeSkipBad'
let probeSkipBad = localStorage.getItem(PROBE_SKIP_BAD_KEY) !== '0'
/** 明确不可用证据的有效窗口：与探针新鲜窗口对齐（1 小时）。 */
const PROBE_SKIP_BAD_MS = 60 * 60 * 1000

/** 探针页的筛选条件：站点 / 分组 / 模型都能多选，类内取并集、三类取交集。
 *  空集合 = 该类不限制；选中的都是 multi-select 里勾过的值。
 *  存模块级变量：探测完 re-render 不丢，切页回来也还在。 */
const probeFilters = { providerIds: new Set(), groups: new Set(), models: new Set() }
/** 筛选弹层开合：多选时每勾一项都会 render()，弹层不能跟着被重建关掉 */
let probeFilterOpen = false

/** 当前有没有生效的探针筛选（任一维度选了东西） */
function probeFilterActive() {
  return probeFilters.providerIds.size > 0 || probeFilters.groups.size > 0 || probeFilters.models.size > 0
}

/** 站点卡的搜索与分页（站点多了以后一屏放不下） */
let siteQuery = ''
let sitePage = 1
const SITE_PAGE_SIZE = 9
let pausedSitesOpen = false

/** 暂停站点集中抽屉：默认收起，恢复按钮直接调用现有的 prov-toggle-pause 逻辑。 */
function pausedSitesDrawer(providers) {
  if (!pausedSitesOpen) return ''
  const rows = providers.length
    ? providers.map((p) => `<div class="keyrow">
        <b>${esc(p.name)}</b>
        <span class="hint mono">${esc(p.baseUrl || '')}</span>
        <span class="grow"></span>
        <button class="ghost tiny" data-act="prov-toggle-pause" data-provider="${esc(p.id)}" title="${esc(t('恢复这个站点：重新进入比价、决策、探针和同步'))}">${t('恢复')}</button>
      </div>`).join('')
    : `<div class="hint">${t('还没有暂停的站点。')}</div>`
  return `<div class="card paused-sites-drawer">
    <div class="card-head"><h3>${t('暂停站点')}</h3><button class="ghost tiny" data-act="toggle-paused-sites">${t('收起')}</button></div>
    <div class="keylist">${rows}</div>
  </div>`
}

/** 站点卡一次露出几个分组胶囊（其余折成「还有 N 个」） */
const GROUP_CHIP_LIMIT = 6

/** 哪几个站点卡已经被点开了全部分组（存 providerId）；不落库，刷新页面即复位 */
const openGroupChips = new Set()
/** 密钥面板里勾选的 Key id：批量删除用，重画面板后仍保留勾选 */
const keyChecked = new Set()

/** 免费页当前栏：'relay'（中转站免费模型）| 'platform'（平台积分） */
let freePane = 'relay'

/** 平台侧「手动添加」表单是否展开 */
let platformFormOpen = false

/** 正在等待授权的平台：{ platformId, authUrl, startedAt, elapsedMs, reason } */
let platformConnectPending = null
/** 取消标记：点「取消」后让轮询循环自己退出 */
let connectCancelled = false

/** 搜索框内容 */
const filters = { pricing: '', decision: '', benchmark: '', gwlog: '' }

// 协议探查 tab 的两个视图（顶栏胶囊切换）：probe=测的主页面，records=历史大库
let protocolViewMode = 'probe'

function setProtocolViewMode(mode, { resetStore = false } = {}) {
  protocolViewMode = mode
  const probeView = $('#view-protocol')
  const recordsView = $('#view-protocol-records')
  if (probeView) probeView.hidden = mode !== 'probe'
  if (recordsView) recordsView.hidden = mode !== 'records'
  document.querySelectorAll('#protocol-top-seg [data-protocol-view]').forEach((button) => {
    button.classList.toggle('active', button.dataset.protocolView === mode)
  })
  const meta = mode === 'records' ? { title: '协议记录', sub: '全部探查历史 · 筛选与自动清理' } : TAB_META.protocol
  const titleEl = $('#page-title')
  if (titleEl) titleEl.textContent = meta.title
  if (activeTab === 'protocol') setPageSub(meta.sub)
  // 顶栏文案刚被改成中文，得自己过一遗翻译（setTab 里的 translateDom 发生在这之前）
  translateDom($('.topbar-left') || document.body)
  if (mode === 'records') {
    // 记录视图永远对应完整大库：resetStore=true 时重置筛选
    ensureProtocolRecordsView(recordsView, { resetFilters: resetStore })
    translateDom(recordsView || document.body)
  }
  if (location.hash !== '#protocol') history.replaceState(null, '', '#protocol')
}

const TAB_META = {
  overview: { title: '概览', sub: '当前状态一眼看完' },
  monitor: { title: '站点', sub: '余额趋势、倍率变动与站点管理' },
  free: { title: '免费', sub: '免费额度与平台积分，不参与付费比价' },
  pricing: { title: '比价', sub: '同一模型跨站对比' },
  route: { title: '路由', sub: '实时 · 网关正在做的决定' },
  decision: { title: '智能决策', sub: '候选排序与手动调整' },
  priceboard: { title: '数据比价', sub: '同一模型到底哪家实惠' },
  probes: { title: '探针', sub: '指纹 / 截断 / 计费 / 缓存' },
  protocol: { title: '能力探查', sub: '关键能力是否完整 · 协议原生还是翻译层 · 逐项明细' },
  gateway: { title: '网关', sub: '一个入口接管全部流量' },
  usage: { title: '用量', sub: '按 Key / 模型 / 站点统计' },
  channels: { title: '渠道状态', sub: '各站公布的渠道健康、近 60 次探测与缓存表现' },
  benchmark: { title: '基准价', sub: '倍率换算的参照物' },
  // 诊断系统 = 报错归因 + 异常诊断 + 一键体检 + 空回合守卫（同一件事的四个视角，
  // 不分两个侧边栏入口：它们是同一份台账的不同切面，分开了用户要在两页来回对）
  diagnosis: { title: '诊断系统', sub: '报错归因 · 异常体检 · 空回合守卫 · 故障上报' },
}

function setPageSub(text) {
  const el = $('#page-sub')
  if (el) el.textContent = text || ''
}

/**
 * 只有当前页才能改顶栏副标题。
 * render() 会把所有页面重画一遍，如果各页都无条件 setPageSub，
 * 最后跑的那个（用量页）会抢走别人的副标题。
 */
function setPageSubFor(tab, text) {
  if (activeTab === tab) setPageSub(text)
}

function setTab(name) {
  // 支持二级 hash：#free/relay、#free/platform
  const [tabPart, panePart] = String(name || '').split('/')
  if (tabPart === 'free' && ['relay', 'platform'].includes(panePart)) freePane = panePart
  name = tabPart === 'providers' ? 'monitor' : tabPart // 旧书签 #providers 落到合并后的站点页
  if (name === 'pricing') name = 'decision' // 旧书签 #pricing：比价页已并入智能决策

  // 「使用说明」不在侧边栏里，但 #help 要能直接打开（弹窗里那个「在新页面打开」链接）
  if (name === 'help') {
    activeTab = 'help'
    document.querySelectorAll('#nav button').forEach((b) => b.classList.remove('active'))
    for (const tabName of [...TABS, ...HIDDEN_TABS]) {
      const el = $(`#view-${tabName}`)
      if (el) el.hidden = true
    }
    const help = $('#view-help')
    if (help) help.hidden = false
    const seg = $('#protocol-top-seg')
    if (seg) seg.hidden = true
    const titleEl = $('#page-title')
    if (titleEl) titleEl.textContent = '使用说明'
    setPageSub('这个工具怎么用、为什么这么设计')
    translateDom($('.topbar-left') || document.body)
    if (location.hash !== '#help') history.replaceState(null, '', '#help')
    return
  }

  if (!TABS.includes(name)) name = 'overview'
  activeTab = name
  const topSeg = $('#protocol-top-seg')
  if (topSeg) topSeg.hidden = name !== 'protocol'
  document.querySelectorAll('#nav button').forEach((b) => b.classList.toggle('active', b.dataset.tab === name))
  for (const tabName of [...TABS, ...HIDDEN_TABS]) {
    const el = $(`#view-${tabName}`)
    if (el) el.hidden = tabName !== name
  }
  // 从 #help 点回侧边栏时要顺手把说明页收掉，否则它会一直盖在上面
  const helpView = $('#view-help')
  if (helpView) helpView.hidden = true
  const meta = TAB_META[name]
  const titleEl = $('#page-title')
  if (titleEl) titleEl.textContent = meta.title
  setPageSub(meta.sub)
  translateDom($('.topbar-left') || document.body)
  const nextHash = name === 'free' ? `#free/${freePane}` : `#${name}`
  if (location.hash !== nextHash) history.replaceState(null, '', nextHash)
  // 初始化时 render() 早于 setTab()，那时 freePane 还是默认值；
  // 从 URL 直接打开 #free/platform 需要在这里补一次重绘。
  if (name === 'free') {
    renderFree()
    // 重绘发生在 render() 的 translateDom 之后，得自己补一次翻译
    translateDom($('#view-free') || document.body)
  }
  // 路由页：进页就接上活动流。
  //
  // 为什么必须在这里显式连一次：首次 render() 发生在 setTab() **之前**，
  // 那时 #view-route 还是 hidden，renderRoute 里的 routePaint/routeConnect
  // 会走「不可见就没收」的分支，于是第一次点进路由页永远是「未连接」，
  // 得点第二次才连上（实测踩到）。切页时补这一次连接就干净了。
  if (name === 'route') {
    loadRouteView().then((m) => {
      m.bindRouteView({ state, t, esc, icon, $ })
      m.routeConnect()
      m.routePaint()
    }).catch(() => {})
  }
  // 网关页：进页就把「最近请求」明细拉一次。
  // 与路由页同一个坑：首次 render() 在 setTab() 之前，那时 #view-gateway 还是
  // hidden，loadGatewayLog 的可见性守卫会直接返回——不补这次，直接打开
  // #gateway 要等下一轮 15 秒轮询才有明细（实测踩到）。
  if (name === 'gateway') void loadGatewayLog()
  // 离开路由页时断掉长连接（别让后台一直挂着）
  else if (routeViewMod) {
    routeViewMod.routeDisconnect()
  }

  // 监控数据比 state 重，按需拉：第一次进这个页才请求。
  // 切回站点页时补一次胶囊量高：首次 render 发生在这个 view 还 hidden 的时候，
  // 量出来是 0，胶囊会暂时被 90px 窗口裁掉、没有「还有 N 个」，等下一次重绘才恢复。
  if (name === 'monitor') {
    // 先同步量一次（此时 view 已取消 hidden），再补一次防字体/布局晚到
    const chipsHost = $('#monitor-sites-host')
    if (chipsHost) fitGroupChips(chipsHost)
    refitGroupChipsSoon(chipsHost || document)
    if (!monitorData) void loadMonitor(monitorDays)
  }
  // 数据比价：首次 render() 时这个 view 还是 hidden，数据到了也不会重画自己，
  // 于是切进来会一直停在「正在统计…」等下一轮 15 秒轮询。进页就重画一次。
  if (name === 'priceboard') {
    renderPriceBoard()
    translateDom($('#view-priceboard') || document.body)
    void ensurePriceBoard()
  }
  // 诊断系统页按需拉：结论、账本、故障上报、空回合守卫四份数据
  if (name === 'diagnosis') {
    void loadDiagnosis()
    void loadDiagnostics()
  }
  // 协议探查也是按需拉：目标列表和记录在每次进页时刷新（站点页加的 Key 才能立刻看到）
  // 用量面板：进页就重画一次，副标题（区间 · 请求数 · token）才跟得上当前区间。
  // 进度量页时 render() 已经跑过一轮，但那时 activeTab 还不是 'usage'，
  // setPageSubFor 会把它跳过——副标题会一直停在 TAB_META 的静态文案上
  if (name === 'usage') {
    renderUsage()
    translateDom($('#view-usage') || document.body)
    // 首次进页 / 还没有费用与明细时补拉一次：state.usage 只有聚合，没有费用和端点
    if (!usageData || !usageData.cost) {
      void loadUsageData()
        .then(() => {
          renderUsage()
          translateDom($('#view-usage') || document.body)
        })
        .catch(() => {})
    }
  }
  if (name === 'channels') {
    scheduleChannelsAutoRefresh()
    if (!channelsData) {
      if (!channelsLoading) void loadChannels()
    } else if (!channelsLoading && Date.now() - channelsFetchedAt > 10_000) {
      // 已有上一轮数据先画出来，再静默拉一次最新；不把整页换成「正在读取」
      void loadChannels({ silent: true })
    }
    renderChannels()
    translateDom($('#view-channels') || document.body)
  }
  if (name === 'decision' || name === 'probes') {
    void ensureDecisionChannelMetrics()
  }
  if (name === 'protocol') {
    setProtocolViewMode(protocolViewMode, { resetStore: false })
    if (protocolViewMode === 'probe') {
      ensureProtocolView($(`#view-protocol`))
      translateDom($('#view-protocol') || document.body)
    }
  }
}

// 浏览器前进/后退只改 hash，不会触发任何渲染——没有这条监听，地址变了页面不动
window.addEventListener('hashchange', () => {
  const next = location.hash.replace('#', '') || 'providers'
  // 免费页暂藏：#free/xxx 是历史书签，落到概览（别停在原页，也别报错）
  if ((next === 'free' || next.startsWith('free/')) && !TABS.includes('free')) {
    setTab('overview')
    return
  }
  if (next !== activeTab && next !== `free/${freePane}`) setTab(next)
})

// 顶栏胶囊：探查页 ↔ 记录页。点「协议记录」永远重置到完整大库
 document.querySelectorAll('#protocol-top-seg [data-protocol-view]').forEach((button) => {
  button.addEventListener('click', () => {
    setProtocolViewMode(button.dataset.protocolView, {
      resetStore: button.dataset.protocolView === 'records',
    })
  })
})

// 点花费菜单以外的地方收起它
document.addEventListener('click', (event) => {
  const menu = $('#top-spend-menu')
  if (!menu || menu.hidden) return
  if (event.target.closest('.top-spend-wrap')) return
  closeSpendMenu()
})

/**
 * 从账单核对：只读比对，不写库。
 * 结果同时写进 pricingToolCache，切去别的页签再切回来不会丢。
 */
/**
 * 账单核对结果渲染。
 * 默认只显示「本站网关派过」的行：站点账单是账号维度的，同一把 Key 被别的
 * 客户端使用也会记进来，全量展示会把别人的消费当成自己的问题。
 */
function billReportHtml(res, days) {
  const gwOnly = $('#calib-gateway-only') ? $('#calib-gateway-only').checked : true
  // 同一分组的同一条供给可能有多把 Key 各占一行，账单数字完全一样；按 模型+分组 去重
  const seen = new Set()
  const models = (res.models || []).filter((m) => {
    const key = `${m.group || ''}\x01${m.modelKey || ''}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  const used = models.filter((m) => (m.gatewayRequests || 0) > 0)
  const visible = gwOnly ? used : models
  const threshold = res.thresholdPct
  const isBad = (m) =>
    (m.inPct !== null && m.inPct !== undefined && Math.abs(m.inPct) > threshold) ||
    (m.outPct !== null && m.outPct !== undefined && Math.abs(m.outPct) > threshold)
  const badCount = visible.filter(isBad).length
  const unit = (models.find((m) => m.billedUnit && m.billedUnit !== 'unknown') || {}).billedUnit || 'unknown'
  const diffCell = (pct) =>
    pct === null || pct === undefined
      ? '<span class="calib-diff is-none">—</span>'
      : `<span class="calib-diff ${Math.abs(pct) > threshold ? 'is-bad' : 'is-ok'}">${pct > 0 ? '+' : ''}${pct}%</span>`
  const rows = visible
    .slice(0, 60)
    .map((m) => `<tr${isBad(m) ? ' class="is-bad"' : ''}>
        <td class="calib-model">${esc(m.modelKey)}</td>
        <td><span class="calib-group" title="${esc(m.group ? (groupDisplay(m.providerId || res.providerId, m.group) || '默认') : '默认')}">${esc(m.group ? (groupDisplay(m.providerId || res.providerId, m.group) || '默认') : '默认')}</span></td>
        <td class="num">${m.listedIn ?? '—'}</td>
        <td class="num">${m.billedIn ?? '—'}</td>
        <td class="num">${m.billedInCny === null || m.billedInCny === undefined ? '—' : m.billedInCny}</td>
        <td class="num">${diffCell(m.inPct)}</td>
        <td class="num">${diffCell(m.outPct)}</td>
        <td class="num">${m.discount === null || m.discount === undefined ? '—' : Number(m.discount).toFixed(3)}</td>
        <td class="num">${m.gatewayRequests ?? 0}</td>
        <td class="num">${m.requests ?? '—'}</td>
      </tr>`)
    .join('')
  const withRate = models.find((m) => m.rateSource)
  const chips = [
    visible.length
      ? badCount
        ? `<span class="calib-chip is-bad">${t('差异超 {p}%：{n} 条', { p: threshold, n: badCount })}</span>`
        : `<span class="calib-chip is-ok">${t('差异都在 {p}% 以内', { p: threshold })}</span>`
      : '',
    `<span class="calib-chip">${t('本站网关用过')} <b>${used.length}</b> / ${t('站账单')} <b>${models.length}</b> ${t('行')}</span>`,
    `<span class="calib-chip">${t('证据截至')} <b>${esc(res.lastDay || t('未知'))}</b></span>`,
    res.stale ? `<span class="calib-chip is-warn">${t('证据已过期，不是现状')}</span>` : '',
    withRate ? `<span class="calib-chip">${t('换算')} ${esc(withRate.rateSource)} ×${withRate.rate}</span>` : '',
    res.unitBlocked ? `<span class="calib-chip is-warn">${esc(res.unitReason || t('账单单位无法换算'))}</span>` : '',
  ].join('')
  const emptyNote = gwOnly
    ? t('本站网关最近 {days} 天没有派过这些供给；取消「只看本站网关用过的」可以看整站账单（可能包含同账号其他客户端的用量）。', { days: res.days || days })
    : t('这个站最近 {days} 天的账单里，没有能和本站供给对上的记录。', { days: res.days || days })
  const table = rows
    ? `<div class="calib-table-wrap"><table class="calib-table">
        <thead><tr>
          <th>${t('模型')}</th><th>${t('分组')}</th>
          <th class="num">${t('标价 in')}<span class="th-unit">CNY/Mtok</span></th>
          <th class="num">${t('实付 in')}<span class="th-unit">${esc(unit)}/Mtok</span></th>
          <th class="num">${t('实付≈CNY')}<span class="th-unit">CNY/Mtok</span></th>
          <th class="num">${t('输入差异')}</th><th class="num">${t('输出差异')}</th>
          <th class="num">${t('折扣')}</th>
          <th class="num">${t('本站请求')}</th><th class="num">${t('站点请求')}</th>
        </tr></thead>
        <tbody>${rows}</tbody>
      </table></div>`
    : `<p class="calib-note">${emptyNote}</p>`
  return `${chips ? `<div class="calib-summary">${chips}</div>` : ''}${table}
    <p class="calib-note">${t('站点账单是账号维度：同一把 Key 被其他客户端使用也会记进来。「本站请求」是本网关同窗口实际派过的次数，默认只显示大于 0 的行；标红只看标价与实付是否超阈值，输入、输出分开判断。')}</p>`
}

async function runBillCalibrate() {
  const providerId = ($('#calib-provider') || {}).value || ''
  const days = ($('#calib-days') || {}).value || '7'
  const box = $('#calib-result')
  if (!box) return
  if (!providerId) {
    box.innerHTML = '<p class="hint">先选一个站点。</p>'
    return
  }
  const btn = $('#btn-calibrate')
  const pid = pricingToolCache.providerId
  const remember = (html) => {
    // 请求期间换了站点：旧站点的结果不写进新面板
    if (pricingToolCache.providerId !== pid) return
    pricingToolCache.bill = html
    // 切过页签的话，开始时拿到的 box 已经被重建替换；写之前重新找当前这份
    const live = $('#calib-result')
    if (live) live.innerHTML = html
  }
  if (btn) btn.disabled = true
  remember('<p class="hint">正在比对…</p>')
  try {
    const res = await api('GET', `/api/price-calibrate?providerId=${encodeURIComponent(providerId)}&days=${encodeURIComponent(days)}`)
    if (!res.ok) {
      remember(`<p class="hint">${esc(res.reason || '比对失败')}</p>`)
      return
    }
    if (pricingToolCache.providerId !== pid) return
    pricingToolCache.billData = res
    remember(billReportHtml(res, days))
  } catch (error) {
    remember(`<p class="hint">${esc(error.message || '比对失败')}</p>`)
  } finally {
    if (btn) btn.disabled = false
  }
}

// 切换「只看本站网关用过的」：用已拉到的结果就地重排，不重新请求
document.addEventListener('change', (event) => {
  if (!event.target || event.target.id !== 'calib-gateway-only') return
  const res = pricingToolCache.billData
  if (!res) return
  const html = billReportHtml(res, res.days)
  pricingToolCache.bill = html
  const live = $('#calib-result')
  if (live) live.innerHTML = html
})

// 一键校准：只读比对，不写库
document.addEventListener('click', async (event) => {
  const btn = event.target.closest && event.target.closest('#btn-calibrate')
  if (!btn) return
  await runBillCalibrate()
})

// 点语言菜单以外的地方收起它
document.addEventListener('click', (event) => {
  const menu = $('#lang-menu')
  if (!menu || menu.hidden) return
  if (event.target.closest('.lang-wrap')) return
  closeLangMenu()
})

// 点通知面板以外的地方收起它
document.addEventListener('click', (event) => {
  const panel = $('#notify-panel')
  if (!panel || panel.hidden) return
  if (event.target.closest('.notify-wrap')) return
  panel.hidden = true
})

document.addEventListener('keydown', (event) => {
  // 探针行与联系卡是 div/tr 挂 data-act，键盘进不去——Tab 聚焦后 Enter/空格等效点击
  if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof HTMLElement) {
    const activatable = event.target.closest?.('[data-act][tabindex="0"], .contact-card[role="button"]')
    if (activatable) {
      event.preventDefault()
      activatable.click()
      return
    }
  }
  if (event.key !== 'Escape') return
  closeLangMenu()
  for (const id of ['help-modal', 'contact-modal', 'group-modal', 'pf-accounts-modal', 'add-provider-modal', 'prov-modal', 'login-modal', 'longterm-modal', 'usage-detail']) {
    const modal = document.getElementById(id)
    if (modal && !modal.hidden) modal.hidden = true
  }
  stopBrowserLoginPoll()
  // 动态创建的诊断弹窗与通知面板也一并收起
  document.getElementById('diagnose-box')?.remove()
  const notify = $('#notify-panel')
  if (notify && !notify.hidden) notify.hidden = true
  // 分组模型抽屉也是悬浮层，Esc 一并收
  closeGroupModels()
  // 详细用量弹窗有自己的状态（拉过的数据），关的时候顺手清掉
  if (usageDetail) closeUsageDetail()
})

document.addEventListener('click', async (event) => {
  if (event.target.closest('#lang-btn')) {
    const wrap = document.querySelector('.lang-wrap')
    const menu = $('#lang-menu')
    if (!wrap || !menu) return
    menu.hidden = !menu.hidden
    wrap.classList.toggle('open', !menu.hidden)
    return
  }
  if (event.target.closest('[data-act="set-lang"]')) {
    setLang(event.target.closest('[data-act="set-lang"]').dataset.lang)
    closeLangMenu()
    return
  }
  if (event.target.closest('#theme-btn')) {
    const root = document.documentElement
    const next = root.dataset.theme === 'dark' ? 'light' : 'dark'
    if (next === 'dark') root.dataset.theme = 'dark'
    else root.removeAttribute('data-theme')
    try {
      localStorage.setItem(THEME_KEY, next)
    } catch {
      /* 忽略 */
    }
    paintThemeButton()
    return
  }
  if (event.target.closest('[data-act="toggle-sidebar"]')) {
    const sidebar = document.querySelector('.sidebar')
    if (!sidebar) return
    sidebar.classList.toggle('collapsed')
    try {
      localStorage.setItem(SIDEBAR_KEY, sidebar.classList.contains('collapsed') ? '1' : '0')
    } catch {
      /* 忽略 */
    }
    paintSidebarButton()
    return
  }

  if (event.target.closest('#notify-btn')) {
    const panel = $('#notify-panel')
    if (!panel) return
    panel.hidden = !panel.hidden
    if (!panel.hidden) void openNotifyPanel()
    return
  }
  // 面板头部的 通知 / 告警 页签：切到哪栏就看哪栏，顺手把那栏标成已读
  const notifyTabBtn = event.target.closest('[data-notify-tab]')
  if (notifyTabBtn) {
    const next = notifyTabBtn.dataset.notifyTab
    if ((next === 'notif' || next === 'alerts') && next !== notifyTab) {
      notifyTab = next
      renderNotifications()
      if (next === 'alerts') void markAlertsReadRemote()
      else markNotifsRead()
    }
    return
  }
  if (event.target.closest('[data-act="mark-read"]')) {
    if (notifyTab === 'alerts') void markAlertsReadRemote()
    else markNotifsRead()
    return
  }

  if (event.target.closest('[data-act="show-contact"]')) {
    renderContacts()
    const modal = $('#contact-modal')
    if (modal) modal.hidden = false
    return
  }
  if (event.target.closest('[data-act="close-contact"]')) {
    const modal = $('#contact-modal')
    if (modal) modal.hidden = true
    return
  }
  const contactCard = event.target.closest('.contact-card')
  if (contactCard) {
    const value = contactCard.dataset.value || ''
    if (contactCard.dataset.act === 'copy-contact') {
      await copyWithFeedback(value, '已复制到剪贴板', '手动复制')
    } else if (/^https?:\/\//i.test(value)) {
      window.open(value, '_blank', 'noopener,noreferrer')
    } else if (value) {
      await copyWithFeedback(value, '已复制到剪贴板', '手动复制')
    }
    return
  }

  if (event.target.closest('[data-act="show-help"]')) {
    openHelpModal()
    return
  }
  if (event.target.closest('[data-act="close-help"]')) {
    const modal = $('#help-modal')
    if (modal) modal.hidden = true
    return
  }
  const tocItem = event.target.closest('.toc-item')
  if (tocItem) {
    const el = document.getElementById(tocItem.dataset.target)
    const content = $('#help-content')
    if (el && content) {
      const top = el.getBoundingClientRect().top - content.getBoundingClientRect().top + content.scrollTop
      content.scrollTo({ top: Math.max(top - 14, 0), behavior: 'smooth' })
      document.querySelectorAll('.toc-item').forEach((b) => b.classList.toggle('active', b === tocItem))
    }
    return
  }

  const goto = event.target.closest('[data-goto]')
  if (goto) {
    setTab(goto.dataset.goto)
    return
  }

  // 右窄栏：点卡片头上的箭头收起/展开倍率变动、上游公告
  const foldBtn = event.target.closest('[data-act="flow-toggle"]')
  if (foldBtn) {
    const key = foldBtn.dataset.flow
    if (key === 'changes' || key === 'notices') {
      flowFold[key] = !flowFold[key]
      try {
        localStorage.setItem(FLOW_FOLD_KEY, JSON.stringify(flowFold))
      } catch {
        /* 记不住就算了，本次会话内仍然生效 */
      }
      renderMonitor()
      translateDom($('#view-monitor') || document.body)
    }
    return
  }

  // 花费小框：点开选今天/本周/本月
  if (event.target.closest('#top-spend')) {
    const menu = $('#top-spend-menu')
    if (menu) {
      menu.hidden = !menu.hidden
      document.querySelector('.top-spend-wrap')?.classList.toggle('open', !menu.hidden)
    }
    return
  }
  const spendItem = event.target.closest('[data-spend-range]')
  if (spendItem) {
    const next = spendItem.dataset.spendRange
    if (SPEND_RANGES.some((r) => r.key === next)) {
      if (next !== spendRange) {
        spendRange = next
        paintSpendMenu()
        paintTopSpend()
      }
    }
    closeSpendMenu()
    return
  }

  // 暂停站点抽屉：和翻页控件同一行，暂停站不再混在正常列表里
  if (event.target.closest('[data-act="toggle-paused-sites"]')) {
    pausedSitesOpen = !pausedSitesOpen
    refreshSiteCards()
    return
  }

  // 站点卡分页
  const sitePageBtn = event.target.closest('[data-act="site-page"]')
  if (sitePageBtn) {
    sitePage = Number(sitePageBtn.dataset.page) || 1
    refreshSiteCards()
    return
  }

  // 「新增站点」：弹窗里填（原来滚到底部表单，13 张卡之后要翻很久才找得到）
  if (event.target.closest('[data-act="add-provider"]')) {
    openAddProvider()
    return
  }
  if (event.target.closest('[data-act="close-add-provider"]')) {
    closeAddProvider()
    return
  }
  // 识别系别：带令牌探测（匿名不通的站，带令牌再试一次往往就能识别）
  if (event.target.closest('[data-act="detect-kind"]')) {
    const providerId = event.target.closest('[data-provider]')?.dataset.provider
      || event.target.closest('[data-chart-ctx]')?.dataset.provider
      || (event.target.closest('.prov-card')?.dataset.provider)
    if (!providerId) return
    await withBusy(event.target.closest('[data-act="detect-kind"]'), async () => {
      state = await api('POST', `/api/providers/${providerId}/detect-kind`, {})
      render()
      const r = state.kindResult
      if (r?.kind === 'unknown') {
        toast(`没能识别系别：${r.evidence}`, true)
      } else {
        toast(`识别为 ${r.kind} 系（${r.evidence}）`)
      }
    })
    return
  }

  const provPanelBtn = event.target.closest('[data-act="prov-panel"]')
  if (provPanelBtn) {
    openProvPanel(provPanelBtn, provPanelBtn.dataset.panel === 'rates' ? 'rates' : 'keys')
    return
  }

  if (event.target.closest('[data-act="close-prov-panel"]')) {
    closeProvPanel()
    return
  }

  // 余额告警条里的站名：滚到他那张站点卡，并闪一下边框——
  // 告警条只给结论，具体要充值/换主站还是得看卡
  const alarmSiteBtn = event.target.closest('[data-balance-alarm-site]')
  if (alarmSiteBtn) {
    const pid = alarmSiteBtn.dataset.balanceAlarmSite
    const card = [...document.querySelectorAll('#monitor-sites-host [data-provider]')]
      .find((el) => el.dataset.provider === pid)
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' })
      card.classList.remove('is-flash')
      // 强制重排，否则连续点同一张卡第二次不会重播动画
      void card.offsetWidth
      card.classList.add('is-flash')
      setTimeout(() => card.classList.remove('is-flash'), 1600)
    }
    return
  }

  // 「只采这个站」：顶部 chips 和站点卡都挂着这个属性
  const monitorProviderBtn = event.target.closest('[data-monitor-provider]')
  if (monitorProviderBtn) {
    const providerId = monitorProviderBtn.dataset.monitorProvider
    await withBusy(monitorProviderBtn, async () => {
      const res = await api('POST', '/api/monitor/collect', { providerId, days: monitorDays })
      monitorData = res
      renderMonitor()
      translateDom($('#view-monitor') || document.body)
      toast('这个站采完了')
    })
    return
  }

  const rangeBtn = event.target.closest('[data-range]')
  if (rangeBtn) {
    const days = Number(rangeBtn.dataset.range)
    // 从自定义切回预设：清掉自定义区间，否则查询串仍走 from/to
    const wasCustom = Boolean(usageCustom?.from)
    if (days === usageRange && usageData && !wasCustom) return
    await withBusy(rangeBtn, async () => {
      usageCustom = null
      usageRange = days
      await loadUsageData(days)
      renderUsage()
      // renderUsage 内部不走 t()，英文界面下靠这层 DOM 翻译兜底
      translateDom($('#view-usage') || document.body)
    })
    return
  }

// 花费卡的时间段切换：三个区间后端一次算好，这里只重渲染，不重新拉数据
const overviewSpendBtn = event.target.closest('[data-overview-spend]')
if (overviewSpendBtn) {
  const next = overviewSpendBtn.dataset.overviewSpend
  if (next && next !== overviewSpendRange) {
    overviewSpendRange = next
    renderOverview()
    translateDom($('#view-overview') || document.body)
  }
  return
}

const overviewTokenBtn = event.target.closest('[data-overview-token]')
if (overviewTokenBtn) {
  const next = overviewTokenBtn.dataset.overviewToken
  if (next && next !== overviewTokenRange) {
    overviewTokenRange = next
    renderOverview()
    translateDom($('#view-overview') || document.body)
  }
  return
}

const overviewDaysBtn = event.target.closest('[data-overview-days]')
if (overviewDaysBtn) {
  const days = Number(overviewDaysBtn.dataset.overviewDays)
  if (days === overviewDays && overviewMonitor) return
  overviewDays = days
  loadOverviewMonitor(true)
  return
}

const chartSiteBtn = event.target.closest('[data-chart-site]')
if (chartSiteBtn) {
  const next = chartSiteBtn.dataset.chartSite
  if (next && next !== chartSite) {
    chartSite = next
    renderOverview()
    translateDom($('#view-overview') || document.body)
  }
  return
}

  // 点在看板结论句以外的地方 → 收起模型下拉，别让它一直挂着挡住下面的卡
  if (headlineModelsOpen && !event.target.closest('.headline')) {
    headlineModelsOpen = false
    renderOverview()
    translateDom($('#view-overview') || document.body)
  }

  const tab = event.target.closest('[data-tab]')
  if (tab) {
    setTab(tab.dataset.tab)
    return
  }

  // 列设置下拉点别处收起：点到别的弹层/按钮上也要收，但点在本组内不动
  //（「列设置」按钮自己的开合由 data-act="colmenu" 分支处理）
  for (const pop of document.querySelectorAll('.colmenu-pop:not([hidden])')) {
    if (!pop.parentElement.contains(event.target)) {
      pop.hidden = true
      if (pop.parentElement?.querySelector('[data-probe-filter-menu]')) probeFilterOpen = false
    }
  }

  const actionButton = event.target.closest('[data-act]')
  if (!actionButton) return
  const action = actionButton.dataset.act
  const card = actionButton.closest('[data-provider]')
  const providerId = card?.dataset.provider

  // 阈值数字就地编辑：点一下变输入框，回车/失焦保存，Esc 取消，留空不动。
  // 阈值全局只有一条（settings.balanceWarnUsd），单位是**真实人民币**——
  // 与卡片上显示的金额同一单位，所以输入什么就存什么，不再按站点单价折回去
  if (action === 'edit-warn') {
    const raw = Number(state.settings.balanceWarnUsd ?? state.settings.balanceWarnCny) || 0
    const input = document.createElement('input')
    input.type = 'number'
    input.step = '0.01'
    input.min = '0'
    input.className = 'inline-num-edit'
    input.value = raw > 0 ? String(Math.round(raw * 100) / 100) : ''
    input.title = t('回车保存，Esc 取消；留空 = 不改')
    actionButton.replaceWith(input)
    input.focus()
    input.select()
    // Enter 直接调 commit，不押在 blur 上（blur 在某些环境不可靠）；blur 只作点击别处时的兜底，
    // done 防重入：Enter 已保存后 blur 再触发也不会重复 PATCH
    let saving = false
    let done = false
    const commit = async () => {
      if (done || saving) return
      const v = input.value.trim()
      if (v === '') { done = true; render(); return }
      const n = Number(v)
      if (!Number.isFinite(n) || n < 0) { done = true; toast('阈值不能是负数', true); render(); return }
      saving = true
      try {
        const usd = Math.round(n * 100) / 100
        state = await api('PATCH', '/api/settings', { balanceWarnUsd: usd })
        done = true
        await loadMonitor(monitorDays)
        render()
        toast(usd === 0 ? '余额告警已关闭' : '余额告警阈值已保存')
      } catch (error) {
        done = true
        toast(error.message, true)
        render()
      }
    }
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commit() }
      if (e.key === 'Escape') { done = true; render() }
    })
    input.addEventListener('blur', () => { if (!done) commit() })
    return
  }

  // 「自定义」：展开起止日期输入（先只展开，不查；查询按钮再拉数据）
  if (action === 'usage-custom-toggle') {
    const today = todayKey()
    usageCustom = usageCustom?.from
      ? { from: usageCustom.from, to: usageCustom.to, open: !usageCustom.open }
      : { from: '', to: today, open: true }
    renderUsage()
    translateDom($('#view-usage') || document.body)
    return
  }

  if (action === 'usage-custom-cancel') {
    // 取消：回到原区间。已经用自定义查过就保留那次结果，只收起输入框
    usageCustom = usageCustom?.from
      ? { from: usageCustom.from, to: usageCustom.to, open: false }
      : null
    renderUsage()
    translateDom($('#view-usage') || document.body)
    return
  }

  if (action === 'usage-custom-apply') {
    const view = $('#view-usage')
    const from = view?.querySelector('[data-usage-custom="from"]')?.value || ''
    const to = view?.querySelector('[data-usage-custom="to"]')?.value || ''
    if (!from || !to) {
      toast(t('起止日期都要填'), true)
      return
    }
    await withBusy(actionButton, async () => {
      usageCustom = { from, to, open: true }
      try {
        await loadUsageData()
      } catch (error) {
        usageCustom = null
        throw error
      }
      renderUsage()
      translateDom($('#view-usage') || document.body)
    })
    return
  }

  // 清空用量统计：只清 usage.json 的汇总（按天 / Key / 模型 / 站点），
  // 决策日志（最近请求表）与站点 / Key 都不动。服务端返回重置后的完整 state
  if (action === 'usage-clear') {
    if (!confirm(t('清空全部用量统计？此操作不可恢复。'))) return
    await withBusy(actionButton, async () => {
      // 必须带个空对象：api() 只有在有 body 时才带 Content-Type，
      // 裸 POST 会被服务端当「非 JSON 请求体」拒掉
      state = await api('POST', '/api/usage/reset', {})
      // 清空后回默认区间：自定义区间是上次看的窗口，留着只会让人以为没清干净
      usageData = null
      usageCustom = null
      usageRange = 30
      render()
      toast(t('用量统计已清空'))
    })
    return
  }

  // 站点原始账单：折叠开关与手动同步。同步是纯读站点后台（不打模型请求），
  // 不烧 token，所以不用二次确认
  if (action === 'ledger-toggle') {
    ledgerOpen = !ledgerOpen
    renderUsage()
    translateDom($('#view-usage') || document.body)
    return
  }

  if (action === 'ledger-sync') {
    await syncSiteLedger()
    return
  }

  // 治折后价：会真的改台账价格，所以要确认一次
  if (action === 'ledger-heal') {
    if (
      !confirm(
        t(
          '用账单反推出的站点原价，纠正「输入框存了折后价」的供给？\n\n只会改能精确对上账的行（现值 ≈ 原价 × 倍率），你手改过的价格一律不动。改完可以再点一次同步核对。',
        ),
      )
    )
      return
    await syncSiteLedger('', { healPrices: true })
    return
  }

  if (action === 'overview-issues-toggle') {    overviewIssuesOpen = !overviewIssuesOpen
    renderOverview()
    // renderOverview 内部不走 t()，英文界面下靠这层 DOM 翻译兜底
    translateDom($('#view-overview') || document.body)
    return
  }

  if (action === 'board-pick') {
    overviewBoard = actionButton.dataset.board || overviewBoard
    overviewBoardOpen = false
    renderOverview()
    translateDom($('#view-overview') || document.body)
    return
  }

  if (action === 'board-window') {
    overviewBoardWindow = actionButton.dataset.window || overviewBoardWindow
    overviewBoardOpen = false
    renderOverview()
    translateDom($('#view-overview') || document.body)
    return
  }

  if (action === 'board-more') {
    overviewBoardOpen = !overviewBoardOpen
    renderOverview()
    translateDom($('#view-overview') || document.body)
    return
  }

  // 看板结论句里的模型下拉：展开 / 收起
  if (action === 'toggle-headline-models') {
    headlineModelsOpen = !headlineModelsOpen
    renderOverview()
    translateDom($('#view-overview') || document.body)
    return
  }

  // 看板结论句的档位：只改这句话按什么算，路由/网关一概不动
  if (action === 'set-headline-mode') {
    const mode = actionButton.dataset.mode || ''
    if (!mode || mode === state.headlineMode) return
    try {
      state = await api('PATCH', '/api/settings', { headlineMode: mode })
      render()
      const label = (state.decisionModes || []).find((item) => item.key === mode)?.label || mode
      toast(t('看板结论句改按「{mode}」算（网关派活没变）', { mode: t(label) }))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  // 全场冠军行的档位：只改第二句按什么比，上面那句和路由一概不动
  if (action === 'set-champion-mode') {
    const mode = actionButton.dataset.mode || ''
    if (!mode || mode === state.championMode) return
    try {
      state = await api('PATCH', '/api/settings', { championMode: mode })
      render()
      const label = (state.decisionModes || []).find((item) => item.key === mode)?.label || mode
      toast(t('全场冠军改按「{mode}」算', { mode: t(label) }))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  // 选一个模型当结论句的主角（落库 settings.focusModel，不是只改眼前这一次）
  if (action === 'pick-headline-model') {
    const modelKey = actionButton.dataset.model || ''
    headlineModelsOpen = false
    if (!modelKey || modelKey === state.settings?.focusModel) {
      renderOverview()
      translateDom($('#view-overview') || document.body)
      return
    }
    try {
      state = await api('PATCH', '/api/settings', { focusModel: modelKey })
      render()
    } catch (error) {
      toast(error.message, true)
    }
  }

  if (action === 'open-usage-detail') {
    await openUsageDetail()
    return
  }

  if (action === 'usage-detail-range') {
    const days = Number(actionButton.dataset.days) || 7
    // 同一区间且已经拉到数据就不重复请求（连点不抖动）
    if (days === usageDetailDays && usageDetail) return
    await openUsageDetail(days)
    return
  }

  if (action === 'close-usage-detail') {
    closeUsageDetail()
    return
  }

  if (action === 'usage-detail-clear') {
    usageDetailFilter = { providerId: '', group: null, model: '' }
    // 小计在服务端从全量聚合算，筛选变了必须重拉
    void openUsageDetail(usageDetailDays)
    return
  }

  if (action === 'open-group-models') {
    // data-group 可能是空串（「未指定分组」那颗胶囊），所以取不到时默认为空串，
    // 不能用 falsy 判断「没有分组」
    const target = actionButton.dataset.provider || providerId
    if (!target) return
    openGroupModels(target, actionButton.dataset.group || '')
    return
  }

  if (action === 'open-key-models') {
    // Key 那行的「总 / 忽略 / 可用」：三颗数字各带一个 filter，弹窗里也是同一组切换
    const target = actionButton.dataset.provider || providerId
    const credentialId = actionButton.dataset.credential
    if (!target || !credentialId) return
    openKeyModels(target, credentialId, actionButton.dataset.filter || 'all')
    return
  }

  if (action === 'open-rate-check') {
    const providerId = actionButton.dataset.provider
    if (!providerId) return
    rateCheck = { providerId, data: null, error: '', loading: true, openGroup: '' }
    openModelsSheet({ kind: 'ratecheck', providerId })
    await loadRateCheck(providerId)
    return
  }

  if (action === 'open-site-catalog') {
    const providerId = actionButton.dataset.provider
    if (!providerId) return
    siteCatalog = { providerId, data: null, error: '', loading: true, openPlatform: '', openGroup: '', initialized: false }
    siteCatalogKeySelection.clear()
    openModelsSheet({ kind: 'catalog', providerId })
    await Promise.all([loadSiteCatalog(providerId), loadSiteCatalogKeyGroups(providerId)])
    return
  }

  if (action === 'catalog-reload') {
    if (siteCatalog.providerId) {
      await Promise.all([
        loadSiteCatalog(siteCatalog.providerId, { force: true }),
        loadSiteCatalogKeyGroups(siteCatalog.providerId),
      ])
    }
    return
  }

  if (action === 'catalog-pick-group-key') {
    const providerId = siteCatalog.providerId
    const name = actionButton.dataset.group || ''
    if (!providerId || !name) return
    if (siteCatalogKeySelection.has(name)) siteCatalogKeySelection.delete(name)
    else siteCatalogKeySelection.add(name)
    paintGroupModels()
    return
  }

  if (action === 'catalog-create-selected-keys') {
    const providerId = siteCatalog.providerId
    if (!providerId || siteCatalogKeySelection.size === 0) return
    if (!confirm(t('按所选分组在站点后台创建 Key？一组一把，建好后自动导入到本地；已有 Key 的分组会跳过。'))) return
    await withBusy(actionButton, async () => {
      try {
        const groups = [...siteCatalogKeySelection].map((name) => ({
          name,
          groupIds: (siteCatalogKeyGroups.groups.find((g) => g.name === name)?.groupIds) || [],
        }))
        const result = await api('POST', `/api/providers/${providerId}/create-group-keys`, { groups, concurrency: 2 })
        state = result && result.providers ? result : await api('GET', '/api/state')
        const r = result?.bulkKeyResult || {}
        siteCatalogKeySelection.clear()
        await Promise.all([loadSiteCatalog(providerId, { force: true }), loadSiteCatalogKeyGroups(providerId)])
        render()
        if (r.created === 0 && r.skippedReason) toast(r.skippedReason, true)
        else toast(t('已建 {created} 把，失败 {failed} 把', { created: r.created || 0, failed: r.failed || 0 }), Boolean(r.failed))
      } catch (error) {
        toast(error.message || String(error), true)
      }
    })
    return
  }

  if (action === 'catalog-pick-platform') {
    siteCatalog.openPlatform = actionButton.dataset.platform || ''
    siteCatalog.openGroup = ''
    siteCatalog.q = ''
    paintGroupModels()
    return
  }

  if (action === 'catalog-pick-group') {
    const group = actionButton.dataset.group || ''
    siteCatalog.openGroup = siteCatalog.openGroup === group ? '' : group
    paintGroupModels()
    return
  }

  if (action === 'catalog-toggle-platform') {
    const platform = actionButton.dataset.platform || ''
    siteCatalog.openPlatform = siteCatalog.openPlatform === platform ? '' : platform
    // 换平台就收起上一层的分组，第三层不会带着别家的分组名露出来
    siteCatalog.openGroup = ''
    paintGroupModels()
    return
  }

  if (action === 'catalog-toggle-group') {
    const key = `${actionButton.dataset.platform || ''}::${actionButton.dataset.group || ''}`
    siteCatalog.openGroup = siteCatalog.openGroup === key ? '' : key
    paintGroupModels()
    return
  }

  if (action === 'rate-check-reload') {
    if (rateCheck.providerId) await loadRateCheck(rateCheck.providerId, { force: true })
    return
  }

  if (action === 'rate-check-toggle') {
    const group = actionButton.dataset.group || ''
    rateCheck.openGroup = rateCheck.openGroup === group ? '' : group
    paintGroupModels()
    return
  }

  if (action === 'open-pricing-sheet') {
    // 站点卡「已定价 9 / 9」：点开看这站全部模型的定价情况，就地改价
    const target = actionButton.dataset.provider || providerId
    if (!target) return
    openPricingSheet(target, 'all')
    return
  }

  if (action === 'pricing-sheet-tab') {
    const tab = actionButton.dataset.pricingTab || 'pricing'
    pricingSheetTab = ['pricing', 'verify', 'bill'].includes(tab) ? tab : 'pricing'
    // 第一次点开工具页签就替用户读一次：只读请求，页签里立刻有内容；
    // 结果进 pricingToolCache，切走再切回不会重发请求，也不会又变空。
    let auto = ''
    if (pricingSheetTab === 'verify' && !pricingToolCache.verify) {
      pricingToolCache.verify = `<p class="hint">${t('正在读取校验目标…')}</p>`
      auto = 'verify'
    } else if (pricingSheetTab === 'bill' && !pricingToolCache.bill) {
      pricingToolCache.bill = `<p class="hint">${t('正在读取该站账单…')}</p>`
      auto = 'bill'
    }
    paintGroupModels()
    if (auto === 'verify') void calibPreviewRun()
    else if (auto === 'bill') void runBillCalibrate()
    return
  }

  if (action === 'pricing-sheet-filter') {
    if (!modelsSheet || modelsSheet.kind !== 'pricing') return
    modelsSheet.filter = actionButton.dataset.filter || 'all'
    paintGroupModels()
    return
  }

  if (action === 'edit-price-slot') {
    // 定价弹窗的三个数字（输入/输出/倍率）：点一下变输入框，回车/失焦保存，Esc 取消。
    // 语义与比价页一致：倍率填了按倍率走，清空按输入/输出单价走——pricingMode 是权威，
    // 所以改倍率必须连着它一起写，不能只改 ratio（见 core/pricing/pricing.js resolveOfferPrice）。
    const offerId = actionButton.dataset.offer
    const field = actionButton.dataset.field
    const offer =
      (state.offers || []).find((o) => o.id === offerId) ||
      pricingOffers.offers?.find((o) => o.id === offerId)
    if (!offerId || !field || !offer) return
    const input = document.createElement('input')
    input.type = 'number'
    input.step = field === 'ratio' ? '0.01' : '0.001'
    input.className = 'price-slot-input'
    const cur = offer[field]
    input.value = cur === null || cur === undefined ? '' : String(cur)
    input.title = t('回车保存，Esc 取消；留空 = 清空')
    actionButton.replaceWith(input)
    input.focus()
    input.select()
    // 提交逻辑自己发 PATCH，别让全局 change 委托再叠一层暂存
    input.addEventListener('change', (e) => e.stopPropagation())
    let done = false
    const commit = () => {
      if (done) return
      done = true
      const raw = input.value.trim()
      const value = raw === '' ? null : raw
      const prev = offer[field] === null || offer[field] === undefined ? null : String(offer[field])
      if (value === prev) {
        render()
        return
      }
      stagePriceEdit(offerId, field, value)
      if (field === 'ratio') stagePriceEdit(offerId, 'pricingMode', value === null ? 'manual' : 'ratio')
      void flushPriceEdits(offerId)
      render()
    }
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') { e.preventDefault(); commit() }
      if (e.key === 'Escape') { done = true; render() }
    })
    input.addEventListener('blur', () => { if (!done) commit() })
    return
  }

  if (action === 'key-models-filter') {
    if (!modelsSheet || modelsSheet.kind !== 'key') return
    openKeyModels(modelsSheet.providerId, modelsSheet.credentialId, actionButton.dataset.filter || 'all')
    return
  }

  if (action === 'close-group-models') {
    closeGroupModels()
    return
  }

  if (action === 'toggle-group-chips') {
    // 只重画站点卡，不重新拉数据：这是纯展示的展开/收起，不该触发一次网络请求
    const target = actionButton.dataset.provider || providerId
    if (!target) return
    if (openGroupChips.has(target)) openGroupChips.delete(target)
    else openGroupChips.add(target)
    refreshSiteCards()
    return
  }

  if (action === 'monitor-collect') {
    await withBusy(actionButton, async () => {
      const res = await api('POST', '/api/monitor/collect', { days: monitorDays })
      monitorData = res
      renderMonitor()
      translateDom($('#view-monitor') || document.body)
      const failed = (res.results || []).filter((row) => !row.ok)
      const synced = (res.results || []).reduce((sum, row) => sum + (Number(row.priceSynced) || 0), 0)
      if (failed.length > 0) toast(t('同步完成，{n} 个站有问题：{error}', { n: failed.length, error: failed[0].error }), true)
      else if (synced > 0) toast(t('同步完成，已按新倍率更新 {n} 条价格', { n: synced }))
      else toast('同步完成')
    })
    return
  }

  if (action === 'monitor-read-alerts' || action === 'monitor-read-announcements') {
    const path = action === 'monitor-read-alerts' ? '/api/monitor/alerts/read' : '/api/monitor/announcements/read'
    await withBusy(actionButton, async () => {
      monitorData = await api('POST', path, {})
      renderMonitor()
      translateDom($('#view-monitor') || document.body)
      toast('已全部标记为已读')
    })
    return
  }

  if (action === 'monitor-notice-site') {
    noticeSite = actionButton.dataset.site || 'all'
    renderMonitor()
    translateDom($('#view-monitor') || document.body)
    return
  }

  // 决策侧重：性价比 / 价格 / 首字速度 / 价速比。只改排序口径，准入规则不变
  if (action === 'set-affinity') {
    // 缓存亲和档位：改了立刻生效（下一个请求就按新档位判），不用重启
    const mode = actionButton.dataset.mode ?? ''
    const current = state.autoRoute?.affinity ?? ''
    if (mode === current) return
    try {
      state = await api('POST', '/api/auto-route/affinity', { mode })
      render()
      const label = mode === ''
        ? t('自动（缓存新鲜就钉住）')
        : ((state.affinityModes || []).find((m) => m.id === mode)?.label || mode)
      toast(t('亲和支持已切到「{label}」，下一单请求就按新档位判', { label }))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'forget-affinity') {
    try {
      state = await api('POST', '/api/auto-route/forget', {})
      render()
      toast(t('已清空对话记录。档位保留，下一单请求会重新选站'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'set-decision-mode') {
    const mode = actionButton.dataset.mode || ''
    if (!mode || mode === (state.decisionMode || state.settings?.decisionMode)) return
    try {
      state = await api('PATCH', '/api/settings', { decisionMode: mode })
      render()
      const label = (state.decisionModes || []).find((item) => item.key === mode)?.label || mode
      // 接管中切档：服务端会立刻按新档位强制重选一次（不受迟滞约束），
      // 「正在使用」跟着变——这事得告诉用户，不然以为切了没反应
      const tail = state.autoRoute?.enabled
        ? t('；自动路由接管中，已按新档位重选最优模型')
        : ''
      toast(
        t('决策侧重已切到「{mode}」，下面的排序和网关选站都跟着变了', { mode: t(label) }) + tail,
      )
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  // 首字门槛刻度条：点任意一档直接生效（0 = 不限）
  if (action === 'set-ttft') {
    const ms = Number(actionButton.dataset.ms) || 0
    try {
      state = await api('PATCH', '/api/settings', { maxTtftMs: ms })
      render()
      toast(ms > 0 ? `首字超过 ${state.ttftLimitText} 按「慢速」排除` : '已取消首字门槛：不限')
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'fx-refresh') {
    try {
      const result = await api('POST', '/api/fx/refresh', {})
      if (result?.ok) {
        state = await api('GET', '/api/state')
        render()
        toast(t('汇率已更新：1 美元 ≈ {rate} 元', { rate: money(result.fx.rates.CNY) }))
      } else {
        toast(t(result?.hint || '汇率没更新'), true)
      }
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'fx-auto') {
    try {
      state = await api('PATCH', '/api/settings', { fxAuto: true })
      render()
      toast(t('已恢复自动汇率，下一轮会去拉取'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'monitor-save-settings') {
    const intervalInput = $('#monitor-interval')
    const warnInput = $('#monitor-warn')
    // 阈值输入框可能不在页面上（设置面板收起来了），此时不要用默认值覆盖用户设置
    const patch = {}
    if (intervalInput) {
      const interval = intervalInput.value.trim() === '' ? MONITOR_INTERVAL_DEFAULT : Number(intervalInput.value)
      // 前端先挡一道：服务端只认 0 与 [1, 1440]，这里给个能看懂的话，别让人等一个 400
      if (!Number.isFinite(interval) || interval < 0) {
        toast(t('自动同步间隔要填 0（关闭）或正数（分钟）'), true)
        return
      }
      if (interval > 1440) {
        toast(t('自动同步间隔最大 1440 分钟（一天一次）；要关就填 0'), true)
        return
      }
      patch.monitorIntervalMinutes = interval
    }
    if (warnInput) patch.balanceWarnUsd = Number(warnInput.value || 0)
    // 默认站点单价：空串表示「1:1」，要显式传 null 才能清掉
    const unitInput = $('#monitor-unit-price')
    if (unitInput) patch.defaultUnitPrice = unitInput.value === '' ? null : Number(unitInput.value)
    await withBusy(actionButton, async () => {
      state = await api('PATCH', '/api/settings', patch)
      await loadMonitor(monitorDays)
      render()
      toast('已保存')
    })
    return
  }

  if (action === 'platform-add') {
    platformFormOpen = true
    renderFree()
    translateDom($('#view-free') || document.body)
    $('#pf-label')?.focus()
    return
  }

  if (action === 'platform-cancel') {
    platformFormOpen = false
    renderFree()
    translateDom($('#view-free') || document.body)
    return
  }

  if (action === 'platform-save') {
    const presetOpt = $('#pf-preset')?.selectedOptions?.[0]
    const presetId = presetOpt?.value || ''
    const connectorId = presetOpt?.dataset?.connector || 'manual'
    const label = ($('#pf-label')?.value || presetOpt?.dataset?.label || '').trim()
    if (!label) {
      toast('先选一个平台或填个名称', true)
      $('#pf-label')?.focus()
      return
    }
    const limitRaw = $('#pf-limit')?.value ?? ''
    const limit = limitRaw === '' ? null : Number(limitRaw)
    const unit = $('#pf-unit')?.value || 'credit'
    const window = $('#pf-window')?.value || 'day'
    await withBusy(actionButton, async () => {
      try {
        // 先建平台，再挂一个账号——额度挂在账号上，一个平台可以多个账号。
        // 但自动连接的平台不手填额度：它的额度是登录后从平台读的，
        // 先塞一个「剩余 100」进去，就会变成「没连上也显示有积分」。
        let result = await api('POST', '/api/free/platforms', { connectorId, label, presetId })
        const platformId = result.platformResult?.id
        const manualQuota = connectorId === 'manual' && limit !== null && Number.isFinite(limit)
        if (platformId && manualQuota) {
          result = await api('POST', '/api/free/accounts', {
            platformId,
            label: '主账号',
            quota: { unit, limit, used: 0, window },
          })
        }
        state = result
        platformFormOpen = false
        render()
        toast(`已添加「${label}」`)
        if (connectorId !== 'manual' && limit !== null) {
          toast('这个平台支持自动连接，额度等连上后从平台读', true)
        }
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'platform-checkin') {
    const platformId = actionButton.dataset.platform
    const platform = state.freePool?.platforms?.find((p) => p.id === platformId)
    const accountId = platform?.activeAccountId || platform?.accounts?.[0]?.id
    if (!accountId) {
      toast('这个平台还没有账号', true)
      return
    }
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', `/api/free/accounts/${accountId}/checkin`, {})
        state = result
        render()
        const r = result.checkinResult
        if (r?.alreadyToday) toast('今天已经签过了')
        else if (r?.ok) toast(r.reward ? `签到成功，+${r.reward}` : '签到成功')
        else toast(r?.message || '签到失败', true)
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'platform-refresh') {
    const platformId = actionButton.dataset.platform
    await withBusy(actionButton, async () => {
      try {
        // 有连接器的平台去平台拉一次余额；手动平台只是重读本地状态
        const result = platformId
          ? await api('POST', `/api/free/platforms/${platformId}/refresh`, {})
          : await api('GET', '/api/state')
        state = result
        render()
        // 多账号时可能部分失败：成功的照旧显示新数字，失败的要让人看见是哪把钥匙
        const failed = (result.refreshResult?.results || []).filter((row) => !row.ok)
        if (failed.length) toast(`有 ${failed.length} 个账号没刷到：${failed[0].error}`, true)
        else toast('已刷新')
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'platform-connect') {
    const platformId = actionButton.dataset.platform
    if (!platformId) {
      toast('先添加一个平台', true)
      return
    }
    await withBusy(actionButton, () => connectPlatform(platformId))
    return
  }

  if (action === 'platform-diagnose') {
    const platformId = actionButton.dataset.platform
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', `/api/free/platforms/${platformId}/diagnose`, {})
        const text = JSON.stringify(result.diagnose, null, 2)
        // 诊断信息是给人看的（发给开发者定位字段），复制比弹窗实用
        // 复制失败（局域网 http 下 clipboard 不存在）时弹可全选文本框，
        // 不要把可能含站点信息的原文打到控制台
        if (await copyText(text)) toast('诊断信息已复制，发给开发者就能定位')
        else {
          showDiagnoseBox(text)
          toast('已打开诊断信息，手动复制一下')
        }
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'platform-connect-reopen') {
    if (platformConnectPending?.authUrl) {
      window.open(platformConnectPending.authUrl, '_blank', 'noopener,noreferrer')
      toast('已重新打开授权页')
    }
    return
  }

  if (action === 'platform-connect-cancel') {
    // 让轮询循环下一轮自己退出，不在这里硬清状态——否则 waitForConnect 收尾时会重复 toast
    connectCancelled = true
    toast('已取消等待')
    return
  }

  if (action === 'add-preset-platform') {
    const presetId = actionButton.dataset.preset
    const preset = state.catalog?.platforms?.find((p) => p.id === presetId)
    if (!preset) return
    const wantsConnect = actionButton.dataset.connect === '1'
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', '/api/free/platforms', {
          connectorId: preset.connectorId,
          label: preset.label,
          presetId: preset.id,
        })
        state = result
        render()
        toast(`已添加「${preset.label}」`)
        // 「添加并连接」：建完直接走授权，省一次点击
        if (wantsConnect && preset.connectorId !== 'manual') {
          const platformId = result.platformResult?.id
          if (platformId) await connectPlatform(platformId)
        }
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'platform-accounts') {
    openPfAccounts(actionButton.dataset.platform)
    return
  }

  if (action === 'close-pf-accounts') {
    closePfAccounts()
    return
  }

  if (action === 'platform-delete') {
    const platformId = actionButton.dataset.platform
    const platform = (state?.freePool?.platforms || []).find((p) => p.id === platformId)
    const name = platform?.label || platform?.connectorId || '这个平台'
    if (!confirm(`删除「${name}」？它的账号和额度流水会一起删掉。`)) return
    await withBusy(actionButton, async () => {
      try {
        state = await api('DELETE', `/api/free/platforms/${platformId}`)
        render()
        toast('已删除')
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'pf-account-delete') {
    const accountId = actionButton.dataset.account
    if (!confirm('删除这个账号？它的额度流水会一起删掉。')) return
    await withBusy(actionButton, async () => {
      try {
        state = await api('DELETE', `/api/free/accounts/${accountId}`)
        render()
        renderPfAccounts()
        toast('已删除')
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'free-pane') {
    const pane = actionButton.dataset.pane
    if (pane && pane !== freePane) {
      freePane = pane
      render()
      const nextHash = `#free/${freePane}`
      if (location.hash !== nextHash) history.replaceState(null, '', nextHash)
    }
    return
  }

  // 一键同步：模型 + 余额 + 分组 + 价格一次做完。
  // 以前这里是前端串三个接口凑出来的（sync → balance → detect-groups），
  // 结果「同步」这个动作本身只拉模型，别的入口再点一次同步就得不到余额和分组。
  // 现在三件事都在 POST /sync 里，前端只打一次，返回体自带 balance / groups。
  if (event.target.closest('[data-act="prov-sync-all"]')) {
    const btn = event.target.closest('[data-act="prov-sync-all"]')
    const card = btn.closest('.prov-card')
    const providerId = card?.dataset.provider
    if (!providerId) return
    const failed = []
    let syncResult = null
    await withBusy(btn, async () => {
      try {
        syncResult = await api('POST', `/api/providers/${providerId}/sync`, {})
      } catch (error) {
        failed.push(`同步：${error.message}`)
      }
      state = syncResult && syncResult.providers ? syncResult : await api('GET', '/api/state')
      render()
    })
    // 余额与分组都在同一份返回里：读不到只提示，不影响已经同步进来的模型
    const bal = syncResult?.sync?.balance
    if (bal && bal.ok !== true) {
      failed.push(`余额：${bal.reason || '读取失败，保留上次余额'}`)
    }
    const grp = syncResult?.sync?.groups
    if (grp && grp.ok === true && grp.matched === 0 && grp.keyCount > 0) {
      failed.push('分组：后台令牌列表里没认出这些 Key')
    } else if (grp && grp.ok === false && !grp.skipped) {
      failed.push(`分组：${grp.error || '识别失败'}`)
    }
    // 一键导入的结果：新收了站上几把密钥要说清，一把没收（没令牌/读不到）不打扰
    const keyImport = syncResult?.sync?.keyImport
    const parts = []
    if (syncResult?.sync?.fetched) parts.push(`${syncResult.sync.fetched} 个模型`)
    if (bal?.ok === true) parts.push(`余额 ${bal.remaining ?? '已更新'}`)
    if (grp?.ok === true && grp.matched > 0) parts.push(`${grp.matched} 个分组`)
    if (keyImport?.imported > 0) parts.push(t('新导入 {count} 把密钥', { count: keyImport.imported }))
    const reconciled = syncResult?.sync?.keyReconcile
    if (reconciled?.deletedCredentials?.length > 0) {
      parts.push(t('清掉 {count} 把失效密钥', { count: reconciled.deletedCredentials.length }))
    }
    if (reconciled?.keptManual?.length > 0) {
      failed.push(t('{count} 把密钥分组是手选的，未自动清理', { count: reconciled.keptManual.length }))
    }
    const doneMsg = failed.length
      ? `部分完成：${failed.join('；')}`
      : (parts.length ? `已同步：${parts.join(' · ')}` : '已同步')
    toast(doneMsg, failed.length > 0)
    return
  }

  // 读余额：只刷新这一项，不给整站跑一遍同步。探底离场的站，充值后靠它当场回场
  // 解除「失败率过高」封禁：失败率是统计量，用户必须有申诉入口。
  // 必须二次确认——它会丢掉这一小时的成败计数，之后要靠新的真实流量重新建立判断。
  if (action === 'clear-block') {
    const offerId = actionButton.dataset.offer
    if (!offerId) return
    if (!confirm(t('清除这条供给的失败计数？它会立刻重新参与路由。只清真实流量计数，探针证据保留。'))) return
    await withBusy(actionButton, async () => {
      try {
        state = await api('POST', `/api/offers/${offerId}/clear-block`, {})
        render()
        toast(t('已解除封禁，这条供给重新参与路由'))
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'prov-read-balance') {
    const providerId = actionButton.dataset.provider
    if (!providerId) return
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', `/api/providers/${providerId}/balance`, {})
        state = result
        render()
        if (result.balance?.ok !== true) {
          toast(t('读余额失败：{error}', { error: result.balance?.reason || '未更新，保留上次余额' }), true)
          return
        }
      } catch (error) {
        toast(t('读余额失败：{error}', { error: error.message }), true)
        return
      }
      toast(t('余额已更新'))
    })
    return
  }

  if (action === 'del-provider') {
    if (!confirm(`删除「${providerName(providerId)}」及其所有 Key、模型记录？`)) return
    await withBusy(actionButton, async () => {
      state = await api('DELETE', `/api/providers/${providerId}`)
      render()
      toast('已删除')
    })
    return
  }

  if (action === 'prov-toggle-pause') {
    const providerId = actionButton.dataset.provider
    const provider = (state.providers || []).find((p) => p.id === providerId)
    const next = !provider?.paused
    await withBusy(actionButton, async () => {
      try {
        state = await api('PATCH', `/api/providers/${providerId}`, { paused: next })
        render()
        toast(next
          ? `「${provider?.name || '站点'}」已暂停：不进比价、决策、探针和同步，随时可恢复`
          : `「${provider?.name || '站点'}」已恢复`)
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'edit-key-label') {
    const id = actionButton.dataset.credential
    if (!id) return
    const current = actionButton.dataset.label || ''
    const input = prompt(t('给这把 Key 起个名字（留空 = 默认）'), current)
    if (input === null) return
    const label = input.trim() || '默认'
    try {
      const updated = await api('PATCH', `/api/credentials/${encodeURIComponent(id)}`, { label })
      if (updated && Array.isArray(updated.credentials)) state = updated
      else {
        const cred = (state.credentials || []).find((c) => c.id === id)
        if (cred) cred.label = label
      }
      actionButton.dataset.label = label
      actionButton.textContent = label
      toast(t('已改名为「{name}」', { name: label }))
    } catch (error) {
      toast(error.message || String(error), true)
    }
    return
  }

  if (action === 'reveal-key') {
    const id = actionButton.dataset.credential
    if (!id) return
    await withBusy(actionButton, async () => {
      try {
        const r = await api('GET', `/api/credentials/${encodeURIComponent(id)}/secret`)
        await copyWithFeedback(r.secret || '', t('完整 Key 已复制'), t('完整 Key'))
      } catch (error) {
        toast(error.message || String(error), true)
      }
    })
    return
  }

  if (action === 'del-key') {
    const credentialId = actionButton.closest('[data-credential]').dataset.credential
    if (!confirm('删除这个 Key？')) return
    const inModal = Boolean(actionButton.closest('#prov-modal-body'))
    await withBusy(actionButton, async () => {
      state = await api('DELETE', `/api/credentials/${credentialId}`)
      keyChecked.delete(credentialId)
      render()
      if (inModal) reopenProvPanel(actionButton, 'keys')
      toast('Key 已删除')
    })
    return
  }

  if (action === 'del-keys-selected-remote') {
    const pane = actionButton.closest('[data-pane="keys"]')
    if (!pane) return
    const providerId = pane.closest('[data-provider]')?.dataset.provider
      || actionButton.closest('.prov-card')?.dataset.provider
      || actionButton.closest('#prov-modal-body')?.dataset.provider
    const ids = [...pane.querySelectorAll('[data-credential]')]
      .map((row) => row.dataset.credential)
      .filter((id) => keyChecked.has(id))
    if (!providerId || !ids.length) return
    if (!confirm(t('这会同时从本地台账和站点后台删除选中的 {n} 把 Key，确定吗？', { n: ids.length }))) return
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', '/api/credentials/bulk-delete', {
          ids,
          remote: true,
          providerId,
        })
        state = result && result.providers ? result : await api('GET', '/api/state')
        ids.forEach((id) => keyChecked.delete(id))
        const inModal = Boolean(actionButton.closest('#prov-modal-body'))
        render()
        if (inModal) reopenProvPanel(actionButton, 'keys')
        const br = result?.bulkDeleteResult || {}
        toast(t('本地删了 {n} 把，站点删了 {m} 把；没匹配上的站点令牌没动', {
          n: br.deletedLocal || 0, m: br.deletedRemote || 0,
        }), Boolean(br.failedRemote?.length))
      } catch (error) {
        toast(error.message || String(error), true)
      }
    })
    return
  }

  if (action === 'del-keys-selected' || action === 'del-keys-all') {
    const pane = actionButton.closest('[data-pane="keys"]')
    if (!pane) return
    const allIds = [...pane.querySelectorAll('[data-credential]')].map((row) => row.dataset.credential)
    const ids = action === 'del-keys-all' ? allIds : allIds.filter((id) => keyChecked.has(id))
    if (!ids.length) return
    if (!confirm(action === 'del-keys-all'
      ? `删除这个站点下的全部 ${ids.length} 把 Key？`
      : `删除选中的 ${ids.length} 把 Key？`)) return
    const inModal = Boolean(actionButton.closest('#prov-modal-body'))
    await withBusy(actionButton, async () => {
      for (const id of ids) state = await api('DELETE', `/api/credentials/${id}`)
      ids.forEach((id) => keyChecked.delete(id))
      render()
      if (inModal) reopenProvPanel(actionButton, 'keys')
      toast(`已删除 ${ids.length} 把 Key`)
    })
    return
  }

  if (action === 'del-benchmark') {
    const row = actionButton.closest('[data-benchmark]')
    const key = row.dataset.benchmark
    const keys = row.dataset.benchmarkGroup ? JSON.parse(row.dataset.benchmarkGroup) : [key]
    if (!confirm(`删除基准价「${key}」？${keys.length > 1 ? `（同组的 ${keys.length - 1} 种写法一起删）` : ''}`)) return
    await withBusy(actionButton, async () => {
      for (const name of keys) {
        state = await api('DELETE', `/api/benchmarks/${encodeURIComponent(name)}`)
      }
      render()
      toast('已删除')
    })
    return
  }

  if (action === 'offer-mode') {
    const offerId = actionButton.closest('[data-offer]').dataset.offer
    const mode = actionButton.dataset.mode === 'ratio' ? 'ratio' : 'manual'
    await withBusy(actionButton, async () => {
      // 这行还有暂存中的改价：先把它们落库，免得被模式切换的响应冲掉
      if (pendingPriceEdits.has(offerId)) await flushPriceEdits(offerId)
      // PATCH 的返回值就是完整 state，直接用它重绘
      state = await api('PATCH', `/api/offers/${offerId}`, { pricingMode: mode })
      render()
      toast(mode === 'ratio' ? '已切成「按倍率」：价格 = 基准价 × 倍率' : '已切成「按价格」：直接填输入/输出单价')
    })
    return
  }

  if (action === 'dup-offer') {
    const offerId = actionButton.closest('[data-offer]').dataset.offer
    const name = prompt(
      '新分组名（例如：Pro 号池 / 特价池）。\n\n' +
        '用途：同一个模型在另一档套餐里也有时，给它复制一条单独记价，比价时和原分组并列看。\n' +
        '注意：这样建出来的分组没有对应 Key；不想要了在比价表里点它右边的小删除键。',
    )
    if (!name || !name.trim()) return
    await withBusy(actionButton, async () => {
      state = await api('POST', `/api/offers/${offerId}/duplicate`, { group: name.trim() })
      render()
      toast(`已创建分组「${name.trim()}」，记得填它的价格`)
    })
    return
  }

  if (action === 'del-group') {
    // 比价表的按钮带 data-provider（那一行不在站点卡片里），卡片里的从祖先上取
    const providerId =
      actionButton.dataset.provider || actionButton.closest('[data-provider]')?.dataset.provider
    const group = actionButton.dataset.group || ''
    if (!providerId || !group) return
    const keys = state.credentials.filter(
      (c) => c.providerId === providerId && (c.group || '') === group,
    )
    // 模型数用台账全量（与卡片上「N 个模型」、抽屉里的清单同口径）。
    // 用 filtered state.offers 数的话，忽略了一大堆模型的站会出现「只删 1 个」而实际删掉几十条。
    const listed = state.modelsByGroup?.[providerId]?.[group]
    const rowCount = Array.isArray(listed)
      ? listed.length
      : state.offers.filter((o) => o.providerId === providerId && (o.group || '') === group).length
    // 两种来源后果不同，确认框里必须分开说清楚，不然用户不知道 Key 会不会被带走
    const displayGroup = groupDisplay(providerId, group) || group
    const question = keys.length
      ? `删除分组「${displayGroup}」？\n\n· 这个分组下的 ${rowCount} 个模型记录会被删掉\n· 挂在它上面的 Key（${keys
          .map((k) => k.label)
          .join('、')}）保留，只清掉分组归属\n· 之后在那把 Key 那行点「选分组」重新导入，模型和倍率会一起回来`
      : `删除分组「${displayGroup}」？\n\n· 这个分组下的 ${rowCount} 个模型记录会被删掉\n· 这个分组没有挂着 Key（多半是比价页「＋」复制出来的），删掉就没了`
    if (!confirm(question)) return
    await withBusy(actionButton, async () => {
      const result = await api('POST', `/api/providers/${providerId}/delete-group`, { group })
      state = result
      render()
      const r = result.groupDeleteResult
      const kept = r.keys.length ? `；Key ${r.keys.join('、')} 保留` : ''
      toast(`分组「${groupDisplay(providerId, r.group) || r.group}」已删除：${r.removedOffers} 个模型记录一并删掉${kept}`)
    })
    return
  }

  if (action === 'clear-pinned') {
    // 解除客户端钉住的模型：钉住只是「关掉接管那一单点的是谁」的现场记录，
    // 不是设置；放着它只会让人以为网关还记得什么
    try {
      state = await api('PATCH', '/api/settings', { pinnedModelKey: '' })
      render()
      toast(t('已解除：客户端下次选什么就派什么'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  // ------------------------------------------------------------ 路由组（2026-11-02）
  if (action === 'rg-new') {
    try {
      await api('POST', '/api/route-groups', { name: '新路由组' })
      state = await api('GET', '/api/state')
      render()
      toast(t('已新建路由组'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'rg-use') {
    // 启用/停用：点生效中的那个 = 停用（回到全场）
    const id = actionButton.dataset.id
    if (!id) return
    const isActive = state.routeGroups?.activeId === id
    try {
      await api('POST', '/api/route-groups/active', { id: isActive ? null : id })
      state = await api('GET', '/api/state')
      render()
      toast(isActive ? t('已停用路由组：回到全场挑选') : t('已启用，自动路由按这个组工作'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'rg-del') {
    const id = actionButton.dataset.id
    if (!id) return
    if (!confirm(t('删除这个路由组？组内的模型勾选会一起消失（模型本身不受影响）。'))) return
    try {
      await api('DELETE', `/api/route-groups/${encodeURIComponent(id)}`)
      state = await api('GET', '/api/state')
      render()
      toast(t('已删除'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  // 数据导出：点「导出」出一列可选集合，各给 CSV / JSON 两个下载。
  //
  // 为什么不做成页面里的按钮：导出的东西跨页（用量在用量页、故障在诊断页…），
  // 集中在一处比每页各塞一个更清楚，也不会把页面撑长。
  if (action === 'export-menu') {
    const wrap = actionButton.closest('.export-wrap') || actionButton
    const existing = document.querySelector('.export-pop')
    if (existing) {
      existing.remove()
      return
    }
    const sets = [
      ['usage', t('用量')],
      ['routing', t('路由历史')],
      ['faults', t('故障与错误')],
      ['probes', t('探针记录')],
      ['offers', t('供给与报价')],
    ]
    const pop = document.createElement('div')
    pop.className = 'export-pop'
    pop.innerHTML = sets
      .map(
        ([k, label]) => `<div class="export-row">
          <span class="export-name">${esc(label)}</span>
          <a class="export-link" href="/api/export/${k}?format=csv" download>CSV</a>
          <a class="export-link" href="/api/export/${k}?format=json" download>JSON</a>
        </div>`,
      )
      .join('')
    wrap.appendChild(pop)
    // 点别处收起
    setTimeout(() => {
      const off = (e) => {
        if (!pop.contains(e.target) && e.target !== actionButton) {
          pop.remove()
          document.removeEventListener('click', off)
        }
      }
      document.addEventListener('click', off)
    }, 0)
    return
  }

  // ---------------------------------------------------------- 全局搜索结果
  //
  // 一个输入框搜遍站点/模型/分组/Key/路由组/错误指纹（后端 /api/search）。
  // 点结果跳对应页；这里只负责跳页，不做页内定位高亮——
  // 每个页面的搜索框已有自己的筛选逻辑，重复实现一套定位反而容易失配。
  if (action === 'gs-hit') {
    // 注意不能叫 data-tab：主点击处理器里「切页」的分支更靠前，
    // 会先劫持带 data-tab 的元素然后 return，永远走不到这里（实测踩到）。
    const tab = actionButton.dataset.gsTab
    const model = actionButton.dataset.model
    const providerId = actionButton.dataset.providerIdPattern
    if (tab) setTab(tab)
    // 模型结果：顺手把决策页的搜索框填上，用户落地就能看到那一个模型
    if (model) {
      filters.decision = model
      render()
    } else if (providerId) {
      filters.site = providerId
      render()
    }
    const box = $('#global-search')
    if (box) box.value = ''
    // 取消在途的搜索：input 有 220ms 防抖，落地页时那个回调可能还没跑完，
    // 跑完会把面板又打开（实测踩到）。作废序号即可让它自己放弃。
    clearTimeout(globalSearchTimer)
    globalSearchSeq += 1
    const panel = $('#global-search-results')
    if (panel) panel.hidden = true
    return
  }

  // 路由组展开 / 收起（用户：「点完保存就可以缩上去，变成一个小组」）
  if (action === 'rg-expand') {
    const id = actionButton.dataset.id
    if (!id) return
    if (expandedGroupsLocal.has(id)) expandedGroupsLocal.delete(id)
    else expandedGroupsLocal.add(id)
    // 展开状态在 route-view 里维护，这里同步过去并重绘
    loadRouteView().then((m) => {
      if (expandedGroupsLocal.has(id)) m.expandGroup(id)
      else m.collapseGroup(id)
    }).catch(() => {})
    render()
    return
  }

  if (action === 'rg-collapse') {
    const id = actionButton.dataset.id
    if (!id) return
    expandedGroupsLocal.delete(id)
    loadRouteView().then((m) => m.collapseGroup(id)).catch(() => {})
    render()
    toast(t('已保存'))
    return
  }

  // 组成员排序：上移/下移（Magpie 的「排第一的模型决定本组对外的能力」）
  if (action === 'rg-up' || action === 'rg-down') {
    const id = actionButton.dataset.id
    const model = actionButton.dataset.model
    if (!id || !model) return
    const group = (state.routeGroups?.groups || []).find((g) => g.id === id)
    if (!group) return
    const models = [...(group.models || [])]
    const i = models.indexOf(model)
    if (i < 0) return
    const j = action === 'rg-up' ? i - 1 : i + 1
    if (j < 0 || j >= models.length) return
    ;[models[i], models[j]] = [models[j], models[i]]
    try {
      await api('PATCH', `/api/route-groups/${encodeURIComponent(id)}`, { models })
      state = await api('GET', '/api/state')
      render()
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'rg-unpattern') {
    const id = actionButton.dataset.id
    const pattern = actionButton.dataset.pattern
    if (!id || !pattern) return
    const group = (state.routeGroups?.groups || []).find((g) => g.id === id)
    if (!group) return
    const patterns = (group.patterns || []).filter((p) => p !== pattern)
    try {
      await api('PATCH', `/api/route-groups/${encodeURIComponent(id)}`, { patterns })
      state = await api('GET', '/api/state')
      render()
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  // 组级设置的单选项（路由方式之外的 7 组）
  const RG_SEG_FIELDS = {
    'rg-model-list': 'modelListMode',
    'rg-first-token': 'firstTokenMs',
    'rg-all-busy': 'allBusyMs',
    'rg-context': 'contextMode',
    'rg-session-keep': 'sessionKeep',
    'rg-effort': 'effort',
    'rg-effort-level': 'effortLevel',
  }
  if (RG_SEG_FIELDS[action]) {
    const id = actionButton.dataset.id
    if (!id) return
    const field = RG_SEG_FIELDS[action]
    // 首字/全忙是毫秒值，服务端 normalize 会用选项表换成 ms
    const raw = actionButton.dataset[action] ?? actionButton.getAttribute(`data-${action}`)
    try {
      await api('PATCH', `/api/route-groups/${encodeURIComponent(id)}`, { [field]: raw })
      state = await api('GET', '/api/state')
      render()
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'rg-algo') {
    const id = actionButton.dataset.id
    const algo = actionButton.dataset.algo
    if (!id || !algo) return
    try {
      await api('PATCH', `/api/route-groups/${encodeURIComponent(id)}`, { algo })
      state = await api('GET', '/api/state')
      render()
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'rg-toggle') {
    // 勾/去勾一个模型。整体提交成员数组（服务端负责去重限量），
    // 不做「增量加一个」——并发点两下也不会出现重复项
    const id = actionButton.dataset.id
    const model = actionButton.dataset.model
    if (!id || !model) return
    const group = (state.routeGroups?.groups || []).find((g) => g.id === id)
    if (!group) return
    const models = Array.isArray(group.models) ? [...group.models] : []
    const i = models.indexOf(model)
    if (i >= 0) models.splice(i, 1)
    else models.push(model)
    try {
      await api('PATCH', `/api/route-groups/${encodeURIComponent(id)}`, { models })
      state = await api('GET', '/api/state')
      render()
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'toggle-autoroute') {
    // 自动路由范围：勾上后只在勾选的模型里挑，全移出 = 回到全场
    const modelKey = actionButton.dataset.model
    if (!modelKey) return
    const scope = Array.isArray(state.autoRoute?.scope) ? state.autoRoute.scope : []
    const enrolled = !scope.includes(modelKey)
    try {
      state = await api('POST', '/api/auto-route/scope', { modelKey, enrolled })
      render()
      const next = Array.isArray(state.autoRoute?.scope) ? state.autoRoute.scope : []
      toast(
        enrolled
          ? t('已加入自动路由：只在勾选的 {n} 个模型里挑', { n: next.length })
          : next.length > 0
            ? t('已移出，还在勾选的 {n} 个模型里挑', { n: next.length })
            : t('已移出：没有勾选的模型 = 全场都参选'),
      )
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'toggle-ig-model') {
    // 忽略模型面板右栏的单行开关：身份键口径（整类），与旧复选框同一语义，
    // 只是换成了弹窗徽章的样子。重画面板并保持两栏滚动位置
    const id = actionButton.dataset.id
    if (!id) return
    // 「单行例外」那一行：整类忽略 + 单个显示例外。点它 = 取消例外（恢复忽略），
    // 走绝对语义接口，由服务端按现状删例外
    const exceptionName = actionButton.dataset.exc
    if (exceptionName) {
      const left0 = $('.ig-pane-left')
      const right0 = $('.ig-pane-right')
      const l0 = left0 ? left0.scrollTop : 0
      const r0 = right0 ? right0.scrollTop : 0
      try {
        state = await api('POST', '/api/model-visibility', { name: exceptionName, shown: false })
        render()
        openIgnoredModels()
        const fl = $('.ig-pane-left')
        const fr = $('.ig-pane-right')
        if (fl) fl.scrollTop = l0
        if (fr) fr.scrollTop = r0
        toast(t('已忽略 {name}', { name: displayModel(exceptionName) }))
      } catch (error) {
        toast(error.message, true)
      }
      return
    }
    const ignored = new Set((state.settings?.ignoredModels || []).map(identityOf))
    const left = $('.ig-pane-left')
    const right = $('.ig-pane-right')
    const leftTop = left ? left.scrollTop : 0
    const rightTop = right ? right.scrollTop : 0
    await toggleIgnoredModel(id, !ignored.has(identityOf(id)))
    openIgnoredModels()
    const freshLeft = $('.ig-pane-left')
    const freshRight = $('.ig-pane-right')
    if (freshLeft) freshLeft.scrollTop = leftTop
    if (freshRight) freshRight.scrollTop = rightTop
    return
  }

  if (action === 'toggle-sheet-ignore') {
    // 分组/Key 弹窗里的「已忽略 / 已显示」开关徽章：切这**一个**模型（精确名），
    // 不动同类写法。绝对语义交给服务端算（可能是删例外也可能是设例外），
    // 当前状态直接读徽章自己的样式，前端不复制忽略判定规则。
    // 整类忽略（「忽略模型」管理面板）不在这里。
    const name = actionButton.dataset.name
    if (!name) return
    // 作用域：只改这一行（这个站的这个分组）。服务端按 providerId+group 存专属例外
    const providerId = actionButton.dataset.provider || ''
    const group = actionButton.dataset.group || ''
    const makeShown = actionButton.classList.contains('ig-on')
    // 重画弹窗会把滚动位置打回顶部：先记住，切完再放回去
    const sheetBody = $('#group-models-body')
    const scrollTop = sheetBody ? sheetBody.scrollTop : 0
    try {
      state = await api('POST', '/api/model-visibility', { name, shown: makeShown, providerId, group })
      const label = displayModel(name)
      toast(makeShown ? t('已显示 {name}', { name: label }) : t('已忽略 {name}', { name: label }))
    } catch (error) {
      toast(String(error), true)
    }
    paintGroupModels()
    const fresh = $('#group-models-body')
    if (fresh) fresh.scrollTop = scrollTop
    return
  }

  if (action === 'reset-order') {
    const container = actionButton.closest('[data-model]')
    const modelKey = container?.dataset.model
    if (!modelKey) return
    try {
      state = await api('PUT', `/api/decisions/${encodeURIComponent(modelKey)}/order`, { order: [] })
      render()
      toast('已恢复自动排序（勾选与顺序一并清掉）')
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'toggle-panel') {
    const key = actionButton.dataset.panel
    if (!key) return
    if (collapsedPanels.has(key)) collapsedPanels.delete(key)
    else collapsedPanels.add(key)
    render()
    return
  }


  // ---- 手动价格对比 ----
  if (action === 'toggle-price-board-compare') {
    pbCompareOpen = !pbCompareOpen
    renderPriceBoard()
    translateDom($('#view-priceboard') || document.body)
    return
  }

  if (action === 'price-board-compare-add') {
    // 三个下拉各取一个值：哪个变了就加哪个（一次可同时加多个）
    for (const id of ['#pb-compare-model-sel', '#pb-compare-site-sel', '#pb-compare-official-sel']) {
      const sel = $(id)
      if (sel && sel.value) pbComparePicked.add(sel.value)
    }
    void reloadPriceCompare()
    return
  }

  if (action === 'price-board-compare-remove') {
    pbComparePicked.delete(actionButton.dataset.token)
    void reloadPriceCompare()
    return
  }

  if (action === 'price-board-compare-clear') {
    pbComparePicked.clear()
    void reloadPriceCompare()
    return
  }

  if (action === 'set-probe-view') {
    const next = actionButton.dataset.mode === 'model' ? 'model' : 'site'
    if (next === probeViewMode) return
    probeViewMode = next
    try {
      localStorage.setItem(PROBE_VIEW_MODE_KEY, probeViewMode)
    } catch {
      /* 隐私模式下 localStorage 可能不可用 */
    }
    renderProbes()
    translateDom($('#view-probes') || document.body)
    toast(
      probeViewMode === 'site'
        ? t('探针已切到站点模式：每站一张表，看哪家异常最直观')
        : t('探针已切到模型模式：同一个模型跨站点的供给并成一张表'),
    )
    return
  }

  if (action === 'set-price-board-scope') {
    const next = actionButton.dataset.scope === 'routed' ? 'routed' : 'all'
    if (next === priceBoardScope) return
    priceBoardScope = next
    try {
      localStorage.setItem(PRICE_BOARD_SCOPE_KEY, priceBoardScope)
    } catch {
      /* 隐私模式下 localStorage 可能不可用 */
    }
    // 换口径要重新算：数据在后端按 scope 过滤，前端不自己筛
    priceBoardData = null
    renderPriceBoard()
    translateDom($('#view-priceboard') || document.body)
    void ensurePriceBoard()
    toast(
      priceBoardScope === 'all'
        ? t('已切到全站：忽略掉的模型也算进来，看的是所有站的真实报价')
        : t('已切到只看在用的：只统计参与智能决策的供给'),
    )
    return
  }

  if (action === 'pick-price-board-vendor') {
    const vendor = actionButton.dataset.vendor
    if (!vendor) return
    // 多选开关：点一次选中，再点取消。全部取消 = 回到「看全部」
    if (priceBoardVendorPicked.has(vendor)) priceBoardVendorPicked.delete(vendor)
    else priceBoardVendorPicked.add(vendor)
    renderPriceBoard()
    translateDom($('#view-priceboard') || document.body)
    return
  }

  if (action === 'clear-price-board-vendor') {
    priceBoardVendorPicked.clear()
    renderPriceBoard()
    translateDom($('#view-priceboard') || document.body)
    return
  }

  if (action === 'reload-price-board') {
    priceBoardData = null
    priceBoardError = null
    renderPriceBoard()
    void ensurePriceBoard()
    return
  }

  if (action === 'bench-show-all') {
    benchShowAll = !benchShowAll
    renderBenchmark()
    translateDom($('#view-benchmark') || document.body)
    return
  }

  if (action === 'toggle-token-import') {
    const adv = $('#token-advanced')
    if (adv) {
      adv.open = !adv.open
      if (adv.open) adv.scrollIntoView({ block: 'nearest', behavior: 'smooth' })
    }
    return
  }

  if (action === 'open-login') {
    const providerId = actionButton.closest('[data-provider]')?.dataset.provider || actionButton.dataset.provider
    // 从详情弹窗点进来时先收掉它，避免两层弹窗叠着
    closeLongTermModal()
    if (providerId) openLoginModal(providerId)
    // 详情弹窗里的三个入口按钮把用户直接送到对应区块，不用自己找
    const focus = actionButton.dataset.focus
    if (focus && providerId) {
      setTimeout(() => {
        // 折叠区默认收起：先展开再跳，否则目标区块根本不在视口里
        const advanced = document.querySelector('#token-advanced')
        if (advanced && (focus === 'session' || focus === 'long-token')) advanced.open = true
        if (focus === 'session') {
          const area = document.querySelector('#form-import-session textarea')
          area?.scrollIntoView({ block: 'center', behavior: 'smooth' })
          area?.focus()
        } else if (focus === 'long-token') {
          document.querySelector('#legacy-token-options')?.scrollIntoView({ block: 'center', behavior: 'smooth' })
        } else {
          document.querySelector('#form-login input[name="user"]')?.focus()
        }
      }, 140)
    }
    return
  }

  if (action === 'open-longterm') {
    const providerId = actionButton.dataset.provider || actionButton.closest('[data-provider]')?.dataset.provider
    if (providerId) openLongTermModal(providerId)
    return
  }

  if (action === 'close-longterm') {
    closeLongTermModal()
    return
  }

  if (action === 'test-renew') {
    // 卡片按钮带 data-provider；弹窗按钮从模态框取。只测 refresh，绝不触发账号登录。
    const providerId = actionButton.dataset.provider || $('#login-modal')?.dataset.provider
    if (!providerId) return
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', `/api/providers/${providerId}/test-renew`, {})
        const provider = (state.providers || []).find((p) => p.id === providerId)
        const line = testRenewMessage(result, provider)
        const box = $('#token-renew-result')
        if (box && !$('#login-modal')?.hidden) {
          box.hidden = false
          box.textContent = line
          box.style.color = result?.ok ? '' : 'var(--danger)'
        }
        toast(line, !result?.ok)
        state = await api('GET', '/api/state')
        renderKeepScroll()
        if (!$('#login-modal')?.hidden) openLoginModal(providerId)
        if (!$('#longterm-modal')?.hidden) openLongTermModal(providerId)
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (['get-long-token', 'renew-site-token', 'import-long-token'].includes(action)) {
    const providerId = $('#login-modal').dataset.provider
    if (action === 'import-long-token') {
      const value = prompt('粘贴站点后台生成的个人访问令牌（不是模型 API Key）。NewAPI 请同时在下一个输入框填写后台账号 ID。', '')
      if (!value?.trim()) return
      const provider = state.providers.find((p) => p.id === providerId)
      const userId = ['new-api', 'one-api'].includes(provider?.kind)
        ? prompt('后台账号 ID（站点个人资料里的数字 ID，不确定可留空）', provider?.adminUserId || '') : ''
      if (userId === null) return
      try {
        state = await api('PATCH', `/api/providers/${providerId}`, { adminToken: value.trim().replace(/^Bearer\s+/i, ''), adminUserId: userId || null })
        render()
        openLoginModal(providerId)
        toast('网站令牌已保存；有效期以站点后台设置为准')
      } catch (error) { toast(error.message, true) }
      return
    }
    if (action === 'get-long-token' && !confirm('这将调用站点官方旧版接口，生成新的长期管理令牌，并使该账号的旧管理令牌失效。其他使用旧管理令牌的工具需要更新。模型 API Key 不受影响。继续？')) return
    await withBusy(actionButton, async () => {
      try {
        state = await api('POST', `/api/providers/${providerId}/${action === 'get-long-token' ? 'long-lived-token' : 'renew-token'}`, action === 'get-long-token' ? { confirmReplace: true } : {})
        render()
        openLoginModal(providerId)
        toast(action === 'get-long-token' ? '官方长期令牌已生成并加密保存' : '网站令牌续期成功')
      } catch (error) { toast(error.message, true) }
    })
    return
  }

  if (action === 'close-login') {
    closeLoginModal()
    return
  }

  if (action === 'usage-check') {
    const providerId = actionButton.closest('[data-provider]').dataset.provider
    await withBusy(actionButton, async () => {
      let failure = ''
      try {
        const result = await api('POST', `/api/providers/${providerId}/usage-check`, {})
        usageCheckResults[providerId] = result
      } catch (error) {
        // 失败也要把弹窗开出来，否则用户点了就是「什么都没发生」
        usageCheckResults[providerId] = { error: error.message, estimate: {}, raw: null }
        failure = error.message
      }
      render()
      const card = document.querySelector(`.prov-card[data-provider="${providerId}"]`)
      if (card) openProvPanel(card, 'usage')
      toast(failure ? `没拉到站方数据：${failure}` : '已拉取站方数据', Boolean(failure))
    })
    return
  }

  if (action === 'open-group-picker') {
    // 从「分组与价格」面板里打开时，把分组选择器压到最上层（它在 DOM 里更靠前）
    $('#group-modal')?.style.setProperty('z-index', '120')
    const providerId = actionButton.closest('[data-provider]').dataset.provider
    // 从 Key 那一行点进来的，就认准那把 Key；从卡片按钮点进来的没有 credentialId，
    // 后端会回落到第一把——但改的仍是「第一把」，不会波及别的 Key。
    const credentialId = actionButton.closest('[data-credential]')?.dataset.credential || null
    await openGroupPicker(providerId, credentialId)
    return
  }

  if (action === 'apply-group') {
    await applyPickedGroup(actionButton)
    return
  }

  if (action === 'retry-groups') {
    await openGroupPicker(groupPicker.providerId, groupPicker.credentialId, { fresh: true })
    return
  }

  if (action === 'close-group-modal') {
    const modal = $('#group-modal')
    if (modal) modal.hidden = true
    return
  }

  if (action === 'pick-group') {
    groupPicker.selected = actionButton.dataset.pickGroup || ''
    markSelectedGroup()
    return
  }

  if (action === 'restore-ratio' || action === 'restore-ratio-all') {
    const providerId = actionButton.closest('[data-provider]').dataset.provider
    const body = action === 'restore-ratio' ? { group: actionButton.dataset.group ?? '' } : {}
    const inModal = Boolean(actionButton.closest('#prov-modal-body'))
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', `/api/providers/${providerId}/restore-ratio`, body)
        state = result
        render()
        if (inModal) reopenProvPanel(actionButton, 'rates')
        const r = result.restoreResult
        const parts = [`${r.restored} 个模型已恢复为站点倍率`]
        if (r.noSiteValue?.length) parts.push(`${r.noSiteValue.length} 个没有站点值，需要重新导入`)
        toast(parts.join('，'))
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'set-flash-version') {
    // 人工指定 V4.1 Flash 版本：站点不标日期、又知道它实际是哪个版本时用。
    // 键到「站 × 模型 × 分组」——北辰同一个裸名由 3 个分组提供，版本各不相同。
    const providerId = actionButton.dataset.provider
    const modelKey = actionButton.dataset.model
    const group = actionButton.dataset.group || ''
    if (!providerId || !modelKey) {
      toast(t('这条供给没有站点信息，无法指定版本'), true)
      return
    }
    const value = prompt(
      '这条供给实际是哪个版本的 DeepSeek V4.1 Flash？\n\n输入 4 位月日版本号，例如 1214 / 1017 / 0910；未来新版本也按这个格式填。留空 = 清除人工指定，回到按名字/分组名自动判定。相同版本会自动合并到同一组。',
      '',
    )
    if (value === null) return
    const version = value.trim().replace(/^v/i, '')
    if (version && !/^(0[1-9]|1[0-2])(0[1-9]|[12]\d|3[01])$/.test(version)) {
      toast(t('版本号要填 4 位月日，例如 1214'), true)
      return
    }
    try {
      state = await api('PUT', '/api/flash-version', { providerId, modelKey, group, version: version || null })
      render()
      toast(version ? t('已标记 {v}（人工指定）', { v: version }) : t('已清除人工指定'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'cleanup-browsers') {
    // 轻量确认：这是「关进程」不是「删数据」，一句话说清区别就够了
    if (!confirm('关闭所有我们起的后台 Chrome 进程？\n\n只关进程，登录会话保留；你自己的 Chrome 不受影响。')) return
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', '/api/browser/cleanup', {}, null, { timeoutMs: 20000 })
        const killed = Number(result && result.killed) || 0
        const line = killed > 0 ? `已关闭 ${killed} 个后台浏览器进程` : '没有需要清理的'
        setCaptureLoginStatus(line, 'ok')
        toast(line)
      } catch (error) {
        if (error && error.status === 404) {
          setCaptureLoginStatus('当前网关还没有「清理后台浏览器」这个能力（升级网关后可用）。', 'bad')
          return
        }
        setCaptureLoginStatus(`清理失败：${error && error.message ? error.message : '未知原因'}`, 'bad')
      }
    })
    return
  }

  if (action === 'clear-browser-profile') {
    const providerId = actionButton.dataset.provider || $('#login-modal')?.dataset.provider
    if (!providerId) return
    if (!confirm('清除这个站的后台浏览器配置？\n\n清掉后下次自动登录要重新走一遍（可能又遇到人机验证）；站点的令牌与账号密码都不受影响。')) return
    await withBusy(actionButton, async () => {
      try {
        await api('DELETE', `/api/providers/${providerId}/browser-profile`)
        const fresh = await api('GET', '/api/state', null, null, { timeoutMs: 10000 }).catch(() => null)
        if (fresh) state = fresh
        render()
        setCaptureLoginStatus('已清除，下次登录会重新建配置。', 'ok')
        toast('已清除，下次登录会重新建配置')
      } catch (error) {
        if (error?.status === 404) {
          setCaptureLoginStatus('当前网关还没有「清除浏览器配置」这个能力（升级网关后可用）。', 'bad')
          return
        }
        setCaptureLoginStatus(error.message, 'bad')
      }
    })
    return
  }

  if (action === 'cancel-browser-login') {
    // 中途停下：后端会立刻关掉那个独立 Chrome，令牌一个字节都不改
    const providerId = actionButton.dataset.provider || $('#login-modal')?.dataset.provider
    if (!providerId) return
    actionButton.disabled = true
    try {
      await api('POST', `/api/providers/${providerId}/browser-login/cancel`, {}, null, { timeoutMs: 15000 })
      setCaptureLoginStatus('已取消（后台浏览器已关，令牌没有改动）', '')
      const run = longRunState['browser-login']
      if (run) run.cancelled = true
    } catch (error) {
      // 两种 404 要分开说：路由不存在=网关没升级；路由存在但没在跑=这一轮已经自己结束了
      const noRoute = error?.status === 404 && /没有这个接口|not found/i.test(String(error.message || ''))
      if (noRoute) {
        setCaptureLoginStatus('当前网关还没有「取消」这个能力（升级网关后可用）；这次的登录会自己跑完。', 'bad')
      } else if (error?.status === 404) {
        setCaptureLoginStatus('已经结束了（这个站现在没有在跑后台登录）', '')
      } else {
        setCaptureLoginStatus(`取消失败：${error.message}`, 'bad')
      }
    } finally {
      actionButton.disabled = false
      setLongRunCancelVisible('browser-login', false)
    }
    return
  }

  if (action === 'browser-login') {
    // 长跑（最多 2 分钟），不套 withBusy：runBrowserLogin 自己在 finally 里恢复按钮
    const providerId = actionButton.dataset.provider || $('#login-modal')?.dataset.provider
    if (providerId) await runBrowserLogin(providerId, actionButton)
    return
  }

  if (action === 'sync-browser') {
    const providerId = actionButton.dataset.provider
    if (!providerId) return
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', `/api/providers/${providerId}/sync-from-browser`, {})
        state = result.state || state
        renderKeepScroll()
        // 从详情弹窗点的，就地刷新它（档位/到期/续期链都要跟着变）
        if (!$('#longterm-modal')?.hidden) openLongTermModal(providerId)
        if (result.found && result.ok) toast(`已读取浏览器登录状态${result.source ? `（${result.source}）` : ''}${captureExpiryText(result.expiresAt)}`)
        else if (result.found === false) toast('浏览器里没找到该站登录状态：先在 Chrome / Edge / Brave 里登录该站一次', true)
        else toast(`读取失败：${result.error || '未知原因'}`, true)
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'open-model-caps') {
    await openModelCapabilities()
    return
  }
  if (action === 'close-model-caps') {
    closeModelCapabilities()
    return
  }
  if (action === 'save-model-caps') {
    const modelId = actionButton.dataset.model
    const row = actionButton.closest('[data-model-row]')
    if (!modelId || !row) return
    try {
      await saveModelOverride(modelId, readModelOverrideRow(row))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
  if (action === 'clear-model-caps') {
    const modelId = actionButton.dataset.model
    if (!modelId) return
    try {
      await saveModelOverride(modelId, null, { clear: true })
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'renew-chain') {
    const providerId = actionButton.dataset.provider
    if (!providerId) return
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', `/api/providers/${providerId}/renew-chain`, {})
        state = result.state || state
        renderKeepScroll()
        if (!$('#longterm-modal')?.hidden) openLongTermModal(providerId)
        toast(renewChainSummary(result) || (result.ok ? '已续期' : '全链没有拿到新令牌'), !result.ok)
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'probe-longterm') {
    const providerId = actionButton.dataset.provider
    if (!providerId) return
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', `/api/providers/${providerId}/probe-longterm`, { full: true })
        state = result.state || state
        renderKeepScroll()
        if (!$('#longterm-modal')?.hidden) openLongTermModal(providerId)
        const probe = result.probe || {}
        const probed = longTermBadge({ longTerm: { tier4: probe.tier4, tier: probe.tier, reason4: probe.reason4, reason: probe.reason } })
        toast(`检测完成：${probed.label}（${probed.reason || ''}）`)
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'set-admin-token') {
    const providerId = actionButton.dataset.provider || actionButton.closest('[data-provider]')?.dataset.provider
    if (!providerId) return
    const value = prompt(
      '粘贴站点后台的登录令牌（浏览器 F12 → Network → 任意 /api/v1/ 请求 → Request Headers 里的 Authorization 值，去掉 Bearer 前缀）\n\n一个后台账号填一次，整站通用。留空表示清除。',
      '',
    )
    if (value === null) return
    try {
      state = await api('PATCH', `/api/providers/${providerId}`, { adminToken: value.trim() || null })
      render()
      toast(value.trim() ? '令牌已保存，点「读余额」试试' : '令牌已清除')
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'refresh-state') {
    await refreshState()
    toast(t('已刷新'))
    return
  }

  // 「测出口」：跑一轮对照探测。几百毫秒、零 token、不打上游，
  // 所以不需要二次确认——它就是一次测量，不改变任何东西。
  if (action === 'egress-probe') {
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', '/api/egress/probe', {})
        await refreshState()
        const ok = (result.egress?.targets || []).filter((t) => t.ok).length
        const total = (result.egress?.targets || []).length
        toast(
          result.verdict === 'ok'
            ? t('出口正常：{ok}/{total} 个对照地址通', { ok, total })
            : t('出口有问题：只有 {ok}/{total} 个对照地址通', { ok, total }),
          result.verdict !== 'ok',
        )
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  // 「重新累积」：先把清单摊开给人看，确认后才落盘。
  // 不直接 confirm 一句「确定吗」——用户看不出会清掉哪些、留下哪些，
  // 而这里动的是派活依据。所以第一次只拿 dryRun，列出来，再问。
  if (action === 'evidence-reset') {
    await withBusy(actionButton, async () => {
      try {
        const preview = await api('POST', '/api/evidence/reset', { dryRun: true })
        if (!preview.affected) {
          toast(t('当前没有需要清的负面状态：失败率、冷却、故障信号都是干净的'))
          return
        }
        const lines = preview.rows.slice(0, 8).map((r) => {
          const bits = []
          if (r.traffic?.fail) bits.push(t('失败 {n} 次', { n: r.traffic.fail }))
          if (r.traffic?.kinds?.length) bits.push(r.traffic.kinds.join('/'))
          if (r.networkProbes) bits.push(t('网络类探针 {n} 条', { n: r.networkProbes }))
          if (r.signals) bits.push(t('故障信号 {n}', { n: r.signals }))
          if (r.reports) bits.push(t('故障上报 {n}', { n: r.reports }))
          if (r.detour) bits.push(t('临时改道'))
          return `· ${offerDisplayLabel(r.offerId)}：${bits.join('、')}`
        })
        const more = preview.affected > lines.length ? `\n…${t('还有 {n} 条', { n: preview.affected - lines.length })}` : ''
        const message = [
          t('会把下面 {n} 条供给的负面状态清零，让它们从此刻重新累积：', { n: preview.affected }),
          '',
          ...lines,
        ].join('\n') + more + '\n\n' + t('清掉：失败率计数、冷却、生效中的故障信号、故障上报、临时改道、网络类探针失败（断网期间的）。\n不动：指纹/截断/计费证据、HTTP 5xx 记录、小时桶、错误账本、决策日志。\n\n确定吗？')
        if (!confirm(message)) return
        const result = await api('POST', '/api/evidence/reset', { dryRun: false, reason: 'decision-page' })
        state = result.state || state
        render()
        toast(t('已重新累积 {n} 条供给', { n: result.cleared?.traffic || 0 }))
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  // ------------------------------------------------ 参考版式动作组（决策页 / 网关页）
  // 「列设置」下拉的开关；点别处自动收起（收起逻辑在本处理器最前面）
  if (action === 'colmenu' || action === 'moremenu') {
    const pop = actionButton.parentElement?.querySelector('.colmenu-pop')
    if (pop) pop.hidden = !pop.hidden
    if (actionButton.hasAttribute('data-probe-filter-menu') && pop) probeFilterOpen = !pop.hidden
    return
  }

  // 决策页「准入门禁」折叠条：原生 details 点击自己会翻 open，但 15 秒轮询
  // 重绘会把展开态冲掉——这里记进模块级变量，重绘后原样还原
  if (action === 'gate-adv') {
    gateAdvOpen = !gateAdvOpen
    renderDecision()
    return
  }

  // 决策页「重置」：只动展示状态（搜索、列显示、折叠），不碰任何数据
  if (action === 'decision-reset') {
    filters.decision = ''
    hiddenCols.decision = []
    saveHiddenCols()
    collapsedPanels.clear()
    renderDecision()
    translateDom($('#view-decision') || document.body)
    toast(t('已重置搜索、列显示与折叠'))
    return
  }

  if (action === 'decision-export') {
    exportDecisionCsv()
    return
  }

  if (action === 'channels-refresh') {
    await withBusy(actionButton, () => loadChannels({ force: true }))
    return
  }

  if (action === 'gwlog-refresh') {
    await withBusy(actionButton, () => loadGatewayLog({ force: true }))
    if (gwLog.error) toast(`${t('载入失败')}：${gwLog.error}`, true)
    else toast(t('已刷新'))
    return
  }

  if (action === 'gwlog-filter-reset') {
    for (const key of Object.keys(gwFilters)) gwFilters[key] = ''
    filters.gwlog = ''
    renderGateway()
    return
  }

  if (action === 'toggle-autorefresh') {
    setAutoRefresh(!autoRefresh)
    // 切换必须有提示：绿色=开着（每 15 秒一次），灰色=关了
    toast(autoRefresh ? t('自动同步已开启（每 15 秒一次）') : t('自动同步已关闭'))
    return
  }

  // ---------------------------------------------------- 诊断系统 · 结论与体检
  // 一键体检：用户亲手点才真的打上游（会花 token，所以只在这里触发）
  if (action === 'checkup-run') {
    if (checkupRunning) return
    checkupRunning = true
    checkupReport = null
    renderDiagnosis()
    translateDom($('#view-diagnosis') || document.body)
    try {
      // 优先体检「当前决策聚焦的模型」，没选就由后端挑前几条供给
      const modelKey = state.settings?.focusModel || state.headline?.model || null
      checkupReport = await api('POST', '/api/diagnosis/checkup', { modelKey })
      // 体检后的新证据要反映到诊断结论里
      await loadDiagnosis()
    } catch (error) {
      toast(`体检失败：${error.message}`)
    } finally {
      checkupRunning = false
      renderDiagnosis()
      renderDiagnostics()
      translateDom($('#view-diagnosis') || document.body)
    }
    return
  }

  // 测试故障上报通道（真发一条，验证自动路由能收到）
  if (action === 'fault-test') {
    try {
      const r = await api('POST', '/api/faults/test', {})
      toast(r.hint || (r.ok ? '上报通道畅通' : '上报失败'))
      await loadDiagnosis()
      renderDiagnostics()
      translateDom($('#view-diagnosis') || document.body)
    } catch (error) {
      toast(`测试失败：${error.message}`)
    }
    return
  }

  // 展开/收起某条结论下被归因收敛进来的派生症状
  if (action === 'finding-related') {
    const key = actionButton.dataset.key
    if (key) {
      if (expandedFindings.has(key)) expandedFindings.delete(key)
      else expandedFindings.add(key)
      renderDiagnosis()
      renderDiagnostics()
      translateDom($('#view-diagnosis') || document.body)
    }
    return
  }

  // 长期评价切维度（纯前端重渲染，不重新拉数据）
  if (action === 'longterm-dim') {
    longTermDim = actionButton.dataset.dim || 'byProvider'
    renderDiagnosis()
    renderDiagnostics()
    translateDom($('#view-diagnosis') || document.body)
    return
  }

  // 调试数据面板：错误账本 / 供给表现（默认收起，互斥展开）
  if (action === 'diagnosis-pane') {
    const pane = actionButton.dataset.pane || 'none'
    diagnosisPane = diagnosisPane === pane ? 'none' : pane
    renderDiagnosis()
    renderDiagnostics()
    translateDom($('#view-diagnosis') || document.body)
    return
  }

  // ---------------------------------------------------- 异常诊断 · 空回合守卫
  if (action === 'diag-set-mode') {
    const mode = actionButton.dataset.mode
    try {
      await api('PATCH', '/api/diagnostics', { mode })
      await loadDiagnostics()
      toast(mode === 'same' ? t('已切换：同站补问') : t('已切换：换一家补问'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'diag-refresh') {
    await loadDiagnostics()
    toast(t('已刷新'))
    return
  }

  if (action === 'diag-clear-events') {
    if (!confirm(t('清空空回合记录？只清发生记录，开关和当前改道都不动，清空后无法恢复。'))) return
    try {
      await api('DELETE', '/api/diagnostics/events')
      await loadDiagnostics()
      toast(t('记录已清空'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'diag-resolve-detour') {
    const offerId = actionButton.dataset.offer
    try {
      await api('DELETE', `/api/diagnostics/detours/${offerId}`)
      await loadDiagnostics()
      toast(t('已切回原站'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'ignored-models') {
    openIgnoredModels()
    return
  }

  if (action === 'reset-currency') {
    const offerId = actionButton.dataset.offer
    try {
      // 清掉手选标记：之后同步按站方声明的币种落价
      state = await api('PATCH', `/api/offers/${offerId}`, { currencySource: 'site' })
      render()
      toast(t('已恢复跟随站点：下次同步按站方声明的币种落价'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'merge-models') {
    openModelMerge()
    return
  }

  if (action === 'merge-do') {
    await doMergeModels(actionButton)
    return
  }

  if (action === 'merge-split') {
    await withBusy(actionButton, async () => {
      try {
        state = await api('POST', '/api/models/split', { name: actionButton.dataset.name })
        render()
        openModelMerge()
        toast(t('已拆开 {name}，它不再和别的写法合并', { name: actionButton.dataset.name }))
      } catch (error) {
        toast(String(error), true)
      }
    })
    return
  }

  if (action === 'merge-unalias') {
    await withBusy(actionButton, async () => {
      try {
        state = await api('DELETE', `/api/models/alias?name=${encodeURIComponent(actionButton.dataset.name)}`)
        render()
        openModelMerge()
        toast(t('已恢复 {name} 的自动归并', { name: actionButton.dataset.name }))
      } catch (error) {
        toast(String(error), true)
      }
    })
    return
  }

  if (action === 'merge-reset') {
    await withBusy(actionButton, async () => {
      try {
        state = await api('POST', '/api/models/aliases/reset')
        render()
        openModelMerge()
        toast(t('已清空所有手动合并，全部回到自动归并'))
      } catch (error) {
        toast(String(error), true)
      }
    })
    return
  }

  if (action === 'mark-free') {
    const offerId = actionButton.dataset.offer
    await withBusy(actionButton, async () => {
      try {
        // 这行还有暂存中的改价：先落库再覆盖，免得被冲掉
        if (pendingPriceEdits.has(offerId)) await flushPriceEdits(offerId)
        // 免费池的判据是「实际价 = 0」，不是分组名里带「免费」两个字。
        // 价格留空是 null（没填），和 0 不是一回事，所以这里显式写 0。
        const result = await api('PATCH', `/api/offers/${offerId}`, {
          pricingMode: 'manual',
          ratio: null,
          inPrice: 0,
          outPrice: 0,
          currency: 'CNY',
        })
        state = result
        const local = pricingOffers.offers?.find((o) => o.id === offerId)
        if (local) {
          local.pricingMode = 'manual'
          local.ratio = null
          local.inPrice = 0
          local.outPrice = 0
          local.currency = 'CNY'
        }
        render()
        toast('已标为免费，去「免费」页看看')
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (action === 'toggle-detail') {
    const row = actionButton.closest('[data-offer]')
    const offerId = row?.dataset.offer
    const detail = offerId ? document.querySelector(`[data-detail-for="${offerId}"]`) : null
    if (detail) detail.hidden = !detail.hidden
    return
  }

  if (action === 'probe') {
    const offerId = actionButton.closest('[data-offer]').dataset.offer
    await runProbeJob({ offerId, limit: 1 }, { label: t('单条探测 ') })
    return
  }

  if (action === 'add-pause-window') {
    const windows = Array.isArray(state.settings.probePauseWindows) ? state.settings.probePauseWindows : []
    if (windows.length >= 12) {
      toast('最多 12 段，够覆盖一整天的作息了', true)
      return
    }
    // 默认「晚上 11 点到早上 7 点」：最常见的场景就是睡觉这段
    const next = [...windows, { id: `w${Date.now().toString(36)}`, start: '23:00', end: '07:00' }]
    try {
      state = await api('PATCH', '/api/settings', { probePauseWindows: next })
      render()
      toast('已加一段 23:00 至 07:00，点时间就能改')
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'del-pause-window') {
    const id = actionButton.closest('[data-pause]')?.dataset.pause
    const next = (state.settings.probePauseWindows || []).filter((w) => w.id !== id)
    try {
      state = await api('PATCH', '/api/settings', { probePauseWindows: next })
      render()
      toast('已删除这段')
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'clear-probe-filter') {
    probeFilters.providerIds.clear()
    probeFilters.groups.clear()
    probeFilters.models.clear()
    render()
    return
  }

  if (action === 'probe-all-lite' || action === 'probe-all-full') {
    // 前端按筛选条件算好目标清单，服务端照单全收（不再默认砍到 5 个）。
    // 清单为空就提示，不让用户点了个寂寞。
    const lite = action === 'probe-all-lite'
    const allTargets = probeFilteredOffers()
    const targets = probeRunTargetsOf(allTargets)
    if (targets.length === 0) {
      const skipped = allTargets.length - targets.length
      toast(skipped > 0
        ? `1 小时内明确不可用的 ${skipped} 个已跳过，没有其他可探测的模型`
        : '筛选条件下没有可探测的模型，先调一下筛选', true)
      return
    }
    // 每个模型的请求数固定写在这里（Lite 2 发 / 全量 4 发，见 core/probe/probe.js），
    // 不再写死「5 个」——那句话在改成四连发之后就已经是错的了
    const perModel = lite ? 2 : 4
    // 一次探十几个以上会真实花钱，超过 10 个先确认一次
    if (
      targets.length > 10 &&
      !confirm(
        `将用${lite ? ' Lite ' : '全量'}方案探测 ${targets.length} 个模型：每个发 ${perModel} 个请求，共约 ${targets.length * perModel} 个，可能消耗较多 Token。继续？`,
      )
    )
      return
    await runProbeJob(
      { offerIds: targets.map((o) => o.id), lite },
      { label: lite ? t('Lite 探测 ') : t('全量探测 '), button: actionButton, lite },
    )
    return
  }

  if (action === 'probe-spend-clear') {
    // 不可逆，先问一句：只清账本，不动探测结果与评分
    if (!confirm('清除探针花费统计？\n\n只会把这份花费账本归零（总金额、分站金额、半小时趋势），已经跑过的探测结果和评分不受影响。')) return
    await withBusy(actionButton, async () => {
      const res = await api('DELETE', '/api/probes/spend')
      probeSpend = res.probeSpend || null
      probeSpendAttemptAt = Date.now()
      if (activeTab === 'probes') {
        renderProbes()
        translateDom($('#view-probes') || document.body)
      }
      toast(t('探针花费统计已清除'))
    })
    return
  }

  if (action === 'copy-base') {
    await copyWithFeedback(`${location.origin}/v1`, '网关地址已复制', '网关地址')
    return
  }

  if (action === 'copy-gwkey') {
    const id = actionButton.closest('[data-gwkey]').dataset.gwkey
    const record = state.gateway.keys.find((k) => k.id === id)
    if (record) await copyWithFeedback(record.key, `已复制「${record.name}」的 Key`, '网关 Key')
    return
  }

  if (action === 'gwkey-manual-mode' || action === 'gwkey-smart-mode' || action === 'gwkey-optional-smart-mode') {
    const id = actionButton.closest('[data-gwkey]').dataset.gwkey
    const manual = action === 'gwkey-manual-mode'
    const targetMode = manual ? 'manual' : action === 'gwkey-smart-mode' ? 'smart' : 'optionalSmart'
    const record = state.gateway?.keys?.find((k) => k.id === id)
    if (!record) return
    const currentMode = gatewayKeyModeOf(record)
    if (currentMode === targetMode) {
      toast(targetMode === 'smart' ? t('当前已经是智能决策模式') : targetMode === 'optionalSmart' ? t('当前已经是可选智能模式') : t('当前已经是手动选择模式'))
      return
    }
    if (manual && (currentMode === 'smart' || currentMode === 'optionalSmart')) {
      // 从智能类模式切回手动：先打开选择器。取消 / 一个都不勾会保留旧名单，不影响原模式生效。
      openGatewayModelAccess(id, { smartMode: true })
      return
    }
    if (targetMode === 'optionalSmart') {
      // 可选智能从空名单开始：一个都不勾就是智能决策全量，勾几个就只放几个。
      openGatewayModelAccess(id, { optionalSmartMode: true, clearSelection: true })
      return
    }
    await withBusy(actionButton, async () => {
      state = await api('PATCH', `/api/gateway/keys/${id}`, { modelAccessMode: targetMode })
      render()
      toast(targetMode === 'manual' ? t('已改为手动选择模型') : t('已改为智能决策模型'))
    })
    return
  }

  if (action === 'edit-gwkey-models') {
    openGatewayModelAccess(actionButton.closest('[data-gwkey]').dataset.gwkey)
    return
  }

  if (action === 'close-gw-model-access') {
    $('#gateway-model-access-modal')?.remove()
    return
  }

  if (action === 'copy-new-gwkey') {
    if (lastCreatedGatewayKey) {
      await copyWithFeedback(lastCreatedGatewayKey.key, '已复制新 Key', '网关 Key')
    }
    return
  }

  if (action === 'dismiss-new-gwkey') {
    lastCreatedGatewayKey = null
    render()
    return
  }

  if (action === 'rotate-gwkey') {
    const id = actionButton.closest('[data-gwkey]').dataset.gwkey
    const record = state.gateway.keys.find((k) => k.id === id)
    if (!confirm(`轮换「${record?.name || ''}」的 Key？旧 Key 立即失效。`)) return
    await withBusy(actionButton, async () => {
      state = await api('POST', `/api/gateway/keys/${id}/rotate`, {})
      lastCreatedGatewayKey = state.gateway.keys.find((k) => k.id === id) || null
      render()
      toast('已轮换，记得更新客户端配置')
    })
    return
  }

  if (action === 'toggle-gwkey') {
    const id = actionButton.closest('[data-gwkey]').dataset.gwkey
    const record = state.gateway.keys.find((k) => k.id === id)
    if (!record) return
    const next = !record.enabled
    await withBusy(actionButton, async () => {
      state = await api('PATCH', `/api/gateway/keys/${id}`, { enabled: next })
      render()
      toast(next ? '已启用' : '已停用')
    })
    return
  }

  if (action === 'del-gwkey') {
    const id = actionButton.closest('[data-gwkey]').dataset.gwkey
    const record = state.gateway.keys.find((k) => k.id === id)
    if (!confirm(`删除 Key「${record?.name || ''}」？使用它的客户端会立即失效。`)) return
    await withBusy(actionButton, async () => {
      state = await api('DELETE', `/api/gateway/keys/${id}`)
      render()
      toast('已删除')
    })
    return
  }

  if (action === 'toggle-gateway') {
    const next = !state.gateway.enabled
    await withBusy(actionButton, async () => {
      state = await api('PATCH', '/api/gateway', { enabled: next })
      render()
      toast(next ? '网关已开启' : '网关已关闭')
    })
    return
  }

  // 局域网开关：开了之后这个面板在局域网网卡上也存在了，靠令牌守门。
  // 所以打开前必须确认一次，把「仅限局域网」这句话当面再说一遍
  if (action === 'toggle-lan') {
    const next = !state.lan?.enabled
    await withBusy(actionButton, async () => {
      // 用户当面确认过「仅局域网」，显式开启要带上 force（后端会记住「有人关过它」）
      state = await api('PATCH', '/api/settings', next ? { lanPanel: true, lanPanelForce: true } : { lanPanel: false })
      render()
      if (!next) {
        toast('已关闭局域网访问')
        return
      }
      const lan = state.lan || {}
      toast(lan.open ? `已开启：${lan.url}` : `开关已打开，但监听器没起来：${lan.error || '原因未知'}`)
    })
    return
  }

  if (action === 'copy-lan-token') {
    const token = String(state.lan?.token || '')
    if (!token) return
    await copyWithFeedback(token, '局域网访问令牌已复制', '局域网访问令牌')
    return
  }

  if (action === 'copy-lan-link') {
    const lan = state.lan || {}
    const token = String(lan.token || '')
    if (!lan.url || !token) return
    await copyWithFeedback(
      `${lan.url}?token=${encodeURIComponent(token)}`,
      '带令牌的链接已复制，在别的设备上直接打开即可',
      '带令牌的链接',
    )
    return
  }

  if (action === 'rotate-lan-token') {
    if (!confirm('重置局域网访问令牌？已经打开的链接和 cookie 会立刻失效。')) return
    await withBusy(actionButton, async () => {
      state = await api('POST', '/api/lan/token/rotate', {})
      render()
      toast('令牌已重置，请用新的带令牌链接')
    })
    return
  }
})

document.addEventListener('submit', async (event) => {
  const importForm = event.target.closest('#form-import-session')
  if (importForm) {
    event.preventDefault()
    const btn = importForm.querySelector('button[type="submit"]')
    await withBusy(btn, async () => {
      try {
        state = await api('POST', `/api/providers/${importForm.dataset.provider}/import-session`, { session: importForm.elements.session.value })
        closeLoginModal()
        render()
        toast('登录凭据验证成功，正在重新读取余额')
      } catch (error) {
        const box = $('#token-login-error')
        box.hidden = false
        box.textContent = withProxyHint(error.message)
      }
    })
    return
  }
  const loginForm = event.target.closest('#form-login')
  if (loginForm) {
    event.preventDefault()
    const submitBtn = loginForm.querySelector('button[type="submit"]')
    if (submitBtn?.disabled) return
    const providerId = loginForm.dataset.provider
    if (providerId) await runUnifiedLogin(providerId, submitBtn)
    return
  }

  const gwForm = event.target.closest('[data-form="add-gwkey"]')
  if (gwForm) {
    event.preventDefault()
    // 提交期间禁用：双击会连建两把 Key
    const submitBtn = gwForm.querySelector('button[type="submit"], button:not([type])')
    if (submitBtn?.disabled) return
    if (submitBtn) submitBtn.disabled = true
    const data = Object.fromEntries(new FormData(gwForm))
    try {
      state = await api('POST', '/api/gateway/keys', {
        name: data.name,
        monthlyTokenLimit: data.monthlyTokenLimit === '' ? null : Number(data.monthlyTokenLimit),
      })
      lastCreatedGatewayKey = state.gateway.keys[state.gateway.keys.length - 1] || null
      render()
      toast('Key 已创建')
    } catch (error) {
      toast(error.message, true)
      if (submitBtn) submitBtn.disabled = false
    }
    return
  }

  const modelAccessForm = event.target.closest('[data-form="gateway-model-access"]')
  if (modelAccessForm) {
    event.preventDefault()
    const submit = modelAccessForm.querySelector('[type="submit"]')
    if (submit?.disabled) return
    if (submit) submit.disabled = true
    const values = new FormData(modelAccessForm)
    // 行级范围：每条 = [站点, 分组, 模型]。同名模型在不同分组互不联动。
    const scopes = [...new Set(values.getAll('modelRows'))].map((key) => {
      const [providerId, group, model] = JSON.parse(key)
      return { providerId, group, model }
    })
    const fromSmart = modelAccessForm.dataset.smartMode === '1' && scopes.length === 0
    const optionalSmart = modelAccessForm.dataset.optionalSmartMode === '1'
    try {
      state = await api('PATCH', `/api/gateway/keys/${modelAccessForm.dataset.keyId}`, {
        modelAccessMode: fromSmart ? 'smart' : optionalSmart ? 'optionalSmart' : 'manual',
        modelAccess: {
          enabled: scopes.length > 0,
          models: [],
          scopes,
        },
      })
      $('#gateway-model-access-modal')?.remove()
      render()
      toast(fromSmart ? '已保持智能决策模型' : optionalSmart ? '已保存可选智能模型' : 'Key 模型已保存')
    } catch (error) {
      toast(error.message, true)
      if (submit) submit.disabled = false
    }
    return
  }

  // 站点级的 API 端点：整站共用一个，所以不跟 Key 表单混在一起
  const apiBaseForm = event.target.closest('[data-form="api-base"]')
  if (apiBaseForm) {
    event.preventDefault()
    const providerId = apiBaseForm.dataset.provider || apiBaseForm.closest('[data-provider]')?.dataset.provider
    const value = String(new FormData(apiBaseForm).get('apiBase') || '').trim()
    if (!value) {
      toast('API 端点不能为空——填网站地址 + /v1', true)
      return
    }
    const btn = apiBaseForm.querySelector('button[type="submit"]')
    if (btn) btn.disabled = true
    try {
      state = await api('PATCH', `/api/providers/${providerId}`, { apiBase: value })
      render()
      toast('API 端点已保存')
    } catch (error) {
      toast(error.message, true)
      if (btn) btn.disabled = false
    }
    return
  }

  const form = event.target.closest('[data-form="add-key"]')
  if (!form) return
  event.preventDefault()
  const keySubmitBtn = form.querySelector('button[type="submit"], button:not([type])')
  if (keySubmitBtn?.disabled) return
  if (keySubmitBtn) keySubmitBtn.disabled = true
  const providerId = form.closest('[data-provider]').dataset.provider
  const data = Object.fromEntries(new FormData(form))
  try {
    const inModal = Boolean(form.closest('#prov-modal-body'))
    state = await api('POST', '/api/credentials', { ...data, providerId })
    render()
    if (inModal) reopenProvPanel(form, 'keys')
    toast('Key 已加密保存')
  } catch (error) {
    toast(error.message, true)
    if (keySubmitBtn) keySubmitBtn.disabled = false
  }
})

// 搜索框：只重渲染当前页，然后恢复焦点与光标
// ---------------------------------------------------------------- 拖拽排序
// 只认卡片右上那颗「名次」作为把手：整卡可拖会让选文字、点按钮都变别扭。
let dragProviderId = null

function clearDropMarks() {
  document
    .querySelectorAll('.prov-card.drop-before, .prov-card.drop-after, .prov-card.dragging, .drop-zone.active')
    .forEach((node) => node.classList.remove('drop-before', 'drop-after', 'dragging', 'active'))
}

document.addEventListener('dragstart', (event) => {
  const handle = event.target.closest?.('.prov-pri')
  if (!handle) return
  const card = handle.closest('.prov-card')
  if (!card) return
  dragProviderId = handle.dataset.provider
  card.classList.add('dragging')
  // 分页时只有当前页的卡片在 DOM 里，拖不到别的页——给两个「放到最前 / 最后」的落点
  document.body.classList.add('prov-dragging')
  event.dataTransfer.effectAllowed = 'move'
  // Firefox 必须 setData 才会真的开始拖
  event.dataTransfer.setData('text/plain', dragProviderId)
})

document.addEventListener('dragover', (event) => {
  if (!dragProviderId) return
  const zone = event.target.closest?.('.drop-zone')
  if (zone) {
    event.preventDefault()
    zone.classList.add('active')
    return
  }
  document.querySelectorAll('.drop-zone.active').forEach((node) => node.classList.remove('active'))
  // 拖动时靠边自动滚动：列表在 .content 里滚，浏览器的原生自动滚动不认它，
  // 不自己滚的话第二页的卡片永远拖不到第一页。
  const scroller = document.querySelector('.content')
  if (scroller) {
    const box = scroller.getBoundingClientRect()
    const edge = 72
    if (event.clientY < box.top + edge) scroller.scrollTop -= 18
    else if (event.clientY > box.bottom - edge) scroller.scrollTop += 18
  }
  const card = event.target.closest?.('.prov-card')
  if (!card) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'move'
  const rect = card.getBoundingClientRect()
  const after = event.clientY > rect.top + rect.height / 2
  clearDropMarks()
  document.querySelector(`.prov-pri[data-provider="${dragProviderId}"]`)?.closest('.prov-card')?.classList.add('dragging')
  card.classList.add(after ? 'drop-after' : 'drop-before')
})

document.addEventListener('drop', async (event) => {
  if (!dragProviderId) return
  const zone = event.target.closest?.('.drop-zone')
  if (zone) {
    event.preventDefault()
    const dragged = dragProviderId
    clearDropMarks()
    dragProviderId = null
    document.body.classList.remove('prov-dragging')
    // 「上一页」= 挪到上一页的最后一格；「下一页」= 挪到下一页的第一格
    const totalPages = Math.max(1, Math.ceil((state.providers || []).length / SITE_PAGE_SIZE))
    const toPrev = zone.dataset.drop === 'prev'
    if (toPrev && sitePage <= 1) {
      toast('已经是第一页了，没有上一页可以放', true)
      return
    }
    if (!toPrev && sitePage >= totalPages) {
      toast('已经是最后一页了，没有下一页可以放', true)
      return
    }
    const order = (state.providers || []).map((p) => p.id).filter((id) => id !== dragged)
    const targetIndex = toPrev
      ? Math.max(0, (sitePage - 1) * SITE_PAGE_SIZE - 1)
      : Math.min(order.length, sitePage * SITE_PAGE_SIZE)
    order.splice(targetIndex, 0, dragged)
    await persistOrder(order, dragged)
    return
  }
  const card = event.target.closest?.('.prov-card')
  if (!card) return
  event.preventDefault()
  const targetId = card.querySelector('.prov-pri')?.dataset.provider
  const dragged = dragProviderId
  const after = card.classList.contains('drop-after')
  clearDropMarks()
  dragProviderId = null
  document.body.classList.remove('prov-dragging')
  if (!targetId || targetId === dragged) return

  const order = (state.providers || []).map((p) => p.id).filter((id) => id !== dragged)
  const at = order.indexOf(targetId)
  order.splice(after ? at + 1 : at, 0, dragged)
  await persistOrder(order, dragged)
})

document.addEventListener('dragend', () => {
  dragProviderId = null
  document.body.classList.remove('prov-dragging')
  clearDropMarks()
})

// ------------------------------------------------ 比价分组拖拽排序
// 把手在组头左边的 grip：拖动调整分组（模型）之间的顺序，落库 db.pricingGroupOrder。
// 改价格永远不影响分组顺序——拖拽是唯一改变分组顺序的方式（见 core/pricing/pricing.js）
let dragGroupKey = null

document.addEventListener('dragstart', (event) => {
  const grip = event.target.closest?.('.pricing-grip')
  if (!grip) return
  dragGroupKey = grip.dataset.model
  grip.closest('.table-wrap')?.classList.add('dragging')
  event.dataTransfer.effectAllowed = 'move'
  event.dataTransfer.setData('text/plain', dragGroupKey)
})

document.addEventListener('dragover', (event) => {
  if (!dragGroupKey) return
  const wrap = event.target.closest?.('#view-pricing .table-wrap')
  if (!wrap) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'move'
  const head = wrap.querySelector('.group-head')
  if (!head) return
  const rect = head.getBoundingClientRect()
  const after = event.clientY > rect.top + rect.height / 2
  document.querySelectorAll('.table-wrap.drop-before, .table-wrap.drop-after, .table-wrap.dragging').forEach((n) =>
    n.classList.remove('drop-before', 'drop-after', 'dragging'),
  )
  wrap.querySelector('.pricing-grip')?.closest('.table-wrap').classList.add('dragging')
  wrap.classList.add(after ? 'drop-after' : 'drop-before')
})

document.addEventListener('drop', async (event) => {
  const wrap = event.target.closest?.('#view-pricing .table-wrap')
  if (!dragGroupKey || !wrap) return
  event.preventDefault()
  const targetKey = wrap.querySelector('.pricing-grip')?.dataset.model
  const after = wrap.classList.contains('drop-after')
  document.querySelectorAll('.table-wrap.drop-before, .table-wrap.drop-after, .table-wrap.dragging').forEach((n) =>
    n.classList.remove('drop-before', 'drop-after', 'dragging'),
  )
  const dragged = dragGroupKey
  dragGroupKey = null
  if (!targetKey || targetKey === dragged) return
  // 顺序以 state.ranked 全集为准（含收起/被搜索滤掉的组）：拖到谁旁边就插到谁前面/后面
  const order = (state.ranked || []).map((g) => g.modelKey).filter((key) => key !== dragged)
  const at = order.indexOf(targetKey)
  if (at === -1) return
  order.splice(after ? at + 1 : at, 0, dragged)
  try {
    state = await api('PUT', '/api/pricing/order', { order })
    render()
    toast(t('分组顺序已保存（改价格不会再打乱它）'))
  } catch (error) {
    toast(error.message, true)
  }
})

document.addEventListener('dragend', () => {
  dragGroupKey = null
  document.querySelectorAll('.table-wrap.drop-before, .table-wrap.drop-after, .table-wrap.dragging').forEach((n) =>
    n.classList.remove('drop-before', 'drop-after', 'dragging'),
  )
})

/** 落位后统一提交顺序：只在对话框/序列结束后调一次接口，避免中间态 */
async function persistOrder(order, dragged) {
  try {
    state = await api('POST', '/api/providers/reorder', { ids: order })
    // 落在哪一页就翻到哪一页，否则跨页拖完看起来像「没生效」
    sitePage = Math.floor(order.indexOf(dragged) / SITE_PAGE_SIZE) + 1
    render()
    const name = (state.providers || []).find((p) => p.id === dragged)?.name || '站点'
    toast(`「${name}」已移到第 ${order.indexOf(dragged) + 1} 位`)
  } catch (error) {
    toast(error.message, true)
  }
}

// --------------------------------------------------- 决策页候选行：拖拽排序 + 点选勾选
// 两套交互独立，走同一条指针事件路径：按下后挪动超过 4px 就是拖拽（整行都能拖，
// 把手只是视觉提示），落位后保存整表顺序（含暂时不登场的行）——这只改「没勾选时
// 按什么先后派活」；没挪动就是点一下 = 勾它为「当前使用」，顺序完全不动，再点
// 一下取消勾选。勾选 > 拖的顺序 > 自动排序；勾选的牌哪怕准入没放行也算数
// （人的明确指定，探针准入管不住人手点的），真发失败了照样沿候选链故障转移。
//
// 刻意不用 HTML5 draggable：<tr draggable> 在部分浏览器里根本起不了拖，
// 用户看到的就是「拖不动」（站点卡能用是因为它的把手是个 span）。这里用指针事件
// 自己做，按住整行任意位置都能拖，指针越过相邻行的中线就把行原地挪过去。
let rowDrag = null // { row, tbody, container, startX, startY, pointerId, dragging, fromOrder }

/** 靠边自动滚动：长表格里靠后的行否则永远拖不到第一行 */
function autoScrollWhileDragging(clientY) {
  const scroller = document.querySelector('.content')
  if (!scroller) return
  const box = scroller.getBoundingClientRect()
  const edge = 72
  if (clientY < box.top + edge) scroller.scrollTop -= 18
  else if (clientY > box.bottom - edge) scroller.scrollTop += 18
}

function endRowDrag() {
  const drag = rowDrag
  rowDrag = null
  if (!drag) return null
  drag.row.classList.remove('dragging')
  document.body.classList.remove('row-dragging')
  return drag
}

document.addEventListener('pointerdown', (event) => {
  if (event.button !== 0) return
  const row = event.target.closest?.('tr.dec-row')
  if (!row) return
  const container = row.closest('[data-model]')
  const tbody = row.parentElement
  if (!container || !tbody) return
  rowDrag = {
    row,
    tbody,
    container,
    startX: event.clientX,
    startY: event.clientY,
    pointerId: event.pointerId,
    dragging: false,
    fromOrder: [...tbody.querySelectorAll('tr.dec-row')].map((tr) => tr.dataset.offer),
  }
})

document.addEventListener('pointermove', (event) => {
  const drag = rowDrag
  if (!drag || event.pointerId !== drag.pointerId) return
  // 移动超过 4px 才算拖，否则点一下也会被当成拖拽
  if (!drag.dragging) {
    if (Math.abs(event.clientY - drag.startY) < 4 && Math.abs(event.clientX - drag.startX) < 4) return
    drag.dragging = true
    drag.row.classList.add('dragging')
    document.body.classList.add('row-dragging')
  }
  event.preventDefault()
  autoScrollWhileDragging(event.clientY)

  const rows = [...drag.tbody.querySelectorAll('tr.dec-row')]
  const last = rows[rows.length - 1]
  if (last && last !== drag.row && event.clientY > last.getBoundingClientRect().bottom) {
    // 拖到最后一行下面：直接挪到末尾
    drag.tbody.appendChild(drag.row)
    return
  }
  for (const tr of rows) {
    if (tr === drag.row) continue
    const rect = tr.getBoundingClientRect()
    if (event.clientY < rect.top || event.clientY > rect.bottom) continue
    const ref = event.clientY < rect.top + rect.height / 2 ? tr : tr.nextElementSibling
    if (drag.row.nextElementSibling !== ref) drag.tbody.insertBefore(drag.row, ref)
    break
  }
})

document.addEventListener('pointerup', async (event) => {
  const drag = rowDrag
  if (!drag || event.pointerId !== drag.pointerId) return
  endRowDrag()
  const modelKey = drag.container.dataset.model
  const decision = state.decisions?.find((d) => d.modelKey === modelKey)
  if (!decision) return
  if (drag.dragging) {
    // 拖拽落位：按拖完的 DOM 顺序保存
    const visibleOrder = [...drag.tbody.querySelectorAll('tr.dec-row')].map((tr) => tr.dataset.offer)
    if (visibleOrder.join() === drag.fromOrder.join()) return
    // 「只显示可使用」开着时 DOM 里只有可见行：提交前把被隐藏的供给塞回它原来的
    // 槽位，否则一次拖动就会把它们从手动顺序里挤掉（服务端是整表覆盖，见 setManualOrder）
    const visibleSet = new Set(visibleOrder)
    const full = decision.candidates.map((c) => c.offerId)
    const order = full.map((id) => (visibleSet.has(id) ? visibleOrder.shift() : id))
    while (visibleOrder.length > 0) order.push(visibleOrder.shift())
    await persistDecisionOrder(modelKey, order)
  } else {
    // 没挪动 = 点选：勾它为「当前使用」，顺序完全不动；再点一下取消勾选
    const picked = drag.row.dataset.offer
    if (!picked) return
    await pickDecision(modelKey, picked === decision.pinnedOfferId ? '' : picked)
  }
})

// 拖到一半被打断（触摸滚动、系统手势）：把行放回服务端记着的顺序
document.addEventListener('pointercancel', () => {
  const drag = endRowDrag()
  if (drag?.dragging) render()
})

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Escape' || !rowDrag?.dragging) return
  endRowDrag()
  render()
})

/** 点选勾选/取消勾选：只改「当前使用」，不碰顺序；重画会丢滚动位置，自己存一下 */
async function pickDecision(modelKey, offerId) {
  const scroller = document.querySelector('.content')
  const scrollTop = scroller ? scroller.scrollTop : 0
  try {
    state = await api('POST', `/api/decisions/${encodeURIComponent(modelKey)}/pick`, { offerId })
    render()
    if (scroller) scroller.scrollTop = scrollTop
    if (!offerId) {
      toast(t('已取消勾选，回到按顺序自动选'))
      return
    }
    const c = (state.decisions || []).find((d) => d.modelKey === modelKey)?.candidates?.find((x) => x.offerId === offerId)
    const name = c ? `${c.providerName || '—'}${c.group ? `（${c.group}）` : ''}` : modelKey
    toast(t('已勾选 {name} 为当前使用', { name }))
  } catch (error) {
    toast(error.message, true)
  }
}

/** 拖拽落位后提交整表顺序：重画会丢滚动位置，自己存一下 */
async function persistDecisionOrder(modelKey, order) {
  const scroller = document.querySelector('.content')
  const scrollTop = scroller ? scroller.scrollTop : 0
  try {
    state = await api('PUT', `/api/decisions/${encodeURIComponent(modelKey)}/order`, { order })
    render()
    if (scroller) scroller.scrollTop = scrollTop
    toast(t('「{model}」已保存手动顺序，没勾选时按这个先后派活', { model: modelKey }))
  } catch (error) {
    toast(error.message, true)
  }
}

// 铅笔：就地改名（内联输入框，Enter / 失焦保存，Esc 取消）。三个入口共用这一条。
document.addEventListener('click', (event) => {
  const pencil = event.target.closest?.('[data-act="rename-group"]')
  if (!pencil) return
  event.preventDefault()
  event.stopPropagation()
  const chip = pencil.closest('.badge, .group-chip') || pencil.parentElement
  beginInlineGroupRename(chip, pencil.dataset.provider || '', pencil.dataset.group || '')
}, true)

// 双击站点卡上的分组胶囊也能改名（和铅笔走同一套内联编辑）
document.addEventListener('dblclick', (event) => {
  const chip = event.target.closest?.('.group-chip[data-group]')
  if (!chip) return
  const providerId = chip.dataset.provider || ''
  const group = chip.dataset.group || ''
  if (!providerId || !group) return
  event.preventDefault()
  event.stopPropagation()
  beginInlineGroupRename(chip, providerId, group)
}, true)

// 分组弹窗顶部的名字可就地编辑：点一下光标落在文字里，点框外自动保存，Esc 取消。
// 用 mousedown 记取消，不在 click 里提前重绘标题——重绘 DOM 会让浏览器丢掉编辑焦点，
// 那样 focusout 拿到的就是旧文本，看起来像「失焦保存不好使」。
let groupTitleOriginal = ''
let groupTitleCancelled = false
function groupTitleEl(target) {
  return target?.closest?.('#group-models-title[data-rename-group]') || null
}
document.addEventListener('focusin', (event) => {
  const title = groupTitleEl(event.target)
  if (!title) return
  groupTitleOriginal = title.textContent
  groupTitleCancelled = false
})
document.addEventListener('mousedown', (event) => {
  const esc = event.target?.closest?.('[data-act="cancel-group-rename"]')
  if (esc) groupTitleCancelled = true
}, true)
document.addEventListener('keydown', (event) => {
  const title = groupTitleEl(event.target)
  if (!title) return
  if (event.key === 'Enter') {
    event.preventDefault()
    title.blur()
  } else if (event.key === 'Escape') {
    event.preventDefault()
    groupTitleCancelled = true
    title.blur()
  }
})
document.addEventListener('focusout', async (event) => {
  const title = groupTitleEl(event.target)
  if (!title) return
  const providerId = title.dataset.renameProvider || ''
  const group = title.dataset.renameGroup || ''
  const next = title.textContent.trim()
  const cancelled = groupTitleCancelled
  groupTitleCancelled = false
  if (cancelled) {
    title.textContent = groupTitleOriginal
    return
  }
  if (!providerId || !group || next === groupTitleOriginal || !next) {
    title.textContent = groupTitleOriginal || group
    return
  }
  // 全局 render() 会重建弹窗，title 这个节点已经不在 DOM 里；别再往它身上写回文本。
  // saveGroupAlias 成功后会重画，新标题自然出现；失败再写回旧文本。
  const ok = await saveGroupAlias(providerId, group, next, { allowClear: false })
  if (!ok && title.isConnected) title.textContent = groupTitleOriginal
})

document.addEventListener('click', (event) => {
  // 忽略模型面板：左栏选组（重画两栏，选中态高亮）
  const pick = event.target.closest?.('[data-ig-pick]')
  if (pick) {
    igSelected = igSelected === pick.dataset.igPick ? null : pick.dataset.igPick
    openIgnoredModels()
    return
  }
  // 右栏的整组批量：一次 PATCH，重画后保持选中
  const bulk = event.target.closest?.('[data-ig-bulk]')
  if (bulk) {
    void bulkIgnoreGroup(bulk.dataset.group, bulk.dataset.igBulk === 'ignore')
    return
  }
  // 只看已忽略 / 只看已放行 / 全部（与搜索叠加）
  const filterBtn = event.target.closest?.('[data-ig-filter]')
  if (filterBtn) {
    igFilter = filterBtn.dataset.igFilter || 'all'
    openIgnoredModels()
    return
  }
  // 按通配忽略：先本地试算再确认
  if (event.target.closest?.('[data-ig-glob-run]')) {
    void ignoreByGlob()
    return
  }
  // 勾选的批量忽略 / 恢复
  const checkedBulk = event.target.closest?.('[data-ig-bulk-checked]')
  if (checkedBulk) {
    void bulkIgnoreChecked(checkedBulk.dataset.igBulkChecked === 'ignore')
    return
  }
  if (event.target.closest?.('[data-act="expose-only-checked"]')) {
    void exposeOnlyChecked()
    return
  }
  if (event.target.closest?.('[data-act="ignore-all-models"]')) {
    void ignoreAllModels()
    return
  }
  if (event.target.closest?.('[data-act="expose-reset"]')) {
    void exposeReset()
    return
  }
}, true)

// 密钥面板：勾选 / 全选，就地更新计数与按钮可用态
document.addEventListener('change', (event) => {
  const allBox = event.target.closest?.('[data-key-check-all]')
  const box = event.target.closest?.('[data-key-check]')
  if (!allBox && !box) return
  const pane = event.target.closest('[data-pane="keys"]')
  if (!pane) return
  if (allBox) {
    pane.querySelectorAll('[data-key-check]').forEach((rowBox) => {
      rowBox.checked = allBox.checked
      if (allBox.checked) keyChecked.add(rowBox.dataset.keyCheck)
      else keyChecked.delete(rowBox.dataset.keyCheck)
    })
  } else if (box.checked) keyChecked.add(box.dataset.keyCheck)
  else keyChecked.delete(box.dataset.keyCheck)
  const ids = [...pane.querySelectorAll('[data-key-check]')].map((rowBox) => rowBox.dataset.keyCheck)
  const n = ids.filter((id) => keyChecked.has(id)).length
  const counter = pane.querySelector('[data-key-checked-count]')
  if (counter) counter.textContent = t('已选 {n} 把', { n })
  const checkAll = pane.querySelector('[data-key-check-all]')
  if (checkAll) checkAll.checked = n > 0 && n === ids.length
  const del = pane.querySelector('[data-act="del-keys-selected"]')
  if (del) del.disabled = n === 0
})

// 勾选框：变化时记住，并就地更新「已勾选 N / 按钮可用态」，不重画整块（免得滚动位置乱跳）
document.addEventListener('change', (event) => {
  const box = event.target.closest?.('[data-ig-check]')
  if (!box) return
  const id = box.dataset.igCheck
  if (box.checked) igChecked.add(id)
  else igChecked.delete(id)
  const n = igChecked.size
  const sheet = $('#prov-modal-body')
  if (!sheet) return
  sheet.querySelectorAll('[data-ig-bulk-checked]').forEach((btn) => {
    btn.disabled = n === 0
    btn.textContent = String(btn.textContent).replace(/（\d+）/, `（${n}）`)
  })
  const counter = sheet.querySelector('[data-ig-checked-count]')
  if (counter) counter.textContent = `已勾选 ${n} 个`
})

// ---------------------------------------------------------- 全局搜索
//
// 输入即搜（防抖 220ms）。刻意不做「回车才搜」：这个框是给「我想知道
// 这个词在哪儿出现过」用的，边打边出结果比按回车快得多。
let globalSearchTimer = null
let globalSearchSeq = 0

document.addEventListener('input', async (event) => {
  const box = event.target.closest?.('#global-search')
  if (!box) return
  const q = box.value.trim()
  const panel = $('#global-search-results')
  if (!panel) return
  clearTimeout(globalSearchTimer)
  if (!q) {
    panel.hidden = true
    return
  }
  const seq = ++globalSearchSeq
  globalSearchTimer = setTimeout(async () => {
    try {
      const data = await api('GET', `/api/search?q=${encodeURIComponent(q)}`)
      if (seq !== globalSearchSeq) return // 更晚的输入已经在路上了
      const hits = data.hits || []
      if (hits.length === 0) {
        panel.innerHTML = `<div class="gs-empty">${t('没有匹配「{q}」的内容', { q })}</div>`
      } else {
        panel.innerHTML = hits
          .map(
            (h) => `<button class="gs-hit" data-act="gs-hit"
              data-gs-tab="${esc(h.tab || 'overview')}"
              ${h.model ? `data-model="${esc(h.model)}"` : ''}
              ${h.providerId ? `data-provider-id-pattern="${esc(h.providerId)}"` : ''}>
              <span class="gs-type">${esc(h.type)}</span>
              <span class="gs-title">${esc(h.title)}</span>
              ${h.subtitle ? `<span class="gs-sub">${esc(h.subtitle)}</span>` : ''}
            </button>`,
          )
          .join('')
      }
      panel.hidden = false
    } catch {
      panel.hidden = true
    }
  }, 220)
})

// 点别处收起结果面板
document.addEventListener('click', (event) => {
  if (event.target.closest?.('.global-search-wrap')) return
  const panel = $('#global-search-results')
  if (panel) panel.hidden = true
})

document.addEventListener('change', async (event) => {
  // 验证码类型标注：改完立刻存库；失败就把下拉恢复回原值并说明原因
  if (event.target.id === 'captcha-kind-select') {
    const sel = event.target
    const providerId = sel.dataset.provider || $('#login-modal')?.dataset.provider
    if (!providerId) return
    const next = String(sel.value || '')
    const prev = String(sel.dataset.prev ?? '')
    const hint = $('#captcha-kind-hint')
    sel.disabled = true
    try {
      // 空值 = 恢复自动探测，后端要的是 null 而不是空字符串
      const updated = await api('PATCH', `/api/providers/${providerId}`, { captchaKind: next || null })
      if (updated && Array.isArray(updated.providers)) state = updated
      sel.dataset.prev = next
      const info = captchaKindInfo(next)
      refreshCaptchaKindHint()
      if (hint) hint.textContent = `已标注为：${info.label}，后台登录不再探测`
      render()
    } catch (error) {
      sel.value = prev
      refreshCaptchaKindHint()
      if (hint) hint.textContent = `没保存上：${error.message}`
    } finally {
      sel.disabled = false
    }
    return
  }

  // 手动价格对比：基准模型切换。只改内存状态并原地重绘，不重新拉后端数据。
  if (event.target.id === 'pb-compare-base-sel') {
    pbCompareBase = event.target.value
    void reloadPriceCompare()
    return
  }

  // 组成员：下拉选择添加
  const rgAdd = event.target.closest?.('[data-act="rg-add"]')
  if (rgAdd) {
    const id = rgAdd.dataset.id
    const model = rgAdd.value
    if (!id || !model) return
    const group = (state.routeGroups?.groups || []).find((g) => g.id === id)
    if (!group) return
    const models = [...(group.models || []), model]
    try {
      await api('PATCH', `/api/route-groups/${encodeURIComponent(id)}`, { models })
      state = await api('GET', '/api/state')
      render()
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  // 模式匹配：回车/失焦时加入
  const rgPattern = event.target.closest?.('[data-rg-pattern]')
  if (rgPattern) {
    const id = rgPattern.dataset.rgPattern
    const value = rgPattern.value.trim()
    if (!id || !value) return
    const group = (state.routeGroups?.groups || []).find((g) => g.id === id)
    if (!group) return
    const patterns = [...(group.patterns || []), value]
    try {
      await api('PATCH', `/api/route-groups/${encodeURIComponent(id)}`, { patterns })
      rgPattern.value = ''
      state = await api('GET', '/api/state')
      render()
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  // 路由组改名（inout 失焦或回车触发 change）
  const rgName = event.target.closest?.('[data-rg-name]')
  if (rgName) {
    const id = rgName.dataset.rgName
    const name = rgName.value.trim()
    if (!id || !name) return
    try {
      await api('PATCH', `/api/route-groups/${encodeURIComponent(id)}`, { name })
      state = await api('GET', '/api/state')
      render()
      toast(t('已改名'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  // 详细用量的筛选：站点 / 分组 / 模型。只在已经拉到的明细上重算，不再请求接口
  const udFilter = event.target.closest?.('[data-usage-filter]')
  if (udFilter) {
    const field = udFilter.dataset.usageFilter
    if (field === 'provider') {
      usageDetailFilter.providerId = udFilter.value
      // 换了站点，原来选的分组不属于它了
      usageDetailFilter.group = null
    } else if (field === 'group') {
      usageDetailFilter.group = udFilter.value === '' ? null : usageDetailGroupOptions[Number(udFilter.value)] || null
    } else if (field === 'model') {
      usageDetailFilter.model = udFilter.value
    }
    // 小计在服务端从全量聚合算，筛选变了必须重拉（不能只在前端过滤明细）
    await withBusy(udFilter, () => openUsageDetail(usageDetailDays))
    return
  }

  // 分组选择弹窗的 radio：键盘（Tab + 方向键）也能选——radio 此前 tabindex=-1，
  // 键盘完全无法选择分组
  if (event.target.matches?.('input[name="pick-group"]')) {
    groupPicker.selected = event.target.value
    markSelectedGroup()
    return
  }
  const box = event.target.closest?.('[data-ig]')
  if (!box) return
  await toggleIgnoredModel(box.dataset.ig, box.checked)
})

// 中文输入法组合期间（拼音候选框弹出）不触发搜索重绘——每键重建 DOM
// 会打断组合输入，拼音打到一半候选框就消失。组合结束时补发一次 input，
// 兜住「compositionend 后浏览器不再发 input」的顺序差异
let imeComposing = false
document.addEventListener('compositionstart', () => { imeComposing = true })
document.addEventListener('compositionend', (event) => {
  imeComposing = false
  event.target?.dispatchEvent?.(new Event('input', { bubbles: true }))
})

document.addEventListener('input', (event) => {
  if (imeComposing) return
  const id = event.target.id
  // 忽略模型弹窗里的搜索：只重画弹窗，不动页面
  if (id === 'ig-search') {
    ignoredQuery = event.target.value
    openIgnoredModels()
    const input = $('#ig-search')
    if (input) {
      input.focus()
      const len = input.value.length
      try {
        input.setSelectionRange(len, len)
      } catch {
        /* type=search 不支持选区，忽略 */
      }
    }
    return
  }
  const map = {
    'decision-search': ['decision', renderDecision],
    'benchmark-search': ['benchmark', renderBenchmark],
    'gwlog-search': ['gwlog', renderGateway],
  }
  const hit = map[id]
  if (!hit) return
  const [key, rerender] = hit
  filters[key] = event.target.value
  rerender()
  const el = document.getElementById(id)
  if (el) {
    el.focus()
    const len = el.value.length
    try {
      el.setSelectionRange(len, len)
    } catch {
      /* type=search 不支持选区，忽略 */
    }
  }
})

// 渠道状态页：站点 / 时间范围切换、搜索
document.addEventListener('change', (event) => {
  if (event.target.id === 'ch-provider') {
    channelsProvider = event.target.value
    renderChannels()
    return
  }
  if (event.target.id === 'ch-days') {
    channelsDays = Number(event.target.value) || 7
    void loadChannels({ force: true })
    return
  }
  if (event.target.id === 'ch-availability-filter') {
    channelsAvailabilityFilter = event.target.value || 'all'
    renderChannels()
  }
})
document.addEventListener('input', (event) => {
  if (event.target.id === 'catalog-model-search') {
    siteCatalog.q = event.target.value
    paintGroupModels()
    const input = $('#catalog-model-search')
    if (input) {
      input.focus()
      const len = input.value.length
      try { input.setSelectionRange(len, len) } catch { /* type=search */ }
    }
    return
  }
  if (event.target.id !== 'ch-search') return
  channelsQuery = event.target.value
  renderChannels()
  translateDom($('#view-channels') || document.body)
  const input = $('#ch-search')
  if (input) {
    input.focus()
    const len = input.value.length
    try { input.setSelectionRange(len, len) } catch { /* type=search */ }
  }
})

// 网关最近请求的下拉筛选：就地记条件并重画（输入框里的搜索词不动）
document.addEventListener('change', (event) => {
  const select = event.target.closest?.('[data-gwfilter]')
  if (!select) return
  const field = select.dataset.gwfilter
  if (!(field in gwFilters)) return
  gwFilters[field] = select.value
  renderGateway()
})

document.addEventListener('change', async (event) => {
  const input = event.target

  // 锁定失败后转移：改完立刻落库。服务端会校验档位，非法值直接 400——
  // 静默回落会让用户以为「我锁死了」，实际按别的口径在转
  if (input.dataset?.act === 'set-lock-failover') {
    const mode = String(input.value || '')
    if (!mode || mode === (state.lockFailover || state.settings?.lockFailover)) return
    try {
      state = await api('PATCH', '/api/settings', { lockFailover: mode })
      render()
      const label = (state.lockFailoverModes || []).find((m) => m.key === mode)?.label || mode
      const tail =
        mode === 'none'
          ? t('；锁定的那条失败会直接报错，不再换站')
          : t('；锁定的那条失败后按这个范围转移')
      toast(t('锁定失败后转移已切到「{mode}」', { mode: t(label) }) + tail)
    } catch (error) {
      toast(error.message, true)
      render() // 回到服务端真实值，别让下拉停在一个没存进去的档上
    }
    return
  }

  // 选预置平台 → 自动填名称，省掉手打
  if (input.id === 'pf-preset') {
    const opt = input.selectedOptions?.[0]
    const labelInput = $('#pf-label')
    if (labelInput && opt?.value) labelInput.value = opt.dataset.label || ''
    return
  }

  if (input.dataset.pauseField) {
    const row = input.closest('[data-pause]')
    const id = row?.dataset.pause
    const value = String(input.value || '')
    const windows = Array.isArray(state.settings.probePauseWindows) ? state.settings.probePauseWindows : []
    // 清空 / 半截输入不写库：input[type=time] 中途会给出空串，直接存就成了「全天暂停」
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(value)) {
      render()
      toast('时间请填 HH:MM', true)
      return
    }
    const next = windows.map((w) => (w.id === id ? { ...w, [input.dataset.pauseField]: value } : w))
    try {
      state = await api('PATCH', '/api/settings', { probePauseWindows: next })
      render()
      toast(pauseToast(state.probePause))
    } catch (error) {
      toast(error.message, true)
      render()
    }
    return
  }

  // 探针页的筛选复选项：只改本地状态重渲染，不写库。三类各自可多选。
  // 级联：上游勾选变了，下游已选的值如果不在可选范围里就移掉（还在的保留）。
  if (input.id === 'probe-skip-bad') {
    probeSkipBad = Boolean(input.checked)
    try {
      localStorage.setItem(PROBE_SKIP_BAD_KEY, probeSkipBad ? '1' : '0')
    } catch {
      /* 隐私模式下 localStorage 可能不可用 */
    }
    render()
    return
  }

  if (input.dataset.probeFilter) {
    const field = input.dataset.probeFilter
    const set = field === 'providerId' ? probeFilters.providerIds : field === 'group' ? probeFilters.groups : probeFilters.models
    if (input.checked) set.add(input.value)
    else set.delete(input.value)
    const sitePool = state.offers.filter((o) => probeFilters.providerIds.size === 0 || probeFilters.providerIds.has(o.providerId))
    const groupPool = new Set(sitePool.map((o) => o.group || ''))
    for (const g of [...probeFilters.groups]) if (!groupPool.has(g)) probeFilters.groups.delete(g)
    const modelPool = new Set(sitePool
      .filter((o) => probeFilters.groups.size === 0 || probeFilters.groups.has(o.group || ''))
      .map((o) => o.upstreamName))
    for (const m of [...probeFilters.models]) if (!modelPool.has(m)) probeFilters.models.delete(m)
    render()
    return
  }

  if (input.id === 'probe-interval-num' || input.id === 'probe-interval-unit') {
    const rawNum = $('#probe-interval-num')?.value
    if (rawNum === '' || rawNum === null) return // 清空中间态不落库，等填完再算
    const unit = Number($('#probe-interval-unit')?.value || 1)
    const minutes = Math.round(Number(rawNum) * unit)
    if (!Number.isFinite(minutes) || minutes < 0) {
      toast('探测间隔不能是负数', true)
      return
    }
    try {
      state = await api('PATCH', '/api/settings', { probeIntervalMinutes: minutes })
      render()
      toast(minutes ? `自动探测已开启：每 ${minutes >= 60 ? `${minutes / 60} 小时` : `${minutes} 分钟`}` : '自动探测已关闭')
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (input.id === 'score-age') {
    const hours = Number(input.value)
    try {
      state = await api('PATCH', '/api/settings', { scoreMaxAgeHours: hours })
      render()
      toast(`评分有效期改为 ${hours} 小时`)
    } catch (error) {
      toast(error.message, true)
    }
    return
  }


  if (input.id === 'decision-only-admitted') {
    // 同比价页「只显示允许放行」：纯本地开关，只改视图，不往服务端存
    decisionOnlyAdmitted = input.checked
    try {
      localStorage.setItem(DECISION_ONLY_ADMITTED_KEY, decisionOnlyAdmitted ? '1' : '0')
    } catch {
      /* 隐私模式下 localStorage 可能不可用 */
    }
    renderDecision()
    return
  }

  // 列设置下拉里的勾选：勾掉 = 整列隐藏，本地记住，只影响这一页显示
  if (input.dataset.colset) {
    const page = input.dataset.colset
    const key = input.dataset.col
    const list = new Set(hiddenCols[page] || [])
    if (input.checked) list.delete(key)
    else list.add(key)
    hiddenCols[page] = [...list]
    saveHiddenCols()
    if (page === 'decision') renderDecision()
    else if (page === 'gwlog') renderGateway()
    return
  }

  if (input.id === 'auto-route-switch') {
    // 自动路由（一键接管）：服务端开关 + 开启时立刻全场挑选一次，「正在使用」
    // 不用等第一个请求才有得显示。切档时的强制重选也由服务端做
    try {
      state = await api('PATCH', '/api/settings', { autoRouteEnabled: input.checked })
      render()
      toast(
        input.checked
          ? t('自动路由已接管：不管客户端要什么模型，都只派当前档位下全场最优的那个')
          : t('自动路由已关闭：网关恢复按客户端请求的模型派活'),
      )
    } catch (error) {
      input.checked = !input.checked
      toast(error.message, true)
    }
    return
  }

  if (input.id === 'max-ttft') {
    // 原样发给服务端取档：20 档表只有 core/probe/latency.js 一份，浏览器里不重算
    const raw = String(input.value || '').trim()
    const ms = raw === '' ? 0 : Number(raw)
    try {
      state = await api('PATCH', '/api/settings', { maxTtftMs: ms })
      render()
      const limit = Number(state.settings.maxTtftMs) || 0
      if (!limit) {
        toast('已取消首字门槛：不限')
      } else {
        const snapped = Number.isFinite(ms) && ms !== limit ? `（${ms}ms 按就近档位取整）` : ''
        toast(`首字超过 ${state.ttftLimitText} 按「慢速」排除${snapped}`)
      }
    } catch (error) {
      toast(error.message, true)
      render()
    }
    return
  }

  if (input.id === 'empty-guard-enabled') {
    try {
      await api('PATCH', '/api/diagnostics', { enabled: input.checked })
      await loadDiagnostics()
      toast(input.checked ? t('空回合守卫已开启') : t('空回合守卫已关闭（仍会记录）'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (input.id === 'allow-untrusted') {
    try {
      state = await api('PATCH', '/api/settings', { allowUntrusted: input.checked })
      render()
      toast(input.checked ? '已放行可疑供给，它们会正常参与选站' : '已恢复：可疑供给不再登场')
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (input.dataset.act === 'free-quota-limit') {
    const offerId = input.dataset.offer
    const limit = input.value === '' ? null : Number(input.value)
    if (!offerId) return
    try {
      const current = state.freePool?.relay?.find((o) => o.id === offerId)?.freeQuota || {}
      // limit 清空 = 取消配额；否则沿用现有单位与窗口，只改上限
      const quota =
        limit === null
          ? null
          : {
              unit: current.unit || 'request',
              limit,
              used: current.used || 0,
              window: current.window || 'day',
            }
      state = await api('POST', `/api/offers/${offerId}/free-quota`, { quota })
      render()
      toast(limit === null ? '已取消这个模型的配额' : `配额上限改为 ${limit}`)
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (input.dataset.act === 'group-ratio') {
    const groupRow = input.closest('[data-group-ratio]')
    const providerId = groupRow?.closest('[data-provider]')?.dataset.provider
    if (!groupRow || !providerId) return
    const group = groupRow.dataset.groupRatio
    const ratio = input.value === '' ? null : Number(input.value)
    try {
      const inModal = Boolean(input.closest('#prov-modal-body'))
      state = await api('POST', `/api/providers/${providerId}/group-ratio`, { group, ratio })
      const updated = state.groupRatioResult?.updated ?? 0
      render()
      // 弹窗里的是克隆副本，重绘页面不会更新它
      if (inModal) reopenProvPanel(groupRow, 'rates')
      const siteRatio = state.groupRatioResult?.siteRatio
      const isSite = siteRatio !== null && siteRatio !== undefined && siteRatio === ratio
      const groupLabel = group ? groupDisplay(providerId, group) : '未指定分组'
      toast(
        isSite
          ? `「${groupLabel}」${updated} 个模型已更新，和站点值一致`
          : `「${groupLabel}」${updated} 个模型已改为自定义倍率${siteRatio !== null && siteRatio !== undefined ? `（站点值 ×${siteRatio}，可随时恢复）` : ''}`,
      )
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  // 漂移监视参数（诊断页）：存设置，服务端 tick 每次读，改完立即生效
  const driftField = input.dataset.drift
  if (driftField) {
    const v = input.value
    const patch =
      driftField === 'enabled'
        ? { driftEnabled: v === '1' }
        : driftField === 'threshold'
          ? { driftThresholdPct: Number(v) }
          : driftField === 'cooldown'
            ? { driftCooldownMinutes: Number(v) }
            : { driftTrialSamples: Number(v) }
    try {
      state = await api('PATCH', '/api/settings', patch)
      renderDiagnosis()
      renderDiagnostics()
      translateDom($('#view-diagnosis') || document.body)
      toast(
        driftField === 'enabled'
          ? v === '1'
            ? '漂移检测已开启'
            : '漂移检测已关闭（自动路由仍按探针分工作）'
          : '已保存，下一轮判定开始生效',
      )
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  const field = input.dataset.field
  if (!field) return

  const offerRow = input.closest('[data-offer]')
  if (offerRow) {
    const offerId = offerRow.dataset.offer
    const value = input.value === '' ? null : input.value
    stagePriceEdit(offerId, field, value)
    // 下拉是「一下选完」的离散动作，没有「停手 2 秒」可言：立即提交并交回焦点。
    // 不这样做的话，焦点留在表格里，重排被防打字保护一直扣着——
    // 用户改完币种盯着综合成本看，它就是不刷（2026-10-29 实测真凶）
    if (input.tagName === 'SELECT') {
      input.blur()
      void flushPriceEdits(offerId)
    }
    return
  }

  const benchRow = input.closest('[data-benchmark]')
  if (benchRow) {
    const key = benchRow.dataset.benchmark
    // 合并组里的所有写法一起写：合并只是「显示成一行」，查表时每条供给还是按
    // 自己的名字找（benchmarkEntry 会归一命中，但精确键更直接也更不容易漏）
    const keys = benchRow.dataset.benchmarkGroup
      ? JSON.parse(benchRow.dataset.benchmarkGroup)
      : [key]
    const patch = { [field]: input.value === '' ? null : input.value }
    try {
      for (const name of keys) {
        state = await api('PUT', '/api/benchmarks', { ...state.benchmarks[name], ...patch, modelKey: name })
      }
      render()
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  const providerRow = input.closest('[data-provider]')
  if (providerRow) {
    const providerId = providerRow.dataset.provider
    try {
      state = await api('PATCH', `/api/providers/${providerId}`, { [field]: input.value })
      render()
      toast('权重已更新')
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  // 余额与币种是站点级的（一个后台账号一套），所以写到 provider 上而不是 Key 上
  const quotaFieldMap = { quota: 'quotaRemaining', currency: 'currency' }
  const quotaField = quotaFieldMap[input.dataset.act]
  if (quotaField) {
    const quotaRow = input.closest('[data-provider]')
    if (!quotaRow) return
    try {
      state = await api('PATCH', `/api/providers/${quotaRow.dataset.provider}`, {
        [quotaField]: input.value === '' ? null : input.value,
      })
      render()
      toast('已保存')
    } catch (error) {
      toast(error.message, true)
    }
    return
  }
})

// 汇率输入框在「基准价」页里动态渲染，所以用事件委托而不是直接绑定

/**
 * 价格单位切换：与改价同一套脾气——本地先选上，停手 2 秒才提交并重排，
 * 免得「歘一下」整页窜走。提交后 render 会重建 DOM，滚动位置先记后放。
 */
const DISPLAY_CURRENCY_DEBOUNCE_MS = 1000
let pendingDisplayCurrency = null
let displayCurrencyTimer = null

async function flushDisplayCurrency() {
  if (pendingDisplayCurrency === null) return
  pendingDisplayCurrency = null
  clearTimeout(displayCurrencyTimer)
  displayCurrencyTimer = null
  try {
    state = await api('PATCH', '/api/settings', { displayCurrency: state.settings.displayCurrency })
  } catch (error) {
    toast(error.message, true)
  }
  const scroller = $('.content')
  const top = scroller ? scroller.scrollTop : 0
  render()
  if (scroller) scroller.scrollTop = top
  toast(t('价格单位已切换'))
}

window.addEventListener('beforeunload', () => {
  // 兼底：停手 2 秒内关页，用 keepalive 把选好的单位补发（与改价暂存同一套）
  if (pendingDisplayCurrency === null) return
  clearTimeout(displayCurrencyTimer)
  try {
    fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ displayCurrency: pendingDisplayCurrency }),
      keepalive: true,
    })
  } catch {
    /* 尽力而为 */
  }
})

document.addEventListener('change', async (event) => {
  const currency = event.target.closest('[data-act="display-currency"]')
  if (currency) {
    // 本地先生效（不重排）：任何原因触发重绘都用新单位渲染
    state.settings.displayCurrency = currency.value
    pendingDisplayCurrency = currency.value
    clearTimeout(displayCurrencyTimer)
    displayCurrencyTimer = setTimeout(() => void flushDisplayCurrency(), DISPLAY_CURRENCY_DEBOUNCE_MS)
    return
  }
  const input = event.target.closest('[data-act="fx"]')
  if (!input) return
  // 清空或非正数不提交：Number('') 是 0，直接 PATCH 会把 0 存进设置
  // 并切入手动模式，界面显示与存储不一致
  if (!(Number(input.value) > 0)) return
  try {
    // 手填 = 手动模式，自动任务不再覆盖
    state = await api('PATCH', '/api/settings', { fxUsdCny: Number(input.value) })
    render()
    toast(t('汇率已更新（手动）'))
  } catch (error) {
    toast(error.message, true)
  }
})
// 用 mousemove 而不是 click —— 图表信息是「扫过去看」的，不该要求点击。
// 高频鼠标事件只记最新目标，实际渲染放到 requestAnimationFrame 里做（一帧最多一次）。
let chartHoverFrame = 0
const chartHover = { hit: null, inChart: false }
function applyChartHover() {
  chartHoverFrame = 0
  const tip = document.getElementById('chart-tip')
  if (chartHover.hit) {
    showChartTip(chartHover.hit)
    return
  }
  // 移出图表范围才隐藏；在卡片内移动（比如滑到图例上）保持显示
  if (tip?.classList.contains('is-on') && !chartHover.inChart) tip.classList.remove('is-on')
}
document.addEventListener('mousemove', (event) => {
  chartHover.hit = event.target.closest?.('[data-chart-day]') || null
  chartHover.inChart = Boolean(event.target.closest?.('.chart-wrap'))
  if (chartHoverFrame) return
  chartHoverFrame = requestAnimationFrame(applyChartHover)
})

// 键盘也能看图表：每个命中区可 Tab 聚焦，focus 时显示同一份明细
document.addEventListener('focusin', (event) => {
  const hit = event.target.closest?.('[data-chart-day]')
  if (hit) showChartTip(hit)
})
document.addEventListener('focusout', (event) => {
  if (!event.target.closest?.('[data-chart-day]')) return
  // 焦点在命中区之间移动时不闪
  if (event.relatedTarget?.closest?.('[data-chart-day]')) return
  document.getElementById('chart-tip')?.classList.remove('is-on')
})

document.addEventListener('click', async (event) => {
  // ---- 价格校准 ----
  if (event.target.id === 'btn-calib-preview') {
    calibPreview = null
    const runBtn = $('#btn-calib-run')
    if (runBtn) runBtn.disabled = true
    await calibPreviewRun()
    return
  }
  if (event.target.id === 'btn-calib-run') {
    await calibRun()
    return
  }
  if (event.target.id === 'btn-calib-fix') {
    await calibFixPreview()
    return
  }
  if (event.target.id === 'btn-calib-fix-apply') {
    await calibFixApply()
    return
  }
  // 用校准结果覆盖标价：只改基准价表里那一条的 in 值，不碰倍率、不碰其他字段
  const applyBtn = event.target.closest?.('[data-act="calib-apply"]')
  if (applyBtn) {
    const price = Number(applyBtn.dataset.price)
    const key = applyBtn.dataset.key
    if (!Number.isFinite(price) || !key) return
    await withBusy(applyBtn, async () => {
      try {
        // 基准价的写入口是 PUT /api/benchmarks，body 要带 modelKey（不是路径参数）
        await api('PUT', '/api/benchmarks', { modelKey: key, in: price })
        toast(t('已把 {name} 的输入价改为 {p}', { name: key, p: priceText(price) }))
        await refresh()
      } catch (error) {
        toast(error.message || String(error), true)
      }
    })
    return
  }
  if (event.target.id === 'btn-plaza-benchmark') {
    const providerId = $('#import-provider')?.value
    if (!providerId) {
      toast('先在上面选一个站点', true)
      return
    }
    await withBusy(event.target, async () => {
      try {
        const result = await api('POST', '/api/benchmarks/import-plaza', { providerId })
        state = result
        render()
        const r = result.plazaBenchResult
        const via = r.source === 'channels' ? '可用渠道' : '模型广场'
        toast(
          r.added > 0
            ? `从${via}导入 ${r.added} 条基准价${r.skipped ? `（跳过 ${r.skipped} 条：已存在或无基准价）` : ''}`
            : `没有新增（都已有基准价，或${via}没报价格）`,
          r.added === 0,
        )
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (event.target.id === 'btn-bench-add') {
    const modelKey = $('#bench-add-model')?.value.trim() || ''
    if (!modelKey) {
      toast('先填模型名', true)
      return
    }
    const inV = $('#bench-add-in').value
    const outV = $('#bench-add-out').value
    if (inV === '' && outV === '') {
      toast('波峰行至少填一个原厂价', true)
      return
    }
    const offInV = $('#bench-add-offin')?.value ?? ''
    const offOutV = $('#bench-add-offout')?.value ?? ''
    await withBusy(event.target, async () => {
      try {
        state = await api('PUT', '/api/benchmarks', {
          modelKey,
          display: modelKey,
          in: inV === '' ? null : Number(inV),
          out: outV === '' ? null : Number(outV),
          offPeakIn: offInV === '' ? null : Number(offInV),
          offPeakOut: offOutV === '' ? null : Number(offOutV),
          currency: $('#bench-add-currency').value,
        })
        render()
        toast(t('已保存 {name} 的原厂价，比价页组头会显示原厂有效成本', { name: modelKey }))
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (event.target.id === 'btn-sync-reference-benchmark') {
    await withBusy(event.target, async () => {
      try {
        const result = await api('POST', '/api/benchmarks/sync-reference', {})
        state = result
        render()
        const r = result.syncReferenceResult || {}
        const added = (r.added || []).length
        toast(
          added
            ? `已同步 ${r.source || 'OpenRouter'} 参考价：新增 ${added} 个模型（R.Dollar），已有条目未改动`
            : '没有需要补的模型（站内模型都已有基准价，或 OpenRouter 没有收录）',
          added === 0,
        )
      } catch (error) {
        toast(error.message || String(error), true)
      }
    })
    return
  }

  if (event.target.id === 'btn-seed-benchmark') {
    await withBusy(event.target, async () => {
      try {
        const result = await api('POST', '/api/benchmarks/seed', {})
        state = result
        render()
        const added = result.seedResult.added.length
        toast(
          added
            ? `已载入 ${added} 条参考价，请核对后再用`
            : '没有可匹配的新模型（可能都已存在或不在内置列表里）',
          added === 0,
        )
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (event.target.id !== 'btn-import-benchmark') return
  const providerId = $('#import-provider').value
  if (!providerId) return
  await withBusy(event.target, async () => {
    const result = await api('POST', '/api/benchmarks/import', { providerId })
    state = result
    render()
    toast(`导入 ${result.importResult.imported} 条基准价`)
  })
})

// ------------------------------------------------------------------ 启动

/** 语言按钮上的小字：显示「切过去之后」的语言 */
function paintLangButton() {
  const lang = getLang()
  const label = $('#lang-label')
  // 按钮上只写当前语言的代码（CN / EN），点开才出选项
  if (label) label.textContent = lang === 'zh' ? 'CN' : 'EN'
  document.documentElement.dataset.lang = lang
  for (const item of document.querySelectorAll('.lang-item')) {
    item.classList.toggle('active', item.dataset.lang === lang)
  }
}

function closeLangMenu() {
  const menu = $('#lang-menu')
  if (menu) menu.hidden = true
  document.querySelector('.lang-wrap')?.classList.remove('open')
}

/** 侧边栏底部的主题按钮：图标和文案都跟着当前主题走 */
function paintThemeButton() {
  const dark = document.documentElement.dataset.theme === 'dark'
  const label = $('#theme-label')
  if (label) label.setAttribute('data-i18n', dark ? '浅色模式' : '深色模式')
  if (label) label.textContent = t(dark ? '浅色模式' : '深色模式')
  const icon = $('#theme-icon')
  if (icon) {
    icon.innerHTML = dark
      ? '<circle cx="12" cy="12" r="4.2"/><path d="M12 2v2.5M12 19.5V22M2 12h2.5M19.5 12H22M4.9 4.9l1.8 1.8M17.3 17.3l1.8 1.8M19.1 4.9l-1.8 1.8M6.7 17.3l-1.8 1.8"/>'
      : '<path d="M21 12.79A9 9 0 1 1 11.21 3 7 7 0 0 0 21 12.79z"/>'
  }
}

/** 收起按钮：收起后箭头翻转，文案跟着变 */
function paintSidebarButton() {
  const collapsed = document.querySelector('.sidebar')?.classList.contains('collapsed')
  const label = $('#sidebar-label')
  if (label) label.setAttribute('data-i18n', collapsed ? '展开' : '收起')
  if (label) label.textContent = t(collapsed ? '展开' : '收起')
}

onLangChange((lang) => {
  paintLangButton()
  // 静态外壳（侧边栏副标题、弹窗标题这些）不会重渲染，切回中文时靠还原
  if (lang === 'zh') restoreDom(document.body)
  applyShellText()
  paintThemeButton()
  paintSidebarButton()
  // 动态内容都是从中文模板重渲染出来的，重画一遍就换过来了
  render()
  setTab(activeTab === 'help' ? 'help' : activeTab)
  const helpModal = $('#help-modal')
  if (helpModal && !helpModal.hidden) openHelpModal()
  const contactModal = $('#contact-modal')
  if (contactModal && !contactModal.hidden) renderContacts()
  if (groupPicker.providerId) renderGroupModal()
})

/** 静态外壳里带 data-i18n 的文案，切回中文时靠它复位 */
function applyShellText() {
  for (const el of document.querySelectorAll('[data-i18n]')) {
    el.textContent = t(el.getAttribute('data-i18n'))
  }
  for (const el of document.querySelectorAll('[data-i18n-title]')) {
    el.setAttribute('title', t(el.getAttribute('data-i18n-title')))
  }
}

try {
  state = await api('GET', '/api/state')
  paintLangButton()
  applyShellText()
  paintThemeButton()
  paintSidebarButton()
  paintAutoRefresh()
  scheduleRefresh()
  render()
  setTab(location.hash.replace('#', '') || 'monitor')
  void initInstanceEntry().catch(() => {})
  // 告警图标状态靠 monitor 视图的数据；不在站点页也要后台拉一份
  if (!monitorData && !monitorLoading) void loadMonitor()
  // ?help=1 / ?contact=1 直接打开对应面板（方便分享链接）
  const params = new URLSearchParams(location.search)
  if (params.has('contact')) {
    renderContacts()
    const modal = $('#contact-modal')
    if (modal) modal.hidden = false
  } else if (params.has('notify')) {
    const panel = $('#notify-panel')
    if (panel) {
      panel.hidden = false
      void openNotifyPanel()
    }
  } else if (params.has('help')) {
    openHelpModal()
  }
  if (params.has('toast')) setTimeout(() => toast('已复制到剪贴板'), 400)
} catch (error) {
  document.body.innerHTML = `<div style="padding:40px;font-family:system-ui">
    <h2 style="font-weight:500">连不上本地服务</h2>
    <p style="color:#666">${esc(error.message)}</p>
    <p style="color:#666">请确认 daemon 还在运行：<code>node daemon/index.js</code></p>
  </div>`
}
