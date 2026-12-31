/** 前端：无框架，全量状态 + 重渲染。 */
import { getLang, onLangChange, restoreDom, setLang, t, translateDom } from './i18n.js'
import { renderFreeRelayPane, vendorChipClass, vendorOf, vendorLabel } from './free-relay.js'
import { renderFreePlatformPane } from './free-platform.js'

const $ = (sel, root = document) => root.querySelector(sel)

// 先把语言挂到 <html> 上，使用说明的中英双块靠它选显示哪一份
document.documentElement.dataset.lang = getLang()

let state = null
// 首屏默认页必须和 index.html 的初始状态一致（概览可见、导航高亮概览）：
// 以前这里写 providers、启动时又 setTab('monitor')，HTML 先显示概览再被切走，会闪一下。
let activeTab = 'overview'
/** 非当前页的视图已经过期，切过去时再重画（render 不再一次画九页） */
const dirtyTabs = new Set()
// 自动刷新：默认开，本地记住开关。轮询间隔 15s，页面在后台时暂停
const AUTOREFRESH_MS = 15000
const AUTOREFRESH_KEY = 'manageapi.autorefresh'
let autoRefresh = localStorage.getItem(AUTOREFRESH_KEY) !== '0'
let refreshTimer = null
// 这两个页签要看评分/候选明细，轮询时走完整 state；其它页只要轻量那份省带宽
const HEAVY_TABS = new Set(['pricing', 'decision'])

// ------------------------------------------------------------------ 工具

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, (ch) => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;',
  }[ch]))
}

function money(value) {
  if (value === null || value === undefined || !Number.isFinite(value)) return '—'
  if (value >= 100) return value.toFixed(0)
  if (value >= 1) return value.toFixed(2)
  return value.toFixed(3)
}

/**
 * 显示币种：后端算出来的一律是人民币（$ = ¥ ÷ 汇率），这里按设置换成美元展示。
 * 只影响渲染，不参与任何比较——比较走的是 core/pricing.js 的美元口径。
 */
function showUsd() {
  return state?.settings?.displayCurrency === 'USD'
}
function priceSym() {
  return showUsd() ? '$' : '¥'
}
/** 1 USD = ? CNY。真源是 settings.fx.rates.CNY，fxUsdCny 只是兼容镜像 */
function rateCny() {
  const fromFx = Number(state?.settings?.fx?.rates?.CNY)
  if (Number.isFinite(fromFx) && fromFx > 0) return fromFx
  const legacy = Number(state?.settings?.fxUsdCny)
  return Number.isFinite(legacy) && legacy > 0 ? legacy : 7.2
}
/**
 * 额度汇率：1 美元额度 = ? 元。中转站几乎都是「充值 1 元 = 1 美元余额」，
 * 所以默认 1：站点价目表上印的 $0.06，就是你付的 ¥0.06，换成美元显示也还是 $0.06。
 * 市场汇率（rateCny）只用于折算真实成本/余额，不能拿来换价格——拿它换会把 $0.06 显示成 $0.0084。
 */
function quotaRate() {
  const v = Number(state?.settings?.quotaRate)
  return Number.isFinite(v) && v > 0 ? v : 1
}
function dispPrice(cny) {
  if (cny === null || cny === undefined || !Number.isFinite(cny)) return null
  if (!showUsd()) return cny
  // 站点的标价单位由各站自己的价格页决定（$ 或 ¥），这里只做「显示币种」的换算，
  // 用市场汇率。真正花了多少钱另算（充值比例，见站点卡的成本口径）。
  const fx = rateCny()
  return fx > 0 ? cny / fx : cny
}
/** 价格文本，例：¥0.29 或 $0.041 */
function priceText(cny) {
  const v = dispPrice(cny)
  return v === null ? '—' : `${priceSym()}${money(v)}`
}

/**
 * 金额显示：余额这类「站点原生币种」的数值（p.currency 说它是 USD 就是 USD）。
 * 先折成人民币口径，再走 dispPrice 按全局显示币种出——
 * 以前余额直接用站点币种硬拼 ¥/$ 符号，顶栏切到人民币它还是显示美元
 */
function dispAmount(value, currency) {
  const n = Number(value)
  if (value === null || value === undefined || !Number.isFinite(n)) return null
  return dispPrice(currency === 'CNY' ? n : n * rateCny())
}

/** 日期时间（本机时区，固定 MM-DD HH:mm）：路由日志可能跨天，只有时分秒没法分辨 */
function fmtDateTime(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '—'
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

/** 同步耗时：超过 1 秒读成 9.2s，否则 320ms —— 「2900ms」一眼看不出量级 */
function costDuration(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n < 0) return '—'
  if (n >= 1000) return `${(n / 1000).toFixed(1)}s`
  return `${Math.round(n)}ms`
}

/** 命中率的出处：实测（逐单记账）/ 探针（合成测试）/ 先验（没测过时的保守值）。
 *  三种数不是一个东西，界面上必须分开说，否则用户没法判断该不该信这一列。 */
function cacheHitSourceOf(x) {
  const src = x?.cacheHitSource
  if (src === 'actual') return x.cacheHitLowConfidence ? t('实测·少') : t('实测')
  if (src === 'probe') return t('探针')
  if (src === 'prior') return t('先验')
  return ''
}

function cacheHitTitle(x) {
  const parts = []
  if (typeof x?.cacheHitRaw === 'number') {
    parts.push(`${t('原始命中率')} ${Math.round(x.cacheHitRaw * 100)}%`)
  }
  if (x?.cacheHitWarmSamples) parts.push(`${x.cacheHitWarmSamples} ${t('单有效样本')}`)
  if (x?.cacheHitColdSamples) parts.push(`${t('剔除冷启动')} ${x.cacheHitColdSamples} ${t('单')}`)
  if (x?.cacheHitLowConfidence) parts.push(t('样本偏少，已向全局水平收缩，别当精确值'))
  if (x?.cacheHitSource === 'actual' && !parts.length) parts.push(t('按逐单记账加权算出的实际命中率'))
  return parts.join(' · ')
}

function liveHitHint() {
  const live = state.cacheLive || {}
  if (!live.requests) {
    return `<p class="hint">${t('今天还没有经过网关的请求，命中率先按全局先验折算；下一条请求开始就会变成实测值。')}</p>`
  }
  const pct = Math.round((live.hitRate || 0) * 100)
  return `<p class="hint">${t('今天的实测命中率：')}<b>${pct}%</b>${t('（{n} 单 · 缓存读 {c} / 计费输入 {b}）——下面「命中率」列里标「实测」的就是按这个口径逐单算的，探针值只用来判断站点支不支持缓存。', {
    n: live.requests,
    c: formatTokens(live.cachedTokens),
    b: formatTokens(live.billedTokens),
  })}</p>`
}

function cacheHitCell(candidate) {
  const rate = candidate?.cacheHitRate
  const tag = cacheHitSourceOf(candidate)
  const badge = tag ? `<div class="sub">${esc(tag)}</div>` : ''
  if (typeof rate !== 'number') {
    return `<span style="color:var(--faint)" title="${esc(
      t('没测到缓存命中率，按全局先验折算；不当作 0，否则新站会被系统性排到后面'),
    )}">${t('未测')}</span>`
  }
  const title = cacheHitTitle(candidate) || t('按逐单记账加权算出的实际命中率')
  return `<span title="${esc(title)}">${Math.round(rate * 100)}%</span>${badge}`
}

/** 续期方式：refresh=官方刷新令牌 / login=账号重登 / long=官方长期令牌 / manual=手动 / none=未配置 */
function tokenRenewalKind(p) {
  if (p?.tokenPolicy === 'access-token') return 'access-token'
  if (p?.tokenRenewal === 'refresh') return 'refresh'
  if (p?.tokenRenewal === 'login') return 'login'
  if (p?.adminTokenSource === 'long-lived') return 'long'
  return p?.hasAdminToken ? 'manual' : 'none'
}

function tokenRenewalBadge(p) {
  const kind = tokenRenewalKind(p)
  if (kind === 'access-token') return `<span class="badge ok">${t('访问令牌')}</span>`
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
 * 连接层失败（连不上站点、没拿到任何 HTTP 响应）时补一句代理提示。
 * 站点被 Cloudflare 拦 / 本机需要代理时，界面原本只显示 ECONNRESET，用户不知道要开代理。
 */
const CONNECTION_ERROR_RE =
  /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|socket hang ?up|network error|连接被重置|连接超时|网络错误|无法连接站点|连不上/i
function withProxyHint(message) {
  const text = String(message || '')
  if (!text || /代理/.test(text)) return text
  if (/站点地址未填|站点地址没填|ERR_INVALID_URL/.test(text)) return text
  if (!CONNECTION_ERROR_RE.test(text)) return text
  // 带 HTTP 状态码说明已经连上站点了；只有同时明确是连接层错误（ECONNRESET / fetch failed）才提示
  if (/HTTP \d{3}/i.test(text) && !/ECONNRESET|fetch failed/i.test(text)) return text
  const hint = t('如果本机通过代理上网（Clash / FlClash），请确认代理已开启，或到「站点」页的代理栏填写代理地址。')
  return `${text} ${hint}`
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
  if (p && p.tokenPolicy === 'access-token') {
    return { label: '访问令牌 · 无需续期', cls: 'ok', tier, reason: '站内访问令牌，无需续期', rootCause: null, note: '' }
  }
  const hasTier4 = Boolean(lt.tier4)
  // 新后端给 reason4（四档专用原因）；老后端退回 reason
  const reason = (hasTier4 ? lt.reason4 : lt.reason) || ''
  const rootCause = lt.rootCause || null
  const note = lt.note || ''
  // 颜色即结论：绿=完全自动、蓝=后台静默登录、黄=需人工辅助、橙=需手动（红留给「已失效」，不混用）
  if (tier === 'silent') return { label: hasTier4 ? '已开启自动续期' : '长期自动', cls: 'ok', tier, reason, rootCause: null, note }
  if (tier === 'background') return { label: '已开启自动续期', cls: 'ok', tier, reason, rootCause, note }
  if (tier === 'assisted') return { label: hasTier4 ? '自动刷新续期（重登需验证码）' : '半自动', cls: 'warn', tier, reason, rootCause, note }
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


/**
 * 站点登录态状态灯（站点卡标题旁那个小圆点）。
 *  绿=登录态有效且过期能自动续上（renewable 由后端 renewModeOf 判定：
 *     sub2api 有刷新令牌=refresh、账号密码登录=login）；
 *  红=没登录态 / 登录态已失效，余额、公告、分组识别这些功能全是哑的；
 *  黄=有效但这个站不会自己续期，过期后要手动再登一次。
 * 注意别再用 adminTokenSource === 'login' 判「能续期」：sub2api 的 session 令牌
 * 靠刷新令牌续，以前被一律涂黄，等于谎报「不会自动续期」（北辰 / X-AI / 凌风 都中招）。
 */
function loginLightDot(p) {
  const guide = renewalGuide(p)
  const cls = guide.tone === 'ok' ? 'green' : guide.tone === 'warn' ? 'yellow' : guide.tone === 'bad' ? 'red' : ''
  const tip = guide.why ? `${guide.title}：${guide.why}` : guide.title
  return `<span class="dot login-dot ${cls}" title="${esc(tip)}"></span>`
}

/** 「自动续期」格的状态徽章：一眼看清能不能自己续上，解释全放 title */
function renewBadge(p) {
  if (!p.hasAdminToken) return `<span class="badge">${t('未登录')}</span>`
  // 会话被站方判死：徽章直接说要用户做什么，比只说「已过期」有用
  if (p.tokenStatus === 'invalid' && p.sessionDead) return `<span class="badge danger">${t('需重新导入')}</span>`
  if (p.tokenStatus === 'invalid') return `<span class="badge danger">${t('已过期')}</span>`
  if (p.renewable === 'refresh' || p.renewable === 'login') return `<span class="badge ok">${t('自动')}</span>`
  return `<span class="badge">${t('不续期')}</span>`
}

/** 到期只留短写：11-30 / 已过期，不写「还有 3 天 12 小时」；已失效时徽章已经说了，不再重复 */
function renewExpiryText(p) {
  if (!p.adminTokenExpiresAt || p.tokenStatus === 'invalid') return ''
  const ms = Date.parse(p.adminTokenExpiresAt) - Date.now()
  if (!Number.isFinite(ms)) return ''
  if (ms <= 0) return t('已过期')
  const d = new Date(p.adminTokenExpiresAt)
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

/** 卡片上的续期格：与续期弹窗同一套状态口径，只留结论、剩余时间和一个按钮。 */
function renewalTile(p) {
  const guide = renewalGuide(p)
  const title = guide.why ? `${guide.title}：${guide.why}` : guide.title
  if (!p.hasAdminToken) {
    return `<span class="k" title="${esc(title)}">${t('自动续期')}</span>
            <b style="flex-wrap:wrap;gap:4px">
              <span class="badge">${t('未登录')}</span>
            </b>
            <span style="display:flex;gap:4px;flex-wrap:wrap">
              <button class="ghost tiny" data-act="open-login" data-provider="${esc(p.id)}" title="${esc(t('登录站点账号'))}">${t('登录')}</button>
            </span>`
  }
  const cls = guide.tone === 'ok' ? 'ok' : guide.tone === 'warn' ? 'warn' : guide.tone === 'bad' ? 'danger' : ''
  // 与续期弹窗同一个结论，只是缩短到卡片放得下
  const isAccessToken = p.tokenPolicy === 'access-token'
  const label = guide.title === '可持久续期' ? t('可持久')
    : guide.title === '待持久' ? t('待持久')
      : guide.title === '自动刷新续期（重登需验证码）' ? t('自动刷新·重登验证')
        : guide.title === '刷新令牌已失效' ? t('刷新已失效')
        : guide.title === '续期已失败' ? t('续期失败')
          : guide.title === '还没开启自动续期' ? t('未开启')
            : guide.title === '访问令牌（无需续期）' ? t('无需续期')
              : guide.title
  const left = p.tokenStatus === 'invalid' ? '' : timeLeftText(p.adminTokenExpiresAt)
  const leftText = left === '已过期' ? t('已过期') : left ? `${left}${t('到期')}` : ''
  const exactTip = p.adminTokenExpiresAt ? `${fmtDateTime(p.adminTokenExpiresAt)} ${t('到期')}${left ? `（${left}）` : ''}` : ''
  return `<span class="k" title="${esc(title)}">${t(isAccessToken ? '访问令牌' : '自动续期')}</span>
            <b style="flex-wrap:wrap;gap:4px">
              <span class="badge ${cls}" title="${esc(title)}">${esc(label)}</span>
              ${leftText ? `<span class="of" title="${esc(exactTip)}">${esc(leftText)}</span>` : ''}
            </b>
            <span style="display:flex;gap:4px;flex-wrap:wrap">
              ${isAccessToken
                ? `<button class="ghost tiny" data-act="open-login" data-provider="${esc(p.id)}" title="${esc(t('更换站内访问令牌'))}">${t('更换')}</button>`
                : `<button class="ghost tiny" data-act="open-longterm" data-provider="${esc(p.id)}" title="${esc(t('自动续期状态、到期时间与续期操作'))}">${t('续期')}</button>`}
            </span>`
}

/** 余额状态徽章：档位全站统一——≤0 红（真没钱了）、低于阈值黄（该充值）、
 *  阈值关闭（0）不亮警告。此前站点页黄、监控页红，同一状态两种解读 */
function balanceBadge(balance, threshold) {
  if (balance === null || balance === undefined) return `<span class="badge">${t('无数据')}</span>`
  if (Number(threshold) > 0 && balance <= 0) return `<span class="badge danger">${t('低于阈值')}</span>`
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
 * 分组胶囊的厂商色（聚合判定）：组内全部免费 → 免费紫（与「免费 N」徽章同款）；
 * 忽略识别不出前缀的模型后，全国产 → 国产蓝、恰好一家海外 → 该厂色；
 * 混合厂商 → 中性灰。识别不出的模型不参与判断（不把整组拖成灰色）。
 * 免费判定是展示层近似（倍率 0 或手填双零价），权威判定在服务端 isFreeOffer。
 */
function groupChipClass(groupOffers) {
  if (!Array.isArray(groupOffers) || groupOffers.length === 0) return ''
  const isFree = (o) =>
    o.pricingMode === 'manual'
      ? Number(o.inPrice) === 0 && Number(o.outPrice) === 0
      : Number(o.ratio) === 0
  if (groupOffers.every(isFree)) return 'vchip-free'
  // 厂商色按「真正定了价的供给」聚合：站点 /v1/models 可能返回别组的模型（这里没给价），
  // 它们不该把一档 DeepSeek 分组拖成混合色
  const priced = groupOffers.filter(
    (o) => o.inPrice !== null && o.inPrice !== undefined
      || o.outPrice !== null && o.outPrice !== undefined
      || o.ratio !== null && o.ratio !== undefined,
  )
  const basis = priced.length ? priced : groupOffers
  const chips = new Set()
  for (const o of basis) {
    const cls = vendorChipClass(o.modelKey || o.upstreamName)
    if (cls) chips.add(cls)
  }
  if (chips.size === 0) return 'vchip-neutral'
  if ([...chips].every((c) => c === 'vchip-cn')) return 'vchip-cn'
  if (chips.size === 1) return [...chips][0]
  return 'vchip-neutral'
}

/**
 * 「站点 × 分组」→ 胶囊色。**同一分组在所有页面必须同色**，所以判定只看
 * 该站该分组下全部供给的聚合，不看单行模型——站点卡、Key 行、比价未定价块、
 * 智能决策、路由日志都调这一份。此前决策页按单行模型取色、站点卡按聚合，
 * 同一分组两页两个颜色，就是这个函数要修的。
 */
function groupChipOf(providerId, groupName) {
  const g = String(groupName || '')
  const groupOffers = (state.offers || []).filter(
    (o) => o.providerId === providerId && (o.group || '') === g,
  )
  return groupChipClass(groupOffers)
}

/**
 * 分组名的**唯一渲染出处**：站点真会起 40 字的分组名（「【自建】混池 6.1-sol专属，高缓不降智…」），
 * 每一处显示分组名的地方都套这个 span，截断规则只在 style.css 的 `.group-name` 一处维护；
 * 各上下文只调 CSS 变量 `--gn-max` 定宽度。倍率、徽章是名字的兄弟节点，不跟着被吃掉。
 * （此前 5 个页面各写一套 max-width + ellipsis，宽度还不一样，改一处漏四处。）
 */
function groupNameHtml(name) {
  const g = String(name ?? '')
  return `<span class="group-name" title="${esc(g)}">${esc(g)}</span>`
}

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

/**
 * 卡片上「打开站点」该跳哪。
 *
 * 优先用 siteUrl（用户填的后台网址）；老数据没有这个字段时回落到 API 端点的
 * 源站（https://x.com/v1 → https://x.com），至少能打开站点首页而不是 404。
 */
function siteLinkOf(p) {
  if (p?.siteUrl) return p.siteUrl
  const base = String(p?.baseUrl || '')
  const m = base.match(/^(https?):\/\/([^/]+)/i)
  return m ? `${m[1]}://${m[2]}` : ''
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
  // 阈值与监控告警同一份（settings.balanceWarnUsd，统一按美元；0 = 关闭提醒），
  // 人民币余额按汇率折算后再比——此前这里硬编码 ¥10/$1.5，和告警设置对不上
  for (const p of state.providers || []) {
    if (typeof p.quotaRemaining !== 'number') continue
    const currency = p.currency || 'CNY'
    const rawUsd = Number(state.settings?.balanceWarnUsd ?? state.settings?.balanceWarnCny)
    const warnUsd = Number.isFinite(rawUsd) && rawUsd >= 0 ? rawUsd : 10
    if (warnUsd === 0) continue
    const fx = Number(state.settings?.fx?.rates?.CNY) || 7.2
    const threshold = currency.toUpperCase() === 'CNY' ? warnUsd * fx : warnUsd
    if (p.quotaRemaining > threshold) continue
    list.push({
      id: `quota:${p.id}:${p.quotaRemaining}`,
      level: p.quotaRemaining <= 0 ? 'danger' : 'warn',
      title: t('{name} 余额偏低', { name: p.name }),
      desc: t('剩余 {amount} {currency}，该充值了', { amount: p.quotaRemaining, currency }),
    })
  }

  // 令牌到期（只在 72 小时内出）：能自动续的只是提醒，不能自动续的升为紧急并写明必须重登。
  // 派生式：续期成功后后端把 tokenDeadline 变回 ok，这条通知自己就消失了。
  for (const p of state.providers || []) {
    const deadline = p.tokenDeadline
    if (!deadline || !deadline.expiresAt) continue
    if (deadline.level !== 'warn' && deadline.level !== 'urgent') continue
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

function renderNotifications() {
  const list = buildNotifications()
  const readIds = loadReadIds()
  const unread = list.filter((n) => !readIds.has(n.id))

  const dot = $('#notify-dot')
  if (dot) dot.hidden = unread.length === 0

  const btn = $('#notify-btn')
  if (btn) btn.title = unread.length ? t('{n} 条未读', { n: unread.length }) : t('通知')

  const container = $('#notify-list')
  if (!container) return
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

const RENDERERS = {
  overview: renderOverview,
  monitor: renderMonitor,
  free: renderFree,
  pricing: renderPricing,
  decision: renderDecision,
  probes: renderProbes,
  gateway: renderGateway,
  usage: renderUsage,
  benchmark: renderBenchmark,
}

/**
 * 焦点恢复用的稳定标识。
 *
 * render() 会重建整块 innerHTML，被点的按钮/链接随之从 DOM 里消失，焦点掉回 body，
 * 键盘用户（和刚点完自动刷新的人）就得重新 Tab 一遍。这里只认「重绘后还能找到同一个节点」
 * 的属性；同一个属性值有多个节点时记下序号。找不到就不恢复——不强行把焦点塞回 body。
 */
const FOCUS_ATTRS = [
  'id', 'data-act', 'data-tab', 'data-chart-site', 'data-monitor-provider', 'data-provider',
  'data-overview-spend', 'data-overview-token', 'data-overview-days', 'data-monitor-days',
  'data-cur', 'data-lang', 'data-site', 'data-page', 'data-pane', 'data-panel', 'data-pick-group',
  'data-board', 'data-window', 'data-pick',
]

function focusSignature(el) {
  if (!el || el === document.body || !el.isConnected) return null
  if (typeof el.getAttribute !== 'function') return null
  for (const attr of FOCUS_ATTRS) {
    const value = el.getAttribute(attr)
    if (!value) continue
    const sel = `[${attr}="${String(value).replace(/["\\]/g, '\\$&')}"]`
    const all = [...document.querySelectorAll(sel)]
    if (!all.length) continue
    return { sel, index: Math.max(0, all.indexOf(el)) }
  }
  return null
}

function restoreFocus(signature) {
  if (!signature) return
  const all = document.querySelectorAll(signature.sel)
  const target = all[signature.index] || all[0]
  // 节点不存在、或所在页已经切走（不可见）时不抢焦点
  if (!target || !target.isConnected || !target.getClientRects().length) return
  if (typeof target.focus !== 'function') return
  target.focus({ preventScroll: true })
}

/** 只渲染一个页签；渲染完补一次翻译（英文界面下新画的 DOM 还是中文） */
function renderTab(name) {
  const fn = RENDERERS[name]
  if (!fn) return
  fn()
  dirtyTabs.delete(name)
  const view = $(`#view-${name}`)
  if (view) translateDom(view)
}

function paintBaseUrls() {
  // 帮助页里的示例地址写死 4319，实际端口可能顺延或被桌面壳接管：统一换成当前 origin
  document.querySelectorAll('.base-url').forEach((el) => {
    el.textContent = location.origin
  })
}

function render() {
  paintBaseUrls()
  const focus = focusSignature(document.activeElement)
  // 只画当前页：其它页标脏，setTab 时再画。九页全画一次要几万行 innerHTML，
  // 自动刷新每 15 秒来一遍，浏览器光排版就忙不过来。
  renderTab(activeTab)
  for (const tab of TABS) if (tab !== activeTab) dirtyTabs.add(tab)
  refreshIgnoreBadge()

  const badges = $('#topbar-badges')
  if (badges) {
    const gw = state.gateway
    const enabled = Boolean(gw?.enabled)
    const hint = enabled ? '点击暂停网关（探针/采集停止，自动续期继续）' : '点击开启网关'
    badges.innerHTML = `
      <button type="button" class="badge gateway-toggle ${enabled ? 'ok' : 'warn'}" data-act="toggle-gateway" title="${hint}" aria-label="${hint}" aria-pressed="${enabled}">${icon(enabled ? 'pause' : 'play')}网关${enabled ? '运行中' : '已关闭'}</button>`
  }
  renderNotifications()
  // 顶栏、徽标、通知这些外壳和所有页面都共用一套文案翻译
  translateDom(document.body)
  restoreFocus(focus)
}

/** 只刷新数据时用：保住页面滚动位置，避免看起来像整页重新加载 */
function renderKeepScroll() {
  const scroller = $('.content')
  const top = scroller ? scroller.scrollTop : 0
  render()
  if (scroller) scroller.scrollTop = top
}

// --------------------------------------------------------------- 概览视图

/**
 * 一组线条图标，只给「统计卡 / 版块标题」用。
 * 为什么不引图标库：全站只需要十来个形状，内联 SVG 比多一个 200KB 的依赖划算。
 */
const ICONS = {
  'eye-off': '<path d="M3 3l18 18"/><path d="M10.6 6.2A10.9 10.9 0 0 1 12 6c5 0 9 4.5 9 6 0 .6-.8 1.9-2.2 3.2"/><path d="M6.2 7.6C3.9 9 3 11.2 3 12c0 1.5 4 6 9 6 1 0 1.9-.2 2.8-.5"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/>',
  gift: '<rect x="3" y="8" width="18" height="13" rx="1.5"/><path d="M3 12h18M12 8v13"/><path d="M12 8c-2.5 0-4-1-4-2.6A1.9 1.9 0 0 1 12 5.4a1.9 1.9 0 0 1 4-.1C16 7 14.5 8 12 8z"/>',
  pause: '<path d="M9 5v14M15 5v14"/>',
  play: '<path d="M8 5.5v13l11-6.5z"/>',
  grip: '<circle cx="9" cy="6" r="1"/><circle cx="15" cy="6" r="1"/><circle cx="9" cy="12" r="1"/><circle cx="15" cy="12" r="1"/><circle cx="9" cy="18" r="1"/><circle cx="15" cy="18" r="1"/>',
  key: '<circle cx="8" cy="12" r="4"/><path d="M12 12h9M18 12v3M15 12v2"/>',
  trash: '<path d="M4 7h16M9 7V5h6v2M6 7l1 13h10l1-13"/><path d="M10 11v6M14 11v6"/>',
  plus: '<path d="M12 5v14M5 12h14"/>',
  servers: '<rect x="3" y="4" width="18" height="6" rx="2"/><rect x="3" y="14" width="18" height="6" rx="2"/><path d="M7 7h.01M7 17h.01"/>',
  layers: '<path d="M12 3l9 5-9 5-9-5 9-5Z"/><path d="M3 13l9 5 9-5"/>',
  columns: '<rect x="3" y="5" width="5.5" height="14" rx="1.5"/><rect x="10" y="5" width="4" height="14" rx="1.5"/><rect x="16.5" y="5" width="4.5" height="14" rx="1.5"/>',
  // 概览卡「今日 Token」：立方体 = 用量体积；「平均响应」：表盘 = 耗时
  box: '<path d="M12 3l8 4.5v9L12 21l-8-4.5v-9L12 3Z"/><path d="M4 7.5l8 4.5 8-4.5"/><path d="M12 12v9"/>',
  clock: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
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
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/>',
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

// ---------------------------------------------------------- 概览的监控数据
// 「总金额 / 真实花费 / 余额趋势 / 实时流量」这四块的数据在 /api/monitor 里
// （/api/state 只有站点与供给）。接口一次 80KB 左右，所以缓存 60 秒：
// 切页、改设置、点按钮引起的整页重画都不会重复拉一遍。
let overviewMonitor = null
let overviewMonitorAt = 0
let overviewLoading = false
let overviewDays = 14
// 真实花费：今天 / 本周 / 本月，三个区间后端一次算好，切换只重画不重拉
let overviewSpendRange = 'today'
// Token 卡：今天 / 近 7 天 / 近 30 天，同样只切视图
let overviewTokenRange = 'today'
const OVERVIEW_MONITOR_TTL = 60 * 1000
/** 站点配色按 providerId 稳定取色，不再按「第几个」分配：
 *  以前颜色 = 余额升序里的位置，某站余额一浮动、或者新站补上余额，后面所有站就整体换色，
 *  同一个站在两小时里能变三种颜色；站点超过 8 个还会两两撞色（秋 和 RapidApi 同色分不清）。
 *  现在哈希只决定「从哪个槽开始找」，同一张图的站点共用一张色相表，撞槽就顺延，
 *  18 个槽保证两两色相至少差 20°（直接把哈希换算成色相会出现 120°/122°/123° 挤成一团）。 */
const SERIES_SLOTS = 18

function seriesSlotOf(providerId) {
  const text = String(providerId || '')
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) % SERIES_SLOTS
}

/** 给一组 providerId 分槽：按 id 排序依次落座，槽被占了就往后找空位，结果对同一组站点稳定 */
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

/** 明暗两套色一起挂在元素上，切主题不用重新渲染（CSS 变量按 data-theme 选） */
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
        // 不在概览页：只标脏，切回去时再画（轮询不该在后台重建 DOM）
        dirtyTabs.add('overview')
      }
    })
    // 监控接口挂了不该让概览白屏：卡片退化成「未采集 / 还没有余额快照」
    .catch(() => {})
    .finally(() => {
      overviewLoading = false
    })
}

/** 余额合计取「最后一个有数的快照点」，不在前端把每天的数相加：
 *  各站采集时间不同，前端求和会把「昨天采过、今天还没采」的站当 0。 */
function latestBalancePoint(series) {
  const list = Array.isArray(series) ? series : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    const point = list[i]
    if (point && typeof point.total === 'number') return point
  }
  return null
}

/** 站点账单口径的花费：今天必须有采集时间戳才算「有数」，
 *  近 7 / 近 30 天只要该站有任意一天账单就算；否则「没采集」和「真的花了 0」看起来一样 */
function siteSpendOf(range = overviewSpendRange) {
  const spend = overviewMonitor?.siteSpend
  const rows = Object.values(spend?.byProvider || {})
  const key = ['today', 'd7', 'd30'].includes(range) ? range : 'today'
  // 老版本 daemon 只给 week/month（自然周/月），升级前端但没重启后台时按它兜底，
  // 免得三档里有两档直接空掉。
  const legacyKey = { d7: 'week', d30: 'month' }[key]
  const fetched =
    key === 'today'
      ? rows.some((row) => row && row.todayFetchedAt)
      : rows.some((row) => row && Number(row.days) > 0)
  const row = spend?.[key] || (legacyKey ? spend?.[legacyKey] : null) || { actual: 0, requests: 0, providers: 0 }
  return { spend, fetched, key, row }
}

/**
 * 站点账单三档的标签。
 * 新 daemon 直接给 d7 / d30（滚动窗口），标签就是「近7天 / 近30天」；
 * 老 daemon 只有 week / month（自然周 / 自然月），这时标签必须跟着改回「本周 / 本月」——
 * 否则会看到「近7天 14.14 / 近30天 11.74」这种看似 bug 的组合：本周从周一算，
 * 而月窗口月初只剩几天，7 天比 30 天还多是正常的。
 */
function spendRangeLabels(spend) {
  const rolling = Boolean(spend && (spend.d7 || spend.d30))
  return rolling
    ? { today: '今天', d7: '近7天', d30: '近30天' }
    : { today: '今天', d7: '本周', d30: '本月' }
}

/** 金额要带两位小数：money() 对 >=100 的数会取整，余额上千就看不见零头 */
function money2(value) {
  const n = Number(value)
  if (!Number.isFinite(n)) return '—'
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
}

/**
 * 今天这一行用量。
 * 正常走 /api/state 的 usageToday；老版本 daemon 只给 usage.byDay（30 天），
 * 这时按本地日期从 byDay 里取当天那行兜底，免得升级前端后这两张卡空着。
 */
function todayUsage() {
  if (state.usageToday) return state.usageToday
  const byDay = state.usage?.byDay
  if (!byDay) return null
  const d = new Date()
  const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
  return byDay[key] || null
}

/**
 * Token 卡的三档用量。
 * 新 daemon 在 state.usageRanges 里一次算好（口径 all：网关 + 插件直连）；
 * 老 daemon 没有这个字段时，今天用 usageToday，近 7/30 天从 usage.byDay 现加。
 */
function tokenUsageOf(range = overviewTokenRange) {
  const key = ['today', 'd7', 'd30'].includes(range) ? range : 'today'
  const precomputed = state.usageRanges?.[key]
  if (precomputed) return precomputed
  if (key === 'today') return todayUsage()
  const byDay = state.usage?.byDay
  if (!byDay) return null
  const days = Object.keys(byDay)
    .sort()
    .slice(-(key === 'd7' ? 7 : 30))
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

/** 概览 5 张卡：站点 → 总金额 → 真实花费 → 今日 Token → 平均响应（顺序是定死的） */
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
          showUsd() ? `≈ ¥${money(point.total)}` : `≈ $${money(point.total / rateCny())}`
        }`

  const { spend, fetched, row, key: spendKey } = siteSpendOf()
  const spendValue = fetched ? `${priceSym()}${money2(row.actual)}` : '未采集'
  // 「未采集」有三种完全不同的原因，以前都写同一句话，用户无从下手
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
  // 区间切换放在卡片里：三个区间后端已经算好，点一下只重画概览
  const spendLabels = spendRangeLabels(overviewMonitor?.siteSpend)
  const spendSeg = `<div class="seg seg-tiny">${['today', 'd7', 'd30']
    .map(
      (value) =>
        `<button data-overview-spend="${value}" class="${spendKey === value ? 'active' : ''}">${t(spendLabels[value])}</button>`,
    )
    .join('')}</div>`

  // Token / 平均响应：来自用量汇总（含插件推来的直连用量）。
  // input / output / cached 都是净值，三者相加才是「一共过了多少 token」；
  // 缓存写入（cacheCreation）单独计费，也算进「缓存」那一项，否则这个数会比账单小。
  const today = todayUsage()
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
  // 和真实花费卡一样，区间切换放在卡片里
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
  const latencyValue = today ? latencyText(today.avgLatencyMs) : '—'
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

function statsHtml() {
  // 卡片底部那行小字是口径说明（「站点 17 / 在售 11」「16 条里 4 条没定价」），
  // 只放一个数而不解释，看起来就是数据不对。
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

/** 余额趋势：SVG 与站点页同一个函数，只是固定看全部站点、天数在卡头切换 */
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
    return `<div class="card monitor-chart-card">${head}<div class="empty small"><p>${
      overviewLoading ? t('正在读监控数据…') : t('还没有同步到余额。到「站点」页点「立即同步」跑一轮。')
    }</p></div></div>`
  }

  const series = data.balanceSeries || []
  const spend = data.spendSeries || []
  const balanceRows = data.balanceByProvider || []
  // 只把「有余额或有花费」的站放进选择器——没数据的站点了也是空图
  const providerIds = balanceRows
    .filter(
      (row) =>
        row.balance !== null || spend.some((d) => (d.byProvider?.[row.providerId] || 0) > 0),
    )
    .map((row) => row.providerId)
  // 选中的站在数据里消失了（被删/暂停）→ 回落到全部
  if (chartSite !== 'ALL' && !providerIds.includes(chartSite)) chartSite = 'ALL'
  const colorOf = (pid) => seriesColorOf(pid)
  // 同一张图里所有站点共用一张色相表，保证互不撞色（槽位固定，排序变化不影响已有站点）
  const hueMap = seriesHueMap(providerIds)
  const chart = monitorChartSvg(series, spend, {
    selected: chartSite,
    providerIds,
    colorOf,
    seriesVarsOf: (pid) => seriesVarsOf(pid, hueMap),
    fx: rateCny(),
  })
  // 悬停上下文：选中单站时，余额线换成该站的值（USD 余额按汇率折成 CNY）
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

/** 「需要关注」顶部的采集失败聚合行：同步没跑通时，下面所有评分都是旧数据 */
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

// --------------------------------------------------------------- 站点排行榜
/**
 * 概览里的站点排行榜：调用次数 / 性价比 / 质量 / 稳定 / 宝藏 / 余额续航。
 *
 * 口径全在后端 core/leaderboards.js：同一把尺子、同样的样本门槛、同样的
 * 实付单价折算。前端只做排版和给每一行一句「凭什么」——数字上的解释必须
 * 和顶部统计卡同源，不能在前端重算一遍。
 * 时间窗口（本周 / 本月）也由后端下发，前端不自己算日期，免得跨时区漂。
 */
const OVERVIEW_BOARD_PREVIEW = 5
let overviewBoard = 'calls'
let overviewBoardOpen = false
let overviewBoardWindow = 'month'
// 决策页「排序口径」：conservative = 不看缓存（网关选站也是这个口径），
// measured = 按这条供给自己的缓存命中率折算。只影响这张表的排序与主数字，
// 不动网关路由——否则用户只是想换个视角，却把真实转发目标改了。
let decisionBasis = localStorage.getItem('cmp:decision-basis') === 'measured' ? 'measured' : 'conservative'

// 「排序规则与口径说明」是否展开。存在模块级而不是 DOM 里：render() 会整块重画，
// 靠 <details> 的 open 属性会在任何一次重绘（15 秒轮询）后自己收起来。
let decisionNotesOpen = false

// 价格一律按「此刻真实单价」排序：谷段时挂谷价的站按谷价参与比较，
// 没挂谷价的站按峰价——不设开关，避免「按峰价排、却按谷价付」的口径错位。
// 后端只回原因码，文案留前端：API 里混中文，英文界面就翻不了
const EXCLUDE_REASONS = {
  probes: '探测样本不足',
  quality: '质量不够高',
  availability: '可用性不够高',
  share: '调用占比已很高',
  noQuota: '没有余额数据',
  unpriced: '用量模型没有可计价供给',
  noSpend: '本窗口没有消耗',
}

// 峰谷口径是同步时按「站点原价 vs 基准价两档」推出来的，不是人工开关：
// 挂谷价的站（INAI 1/4）倍率格会多一行「×2 · 按谷价挂」，等效倍率自动换成真实值。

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
    // 溢价越低条越长；最贵的那条保留 10% 长度，免得全被压平
    const worst = Math.max(1, ...rows.map((r) => Number(r.premiumPct) || 0))
    return Math.max(2, 100 - ((Number(row.premiumPct) || 0) / worst) * 90)
  }
  const max = Math.max(1, ...rows.map((r) => Number(r.requests) || 0))
  return Math.max(2, ((Number(row.requests) || 0) / max) * 100)
}

const pctText = (v, digits = 1) => (typeof v === 'number' && Number.isFinite(v) ? `${(v * 100).toFixed(digits)}%` : '—')

function boardMainText(row, board) {
  if (board?.kind === 'days') {
    const d = Number(row.daysLeft)
    if (!Number.isFinite(d)) return '—'
    return d >= 365 ? `${(d / 365).toFixed(1)} ${t('年')}` : `${Math.round(d)} ${t('天')}`
  }
  if (board?.id === 'value') {
    const eff = Number(row.effectiveCny)
    if (!Number.isFinite(eff)) return '—'
    // 单价普遍不到 ¥1/百万：两位小数会把 0.0246 和 0.0249 显示成同一个数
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
  // runway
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
    .map((b) => `<button class="${b.id === board.id ? 'active' : ''}" data-act="board-pick" data-board="${esc(b.id)}">${t(b.title || b.id)}<span class="seg-count">${b.rows.length}</span></button>`)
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

// 概览「需要关注」默认只露前几条：站多了以后一屏全是红点，反而看不到下面的速览
const OVERVIEW_ISSUE_PREVIEW = 4
let overviewIssuesOpen = false
// setTab 会用 TAB_META 的默认副标题覆盖，所以概览自己算出来的口径串要留一份，切页后再贴回去
let overviewSub = ''

function renderOverview() {
  const view = $('#view-overview')
  const scores = state.scores || {}
  const providers = state.providers
  // 概览要用的余额快照与站点账单在 /api/monitor 里，首次进入时拉一次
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

  // 探针判定有问题的供给——按站点聚合，避免同一个站刷屏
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
        <td class="num">${hasQuota ? `${priceSym()}${money(dispAmount(provider.quotaRemaining, provider.currency))}` : '<span style="color:var(--faint)">未录入</span>'}</td>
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
    body.innerHTML = `<p class="hint" style="margin:6px 0">${t('正在从站点读取分组和倍率…')}</p>`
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
      <p class="hint" style="margin:0">${t('读不到也不影响用：可以在下面手动填倍率，或者在「基准价」页直接填价格。')}</p>
      <div class="group-pick-foot"><span class="grow"></span>
        <button class="ghost" data-act="retry-groups">${t('重试')}</button>
        <button class="ghost" data-act="close-group-modal">${t('知道了')}</button>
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
          <div class="desc">${t('这个站的「{source}」里没有分组信息，只能手动填倍率或单价。', {
            source: d.source === 'channels' ? t('可用渠道') : t('模型广场'),
          })}</div>
        </div>
      </div>
      <div class="group-pick-foot"><span class="grow"></span>
        <button class="ghost" data-act="close-group-modal">${t('知道了')}</button>
      </div>`
    return
  }

  const provider = state.providers.find((p) => p.id === groupPicker.providerId)
  const rows = d.groups
    .map((g) => {
      const on = g.name === groupPicker.selected
      const covered = g.modelCount
      return `
        <label class="${on ? 'on' : ''}" data-act="pick-group" data-pick-group="${esc(g.name)}">
          <input type="radio" name="pick-group" value="${esc(g.name)}" ${on ? 'checked' : ''} />
          <span class="gname">${esc(g.name)}${g.isCurrent ? ` <span class="badge">${t('当前')}</span>` : ''}</span>
          <span class="grate">${g.rate === null ? '—' : `×${g.rate}`}</span>
          <span class="gcount">${t('{n} 个模型', { n: covered })}</span>
        </label>`
    })
    .join('')

  const noRate = d.groups.every((g) => g.rate === null)
  // 多 Key 时一定要写清「这次改的是哪一把」，否则用户会以为改错了 Key
  const keyLine = d.credentialLabel
    ? `<b>${esc(d.credentialLabel)}</b> ${t('这把 Key')}${d.keyCount > 1 ? t('（该站共 {n} 把）', { n: d.keyCount }) : ''}`
    : ''
  body.innerHTML = `
    <p class="hint" style="margin:0 0 4px">
      <b>${esc(provider?.name || '')}</b> ${t('共 {n} 个分组，数据来自{source}。', {
        n: d.groups.length,
        source: d.source === 'channels' ? t('「可用渠道」') : t('「模型广场」'),
      })}
      ${keyLine ? `${t('下面选的分组只作用于 {keys}，不会动其它 Key。', { keys: keyLine })}<br />` : ''}
      ${t('选你实际买的那个，倍率会立刻填到这把 Key 对应的模型上，比价和决策页同步更新。')}
    </p>
    ${noRate ? `<p class="hint" style="color:var(--warn);margin:6px 0 0">${t('这个站没公布倍率，只能填绝对价。选完会按原价填入。')}</p>` : ''}
    <div class="group-pick">${rows}</div>
    <div class="group-pick-foot">
      <span class="hint" style="margin:0">${t('选中的分组会记在这把 Key 上，下次不用再选')}</span>
      <span class="grow"></span>
      <button class="ghost" data-act="close-group-modal">${t('取消')}</button>
      <button class="primary" data-act="apply-group" ${groupPicker.busy ? 'disabled' : ''}>
        ${groupPicker.busy ? t('应用中…') : t('应用倍率')}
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
    const parts = [`${keyPrefix}「${r.group || '未指定分组'}」已应用`]
    if (r.rate !== null) parts.push(`倍率 ×${r.rate}`)
    parts.push(`${r.updated} 个模型`)
    // 按次计费的模型单价是「每次多少元」，和 token 口径分开报，免得用户以为漏了
    if (r.viaPercall) parts.push(`其中 ${r.viaPercall} 个按次计费`)
    if (r.unmatched?.length) parts.push(`${r.unmatched.length} 个未匹配`)
    toast(parts.join('，'))
    if (r.missingBench?.length) {
      setTimeout(
        () =>
          toast(
            `${r.missingBench.length} 个模型缺基准价，已按站点原价直接填。去「基准价」页补上官方价，才能用倍率统一调整。`,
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
// 「完整同步」最近一次的报告：切页/重渲染后还能看到刚才同步到了什么
const syncReports = new Map()

// 跑一次完整同步。按钮、登录成功、加完 Key 都走这里，
// 免得三处各写一遍、迟早有一处忘了刷新 state。
async function runFullSync(providerId, { btn = null, open = false } = {}) {
  const run = async () => {
    const result = await api('POST', `/api/providers/${providerId}/full-sync`, {})
    syncReports.set(providerId, result.fullSync)
    // 同步会改单价和分组：这两份缓存要是留着，面板上还是同步前的价
    priceListGroups.delete(providerId)
    siteGroupList.delete(providerId)
    siteGroupOpen.delete(providerId)
    state = result
    render()
    if (open) {
      const next = document.querySelector(`.prov-card[data-provider="${providerId}"]`)
      if (next) openProvPanel(next, 'sync')
    }
    const r = result.fullSync
    const bits = [`${r.models.fetched} 个模型`, `${r.changes.offersPriced} 条落价`]
    if (r.keys.imported) bits.push(`导入 ${r.keys.imported} 把 Key`)
    if (r.balance?.ok) bits.push(`余额 ${r.balance.remaining} ${r.balance.currency || ''}`)
    toast(
      `同步完成：${bits.join(' · ')}${r.errors.length ? `（${r.errors.length} 项没读到）` : ''}`,
      r.errors.length > 0,
    )
    // 峰谷判不了的供给：只在「出现了新的一条」时提醒，老问题不反复弹。
    // 全部条目始终留在同步详情里（待补价卡），提醒只是把人叫过去一次。
    const und = r.peak?.undetermined || []
    if (und.length) {
      let seen = []
      try {
        seen = JSON.parse(localStorage.getItem('cmp:pending-peak') || '[]')
      } catch {
        seen = []
      }
      const fresh = und.filter((x) => !seen.includes(x.offerId))
      if (fresh.length) {
        toast(
          `有 ${und.length} 条供给的峰谷价判不了（新增 ${fresh.length} 条）：同步详情里点「补基准价 / 谷价」`,
        )
        try {
          localStorage.setItem('cmp:pending-peak', JSON.stringify(und.map((x) => x.offerId)))
        } catch {
          /* 存不了就算了，下次再提醒一遍 */
        }
      }
    }
    return r
  }
  try {
    return btn ? await withBusy(btn, run) : await run()
  } catch (error) {
    toast(`同步失败：${error.message}`, true)
    return null
  }
}

/**
 * 站点价目表：把这个站每条供给的「倍率 / 输入价 / 输出价 / 峰谷口径」摊开。
 *
 * 为什么要有：判不了峰谷的供给，原来只在同步回执里提一句「去填倍率或单价」，
 * 但站点卡上并没有一个地方能同时看到倍率和落价，用户只能去比价页翻。
 * 这里读 state.offers（站点自己声明的倍率）+ state.ranked（落到计算后的价），
 * 输入框沿用全局的 [data-offer][data-field] 保存逻辑，改完立刻重算。
 */
// 「这个分组还有哪些模型」的缓存：按站点id存，点一下才拉（站点价目表接口有令牌、有延迟）
const priceListGroups = new Map()
// 正在行内改价的格子：键是 providerId|group|modelKey，只在本次会话里有效
const priceListEditing = new Set()
// 站点没标谷价、但你知道它其实分峰谷时，点「设谷价」临时把两档放出来
const priceListForceOff = new Set()
// 调试/自测用：把缓存挂到 window，方便在控制台或自动化脚本里塞假数据验证渲染
if (typeof window !== 'undefined') {
  window.__priceListGroups = priceListGroups
  window.__renderPriceList = (p) => renderPriceList(p)
}

// 「分组与价格」面板上半部分的站点分组清单：按站点 id 缓存，点「读取分组」才去拉
const siteGroupList = new Map()
// 面板里展开的是哪一档（providerId → 分组名）。默认展开 Key 当前那一档，
// 点别的档就切过去——不再把所有档的表格一次全铺出来，页面又长又乱。
const siteGroupOpen = new Map()

/**
 * 面板上半：站点公布的分组 + 每档的倍率。
 *
 * 倍率有两个来源：站点声称的（rate），和我们从「单价 ÷ 基准价」算出来的（derivedRate）。
 * 两个并排放并标是否一致——站点把原价定歪时（鑫旺那种 base 0.15 × 0.055 = 0.008），
 * 只有并排才看得出是谁的问题，否则用户会以为是我们算错。
 */
function renderSiteGroupList(p) {
  const cached = siteGroupList.get(p.id)
  if (!cached) {
    return `<div class="gp-head"><span class="hint">${t('正在读取分组…')}</span></div>`
  }
  if (cached.error) {
    return `<div class="gp-head">
      <span class="hint" style="color:var(--warn)">${t('读不到分组：{err}', { err: cached.error })}</span>
      <span class="grow"></span>
      <button class="ghost tiny" data-act="load-groups" data-provider="${esc(p.id)}">${t('重试')}</button>
    </div>`
  }
  // 算出倍率：后端按「单价 ÷ 基准价」给每一档都算过了（不必先预览那一档）；
  // 价目表里如果已经有同一档的数，优先用它，避免两处口径打架
  const derived = new Map()
  for (const g of priceListGroups.get(p.id)?.groups || []) {
    if (Number.isFinite(g.derivedRate)) derived.set(g.group, g.derivedRate)
  }
  const open = siteGroupOpen.get(p.id) || cached.current || ''
  const ratioText = (v) => (Number.isFinite(v) ? `×${Math.round(v * 1e4) / 1e4}` : '—')
  const rows = (cached.groups || [])
    .map((g) => {
      const on = g.name === cached.current
      const isOpen = g.name === open
      const fromList = Number.isFinite(g.derivedRate) ? g.derivedRate : null
      const mine = Number.isFinite(derived.get(g.name)) ? derived.get(g.name) : fromList
      // 算不出来就留白（—），别用 0 或 1 冒充一个说不清的倍率
      const agree =
        typeof g.rateMatches === 'boolean'
          ? g.rateMatches
          : Number.isFinite(mine) && Number.isFinite(g.rate) && g.rate > 0
            ? Math.abs(mine - g.rate) / g.rate < 0.05
            : null
      return `<button class="gp-row${isOpen ? ' is-open' : ''}" data-act="preview-group" data-provider="${esc(p.id)}" data-group="${esc(g.name)}" title="${t('点开看这一档有哪些模型、什么价')}">
        <span class="gp-dot"></span>
        <span class="gp-name">${esc(g.name)}</span>
        ${on ? `<span class="badge">${t('当前')}</span>` : ''}
        ${g.stale ? `<span class="badge warn" title="${t('你 Key 上记的这个分组名，站点上已经没有了')}">${t('站点已无此档')}</span>` : ''}
        <span class="grow"></span>
        <span class="gp-kv" title="${t('站点公布的分组倍率（相对它自己的基价）')}"><em>${t('站点')}</em>${ratioText(g.rate)}</span>
        <span class="gp-kv" title="${t('单价 ÷ 基准价算出来的倍率')}"><em>${t('算出')}</em>${ratioText(mine)}</span>
        ${
          Number.isFinite(g.benchGap) && Math.abs(g.benchGap - 1) > 0.05
            ? `<span class="gp-kv" title="${t(
                '站点这一档的基价只有基准价的 {gap} 倍，所以它写的「站点 ×{rate}」和按基准价算的「算出 ×{derived}」不是同一把尺子：×{rate} × {gap} = ×{derived}',
                { gap: Math.round(g.benchGap * 1e4) / 1e4, rate: ratioText(g.rate), derived: ratioText(mine) },
              )}"><em>${t('基准差')}</em>×${Math.round(g.benchGap * 1e4) / 1e4}</span>`
            : ''
        }
        ${agree === false ? `<span class="badge warn" title="${t('站点公布的倍率 × 它自己的基价，与它给的成交价对不上：这一档里有个别模型没按倍率卖')}">${t('站点没按倍率给价')}</span>` : ''}
        <span class="gp-kv"><em>${t('模型')}</em>${g.modelCount}</span>
      </button>`
    })
    .join('')
  const unit = Number.isFinite(p.billingUnitCny) && p.billingUnitCny > 0 ? p.billingUnitCny : null
  const unitSrc = p.billingUnitSource || null
  const unitChip = unit
    ? `<span class="gp-kv" title="${esc(
        unitSrc === 'probe'
          ? t('实测：发一次最小请求，余额差 ÷ 页面数字 = {u}。{why}', { u: unit, why: p.billingUnitEvidence?.reason || '' })
          : t('你手填的成本口径：页面数字 × {u} = 元', { u: unit }),
      )}"><em>${t('成本口径')}</em>×${unit}${unitSrc === 'probe' ? t('（实测）') : unitSrc === 'manual' ? t('（手填）') : ''}</span>`
    : `<span class="gp-kv" title="${esc(t('还没实测过：页面数字暂按 1:1 当人民币'))}"><em>${t('成本口径')}</em>${t('未实测')}</span>`
  return `<div class="gp-list">
    <div class="gp-head">
      <span class="gp-title">${t('你的密钥所在分组')}${cached.groups?.length ? ` · ${cached.groups.length}` : ''}</span>
      ${unitChip}
      <span class="grow"></span>
      <button class="ghost tiny" data-act="probe-unit" data-provider="${esc(p.id)}" title="${esc(
        t('发一次最小请求（约 ¥0.00002），用余额差算出「页面数字 1 元还是 1 美元」。不看页面符号，站点自己印的 $/¥ 常常是假的。'),
      )}">${t(unit ? '重测成本口径' : '实测成本口径')}</button>
      <button class="ghost tiny" data-act="load-groups" data-provider="${esc(p.id)}">${t('重新读取')}</button>
    </div>
    ${rows || `<div class="hint">${t('这些密钥还没绑定分组：同步一次会自动从站点认领；认不到就去令牌页看看这把 Key 属于哪一档。')}</div>`}
  </div>`
}

/** 拉一次站点分组清单并重画「分组与价格」面板的上半部分 */
async function loadSiteGroupsInto(providerId, credentialId = null) {
  try {
    const params = new URLSearchParams()
    if (credentialId) params.set('credentialId', credentialId)
    const query = params.toString() ? `?${params.toString()}` : ''
    const data = await api('GET', `/api/providers/${providerId}/groups${query}`)
    siteGroupList.set(providerId, { ...data, credentialId })
  } catch (error) {
    siteGroupList.set(providerId, { error: error.message || String(error), groups: [] })
  }
  refreshGroupPanes(providerId)
}

/** 重画某站点「分组与价格」面板的上半部分（站点卡里那份 + 弹窗里克隆的那份） */
function refreshGroupPanes(providerId) {
  const p = state.providers.find((x) => x.id === providerId)
  if (!p) return
  for (const pane of document.querySelectorAll('[data-group-picker]')) {
    const host = pane.closest('[data-provider]')
    if (host && host.dataset.provider !== providerId) continue
    pane.innerHTML = renderSiteGroupList(p)
  }
  translateDom(document.body)
}

function renderGroupModels(p) {
  const cached = priceListGroups.get(p.id)
  if (!cached) {
    return `<div class="hint" style="margin-top:8px">${t('正在读取价目表…')}</div>`
  }
  if (cached.error && !(Array.isArray(cached.groups) && cached.groups.some((g) => g.models?.length))) {
    return `<div class="hint" style="margin-top:10px">${t('读不到站点价目表：{err}。可以按下面的手动填价。', { err: cached.error })}</div>`
  }
  // 读到了分组名、但没有模型清单：提示照旧显示，下面的分组块仍然渲染（能手动填价）
  const warnHtml = cached.error
    ? `<div class="hint" style="margin-top:10px">${t('读不到站点价目表：{err}。', { err: cached.error })}</div>`
    : ''
  // 站点没返回结构（老版本网关、代理兜底）时不能炸：当成「没有清单」处理
  const list = Array.isArray(cached.groups) ? cached.groups : []
  const preview = cached.previewGroup || ''
  const costOf = new Map()
  for (const group of state.ranked || []) {
    for (const row of group.rows) {
      const peak = row.blendedCnyPerMtokExpected ?? row.blendedCnyPerMtok
      const off = row.offPeakBlendedCnyPerMtokExpected ?? row.offPeakBlendedCnyPerMtok
      if (Number.isFinite(peak)) costOf.set(row.offerId, { peak, off: Number.isFinite(off) ? off : null })
    }
  }
  const money = (v) => (Number.isFinite(v) ? priceText(v) : '—')
  // 一次只展开一档：默认是 Key 当前那一档，点上面哪一行就展开哪一档。
  // 以前把所有档的表格一起铺开，两档就是三百多行，页面又长又不着边际。
  const openName =
    siteGroupOpen.get(p.id) || cached?.previewGroup || siteGroupList.get(p.id)?.current || list[0]?.group || ''
  const opened = list.filter((g) => g.group === openName)
  const blocks = (opened.length ? opened : list.slice(0, 1))
    .map((g) => {
      const rateText = g.rate === null ? t('倍率未知') : `×${g.rate}`
      // 站点声称的倍率 vs 算出来的倍率：两个都摆出来，对不上直说
      const derivedText = Number.isFinite(g.derivedRate) ? ` · ${t('算出')} ×${Math.round(g.derivedRate * 1e4) / 1e4}` : ''
      // 「站点 ×0.05 / 算出 ×0.0075」并排摆出来，差在哪用「基准差」解释；
      // 只有站点自己给的价与它自己写的倍率不符时才报警（口径见后端 stationDriftOf）
      const mismatch =
        g.rateMatches === false
          ? ` <span class="badge warn" title="${t('站点公布的倍率 × 它自己的基价，与它给的成交价对不上：这一档里有个别模型没按倍率卖')}">${t('站点没按倍率给价')}</span>`
          : ''
      if (!g.models.length) {
        return `<div class="group-title" style="margin-top:12px">${esc(g.group)} <span class="hint">${rateText} · ${t('站点没有返回这个分组的模型')}</span></div>`
      }
      const rows = g.models
        .map((m) => {
          const key = `${p.id}|${g.group}|${m.modelKey}`
          const editing = priceListEditing.has(key)
          const attrs = `data-provider="${esc(p.id)}" data-group="${esc(g.group)}" data-model="${esc(m.model)}" data-key="${esc(m.modelKey)}"`
          // 徽标只留一个：一格塞三个会折行，行高一变表格就像错位。
          // 优先级：可疑（要你动手）> 手填 > 已忽略（行本身已经灰掉了，不必再写一遍）
          const badge = m.suspect
            ? ''
            : m.manual
              ? `<span class="badge">${t('手填')}</span>`
              : ''
          // 读价可疑：一点就进编辑态，不用先读同步报告才知道该核对哪条
          const suspectBadge = m.suspect
            ? `<button class="badge warn" data-act="pl-edit" ${attrs} title="${esc(m.suspect)}">${t('可疑')}</button>`
            : ''
          if (editing) {
            return `<tr class="is-editing">
              <td><span class="mono">${esc(m.model)}</span>${badge}</td>
              <td class="num"><input class="num-input" data-pl="in" value="${m.inPrice ?? ''}" placeholder="—" /></td>
              <td class="num"><input class="num-input" data-pl="out" value="${m.outPrice ?? ''}" placeholder="—" /></td>
              <td class="num">${m.offPeak || priceListForceOff.has(key)
                ? `<input class="num-input" data-pl="offIn" value="${m.offIn ?? ''}" placeholder="${t('自动')}" /><input class="num-input" data-pl="offOut" value="${m.offOut ?? ''}" placeholder="${t('自动')}" />`
                : `<span class="hint" title="${t('这家站没标谷价，按单档价收；如果它其实分峰谷，点「设谷价」补上两档')}">${t('单档价')}</span> <button class="link-btn" data-act="pl-off-enable" ${attrs}>${t('设谷价')}</button>`}</td>
              <td class="num">—</td>
              <td class="num">—</td>
              <td class="num">—</td>
              <td class="row-actions">
                <button class="primary tiny" data-act="pl-save" ${attrs}>${t('保存')}</button>
                <button class="ghost tiny" data-act="pl-cancel" ${attrs}>${t('取消')}</button>
              </td>
            </tr>`
          }
          const cost = m.offerId ? costOf.get(m.offerId) : null
          // 折算列也只在这家站真按峰谷收时才带谷价：单档的模型别在这里多冒一个谷
          const costText = cost
            ? `${money(cost.peak)}${m.offPeak && cost.off !== null ? ` · ${t('谷')} ${money(cost.off)}` : ''}`
            : '—'
          // 倍率是算出来的，不是从站点抄的：单价 ÷ 基准价（同档、同币种）
          const ratioText = Number.isFinite(m.ratioIn) ? `×${Math.round(m.ratioIn * 1e4) / 1e4}` : '—'
          const benchText = Number.isFinite(m.benchIn)
            ? `${money(m.benchIn).replace(/\.00$/, '')} / ${money(m.benchOut).replace(/\.00$/, '')}`
            : '—'
          const peakTag =
            Number.isFinite(m.peakMultiplier) && m.peakMultiplier > 1
              ? ` <span class="badge" title="${t('站点声明的峰时倍率')}">峰 ×${m.peakMultiplier}</span>`
              : ''
          const offText = !m.offPeak
            ? `<span class="hint" title="${t('这个模型的基准价没有谷价档，按单档价收费')}">—</span>`
            : m.offIn === null && m.offOut === null
              ? `<span class="hint">${t('自动')}</span>`
              : `${money(m.offIn)} / ${money(m.offOut)}`
          return `<tr class="${m.ignored ? 'is-off' : ''}">
            <td class="pl-model"><span class="pl-name mono" title="${esc(m.model)}">${esc(m.model)}</span>${badge}${suspectBadge}</td>
            <td class="num">${money(m.inPrice)}</td>
            <td class="num">${money(m.outPrice)}</td>
            <td class="num">${offText}</td>
            <td class="num">${benchText}</td>
            <td class="num">${ratioText}${peakTag}</td>
            <td class="num">${costText}</td>
            <td class="row-actions">
              <button class="ghost tiny" data-act="pl-edit" ${attrs}>${t('修改')}</button>
              ${m.manual ? `<button class="ghost tiny" data-act="pl-clear" ${attrs} title="${t('删掉手填价，回到「站点单价」')}">${t('清除手填')}</button>` : ''}
              ${m.ignored ? `<button class="ghost tiny" data-act="pl-unignore" ${attrs}>${t('取消忽略')}</button>` : ''}
            </td>
          </tr>`
        })
        .join('')
      return `<div class="gp-block-head">
          <span class="gp-block-name">${esc(g.group)}</span>
          <span class="gp-kv"><em>${t('站点')}</em>${rateText}</span>
          <span class="gp-kv"><em>${t('算出')}</em>${Number.isFinite(g.derivedRate) ? `×${Math.round(g.derivedRate * 1e4) / 1e4}` : '—'}</span>
          <span class="gp-kv"><em>${t('模型')}</em>${g.models.length}</span>
          ${
            // 只在「页面印的符号」和「实际按什么币种算」不一样时才提醒——
            // 一样的时候这个标签纯属噪音（比如页面 ¥、库里也按 ¥ 算）
            p.siteLabelCurrency && p.siteLabelCurrency !== (p.priceCurrency || 'CNY')
              ? `<span class="gp-kv" title="${t('站点价格页上按 {sym} 标价，但数字就是人民币金额（充值 1 元 = 1 美元额度），所以按 ¥ 记账；切显示币种时按市场汇率（1 USD = ¥{fx}）换算', {
                  sym: p.siteLabelCurrency === 'USD' ? '$' : '¥',
                  fx: money(rateCny()),
                })}"><em>${t('标价')}</em>${p.siteLabelCurrency === 'USD' ? '$' : '¥'}</span>`
              : ''
          }
          ${mismatch}
          <span class="grow"></span>
          ${preview
            ? `<button class="ghost tiny" data-act="panel-apply-group" data-provider="${esc(p.id)}" data-group="${esc(g.group)}" data-credential="${esc(cached?.credentialId || '')}">${t('用这一档')}</button>`
            : ''}
        </div>
        <div class="table-wrap"><table>
          <thead><tr><th>${t('模型')}</th><th class="num">${t('输入价')}</th><th class="num">${t('输出价')}</th><th class="num">${t('谷价')}</th><th class="num" title="${t('基准价页上这个模型的价（同币种）')}">${t('基准价')}</th><th class="num" title="${t('单价 ÷ 基准价，同档比较')}">${t('倍率')}</th><th class="num">${t('折算 /M')}</th><th></th></tr></thead>
          <tbody>${rows}</tbody>
        </table></div>`
    })
    .join('')
  return `<div style="margin-top:4px">${warnHtml}${blocks || `<div class="hint">${t('站点没有返回这些分组的模型清单。')}</div>`}</div>`
}

/** 拉一次分组清单并重画：改价之后成交价要从后端重新算，本地拼不出来。 */
async function loadPriceListInto(providerId) {
  try {
    const data = await api('GET', `/api/providers/${providerId}/price-list`)
    if (data && Array.isArray(data.groups)) priceListGroups.set(providerId, data)
    else priceListGroups.set(providerId, { error: t('网关没有返回分组模型清单'), groups: [] })
  } catch (error) {
    priceListGroups.set(providerId, { error: error.message || String(error), groups: [] })
  }
  refreshPriceListPanes(providerId)
  // 上半部分的分组清单要拿这里的派生倍率来对照，价目表晚到就得让它重画一次
  refreshGroupPanes(providerId)
}

/** 重画某个站点的价目表（站点卡里那份 + 弹窗里克隆的那份）。 */
function refreshPriceListPanes(providerId) {
  const p = state.providers.find((x) => x.id === providerId)
  if (!p) return
  for (const pane of document.querySelectorAll('[data-group-prices]')) {
    const host = pane.closest('[data-provider]')
    if (host && host.dataset.provider !== providerId) continue
    pane.innerHTML = renderPriceList(p)
  }
  translateDom(document.body)
}

function renderPriceList(p) {
  const data = priceListGroups.get(p.id)
  const preview = data?.previewGroup
  const currentGroup = siteGroupList.get(p.id)?.current || ''
  const banner = preview
    ? `<div class="gp-preview">
      <span class="badge">${t('预览')}</span>
      <span>${esc(preview)}</span>
      <span class="hint">${t('你现在的 Key 在「{cur}」', { cur: currentGroup || t('未认领') })}</span>
    </div>`
    : ''
  return `<div class="gp-prices">
    ${banner}
    ${renderGroupModels(p)}
  </div>`
}

/**
 * 「手填价与站点价不符」那一条里，站点价的写法。
 * 有峰谷的站要分开写：手填 0.12 可能正是峰价，拿它比谷价 0.06 会误报。
 */
function stalePriceText(x) {
  const off = `¥${esc(x.siteIn)}/${esc(x.siteOut)}`
  const peak = Number(x.peakIn)
  if (!Number.isFinite(peak) || !(peak > 0) || peak === Number(x.siteIn)) return off
  return `谷 ${off} · 峰 ¥${esc(x.peakIn)}/${esc(x.peakOut)}`
}

function renderSyncReport(p) {
  const report = syncReports.get(p.id)
  const row = (label, value) =>
    `<div class="keyrow" style="border:none;padding:2px 0;gap:8px"><span style="color:var(--muted);font-size:12px;min-width:88px">${t(label)}</span><span>${value}</span></div>`
  const rows = []

  if (report) {
    const identity = report.identity
    if (identity) {
      rows.push(
        row('站点', `${esc(identity.siteName || '未命名')}${identity.version ? ` · v${esc(String(identity.version))}` : ''}${identity.kind ? ` · ${esc(identity.kind)}` : ''}`),
      )
    }
    if (report.pricing) {
      rows.push(
        row(
          '价目表',
          `${esc(report.pricing.source || '—')} · ${report.pricing.groups} 个分组 · ${report.pricing.models} 条模型倍率`,
        ),
      )
    }
    rows.push(
      row(
        '令牌',
        `${report.keys.existing} 把已存在 · 对上 ${report.keys.matched} 把${report.keys.imported ? ` · 新导入 ${report.keys.imported} 把` : ''}`,
      ),
    )
    if (report.keys.importedKeys.length) {
      rows.push(
        row(
          '新导入',
          report.keys.importedKeys
            .map((k) => `sk-••••${esc(k.tail)}${k.name ? `（${esc(k.name)}）` : ''}`)
            .join('、'),
        ),
      )
    }
    rows.push(
      row(
        '模型',
        `拉到 ${report.models.fetched} 个 · 新增 ${report.models.added}${report.models.pruned ? ` · 下架 ${report.models.pruned}` : ''}`,
      ),
    )
    rows.push(
      row(
        '价格',
        `${report.changes.offersPriced} 条已按分组落价${report.changes.offersUnpriced ? ` · ${report.changes.offersUnpriced} 条缺基准价，需要手填` : ''}${report.changes.offersKept ? ` · ${report.changes.offersKept} 条手填价按原样保留` : ''} · 认出 ${report.changes.groups} 个分组`,
      ),
    )
    if (report.peak && report.peak.checked) {
      const op = report.peak.offpeak || []
      const label = op.length
        ? `${t('峰时加价')} ${op.length} 条：${op
            .slice(0, 3)
            .map((x) => `${esc(x.group || x.model)} ×${x.factor}`)
            .join('、')}${op.length > 3 ? ` 等 ${op.length} 条` : ''}`
        : t('没有站点按谷价挂')
      const und = report.peak.undetermined || []
      // 「单档」不是问题：官方这个模型只有一档价，谁都得按一档算。
      // 真正值得催的只有「官方有两档、但站点标价对不上任何一档」。
      const single = Math.max(0, (report.peak.none || 0) - und.length)
      rows.push(
        row(
          '峰谷',
          `${label} · ${t('按峰价')} ${report.peak.peak} 条 · ${t('单档价')} ${single} 条 · ${t('判断不了')} ${und.length} 条`,
        ),
      )
      const gaps = report.priceGaps || []
      if (gaps.length) {
        rows.push(
          row(
            '缺基准价',
            `${gaps.length} 个模型在基准价里还没有价（${gaps
              .slice(0, 3)
              .map((x) => esc(x.model))
              .join('、')}${gaps.length > 3 ? ' 等' : ''}），这几条算不出折算价，先去「基准价」页补一档价`,
          ),
        )
      }
      // 判不了的单独做成一张「待补价」卡：一次看清哪站哪组缺什么，并给直达入口。
      // 行内小按钮太隐蔽（用户明确否掉了），这里才是一次性补完的地方。
      if (und.length) {
        rows.push(`<div class="pending-basis">
          <div class="pending-head">${t('待补价')} ${und.length} 条 <span class="pending-sub">${t('官方这个模型有两档价，但站点标价对不上任何一档')}</span></div>
          <ul class="pending-list">${und
            .map((x) => {
              const need =
                x.needs === 'site-base'
                  ? t('站点没给原价')
                  : t('站点标价和官方两档都对不上')
              return `<li><b>${esc(x.group || x.model)}</b> · ${esc(x.model)}<span class="pending-need">${esc(need)}</span></li>`
            })
            .join('')}</ul>
          <div class="pending-actions">
            <button class="ghost tiny" data-act="pending-benchmark" data-model="${esc(und[0].model || '')}">${t('补基准价 / 谷价')}</button>
            <button class="ghost tiny" data-act="pending-offer" data-provider="${esc(p.id)}">${t('打开分组与价格')}</button>
          </div>
        </div>`)
      }
      // 读价可疑：这些不是「价格变了」，而是「这个数字可能不是站点真正扣的钱」。
      // 单独一节，理由写清楚，给一个直达手填的入口——别让用户拿错价去比价。
      const suspects = report.priceSuspect || []
      if (suspects.length) {
        rows.push(`<div class="pending-basis">
          <div class="pending-head">${t('读价可疑')} ${suspects.length} 条 <span class="pending-sub">${t('这些数字可能不是站点真正扣的钱，核对后可在价目表里手填')}</span></div>
          <ul class="pending-list">${suspects
            .map(
              (x) =>
                `<li><b>${esc(x.model)}</b>${x.group ? ` · ${esc(x.group)}` : ''}${
                  x.inPrice === null ? '' : ` · ${t('当前')} ¥${esc(x.inPrice)}`
                }<span class="pending-need"${x.severity === 'bad' ? ' style="color:var(--danger,#e5484d)"' : ''}>${esc(x.reason)}</span></li>`,
            )
            .join('')}</ul>
          <div class="pending-actions">
            <button class="ghost tiny" data-act="pending-offer" data-provider="${esc(p.id)}">${t('打开分组与价格 · 手填')}</button>
          </div>
        </div>`)
      }
      // 价格体检：站点价已经写进去了，这里只报「和基准价差多少」。
      // 差值在 ±3% 以内视为一致，不打扰；不一致才列出来，用户一眼能判断是不是站点调价了。
      const diffs = report.priceDiffs || []
      if (diffs.length) {
        rows.push(`<div class="pending-basis">
          <div class="pending-head">${t('与基准价不一致')} ${diffs.length} 条 <span class="pending-sub">${t('站点价已按价目表写入，这里只提示差额')}</span></div>
          <ul class="pending-list">${diffs
            .map((x) => {
              const sign = x.diffPct > 0 ? '+' : ''
              return `<li><b>${esc(x.model)}</b> ${t('站内')} ¥${esc(x.siteIn)}/${esc(x.siteOut)} · ${t('基准')} ¥${esc(x.benchIn)}/${esc(x.benchOut)}${
                x.offPeakRef ? t('（谷价档）') : ''
              }<span class="pending-need">${sign}${esc(x.diffPct)}%</span></li>`
            })
            .join('')}</ul>
          <div class="pending-actions">
            <button class="ghost tiny" data-act="pending-offer" data-provider="${esc(p.id)}">${t('打开分组与价格核对')}</button>
          </div>
        </div>`)
      }
    }
    if (report.balance) {
      rows.push(
        row(
          '余额',
          report.balance.ok
            ? `${report.balance.remaining} ${esc(report.balance.currency || '')}${report.balance.via ? `（${esc(report.balance.via)}）` : ''}`
            : `<span style="color:var(--muted)">读不到：${esc(report.balance.reason || '')}</span>`,
        ),
      )
    }
    // 分组跟着站点改名一起更新：改成功和没认领都要说，否则「我买的是哪一档」永远是谜
    const renamed = report.keys?.groupRenamed || []
    const unresolved = report.keys?.groupUnresolved || []
    if (renamed.length || unresolved.length) {
      const parts = []
      if (renamed.length) {
        parts.push(
          renamed
            .map((x) => `${esc(x.label || x.credentialId || '')}：「${esc(x.from || '空')}」→「${esc(x.to)}」`)
            .join('、'),
        )
      }
      if (unresolved.length) {
        parts.push(
          `<span style="color:var(--warn)">没认领：${unresolved
            .map((x) => esc(x.label || x.credentialId || ''))
            .join('、')}（站点没给这把 Key 的分组，或倍率撞车）</span>`,
        )
      }
      if (parts.length) rows.push(row('分组', parts.join('；')))
    }
    // 标价币种：广场只给数字、不给单位，这一行说明「这次是凭什么判的」。
    // 判错不是小钱——同一条 ¥1 被当成 $1，整站就差 6.7 倍
    if (report.currency) {
      const cur = report.currency
      const errs = [cur.medianError?.CNY, cur.medianError?.USD].filter((v) => Number.isFinite(v))
      const bestErr = errs.length ? `${(Math.min(...errs) * 100).toFixed(1)}%` : '—'
      const by = cur.decidedBy || cur.source || ''
      // 用「生效值」而不是统计旁证倾向值：退化证据下两者会不一致（INAI 旁证判 USD、实际 CNY）
      const eff = cur.effective || cur.applied || cur.currency
      const BY_LABEL = {
        quota: '按充值比例判的',
        'rate-fit': '按「成交价 ÷ 基准价 = 站点倍率」反推的',
        declared: '站点自己在设置里声明的',
        page: '按价格页上的货币符号',
        official: '按官方价比例（旁证）',
        manual: '你手动设置的',
        custom: '你手动设置的',
        kept: '沿用原值',
      }
      let text
      if (!eff) {
        text = `<span style="color:var(--warn)">没判出来</span>${cur.decisionReason || cur.reason ? `（${esc(cur.decisionReason || cur.reason)}）` : ''}`
      } else if (by === 'quota') {
        // decisionReason 本身就以「充值比例 …」开头，别再拼一次
        const reason = String(cur.decisionReason || '页面数字即人民币')
        text = `<b>${esc(eff)}</b> <span class="pending-sub">${
          reason.startsWith(t('充值比例')) ? esc(reason) : `${t('充值比例')} ${esc(cur.unitPrice ?? cur.quotaRate ?? '—')}：${esc(reason)}`
        }</span>`
      } else if (BY_LABEL[by]) {
        text = `<b>${esc(eff)}</b> <span class="pending-sub">${t(BY_LABEL[by])}${
          cur.samples ? t(' · {n} 个模型 · 中位误差 {err}', { n: cur.samples, err: bestErr }) : ''
        }</span>`
      } else {
        text = `<b>${esc(eff)}</b> <span class="pending-sub">${t('{cny} 票 ¥ / {usd} 票 $ · 中位误差 {err}', {
          cny: cur.votes?.CNY ?? 0,
          usd: cur.votes?.USD ?? 0,
          err: bestErr,
        })}</span>`
      }
      if (cur.applied && cur.previous && cur.applied !== cur.previous) {
        text += ` <span class="pending-sub">${t('本次由')} ${esc(cur.previous)} ${t('改为')} ${esc(cur.applied)}${t('，价格已按新币种重算')}</span>`
      }
      if (Number.isFinite(cur.drift) && cur.drift > 0.3) {
        text += ` <span style="color:var(--warn)">复核偏差 ${(cur.drift * 100).toFixed(0)}%（站点可能改了标价方式）</span>`
      }
      rows.push(row('标价币种', text))
    }
    // 手填价压着站点价时同步是「改了但看不出」：显式列出来，并给一个直达按钮
    const stale = report.changes?.manualStale || []
    if (stale.length) {
      rows.push(`<div class="pending-basis">
        <div class="pending-head">${t('手填价与站点价不符')} ${stale.length} 条 <span class="pending-sub">${t('站点价已经落库，但界面显示的是你手填的那个数')}</span></div>
        <ul class="pending-list">${stale
          .map(
            (x) =>
              `<li><b>${esc(x.model)}</b> ${t('手填')} ¥${esc(x.manualIn)}/${esc(x.manualOut)} · ${t('站点')} ${stalePriceText(x)}</li>`,
          )
          .join('')}</ul>
        <div class="pending-actions">
          <button class="ghost tiny" data-act="pending-offer" data-provider="${esc(p.id)}">${t('打开分组与价格，点「清除手填」')}</button>
        </div>
      </div>`)
    }
    if (report.notes.length) rows.push(row('提示', report.notes.map((n) => esc(n)).join('；')))
    if (report.errors.length) {
      rows.push(
        row('没读到的', `<span style="color:var(--warn)">${report.errors.map((e) => esc(withProxyHint(e))).join('；')}</span>`),
      )
    }
    rows.push(row('用时', `${(report.elapsedMs / 1000).toFixed(1)} 秒`))
  } else {
    if (p.siteName || p.siteVersion) {
      rows.push(row('站点', `${esc(p.siteName || '未命名')}${p.siteVersion ? ` · v${esc(String(p.siteVersion))}` : ''}`))
    }
    if (p.siteGroups?.length) {
      rows.push(row('分组', `站点公布 ${p.siteGroups.length} 个${p.priceSource ? ` · 来源 ${esc(p.priceSource)}` : ''}`))
    }
    rows.push(
      row(
        '上次同步',
        p.lastFullSyncAt ? esc(fmtDateTime(p.lastFullSyncAt)) : '<span style="color:var(--muted)">还没跑过完整同步</span>',
      ),
    )
    // 上次同步留下的结论：刷新页面之后 report 没了，但「改了什么名、哪些手填价压着站点价」还得看得见
    const last = p.lastSyncSummary
    if (last) {
      if (last.currency?.effective) {
        const c = last.currency
        const label =
          c.decidedBy === 'quota'
            ? String(c.decisionReason || '页面数字即人民币').startsWith(t('充值比例'))
              ? esc(c.decisionReason)
              : `${t('充值比例')} ${esc(c.unitPrice ?? '—')}：${esc(c.decisionReason || '页面数字即人民币')}`
            : c.decidedBy === 'declared'
              ? t('站点自己在设置里声明的')
              : c.decidedBy === 'page'
                ? t('按价格页上的货币符号')
                : t('沿用原值')
        rows.push(row('标价币种', `<b>${esc(c.effective)}</b> <span class="pending-sub">${label}</span>`))
      }
      if (last.groupRenamed?.length) {
        rows.push(
          row(
            '改过的分组',
            last.groupRenamed
              .map((x) => `${esc(x.label || '')}：「${esc(x.from || '空')}」→「${esc(x.to)}」`)
              .join('、'),
          ),
        )
      }
      if (last.groupUnresolved?.length) {
        rows.push(
          row(
            '没认领的分组',
            `<span style="color:var(--warn)">${last.groupUnresolved
              .map((x) => esc(x.label || ''))
              .join('、')}（站点没给这把 Key 的分组，或倍率撞车）</span>`,
          ),
        )
      }
      if (last.mergedDuplicates) {
        rows.push(row('合并重复行', `${last.mergedDuplicates} 条（分组改名后旧行与新行撞键，保留有价的那条）`))
      }
      if (last.manualStale?.length) {
        rows.push(`<div class="pending-basis">
          <div class="pending-head">${t('手填价与站点价不符')} ${last.manualStale.length} 条 <span class="pending-sub">${t('站点价已经落库，但界面显示的是你手填的那个数')}</span></div>
          <ul class="pending-list">${last.manualStale
            .map(
              (x) =>
                `<li><b>${esc(x.model)}</b> ${t('手填')} ¥${esc(x.manualIn)}/${esc(x.manualOut)} · ${t('站点')} ${stalePriceText(x)}</li>`,
            )
            .join('')}</ul>
          <div class="pending-actions">
            <button class="ghost tiny" data-act="pending-offer" data-provider="${esc(p.id)}">${t('打开分组与价格，点「清除手填」')}</button>
          </div>
        </div>`)
      }
      if (last.priceSuspect?.length) {
        rows.push(`<div class="pending-basis">
          <div class="pending-head">${t('读价可疑')} ${last.priceSuspect.length} 条 <span class="pending-sub">${t('这些数字可能不是站点真正扣的钱，核对后可在价目表里手填')}</span></div>
          <ul class="pending-list">${last.priceSuspect
            .map(
              (x) =>
                `<li><b>${esc(x.model)}</b>${x.group ? ` · ${esc(x.group)}` : ''}<span class="pending-need">${esc(x.reason)}</span></li>`,
            )
            .join('')}</ul>
          <div class="pending-actions">
            <button class="ghost tiny" data-act="pending-offer" data-provider="${esc(p.id)}">${t('打开分组与价格 · 手填')}</button>
          </div>
        </div>`)
      }
    }
  }

  return `<div class="keylist" style="border-top:1px solid var(--border);padding-top:10px">
    <div class="keyrow" style="border:none;padding-bottom:2px">
      <span style="color:var(--muted);font-size:12px">${t('同步详情')}</span>
      <span class="grow"></span>
      <button class="ghost tiny" data-act="prov-sync-all">${icon('refresh')}${t('再同步一次')}</button>
    </div>
    ${rows.join('')}
    ${report && report.peak && report.peak.checked
      ? `<div class="hint" style="margin:6px 0 0">${t('按站点原价和基准价的峰/谷两档价对比识别：命中谷价 → 该站按谷价挂，真实倍率 = 站点倍率 × 2；命中峰价 → 站点按峰价卖，直接乘倍率；都没有 → 判断不了，只按标价算。')}</div>`
      : ''}
    <div class="hint" style="margin:6px 0 0">
      ${t('一键同步会读站点的自述信息、价目表与后台令牌列表，补录还没导入的 Key，同步模型并按分组落价，最后读余额。每一步独立容错，没读到的会列在上面。')}
    </div>
  </div>`
}

function renderUsageCheck(providerId) {
  const check = usageCheckResults[providerId]
  if (!check) return ''
  const est = check.estimate || {}
  const verify = check.verify || {}
  const site = verify.site || null
  const samples = verify.samples || []
  const suspicious = samples.filter((x) => x.suspicious)

  // 站点上报的 prompt_tokens 含缓存命中部分，直接和「按请求体数的全文」比会虚高
  // （实测同一批请求缓存占 99% 时会显示 +100%，其实是站点按缓存价少收了）。
  // 真正可比的是「上报 − 缓存」。短请求（<800 token）的启发式误差按比例放大后毫无意义，
  // 一律不判定，和 core/quality-signals.js 的 BILLING_MIN_TOKENS 同口径。
  const MIN_COMPARE_TOKENS = 800
  const netOf = (x) => {
    if (typeof x.reported !== 'number') return null
    const cached = typeof x.reportedCached === 'number' ? x.reportedCached : 0
    return Math.max(0, x.reported - cached)
  }
  const pct = (reported, local) => {
    if (!local || reported === null) return ''
    // 短请求的字符启发式误差极大（"hi" 估 1、实际计费 5~8），百分比在小分母上
    // 会被放大成 +200% 这种无意义的值，直接不显示数值
    if (local < MIN_COMPARE_TOKENS) return '样本太小'
    const diff = (reported / local - 1) * 100
    return `${diff > 0 ? '+' : ''}${diff.toFixed(0)}%`
  }
  const toneOf = (reported, local) => {
    if (!local || reported === null) return ''
    if (local < MIN_COMPARE_TOKENS) return '' // 短请求不判定
    const ratio = reported / local
    return ratio > 2 ? 'danger' : ratio > 1.5 ? 'warn' : ''
  }

  const comparable = samples.filter((x) => typeof x.local === 'number' && x.local > 0)
  const sampleRows = comparable.slice(0, 8).map((x) => {
    const net = netOf(x)
    const cached = typeof x.reportedCached === 'number' ? x.reportedCached : 0
    return `
    <tr>
      <td class="mono" style="font-size:11px">${fmtDateTime(x.at)}</td>
      <td class="mono" style="font-size:11px">${esc(x.modelKey || '—')}</td>
      <td class="num">${x.local === null ? '—' : formatTokens(x.local)}</td>
      <td class="num">${x.reported === null ? '—' : formatTokens(x.reported)}</td>
      <td class="num" style="color:var(--faint)">${cached ? formatTokens(cached) : '—'}</td>
      <td class="num ${toneOf(net, x.local)}">${pct(net, x.local) || '—'}</td>
    </tr>`
  }).join('')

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
        ${site ? `<div style="color:var(--muted)">站点全站账单：<b>${site.actualCost === null ? '—' : priceText(site.actualCost * rateCny())}</b>
          <span style="color:var(--faint)">（${site.requests ?? '—'} 次请求）</span></div>` : ''}
      </div>
      ${site ? `<div class="hint" style="margin:2px 0 6px;line-height:1.7">
        两个数不是一回事，不该相等：上面只算<b>经过网关的业务请求</b>，且单价用本地存的、token 靠上游上报
        （上游不返回 usage 时只能记 0）；下面含<b>探针自检</b>（每个模型每次 5 个请求，真实扣费）和其他未经网关的调用，
        且每个数字都是站点自己算的。对账请看下面的单价与样本，不要拿两个总额相减。
      </div>` : ''}
      ${comparable.length ? `
      <table class="mini-table" style="margin-top:6px">
        <thead><tr><th>时间</th><th>模型</th><th class="num">本地估算</th><th class="num">站点上报</th><th class="num">其中缓存</th><th class="num">差值</th></tr></thead>
        <tbody>${sampleRows}</tbody>
      </table>
      <div class="hint" style="margin:6px 0 0">
        本地估算 = 按请求体重新数的 token；站点上报 = 上游返回的 prompt_tokens（<b>含命中缓存的部分</b>）。
        「差值」比较的是 <b>上报 − 缓存</b> 与本地估算：缓存命中率高时这会是很大的负数，
        因为本地按全文数、而站点只对未命中的部分收全价——<b>负数才是正常</b>，
        明显为正才说明站点多算了输入。少于 800 token 的短请求不判定（启发式误差太大）。
      </div>` : '<div class="hint" style="padding:2px 0 6px">还没有样本：网关转发 20 次成功请求后会开始抽样。</div>'}
      <details style="margin-top:6px">
        <summary style="cursor:pointer;font-size:11px;color:var(--faint)">站点原始返回</summary>
        <pre class="raw-box">${esc(JSON.stringify(check.raw ?? null, null, 2))}</pre>
      </details>
    </div>`
}

/**
 * 概览图的悬停提示。
 *
 * 数据从卡片上的 data-chart-ctx 读——那是渲染时算好的同一份序列，
 * 保证 tooltip 和图上画的东西一致（尤其「全部」模式下的合计口径）。
 */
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
  const matched = query
    ? state.providers.filter(
        (p) => p.name.toLowerCase().includes(query) || String(p.baseUrl || '').toLowerCase().includes(query),
      )
    : state.providers
  const pageCount = Math.max(1, Math.ceil(matched.length / SITE_PAGE_SIZE))
  sitePage = Math.min(Math.max(1, sitePage), pageCount)
  const visibleProviders = matched.slice((sitePage - 1) * SITE_PAGE_SIZE, sitePage * SITE_PAGE_SIZE)

  const cards = visibleProviders.map((p) => {
    const keys = state.credentials.filter((c) => c.providerId === p.id)
    // 全局名次（不按当前分页/搜索算），上下移动就是和相邻名次换位
    const rank = (state.providers || []).findIndex((item) => item.id === p.id) + 1
    const total = (state.providers || []).length
    const offers = state.offers.filter((o) => o.providerId === p.id)
    const priced = offers.filter((o) => o.inPrice !== null || o.outPrice !== null || o.ratio !== null)
    // 余额是站点级的：一个后台账号一套，跟下面挂几个 Key 无关
    const hasQuota = typeof p.quotaRemaining === 'number'
    const quota = hasQuota
      ? p.currency === 'USD'
        ? p.quotaRemaining * rateCny()
        : p.quotaRemaining
      : 0

    // 中转站的倍率按「分组」定，不是按模型——所以按分组给一个批量入口。
    // 倍率归并结果（统一/混合/站点值）算一次，分组胶囊与「分组倍率」弹窗共用，两边口径一致
    // 分组胶囊默认只露 6 个：分组多的站（实测 9 个以上）会把卡片撑到翻屏，
    // 「还有 N 个」点开/收起。按站记住展开状态，刷新后保持
    const expanded = expandedGroups.has(p.id)
    // 分组只认 Key（credential.group）：站点卡上要显示的是「你买的哪个分组」，
    // 不是「行上落价时记的快照」——两者的区别正是之前「未指定也算一个分组」的来源。
    const keyGroups = [...new Set(keys.map((k) => (k.group || '').trim()).filter(Boolean))]
    // 行上的分组（落价快照）仍要统计：倍率面板按它分组，才能一行一行改倍率
    const groupNames = [...new Set(offers.map((o) => o.group || ''))]
    const groupStats = new Map(groupNames.map((groupName) => {
      const groupOffers = offers.filter((o) => (o.group || '') === groupName)
      const ratioValues = new Set(groupOffers.map((o) => (o.ratio === null || o.ratio === undefined ? '' : String(o.ratio))))
      const siteRatios = new Set(
        groupOffers.map((o) => (o.siteRatio === null || o.siteRatio === undefined ? '' : String(o.siteRatio))),
      )
      return [groupName, {
        count: groupOffers.length,
        uniform: ratioValues.size === 1 ? [...ratioValues][0] : '',
        mixed: ratioValues.size > 1,
        siteRatio: siteRatios.size === 1 ? [...siteRatios][0] : '',
        custom: groupOffers.some((o) => o.ratioSource === 'custom'),
        chipClass: groupChipClass(groupOffers),
      }]
    }))
    // 胶囊上的倍率：行上的倍率是落价结果，最准；行还没落价（刚换过分组、或这把 Key
    // 还没识别过）就回落到「站点给这把 Key 配的倍率」和「站点公布的分组倍率」。
    // 只看 Key 名字对不上行名字就一个字都不显示，是上一版的 bug。
    // normName 必须先声明：下面的 sameGroupName 引用它，颠倒会踩 TDZ
    const normName = (v) => String(v ?? '').trim().replace(/\s+/g, ' ').toLowerCase()
    const sameGroupName = (a, b) => normName(a) === normName(b)
    const groupChipTag = (groupName) => {
      const rows = offers.filter((o) => sameGroupName(o.group, groupName))
      if (rows.length) {
        // 优先用「单价 ÷ 基准价」算出来的倍率：站点后台给 Key 配的那个数是另一回事
        // （站点改价后它不会跟着变），两处不一致时以算出来的为准。
        const effective = (o) => (Number.isFinite(o.ratioIn) && o.ratioIn > 0 ? o.ratioIn : o.ratio)
        // 未定价的行（ratio=null）不算「倍率不同」；只有真正有倍率的行之间不一致才叫混合
        const ratios = new Set(
          rows
            .map(effective)
            .filter((v) => Number.isFinite(v) && v > 0)
            .map((v) => String(Math.round(v * 1e4) / 1e4)),
        )
        if (ratios.size > 1) return `<span class="chip-note">${t('混合')}</span>`
        const only = ratios.size ? [...ratios][0] : ''
        // 手填价没有倍率；整档都是 0 价就是免费池，标「免费」比空白有用
        if (only === '') {
          if (rows.every((o) => Number(o.inPrice) === 0 && Number(o.outPrice) === 0)) {
            return `<span class="ratio-tone" title="${t('免费')}">×0</span>`
          }
          if (rows.some((o) => o.inPrice !== null && o.inPrice !== undefined)) {
            return `<span class="chip-note">${t('手填价')}</span>`
          }
          return `<span class="chip-note" title="${t('这个分组下的供给还没落价')}">${t('未落价')}</span>`
        }
        return `<span class="ratio-tone ${ratioToneClass(only)}" title="${t('单价 ÷ 基准价（这一档的实际折扣）')}">×${esc(only)}</span>`
      }
      const owner = keys.find((k) => sameGroupName(k.group, groupName) && typeof k.tokenRate === 'number')
      if (owner) {
        return `<span class="ratio-tone ${ratioToneClass(owner.tokenRate)}" title="${t('站点给这把 Key 配的倍率')}">×${esc(String(owner.tokenRate))}</span>`
      }
      const published = (p.siteGroups || []).find((g) => sameGroupName(g.name, groupName) && g.rate !== null && g.rate !== undefined)
      if (published) {
        return `<span class="ratio-tone ${ratioToneClass(published.rate)}" title="${t('站点公布的分组倍率（还没落到价格）')}">×${esc(String(published.rate))}</span>`
      }
      // 名字本身就是免费池、但还没同步到行：倍率就是 0，别标「未落价」
      if (/免费|free/i.test(String(groupName))) {
        return `<span class="ratio-tone" title="${t('免费')}">×0</span>`
      }
      // 既没行、也没有站点给的倍率：说清楚「还没落价」，别留白让人以为漏了
      return `<span class="chip-note" title="${t('这个分组下的供给还没落价')}">${t('未落价')}</span>`
    }
    // 分组倍率不再单独列一块：站点分组和单价都收进「分组与价格」面板了，
    // 那里按「站点倍率 vs 单价÷基准价」并排显示，比这里按落价快照分组更不容易认错档。

    const kindMeta = ID_PROVIDER_KIND[p.kind] || null
    const kindText = kindMeta?.label || ''
    // 这个站有多少模型落在免费池里（后端算好名字，这里只数）
    const freeNames = Array.isArray(p.freeModels) ? p.freeModels : []
    // 告警阈值设置里存的是美元；quota 已折成人民币，比较必须同口径——
    // 以前 USD 站拿「人民币余额」对「美元阈值」，实际阈值被放大了 7 倍。
    // 展示按全局显示币种走（priceSym/dispPrice）
    const fxRate = rateCny()
    const warnUsd = Number(state.settings.balanceWarnUsd ?? state.settings.balanceWarnCny) || 0
    const warnCny = warnUsd > 0 ? warnUsd * fxRate : 0
    const statusBadge = hasQuota
      ? balanceBadge(quota, warnCny)
      : '<span class="badge">余额未录入</span>'

    return `
      <div class="card prov-card${p.paused ? ' is-paused' : ''}" data-provider="${esc(p.id)}" data-has-token="${p.hasAdminToken ? '1' : '0'}">
        <div class="prov-head">
          <div class="prov-id">
            ${loginLightDot(p)}
            <b>${esc(p.name)}</b>
            ${siteLinkOf(p) ? `<a class="icon-btn prov-open" href="${esc(siteLinkOf(p))}" target="_blank" rel="noreferrer" title="${t('打开站点后台')}">${icon('external')}</a>` : ''}
            ${kindText ? `<span class="badge ${kindMeta.cls}" title="${esc(p.kindSource === 'manual' ? t('系别由用户手动设置') : t('系别由添加站点/登录时自动探测得出'))}">${esc(kindText)}</span>` : ''}
            ${
              freeNames.length
                ? `<span class="badge prov-free" title="${esc(t('免费模型：{list}', { list: freeNames.join('、') }))}">${icon('gift')}${t('免费 {n}', { n: freeNames.length })}</span>`
                : ''
            }
            ${p.paused ? `<span class="badge warn">${t('已暂停')}</span>` : ''}
          </div>
          <div class="prov-head-right">
            <span class="hint">${p.quotaUpdatedAt ? agoText(p.quotaUpdatedAt) : '还没同步过'}</span>
            <span class="prov-pri" draggable="true" data-provider="${esc(p.id)}" title="${t('拖动这张卡片调整顺序')}">
              <span class="prov-pri-no">${rank}</span>
              <span class="prov-pri-grip">${icon('grip')}</span>
            </span>
            <button class="icon-btn prov-edit" data-act="prov-panel" data-panel="settings" title="${t('编辑站点信息：名称、网站地址、API 端点、备注')}">${icon('edit')}</button>
            <button class="icon-btn prov-pause" data-act="prov-toggle-pause" data-provider="${esc(p.id)}" title="${p.paused ? t('恢复这个站点') : t('暂停这个站点：不进比价、决策、探针和同步')}">${p.paused ? icon('play') : icon('pause')}</button>
            <button class="icon-btn prov-del-icon" data-act="del-provider" title="${t('删除站点')}">${icon('trash')}</button>
          </div>
        </div>

        <div class="prov-tiles">
          <div data-provider="${esc(p.id)}">
            <span class="k">余额</span>
            <b>${hasQuota ? `${priceSym()}${money(dispAmount(p.quotaRemaining, p.currency))}` : '—'}</b>
          </div>
          <div title="${esc(t('有明确单价，或可按基准价 × 倍率算价的模型数'))}">
            <span class="k">已定价</span>
            <b>${priced.length} <span class="of">/ ${offers.length}</span></b>
          </div>
          <div>
            <span class="k">Key</span>
            <b>${keys.length} <span class="of">${t('把')}</span></b>
          </div>
        </div>

        <div class="prov-tiles prov-tiles--3">
          <div>
            <span class="k">阈值 · 状态</span>
            ${warnUsd > 0 ? `<b>${priceSym()}${money(dispPrice(warnCny))}</b>` : ''}
            <span>${statusBadge}</span>
          </div>
          <div title="${esc(t('站点充值汇率：充 1 元到账多少站点额度。1:1 充值的站填 1；充 ¥100 到账 $120 填 0.83。留空 = 按市场汇率折算。「实际消费」用它把站点账单换算成人民币。'))}">
            <span class="k">${t('充值汇率')}</span>
            <b><input class="unit-price" type="number" step="0.0001" min="0" placeholder="${p.currency === 'CNY' ? '1' : money(rateCny())}"
              value="${p.unitPrice ?? ''}" data-act="unit-price" /></b>
          </div>
          <div>${renewalTile(p)}</div>
        </div>

        <div class="prov-groups">
          <span class="k">${keyGroups.length ? `${keyGroups.length} 个分组` : '未分组'}</span>
          <span class="prov-group-chips">
            ${(expanded ? keyGroups : keyGroups.slice(0, 6)).map((g) => {
              // 长分组名（站点真能起 40 字的）在胶囊里截断，悬停看全名
              return `<span class="group-chip ${groupChipOf(p.id, g)}" title="${esc(g)}"><span class="chip-name group-name">${esc(g)}</span>${groupChipTag(g)}</span>`
            }).join('')}
            ${keyGroups.length > 6
              ? `<button class="group-chip group-more" data-act="group-toggle" data-provider="${esc(p.id)}">${expanded ? t('收起') : t('还有 {n} 个', { n: keyGroups.length - 6 })}</button>`
              : ''}
          </span>
        </div>

        <div class="prov-actions">
          <button data-act="open-login" title="登录站点账号 / 导入令牌">${icon('key')}登录</button>
          <button data-act="prov-sync-all" title="读取站点信息与价目表、补录后台还没导入的 Key、同步模型、按分组落价、读余额——一次跑完">${icon('refresh')}完整同步</button>
          <button data-act="prov-panel" data-panel="sync">${icon('layers')}同步详情</button>
          <button data-act="prov-panel" data-panel="keys">${icon('key')}密钥</button>
          <button data-act="prov-panel" data-panel="groups" title="站点分组 + 每个模型的单价：点分组名就切过去，价格和倍率立刻重算；倍率是「单价 ÷ 基准价」算出来的，不读站点填的">${icon('columns')}分组与价格</button>
          <button data-act="usage-check" title="用管理令牌拉站方用量，和我们的估算对比">${icon('receipt')}用量核对</button>
          <button data-act="export">${icon('download')}导出配置</button>
        </div>

        <div class="prov-detail" hidden>
        <div data-pane="keys">
        <div class="keylist">
          <form class="keyrow" data-form="provider-endpoint-inline" style="border-bottom:1px solid var(--border);padding-bottom:8px;margin-bottom:2px;gap:8px">
            <span style="color:var(--muted);font-size:12px;min-width:64px">${t('API 端点')}</span>
            <input name="baseUrl" value="${esc(p.baseUrl || '')}" placeholder="https://api.example.com/v1"
              style="flex:1;min-width:220px" title="${t('程序真正请求的地址，整站共用一份；没写 /v1 会自动补')}" />
            <button type="submit" class="ghost tiny">${t('保存')}</button>
          </form>
          <div class="hint" style="margin:0 0 6px">
            ${t('整站填一次即可，所有 Key 共用。')}
          </div>
          ${keys.length === 0 ? '<div class="hint">还没有 Key，加一个才能拉模型。</div>' : keys.map((k) => {
            const keyOffers = offers.filter((o) => o.credentialId === k.id)
            return `
            <div class="keyrow" data-credential="${esc(k.id)}">
              <span>${esc(k.label)}${k.tokenName && k.tokenName !== k.label ? ` <span class="tail" title="${t('后台令牌列表里的名字')}">${esc(k.tokenName)}</span>` : ''}</span>
              <span class="tail">sk-••••${esc(k.tail || '????')}</span>
              ${typeof k.derivedRate === 'number'
          ? `<span class="badge" title="${t('单价 ÷ 基准价：这把 Key 名下供给的实际折扣')}">×${Math.round(k.derivedRate * 1e4) / 1e4}</span>${
              typeof k.tokenRate === 'number' && Math.abs(k.tokenRate - k.derivedRate) / Math.max(k.derivedRate, 1e-9) > 0.05
                ? `<span class="badge warn" title="${t('站点后台给这把 Key 配的是 ×{r}，与单价算出来的不一样（站点改过价或改过档）', { r: k.tokenRate })}">站点 ×${k.tokenRate}</span>`
                : ''
            }`
          : typeof k.tokenRate === 'number'
            ? `<span class="badge" title="${t('站点后台给这把 Key 配的倍率（这把 Key 还没有落价的供给，算不出实际折扣）')}">×${k.tokenRate}</span>`
            : ''}
              <button class="ghost tiny group-chip ${groupChipOf(p.id, k.group)}" data-act="open-group-picker" title="${k.group ? '这把 Key 属于这个分组，点这里换' : '还没选分组，点这里选（会顺便把倍率填好）'}">
                ${k.group ? `分组 · ${groupNameHtml(k.group)}` : '选分组'}
              </button>
              <span class="tail">${keyOffers.length} 个模型</span>
              <span class="grow"></span>
              <button class="ghost danger" data-act="del-key">删除</button>
            </div>`
          }).join('')}
          <form class="inline-form" data-form="add-key">
            <input name="label" placeholder="标签" />
            <input name="secret" placeholder="sk-... 粘贴完整 Key" autocomplete="off" required />
            <input name="group" placeholder="分组（可选）" style="width:118px" title="这把 Key 属于站点的哪个分组，同步模型时会自动带上" />
            <button type="submit">添加 Key</button>
          </form>
          ${
            p.hasAdminToken
              ? ''
              : `<div class="hint" style="margin-top:2px">
            ${t('还没有站点登录态：余额、公告、分组识别都用不了。点上面的「账号登录」，之后自动续期。')}
          </div>`
          }
        </div>
        </div>
        <div data-pane="groups" class="keylist" style="border-top:1px solid var(--border);padding-top:10px">
          <div data-group-picker>${renderSiteGroupList(p)}</div>
          <div data-group-prices>${renderPriceList(p)}</div>
        </div>
        <div data-pane="usage">${renderUsageCheck(p.id)}</div>
        <div data-pane="sync">${renderSyncReport(p)}</div>
        <div data-pane="settings">
          <form class="keylist" data-form="provider-endpoints" style="border-top:1px solid var(--border);padding-top:10px">
            <div class="keyrow" style="border:none;padding-bottom:2px">
              <span style="color:var(--muted);font-size:12px">${t('站点信息')}</span>
              <span class="grow"></span>
            </div>
            <label class="keyrow" style="border:none;gap:8px">
              <span style="min-width:76px">${t('名称')}</span>
              <input name="name" value="${esc(p.name || '')}" placeholder="${t('例如：XX 中转站')}"
                style="flex:1" required />
            </label>
            <label class="keyrow" style="border:none;gap:8px">
              <span style="min-width:76px">${t('网站地址')}</span>
              <input name="siteUrl" value="${esc(p.siteUrl || '')}" placeholder="https://example.com"
                style="flex:1" title="${t('只用于卡片上的「打开站点」按钮，填后台网址即可')}" />
            </label>
            <label class="keyrow" style="border:none;gap:8px">
              <span style="min-width:76px">${t('API 端点')}</span>
              <input name="baseUrl" value="${esc(p.baseUrl || '')}" placeholder="https://api.example.com/v1"
                style="flex:1" title="${t('程序真正请求的地址，一般形如 https://站点域名/v1')}" />
            </label>
            <label class="keyrow" style="border:none;gap:8px">
              <span style="min-width:76px">${t('报价币种')}</span>
              <select name="priceCurrency" style="width:110px"
                title="${t('这个站的价目表用什么钱标价。默认「自动」：按「供给价格 ÷ 倍率 = 基准价」的关系反推，反推不出来就不改。只有在自动判错时才需要手选')}">
                <option value="" ${p.priceCurrencyDeclared ? '' : 'selected'}>${t('自动判定')}</option>
                <option value="USD" ${p.priceCurrencyDeclared === 'USD' ? 'selected' : ''}>USD $</option>
                <option value="CNY" ${p.priceCurrencyDeclared === 'CNY' ? 'selected' : ''}>CNY ¥</option>
              </select>
              ${p.priceCurrencySource === 'auto' && p.priceCurrency
                ? `<span class="hint" style="margin:0">${t('已判定')} ${p.priceCurrency === 'CNY' ? 'CNY ¥' : 'USD $'}</span>`
                : ''}
              <span class="grow"></span>
            </label>
            <label class="keyrow" style="border:none;gap:8px">
              <span style="min-width:76px">${t('备注')}</span>
              <input name="note" value="${esc(p.note || '')}" placeholder="${t('可选')}" style="flex:1" />
            </label>
            <div class="keyrow" style="border:none;padding-top:4px">
              <span class="hint" style="margin:0">
                ${t('网站地址是卡片上「打开站点」跳的页面；API 端点是程序请求的地址。')}
              </span>
              <span class="grow"></span>
              <button type="submit" class="primary tiny">${t('保存')}</button>
            </div>
          </form>
        </div>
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
    </span>`

  // 头部两行：标题 + 说明 / 右侧「配置卡 + 按钮组」；第二行搜索框 + 分页
  const header = state.providers.length > 0
    ? `<div class="sites-head">
        <div class="sites-title-block">
          <h3>站点余额与分组</h3>
          <span class="hint">分组倍率来自站点公布的可用渠道</span>
        </div>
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
    ${addForm}`
}

/** 同步设置面板与「立即同步 / 新增站点」按钮：renderMonitor 与 refreshSiteCards
 *  共用——此前 refreshSiteCards（搜索/翻页局部重绘）不带这两块，搜索一敲字面板就消失 */
function syncPanelHtml(data = monitorData || {}) {
  return `
    <div class="sync-panel">
      <input type="number" min="0" step="5" id="monitor-interval" placeholder="同步间隔（分钟）" title="同步间隔（分钟），0 = 关闭" value="${data.settings?.monitorIntervalMinutes ?? 30}" />
      <input type="number" min="0" step="0.5" id="monitor-warn" placeholder="告警阈值（$）" title="余额告警阈值（美元），0 = 不告警" value="${data.settings?.balanceWarnUsd ?? 1.5}" />
      <input type="number" min="0" step="0.01" id="monitor-unit-price" placeholder="默认充值汇率" title="默认充值汇率（所有站口径一致时只填一次）：充 1 元到账 1 美元填 1；充 ¥100 到账 $120 填 0.83。留空 = 按市场汇率" value="${state?.settings?.defaultUnitPrice ?? ''}" />
      <input type="text" id="monitor-proxy" placeholder="代理（留空=自动）" title="出站代理：如 http://127.0.0.1:7890；留空 = 自动（环境变量 → 系统代理 → 直连），direct = 强制直连，system = 只跟随系统代理" value="${esc(state?.settings?.proxyUrl ?? '')}" />
      <button class="primary" data-act="monitor-save-settings">保存</button>
    </div>`
}

function syncActionsHtml() {
  return `
    <button data-act="monitor-collect">${icon('refresh')}${t('立即同步')}</button>
    <button class="primary" data-act="add-provider">${icon('plus')}${t('新增站点')}</button>`
}

/** 只重画监控页里的站点卡（搜索、翻页时用，不重新拉数据） */
function refreshSiteCards() {
  const host = $('#monitor-sites-host')
  if (!host) return
  host.innerHTML = providersHtml({ withForm: false, panel: syncPanelHtml(), actions: syncActionsHtml() })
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
      const urlInput = form.elements.baseUrl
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
      // 站名、版本、公开的分组倍率不用令牌就能读：建完站顺手拿回来，
      // 用户下一步填 Key 时站点卡上已经有站名和系别了
      const created = state.providers.find((p) => p.name === String(data.name || '').trim())
      if (created) await runFullSync(created.id, { open: false })
    } catch (error) {
      toast(error.message, true)
    }
  })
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
  if (p?.tokenPolicy === 'access-token') {
    return {
      tone: 'ok',
      title: '访问令牌（无需续期）',
      why: '使用站点个人访问令牌调用管理接口，不需要登录和续期。',
      now: '不用操作；令牌过期或失效时重新粘贴一次即可。',
      before: '访问令牌不自动续期；建议在站点里设置较长的有效期。',
      fail: '令牌失效后到站点重新生成/查看访问令牌，粘到「登录」弹窗里即可。',
      primary: { act: 'open-login', label: '更换访问令牌' },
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
        title: '自动刷新续期（重登需验证码）',
        why: '刷新令牌有效期间，到期前会自动用刷新令牌续期，不需要验证码，也不用你操作。只有刷新令牌本身失效或被站点拒绝时，重新登录才需要人工过一次验证码。',
        now: '不用操作，到期前会自动刷新续上。',
        before: '到期前会自动用刷新令牌续期，每次都会把有效期往后延。',
        fail: '刷新令牌失效后，点「登录并续期」过一次验证码即可恢复自动刷新续期。',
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
  const isAccessToken = provider.tokenPolicy === 'access-token'
  const left = expiry.when ? timeLeftText(provider.adminTokenExpiresAt) : ''
  const expiryText = isAccessToken
    ? '无需续期（以站点设置为准）'
    : expiry.when ? `${expiry.when}${left ? `（${left}）` : ''}` : expiry.label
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
      <div><span class="lt-k">刷新令牌</span><b>${esc(isAccessToken ? '—' : refreshTokenStateText(provider))}</b></div>
      <div><span class="lt-k">续期方式</span><b>${esc(isAccessToken ? '访问令牌' : renewMethodText(provider.tokenRenewMethod) || '—')}</b></div>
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
// 账号密码登录请求的超时：站点慢时别让按钮一直转圈
const LOGIN_REQUEST_TIMEOUT_MS = 45000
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
function finishLoginSuccess(providerId, expiresText, note = '') {
  renderKeepScroll()
  closeLoginModalOnSuccess()
  if (!$('#longterm-modal')?.hidden) openLongTermModal(providerId)
  toast(`${providerNameOf(providerId)} 登录成功，令牌已更新${expiresText || ''}${note || ''}`)
}

function startBrowserLoginPoll(providerId, baseline) {
  stopBrowserLoginPoll()
  const startedAt = Date.now()
  // 交人接管期间窗口还开着：保留「取消后台登录」入口，关窗/取消/超时后收起
  setLongRunCancelVisible('browser-login', true, providerId)
  const stop = () => {
    stopBrowserLoginPoll()
    setLongRunCancelVisible('browser-login', false)
  }
  // 弹窗关掉也继续盯到出结果：人关弹窗往往正是「验证做完了、去看别处」
  const balanceBaseline = providerBalanceSignature((state.providers || []).find((p) => p.id === providerId))
  const tick = async () => {
    browserLoginPollTimer = null
    if (Date.now() - startedAt >= BROWSER_LOGIN_POLL_MAX_MS) {
      setCaptureLoginStatus('10 分钟内没检测到验证完成，可再点一次「登录并续期」或「手动登录」', 'warn')
      stop()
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
        stop()
        return
      }
      if (bl.phase === 'failed' || bl.phase === 'timeout') {
        render()
        setCaptureLoginStatus(`没拿到新令牌：${bl.detail || bl.reason || bl.phase}，可再点一次「登录并续期」，或点「手动登录」自己完成`, 'bad')
        stop()
        return
      }
      if (bl.phase === 'cancelled') {
        render()
        const why = bl.detail
          || (bl.reason === 'browser-closed'
            ? '浏览器窗口或页面连接已断开，已停止等待；可点「手动登录」重试，或展开下方「粘贴令牌导入」'
            : '已取消等待，可以重新登录')
        setCaptureLoginStatus(why, 'warn')
        stop()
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
  return `${priceSym()}${money(dispAmount(p.quotaRemaining, p.currency || 'CNY'))}`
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
  // 手动登录例外：窗口本来就是给人自己操作的，不要求先有账号密码
  if (!options.manual && !typedCred && !beforeLogin?.hasLoginCred) {
    setCaptureLoginStatus('请先填账号密码：输入框里没有，库里也没有保存过；也可以点「手动登录」直接在窗口里登录。', 'warn')
    toast('请先填账号密码，或点「手动登录」', true)
    document.querySelector('#form-login input[name="user"]')?.focus()
    return
  }
  const originalLabel = button ? button.innerHTML : ''
  if (button) {
    button.disabled = true
    button.classList.add('is-busy')
    button.textContent = options.manual ? '正在打开手动登录窗口…' : '后台浏览器登录中…'
  }
  const run = beginLongRun('browser-login', providerId)
  let handoffActive = false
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
      options.manual
        ? '正在打开浏览器窗口，请在窗口里手动完成登录/验证…（后台会自动读回令牌）'
        : fallbackNote
          ? `账号密码直连没成功（${fallbackNote}），正在启动后台浏览器…（后台进行，随时可以点「取消后台登录」）`
          : '正在启动独立浏览器…（后台进行，随时可以点「取消后台登录」）',
      'warn',
    )
    let result = null
    let started = null
    try {
      // 异步启动：后端应该立刻回 { phase:'starting' }，不在请求上等浏览器起好
      started = await api('POST', `/api/providers/${providerId}/browser-login`, { ...(typedCred || {}), ...(options.manual ? { manual: true } : {}) }, null, { timeoutMs: BROWSER_LOGIN_START_TIMEOUT_MS })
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
      const reusedExisting = String((result && result.reason) || '') === 'already-logged-in'
      if (!tokenRejected) {
        finishLoginSuccess(
          providerId,
          expiresText,
          options.manual && reusedExisting ? '（浏览器里已有登录态，已直接复用；换账号请先点「清除浏览器配置」）' : '',
        )
      }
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
        ? `窗口已弹出（标题含「ManageAPI 站点验证」），请在这个窗口里完成验证/登录；完成后会自动读取令牌，最多 10 分钟。关掉窗口即停止等待，可重新登录${closedNote(now)}`
        : `后台浏览器没能自动完成登录，窗口已关闭；请检查账号密码后再试，或点「手动登录」自己在窗口里完成（也可以用下方「粘贴令牌导入」）${closedNote(now)}`
      setCaptureLoginStatus(line, 'warn')
      if (!inlineShown()) toast(keepOpen ? '窗口已弹出，请在这个窗口里完成验证' : '自动登录失败，可点「手动登录」或检查账号密码后重试', true)
      // 窗口留给人了：后端正在每 2 秒读令牌，前端必须自己发现它成功了
      if (keepOpen) {
        handoffActive = true
        startBrowserLoginPoll(providerId, browserLoginBaseline)
      }
    } else if (phase === 'needs-credentials') {
      // 只有「输入框与库里都没有」才会到这里：后端不会为此启动任何浏览器
      const line = '请先填账号密码：输入框里没有，库里也没有保存过；也可以点「手动登录」直接在窗口里登录。'
      setCaptureLoginStatus(line, 'warn')
      if (!inlineShown()) toast('请先填账号密码，或点「手动登录」', true)
      document.querySelector('#form-login input[name="user"]')?.focus()
    } else if (phase === 'cancelled') {
      // 用户点了取消 / 浏览器窗口或页面连接断开：后端已停止等待，令牌一个字节没改
      const closedByUser = String((result && result.reason) || '') === 'browser-closed'
      const line = String((result && result.detail) || '').trim()
        || (closedByUser
          ? '浏览器窗口或页面连接已断开，已停止等待；可点「手动登录」重试，或展开下方「粘贴令牌导入」'
          : '已取消（后台浏览器已关，令牌没有改动）')
      setCaptureLoginStatus(line, closedByUser ? 'warn' : '')
      if (!inlineShown()) toast(line, closedByUser)
    } else if (phase === 'timeout') {
      // 人工接管超时：窗口已被后端关掉，别再让用户干等
      setCaptureLoginStatus('10 分钟内没检测到验证完成，已关闭窗口，可再点一次「登录并续期」或「手动登录」。', 'bad')
      if (!inlineShown()) toast('10 分钟内没检测到验证完成，已关闭窗口，可再试一次', true)
    } else {
      const detail = (result && (result.error || result.reason)) || '后台浏览器登录失败'
      setCaptureLoginStatus(`自动登录失败：${detail}。可以点「手动登录」在窗口里自己完成，或展开下方「粘贴令牌导入」`, 'bad')
      if (!inlineShown()) toast(`自动登录失败：${detail}`, true)
    }
  } catch (error) {
    // 取消请求会让正在等的那次 POST 直接失败：这不算错误，如实说取消了
    if (run.cancelled) setCaptureLoginStatus('已取消（后台浏览器已关，令牌没有改动）', '')
    else setCaptureLoginStatus(error.message, 'bad')
  } finally {
    endLongRun('browser-login', run)
    // 交人接管时保留「取消后台登录」按钮，直到轮询结束（关窗/取消/成功/超时）
    if (handoffActive) setLongRunCancelVisible('browser-login', true, providerId)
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

function renderAccessTokenCheck(check) {
  const box = $('#access-token-check')
  if (!box) return
  if (!check) {
    box.hidden = true
    box.innerHTML = ''
    return
  }
  const item = (label, ok) =>
    `<span class="at-item">${ok === true ? '✓' : ok === false ? '✗' : '—'} ${esc(t(label))}</span>`
  box.hidden = false
  box.innerHTML =
    `<div class="at-head"><span class="badge ${check.ok ? 'ok' : 'warn'}">${esc(t(check.ok ? '权限校验通过' : '权限不完整'))}</span>` +
    item('个人资料', check.self) +
    item('令牌列表', check.tokenList) +
    item('查看完整密钥', check.reveal) +
    '</div>' +
    (check.message ? `<div class="at-msg">${esc(t(check.message))}</div>` : '')
  translateDom(box)
}

function openLoginModal(providerId) {
  const modal = $('#login-modal')
  if (!modal) return
  const provider = (state.providers || []).find((p) => p.id === providerId)
  const isNewApi = provider?.kind === 'new-api'
  $('#login-modal-title').textContent = `${provider?.name || '站点'} · 登录`
  modal.dataset.provider = providerId
  const stateLine = $('#login-current-state')
  if (stateLine) {
    const expiry = tokenExpiryInfo(provider)
    stateLine.textContent = isNewApi && provider?.tokenPolicy === 'access-token'
      ? '已保存站内访问令牌 · 无需登录和续期'
      : !provider?.hasAdminToken
        ? '还没登录 · 登录后系统会自动保存令牌并续期'
        : `已登录${expiry.when ? ` · 到期 ${expiry.when}` : ''} · 重新登录会更新令牌`
    stateLine.hidden = false
  }
  const renewResult = $('#token-renew-result')
  if (renewResult) {
    renewResult.hidden = true
    renewResult.textContent = ''
  }
  $('#token-site-link').href = siteLinkOf(provider) || '#'
  $('#browser-login-site-link').href = $('#token-site-link').href
  const accessBlock = $('#access-token-block')
  if (accessBlock) accessBlock.hidden = !isNewApi
  const accessLink = $('#access-token-site-link')
  if (accessLink) accessLink.href = $('#token-site-link').href
  const accessForm = $('#form-access-token')
  if (accessForm) {
    accessForm.dataset.provider = providerId
    accessForm.reset()
    renderAccessTokenCheck(isNewApi ? provider?.accessTokenCheck || null : null)
  }
  const otherMethods = $('#login-other-methods')
  if (otherMethods) {
    otherMethods.open = !isNewApi
    const summary = otherMethods.querySelector('summary')
    if (summary) summary.hidden = !isNewApi
  }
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
  const hideLegacy = provider?.kind === 'sub2api' || provider?.kind === 'new-api'
  $('#legacy-token-options').hidden = hideLegacy
  $('#legacy-token-options').style.display = hideLegacy ? 'none' : ''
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
  body.innerHTML = ''
  body.appendChild(fragment)
  const paneTitle = { keys: '密钥', groups: '分组与价格', usage: '用量核对', settings: '编辑', sync: '同步详情' }[pane] || '详情'
  if (title) title.textContent = `${name} · ${paneTitle}`
  modal.hidden = false
  translateDom(modal)
  // 「分组与价格」一打开就去读：站点分组（点「用这一档」要它）+ 价目表（要它的单价与倍率）
  if (pane === 'groups') {
    loadSiteGroupsInto(card.dataset.provider)
    loadPriceListInto(card.dataset.provider)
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

/** 中转站侧：交给 web/free-relay.js 渲染（闸门与排序在 core/rank-free.js） */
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

/**
 * 搜索无结果的空态。
 * 和「还没有数据」必须分开：搜不到时写「没有匹配」+ 一个清除搜索的出口，
 * 否则用户会以为工具坏了或者数据没了。
 */
function searchEmptyHtml(scope) {
  return `<div class="empty small">
    <p>${t('没有匹配的模型，清除搜索再看看')}</p>
    <button class="ghost tiny" data-act="clear-search" data-scope="${esc(scope)}">${t('清除搜索')}</button>
  </div>`
}

function renderPricing() {
  const view = $('#view-pricing')

  // 未定价的供给：不管有没有已定价的，都要给出来填——否则新用户进来是一片空白
  const unpricedBlock = state.unpriced.length === 0 ? '' : `
    <h3 class="section-title">还没定价的供给（${state.unpriced.length}）</h3>
    <p class="hint">填「倍率」最省事：实际价 = 基准价 × 倍率。不知道倍率就直接填输入/输出单价。站上真的白送就点「标为免费」。</p>
    <div class="table-wrap">
      <table>
        <thead><tr>
          <th>站点</th><th>上游模型名</th><th class="num">基准价</th>
          <th class="num">输入价</th><th class="num">输出价</th><th class="num">倍率</th><th>单位 / 币种</th><th></th>
        </tr></thead>
        <tbody>
          ${state.unpriced.map((offer) => {
            const bench = state.benchmarks[offer.modelKey] || state.benchmarks[offer.upstreamName]
            const hasBench = bench && (bench.in !== null || bench.out !== null)
            const benchText = hasBench
              ? `${bench.currency === 'CNY' ? '¥' : '$'}${bench.in ?? '—'}/${bench.out ?? '—'}`
              : '<span style="color:var(--faint)">无基准</span>'
            return `
            <tr data-offer="${esc(offer.id)}">
              <td>${esc(providerName(offer.providerId))}</td>
              <td class="mono">${esc(offer.upstreamName)}${offer.group ? ` <span class="badge ${groupChipOf(offer.providerId, offer.group)}">${groupNameHtml(offer.group)}</span>` : ''}</td>
              <td class="num" style="color:var(--faint)">${benchText}</td>
              <td class="num"><input type="number" step="0.001" placeholder="—" value="${offer.inPrice ?? ''}" data-field="inPrice" /></td>
              <td class="num"><input type="number" step="0.001" placeholder="—" value="${offer.outPrice ?? ''}" data-field="outPrice" /></td>
              <td class="num"><input class="ratio" type="number" step="0.01" placeholder="倍率" value="${offer.ratio ?? ''}" data-field="ratio" /></td>
              <td>
                <select data-field="priceUnit" style="width:64px" title="计价单位：每百万 token 或每千 token">
                  <option value="per_mtok" ${offer.priceUnit !== 'per_1k' ? 'selected' : ''}>/M</option>
                  <option value="per_1k" ${offer.priceUnit === 'per_1k' ? 'selected' : ''}>/1k</option>
                </select>
                <select data-field="currency" style="width:64px">
                  <option value="USD" ${offer.currency === 'USD' ? 'selected' : ''}>USD</option>
                  <option value="CNY" ${offer.currency === 'CNY' ? 'selected' : ''}>CNY</option>
                </select>
              </td>
              <td><button class="ghost tiny" data-act="mark-free" data-offer="${esc(offer.id)}" title="把输入/输出价都设为 0，这条就进免费池（不进比价和自动选站）">标为免费</button></td>
            </tr>`
          }).join('')}
        </tbody>
      </table>
    </div>`

  if (state.ranked.length === 0) {
    view.innerHTML = `
      <div class="empty" style="margin-bottom:18px">
        <h3>${state.unpriced.length ? '模型已同步，但还没定价' : '还没有模型'}</h3>
        <p>${state.unpriced.length
          ? '在下面的表格里给每个模型填一个倍率（或直接填单价），就能开始比价。'
          : '先去「站点」同步模型列表。'}</p>
        <button class="primary" data-goto="${state.unpriced.length ? 'benchmark' : 'providers'}">
          ${state.unpriced.length ? '先去载入基准价' : '去站点页'}
        </button>
      </div>
      ${unpricedBlock}`
    return
  }

  const filterText = filters.pricing.trim().toLowerCase()
  const visibleGroups = state.ranked.filter(
    (group) => !filterText || group.modelKey.toLowerCase().includes(filterText),
  )
  const ignoredCount = (state.settings?.ignoredModels || []).length

  const groups = visibleGroups.map((group) => {
    const panelKey = `pricing:${group.modelKey}`
    const isCollapsed = collapsedPanels.has(panelKey)
    // 排序口径：一律按「此刻真实单价」。峰段=峰价；谷段时，挂谷价的站按谷价、
    // 没挂谷价的站仍按峰价（它本来就没有折扣）。不给开关：拿峰价排在谷段推荐，
    // 等于把此刻多花的钱藏起来。
    const peakState = state.peak?.state || null
    // 时段状态页头右上角已经显示（「当前 10:25 处于峰段」），表格里不再重复
    const slotAware = peakState === 'offpeak'
    // 综合成本一律用「期望口径」（按真实 token 结构折算，不是 25/75），
    // 否则同一行里入/出价与实际加权对不上，也和榜单/决策页的口径分家。
    const peakCostOf = (row) => row.blendedCnyPerMtokExpected ?? row.blendedCnyPerMtok
    const offCostOf = (row) => row.offPeakBlendedCnyPerMtokExpected ?? row.offPeakBlendedCnyPerMtok
    const priceBasisOf = (row) =>
      peakState === 'offpeak' && row.hasOffPeak && offCostOf(row) !== null
        ? offCostOf(row)
        : peakCostOf(row)
    const orderedRows = [...group.rows].sort((a, b) => {
      // 不可信的供给（探针不过关）永远排在后面：否则谷价一打折，
      // 那些「便宜但只剩 11% 可用性」的站会顶到第一行当「最便宜」。
      const trustRank = (row) => (row.trusted === false ? 1 : 0)
      const rankDiff = trustRank(a) - trustRank(b)
      if (rankDiff) return rankDiff
      const x = priceBasisOf(a)
      const y = priceBasisOf(b)
      return (x === null ? Infinity : x) - (y === null ? Infinity : y)
    })
    const minBasis = orderedRows.reduce((min, row) => {
      if (row.trusted === false) return min
      const v = priceBasisOf(row)
      return v !== null && (min === null || v < min) ? v : min
    }, null)
    const rows = orderedRows.map((row) => {
      const score = state.scores[row.offerId]
      const badge =
        score?.probeTrusted === false ? ' <span class="badge warn">可疑</span>' : ''
      const cacheCell =
        row.cacheHitRate === null || row.cacheHitRate === undefined
          ? '—'
          : `<span title="${esc(cacheHitTitle(row))}">${Math.round(row.cacheHitRate * 100)}%</span>`
      // 已定价的供给在本页只读：输入/输出价由 core/pricing.js 算好
      // （按倍率的行 = 基准价 × 倍率，手填价的行 = 站点申报的单价），
      // 展示币种跟随顶栏的全局币种开关，行内不再有下拉和输入框。
      const perCall = Boolean(row.perCall)
      const showOff = row.hasOffPeak && offCostOf(row) !== null
      const useOffPeak = slotAware && showOff
      // 输入/输出单价跟「综合成本」同一个时段：谷段就显示谷段的入/出价，
      // 否则一行里综合价是谷价、入出价是峰价，怎么看都不一致。
      const inText = perCall
        ? '—'
        : priceText(useOffPeak && row.offPeakInCnyPerMtok != null ? row.offPeakInCnyPerMtok : row.inCnyPerMtok)
      const outText = perCall
        ? '—'
        : priceText(useOffPeak && row.offPeakOutCnyPerMtok != null ? row.offPeakOutCnyPerMtok : row.outCnyPerMtok)
      // 折扣倍率 = 单价 ÷ 基准价（后端算好的 ratioIn），站点自己填的倍率只当参考；
      // 老数据没有 ratioIn 时退回站点账面值，别让这列变成一片「—」
      const shownRatio = Number.isFinite(row.ratioIn) && row.ratioIn > 0 ? row.ratioIn : row.ratio
      const ratioText =
        shownRatio === null || shownRatio === undefined ? '—' : `${Math.round(Number(shownRatio) * 1e4) / 1e4}`
      // 综合成本列：/百万 token 口径（按次行暂时不参与比价，显示「—」）。
      // 峰谷：主数字 = 此刻真实单价。峰段显示峰价（谷价退到副行当参考）；
      // 谷段且这一行挂了谷价时，主数字换成谷价、峰价退副行——排序和数字永远同口径。
      // 「现在峰段/谷段」只在表头上写一次（原来每行都挂，纯噪音）。
      const mainPrice = useOffPeak ? offCostOf(row) : peakCostOf(row)
      const otherPrice = useOffPeak ? peakCostOf(row) : offCostOf(row)
      const costCell = perCall
        ? '—'
        : `${mainPrice === null ? '—' : priceText(mainPrice)}${
            showOff && otherPrice !== null
              ? `<div class="sub">${useOffPeak ? t('峰') : t('谷')} ${priceText(otherPrice)}</div>`
              : ''
          }`
      // 「最便宜 / 价差」永远按当前显示的这档价（期望口径 × 当前时段）重算，
      // 否则标签会指错行；不可信的供给不参与，价差留空。
      const basis = priceBasisOf(row)
      // 实测成本：按这条供给自己的命中率 + 真实输入占比（拿不到才 0.9）折算缓存，
      // 与「标价折算」并排——两者差多少，就是缓存带来的实惠。
      const measuredCost = perCall
        ? null
        : useOffPeak
          ? row.measuredOffPeakCnyPerMtok ?? row.measuredCnyPerMtok
          : row.measuredCnyPerMtok
      const measuredCell = perCall
        ? '—'
        : `${measuredCost === null || measuredCost === undefined ? '—' : priceText(measuredCost)}${
            row.cacheHitRate === null || row.cacheHitRate === undefined
              ? ''
              : `<div class="sub" title="${esc(
                  row.cacheHitSource === 'prior'
                    ? t('这条供给还没有缓存样本，按全局先验收敛值折算——不是实测，别当准数')
                    : row.cacheHitSource === 'probe'
                      ? t('命中率来自探针样本，样本还不多')
                      : t('命中率来自这条供给的逐单记账'),
                )}">${Math.round(row.cacheHitRate * 100)}% ${
                  row.cacheHitSource === 'prior' ? t('先验') : row.cacheHitSource === 'probe' ? t('探针') : t('实测')
                }</div>`
          }`
      const isCheapest =
        row.trusted !== false && basis !== null && minBasis !== null && Math.abs(basis - minBasis) < 1e-9
      // 价差照常算：不可信的供给也要有数字，否则那行看起来像「没有价格」。
      // 可信度是另一件事，用行尾的小字标出来，别拿空白代替数据。
      const deltaPct =
        basis === null || minBasis === null || !(minBasis > 0)
          ? null
          : Math.round((basis / minBasis - 1) * 100)
      return `
      <tr class="${isCheapest ? 'cheapest' : ''}" data-offer="${esc(row.offerId)}">
        <td>${esc(providerName(row.providerId))}</td>
        <td class="mono">${esc(row.upstreamName)}${badge}</td>
        <td class="num sub-cell">${cacheCell}</td>
        <td><span class="group-chip-cell">${row.group ? `<span class="badge ${groupChipOf(row.providerId, row.group)}" title="${esc(t('这个分组来自该行所属的 Key；同一个模型要挂到另一档套餐，就在站点页给那个分组加一把 Key'))}">${groupNameHtml(row.group)}</span>` : `<span style="color:var(--faint)" title="${t('该行的 Key 没有分组')}">${t('默认')}</span>`}</span></td>
        <td class="num">${inText}</td>
        <td class="num">${outText}</td>
        <td class="num" title="倍率 = 单价 ÷ 基准价，比价页只读；要改分组请到「分组与价格」">${ratioText}${
          (Number(row.peakFactor) || 1) > 1
            ? `<div class="sub" title="${esc(t('站点声明了这个模型有峰时段：峰时按 {factor} 倍计价，上格是谷时价', { factor: Number(row.peakFactor) }))}">${t('峰时 ×{f}', { f: Number(row.peakFactor) })}</div>`
            : ''
        }${
          // 口径判不了的只做标记，不再给行内按钮：修正入口统一在「同步后的待补价提示」里，
          // 一次列清楚哪站哪组缺什么，比每行挂个四态小按钮更容易被发现，也不会误点。
          row.peakBasisDeclared === 'auto' &&
          (row.peakBasisEvidence === 'unknown' || row.peakBasisEvidence === 'custom-base')
            ? `<div class="sub" title="${esc(t('这条供给的峰谷口径判断不了：同步后会提示你补基准价或站点倍率，补完自动重判'))}">${t('口径：待补')}</div>`
            : ''
        }</td>
        <td class="num">${costCell}</td>
        <td class="num">${measuredCell}</td>
        <td class="num">${isCheapest ? '<span class="badge ok">最便宜</span>' : deltaPct === null ? '—' : `${deltaPct > 0 ? '+' : ''}${deltaPct}%`}${
          row.trusted === false
            ? `<div class="sub" title="${esc(t('这条供给被判为不可信（探针可用率不达标），价差仅供参考，不影响它自己的标价'))}">${t('不可信')}</div>`
            : ''
        }</td>
      </tr>`
    }).join('')

    return `
      <div class="table-wrap">
        <div class="group-head">
          <button class="ghost tiny" data-act="toggle-panel" data-panel="${esc(panelKey)}">${isCollapsed ? '▸' : '▾'}</button>
          <span class="model mono">${esc(group.modelKey)}</span>
          ${group.spreadPct === null ? '' : `<span class="spread">价差 ${group.spreadPct}%</span>`}
          <span class="count">${group.providerCount} 个站 · ${group.rows.length} 条供给</span>
        </div>
        ${isCollapsed ? '' : `
        <table class="pricing-table">
          <thead><tr>
            <th>站点</th><th>上游模型名</th><th class="num">缓存</th><th>分组</th>
            <th class="num">输入价</th><th class="num">输出价</th>
            <th class="num">倍率</th>
            <th class="num">${t('标价折算')}<div class="sub">${t('{sym}/M', { sym: priceSym() })}</div></th>
            <th class="num">${t('实测成本')}<div class="sub">${t('{sym}/M · 含缓存', { sym: priceSym() })}</div></th>
            <th class="num">价差</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>`}
      </div>`
  }).join('')

  view.innerHTML = `
    <div class="toolbar toolbar--pricing">
      <input id="pricing-search" class="search" type="search" placeholder="搜索模型名…" value="${esc(filters.pricing)}" />
      <span class="hint" style="margin:0">${visibleGroups.length} / ${state.ranked.length} 个模型</span>
      <span class="grow"></span>
      ${state.peak ? `<span class="phase-pill ${state.peak.state === 'offpeak' ? 'is-off' : 'is-peak'}" title="${esc(t('峰段：工作日 09-12、14-18；其余时段与周末按谷价'))}"><span class="phase-dot"></span>${t('当前 {time} 处于{slot}', {
        time: state.peak.clock || '',
        slot: state.peak.state === 'peak' ? t('峰段') : t('谷段'),
      })}</span>` : ''}
    </div>
    <p class="hint">已定价的供给是只读的：输入/输出价 = 站点广场单价（手填价的行显示手填值），倍率是「单价 ÷ 基准价」算出来的、不在这里改，币种跟随右上角开关。要改价或换分组去「站点」页的「分组与价格」，还没定价的在下面的表格里填。</p>
    ${ignoredCount ? `<p class="hint">已忽略 ${ignoredCount} 个模型：它们不出现在比价、智能决策、探针和网关里。<button class="ghost tiny" data-act="ignored-models">管理</button></p>` : ''}
    ${groups || (filterText ? searchEmptyHtml('pricing') : '')}${unpricedBlock}`
}


// --------------------------------------------------------------- 刷新

function paintAutoRefresh() {
  const btn = $('#autorefresh-btn')
  if (!btn) return
  btn.classList.toggle('is-off', !autoRefresh)
  const dot = $('#autorefresh-dot')
  if (dot) dot.style.background = autoRefresh ? 'var(--success)' : 'var(--faint)'
}

/** 顶栏币种开关：只影响显示，比较口径永远是美元 */
function paintCurrencySwitch() {
  const box = $('#cur-switch')
  if (!box) return
  const cur = showUsd() ? 'USD' : 'CNY'
  for (const button of box.querySelectorAll('button')) {
    const on = button.dataset.cur === cur
    button.classList.toggle('is-on', on)
    button.setAttribute('aria-pressed', on ? 'true' : 'false')
  }
}

/**
 * 重新拉一次 state 并重绘。
 * - 正在输入（焦点在表单元素里）时跳过，避免打断填写
 * - 比价/决策页用完整 state，其它页用 ?light=1（服务端只裁掉 decisions 这一大块；
 *   scores 保留——概览/探针/网关页和通知中心都靠它，停在这些页时评分才会跟着轮询更新）
 * - 重绘后恢复滚动位置
 */
async function refreshState({ silent = false, force = false } = {}) {
  const focused = document.activeElement
  if (focused && /^(INPUT|TEXTAREA|SELECT)$/.test(focused.tagName)) return false
  // 拖拽排序进行中不要重画：整表重建会把正在拖的行从 DOM 里摘掉，拖到一半就断了
  if (dragProviderId || dragDecisionOffer || decisionOrderSaving > 0) return false
  // 已经在拉：不并发、不排队。把「更强的请求」记下来，等这次结束后最多补一次，
  // 保证手动刷新与 15 秒定时刷新撞车时只落地一次有效更新。
  if (refreshInFlight) {
    // 合并成「最强的那一次」：只要有一次非静默或 force，就在当前请求结束后补跑一次
    refreshQueued = {
      silent: (refreshQueued?.silent ?? true) && silent,
      force: force || Boolean(refreshQueued?.force),
    }
    return refreshInFlight
  }
  refreshInFlight = runRefresh({ silent, force }).finally(() => {
    refreshInFlight = null
    const queued = refreshQueued
    refreshQueued = null
    if (queued) void refreshState(queued)
  })
  return refreshInFlight
}

/** 序号：即使将来允许并发，后发起的请求也不能被先发起的旧响应盖掉 */
let refreshSeq = 0
let refreshAppliedSeq = 0
let refreshInFlight = null
let refreshQueued = null

async function runRefresh({ silent = false, force = false } = {}) {
  const seq = ++refreshSeq
  const scroller = $('.content')
  const scrollTop = scroller ? scroller.scrollTop : 0
  const light = !HEAVY_TABS.has(activeTab)
  try {
    // force = 用户手点顶栏「刷新」：把不在 state 里的三块也一起重拉。
    // 以前只拉 state，于是概览的余额/花费（60 秒 TTL）、监控页、以及
    // 选了非 30 天的用量页，点刷新都不动——它们读的是各自的缓存。
    if (force) {
      usageData = null
      await Promise.all([
        api('GET', `/api/monitor?days=${overviewDays}`)
          .then((data) => {
            overviewMonitor = data
            overviewMonitorAt = Date.now()
          })
          .catch(() => {}),
        api('GET', `/api/monitor?days=${monitorDays}`)
          .then((data) => {
            monitorData = data
            monitorError = null
          })
          .catch((error) => {
            monitorError = error?.message || String(error)
          }),
        api('GET', `/api/usage?days=${usageRange}`)
          .then((data) => {
            usageData = data?.usage ?? data
          })
          .catch(() => {}),
      ])
    }
    const next = await api('GET', `/api/state${light ? '?light=1' : ''}`)
    // 后到的旧响应直接丢弃
    if (seq < refreshAppliedSeq) return false
    refreshAppliedSeq = seq
    state = light && state ? { ...state, ...next } : next
    // 用量页默认 30 天与 state.usage 同口径：清掉旧快照轮询才能生效
    // （此前点过范围按钮后快照永不清空，用量页一直渲染旧数据）
    if (!force && usageRange === 30) usageData = null
    render()
    if (scroller) scroller.scrollTop = scrollTop
    return true
  } catch (error) {
    if (!silent) toast(String(error), true)
    return false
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
  // 和其余写入一致：隐私模式下 localStorage 会抛，开关本身仍要生效
  try {
    localStorage.setItem(AUTOREFRESH_KEY, autoRefresh ? '1' : '0')
  } catch {
    /* 忽略 */
  }
  paintAutoRefresh()
  scheduleRefresh()
}

document.addEventListener('visibilitychange', () => {
  // 回到前台立刻补一次，别让人盯着切走前的旧数据
  if (document.visibilityState === 'visible' && autoRefresh) void refreshState({ silent: true })
})

// --------------------------------------------------------------- 忽略模型

let ignoredQuery = ''
// 分组名 → 该组下的模型名（渲染时登记，供「整组勾选」用）
let igGroupNames = new Map()
// 折叠起来的厂牌（记住，重开弹窗仍是折叠的）
const igCollapsed = new Set()

// 厂牌前缀表与 vendorOf / vendorLabel 移到了 free-relay.js（胶囊配色与这里共用一份）

/** 当前所有出现过的模型名 + 覆盖站点数（含已被忽略的，来自后端 modelIndex） */
function knownModels() {
  const counts = new Map()
  for (const row of state.modelIndex || []) counts.set(row.name, row.sites)
  for (const offer of state.unpriced || []) {
    const key = String(offer.modelKey || offer.upstreamName || '').trim()
    if (key && !counts.has(key)) counts.set(key, 1)
  }
  for (const key of state.settings?.ignoredModels || []) if (!counts.has(key)) counts.set(key, 0)
  return [...counts.entries()].sort((a, b) => a[0].localeCompare(b[0]))
}

/** 按厂牌分组，组内按名字排；组按「未忽略数量多的在前」排，方便先处理没管过的 */
function groupModels(rows) {
  const ignored = new Set(state.settings?.ignoredModels || [])
  const groups = new Map()
  for (const [name, sites] of rows) {
    const key = vendorOf(name)
    if (!groups.has(key)) groups.set(key, [])
    groups.get(key).push([name, sites])
  }
  return [...groups.entries()]
    .map(([key, items]) => ({
      key,
      label: vendorLabel(key),
      items,
      ignoredCount: items.filter(([name]) => ignored.has(name)).length,
    }))
    .sort((a, b) => b.items.length - a.items.length || a.label.localeCompare(b.label))
}

/** 组头和组内勾选状态对齐（全选 / 半选 / 未选） */
function syncIgGroups() {
  for (const [key, names] of igGroupNames) {
    const head = document.querySelector(`[data-ig-group="${CSS.escape(key)}"]`)
    if (!head) continue
    const boxes = names
      .map((name) => document.querySelector(`[data-ig="${CSS.escape(name)}"]`))
      .filter(Boolean)
    if (boxes.length === 0) continue
    const checked = boxes.filter((box) => box.checked).length
    head.checked = checked === boxes.length
    head.indeterminate = checked > 0 && checked < boxes.length
  }
}

// 顶栏那颗「忽略模型」：只显示数量，名单本体在弹窗里管
function refreshIgnoreBadge() {
  const btn = $('#ignore-btn')
  const count = $('#ignore-count')
  if (!btn || !count) return
  // 图标复用应用自己的 eye-off，和比价页原来那颗按钮完全一致
  const slot = $('#ignore-icon')
  if (slot && !slot.childNodes.length) slot.innerHTML = icon('eye-off')
  const n = (state.settings?.ignoredModels || []).length
  count.textContent = n ? String(n) : ''
  count.hidden = !n
  btn.classList.toggle('is-on', n > 0)
}

function openIgnoredModels() {
  const modal = $('#prov-modal')
  const title = $('#prov-modal-title')
  const body = $('#prov-modal-body')
  if (!modal || !body) return
  const ignored = new Set(state.settings?.ignoredModels || [])
  const rows = knownModels()
  const q = ignoredQuery.trim().toLowerCase()
  const shown = rows.filter(([name]) => !q || name.toLowerCase().includes(q))
  const groups = groupModels(shown)
  igGroupNames = new Map(groups.map((g) => [g.key, g.items.map(([name]) => name)]))
  title.textContent = t('忽略模型')
  body.innerHTML = `
    <p class="hint" style="margin:0 0 10px">
      ${t('勾上的模型不再参与比价、智能决策、探针和网关；点厂牌可整组勾选，随时取消。')}
    </p>
    <p class="hint" style="margin:0 0 10px">
      ${t('全局生效：按模型名生效、跨所有站点；站点价目表里仍会列出它们，只是标上「已忽略」。')}
    </p>
    <div class="toolbar" style="margin-bottom:8px">
      <input id="ig-search" class="search" type="search" placeholder="${t('搜索模型名…')}" value="${esc(ignoredQuery)}" />
      <span class="hint" style="margin:0">${t('{n} / {total} 个模型', { n: shown.length, total: rows.length })}</span>
    </div>
    <div class="ig-list">
      ${shown.length
        ? groups
            .map((group) => {
              const folded = igCollapsed.has(group.key)
              return `
        <div class="ig-group">
          <div class="ig-row ig-group-head">
            <button class="ig-caret${folded ? ' is-collapsed' : ''}" type="button" data-ig-fold="${esc(group.key)}" title="${t('收起 / 展开')}">${icon('chevron-down')}</button>
            <input type="checkbox" data-ig-group="${esc(group.key)}" ${group.ignoredCount === group.items.length ? 'checked' : ''} />
            <span class="ig-vendor">${esc(group.label)}</span>
            <span class="hint">${t('{n} 个模型', { n: group.items.length })}${
              group.ignoredCount ? ` · ${t('已忽略 {n}', { n: group.ignoredCount })}` : ''
            }</span>
          </div>
          <div class="ig-children" data-ig-children="${esc(group.key)}" ${folded ? 'hidden' : ''}>
          ${group.items
            .map(
              ([name, count]) => `
            <label class="ig-row ig-child">
              <input type="checkbox" data-ig="${esc(name)}" ${ignored.has(name) ? 'checked' : ''} />
              <span class="mono">${esc(name)}</span>
              <span class="hint">${count ? t('{n} 个站', { n: count }) : t('已不在榜单里')}</span>
            </label>`,
            )
            .join('')}
          </div>
        </div>`
            })
            .join('')
        : `<p class="hint">${t('没有匹配的模型。')}</p>`}
    </div>`
  modal.hidden = false
  syncIgGroups()
}

/** 把当前所有勾选状态一次性提交（整组勾选也走这里） */
async function saveIgnoredFromModal() {
  const names = [...document.querySelectorAll('[data-ig]')]
    .filter((box) => box.checked)
    .map((box) => box.dataset.ig)
  try {
    state = await api('PATCH', '/api/settings', { ignoredModels: names })
    render()
    syncIgGroups()
  } catch (error) {
    toast(String(error), true)
  }
}

async function toggleIgnoredModel(name, checked) {
  const current = new Set(state.settings?.ignoredModels || [])
  if (checked) current.add(name)
  else current.delete(name)
  try {
    state = await api('PATCH', '/api/settings', { ignoredModels: [...current] })
    render()
    // 不重画弹窗：勾选状态是浏览器自己维护的，重画会把列表滚回顶部
    syncIgGroups()
    toast(checked ? t('已忽略 {name}', { name }) : t('已恢复 {name}', { name }))
  } catch (error) {
    toast(String(error), true)
  }
}

async function toggleVendorGroup(key, checked) {
  const names = igGroupNames.get(key) || []
  const boxes = names
    .map((name) => document.querySelector(`[data-ig="${CSS.escape(name)}"]`))
    .filter(Boolean)
  for (const box of boxes) box.checked = checked
  await saveIgnoredFromModal()
  toast(checked ? t('已忽略「{name}」全部模型', { name: vendorLabel(key) }) : t('已恢复「{name}」全部模型', { name: vendorLabel(key) }))
}

// --------------------------------------------------------------- 决策视图

// 冷却原因：额度不足 / 限流 / 模型不在分组——不是站坏了，别让人以为评分出错
const BLOCKED_LABEL = {
  quota: '额度不足',
  budget: '单次预算超限',
  'rate-limit': '限流中',
  'model-missing': '模型不可用',
}
function blockedLabel(blocked) {
  const label = BLOCKED_LABEL[blocked?.kind] || '暂时不可用'
  return `${t(label)} · ${t('冷却中')}`
}

function decisionState(candidate) {
  // 探针说可疑，但因为「放行可疑供给」开着，它照样参与选站——标出来别让人误以为是健康的
  const passed = candidate.routable && candidate.probeOk === false
  const tag = (label, cls) => ({
    label: passed ? `${label} · ${t('已放行')}` : label,
    cls: passed ? 'warn' : cls,
  })
  if (candidate.blocked) return tag(blockedLabel(candidate.blocked), 'warn')
  if (candidate.status === 'stale') return tag(t('评分过期'), 'warn')
  if (candidate.status === 'degraded') return tag(t('结果可疑'), 'warn')
  if (candidate.status === 'unstable') return tag(t('不稳定'), 'danger')
  // 样本不足的失败：不参与路由，但也不是「可用」——以前这里漏了，直接掉到
  // 下面的默认分支显示成「可用」，和旁边的「可用率 0%」自相矛盾
  if (candidate.status === 'inconclusive') return tag(t('证据不足'), '')
  if (candidate.status === 'unknown') return tag(t('未探测'), '')
  return { label: t('可用'), cls: 'ok' }
}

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
      <div class="empty"><h3>还没有可决策的模型</h3><p>先在比价页给模型填上价格。</p></div>`
    return
  }

  const filterText = filters.decision.trim().toLowerCase()
  const visibleDecisions = decisions.filter(
    (decision) => !filterText || decision.modelKey.toLowerCase().includes(filterText),
  )

  // 时段价：后端已经算好了这张表按哪个口径排（decision.slot），页面照它排，
  // 不再自己「猜」——谷段网关也按谷价选站，两边同口径，第 1 行就是网关会调的那条。
  // decision.slot 缺省时（轻量 state）退回按峰值状态判断。
  const peakState = state.peak?.state || null
  const peakClock = state.peak?.clock || ''
  const slotOf = (decision) => decision?.slot || (peakState === 'offpeak' ? 'offpeak' : 'peak')
  const slotAware = visibleDecisions.some((decision) => slotOf(decision) === 'offpeak')
  // 成本口径的唯一来源是服务端 settings.costBasis——网关选站读的就是它，
  // 页面只是跟着显示。本地 decisionBasis 仅作首屏缓存，state 一到就以服务端为准。
  if (state.settings?.costBasis === 'measured' || state.settings?.costBasis === 'conservative') {
    decisionBasis = state.settings.costBasis
  }
  // 排序口径：conservative 用保守排序键（不假设缓存命中），measured 用这条供给
  // 自己的缓存命中率折算后的键。两者都叠加「此刻是谷段就取谷价」这一层。
  const basisSlotValue = (candidate) => {
    if (decisionBasis === 'measured') {
      const measured = slotAware && Number.isFinite(candidate.sortValueMeasuredOff)
        ? candidate.sortValueMeasuredOff
        : candidate.sortValueMeasured
      if (Number.isFinite(measured)) return measured
    }
    return slotAware && candidate.hasOffPeak && Number.isFinite(candidate.sortValueOff)
      ? candidate.sortValueOff
      : candidate.sortValue
  }
  // 自动顺序：按「当前口径」重排。可用性永远优先，与后端 selectCandidates 同一规则。
  const basisSorted = (candidates) => {
    const list = candidates.slice()
    list.sort((a, b) => {
      // 谷价再便宜也不能把不可信的站顶上来
      if (a.routable !== b.routable) return a.routable ? -1 : 1
      const ka = Number.isFinite(basisSlotValue(a)) ? basisSlotValue(a) : Number.POSITIVE_INFINITY
      const kb = Number.isFinite(basisSlotValue(b)) ? basisSlotValue(b) : Number.POSITIVE_INFINITY
      if (ka !== kb) return ka - kb
      return (Number(b.samples) || 0) - (Number(a.samples) || 0)
    })
    return list
  }
  /**
   * 这个模型此刻的手动顺序（没有就是 null）。
   * state.manualOrder 是后端给前端看的权威副本，网关选站读的就是同一份；
   * 轻量 state 里后端已经按手动顺序返回了，所以退回用 candidates 的次序。
   */
  const manualOrderOf = (decision) => {
    const stored = state.manualOrder?.[decision.modelKey]
    if (Array.isArray(stored) && stored.length) return stored
    return decision.manual ? decision.candidates.map((c) => c.offerId) : null
  }
  /**
   * 这个模型此刻该按什么次序显示。
   *
   * 手动顺序必须压过「口径排序键」：网关按手动顺序选站，显示却不认它，
   * 结果就是「点了置顶却不在最上面，但网关确实在调它」——谷段或切到
   * 「实测」口径时原来会走到这条分支（旧实现只按 sortValue 重排，完全没看
   * decision.manual / state.manualOrder）。
   *
   * 不可信的候选永远压在最后：准入优先于偏好，点置顶也抬不起来（后端同样如此）。
   */
  const orderedCandidates = (decision) => {
    // 后端已经按 settings.costBasis + 当前时段排好了（decision.basis 就是它用的口径），
    // 直接照抄它的次序。前端再重排一遍只会引入第二套 tie-break，又会把
    // 「第 1 行」和「当前」拉开——这正是之前那个 bug 的形态。
    const auto = decision.basis
      ? decision.candidates.slice()
      : slotAware || decisionBasis === 'measured'
        ? basisSorted(decision.candidates)
        : decision.candidates.slice()
    const manualIds = manualOrderOf(decision)
    if (!manualIds) return auto
    const byId = new Map(auto.map((candidate) => [candidate.offerId, candidate]))
    const placed = new Set()
    const head = []
    // 手动顺序里失效的 id（站删了/停用了）直接跳过，不占位
    for (const id of manualIds) {
      const candidate = byId.get(id)
      if (!candidate || !candidate.routable || placed.has(id)) continue
      head.push(candidate)
      placed.add(id)
    }
    // 手动顺序之后才是自动顺序的其余项：新加的站、以及所有不可信的候选
    return [...head, ...auto.filter((candidate) => !placed.has(candidate.offerId))]
  }
  // 显示次序是否偏离了后端给的次序：偏离时后端那套「比上一条」的解释不再成立
  const orderDiffersFromBackend = (list, decision) =>
    list.length !== decision.candidates.length ||
    list.some((candidate, index) => candidate.offerId !== decision.candidates[index].offerId)

  // 决策侧重：档位表来自 /api/state 的 decisionModes（与后端同一份），
  // 表里「排序键」列必须显示当前档真正用来排序的那个值，否则用户切档后
  // 会看到数字和名次对不上，以为排序坏了
  const modes = Array.isArray(state.decisionModes) ? state.decisionModes : []
  const decisionMode = state.decisionMode || state.settings?.decisionMode || 'value'
  const modeIndex = Math.max(
    0,
    modes.findIndex((mode) => mode.key === decisionMode),
  )
  const modeMeta = modes[modeIndex] || { label: '性价比', hint: '', desc: '' }
  // 排序键格里直接带上「比上一条低/高多少」：只有第一名和打平/粘性时才有必要说别的，
  // 所以「为什么排这里」不再是单独一列（整列都在重复「排序键」三个字）。
  const sortValueOf = (candidate) => {
    if (decisionMode === 'quality') return candidate.quality === null ? null : candidate.quality
    if (decisionMode === 'price') return typeof candidate.priceUsd === 'number' ? candidate.priceUsd : null
    return typeof candidate.effectiveUsd === 'number' ? candidate.effectiveUsd : null
  }
  // 排序键列：谷段重排时，主数字和「比上一条高/低」都必须换成谷段那一套，
  // 否则排名按谷价、数字还是峰价，看起来就像算错了
  const slotCompareValue = (candidate) => {
    const v = basisSlotValue(candidate)
    return Number.isFinite(v) ? v : sortValueOf(candidate)
  }
  // trusted=false：显示次序已偏离后端次序（手动顺序/口径重排），后端算好的
  // 「输在哪个环节」是拿后端相邻行比的，套到现在的上一行身上就是错的，
  // 所以只留「比上一条高/低多少」这个当场算得出来的量。
  const sortCell = (candidate, prev, trusted = true) => {
    // 谷段重排时取谷段那一档的数字，否则排名按谷价、数字还是峰价，看着像算错；
    // 切到「实测」口径时同理，主数字必须是实测值，否则排名和数字又对不上
    const useMeasured = decisionBasis === 'measured' && Number.isFinite(candidate.priceMeasured)
    const useOff = slotAware && candidate.hasOffPeak
    const displayPrice = useMeasured
      ? (useOff && Number.isFinite(candidate.priceMeasuredOff) ? candidate.priceMeasuredOff : candidate.priceMeasured)
      : useOff && Number.isFinite(candidate.priceOff)
        ? candidate.priceOff
        : candidate.price
    const displayEffective = useMeasured
      ? (useOff && Number.isFinite(candidate.effectiveMeasuredOff)
          ? candidate.effectiveMeasuredOff
          : candidate.effectiveMeasured)
      : useOff && Number.isFinite(candidate.effectiveOff)
        ? candidate.effectiveOff
        : candidate.effective
    const main = decisionMode === 'quality'
      ? (candidate.quality === null ? '—' : candidate.quality.toFixed(2))
      : (decisionMode === 'price'
        ? (displayPrice === null ? '—' : priceText(displayPrice))
        : (displayEffective === null ? '—' : priceText(displayEffective)))
    const code = trusted ? candidate.orderReason || null : prev ? 'key' : null
    let sub = ''
    if (!prev) {
      sub = `<div class="sub" style="color:var(--faint)">${decisionMode === 'quality' ? t('最高') : t('最低')}</div>`
    } else if (code === 'key' || code === 'sticky') {
      const cv = slotCompareValue(candidate)
      const pv = slotCompareValue(prev)
      // 质量档「越大越好」，其余两档「越小越好」，差值方向要跟着翻
      if (cv !== null && pv !== null && Math.min(Math.abs(cv), Math.abs(pv)) > 0) {
        const cheap = decisionMode === 'quality' ? -1 : 1
        const pct = ((cv - pv) / Math.min(Math.abs(cv), Math.abs(pv))) * 100 * cheap
        const word = pct >= 0 ? t('高出') : t('低了')
        const color = pct >= 0 ? 'var(--faint)' : 'var(--muted)'
        sub = `<div class="sub" style="color:${color}" title="${esc(trusted ? candidate.orderReasonText || '' : '')}">${t('比上一条')}${word} ${Math.abs(pct).toFixed(1)}%</div>`
      }
    } else if (code && code !== 'first') {
      sub = `<div class="sub" style="color:var(--muted)" title="${esc(candidate.orderReasonText || '')}">${esc(t(ORDER_REASON_LABEL[code] || code))}</div>`
    }
    return `${main}${sub}`
  }

  // 「为什么排这里」：第一名标排序键最优，其余显示它输给上一名的那个环节。
  // 纯解释——后端在 router.orderReasonBetween 里用同一套判定生成，前端只做映射。
  const ORDER_REASON_LABEL = {
    first: '排序键最优',
    key: '排序键',
    sticky: '粘住上次',
    'tie-samples': '打平·证据量',
    'tie-balance': '打平·余额',
    'tie-order': '打平·固定次序',
    gate: '准入',
    manual: '手动顺序',
  }
  // 前缀档：首字不是站点常数，是「这次要读多少前缀」的函数。同一供给在 5 万 token
  // 和 20 万 token 上的首字能差 3~6 倍，所以只能同档比——跨档比出来的「谁快谁慢」是假的。
  const PROMPT_BUCKET_LABEL = { short: '短对话', mid: '中等对话', long: '长对话' }

  /**
   * 哪一档的样本最多。没有用户明确选择时用它当默认：
   * 长对话是最想看的，但目前样本往往全在中对话（你自己发出去的多是 90k 上下），
   * 默认停在「一个数都没有」的那一档等于白开这一页。
   */
  function bestDataBucketKey() {
    const total = { short: 0, mid: 0, long: 0 }
    for (const decision of state.decisions || []) {
      for (const candidate of decision.candidates || []) {
        const byBucket = candidate.trafficSpeedByBucket
        if (!byBucket || typeof byBucket !== 'object') continue
        for (const key of ['short', 'mid', 'long']) {
          const n = Number(byBucket[key]?.samples)
          if (Number.isFinite(n) && n > 0) total[key] += n
        }
      }
    }
    let best = 'mid'
    let bestSamples = 0
    for (const key of ['short', 'mid', 'long']) {
      if (total[key] > bestSamples) {
        best = key
        bestSamples = total[key]
      }
    }
    return best
  }

  /** 决策页当前在看的对话长度档（上面的分段控件改它，两列速度都跟着换）。 */
  function selectedBucketKey() {
    return decisionView.speedBucket || bestDataBucketKey()
  }

  function bucketName(key) {
    const label = PROMPT_BUCKET_LABEL[key]
    return label ? t(label) : ''
  }

  // 「短 5.3s / 中 16.7s / 长 34.9s」——一眼看出这家站越聊越慢的陡度
  function bucketSummaryText(byBucket) {
    if (!byBucket || typeof byBucket !== 'object') return ''
    const parts = []
    for (const key of ['short', 'mid', 'long']) {
      const stat = byBucket[key]
      const ttft = Number(stat?.ttftMs)
      const label = PROMPT_BUCKET_LABEL[key]
      if (!label || !Number.isFinite(ttft) || ttft <= 0) continue
      parts.push(`${t(label)} ${(ttft / 1000).toFixed(1)}s`)
    }
    return parts.join(' / ')
  }

  // 快慢拆解：1.00 = 该模型的通常水平（不是「及格线」，也不封顶）。
  // 倍数写在这里是因为用户看不到「首字 5898ms 到底算快算慢」——
  // 尺子是同一模型的其他站，换个模型就换一批尺子。
  function experienceTitle(candidate) {
    const d = candidate.experienceDetail
    if (!d || !d.baseline) return ''
    const tier = d.tier === 'real' ? d.baseline.real || {} : d.baseline.probe || d.baseline
    const parts = []
    if (tier.ttft) parts.push(`${t('同类站首字一般')} ${Math.round(tier.ttft)}ms`)
    if (tier.tps) parts.push(`${t('同类站出字一般')} ${tier.tps.toFixed(1)} tok/s`)
    if (d.source === 'none') return t('没测到首字与速度，按通常水平 1.00 计（不奖不罚）')
    let scale
    if (d.tier === 'real') {
      const bucket = bucketName(d.bucket || candidate.trafficTtftBucket)
      scale = d.bucketMatched === false
        ? t('这一档是真实流量，但还没有「同档」样本：先按全部实测算，且不给超额——不同前缀长度之间不可比')
        : `${t('这一档是真实流量（你自己请求的实测值）')}${bucket ? `：${bucket}` : ''}`
    } else {
      scale = t('这一档只有探针数据（1k 级短请求），只能证明「不慢」，所以最高 1.00')
    }
    const rows = bucketSummaryText(candidate.trafficSpeedByBucket)
    return `${t('快慢 = 首字分 × 速度分的几何平均；1.00 = 该档的通常水平')}：` +
      `${t('首字分')} ${d.ttftScore.toFixed(2)} × ${t('速度分')} ${d.tpsScore.toFixed(2)}` +
      (parts.length ? `（${parts.join(' · ')}）` : '') +
      `\n${scale}` +
      (rows ? `\n${t('各档首字一般')}：${rows}` : '') +
      (d.capped ? `\n${d.tier === 'real' ? t('未同档，不给超额，已压回 1.00') : t('探针档不给超额，已压回 1.00')}` : '') +
      // 样本太少时这个分被往 1.00 拉过：不说清楚，用户会觉得「明明测出来慢，怎么还是 1.06」
      (Number.isFinite(d.confidence) && d.confidence < 1 && d.samples
        ? `\n${t('实测只有 {n} 条样本，偏差按 {pct}% 计入', { n: d.samples, pct: Math.round(d.confidence * 100) })}`
        : '')
  }

  // 质量列三行、全部正文色，不用彩色也不用悬浮提示：
  //   2.38
  //   可靠度 0.97 × 快慢 2.46
  //   61 样本
  function qualityCell(candidate) {
    if (candidate.quality === null || candidate.quality === undefined) {
      return `<div class="q-val" style="color:var(--faint)">—</div>`
    }
    const exp = Number(candidate.experience)
    const rel = capturedReliability(candidate)
    // 快慢后面标一档：实测（有真实流量）/ 探针（只有短请求）/ 压回（探针不给超额）
    const detail = candidate.experienceDetail || {}
    const tierMark = detail.tier === 'real'
      ? (detail.bucketMatched === false ? t('实测·未同档') : t('实测'))
      : t('探针')
    const cappedMark = detail.capped ? ` ${t('压回')}` : ''
    const expText = Number.isFinite(exp)
      ? (Math.abs(exp - 1) > 0.005
          ? `${t('快慢')} ${exp.toFixed(2)}${detail.tier === 'real' ? '' : `（${tierMark}）`}`
          : `${t('通常水平')}（${tierMark}${cappedMark}）`)
      : ''
    const factors = `${t('可靠度')} ${rel.toFixed(2)}` + (expText ? ` × ${expText}` : '')
    return `<div class="q-val">${candidate.quality.toFixed(2)}</div>` +
      `<div class="q-meta">${esc(factors)}</div>` +
      (Number.isFinite(candidate.samples) ? `<div class="q-meta">${candidate.samples} ${t('样本')}</div>` : '')
  }

  // 首字不是一个站点常数，是对话长度的函数：同一家站短对话 5.4 秒、长对话 9.2 秒是常态
  // （实测 RapidApi 50–120k 档 5.3s → 200k 以上 34.9s）。所以这两列只显示「当前选中
  // 那个长度档」的数字，档位由上面的分段控件决定——不分档就把两档混在一列里比，等于
  // 拿苹果比橘子。这一档没样本时退回（全档实测 → 探针），并且把「退回了」明写在第二行。
  function speedPick(candidate) {
    const detail = candidate.experienceDetail || {}
    const key = selectedBucketKey()
    const stat = (candidate.trafficSpeedByBucket || {})[key]
    const bucketTtft = Number(stat?.ttftMs)
    if (Number.isFinite(bucketTtft) && bucketTtft > 0) {
      const tps = Number(stat?.tps)
      return {
        source: 'bucket',
        bucket: key,
        ttftMs: bucketTtft,
        tps: Number.isFinite(tps) && tps > 0 ? tps : null,
        samples: Number(stat?.samples) || 0,
        relMs: null,
      }
    }
    const realTtft = Number(detail.ttftMs)
    if (detail.tier === 'real' && Number.isFinite(realTtft) && realTtft > 0) {
      const tps = Number(detail.tps)
      return {
        source: 'real-all',
        bucket: detail.bucket || candidate.trafficTtftBucket || null,
        ttftMs: realTtft,
        tps: Number.isFinite(tps) && tps > 0 ? tps : null,
        samples: Number(candidate.trafficSpeedSamples) || 0,
        relMs: null,
      }
    }
    const probeTtft = Number(candidate.ttftMs)
    if (Number.isFinite(probeTtft) && probeTtft > 0) {
      return {
        source: 'probe',
        bucket: null,
        ttftMs: probeTtft,
        tps: Number.isFinite(Number(candidate.tps)) && Number(candidate.tps) > 0 ? Number(candidate.tps) : null,
        samples: 0,
        relMs: typeof candidate.ttftRelMs === 'number' ? candidate.ttftRelMs : null,
      }
    }
    return null
  }

  /** 毫秒 → 「9.2 秒」/「820ms」。秒比毫秒好读，但短于 1 秒还是毫秒精确。 */
  function durationText(ms) {
    const n = Number(ms)
    if (!Number.isFinite(n) || n <= 0) return '—'
    return n >= 1000 ? `${(n / 1000).toFixed(1)} ${t('秒')}` : `${Math.round(n)}ms`
  }

  /** 同一家站「长对话比短对话慢多少倍」；两档都有样本才算得出来。 */
  function slowdownRatio(byBucket) {
    if (!byBucket || typeof byBucket !== 'object') return null
    const short = Number(byBucket.short?.ttftMs)
    const long = Number(byBucket.long?.ttftMs)
    if (!Number.isFinite(short) || short <= 0) return null
    if (!Number.isFinite(long) || long <= 0) return null
    return long / short
  }

  // 这两个来源都要在第二行说清楚是哪来的数：真实流量的、退回全档的、还是探针的
  function speedSourceLine(pick) {
    const bucket = pick.bucket ? bucketName(pick.bucket) : ''
    if (pick.source === 'bucket') {
      return `${pick.samples} ${t('次实测请求')}${bucket ? ` · ${bucket}` : ''}`
    }
    if (pick.source === 'real-all') {
      return `${t('实测·未同档')}${bucket ? ` · ${bucket}` : ''}`
    }
    return `${t('探针')} · ${t('只有短请求测试')}`
  }

  // 首字列（TTFS = 等到第一个字花了多久）
  function ttfsCell(candidate) {
    const pick = speedPick(candidate)
    if (!pick) {
      return `<div style="color:var(--faint)" title="${t('既没有真实流量样本，也没有探针结果')}">—</div>`
    }
    const title =
      pick.source === 'probe'
        ? t('探针是 1k 级短请求，只能证明「这个站不慢」；真实长对话的首字会比它慢很多')
        : t('真实流量实测：你自己发出去的请求真正等了多久才等到第一个字')
    // 三档全貌放悬浮：平时只显示选中的那一档数字，想细看再悬停，不占列宽
    const summary = bucketSummaryText(candidate.trafficSpeedByBucket)
    const fullTitle =
      pick.source === 'probe' || !summary ? title : `${title}\n${t('各档首字一般')}：${summary}`
    const lines = [`<div title="${fullTitle}">${durationText(pick.ttftMs)}</div>`]
    lines.push(`<div class="sub">${speedSourceLine(pick)}</div>`)
    // 「越聊越慢」：长对话 ÷ 短对话。看得出是「本来就慢」还是「短档还行、长档崩了」
    const ratio = slowdownRatio(candidate.trafficSpeedByBucket)
    if (ratio && selectedBucketKey() === 'long') {
      lines.push(
        `<div class="sub" title="${t('同一家站：长对话的首字 ÷ 短对话的首字。1.5 倍以内算平稳，3 倍以上说明它扛不住长上下文')}">` +
        `${t('比短对话慢')} ${ratio.toFixed(1)}×</div>`
      )
    }
    if (pick.relMs !== null && pick.relMs > 0) {
      lines.push(`<div class="sub" title="${t('同一轮探针里比最快的那条慢多少：已扣掉本机带宽/链路的公共延迟，跨轮可比')}">+${pick.relMs}ms</div>`)
    }
    return lines.join('')
  }

  // 输出速度列（TPS = 等到第一个字之后，每秒出多少 token）
  function tpsCell(candidate) {
    const pick = speedPick(candidate)
    if (!pick || !pick.tps) {
      return `<div style="color:var(--faint)" title="${t('没有解码速度样本：首字到了但输出 token 太少时算不出来')}">—</div>`
    }
    return (
      `<div title="${t('扣掉首字之后，解码阶段每秒输出的 token 数')}">${pick.tps.toFixed(1)} tok/s</div>` +
      `<div class="sub">${speedSourceLine(pick)}</div>`
    )
  }

  // 可靠度 = 质量 ÷ 快慢；快慢缺失时就是质量本身
  function capturedReliability(candidate) {
    const exp = Number(candidate.experience)
    if (!Number.isFinite(exp) || exp <= 0) return candidate.quality
    return candidate.quality / exp
  }

  const blocks = visibleDecisions.map((decision) => {
    const panelKey = `decision:${decision.modelKey}`
    const isCollapsed = collapsedPanels.has(panelKey)
    const candidates = orderedCandidates(decision)
    // 显示次序偏离后端次序时，后端那套「输在哪个环节」的解释不对应上一行
    const trustedReason = !orderDiffersFromBackend(candidates, decision)
    // 「当前」只有一个口径：网关下一次真的会调的那条供给（后端算出来的 winner）。
    // 谷段原来这里取的是「表格排头」（按谷价重排后的第一行），于是组头写「当前选 X-AI」、
    // 第 1 行 INAI 却挂着「当前」徽章，两个「当前」互相打脸。表格怎么排是展示口径，
    // 「当前」是关于路由的事实，两者必须解耦。
    const slotChosenId = decision.chosenOfferId || null
    // 排头可能不是它：组头必须当场说清楚为什么，否则用户永远怀疑排序坏了。
    // 三种偏离来源：手动顺序（另有徽章）、谷价口径（峰谷不同价）、实测口径（算了缓存命中，
    // 网关按保守口径选站——不假设缓存一定命中，所以两边名次会不同）。原来这里只覆盖了谷价，
    // 「排序口径=实测」时排头≠当前却一个字都不解释，用户只能看到「当前选 X 却在第 7 行」。
    const headDiffers =
      slotChosenId !== null && Boolean(candidates[0]) && candidates[0].offerId !== slotChosenId
    const rebaseReason =
      !headDiffers || decision.manual
        ? ''
        : slotAware
          ? t('表格按谷价排')
          : decisionBasis === 'measured'
            ? t('表格按实测口径排')
            : ''
    const rows = candidates.map((candidate, index) => {
      const badge = decisionState(candidate)
      const isChosen = candidate.offerId === slotChosenId
      // 置顶 = 把这一条直接挪到第一位，并写成完整的手动顺序（网关下一次选站就按它）。
      // 每条「可用」候选都能点，不再只有排头那一行——原来其它行只有 ↑↓，
      // 而 ↑↓ 又只提交后端、不改前端显示，于是「点置顶却不在最上面」。
      // 已经在第一位时按钮变成「取消置顶」：清空手动顺序，回到自动排序。
      const pinned = candidate.routable && Boolean(decision.manual) && index === 0
      const pinButton = candidate.routable
        ? `<button class="ghost tiny${pinned ? ' pinned' : ''}" data-act="pin-top" title="${esc(
            pinned ? t('取消置顶：清空手动顺序，回到自动排序') : t('置顶：把这一条挪到第一位，网关按这个顺序选站'),
          )}">${pinned ? t('取消置顶') : t('置顶')}</button>`
        : ''
      // 拖拽把手：只有「可用」的行能拖。不可信的站被后端强制压在最后，
      // 让它可拖只会得到一个「怎么拖都弹回去」的表格。
      const grip = candidate.routable
        ? `<span class="dec-grip" draggable="true" data-grip="${esc(candidate.offerId)}" title="${esc(
            t('拖动改变顺序，拖完立刻生效'),
          )}" aria-label="${esc(t('拖动改变顺序'))}">${icon('grip')}</span>`
        : ''
      return `
        <tr class="dec-row${isChosen ? ' cheapest' : ''}" data-offer="${esc(candidate.offerId)}">
          <td class="num dec-rank"><span class="dec-handle">${grip}<span class="dec-rank-no">${index + 1}</span></span>${pinButton}</td>
          <td>${esc(candidate.providerName || '—')}${isChosen ? ' <span class="badge ok">当前</span>' : ''}${
            candidate.group || (candidate.upstreamName && candidate.upstreamName !== decision.modelKey)
              ? `<div class="sub">${
                  candidate.group
                    ? `<span class="badge ${groupChipOf(candidate.providerId, candidate.group)}">${groupNameHtml(candidate.group)}</span>`
                    : ''
                }${
                  candidate.upstreamName && candidate.upstreamName !== decision.modelKey
                    ? ` <span class="mono">${esc(candidate.upstreamName)}</span>`
                    : ''
                }</div>`
              : ''
          }</td>
          <td class="num">${ttfsCell(candidate)}</td>
          <td class="num">${tpsCell(candidate)}</td>
          <td class="num">${(() => {
            // 主数字跟着「排序口径 + 当前时段」走，副行写另一口径，两者永远成对出现
            const measured = decisionBasis === 'measured'
            const main = measured
              ? (slotAware && candidate.priceMeasuredOff !== null && candidate.priceMeasuredOff !== undefined
                  ? candidate.priceMeasuredOff
                  : candidate.priceMeasured)
              : (slotAware && candidate.hasOffPeak && candidate.priceOff !== null
                  ? candidate.priceOff
                  : candidate.price)
            const alt = measured ? candidate.price : candidate.priceMeasured
            const altLabel = measured ? t('保守') : t('实测')
            if (main === null || main === undefined) return '—'
            const altLine = alt === null || alt === undefined
              ? ''
              : `<div class="sub" title="${esc(
                  measured
                    ? t('保守：不含缓存折扣，网关选站用的就是这个口径')
                    : t('实测：套上这条供给自己的缓存命中率；只影响这张表，网关仍按保守价选站'),
                )}">${altLabel} ${priceText(alt)}</div>`
            return `<div>${priceText(main)}</div>${altLine}`
          })()}</td>
          <td class="num">${qualityCell(candidate)}</td>
          <td class="num">${sortCell(candidate, index > 0 ? candidates[index - 1] : null, trustedReason)}</td>
          <td class="num">${cacheHitCell(candidate)}</td>
          <td><span class="badge ${badge.cls}">${badge.label}</span>${candidate.statusReason ? `<div class="sub">${esc(candidate.statusReason)}</div>` : ''}</td>
        </tr>`
    }).join('')

    return `
      <div class="table-wrap" data-model="${esc(decision.modelKey)}">
        <div class="group-head">
          <button class="ghost tiny" data-act="toggle-panel" data-panel="${esc(panelKey)}">${isCollapsed ? '▸' : '▾'}</button>
          <span class="model mono">${esc(decision.modelKey)}</span>
          <span class="spread">${decision.chosenProviderName ? `当前选 ${esc(decision.chosenProviderName)}` : '没有可用供给'}</span>
          ${
            slotOf(decision) === 'offpeak'
              ? `<span class="badge ok" title="${esc(
                  t('此刻是谷段：这张表的排序键用谷价（分时段计价的站半价），网关选站也按同一个口径——第 1 行就是它下一次会调的那条'),
                )}">${t('谷价')}</span>`
              : ''
          }
          ${
            rebaseReason
              ? `<span class="sub spread-note" title="${esc(
                  t('这张表的排序键与网关选站用的口径不同，所以第 1 行不一定是它要调的站。「当前」徽章标的那行才是'),
                )}">${esc(rebaseReason)}</span>`
              : ''
          }
          ${
            decision.manual
              ? `<span class="badge warn" title="${esc(t('这张表按手动顺序显示，网关也按它选站'))}">${t('手动顺序')}</span><button class="ghost tiny" data-act="reset-order">恢复自动</button>`
              : ''
          }
        </div>
        ${isCollapsed ? '' : `
        <table>
          <thead><tr>
            <th class="num" style="width:132px" title="${t('拖 ⠿ 把手改顺序：拖到哪一行就是那一名，松手立刻生效（网关下一次选站就按这个顺序）。「置顶」把这一条直接挪到第一位；第一行按钮是「取消置顶」，清空手动顺序回到自动排序')}">#</th><th>站点</th>
            <th class="num" title="${t('TTFS：从发出请求到看见第一个字。数字是「当前选中档」的实测值')}">${t('首字TTFS')}<div class="sub">${t('等第一个字')}</div></th>
            <th class="num" title="${t('TPS：第一个字到了之后，每秒输出多少 token')}">${t('输出速度TPS')}<div class="sub">${t('每秒出多少字')}</div></th>
            <th class="num">价格<div class="sub">${t('每百万 token')}</div></th>
            <th class="num">质量<div class="sub">${t('可靠度 × 快慢')}</div></th>
            <th class="num">排序键<div class="sub">${esc(modeMeta.label)}</div></th><th class="num">命中率<div class="sub">缓存</div></th><th>状态</th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>`}
      </div>`
  }).join('')

  // 「放行可疑供给」放在这一页：它直接决定下面这张表里谁能被选，
  // 放在探针页时要跨页才能改，改完还得回来看效果
  const allowUntrusted = Boolean(state.settings.allowUntrusted)
  // 决策侧重：三档离散选项，用分段控件而不是滑块——滑块让人以为它是连续值，
  // 实际只有三个口径；点一下就到位的按钮也不会有「拖到哪格算哪档」的歧义。
  // 只改排序不改准入：能不能参选由下面的「放行可疑供给」独立控制。
  const modeControl = modes.length
    ? `
      <div class="mode-inline" data-group="mode" title="${esc(modeMeta.desc)}">
        <span class="mode-inline-label">${t('决策侧重')}</span>
        <div class="seg">
          ${modes
            .map(
              (mode) =>
                `<button data-act="set-mode" data-mode="${esc(mode.key)}" class="${mode.key === decisionMode ? 'active' : ''}">${esc(mode.label)}</button>`,
            )
            .join('')}
        </div>
      </div>`
    : ''
  // 「按对话长度看」只影响这一页的显示，不改变谁被选中——选站用的是每次请求自己
  // 的实际大小（后端按请求分档取尺子）。这里给的是「你想用哪种长度的眼睛看这家站」：
  // 首字随对话变长而变慢是常态（实测 50–120k 档 5.3s → 200k 以上 34.9s），不分档
  // 就得拿最短的请求和最长的一起比，谁快谁慢全凭运气。
  const bucketControl = `
    <div class="mode-inline" data-group="speed" title="${t('首字随对话变长而变慢：同一家站短对话 5 秒、长对话 9 秒很常见。选一个长度，首字和输出速度两列都只按这一档显示，横向才有可比性')}">
      <span class="mode-inline-label">${t('按对话长度看')}</span>
      <div class="seg">
        ${['short', 'mid', 'long']
          .map(
            (key) =>
              `<button data-act="set-speed-bucket" data-bucket="${key}" class="${key === selectedBucketKey() ? 'active' : ''}">${t(PROMPT_BUCKET_LABEL[key])}</button>`,
          )
          .join('')}
      </div>
    </div>`
  // 时段状态做成右上角一枚小胶囊：圆点 + 时刻 + 「峰段/谷段」。
  // 长解释（谁按谷价算、网关也按同一口径选站）留给下面的说明段和悬浮提示，
  // 顶栏只留「现在是什么时段」这一个信息，避免半句话挤在两个分段控件后面。
  const slotControl = peakClock
    ? `<span class="phase-pill ${peakState === 'offpeak' ? 'is-off' : 'is-peak'}" title="${esc(
        `${t('峰段：工作日 09-12、14-18；其余时段与周末按谷价')}${peakState === 'offpeak' ? `\n${t('谷段：分时段计价的站按谷价参与比较和选站')}` : ''}`,
      )}"><span class="phase-dot"></span>${t('当前 {time} 处于{slot}', {
        time: peakClock,
        slot: peakState === 'offpeak' ? t('谷段') : t('峰段'),
      })}</span>`
    : ''
  // 排序口径：表格怎么排、网关就调谁，两边共用一个设置（settings.costBasis）
  const basisSwitch = `<button class="with-icon" data-act="decision-basis" aria-pressed="${
    decisionBasis === 'measured'
  }" title="${esc(t('切换排序口径：表格怎么排，网关就按同一口径选站——第 1 行永远是它下一次会调的那条'))}">${icon('swap')}${t('排序口径')}：${
    decisionBasis === 'measured' ? t('实测') : t('保守')
  }</button>`
  const untrustedSwitch = `
    <label class="switch dec-switch" title="${esc(
      t('探针判定可疑（指纹不符 / 输出截断 / 用量虚报 / 评分过期）的站，也按当前排序键正常参与选站'),
    )}">
      <input type="checkbox" id="allow-untrusted" ${allowUntrusted ? 'checked' : ''} />
      <span class="switch-track"><span class="switch-knob"></span></span>
      <span class="switch-text"><b>${t('放行可疑供给')}</b></span>
    </label>
    ${
      allowUntrusted
        ? `<div class="alert" style="margin:0 0 12px;background:var(--warn-soft);border-color:var(--warn-border)">
             <div>
               <div class="name">已放行：可疑的站会正常参与选站</div>
               <div class="desc">它们按当前「决策侧重」排序——质量档下会先比质量；价格档下它们可能排到最前面。快慢由质量里的首字分与速度分折算，不受这个开关影响。如果你更在意输出是否可信，把这个开关关掉。</div>
             </div>
           </div>`
        : ''
    }`
  view.innerHTML = `
    <div class="dec-head">
      <div class="dec-head-main">
        <div class="dec-controls">
          ${modeControl}
          ${modeControl ? '<span class="mode-sep" aria-hidden="true"></span>' : ''}
          ${bucketControl}
        </div>
        <div class="dec-head-right">
          ${basisSwitch}
          <span class="dec-search">
            <input id="decision-search" class="search" type="search" placeholder="搜索模型名…" value="${esc(filters.decision)}" />
            <span class="dec-count">${visibleDecisions.length} / ${decisions.length}</span>
          </span>
          ${slotControl}
        </div>
      </div>
      <div class="dec-head-foot">
        ${untrustedSwitch}
        <button type="button" class="dec-notes-toggle" data-act="dec-notes" aria-expanded="${decisionNotesOpen ? 'true' : 'false'}">排序规则与口径说明<span class="dec-notes-caret"></span></button>
      </div>
      <div class="dec-notes-body" id="decision-notes"${decisionNotesOpen ? '' : ' hidden'}>
        ${liveHitHint()}
        ${decisionBasis === 'measured' ? `<p class="hint">${t('实测口径：按每条供给自己的缓存命中率折算，主数字是「你实际大概会付多少」。表格和网关都按这个口径选站——第 1 行就是它下一次会调的那条。')}</p>` : ''}
        ${slotAware ? `<p class="hint">${t('谷段：排序键用谷价（分时段计价的站半价），价格列显示谷价、副行写峰价。网关选站也走同一口径，所以表格第 1 行就是它下一次会调的那条。')}</p>` : ''}
        <p class="hint">${t('按上方「决策侧重」排序（{mode}），想改「可用」那几条的先后就拖动行首的 ⠿ 把手，或者点「置顶」把它挪到第一位——这两件事都会写成手动顺序，网关下一次选站就按它来。不可信的站不会因为你拖它而排到前面，排序偏好也改不了准入。', { mode: `${modeMeta.label}：${modeMeta.desc}` })}</p>
        <p class="hint">${t('注意：<b>同一个模型在不同站的状态是各自独立的</b>（A 站健康、B 站掉包很正常），所以这里按「站 × 模型」逐条评估，状态下方会写明具体原因。')}</p>
      </div>
    </div>
    ${blocks || (filterText ? searchEmptyHtml('decision') : '')}`
}

// --------------------------------------------------------------- 探针视图

const PROBE_STATUS = {
  healthy: { label: '健康', cls: 'ok' },
  degraded: { label: '结果可疑', cls: 'warn' },
  unstable: { label: '不稳定', cls: 'danger' },
  // 样本不足的失败：不参与路由，但不算「确定坏了」——不该催用户去修
  inconclusive: { label: '证据不足', cls: '' },
  stale: { label: '评分过期', cls: 'warn' },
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

function relTime(iso) {
  if (!iso) return '—'
  const diff = Date.now() - new Date(iso).getTime()
  if (diff < 60000) return t('刚刚')
  if (diff < 3600000) return t('{n} 分钟前', { n: Math.floor(diff / 60000) })
  if (diff < 86400000) return t('{n} 小时前', { n: Math.floor(diff / 3600000) })
  return t('{n} 天前', { n: Math.floor(diff / 86400000) })
}

/** 展开行：把「质量怎么算的」和「为什么判它可疑」摊开给人看。 */
function probeDetailHtml(score) {
  if (!score || score.samples === 0) {
    return `<div class="detail-grid"><div class="detail-line dim">${t('还没探测过，点右侧「探测」跑一次。')}</div></div>`
  }
  const p = score.lastProbe || {}
  const fmt = (v) => (v === null || v === undefined ? '—' : v.toFixed(2))
  const pctv = (v) => (v === null || v === undefined ? '—' : `${Math.round(v * 100)}%`)
  // 完整性公式：只有测过的项参与，权重按剩余项归一（没测出来不惩罚）
  const integrityFormula = (sc) => {
    const parts = [
      { label: t('指纹'), rate: sc.fingerprintRate, weight: 0.5 },
      { label: t('未截断'), rate: sc.truncationRate, weight: 0.3 },
      { label: t('计费正常'), rate: sc.billingRate, weight: 0.2 },
    ].filter((part) => part.rate !== null && part.rate !== undefined)
    if (!parts.length) return t('= 还没有完整性证据')
    const total = parts.reduce((sum, part) => sum + part.weight, 0)
    const text = parts
      .map((part) => `${part.label} ${pctv(part.rate)}×${(part.weight / total).toFixed(2)}`)
      .join(' + ')
    return `= ${text}${parts.length < 3 ? t('（没测到的项不参与）') : ''}`
  }

  const reasons = []
  if (p.fingerprintOk === false) reasons.push(t('指纹不符：要求精确输出固定内容，返回的不是——模型可能被掉包'))
  if (p.truncated === true) reasons.push(t('输出被截断：要求数到 120 没数完，上游压低了 max_tokens'))
  if (p.billedInputInflated === true) reasons.push(t('计费异常：扣掉缓存命中后，上报的输入 token 仍远超实际请求规模'))
  else if (p.billingInflated === true && p.fixedOverheadTokens > 0)
    reasons.push(
      t('固定开销约 {n} token：上报值含缓存部分，这段按缓存价计费，不算多收钱', {
        n: Math.round(p.fixedOverheadTokens),
      }),
    )
  if (p.cacheSuspect === true) reasons.push(t('缓存数据可疑：命中量超过 prompt，或几乎全命中——可能被用来掩盖计费'))
  if (score.availability !== null && score.availability < 0.8)
    reasons.push(t('可用率过低（{pct}）', { pct: pctv(score.availability) }))
  if (score.stale) reasons.push(t('评分已过期：超过有效期没重新探测'))

  return `
    <div class="detail-grid">
      <div>
        <div class="detail-title">${t('质量怎么算出来的')}</div>
        <div class="detail-line">${t('可用率')} <b>${pctv(score.availability)}</b>
          <span class="dim">${t('= 探针 {probe} 次 + 真实流量 {traffic} 次的成功率', {
            probe: score.samples,
            traffic: score.trafficSamples,
          })}</span></div>
        <div class="detail-line">${t('完整性')} <b>${fmt(score.integrity)}</b>
          <span class="dim">${integrityFormula(score)}</span></div>
        <div class="detail-line dim">${t('通过率按 (通过+1)/(样本+1) 平滑：样本少时一次异常只轻微降权，判「结果可疑」另有更严的原始证据规则')}</div>
        ${score.realQualitySamples
          ? `<div class="detail-line">${t('真实响应抽样 {n} 次', { n: score.realQualitySamples })}
              <span class="dim">${t('异常 {detail}', {
                detail:
                  score.realBadRate === null
                    ? t('样本不足，暂不判定')
                    : `${pctv(score.realBadRate)}${t('（空回答 / 计费虚报）')}`,
              })}</span></div>`
          : ''}
        <div class="detail-line">${t('质量')} <b>${fmt(score.quality)}</b>
          <span class="dim">${t('= 可用率 × 完整性，低于 0.8 就不参与路由')}</span></div>
        <div class="detail-line">${t('证据 {n} 个样本', { n: (score.samples || 0) + (score.trafficSamples || 0) })}
          <span class="dim">${t('（探针 {probe} + 真实调用 {traffic}）· 最近一次 {at} · 置信度 {conf}', {
            probe: score.samples || 0,
            traffic: score.trafficSamples || 0,
            at: relTime(score.evidenceAt),
            conf: confidenceLabel(score.confidence),
          })}</span></div>
      </div>
      <div>
        <div class="detail-title">${t('最近一次探测的证据')}</div>
        ${reasons.length
          ? reasons.map((r) => `<div class="detail-line danger">· ${esc(r)}</div>`).join('')
          : `<div class="detail-line dim">${t('各项正常')}</div>`}
        ${p.fingerprintRaw ? `<div class="detail-line mono dim">${esc(t('实际返回：{text}', { text: p.fingerprintRaw }))}</div>` : ''}
        ${p.truncationDetail ? `<div class="detail-line mono dim">${esc(p.truncationDetail)}</div>` : ''}
        ${p.cacheDetail ? `<div class="detail-line mono dim">${esc(t('缓存：{text}', { text: p.cacheDetail }))}</div>` : ''}
        ${p.identityClaim ? `<div class="detail-line dim">${t('模型自述：{claim}（仅供参考——模型经常认错自己，不能当作掉包证据）', { claim: `<b>${esc(p.identityClaim)}</b>` })}</div>` : ''}
        ${p.error ? `<div class="detail-line danger">${esc(t('错误：{msg}', { msg: p.error }))}</div>` : ''}
      </div>
    </div>`
}

/**
 * 探针页空态：没有任何「站点 + 模型」可探测时。
 * 以前这里引用了只存在于比价/决策页的 filterText，且空态用的是 decision 的搜索空态；
 * 探针页没有搜索框，空态应该是「没东西可测」而不是「搜不到」。
 */
function probesEmptyHtml() {
  return `<div class="empty">
    <h3>${t('还没有可探测的模型')}</h3>
    <p>${t('先在「站点」里同步模型列表，并加一个 Key。')}</p>
  </div>`
}

function renderProbes() {
  const view = $('#view-probes')
  const providersWithOffers = state.providers.filter((p) => state.offers.some((o) => o.providerId === p.id))

  if (providersWithOffers.length === 0) {
    view.innerHTML = probesEmptyHtml()
    return
  }

  const interval = Number(state.settings.probeIntervalMinutes) || 0
  const maxAge = Number(state.settings.scoreMaxAgeHours) || 6
  const intervalOptions = [
    [0, '关闭'],
    [30, '30 分钟'],
    [60, '1 小时'],
    [180, '3 小时'],
    [360, '6 小时'],
  ]

  const intro = `
    <div class="card">
      <div style="display:flex;align-items:center;gap:16px;flex-wrap:wrap">
        <div style="flex:1;min-width:240px">
          <div style="font-weight:500">主动探测</div>
          <div class="hint" style="margin:4px 0 0">
            每个模型发 3~5 个请求：指纹 + 计费、截断，必要时再问身份自述、连发两次缓存。结果进入评分，路由据此排除可疑的站。
          </div>
        </div>
        <button class="primary" data-act="probe-all">探测全部（最多 20 个）</button>
      </div>
      <div style="display:flex;align-items:center;gap:20px;flex-wrap:wrap;margin-top:14px;padding-top:12px;border-top:1px dashed var(--border)">
        <label class="field-inline">自动探测
          <select id="probe-interval">
            ${intervalOptions.map(([v, label]) => `<option value="${v}" ${v === interval ? 'selected' : ''}>${label}</option>`).join('')}
          </select>
        </label>
        <label class="field-inline">评分有效期
          <input id="score-age" type="number" min="1" max="72" value="${maxAge}" style="width:68px" /> 小时
        </label>
        <span class="hint" style="margin:0">首字快慢不设上限，统一由「质量」里的快慢按同类站一般值折算</span>
      </div>
      <div class="hint" style="margin-top:8px">
        有效期决定「允许错过几轮探测」：最近一次有效证据（探针或真实调用）超过它就判过期。
        探测间隔不能超过有效期的一半，否则供给会在两轮探测之间整段过期。
      </div>
    </div>`

  const blocks = providersWithOffers.map((provider) => {
    const offers = state.offers.filter((o) => o.providerId === provider.id)
    const rows = offers.map((offer) => {
      const score = state.scores[offer.id]
      const status = PROBE_STATUS[score?.status || 'unknown']
      const hasDetail = score && score.samples > 0
      // 冷却中（额度不足/限流/模型不在分组）单独标出来：可用率看不出问题，
      // 但路由会跳过它。此时不再并排显示「未探测」——那是两回事，容易看串
      const statusCell = score?.blocked
        ? `<span class="badge warn">${esc(blockedLabel(score.blocked))}</span>`
        : `<span class="badge ${status.cls}">${status.label}</span>${
            // 证据量：同样的「健康」，1 个样本和 10 个样本确定性差很多
            score && score.confidence !== 'high'
              ? `<div class="sub">${(score.samples || 0) + (score.trafficSamples || 0)} ${t('样本')}</div>`
              : ''
          }`
      return `
        <tr data-offer="${esc(offer.id)}" ${hasDetail ? 'data-act="toggle-detail" tabindex="0" style="cursor:pointer"' : ''}>
          <td class="mono">${esc(offer.upstreamName)}${offer.group ? ` <span class="badge ${groupChipOf(offer.providerId, offer.group)}">${groupNameHtml(offer.group)}</span>` : ''}${hasDetail ? ' <span style="color:var(--faint);font-size:10px">▾</span>' : ''}</td>
          <td>${statusCell}</td>
          <td class="num">${pct(score?.availability)}</td>
          <td class="num">${pct(score?.fingerprintRate)}</td>
          <td class="num">${pct(score?.truncationRate)}</td>
          <td class="num">${pct(score?.billingRate)}</td>
          <td class="num">${score?.ttftMs ? `${score.ttftMs}ms` : '—'}</td>
          <td style="color:var(--faint)" title="${esc(t('探针：'))}${relTime(score?.lastProbeAt)}">${relTime(score?.evidenceAt)}</td>
          <td class="num"><button class="ghost" data-act="probe">探测</button></td>
        </tr>
        <tr class="detail-row" data-detail-for="${esc(offer.id)}" ${new URLSearchParams(location.search).has('expand') ? '' : 'hidden'}>
          <td colspan="9">${probeDetailHtml(score)}</td>
        </tr>`
    }).join('')

    const panelKey = `probe:${provider.id}`
    const isCollapsed = collapsedPanels.has(panelKey)

    return `
      <div class="table-wrap">
        <div class="group-head">
          <button class="ghost tiny" data-act="toggle-panel" data-panel="${esc(panelKey)}">${isCollapsed ? '▸' : '▾'}</button>
          <span class="model">${esc(provider.name)}</span>
          <span class="count">${offers.length} 个模型</span>
        </div>
        ${isCollapsed ? '' : `
        <table>
          <thead><tr>
            <th>模型</th><th>状态</th>
            <th class="num">可用率</th><th class="num">指纹</th>
            <th class="num">截断</th><th class="num">计费</th>
            <th class="num">TTFT</th><th title="${esc(t('最近一次有效证据（探针或真实调用）'))}">${t('最近证据')}</th><th></th>
          </tr></thead>
          <tbody>${rows}</tbody>
        </table>`}
      </div>`
  }).join('')

  view.innerHTML = `${intro}
    <p class="hint">
      指纹 100% 表示每次都精确返回了要求的内容，低于这个值说明上游可能把请求转给了别的模型。
      截断一栏是「没被截断」的比例，计费一栏是「用量正常」的比例。
    </p>
    ${blocks || probesEmptyHtml()}`
}

// --------------------------------------------------------------- 网关视图

function formatTokens(value) {
  const n = Number(value) || 0
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(n)
}

/** 毫秒 → 「10.17s」/「820ms」：长于 1 秒用秒，短于 1 秒还是毫秒更直观 */
function latencyText(ms) {
  const n = Number(ms)
  if (!Number.isFinite(n) || n <= 0) return '—'
  return n >= 1000 ? `${(n / 1000).toFixed(2)}s` : `${Math.round(n)}ms`
}

let lastCreatedGatewayKey = null

function renderGateway() {
  const view = $('#view-gateway')
  const gateway = state.gateway
  if (!Array.isArray(gateway?.keys)) {
    view.innerHTML = `<div class="empty"><h3>网关未初始化</h3><p>重启 daemon 会自动初始化。</p></div>`
    return
  }

  const baseUrl = `${location.origin}/v1`
  const rootUrl = location.origin
  const routing = state.routing || []
  // ok-cut = 上游交付完毕、客户端先关（DSH 拿到工具调用就断开），内容是完整的，算成功
  const okCount = routing.filter((r) => r.outcome === 'ok' || r.outcome === 'ok-cut').length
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

  const entryCard = `
    <div class="card">
      <div class="card-head">
        <div>
          <h3>网关入口</h3>
          <div class="meta">客户端填这个地址和任意一把 Key，就能访问全部站点</div>
        </div>
      </div>
      <div class="keyrow">
        <span style="width:78px;color:var(--muted)">OpenAI</span>
        <span class="mono grow">${esc(baseUrl)}</span>
        <button class="ghost" data-act="copy-base">复制</button>
      </div>
      <div class="keyrow">
        <span style="width:78px;color:var(--muted)">Anthropic</span>
        <span class="mono grow">${esc(rootUrl)}</span>
        <button class="ghost" data-act="copy-base-anthropic">复制</button>
      </div>
      <div class="keyrow">
        <span style="width:78px;color:var(--muted)">Gemini</span>
        <span class="mono grow">${esc(rootUrl)}</span>
        <button class="ghost" data-act="copy-base-gemini">复制</button>
      </div>
      <div class="hint">Anthropic 客户端会自动拼 /v1/messages，Gemini 客户端会自动拼 /v1beta；三种方言共用同一把 Key</div>
      <div class="badges">
        <span class="badge ${gateway.enabled ? 'ok' : 'warn'}">${gateway.enabled ? '运行中' : '已关闭'}</span>
        <span class="badge">${gateway.keys.length} 把 Key</span>
        <span class="badge">${healthyModels} 条供给可路由</span>
      </div>
    </div>`

  const keyRows = gateway.keys.map((record) => {
    const used = byKey[record.id] || {}
    const total = (used.input || 0) + (used.output || 0)
    return `
      <tr data-gwkey="${esc(record.id)}">
        <td>${esc(record.name)}</td>
        <td class="mono">sk-mapi-••••${esc(String(record.key).slice(-4))}</td>
        <td class="num">${formatTokens(total)}</td>
        <td class="num">${record.monthlyTokenLimit ? formatTokens(record.monthlyTokenLimit) : '不限'}</td>
        <td>
          <button class="ghost" data-act="toggle-gwkey" style="padding:0">
            <span class="badge ${record.enabled ? 'ok' : ''}">${record.enabled ? '启用' : '停用'}</span>
          </button>
        </td>
        <td class="num">
          <button class="ghost" data-act="copy-gwkey">复制</button>
          <button class="ghost" data-act="rotate-gwkey">轮换</button>
          <button class="ghost danger" data-act="del-gwkey">删除</button>
        </td>
      </tr>`
  }).join('')

  const keyBlock = `
    <h3 class="section-title">API Keys</h3>
    <p class="hint">给每个客户端单独一把 Key，用量才能分开统计；哪一把泄露了，单独轮换即可。</p>
    <div class="table-wrap">
      <table>
        <thead><tr>
          <th>名称</th><th>Key</th><th class="num">30 天 token</th>
          <th class="num">月限额</th><th>状态</th><th></th>
        </tr></thead>
        <tbody>${keyRows}</tbody>
      </table>
    </div>
    <form class="inline-form" data-form="add-gwkey"
      style="background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:12px 14px;margin-bottom:20px">
      <input name="name" placeholder="Key 名称，如 Cherry Studio" required style="max-width:300px" />
      <input name="monthlyTokenLimit" type="number" min="0" placeholder="月 token 限额（可空）" style="width:180px" />
      <button type="submit" class="primary">新建 Key</button>
    </form>`

  const logRows = routing.length === 0
    ? `<tr><td colspan="9" style="text-align:center;color:var(--faint);padding:28px">还没有请求经过网关</td></tr>`
    : routing.map((r) => `
        <tr>
          <td style="color:var(--faint)">${fmtDateTime(r.ts)}</td>
          <td>${esc(r.keyName || '—')}</td>
          <td class="mono">${esc(r.model)}</td>
          <td>${r.chosenProviderName ? `${esc(r.chosenProviderName)}${r.chosenGroup ? ` <span class="badge ${r.pool === 'free' ? 'vchip-free' : groupChipOf(r.chosenProviderId, r.chosenGroup)}">${groupNameHtml(r.chosenGroup)}</span>` : ''}` : '<span class="badge danger">全部失败</span>'}</td>
          <td class="num">${r.usage ? formatTokens((r.usage.prompt_tokens || 0) + (r.usage.completion_tokens || 0)) : '—'}</td>
          <td class="num">${r.attempts}</td>
          <td class="num">${r.ttftMs ? `${r.ttftMs}ms` : '—'}</td>
          <td class="num">${r.latencyMs}ms</td>
          <td>${r.outcome === 'ok' ? '<span class="badge ok">成功</span>' : r.outcome === 'ok-cut' ? '<span class="badge ok">已交付 · 客户端先关</span>' : `<span class="badge danger">${esc(r.outcome)}</span>`}</td>
        </tr>`).join('')

  const logBlock = `
    <h3 class="section-title">最近请求</h3>
    <div class="table-wrap">
      <div class="group-head">
        <span class="model">路由决策</span>
        <span class="count">${okCount} / ${routing.length} 成功</span>
      </div>
      <table>
        <thead><tr>
          <th>时间</th><th>Key</th><th>请求模型</th><th>选中站点</th>
          <th class="num">token</th><th class="num">尝试</th><th class="num">首字</th><th class="num">耗时</th><th>结果</th>
        </tr></thead>
        <tbody>${logRows}</tbody>
      </table>
    </div>`

  view.innerHTML = `${createdBanner}${entryCard}${keyBlock}${logBlock}`
}

// --------------------------------------------------------------- 用量视图

let usageRange = 30
let usageData = null

function tokenTotal(row) {
  return (row?.input || 0) + (row?.output || 0)
}

function renderUsage() {
  const view = $('#view-usage')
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

  const seg = `
    <div class="seg">
      ${[7, 30, 90].map((d) => `<button data-range="${d}" class="${d === usageRange ? 'active' : ''}">${d} 天</button>`).join('')}
    </div>`

  const maxTokens = Math.max(1, ...dayEntries.map(([, row]) => tokenTotal(row)))
  const showLabels = dayEntries.length <= 10
  const bars = dayEntries.map(([day, row], index) => {
    const total = tokenTotal(row)
    const height = total ? Math.max(Math.round((total / maxTokens) * 100), 3) : 1
    const label = showLabels || index % 5 === 0 || index === dayEntries.length - 1 ? day.slice(5) : ''
    return `<div class="bar-item ${total ? '' : 'zero'}" title="${day} · ${total} token · ${row.requests || 0} 次请求">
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
        <td class="num">${row.avgTtftMs ? `${row.avgTtftMs}ms` : '—'}</td>
      </tr>`
    }).join('')

  const modelRows = Object.entries(usage.byModel || {})
    .sort((a, b) => tokenTotal(b[1]) - tokenTotal(a[1]))
    .slice(0, 15)
    .map(([model, row]) => `<tr>
      <td class="mono">${esc(model)}</td>
      <td class="num">${row.requests}</td>
      <td class="num">${formatTokens(row.input)}</td>
      <td class="num">${formatTokens(row.output)}</td>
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
        <td class="num">${row.avgLatencyMs ? `${row.avgLatencyMs}ms` : '—'}</td>
      </tr>`
    }).join('')

  const emptyRow = (cols) =>
    `<tr><td colspan="${cols}" style="text-align:center;color:var(--faint);padding:20px">无数据</td></tr>`

  setPageSubFor(
    'usage',
    t('最近 {n} 天 · {req} 次请求 · {tok} token', {
      n: usageRange,
      req: totals.requests,
      tok: formatTokens(tokenTotal(totals)),
    }),
  )

  view.innerHTML = `
    ${seg}
    <div class="hint" style="margin-top:10px">${t('这里只统计走 ManageAPI 网关的请求。DSH 插件直连渠道的用量记在插件自己那边，不混进这张站点表——它没有供给也没有价格，混进来只会让「按站点」多出几个不存在的站。')}</div>
    <div class="stats" style="margin-top:16px">
      <div class="stat"><div class="k">请求数</div><div class="v">${totals.requests}</div></div>
      <div class="stat"><div class="k">输入 token</div><div class="v">${formatTokens(totals.input)}</div></div>
      <div class="stat"><div class="k">输出 token</div><div class="v">${formatTokens(totals.output)}</div></div>
      <div class="stat"><div class="k">错误</div><div class="v">${totals.errors || 0}</div></div>
    </div>

    <h3 class="section-title">按天</h3>
    <div class="card" style="padding:14px 16px 10px">
      <div class="bars">${bars}</div>
      <div class="hint" style="margin-top:8px">柱高按 token 总量，悬停看当天明细。</div>
    </div>

    <h3 class="section-title">按 Key</h3>
    <div class="table-wrap">
      <table>
        <thead><tr><th>Key</th><th class="num">请求</th><th class="num">输入</th><th class="num">输出</th><th class="num">平均首字</th></tr></thead>
        <tbody>${keyRows || emptyRow(5)}</tbody>
      </table>
    </div>

    <h3 class="section-title">按模型</h3>
    <div class="table-wrap">
      <table>
        <thead><tr><th>模型</th><th class="num">请求</th><th class="num">输入</th><th class="num">输出</th><th class="num">平均首字</th></tr></thead>
        <tbody>${modelRows || emptyRow(5)}</tbody>
      </table>
    </div>

    <h3 class="section-title">按站点</h3>
    <div class="table-wrap">
      <table>
        <thead><tr><th>站点</th><th class="num">请求</th><th class="num">输入</th><th class="num">输出</th><th class="num">平均耗时</th></tr></thead>
        <tbody>${providerRows || emptyRow(5)}</tbody>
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
/** 基准价页导入卡的选择：render() 会整页重画，不记住就会跳回第一个站点 */
let benchImportProviderId = ''
let benchImportMode = 'official'
/** 「新增基准价」表单是否展开 */
let benchAddOpen = false

function renderBenchmark() {
  const view = $('#view-benchmark')
  const filterText = filters.benchmark.trim().toLowerCase()
  const entries = Object.entries(state.benchmarks)
    .filter(([key, entry]) => {
      if (!filterText) return true
      return (
        key.toLowerCase().includes(filterText) ||
        String(entry.display || '').toLowerCase().includes(filterText)
      )
    })
    .sort((a, b) => a[0].localeCompare(b[0]))

  // 与本地供给相关的判定：基准 key 被任何一条供给引用（benchmarkKey /
  // modelKey / upstreamName 任一命中）
  const usedKeys = new Set()
  for (const o of state.offers || []) {
    for (const k of [o.benchmarkKey, o.modelKey, o.upstreamName]) {
      if (k) usedKeys.add(String(k).toLowerCase())
    }
  }
  const isRelevant = ([key, entry]) =>
    usedKeys.has(key.toLowerCase()) || String(entry.source || '') === 'manual'
  // 搜索时强制看全部（搜索意图就是找，别再分层）
  const layering = !filterText && !benchShowAll
  let matching = layering ? entries.filter(isRelevant) : entries
  // 相关条目为空时不分层：新用户还没有供给，全部折叠会让页面空白，
  // 看起来像「导入失败」——直接展示全部
  if (layering && matching.length === 0 && entries.length > 0) matching = entries
  const relevantCount = entries.filter(isRelevant).length
  const restCount = entries.length - (layering ? matching.length : relevantCount)

  // 引用计数：这条基准价被几条供给用着。没被引用的条目改了不影响钱，
  // 但最容易变成死数据——摆在表里，别让人猜。
  const usageByKey = new Map()
  for (const offer of state.offers || []) {
    const usedKey = String(offer.benchmarkKey || offer.modelKey || offer.upstreamName || '').toLowerCase()
    if (!usedKey) continue
    if (!usageByKey.has(usedKey)) usageByKey.set(usedKey, new Set())
    usageByKey.get(usedKey).add(offer.providerId)
  }
  const usageCell = (key) => {
    const ids = usageByKey.get(String(key).toLowerCase())
    if (!ids || ids.size === 0) {
      return '<span style="color:var(--faint)" title="没有任何供给引用这条基准价">未引用</span>'
    }
    const names = [...ids].map((id) => state.providers.find((p) => p.id === id)?.name || id).join('、')
    return `<span title="${esc(names)}">${ids.size}</span>`
  }

  // 币种的真源是站点卡片上的「报价币种」，不是这张表。
  // 一条基准价可能被多个站引用：只有当「各站声明不一致」或「没有任何站引用」
  // 时，才需要人来定；其余情况显示成只读标签，免得随手改错差一个汇率。
  const declaredCurrenciesOf = (key) => {
    const ids = usageByKey.get(String(key).toLowerCase())
    const set = new Set()
    for (const id of ids || []) {
      const c = state.providers.find((p) => p.id === id)?.priceCurrency
      if (c === 'CNY' || c === 'USD') set.add(c)
    }
    return set
  }
  const currencyCell = (key, entry) => {
    const declared = declaredCurrenciesOf(key)
    const ids = usageByKey.get(String(key).toLowerCase())
    const refs = ids?.size || 0
    const source = String(entry.source || 'manual')
    const shown = entry.currency || 'USD'
    // 只有一种情况给下拉：手填的条目、没有任何站引用它（比如刚手写的新价）。
    // 其余一律只读——币种的真源是站点卡片上的「报价币种」，这里多一个下拉，
    // 就等于让人在两张表上各改一次，早晚不一致。
    // 脏数据（表里存的币种和站点声明不一致）也不靠人点下拉修：标黄提示，
    // 下次「校准为原价」会按站点声明写回。
    const editable = declared.size === 0 && refs === 0 && source === 'manual'
    if (editable) {
      return `<select data-field="currency" style="width:70px" title="${esc(t('手填条目，没有站点可依，币种由你定'))}">
          <option value="USD" ${shown !== 'CNY' ? 'selected' : ''}>USD</option>
          <option value="CNY" ${shown === 'CNY' ? 'selected' : ''}>CNY</option>
        </select>`
    }
    const names = [...(ids || [])]
      .map((id) => state.providers.find((p) => p.id === id)?.name || id)
      .join('、')
    const mismatched = declared.size >= 1 && !declared.has(shown)
    const title = mismatched
      ? t(
          '这条存的币种是 {shown}，但引用它的站点（{names}）声明的是 {c}。先点「校准为原价」按站点声明写回，别在这里手改。',
          { shown, names, c: [...declared].join(' / ') },
        )
      : declared.size === 1
        ? t('跟站点声明一致：{names} 的报价币种就是它。要改去站点卡片改「报价币种」。', { names })
        : refs === 0
          ? t('没有供给引用它，币种沿用导入时的站点声明（{c}），不影响任何价格', { c: shown })
          : t('引用它的站点（{names}）还没声明报价币种，这里沿用导入时的 {c}；去站点卡片声明后会自动对齐', {
              names,
              c: shown,
            })
    const faint = refs === 0 ? 'color:var(--faint)' : ''
    const warn = mismatched ? 'color:var(--warn);text-decoration:underline dotted' : ''
    return `<span class="mono" style="${faint};${warn}" title="${esc(title)}">${esc(shown)}</span>`
  }

  // 来源值的展示友好化（来源是低频诊断信息，降为模型列的小字，省一列宽度）。
  // imported: 带站点名——「从站导入」不说是哪个站，用户对不上号
  const sourceLabel = (source) => {
    const s = String(source || 'manual')
    if (s === 'manual') return ''
    if (s === 'seed') return t('内置')
    if (s.startsWith('reference:')) return t('参考价 · {source}', { source: s.slice('reference:'.length) })
    if (s.startsWith('imported:')) {
      const pid = s.slice('imported:'.length)
      return t('从站导入 · {name}', { name: state.providers.find((p) => p.id === pid)?.name || pid })
    }
    return s
  }

  const rows = matching.map(([key, entry]) => {
    // 次要信息合并成一行小字（显示名 · 来源），避免两行堆在 key 底下
    const extras = []
    const display = String(entry.display || '')
    if (display && display !== key) extras.push(display)
    const src = sourceLabel(entry.source)
    if (src) extras.push(src)
    return `
    <tr data-benchmark="${esc(key)}">
      <td class="mono">
        ${esc(key)}
        ${extras.length ? `<div class="sub" style="color:var(--faint)">${esc(extras.join(' · '))}</div>` : ''}
      </td>
      <td class="num"><input type="number" step="0.001" placeholder="—" value="${entry.in ?? ''}" data-field="in" /></td>
      <td class="num">
        <input type="number" step="0.001" placeholder="—" value="${entry.out ?? ''}" data-field="out" />
        ${
          entry.out === null || entry.out === undefined
            ? '<div class="sub" style="color:var(--warn)" title="缺输出价，综合成本会偏低">缺输出价</div>'
            : ''
        }
      </td>
      <td class="num" style="white-space:nowrap">
        <input type="number" step="0.001" placeholder="入" value="${entry.offPeakIn ?? ''}" data-field="offPeakIn" style="width:62px" title="空闲时段输入价（如 DeepSeek 半价时段），没有就留空" />
        <input type="number" step="0.001" placeholder="出" value="${entry.offPeakOut ?? ''}" data-field="offPeakOut" style="width:62px" title="空闲时段输出价" />
      </td>
      <td>${currencyCell(key, entry)}</td>
      <td class="num">${usageCell(key)}</td>
      <td class="num"><button class="ghost tiny" data-act="del-benchmark" title="删除这条基准价">×</button></td>
    </tr>`
  }).join('')

  // 选中的站点要跨重画保留：导入/校准之后 state 一变就 render()，
  // 下拉如果每次都回到第一项，用户会以为「站点被自动换成了秋」
  const importProviderId = state.providers.some((p) => p.id === benchImportProviderId)
    ? benchImportProviderId
    : state.providers[0]?.id || ''
  const providerOptions = state.providers
    .map(
      (p) =>
        `<option value="${esc(p.id)}" ${p.id === importProviderId ? 'selected' : ''}>${esc(p.name)}</option>`,
    )
    .join('')

  view.innerHTML = `
    <p class="hint">${t('基准价是「倍率」的换算参照：倍率供给的价格 = 基准价 × 倍率。币种跟站点卡片上的「报价币种」走——导入前先把它设好，没设就不让导入。')}</p>
    <p class="hint">${t('谷价（空闲时段价）填了才有用：比价页会在峰价下面多一行「谷」，并按官方时段标出现在是峰还是谷。峰段：工作日 09-12、14-18；其余时段与周末按谷价。留空就只按峰价算。')}</p>
    <div class="card">
      <div class="inline-form" style="border-top:none;margin-top:0;padding-top:0">
        <select id="import-provider" style="max-width:210px">${providerOptions || '<option value="">还没有站点</option>'}</select>
        <select id="import-mode" style="max-width:186px" title="${t('官方价＝读该站的可用渠道/模型广场；已填价＝抄这个站现在填的价格')}">
          <option value="official" ${benchImportMode === 'official' ? 'selected' : ''}>${t('官方价（只补空缺）')}</option>
          <option value="offers" ${benchImportMode === 'offers' ? 'selected' : ''}>${t('该站已填价（覆盖）')}</option>
        </select>
        <button id="btn-benchmark-import" ${state.providers.length ? '' : 'disabled'}>${t('导入')}</button>
        <span style="flex:1"></span>
        <button class="ghost tiny" data-act="bench-rebuild" title="${t('把「广场/渠道/从站导入」这三种来源的条目按站点原价重算：历史数据里存的是乘过倍率之后的折后价，会让倍率供给被打两次折')}">${t('校准为原价')}</button>
        <button id="btn-seed-benchmark" class="ghost tiny" title="${t('没有任何站点能读到价目表时的兜底：工具内置的一份官方价')}">${t('内置参考价兜底')}</button>
        <button class="ghost tiny" data-act="bench-add-toggle" title="${t('某个模型没有任何站点提供价目表时，手动补一条参照价')}">${benchAddOpen ? '−' : '＋'} ${t('新增基准价')}</button>
      </div>
      ${
        benchAddOpen
          ? `<div class="inline-form" style="margin-top:8px">
        <input id="add-bench-key" placeholder="${t('模型名（如 deepseek-v4-pro）')}" style="max-width:260px" />
        <input id="add-bench-in" type="number" step="0.001" placeholder="${t('输入价')}" style="width:110px" />
        <input id="add-bench-out" type="number" step="0.001" placeholder="${t('输出价')}" style="width:110px" />
        <select id="add-bench-currency" title="${t('这条基准价的数字用什么币种写，必选')}">
          <option value="">${t('选币种')}</option>
          <option value="CNY">CNY ¥</option>
          <option value="USD">USD $</option>
        </select>
        <button id="btn-add-benchmark" class="ghost tiny">${t('保存')}</button>
        <span class="hint" style="margin:0">${t('币种必选：没有站点可继承时按你选的算，选错差一个汇率（约 6.7 倍）')}</span>
      </div>`
          : ''
      }
      <p class="hint" style="margin:10px 0 0">
        ${t('<b>导入</b>：「官方价」只补空缺、不动你已有的条目；「已填价」用这个站现在填的价格整体覆盖同名条目。<br />')}
        ${t('<b>校准为原价</b>：只改「广场 / 渠道 / 从站导入」这三种来源，手填与参考价不动。<br />')}
        ${t('<b>内置参考价兜底</b>：工具内置的官方价（截至 {asOf}），价格常变，务必核对。', {
          asOf: esc(state.reference?.asOf || '—'),
        })}
      </p>
    </div>
    <div class="toolbar" style="margin:18px 0 10px">
      <input id="benchmark-search" class="search" type="search" placeholder="搜索模型名…" value="${esc(filters.benchmark)}" />
      <span class="hint" style="margin:0">${layering ? t('{n} 条与本地供给相关 · 共 {total} 条', { n: matching.length, total: entries.length }) : t('共 {n} 条', { n: entries.length })}</span>
      <span style="flex:1"></span>
      <label class="field-inline" title="${t('手改这个数字会切成手动汇率，自动任务不再覆盖')}">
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
          <th class="num">谷价（入 / 出）</th>
          <th>币种</th><th class="num">引用</th><th></th>
        </tr></thead>
        <tbody>${rows || `<tr><td colspan="7" style="color:var(--faint);text-align:center;padding:24px">${filterText ? `${t('没有匹配的模型，清除搜索再看看')} <button class="ghost tiny" data-act="clear-search" data-scope="benchmark">${t('清除搜索')}</button>` : t('还没有基准价')}</td></tr>`}</tbody>
        ${
          layering && restCount > 0
            ? `<tr><td colspan="7" style="text-align:center;padding:10px;border-top:1px dashed var(--border)">
                 <button class="ghost tiny" data-act="bench-show-all">${t('显示其余 {n} 条（未匹配本地供给）', { n: restCount })}</button>
               </td></tr>`
            : benchShowAll && !filterText && relevantCount < entries.length
              ? `<tr><td colspan="7" style="text-align:center;padding:10px;border-top:1px dashed var(--border)">
                   <button class="ghost tiny" data-act="bench-show-all">${t('收起，只看与本地供给相关的 {n} 条', { n: relevantCount })}</button>
                 </td></tr>`
              : ''
        }
      </table>
    </div>`
}

// --------------------------------------------------------------- 监控视图

let monitorData = null
let monitorDays = 7
/** 上一次拉 /api/monitor 的错误。有值且没数据时页面显示内联错误 + 重试，不再自动重试。 */
let monitorError = null
/** 分组胶囊被展开的站点 id；默认只露 6 个胶囊，点「还有 N 个」展开 */
const expandedGroups = new Set()
/** 花费卡时间段：today / week / month */
let spendRange = 'today'
// 花费时间段见文件前部 spendRange（这里只在事件处理里赋值）
/** 概览图选中项：'ALL' 看总体，或某个 providerId 只看该站 */
let chartSite = 'ALL'
let monitorLoading = false
/** 公告面板当前选中的站点；'all' = 不分站。切站点只重渲染，不重新拉数据 */
let noticeSite = 'all'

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
 * 余额概览：左轴余额折线（带面积），右轴每日花费柱。
 * 两个量级差得远（余额几十块、花费几毛），共用一根轴的话柱子会贴地看不见。
 */
/**
 * 概览图：单站模式 / 全部模式。
 *
 * 折线永远只有一条（余额），柱子按选择切换：
 *   selected === 'ALL'  → 折线=各站余额合计，柱子=各站花费堆叠（每站一色）
 *   否则                → 折线=该站余额，柱子=该站每日花费（单色淡填充）
 *
 * 只有一条折线是刻意的：多站余额叠在一起时，小站的线会被压到贴地、
 * 互相穿插，看不出任何东西（实测 5 个站就糊成一片）。想看单站切过去，
 * 轴刻度会跟着缩放到该站的量级。
 */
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

function feedAlertRow(row) {
  const dot = row.level === 'danger' ? 'red' : row.level === 'warn' ? 'yellow' : ''
  return `<div class="monitor-feed-row ${row.readAt ? 'read' : ''}">
    <span class="dot ${dot}"></span>
    <div class="monitor-feed-body">
      <div class="monitor-feed-title">${esc(row.title)}</div>
      ${row.detail ? `<div class="monitor-feed-detail">${esc(row.detail)}</div>` : ''}
      <div class="monitor-feed-meta">${esc(row.providerName || '')} · ${agoText(row.at)}</div>
    </div>
  </div>`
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
  { key: 'd7', label: '近7天' },
  { key: 'd30', label: '近30天' },
]

/**
 * 花费 KPI 卡：站点账单 / 时间段切换。
 *
 * 只显示一个数字——站点自己的账单。「模型消费」（token × 单价估算）不再展示：
 * 网关侧缺 26% 的 token、上游 cached 字段也不可靠，拿它乘单价得不到能和钱包
 * 对上的数，摆出来只会误导。
 */
function spendStat(range) {
  const estimate = monitorData?.spendSummary?.[range] || { estimated: 0, actual: 0 }
  // 老版本 daemon 只有 week/month 两档，给新档位兜底（同上），标签也跟着回退成「本周/本月」
  const legacyRange = { d7: 'week', d30: 'month' }[range]
  const site = monitorData?.siteSpend?.[range] || (legacyRange ? monitorData?.siteSpend?.[legacyRange] : null) || null
  const labels = spendRangeLabels(monitorData?.siteSpend)
  const label = labels[range] || '今天'
  const seg = `<span class="spend-range">${SPEND_RANGES.map(
    (r) => `<button class="${r.key === range ? 'is-on' : ''}" data-spend-range="${r.key}">${t(labels[r.key] || r.label)}</button>`,
  ).join('')}</span>`

  // 「实际消费」只有站点账单一个来源：站点自己按天算的账。
  // 网关侧的 token 估算缺 26% 的 token、上游 cached 字段也不可靠，
  // 拿它乘单价得到的数永远和钱包对不上——所以不做展示，只留作内部参考。
  // 站点账单金额是站点货币单位；按 1:1 充值口径它同时就是人民币近似值，
  // 这里直接按「站点货币 → 人民币」用站点单价折一次（默认 1）。
  const hasSite = site && site.providers > 0
  const siteCny = hasSite ? site.actual * siteUnitPriceForTotal() : 0
  const actualHtml = hasSite
    ? `<b class="spend-actual">${priceSym()}${money(dispPrice(siteCny))}</b>`
    : `<b class="spend-actual spend-muted">${t('读不到账单')}</b>`
  // 截止时刻：今天的账单还在涨，采集每 30 分钟一轮，不标「截至」会被当成实时值。
  // 只在「今天」这一档显示——近 7 / 近 30 天是历史区间，不存在滞后问题。
  const fetchedAt = range === 'today' ? latestSiteFetchedAt() : null
  const asOf = fetchedAt ? t('截至 {time}', { time: fmtTimeOnly(fetchedAt) }) : ''
  const truncated = range === 'today' && site?.anyTruncated
  const parts = [hasSite ? t('{n} 个站点账单', { n: site.providers }) : t('站点未提供账单接口或令牌无效')]
  if (asOf) parts.push(asOf)
  if (truncated) parts.push(t('有明细未拉全'))
  const hint = parts.join(' · ')

  return {
    // 「真实花费」标成强调色：这个数字是站点自己算的账，不是估算，值得一眼分辨
    kHtml: `<span class="k-em">${t('真实花费')}</span> · ${t(label)}`,
    // 悬停说明：这个数字的来历容易被误读（尤其和「网关用量核对」放一起时），
    // 所以直接讲清楚它是什么、不是什么
    kHint: [
      t('数字直接来自站点自己的账单接口，按天汇总，不是本地估算。'),
      t('只有当站点开放用量接口、且填了有效令牌时才有数；读不到显示「读不到账单」，不会拿估算顶替。'),
      t('它包含这个站当天的全部消耗，包括探针自检产生的请求。'),
      t('和历史某天对不上时，是因为账单可回溯，而本工具只会保留最近 45 天。'),
    ].join('|'),
    // 时间段切换单独一行：和金额挤在一行时，窄卡片会把「今天/本周/本月」
    // 压成竖排（每个字一行）
    vHtml: `${actualHtml}<span class="spend-range-row">${seg}</span>`,
    sub: hint,
    // 「N 个站点账单 · 截至 HH:mm」比其它卡的副文案长，单行会被截断在「截至」前
    subWrap: true,
    ic: 'receipt',
    tint: 'tint-warn',
  }
}

/**
 * 汇总站点账单时用的单价：站点自己填的 → 全局默认 → 1。
 * 与 spendFactorOf 不同：这里账单已经是「站点货币」，直接乘单价就是人民币，
 * 不再和市场汇率比（账单不是按美元定价的估算值）。
 */
function siteUnitPriceForTotal() {
  const explicit = Number(state?.settings?.defaultUnitPrice)
  if (Number.isFinite(explicit) && explicit > 0) return explicit
  return 1
}

/** 当天账单里最晚的一次拉取时刻，用于「截至 HH:mm」 */
function latestSiteFetchedAt() {
  const byProvider = monitorData?.siteSpend?.byProvider || {}
  let latest = null
  for (const row of Object.values(byProvider)) {
    const t = row?.todayFetchedAt
    if (t && (!latest || String(t) > String(latest))) latest = t
  }
  return latest
}

/** 只显示时分（HH:mm），日期在同一屏里没有意义 */
function fmtTimeOnly(iso) {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return '—'
  const pad = (n) => String(n).padStart(2, '0')
  return `${pad(d.getHours())}:${pad(d.getMinutes())}`
}

function renderMonitor() {
  const view = $('#view-monitor')
  if (!view) return

  if (!monitorData) {
    // 失败后不再自动重试：render() 会被自动刷新、切页、改设置反复调到，
    // 以前这里每调一次就发一次请求，接口挂了就是「请求 → 失败 toast → 再请求」的死循环。
    // 现在只有用户点「重试」或显式刷新才会再发。
    if (monitorError) {
      view.innerHTML = `<div class="empty">
        <h3>${t('监控数据读取失败')}</h3>
        <p>${esc(monitorError)}</p>
        <button class="primary" data-act="retry-monitor">${icon('refresh')}${t('重试')}</button>
      </div>`
      return
    }
    if (!monitorLoading) void loadMonitor()
    view.innerHTML = `<div class="empty"><h3>正在读取监控数据…</h3><p>第一次打开会现采一轮，稍等一下。</p></div>`
    return
  }

  const data = monitorData
  const kpi = data.kpi || {}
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

  // ---------------------------------------------------------------- KPI
  // 站点页只留「管理」要用的三个数：余额趋势与花费已经挪到概览，
  // 两个页面各显示一份只会让人对不上数。
  const kpiItems = [
    {
      k: '站点',
      v: `${kpi.withBalance ?? 0}/${kpi.providerCount ?? providers.length}`,
      sub: '有余额数据',
      ic: 'servers',
      tint: 'tint-muted',
    },
    {
      k: '24 小时变动',
      v: kpi.rateChanges24h ?? 0,
      sub: '倍率 / 价格',
      ic: 'swap',
      tint: 'tint-muted',
    },
    {
      k: '未读告警',
      v: kpi.unreadAlerts ?? 0,
      sub: t('上次同步 {ago}', { ago: agoText(kpi.lastRunAt) }),
      ic: 'alert',
      tint: (kpi.unreadAlerts ?? 0) > 0 ? 'tint-warn' : 'tint-muted',
    },
  ]

  const kpiHtml = `<div class="stats monitor-kpi">${kpiItems
    .map(
      (item) => `<div class="stat">
        <div class="stat-main">
          <div class="k"${item.kHint ? ` data-hint="${esc(item.kHint)}"` : ''}>${item.kHtml ?? esc(item.k)}</div>
          <div class="v">${item.vHtml ?? esc(item.v)}</div>
          ${item.sub ? `<div class="sub${item.subWrap ? ' sub--wrap' : ''}">${esc(item.sub)}</div>` : ''}
        </div>
        <div class="stat-icon ${item.tint}">${icon(item.ic)}</div>
      </div>`,
    )
    .join('')}</div>`

  // 余额趋势与实时流量已经挪到「概览」：站点页只留站点卡片与同步记录\n\n  // ------------------------------------------------------------ 站点卡
  // 版式照 upstream-ops 的渠道卡：头行（站名 + 类型 + 时间/外链）、三格统计、
  // 两格「阈值·状态 / 上次同步」、分组 chips、底部动作按钮。
  const siteCards = (data.balanceByProvider || [])
    .map((row) => {
      const prov = (state.providers || []).find((p) => p.id === row.providerId) || {}
      const kindLabel = ID_PROVIDER_KIND[prov.kind]
      const badge = balanceBadge(row.balance, row.threshold)
      const currency = row.currency || 'CNY'
      const balanceText = row.balance === null ? '—' : `${esc(currency)} ${money(row.balance)}`
      const thresholdText = row.threshold === null ? t('未设阈值') : `${esc(currency)} ${money(row.threshold)}`
      const groups = row.groups || []
      // 变动流只有分组名 + 倍率，没有模型归属 → 厂商不可知，不猜；
      // 倍率 0 的分组就是免费池，用免费色（与站点卡「免费 N」标记一致）
      const groupChips = groups
        .slice(0, 6)
        .map((g) => `<span class="group-chip static ${g.rate === 0 ? 'vchip-free' : ''}" title="${esc(g.name)}">${groupNameHtml(g.name)}${typeof g.rate === 'number' ? ` <span class="ratio-tone ${ratioToneClass(g.rate)}">×${g.rate}</span>` : ''}</span>`)
        .join('')
      const more = groups.length > 6
        ? `<span class="hint">${t('还有 {n} 个', { n: groups.length - 6 })}</span>`
        : ''
      return `<div class="monitor-site">
        <div class="prov-head">
          <div class="prov-id">
            <b>${esc(row.name)}</b>
            ${kindLabel ? `<span class="badge">${esc(kindLabel)}</span>` : ''}
          </div>
          <div class="prov-head-right">
            ${siteLinkOf(prov) ? `<a class="icon-btn" href="${esc(siteLinkOf(prov))}" target="_blank" rel="noreferrer" title="${t('打开站点')}">${icon('external')}</a>` : ''}
          </div>
        </div>
        <div class="prov-tiles">
          <div><span class="k">${t('余额')}</span><b>${balanceText}</b></div>
          <div><span class="k">${t('模型价')}</span><b>${row.modelCount === null ? '—' : row.modelCount}</b></div>
          <div><span class="k">${t('分组')}</span><b>${groups.length}</b></div>
        </div>
        <div class="prov-tiles prov-tiles--2">
          <div><span class="k">${t('阈值 · 状态')}</span><b><span>${thresholdText}</span>${badge}</b></div>
          <div><span class="k">${t('上次同步')}</span><b>${agoText(row.at)}</b></div>
        </div>
        <div class="monitor-site-groups">${groupChips || `<span class="hint">${t('还没读到分组倍率')}</span>`}${more}</div>
        <div class="prov-actions">
          <button data-monitor-provider="${esc(row.providerId)}">${icon('refresh')} ${t('同步这个站')}</button>
          ${siteLinkOf(prov) ? `<a class="link-btn" href="${esc(siteLinkOf(prov))}" target="_blank" rel="noreferrer">${icon('external')} ${t('打开站点')}</a>` : ''}
        </div>
      </div>`
    })
    .join('')

  // 同步设置不单独占一行，挂在「站点余额与分组」的卡片头上——
  // 它和下面那排站点卡是同一件事：改完间隔/阈值，顺手就在这儿点「立即同步」。
  const syncPanel = syncPanelHtml(data)
  const syncActions = syncActionsHtml()

  const sitesCard = `
    <div class="sites-section">
      <div class="monitor-sites" id="monitor-sites-host"></div>
    </div>`

  // -------------------------------------------------------- 告警 / 公告
  // 两栏等高、各自内部滚动：公告动辄几百字，摊在页面流里会把下面所有卡片顶到几屏之外。
  const allAlerts = data.alerts || []
  const allAnnouncements = data.announcements || []

  const alertsCard = `
    <div class="card monitor-feed-card">
      <div class="card-head">
        <h3>告警动态</h3>
        <div class="monitor-head-actions">
          <span class="hint">${t('{n} 条未读', { n: kpi.unreadAlerts ?? 0 })}</span>
          <button class="ghost tiny" data-act="monitor-read-alerts">全部已读</button>
        </div>
      </div>
      <div class="monitor-feed-scroll">
        ${allAlerts.length
          ? allAlerts.map(feedAlertRow).join('')
          : '<div class="empty small"><p>还没有告警。余额低于阈值、倍率变化、同步失败都会记在这里。</p></div>'}
      </div>
    </div>`

  // 公告按站点分组：顶部一排站点胶囊，下面只显示这一家的公告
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
    <div class="card monitor-feed-card">
      <div class="card-head">
        <h3>上游公告</h3>
        <div class="monitor-head-actions">
          <span class="hint">${t('{n} 条未读', { n: shownUnread })}</span>
          <button class="ghost tiny" data-act="monitor-read-announcements">全部已读</button>
        </div>
      </div>
      ${noticeGroups.length ? `<div class="monitor-notice-tabs">${noticeTabs}</div>` : ''}
      <div class="monitor-feed-scroll">
        ${noticeRows || '<div class="empty small"><p>还没有读到公告。多数站点是公共接口，加了站点就会自动拉。</p></div>'}
      </div>
    </div>`

  // ---------------------------------------------------------- 同步记录
  // 版式：标题下面一行说明（只读站点数据），表格四列「时间/站点/耗时/结果」，
  // 失败行的错误原文跟在徽章后面单行截断——整排失败通常就是令牌过期。
  const runRows = (data.runs || [])
    .map(
      (run) => `<div class="runs-row">
        <span class="runs-time">${fmtDateTime(run.at)}</span>
        <span class="runs-site">${esc(run.providerName || '')}</span>
        <span class="runs-ms num">${costDuration(run.ms)}</span>
        <span class="runs-result">${
          run.ok
            ? '<span class="badge runs-badge ok">成功</span>'
            : `<span class="badge runs-badge danger">失败</span><span class="runs-error" title="${esc(
                run.error || '',
              )}">${esc(run.error || '')}</span>`
        }</span>
      </div>`,
    )
    .join('')

  // 同步设置不单独占一行，挂在「站点余额与分组」的卡片头上——
  // 它和下面那排站点卡是同一件事：改完间隔/阈值，顺手就在这儿点「立即同步」。

  const runsCard = runRows
    ? `<div class="card runs-card">
        <div class="runs-head">
          <div>
            <h3>同步记录</h3>
            <p class="runs-sub">只读站点公开 / 后台数据，不打真实对话请求</p>
          </div>
          <span class="hint">${t('最近 {n} 次', { n: data.runs.length })}</span>
        </div>
        <div class="runs-table">
          <div class="runs-row runs-row--head">
            <span>时间</span><span>站点</span><span>耗时</span><span>结果</span>
          </div>
          ${runRows}
        </div>
        <p class="runs-foot">余额要走站点后台接口，得先在站点卡上填「令牌」；令牌过期时这里会整排失败。</p>
      </div>`
    : ''

  setPageSubFor(
    'monitor',
    data.kpi?.lastRunAt ? t('上次同步 {ago}', { ago: agoText(data.kpi.lastRunAt) }) : '还没有同步过',
  )
  view.innerHTML = `
    ${kpiHtml}
    ${sitesCard}
    <div class="monitor-cols monitor-cols--feed">${alertsCard}${announcementsCard}</div>
    ${runsCard}`

  // 站点卡与「添加站点」表单复用站点页的那一套，避免两处各写一份
  const sitesHost = $('#monitor-sites-host')
  if (sitesHost) sitesHost.innerHTML = providersHtml({ withForm: false, panel: syncPanel, actions: syncActions })
  bindSiteSearch()
}

async function loadMonitor(days = monitorDays) {
  if (monitorLoading) return
  monitorLoading = true
  monitorError = null
  try {
    monitorData = await api('GET', `/api/monitor?days=${days}`)
    monitorDays = Number(days) || 7
  } catch (error) {
    // 只记一次错误：页面据此显示内联错误与「重试」，不再自动重发请求
    monitorError = error?.message || String(error)
    toast(monitorError, true)
  } finally {
    monitorLoading = false
  }
  if (activeTab === 'monitor') {
    renderMonitor()
    translateDom($('#view-monitor') || document.body)
  } else {
    dirtyTabs.add('monitor')
  }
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
 * 带 url 的项点击打开 url；其余 qq / email 点击复制，http(s) 点击打开链接。value 留空则该项不显示。
 */
const QQ_GROUP_URL =
  'https://qm.qq.com/q/C5dCg2ZL4k'
const CONTACTS = [
  { type: 'github', label: 'GitHub', value: 'https://github.com/ZYH1207/ManageAPI', desc: '源码与更新' },
  { type: 'blog', label: '博客', value: 'https://zyh1207.github.io/', desc: '使用笔记与踩坑记录' },
  { type: 'qq', label: 'QQ 群', value: '361801207', url: QQ_GROUP_URL, desc: '问题交流' },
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
      if (c.url) {
        const external = /^https?:\/\//i.test(c.url)
        return `
      <a class="contact-card" href="${esc(c.url)}"${external ? ' target="_blank" rel="noopener"' : ''}>
        <span class="contact-icon"><svg viewBox="0 0 24 24">${CONTACT_ICONS[c.type] || CONTACT_ICONS.link}</svg></span>
        <span class="contact-text">
          <b>${esc(c.label)}</b>
          <span>${esc(c.desc || c.value)}</span>
        </span>
      </a>`
      }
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
      document.querySelector('[data-act="toggle-sidebar"]')?.setAttribute('aria-expanded', 'false')
    }
  } catch {
    /* 隐私模式下 localStorage 可能不可用 */
  }
})()

const TABS = ['overview', 'monitor', 'free', 'pricing', 'decision', 'probes', 'gateway', 'usage', 'benchmark']

/** 折叠状态：'provider:xxx' / 'pricing:模型名' / 'probe:站点id' */
const collapsedPanels = new Set()

/** 站点卡的搜索与分页（站点多了以后一屏放不下） */
let siteQuery = ''
let sitePage = 1
const SITE_PAGE_SIZE = 9

/** 免费页当前栏：'relay'（中转站免费模型）| 'platform'（平台积分） */
let freePane = 'relay'

/** 平台侧「手动添加」表单是否展开 */
let platformFormOpen = false

/** 正在等待授权的平台：{ platformId, authUrl, startedAt, elapsedMs, reason } */
let platformConnectPending = null
/** 取消标记：点「取消」后让轮询循环自己退出 */
let connectCancelled = false

/** 搜索框内容 */
const filters = { pricing: '', decision: '', benchmark: '' }

// 决策页「按对话长度看」的档位。放在模块级而不是 render 里：切页签回来还记得，
// 也不会因为每次 render 重置。默认「长对话」——长会话正是首字最贵、最需要看清的那一档。
const decisionView = { speedBucket: 'long' }

const TAB_META = {
  overview: { title: '概览', sub: '当前状态一眼看完' },
  monitor: { title: '站点', sub: '站点卡片、余额与同步记录' },
  free: { title: '免费', sub: '免费额度与平台积分，不参与付费比价' },
  pricing: { title: '比价', sub: '同一模型跨站对比' },
  decision: { title: '智能决策', sub: '候选排序与手动调整' },
  probes: { title: '探针', sub: '指纹 / 截断 / 计费 / 缓存' },
  gateway: { title: '网关', sub: '一个入口接管全部流量' },
  usage: { title: '用量', sub: '按 Key / 模型 / 站点统计' },
  benchmark: { title: '基准价', sub: '倍率换算的参照物' },
}

function setPageSub(text) {
  const el = $('#page-sub')
  // 副标题是各页渲染时拼出来的动态串，得走一遍 t() 才会被词典/正则翻掉
  if (el) el.textContent = text ? t(text) : ''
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

  // 「使用说明」不在侧边栏里，但 #help 要能直接打开（弹窗里那个「在新页面打开」链接）
  if (name === 'help') {
    activeTab = 'help'
    document.querySelectorAll('#nav button').forEach((b) => { b.classList.remove('active'); b.removeAttribute('aria-current') })
    for (const tabName of TABS) {
      const el = $(`#view-${tabName}`)
      if (el) el.hidden = true
    }
    const help = $('#view-help')
    if (help) help.hidden = false
    const titleEl = $('#page-title')
    if (titleEl) titleEl.textContent = '使用说明'
    setPageSub('这个工具怎么用、为什么这么设计')
    translateDom($('.topbar-left') || document.body)
    if (location.hash !== '#help') history.replaceState(null, '', '#help')
    return
  }

  if (!TABS.includes(name)) name = 'overview'
  activeTab = name
  document.querySelectorAll('#nav button').forEach((b) => {
    const active = b.dataset.tab === name
    b.classList.toggle('active', active)
    if (active) b.setAttribute('aria-current', 'page')
    else b.removeAttribute('aria-current')
  })
  // 窄屏导航是横向滚动条：切页后把选中项滚进可视区
  document.querySelector('#nav button.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })
  for (const tabName of TABS) {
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
  // 概览页的副标题是算出来的（站点数/供给数/探测次数），不能被 TAB_META 的默认文案盖掉
  if (name === 'overview' && overviewSub) setPageSub(overviewSub)
  translateDom($('.topbar-left') || document.body)
  const nextHash = name === 'free' ? `#free/${freePane}` : `#${name}`
  if (location.hash !== nextHash) history.replaceState(null, '', nextHash)
  // 免费页有两栏，pane 由 hash / 按钮切换；切过来时按当前 pane 重画
  // （初始化时 render() 早于 setTab，那时 freePane 还是默认值）
  if (name === 'free') renderTab('free')
  // 其它页在后台被标脏了，切过来时才画
  else if (dirtyTabs.has(name)) renderTab(name)
  // 监控数据比 state 重，按需拉：第一次进这个页才请求；上次失败时不自动重试。
  // 先画再拉：renderMonitor 在没数据时自己会显示「正在读取…」占位。
  if (name === 'monitor' && !monitorData && !monitorError) void loadMonitor(monitorDays)
}

// 浏览器前进/后退只改 hash，不会触发任何渲染——没有这条监听，地址变了页面不动
window.addEventListener('hashchange', () => {
  const next = location.hash.replace('#', '') || 'overview'
  if (next !== activeTab && next !== `free/${freePane}`) setTab(next)
})

// 概览图悬停：移入命中区显示当天明细，移出隐藏。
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

// 通用悬停说明：任何带 data-hint 的元素，鼠标进入时在其下方浮出一段解释。
// 用原生 title 不行——那段文案是两三句话，title 不支持换行、还要等一秒才出现。
// 浮层只在页面里存在一个，跟着触发元素走；移出即隐藏。
let hintEl = null
function ensureHintEl() {
  if (hintEl && hintEl.isConnected) return hintEl
  hintEl = document.createElement('div')
  hintEl.className = 'hover-hint'
  hintEl.setAttribute('role', 'tooltip')
  document.body.appendChild(hintEl)
  return hintEl
}
function hideHint() {
  if (hintEl) hintEl.classList.remove('is-on')
}
function showHint(el) {
  const text = el.dataset.hint
  if (!text) return
  const tip = ensureHintEl()
  // 文案里用 | 分段，每段一行
  tip.innerHTML = text
    .split('|')
    .map((line) => `<div class="hover-hint-line">${esc(line.trim())}</div>`)
    .join('')
  tip.classList.add('is-on')
  // 摆放策略（按可用空间依次尝试）：
  //   1. 右侧 —— KPI 卡是横向排布，右侧通常是空白，最不打扰；
  //   2. 左侧 —— 右侧不够宽时的镜像选择；
  //   3. 上方 / 下方 —— 前面都不行才用，并夹回视口。
  // 之所以不用「下方优先」：这张卡的标题下面紧跟金额和切换按钮，往下摆会正好
  // 盖住用户正要看的东西（实测 193px 高的浮层直接把 ¥ 金额挡住）。
  const r = el.getBoundingClientRect()
  const rect = tip.getBoundingClientRect()
  const GAP = 8
  const clampX = (x) => Math.min(Math.max(8, x), Math.max(8, window.innerWidth - rect.width - 8))
  const clampY = (y) => Math.min(Math.max(8, y), Math.max(8, window.innerHeight - rect.height - 8))
  let left
  let top

  const rightSpace = window.innerWidth - r.right - GAP
  const leftSpace = r.left - GAP
  if (rightSpace >= rect.width) {
    left = r.right + GAP
    top = clampY(r.top + r.height / 2 - rect.height / 2)
  } else if (leftSpace >= rect.width) {
    left = r.left - rect.width - GAP
    top = clampY(r.top + r.height / 2 - rect.height / 2)
  } else if (r.top - rect.height - GAP >= 8) {
    left = clampX(r.left + r.width / 2 - rect.width / 2)
    top = r.top - rect.height - GAP
  } else {
    left = clampX(r.left + r.width / 2 - rect.width / 2)
    top = clampY(r.bottom + GAP)
  }
  tip.style.left = `${Math.round(left)}px`
  tip.style.top = `${Math.round(top)}px`
}
document.addEventListener('mouseover', (event) => {
  const el = event.target.closest?.('[data-hint]')
  if (el) showHint(el)
})
document.addEventListener('mouseout', (event) => {
  const el = event.target.closest?.('[data-hint]')
  if (!el) return
  // 移到该元素内部子节点不算移出
  if (el.contains(event.relatedTarget)) return
  hideHint()
})
// 滚动/切换页面时浮层会留在原地，直接收起
document.addEventListener('scroll', hideHint, true)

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

// ------------------------------------------------------- 窄屏顶栏「更多」
function closeTopbarMore() {
  const bar = document.querySelector('.topbar')
  if (!bar) return
  bar.classList.remove('is-more-open')
  $('#topbar-more-btn')?.setAttribute('aria-expanded', 'false')
}

document.addEventListener('click', (event) => {
  const bar = document.querySelector('.topbar')
  if (!bar) return
  if (event.target.closest('#topbar-more-btn')) {
    const open = bar.classList.toggle('is-more-open')
    $('#topbar-more-btn')?.setAttribute('aria-expanded', open ? 'true' : 'false')
    return
  }
  if (!bar.classList.contains('is-more-open')) return
  // 语言子菜单和通知面板自己管开关，不能跟着菜单一起收：
  // 通知面板（按钮 + 面板）在 #topbar-actions 里，菜单一收父容器就 display:none，
  // 点了通知等于什么都没发生（面板虽然 hidden=false 但看不到）。
  if (event.target.closest('.lang-wrap') || event.target.closest('.notify-wrap')) return
  closeTopbarMore()
})

// ------------------------------------------------------------ 弹窗可访问性
// 打开时把焦点移进弹窗、关闭时归还给触发元素；Tab 只在弹窗里循环。
// 用 MutationObserver 盯 hidden：打开/关闭的地方有二十多处，逐处插钩子必漏。
const MODAL_IDS = [
  'help-modal', 'contact-modal', 'group-modal', 'pf-accounts-modal',
  'add-provider-modal', 'prov-modal', 'login-modal', 'longterm-modal',
]
const modalRestore = new Map()
// 弹窗栈：后打开的画在上面。
// 所有 .modal 共用 z-index:100，两个弹窗同时可见时只能靠 DOM 顺序决定谁在上——
// 从「站点」面板里点开「选择分组」时，prov-modal 在 DOM 里更靠后，会把分组弹窗盖住。
// 这里在打开时按栈深给内联 z-index，关闭时还原，焦点陷阱也取栈顶。
const modalStack = []

function topOpenModal() {
  for (let i = modalStack.length - 1; i >= 0; i -= 1) {
    if (!modalStack[i].hidden) return modalStack[i]
  }
  return null
}

function focusablesIn(root) {
  return [...root.querySelectorAll(
    'a[href], button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])',
  )].filter((el) => el.getClientRects().length)
}

function focusIntoModal(modal) {
  if (modalRestore.has(modal)) return
  modalRestore.set(modal, document.activeElement)
  const list = focusablesIn(modal)
  const target = list.find((el) => el.matches('[autofocus]')) || list[0] || modal.querySelector('.modal-panel')
  target?.focus?.({ preventScroll: true })
}

function restoreModalFocus(modal) {
  const back = modalRestore.get(modal)
  modalRestore.delete(modal)
  // 触发元素已经被重绘掉了就不抢焦点
  if (back && back.isConnected && back.getClientRects().length) back.focus({ preventScroll: true })
}

const modalObserver = new MutationObserver((records) => {
  for (const record of records) {
    const modal = record.target
    if (!modal?.classList?.contains('modal')) continue
    if (!modal.hidden) {
      if (!modalStack.includes(modal)) modalStack.push(modal)
      // 关掉中间某个再打开新的时，栈深会重复；每次打开都按栈序重排一遍
      modalStack.forEach((item, index) => {
        item.style.zIndex = String(100 + index + 1)
      })
      focusIntoModal(modal)
    } else {
      const index = modalStack.indexOf(modal)
      if (index >= 0) modalStack.splice(index, 1)
      modal.style.zIndex = ''
      restoreModalFocus(modal)
    }
  }
})
modalObserver.observe(document.body, { attributes: true, attributeFilter: ['hidden'], subtree: true })

document.addEventListener('keydown', (event) => {
  if (event.key !== 'Tab') return
  const modal = topOpenModal()
  if (!modal) return
  const list = focusablesIn(modal)
  if (!list.length) {
    event.preventDefault()
    modal.querySelector('.modal-panel')?.focus?.()
    return
  }
  const first = list[0]
  const last = list[list.length - 1]
  const active = document.activeElement
  if (!modal.contains(active)) {
    event.preventDefault()
    first.focus()
    return
  }
  if (event.shiftKey && active === first) {
    event.preventDefault()
    last.focus()
  } else if (!event.shiftKey && active === last) {
    event.preventDefault()
    first.focus()
  }
})

document.addEventListener('keydown', (event) => {
  // 探针行与联系卡是 div/tr 挂 data-act，键盘进不去——Tab 聚焦后 Enter/空格等效点击
  if ((event.key === 'Enter' || event.key === ' ') && event.target instanceof HTMLElement) {
    const activatable = event.target.closest?.('[data-act][tabindex="0"], [data-goto][tabindex="0"], .contact-card[role="button"]')
    if (activatable) {
      event.preventDefault()
      activatable.click()
      return
    }
  }
  if (event.key !== 'Escape') return
  // 弹窗栈：Esc 只退最上层，不把叠在下面的弹窗一起关掉
  const topModal = topOpenModal()
  if (topModal) {
    topModal.hidden = true
    return
  }
  closeTopbarMore()
  closeLangMenu()
  // 没有弹窗时：收起动态诊断框与通知面板
  document.getElementById('diagnose-box')?.remove()
  const notify = $('#notify-panel')
  if (notify && !notify.hidden) notify.hidden = true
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
    const collapsedNow = sidebar.classList.contains('collapsed')
    document.querySelector('[data-act="toggle-sidebar"]')?.setAttribute('aria-expanded', collapsedNow ? 'false' : 'true')
    try {
      localStorage.setItem(SIDEBAR_KEY, collapsedNow ? '1' : '0')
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
    if (!panel.hidden) {
      // 打开即视为已读：红点消失，列表项淡化但保留
      const ids = loadReadIds()
      for (const n of buildNotifications()) ids.add(n.id)
      saveReadIds(ids)
      renderNotifications()
    }
    return
  }
  if (event.target.closest('[data-act="mark-read"]')) {
    const ids = loadReadIds()
    for (const n of buildNotifications()) ids.add(n.id)
    saveReadIds(ids)
    renderNotifications()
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
    // 带 href 的卡片（例如 QQ 群）交给浏览器默认跳转
    if (contactCard.tagName === 'A' && contactCard.getAttribute('href')) return
    const value = contactCard.dataset.value || ''
    if (contactCard.dataset.act === 'copy-contact') {
      try {
        await navigator.clipboard.writeText(value)
        toast('已复制到剪贴板')
      } catch {
        toast(`复制失败，手动复制：${value}`, true)
      }
    } else if (/^https?:\/\//i.test(value)) {
      window.open(value, '_blank', 'noopener,noreferrer')
    } else if (value) {
      try {
        await navigator.clipboard.writeText(value)
        toast('已复制到剪贴板')
      } catch {
        toast(`复制失败，手动复制：${value}`, true)
      }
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

  // 花费卡的时间段切换：三个区间后端一次算好，这里只重渲染，不重新拉数据
  const spendRangeBtn = event.target.closest('[data-spend-range]')
  if (spendRangeBtn) {
    const next = spendRangeBtn.dataset.spendRange
    if (next && next !== spendRange) {
      spendRange = next
      renderMonitor()
      translateDom($('#view-monitor') || document.body)
    }
    return
  }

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

  const monitorDaysBtn = event.target.closest('[data-monitor-days]')
  if (monitorDaysBtn) {
    const days = Number(monitorDaysBtn.dataset.monitorDays)
    if (days === monitorDays && monitorData) return
    await withBusy(monitorDaysBtn, async () => {
      await loadMonitor(days)
    })
    return
  }

  // 站点卡分页
  const sitePageBtn = event.target.closest('[data-act="site-page"]')
  if (sitePageBtn) {
    sitePage = Number(sitePageBtn.dataset.page) || 1
    refreshSiteCards()
    return
  }

  // 分组胶囊「还有 N 个 / 收起」：展开该站全部分组
  const groupToggle = event.target.closest('[data-act="group-toggle"]')
  if (groupToggle) {
    const pid = groupToggle.dataset.provider
    if (expandedGroups.has(pid)) expandedGroups.delete(pid)
    else expandedGroups.add(pid)
    renderMonitor()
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

  const provPanelBtn = event.target.closest('[data-act="prov-panel"]')
  if (provPanelBtn) {
    openProvPanel(provPanelBtn, provPanelBtn.dataset.panel || 'keys')
    return
  }

  if (event.target.closest('[data-act="close-prov-panel"]')) {
    closeProvPanel()
    return
  }

  // 余额概览的站点选择：单选，'ALL' 看总体，选站只看该站
  // 这张图现在挂在概览页，站点页只剩管理卡，所以按当前页决定重画谁
  const chartSiteBtn = event.target.closest('[data-chart-site]')
  if (chartSiteBtn) {
    const next = chartSiteBtn.dataset.chartSite
    if (next && next !== chartSite) {
      chartSite = next
      if (activeTab === 'overview') {
        renderOverview()
        translateDom($('#view-overview') || document.body)
      } else {
        renderMonitor()
        translateDom($('#view-monitor') || document.body)
      }
    }
    return
  }

  // 概览图悬停：显示当天余额 + 各站花费明细
  const chartHit = event.target.closest?.('[data-chart-day]')
  if (chartHit) {
    showChartTip(chartHit)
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
    if (days === usageRange && usageData) return
    await withBusy(rangeBtn, async () => {
      const res = await api('GET', `/api/usage?days=${days}`)
      usageData = res.usage
      usageRange = days
      renderUsage()
      // renderUsage 内部不走 t()，英文界面下靠这层 DOM 翻译兜底
      translateDom($('#view-usage') || document.body)
    })
    return
  }

  const tab = event.target.closest('[data-tab]')
  if (tab) {
    setTab(tab.dataset.tab)
    return
  }

  const actionButton = event.target.closest('[data-act]')
  if (!actionButton) return
  const action = actionButton.dataset.act
  const card = actionButton.closest('[data-provider]')
  const providerId = card?.dataset.provider

  if (action === 'overview-issues-toggle') {
    overviewIssuesOpen = !overviewIssuesOpen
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

  // 决策页排序口径：保守（不含缓存）↔ 实测（按每条供给自己的命中率折算）。
  // 它现在是服务端设置（settings.costBasis）：网关选站读同一个值，所以切换后
  // 「表格第 1 行」和「当前」永远是同一家——不能再出现「第 1 行最便宜，当前却在第 7 行」。
  if (action === 'decision-basis') {
    const next = decisionBasis === 'measured' ? 'conservative' : 'measured'
    const previous = decisionBasis
    decisionBasis = next
    try {
      localStorage.setItem('cmp:decision-basis', next)
    } catch {
      /* 隐私模式不给写：服务端值才是准的，这里只是首屏缓存 */
    }
    renderDecision()
    translateDom($('#view-decision') || document.body)
    try {
      state = await api('PATCH', '/api/settings', { costBasis: next })
      render()
      toast(
        next === 'measured'
          ? t('已切到实测口径：表格和网关都按「你实际大概会付多少」排')
          : t('已切回保守口径：表格和网关都按名义单价排（不赌缓存命中）'),
      )
    } catch (error) {
      decisionBasis = previous
      render()
      toast(t('切换排序口径失败：{msg}', { msg: error?.message || error }))
    }
    return
  }

  if (action === 'clear-search') {
    // 空态里的「清除搜索」：清掉关键词、重画当前页，把焦点送回搜索框
    const scope = actionButton.dataset.scope
    if (scope && scope in filters) filters[scope] = ''
    const rerender = { pricing: renderPricing, decision: renderDecision, benchmark: renderBenchmark }[scope]
    if (rerender) {
      rerender()
      const input = document.getElementById(`${scope}-search`)
      input?.focus()
      translateDom($(`#view-${scope}`) || document.body)
    }
    return
  }

  if (action === 'retry-monitor') {
    // 唯一的重试入口：清掉错误标记，再发一次请求（失败会重新写回 monitorError）
    monitorError = null
    await withBusy(actionButton, async () => {
      await loadMonitor(monitorDays)
    })
    return
  }

  if (action === 'monitor-collect') {
    await withBusy(actionButton, async () => {
      const res = await api('POST', '/api/monitor/collect', { days: monitorDays })
      monitorData = res
      renderMonitor()
      translateDom($('#view-monitor') || document.body)
      const failed = (res.results || []).filter((row) => !row.ok)
      if (failed.length > 0) toast(t('同步完成，{n} 个站有问题：{error}', { n: failed.length, error: failed[0].error }), true)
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

  if (action === 'set-currency') {
    const next = actionButton.dataset.cur === 'CNY' ? 'CNY' : 'USD'
    if ((state.settings.displayCurrency || 'USD') === next) return
    try {
      state = await api('PATCH', '/api/settings', { displayCurrency: next })
      render()
      paintCurrencySwitch()
      toast(t('显示币种已切换'))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'monitor-save-settings') {
    const interval = Number($('#monitor-interval')?.value ?? 30)
    const warnInput = $('#monitor-warn')
    // 阈值输入框可能不在页面上（设置面板收起来了），此时不要用默认值覆盖用户设置
    const patch = { monitorIntervalMinutes: interval }
    if (warnInput) patch.balanceWarnUsd = Number(warnInput.value || 0)
    // 默认站点单价：空串表示「按市场汇率」，要显式传 null 才能清掉
    const unitInput = $('#monitor-unit-price')
    if (unitInput) patch.defaultUnitPrice = unitInput.value === '' ? null : Number(unitInput.value)
    const proxyInput = $('#monitor-proxy')
    if (proxyInput) patch.proxyUrl = proxyInput.value.trim()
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
        try {
          await navigator.clipboard.writeText(text)
          toast('诊断信息已复制，发给开发者就能定位')
        } catch {
          // 剪贴板不可用时的兜底：弹一个只读文本框让用户自己复制，
          // 不要把可能含站点信息的原文打到控制台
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

  // 一键完整同步：站名/价目表/令牌列表/模型/分组倍率/余额一次拿全，
  // 后台有而本地没导入的 Key 也会顺手补录（见 POST /full-sync）
  if (event.target.closest('[data-act="prov-sync-all"]')) {
    const btn = event.target.closest('[data-act="prov-sync-all"]')
    const providerId = btn.closest('.prov-card')?.dataset.provider
    if (!providerId) return
    await runFullSync(providerId, { btn, open: true })
    return
  }

  if (action === 'export') {
    const includeKey = confirm('导出内容会包含完整 API Key，确认？\n\n取消则导出脱敏版本。')
    try {
      // 取明文 Key 要额外带一个自定义头：跨站请求想伪造这个头必须先过 CORS 预检，
      // 而本服务不返回 CORS 头，预检必然失败——等于给「网页偷 Key」加了道门。
      const data = await api(
        'GET',
        `/api/export/config?providerId=${encodeURIComponent(providerId)}&includeKey=${includeKey ? 1 : 0}`,
        null,
        includeKey ? { 'x-manage-api-intent': 'reveal-secret' } : null,
      )
      await navigator.clipboard.writeText(data.envBlock)
      toast('配置已复制到剪贴板')
    } catch (error) {
      toast(error.message, true)
    }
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

  if (action === 'del-key') {
    const credentialId = actionButton.closest('[data-credential]').dataset.credential
    if (!confirm('删除这个 Key？')) return
    const inModal = Boolean(actionButton.closest('#prov-modal-body'))
    await withBusy(actionButton, async () => {
      state = await api('DELETE', `/api/credentials/${credentialId}`)
      render()
      if (inModal) reopenProvPanel(actionButton, 'keys')
      toast('Key 已删除')
    })
    return
  }

  if (action === 'del-benchmark') {
    const key = actionButton.closest('[data-benchmark]').dataset.benchmark
    if (!confirm(`删除基准价「${key}」？`)) return
    await withBusy(actionButton, async () => {
      state = await api('DELETE', `/api/benchmarks/${encodeURIComponent(key)}`)
      render()
      toast('已删除')
    })
    return
  }

  // 说明折叠：就地展开/收起，不重画整页——按钮位置钉在底栏右端，点它不会跑
  if (action === 'dec-notes') {
    decisionNotesOpen = !decisionNotesOpen
    actionButton.setAttribute('aria-expanded', decisionNotesOpen ? 'true' : 'false')
    const body = document.getElementById('decision-notes')
    if (body) body.hidden = !decisionNotesOpen
    return
  }

  if (action === 'pin-top') {
    const row = actionButton.closest('[data-offer]')
    const container = actionButton.closest('[data-model]')
    if (!row || !container) return
    const modelKey = container.dataset.model
    const offerId = row.dataset.offer
    const decision = state.decisions.find((d) => d.modelKey === modelKey)
    if (!decision) return

    // 屏幕上的「可用」行顺序 = 手动顺序 + 当前口径 + 拖过的结果。
    // 必须从这里取，不能取 decision.candidates（后端次序）：否则用户拖完再点置顶，
    // 提交的数组会把拖的结果整段抹掉。
    const ids = visibleRoutableIds(container)
    if (!ids.includes(offerId)) return
    const isPinned = Boolean(decision.manual) && ids[0] === offerId
    if (isPinned) {
      await persistDecisionOrder(modelKey, [], t('已取消置顶，回到自动排序'))
      return
    }
    // 置顶 = 把这一条提到第一位，其余保持屏幕上的相对次序
    const next = [offerId, ...ids.filter((id) => id !== offerId)]
    const name = decision.candidates.find((c) => c.offerId === offerId)?.providerName || t('站点')
    await persistDecisionOrder(
      modelKey,
      next,
      t('已把「{site}」置顶，网关下一次选站就用它', { site: name }),
    )
    return
  }


  if (action === 'set-speed-bucket') {
      const key = actionButton.dataset.bucket
      if (!key || key === decisionView.speedBucket) return
      // 纯前端状态：后端那边的选站口径不受影响（它按每次请求自己的大小取档）
      decisionView.speedBucket = key
      render()
      return
    }

    if (action === 'set-mode') {
    const picked = (Array.isArray(state.decisionModes) ? state.decisionModes : []).find(
      (mode) => mode.key === actionButton.dataset.mode,
    )
    if (!picked || picked.key === state.decisionMode) return
    try {
      state = await api('PATCH', '/api/settings', { decisionMode: picked.key })
      render()
      toast(`决策侧重已切到「${picked.label}」`)
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (action === 'reset-order') {
    const container = actionButton.closest('[data-model]')
    const modelKey = container?.dataset.model
    if (!modelKey) return
    await persistDecisionOrder(modelKey, [], t('已恢复自动排序'))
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

  // 手动触发一次续期：与 401 自动续期走同一条后端路径（刷新令牌优先，其次账号密码）
  if (action === 'renew-token') {
    const providerId = actionButton.closest('[data-provider]')?.dataset.provider
    if (!providerId) return
    await withBusy(actionButton, async () => {
      try {
        state = await api('POST', `/api/providers/${providerId}/renew`, {})
        render()
        const method = state.renew?.method === 'refresh' ? '刷新令牌' : '账号密码'
        toast(`令牌已续期（${method}）`)
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  // 概览卡上的「全部续期」：把登录态失效、但还能自动续的站依次续一次，再采一轮账单
  if (action === 'renew-all-tokens') {
    await withBusy(actionButton, async () => {
      const targets = (state.providers || []).filter((p) => !p.paused && p.hasAdminToken && p.tokenStatus === 'invalid')
      let done = 0
      const failed = []
      for (const p of targets) {
        try {
          await api('POST', `/api/providers/${p.id}/renew`, {})
          done += 1
        } catch (error) {
          failed.push(`${p.name}：${error.message}`)
        }
      }
      try {
        overviewMonitor = await api('GET', `/api/monitor?days=${overviewDays}`)
        overviewMonitorAt = Date.now()
      } catch {
        /* 采集没跑起来也不挡续期结果 */
      }
      try {
        await refreshState()
      } catch {
        /* 状态刷新失败就用手上的 */
      }
      render()
      toast(
        failed.length
          ? t('续期 {ok} 个，{n} 个失败：{error}', { ok: done, n: failed.length, error: failed[0] })
          : t('已续期 {n} 个站点', { n: done }),
        failed.length > 0,
      )
    })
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

  if (action === 'load-groups') {
    const providerId = actionButton.dataset.provider || actionButton.closest('[data-provider]')?.dataset.provider
    if (!providerId) return
    await withBusy(actionButton, () => loadSiteGroupsInto(providerId))
    return
  }

  // 实测成本口径：发一次最小请求看余额差，算出「页面数字 1 元还是 1 美元」。
  // 不看页面符号 —— 鑫旺页面写 $0.11，实测扣费就是 0.11（$1 = ¥1）。
  if (action === 'probe-unit') {
    const providerId = actionButton.dataset.provider || actionButton.closest('[data-provider]')?.dataset.provider
    if (!providerId) return
    actionButton.disabled = true
    const label = actionButton.textContent
    actionButton.textContent = t('实测中…')
    try {
      const result = await api('POST', `/api/providers/${providerId}/probe-unit`, {})
      if (result?.ok) {
        toast(t('成本口径 = ×{u}：{why}', { u: result.unit, why: result.reason || '' }))
      } else {
        toast(t('没测出来：{why}', { why: result?.reason || '未知原因' }), true)
      }
      state = await api('GET', '/api/state')
      priceListGroups.delete(providerId)
      render()
      await loadSiteGroupsInto(providerId)
      await loadPriceListInto(providerId)
      if (actionButton.closest('#prov-modal-body')) reopenProvPanel(actionButton, 'groups')
    } catch (error) {
      toast(t('实测失败：{err}', { err: error?.message || String(error) }), true)
    } finally {
      actionButton.disabled = false
      actionButton.textContent = label
    }
    return
  }

  // 「分组与价格」面板里点了某一档：把该 Key 的分组切过去，价格立刻按新分组的单价重落
  if (action === 'panel-apply-group') {
    const ds = actionButton.dataset
    await withBusy(actionButton, async () => {
      try {
        const result = await api('POST', `/api/providers/${ds.provider}/apply-group`, {
          group: ds.group,
          credentialId: ds.credential || null,
        })
        state = await api('GET', '/api/state')
        priceListGroups.delete(ds.provider)
        siteGroupList.delete(ds.provider)
        siteGroupOpen.set(ds.provider, ds.group)
        render()
        await loadSiteGroupsInto(ds.provider, ds.credential || null)
        await loadPriceListInto(ds.provider)
        if (actionButton.closest('#prov-modal-body')) reopenProvPanel(actionButton, 'groups')
        // 后端返回的是整份 state + groupResult，数字都在 groupResult 里
        const gr = result?.groupResult || result || {}
        const rate = Number.isFinite(gr.rate) ? `，站点倍率 ×${gr.rate}` : ''
        const n = Number(gr.updated) || 0
        const miss = Array.isArray(gr.unmatched) ? gr.unmatched.length : 0
        if (n === 0) {
          toast(t('「{group}」已应用{rate}，价格本来就是这个数，没有需要重算的行', { group: ds.group, rate }))
        } else {
          toast(t('「{group}」已应用{rate}，{n} 个模型重算了价{miss}', {
            group: ds.group,
            rate,
            n,
            miss: miss ? ` · ${miss} 个模型站点没给价` : '',
          }))
        }
      } catch (error) {
        toast(error.message || String(error), 'error')
      }
    })
    return
  }

  if (action === 'open-group-picker') {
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
        if (inModal) reopenProvPanel(actionButton, 'groups')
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

  if (action === 'manual-login') {
    // 手动登录：直接打开可见窗口，不需要先填账号密码；自动登录失败时也能用它兜底
    const providerId = actionButton.dataset.provider || $('#login-modal')?.dataset.provider
    if (providerId) await runBrowserLogin(providerId, actionButton, { manual: true })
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


  // 手填令牌已下线：登录态统一走「账号登录 / 导入登录态」，由刷新令牌自动续期

  if (action === 'refresh-state') {
    // 手点刷新 = 全站刷新：state 之外的三块（余额/花费、监控、用量当前区间）也重拉
    if ((await refreshState({ force: true })) !== false) toast(t('已刷新'))
    return
  }

  if (action === 'toggle-autorefresh') {
    setAutoRefresh(!autoRefresh)
    toast(autoRefresh ? t('自动刷新已打开（15 秒）') : t('自动刷新已关闭'))
    return
  }

  if (action === 'ignored-models') {
    openIgnoredModels()
    return
  }

  // 比价页与决策页的排序口径已经统一成「按此刻真实单价」（峰段=峰价、谷段=谷价），
  // 所以这里不再有「按时段价排序」的开关，也就没有对应的点击分支。

  // 峰谷口径的修正入口不挂在比价行上（行内小按钮太隐蔽），统一走「同步后的待补价提示」：
  // 那里能一次列出哪站哪组缺基准价谷价 / 缺站点原价，点「去补」直达对应编辑位置。
  // 人工断言（peakBasis）仍然有效，只是不再有行内四态循环按钮。

  // 「待补价」卡上的两个直达入口：补基准价 / 补站点倍率。
  // 只负责把用户送到能改的页面并把搜索框填好，改完保存后同步会重判，卡片自己消失。
  if (action === 'pending-benchmark') {
    const model = actionButton.dataset.model || ''
    if (model) {
      filters.benchmark = model
      const input = $('#benchmark-search')
      if (input) input.value = model
    }
    setTab('benchmark')
    toast(model ? `已定位到「${model}」，把谷价（入/出）补上再保存` : '在基准价页把缺的谷价补上')
    return
  }
  if (action === 'pending-offer') {
    // 直接把这个站的价目表打开（同一个弹窗换 pane），别再让人自己去页面里找
    const providerId = actionButton.dataset.provider || actionButton.closest('[data-provider]')?.dataset.provider
    const card = providerId
      ? document.querySelector(`.prov-card[data-provider="${CSS.escape(providerId)}"]`)
      : null
    if (card) {
      openProvPanel(card, 'groups')
      translateDom($('#prov-modal') || document.body)
    } else {
      setTab('providers')
      toast(t('在站点卡上点「分组与价格」即可看单价、改价'))
    }
    return
  }

  // 站点没标谷价、但你知道它其实分峰谷：点「设谷价」把两档输入框放出来
  if (action === 'pl-off-enable') {
    const ds = actionButton.dataset
    const key = `${ds.provider}|${ds.group}|${ds.key}`
    priceListForceOff.add(key)
    priceListEditing.add(key)
    refreshPriceListPanes(ds.provider)
    return
  }

  if (action === 'pl-edit' || action === 'pl-cancel') {
    const ds = actionButton.dataset
    const key = `${ds.provider}|${ds.group}|${ds.key}`
    if (action === 'pl-edit') priceListEditing.add(key)
    else priceListEditing.delete(key)
    refreshPriceListPanes(ds.provider)
    return
  }

  if (action === 'pl-save') {
    const ds = actionButton.dataset
    const row = actionButton.closest('tr')
    const read = (name) => {
      const el = row?.querySelector(`[data-pl="${name}"]`)
      const v = String(el?.value ?? '').trim()
      return v === '' ? null : Number(v)
    }
    const payload = { group: ds.group, model: ds.model, in: read('in'), out: read('out'), offIn: read('offIn'), offOut: read('offOut') }
    await withBusy(actionButton, async () => {
      try {
        state = await api('PATCH', `/api/providers/${ds.provider}/price-list`, payload)
        priceListEditing.delete(`${ds.provider}|${ds.group}|${ds.key}`)
        // 价变了就要重新拉一次清单：成交价来自后端，本地拼不出来
        priceListGroups.delete(ds.provider)
        render()
        refreshPriceListPanes(ds.provider)
        loadPriceListInto(ds.provider)
        toast(t('已保存这个模型的价：{model}', { model: ds.model }))
      } catch (error) {
        toast(error.message || String(error), 'error')
      }
    })
    return
  }

  // 手填价压住同步价时，一键退回站点价：后端 clear 会删掉手填价并立刻按站点价重落
  if (action === 'pl-clear') {
    const ds = actionButton.dataset
    await withBusy(actionButton, async () => {
      try {
        state = await api('PATCH', `/api/providers/${ds.provider}/price-list`, {
          group: ds.group,
          model: ds.model,
          clear: true,
        })
        priceListEditing.delete(`${ds.provider}|${ds.group}|${ds.key}`)
        priceListGroups.delete(ds.provider)
        render()
        refreshPriceListPanes(ds.provider)
        loadPriceListInto(ds.provider)
        toast(t('已清除手填价：{model}', { model: ds.model }))
      } catch (error) {
        toast(error.message || String(error), 'error')
      }
    })
    return
  }

  if (action === 'pl-unignore') {
    const ds = actionButton.dataset
    const modelKey = ds.key
    const current = (state.settings?.ignoredModels || []).filter(
      (k) => String(k).toLowerCase() !== String(modelKey).toLowerCase(),
    )
    await withBusy(actionButton, async () => {
      try {
        state = await api('PATCH', '/api/settings', { ignoredModels: current })
        render()
        refreshPriceListPanes(ds.provider)
        toast(t('已取消忽略 {model}', { model: ds.model }))
      } catch (error) {
        toast(error.message || String(error), 'error')
      }
    })
    return
  }

  if (action === 'preview-group') {
    // 点分组名 = 先看这一档的模型和单价，不落库、不改 Key
    const providerId = actionButton.dataset.provider
    const group = actionButton.dataset.group || ''
    const keep = priceListGroups.get(providerId)
    actionButton.disabled = true
    try {
      const data = await api('GET', `/api/providers/${providerId}/price-list?group=${encodeURIComponent(group)}`)
      if (data && Array.isArray(data.groups)) {
        priceListGroups.set(providerId, { ...data, credentialId: keep?.credentialId || null })
      } else {
        priceListGroups.set(providerId, { error: t('网关没有返回分组模型清单'), groups: [], credentialId: keep?.credentialId || null })
      }
    } catch (error) {
      priceListGroups.set(providerId, { error: error.message || String(error), groups: [], credentialId: keep?.credentialId || null })
    } finally {
      actionButton.disabled = false
    }
    // 展开这一档（一次只展开一档）
    siteGroupOpen.set(providerId, group)
    refreshPriceListPanes(providerId)
    refreshGroupPanes(providerId)
    return
  }

  if (action === 'load-pricelist') {
    // 从「预览别的档」退回自己 Key 所在的分组
    await loadPriceListInto(actionButton.dataset.provider)
    return
  }

  if (action === 'price-list-all') {
    // 点一下才拉：站点的价目表接口要走令牌、几百毫秒，不能跟着卡片一起预取
    const providerId = actionButton.dataset.provider
    const provider = state.providers.find((p) => p.id === providerId)
    actionButton.disabled = true
    actionButton.textContent = t('读取中…')
    try {
      const data = await api('GET', `/api/providers/${providerId}/price-list`)
      if (data && Array.isArray(data.groups)) priceListGroups.set(providerId, data)
      else priceListGroups.set(providerId, { error: t('网关没有返回分组模型清单'), groups: [] })
    } catch (error) {
      priceListGroups.set(providerId, { error: error.message || String(error), groups: [] })
    }
    // 价目表和分组清单共用一块 pane，重画走同一个入口，别在这里手拼选择器
    refreshPriceListPanes(providerId)
    return
  }

  if (action === 'mark-free') {
    const offerId = actionButton.dataset.offer
    await withBusy(actionButton, async () => {
      try {
        // 免费池的判据是「实际价 = 0」，不是分组名里带「免费」两个字。
        // 价格留空是 null（没填），和 0 不是一回事，所以这里显式写 0。
        const result = await api('PATCH', `/api/offers/${offerId}`, {
          pricingMode: 'manual',
          ratio: null,
          inPrice: 0,
          outPrice: 0,
        })
        state = result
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

  // probe-free 是免费页行内的「探测」：它和比价页的 probe 是同一件事（真打一次请求），
  // 只是按钮自己带着 data-offer，不在 [data-offer] 行里。
  if (action === 'probe' || action === 'probe-free') {
    const offerId = actionButton.dataset.offer || actionButton.closest('[data-offer]')?.dataset.offer
    toast('正在探测，需要几秒到几十秒…')
    await withBusy(actionButton, async () => {
      const runOnce = (force) => api('POST', '/api/probes/run', force ? { offerId, limit: 1, force: true } : { offerId, limit: 1 })
      let result
      try {
        result = await runOnce(false)
      } catch (error) {
        // 冷却中：先问清楚再打第二针——限流期里反复探只会更严重
        if (error.status !== 409) throw error
        if (!confirm(`${error.message}\n\n仍要现在强制探一次吗？`)) return
        result = await runOnce(true)
      }
      state = result
      render()
      const probe = result.probeResults[0]
      if (!probe) return
      if (!probe.ok) {
        const transient = /HTTP\s*5\d\d|timeout|timed out|aborted|fetch failed|ECONN|socket|超时/i.test(
          String(probe.error || ''),
        )
        toast(
          transient
            ? `探测失败（瞬时：站点此刻没响应，已自动重试过一次，稍后会再验）：${probe.error}`
            : `探测失败（站方明确拒绝）：${probe.error}`,
          true,
        )
        return
      }
      const issues = []
      if (probe.fingerprintOk === false) issues.push('指纹异常')
      if (probe.truncated === true) issues.push('输出被截断')
      if (probe.billedInputInflated === true) issues.push('计费异常')
      else if (probe.billingInflated === true && probe.fixedOverheadTokens > 0)
        issues.push(`固定开销 ${Math.round(probe.fixedOverheadTokens)} token（按缓存价计费）`)
      toast(issues.length ? `探测完成：${issues.join('、')}` : '探测完成：一切正常', issues.length > 0)
    })
    return
  }

  if (action === 'probe-all') {
    toast('正在探测，需要几秒到几十秒…')
    await withBusy(actionButton, async () => {
      // 一次最多 20 个：13 条在售供给能一次盖住。以前这里硬写 5，
      // 且后端按数据固定顺序取前 5 条，于是「探测全部」永远只打同一批。
      const result = await api('POST', '/api/probes/run', { limit: 20 })
      state = result
      render()
      const rows = result.probeResults || []
      const okCount = rows.filter((r) => r.ok).length
      const cooling = rows.filter((r) => r.skipped === 'cooling').length
      const parts = [`探测 ${rows.length - cooling} 个，成功 ${okCount}`]
      if (cooling) parts.push(`${cooling} 个在冷却中跳过`)
      toast(parts.join('，'))
    })
    return
  }

  if (action === 'probe-free-all') {
    const ids = (state.freePool?.relay || []).map((offer) => offer.id).filter(Boolean)
    if (!ids.length) {
      toast('免费页还没有可探测的模型')
      return
    }
    // 后端单次点名上限 40（/api/probes/run 的 limit 会被夹到 40），免费池可能更多，
    // 按 40 一批串行打——按钮写着「全部」，就不能只探前 40 个。
    toast(`正在探测 ${ids.length} 个免费模型，需要几十秒到几分钟…`)
    await withBusy(actionButton, async () => {
      const rows = []
      let failure = null
      for (let i = 0; i < ids.length; i += 40) {
        try {
          const result = await api('POST', '/api/probes/run', { offerIds: ids.slice(i, i + 40), limit: 40 })
          state = result
          rows.push(...(result.probeResults || []))
        } catch (error) {
          failure = error
          break
        }
      }
      render()
      const cooling = rows.filter((row) => row.skipped === 'cooling').length
      const nonChat = rows.filter((row) => row.skipped === 'non-chat-model').length
      const probed = rows.length - cooling - nonChat
      const okCount = rows.filter((row) => row.ok).length
      const parts = [`探测 ${probed} 个，成功 ${okCount}`]
      if (cooling) parts.push(`${cooling} 个在冷却中跳过`)
      if (nonChat) parts.push(`${nonChat} 个非对话模型跳过`)
      if (failure) parts.push(`中途停下：${failure.message}`)
      toast(parts.join('，'), Boolean(failure) || okCount < probed)
    })
    return
  }

  if (action === 'copy-base') {
    await navigator.clipboard.writeText(`${location.origin}/v1`)
    toast('网关地址已复制')
    return
  }

  if (action === 'copy-base-anthropic' || action === 'copy-base-gemini') {
    // Anthropic 的 base_url 与 Gemini 的 endpoint 都填源站，SDK 自己拼 /v1/messages 或 /v1beta
    await navigator.clipboard.writeText(location.origin)
    toast(action === 'copy-base-anthropic' ? 'Anthropic 地址已复制' : 'Gemini 地址已复制')
    return
  }

  if (action === 'copy-gwkey') {
    const id = actionButton.closest('[data-gwkey]').dataset.gwkey
    const record = state.gateway.keys.find((k) => k.id === id)
    if (record) {
      await navigator.clipboard.writeText(record.key)
      toast(`已复制「${record.name}」的 Key`)
    }
    return
  }

  if (action === 'copy-new-gwkey') {
    if (lastCreatedGatewayKey) {
      await navigator.clipboard.writeText(lastCreatedGatewayKey.key)
      toast('已复制新 Key')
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
})

document.addEventListener('submit', async (event) => {
  const accessTokenForm = event.target.closest('#form-access-token')
  if (accessTokenForm) {
    event.preventDefault()
    const providerId = accessTokenForm.dataset.provider
    const token = accessTokenForm.elements.token.value.trim().replace(/^Bearer\s+/i, '')
    if (!providerId || !token) return
    const btn = accessTokenForm.querySelector('button[type="submit"]')
    await withBusy(btn, async () => {
      try {
        state = await api('PATCH', `/api/providers/${providerId}`, { adminToken: token })
        const probed = await api('POST', `/api/providers/${providerId}/access-token/probe`, {})
        state = probed
        const check = probed.accessTokenCheck || (state.providers || []).find((p) => p.id === providerId)?.accessTokenCheck
        accessTokenForm.reset()
        renderAccessTokenCheck(check)
        render()
        const box = $('#token-login-error')
        if (box) { box.hidden = true; box.textContent = '' }
        toast(check?.ok ? '访问令牌已保存，权限校验通过' : '访问令牌已保存，但权限不完整，请查看下方提示', !check?.ok)
      } catch (error) {
        const box = $('#token-login-error')
        if (box) {
          box.hidden = false
          box.textContent = withProxyHint(error.message)
        }
      }
    })
    return
  }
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

// 编辑站点信息：名称 / 网站地址 / API 端点 / 报价币种 / 备注
const endpointForm = event.target.closest('[data-form="provider-endpoints"]')
if (endpointForm) {
  event.preventDefault()
  const providerId = endpointForm.closest('[data-provider]')?.dataset.provider
  if (!providerId) return
  const data = Object.fromEntries(new FormData(endpointForm))
  const name = String(data.name || '').trim()
  if (!name) {
    toast('站点名称不能为空', true)
    return
  }
  const submitBtn = endpointForm.querySelector('button[type="submit"]')
  if (submitBtn?.disabled) return
  if (submitBtn) submitBtn.disabled = true
  try {
    // 币种默认是「自动判定」：只有用户真的把下拉改掉才写，否则每次保存都会把
    // 数据推断出来的结果顶成手选，之后再也不会自动纠正
    const before = (state.providers || []).find((p) => p.id === providerId)
    const wanted = String(data.priceCurrency || '').trim()
    const patch = {
      name,
      siteUrl: String(data.siteUrl || '').trim(),
      baseUrl: String(data.baseUrl || '').trim(),
      note: String(data.note || '').trim(),
    }
    if (wanted !== (before?.priceCurrencyDeclared || '')) patch.priceCurrency = wanted || null
    state = await api('PATCH', `/api/providers/${providerId}`, patch)
    render()
    reopenProvPanel(endpointForm, 'settings')
    toast('站点信息已保存')
  } catch (error) {
    toast(error.message, true)
    if (submitBtn) submitBtn.disabled = false
  }
  return
}

// 密钥面板顶部的 API 端点：站点级字段，整站填一次，所有 Key 共用
const endpointInline = event.target.closest('[data-form="provider-endpoint-inline"]')
if (endpointInline) {
  event.preventDefault()
  const providerId = endpointInline.closest('[data-provider]')?.dataset.provider
  if (!providerId) return
  const value = String(new FormData(endpointInline).get('baseUrl') || '').trim()
  const btn = endpointInline.querySelector('button[type="submit"]')
  if (btn?.disabled) return
  if (btn) btn.disabled = true
  try {
    state = await api('PATCH', `/api/providers/${providerId}`, { baseUrl: value })
    render()
    reopenProvPanel(endpointInline, 'keys')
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
    // 新 Key 一进来就把它的模型拉下来、分组与倍率对上——用户不用再点「完整同步」
    await runFullSync(providerId)
  } catch (error) {
    toast(error.message, true)
    if (keySubmitBtn) keySubmitBtn.disabled = false
  }
})

// 搜索框：只重渲染当前页，然后恢复焦点与光标
// ---------------------------------------------------------------- 拖拽排序
// 只认卡片右上那颗「名次」作为把手：整卡可拖会让选文字、点按钮都变别扭。
/** 分组胶囊被点开的站点 id；默认全部收起，只露 6 个 */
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

// ------------------------------------------------- 决策页：拖拽调整选站顺序
// 决策页的手动顺序就是网关的选站顺序，所以这里拖的不是「好看的排序」：
// 松手立刻写回后端，下一次请求就按新顺序挑站。把手是行首那颗 ⠿，
// 整行可拖会让「选中复制」「点置顶」都变别扭。
let dragDecisionOffer = null
let dragDecisionModel = null
/** 顺序正在落库（>0 时禁用轮询重绘，否则 15 秒轮询会把本地乐观顺序冲回去） */
let decisionOrderSaving = 0

/** 表格里此刻的「可用」行顺序（有把手 = 可用）。点置顶、拖拽都从它取顺序。 */
function visibleRoutableIds(container) {
  return [...container.querySelectorAll('tbody tr[data-offer]')]
    .filter((row) => row.querySelector('.dec-grip'))
    .map((row) => row.dataset.offer)
}

/**
 * 乐观改本地顺序：先把这份手动全序写进 state，界面立刻到位，再慢慢落库。
 * 落库要重写 31MB 的 db.json，实测 0.9 秒起步，等它回来再重绘会让人以为「点了没反应」。
 */
function applyLocalDecisionOrder(modelKey, ids) {
  if (!state) return null
  const decision = (state.decisions || []).find((d) => d.modelKey === modelKey)
  const previous = {
    manual: Array.isArray(state.manualOrder?.[modelKey]) ? state.manualOrder[modelKey].slice() : null,
    hadKey: Boolean(state.manualOrder && Object.prototype.hasOwnProperty.call(state.manualOrder, modelKey)),
    candidates: decision ? decision.candidates.slice() : null,
    manualFlag: decision ? Boolean(decision.manual) : false,
  }
  const manualOrder = state.manualOrder && typeof state.manualOrder === 'object' ? state.manualOrder : {}
  if (ids.length) manualOrder[modelKey] = ids.slice()
  else delete manualOrder[modelKey]
  state.manualOrder = manualOrder
  if (decision) {
    decision.manual = ids.length > 0
    if (ids.length) {
      const rank = new Map(ids.map((id, index) => [id, index]))
      // 手动表里排到的先按手动次序，没排到的（新供给、刚恢复可信的）接在后面
      const head = ids.map((id) => decision.candidates.find((c) => c.offerId === id)).filter(Boolean)
      const tail = decision.candidates.filter((c) => !rank.has(c.offerId))
      decision.candidates = [...head, ...tail]
    }
  }
  return previous
}

/** 落库失败时把本地改回去，别让界面停在一个后端并不认的顺序上。 */
function restoreLocalDecisionOrder(modelKey, previous) {
  if (!state || !previous) return
  const manualOrder = state.manualOrder && typeof state.manualOrder === 'object' ? state.manualOrder : {}
  if (previous.manual) manualOrder[modelKey] = previous.manual
  else if (!previous.hadKey) delete manualOrder[modelKey]
  state.manualOrder = manualOrder
  const decision = (state.decisions || []).find((d) => d.modelKey === modelKey)
  if (decision) {
    decision.manual = previous.manualFlag
    if (previous.candidates) decision.candidates = previous.candidates
  }
}

/**
 * 决策页顺序落库：PUT 一份完整的手动全序（空数组 = 回到自动排序）。
 *
 * 同一个模型的落库按用户动作的先后串行发：连拖两下时，第二下的 PUT 必须排在
 * 第一下之后，否则后端谁最后写完谁算数，可能停在「上一次」的顺序上
 * （实测过：先置顶再拖拽，库里留下的是置顶那份）。
 */
const decisionOrderChains = new Map()

function persistDecisionOrder(modelKey, ids, message) {
  const previous = applyLocalDecisionOrder(modelKey, ids)
  decisionOrderSaving += 1
  render()
  const prior = decisionOrderChains.get(modelKey) || Promise.resolve()
  const run = prior.catch(() => {}).then(async () => {
    try {
      state = await api('PUT', `/api/decisions/${encodeURIComponent(modelKey)}/order`, { order: ids })
      if (message) toast(message)
    } catch (error) {
      restoreLocalDecisionOrder(modelKey, previous)
      toast(error.message, true)
    } finally {
      decisionOrderSaving -= 1
      render()
    }
  })
  decisionOrderChains.set(modelKey, run)
  return run
}

function clearDecisionDropMarks() {
  document
    .querySelectorAll('.dec-row.dragging, .dec-row.drop-before, .dec-row.drop-after')
    .forEach((node) => node.classList.remove('dragging', 'drop-before', 'drop-after'))
}

/**
 * 拖拽靠边自动滚。
 *
 * 表格现在有自己的纵向滚动（.table-wrap 加了 max-height，为了表头吸顶），
 * 只滚 .content 的话，行拖到表格可视区边缘就停住，够不到表格下方那些行。
 * 这里先滚「还能滚的内层容器」，内层到底了再滚页面。
 */
function autoScrollWhileDragging(event, container) {
  const EDGE = 72
  const STEP = 18
  const scrollers = []
  if (container && container.scrollHeight > container.clientHeight + 1) scrollers.push(container)
  const page = $('.content')
  if (page) scrollers.push(page)
  for (const el of scrollers) {
    const box = el.getBoundingClientRect()
    const before = el.scrollTop
    if (event.clientY < box.top + EDGE) el.scrollTop = Math.max(0, before - STEP)
    else if (event.clientY > box.bottom - EDGE) {
      el.scrollTop = Math.min(el.scrollHeight - el.clientHeight, before + STEP)
    }
    if (el.scrollTop !== before) return
  }
}

document.addEventListener('dragstart', (event) => {
  const handle = event.target.closest?.('.dec-grip')
  if (!handle) return
  const row = handle.closest('tr[data-offer]')
  const container = handle.closest('.table-wrap[data-model]')
  if (!row || !container) return
  dragDecisionOffer = row.dataset.offer
  dragDecisionModel = container.dataset.model
  row.classList.add('dragging')
  document.body.classList.add('decision-dragging')
  event.dataTransfer.effectAllowed = 'move'
  // Firefox 必须 setData 才会真的开始拖
  event.dataTransfer.setData('text/plain', dragDecisionOffer)
})

document.addEventListener('dragover', (event) => {
  if (!dragDecisionOffer) return
  const row = event.target.closest?.('tr[data-offer]')
  // 只能在同一张表里换位：每个模型各有一份手动顺序，跨模型拖没有意义
  const container = row?.closest('.table-wrap[data-model]')
  if (!row || !container || container.dataset.model !== dragDecisionModel) return
  if (!row.querySelector('.dec-grip')) return
  event.preventDefault()
  event.dataTransfer.dropEffect = 'move'
  const box = row.getBoundingClientRect()
  const after = event.clientY > box.top + box.height / 2
  clearDecisionDropMarks()
  row.classList.add(after ? 'drop-after' : 'drop-before')
  // clear 连正在拖的那行一起擦了，补回来
  container.querySelector(`tr[data-offer="${CSS.escape(dragDecisionOffer)}"]`)?.classList.add('dragging')
  // 靠上下边自动滚：这几张表常比一屏长，而且表格自己有纵向滚动（表头吸顶），
  // 不自己滚就只能拖到相邻两行
  autoScrollWhileDragging(event, container)
})

document.addEventListener('drop', async (event) => {
  if (!dragDecisionOffer) return
  const row = event.target.closest?.('tr[data-offer]')
  const container = row?.closest('.table-wrap[data-model]')
  if (!row || !container || container.dataset.model !== dragDecisionModel) return
  if (!row.querySelector('.dec-grip')) return
  event.preventDefault()
  const targetId = row.dataset.offer
  const after = row.classList.contains('drop-after')
  const dragged = dragDecisionOffer
  const modelKey = dragDecisionModel
  clearDecisionDropMarks()
  dragDecisionOffer = null
  dragDecisionModel = null
  document.body.classList.remove('decision-dragging')
  if (!targetId || targetId === dragged) return
  const ids = visibleRoutableIds(container).filter((id) => id !== dragged)
  const at = ids.indexOf(targetId)
  if (at === -1) return
  ids.splice(after ? at + 1 : at, 0, dragged)
  const name = (state.decisions || [])
    .find((decision) => decision.modelKey === modelKey)
    ?.candidates.find((candidate) => candidate.offerId === dragged)?.providerName
  await persistDecisionOrder(
    modelKey,
    ids,
    t('「{site}」已移到第 {n} 位', { site: name || t('站点'), n: ids.indexOf(dragged) + 1 }),
  )
})

document.addEventListener('dragend', () => {
  if (!dragDecisionOffer) return
  dragDecisionOffer = null
  dragDecisionModel = null
  document.body.classList.remove('decision-dragging')
  clearDecisionDropMarks()
})

document.addEventListener('click', (event) => {
  const fold = event.target.closest?.('[data-ig-fold]')
  if (!fold) return
  const key = fold.dataset.igFold
  const children = document.querySelector(`[data-ig-children="${CSS.escape(key)}"]`)
  if (!children) return
  const folded = !children.hidden
  children.hidden = folded
  fold.classList.toggle('is-collapsed', folded)
  if (folded) igCollapsed.add(key)
  else igCollapsed.delete(key)
}, true)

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

  // 分组选择弹窗的 radio：键盘（Tab + 方向键）也能选——radio 此前 tabindex=-1，
  // 键盘完全无法选择分组
  if (event.target.matches?.('input[name="pick-group"]')) {
    groupPicker.selected = event.target.value
    markSelectedGroup()
    return
  }
  const group = event.target.closest?.('[data-ig-group]')
  if (group) {
    await toggleVendorGroup(group.dataset.igGroup, group.checked)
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
    'pricing-search': ['pricing', renderPricing],
    'decision-search': ['decision', renderDecision],
    'benchmark-search': ['benchmark', renderBenchmark],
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

document.addEventListener('change', async (event) => {
  const input = event.target

  // 选预置平台 → 自动填名称，省掉手打
  if (input.id === 'pf-preset') {
    const opt = input.selectedOptions?.[0]
    const labelInput = $('#pf-label')
    if (labelInput && opt?.value) labelInput.value = opt.dataset.label || ''
    return
  }

  if (input.id === 'probe-interval') {
    const minutes = Number(input.value)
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

  if (input.id === 'allow-untrusted') {
    try {
      state = await api('PATCH', '/api/settings', { allowUntrusted: input.checked })
      render()
      toast(input.checked ? '已放行可疑供给，它们会正常参与选站' : '已恢复：可疑供给只作为最后兜底')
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
      if (inModal) reopenProvPanel(groupRow, 'groups')
      const siteRatio = state.groupRatioResult?.siteRatio
      const isSite = siteRatio !== null && siteRatio !== undefined && siteRatio === ratio
      toast(
        isSite
          ? `「${group || '未指定分组'}」${updated} 个模型已更新，和站点值一致`
          : `「${group || '未指定分组'}」${updated} 个模型已改为自定义倍率${siteRatio !== null && siteRatio !== undefined ? `（站点值 ×${siteRatio}，可随时恢复）` : ''}`,
      )
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  // 站点单价：只影响「实际消费」的折算，留空回落默认（美元站=市场汇率、人民币站=1）
  if (input.dataset.act === 'unit-price') {
    const row = input.closest('[data-provider]')
    if (!row) return
    try {
      state = await api('PATCH', `/api/providers/${row.dataset.provider}`, {
        unitPrice: input.value === '' ? null : Number(input.value),
      })
      render()
      toast(input.value === '' ? '站点单价已清空（按默认汇率折算）' : '站点单价已保存')
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (input.id === 'import-provider') {
    benchImportProviderId = input.value
    return
  }
  if (input.id === 'import-mode') {
    benchImportMode = input.value === 'offers' ? 'offers' : 'official'
    return
  }

  const field = input.dataset.field
  if (!field) return

  const offerRow = input.closest('[data-offer]')
  if (offerRow) {
    const offerId = offerRow.dataset.offer
    const value = input.value === '' ? null : input.value
    try {
      state = await api('PATCH', `/api/offers/${offerId}`, { [field]: value })
      render()
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  const benchRow = input.closest('[data-benchmark]')
  if (benchRow) {
    const key = benchRow.dataset.benchmark
    const entry = { ...state.benchmarks[key], modelKey: key }
    entry[field] = input.value === '' ? null : input.value
    try {
      state = await api('PUT', '/api/benchmarks', entry)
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
document.addEventListener('change', async (event) => {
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
document.addEventListener('click', async (event) => {
  if (event.target.closest('[data-act="bench-rebuild"]')) {
    const button = event.target.closest('[data-act="bench-rebuild"]')
    await withBusy(button, async () => {
      try {
        // 先 dry-run：只读一遍各站价目表，把「现在 → 按原价」列出来给用户看
        const preview = await api('POST', '/api/benchmarks/rebuild', {})
        const plan = preview.benchRebuild
        if (!plan || plan.changedCount === 0) {
          toast(
            plan && plan.freshModels > 0
              ? t('基准价已经都是原价口径了，没有要改的')
              : t('没读到任何站点的价目表原价，无法重建'),
            true,
          )
          return
        }
        const lines = plan.changes
          .slice(0, 12)
          .map((c) => `${c.display}：${c.fromIn ?? '—'} → ${c.toIn ?? '—'}（${c.currency}）`)
          .join('\n')
        const more = plan.changedCount > 12 ? `\n…另有 ${plan.changedCount - 12} 条` : ''
        const okToApply = confirm(
          t('这 {n} 条基准价存的是「乘过倍率之后」的价格，会让倍率供给被打两次折。按原价重算：', { n: plan.changedCount }) +
            `\n\n${lines}${more}\n\n` +
            t('改完之后，用这些基准价的倍率供给价格会涨回真实水平。确认写入？'),
        )
        if (!okToApply) return
        const applied = await api('POST', '/api/benchmarks/rebuild', { apply: true })
        state = applied
        render()
        const done = applied.benchRebuild
        toast(
          t('基准价已重建 {n} 条', { n: done.changedCount }) +
            (done.offersRelabeled ? t('，{m} 条倍率供给的币种标签已对齐', { m: done.offersRelabeled }) : ''),
        )
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

  if (event.target.closest('[data-act="bench-add-toggle"]')) {
    benchAddOpen = !benchAddOpen
    render()
    if (benchAddOpen) $('#add-bench-key')?.focus()
    return
  }

  if (event.target.id === 'btn-add-benchmark') {
    const modelKey = ($('#add-bench-key')?.value || '').trim()
    const currency = $('#add-bench-currency')?.value || ''
    const inPrice = $('#add-bench-in')?.value
    const outPrice = $('#add-bench-out')?.value
    if (!modelKey) {
      toast(t('先填模型名'), true)
      return
    }
    if (currency !== 'USD' && currency !== 'CNY') {
      toast(t('新增基准价必须选币种（USD 或 CNY）'), true)
      return
    }
    if ((inPrice === '' || inPrice === undefined) && (outPrice === '' || outPrice === undefined)) {
      toast(t('输入价和输出价至少填一个'), true)
      return
    }
    try {
      state = await api('PUT', '/api/benchmarks', {
        modelKey,
        display: modelKey,
        in: inPrice === '' ? null : Number(inPrice),
        out: outPrice === '' ? null : Number(outPrice),
        currency,
      })
      benchAddOpen = false
      render()
      toast(t('已新增基准价 {k}', { k: modelKey }))
    } catch (error) {
      toast(error.message, true)
    }
    return
  }

  if (event.target.id === 'btn-benchmark-import') {
    const providerId = $('#import-provider')?.value
    if (!providerId) {
      toast(t('先选一个站点'), true)
      return
    }
    const mode = $('#import-mode')?.value === 'offers' ? 'offers' : 'official'
    await withBusy(event.target, async () => {
      try {
        if (mode === 'offers') {
          // 用这个站现在填的价格整体覆盖同名条目——会冲掉别站导入的更好数据，所以先问一句
          const okToApply = confirm(
            t('用该站现在填的价格覆盖同名基准价？已有条目会被替换，包括别的站导入的。'),
          )
          if (!okToApply) return
          const result = await api('POST', '/api/benchmarks/import', { providerId })
          state = result
          render()
          const r = result.importResult
          toast(
            r.imported > 0
              ? t('已用该站价格覆盖 {n} 条基准价', { n: r.imported })
              : t('这个站没有可用的已填价格'),
            r.imported === 0,
          )
          return
        }
        const result = await api('POST', '/api/benchmarks/import-plaza', { providerId })
        state = result
        render()
        const r = result.plazaBenchResult
        const via = r.source === 'channels' ? t('可用渠道') : t('模型广场')
        toast(
          r.added > 0
            ? t('从{via}导入 {n} 条官方价', { via, n: r.added }) +
              (r.skipped ? t('（跳过 {n} 条：已存在或无官方价）', { n: r.skipped }) : '')
            : t('没有新增（都已有基准价，或{via}没给官方价）', { via }),
          r.added === 0,
        )
      } catch (error) {
        toast(error.message, true)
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
        const backfilled = (result.seedResult.backfilled || []).length
        toast(
          added
            ? `已载入 ${added} 条参考价${backfilled ? `，另补齐 ${backfilled} 条谷价` : ''}，请核对后再用`
            : backfilled
              ? `峰价都没动，给 ${backfilled} 条已有基准价补齐了谷价`
              : '没有可匹配的新模型（可能都已存在或不在内置列表里）',
          added === 0 && backfilled === 0,
        )
      } catch (error) {
        toast(error.message, true)
      }
    })
    return
  }

})

// ------------------------------------------------------------------ 启动

/** 页面标题：translateDom 只走 document.body，<head> 里的 <title> 得自己翻 */
function paintTitle() {
  document.title = t('ManageAPI · 个人专属API网关')
}

/** 语言按钮上的小字：显示「切过去之后」的语言 */
function paintLangButton() {
  const lang = getLang()
  const label = $('#lang-label')
  // 按钮上显示「当前」语言，和 MikuAPI 一样：中文环境写 CN ZH，英文写 us EN
  if (label) label.textContent = lang === 'zh' ? 'CN ZH' : 'us EN'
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
  paintTitle()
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
  for (const el of document.querySelectorAll('[data-i18n-aria-label]')) {
    el.setAttribute('aria-label', t(el.getAttribute('data-i18n-aria-label')))
  }
}

try {
  state = await api('GET', '/api/state')
  paintTitle()
  paintLangButton()
  applyShellText()
  paintThemeButton()
  paintSidebarButton()
  paintAutoRefresh()
  paintCurrencySwitch()
  scheduleRefresh()
  render()
  setTab(location.hash.replace('#', '') || 'overview')
  // ?help=1 / ?contact=1 直接打开对应面板（方便分享链接）
  const params = new URLSearchParams(location.search)
  if (params.has('contact')) {
    renderContacts()
    const modal = $('#contact-modal')
    if (modal) modal.hidden = false
  } else if (params.has('notify')) {
    const panel = $('#notify-panel')
    if (panel) panel.hidden = false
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
