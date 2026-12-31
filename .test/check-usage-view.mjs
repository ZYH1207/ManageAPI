/**
 * 前端视图模块自检（纯函数，不联网、不起浏览器）：
 *   - web/views/usage.js：空态、按天柱图、按 Key/模型/站点表格与转义
 *   - web/views/probes.js：空态、站点分组、模型行
 *   - web/views/overview.js：空态、站点速览与副标题
 */
import { renderUsageView } from '../web/views/usage.js'
import { renderProbesView } from '../web/views/probes.js'
import { renderOverviewView } from '../web/views/overview.js'
import { ok, failures } from './lib/harness.mjs'

const esc = (v) =>
  String(v ?? '').replace(/[&<>"']/g, (ch) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]))
const t = (s, vars = {}) => String(s).replace(/\{(\w+)\}/g, (_, k) => (vars[k] ?? ''))
const formatTokens = (n) => {
  const v = Number(n) || 0
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`
  return String(v)
}
const tokenTotal = (row) => (Number(row.input) || 0) + (Number(row.output) || 0)

// ── usage：空态 ──────────────────────────────────────────────────────────
console.log('\n=== usage 空态 ===')
{
  const subs = []
  const html = renderUsageView({
    usage: { totals: { requests: 0 } },
    state: { gateway: { keys: [] }, providers: [] },
    usageRange: 30,
    t,
    esc,
    formatTokens,
    tokenTotal,
    setPageSubFor: (tab, text) => subs.push([tab, text]),
  })
  ok(html.includes('暂无用量数据'), '没有用量时显示空态')
  ok(html.includes('去配置网关'), '空态提供去配置网关入口')
  ok(subs.some(([tab, text]) => tab === 'usage' && text === '还没有请求经过网关'), '空态副标题正确')
}

// ── usage：有数据 ─────────────────────────────────────────────────────────
console.log('\n=== usage 有数据 ===')
{
  const subs = []
  const html = renderUsageView({
    usage: {
      totals: { requests: 3, input: 1200, output: 800, errors: 1 },
      byDay: {
        '2026-12-30': { requests: 1, input: 400, output: 200 },
        '2026-12-31': { requests: 2, input: 800, output: 600 },
      },
      byKey: { gk1: { requests: 3, input: 1200, output: 800, avgTtftMs: 320 } },
      byModel: { 'demo-model': { requests: 3, input: 1200, output: 800, avgTtftMs: 320 } },
      byProvider: { p1: { requests: 3, input: 1200, output: 800, avgLatencyMs: 900 } },
    },
    state: {
      gateway: { keys: [{ id: 'gk1', name: '默认 <Key>' }] },
      providers: [{ id: 'p1', name: '虚构站A' }],
    },
    usageRange: 7,
    t,
    esc,
    formatTokens,
    tokenTotal,
    setPageSubFor: (tab, text) => subs.push([tab, text]),
  })
  ok(html.includes('data-range="7"'), '渲染区间切换')
  ok(html.includes('1.2K') && html.includes('800'), '输入/输出 token 格式化正确')
  ok((html.match(/class="bar-item/g) || []).length === 2, '按天柱图数量与天数一致')
  ok(html.includes('默认 &lt;Key&gt;'), 'Key 名做了 HTML 转义')
  ok(html.includes('虚构站A') && html.includes('demo-model'), '站点与模型表格有数据')
  ok(subs.some(([tab, text]) => tab === 'usage' && text.includes('最近 7 天')), '副标题带区间与请求数')
}

// ── probes：空态与有数据 ──────────────────────────────────────────────────
console.log('\n=== probes 视图 ===')
{
  const baseCtx = {
    t,
    esc,
    pct: (v) => (typeof v === 'number' ? `${Math.round(v * 100)}%` : '—'),
    relTime: () => '刚刚',
    probeDetailHtml: () => '<div class="detail">detail</div>',
    groupChipOf: () => 'info',
    groupNameHtml: (g) => esc(g),
    probesEmptyHtml: () => '<div class="empty">空</div>',
    PROBE_STATUS: { healthy: { cls: 'ok', label: '健康' }, unknown: { cls: '', label: '未探测' } },
    blockedLabel: (b) => String(b),
    collapsedPanels: new Set(),
    expandAll: false,
  }
  const empty = renderProbesView({
    ...baseCtx,
    state: { providers: [], offers: [], scores: {}, settings: {} },
  })
  ok(empty.includes('class="empty"'), '没有站点时显示探针空态')

  const html = renderProbesView({
    ...baseCtx,
    state: {
      providers: [{ id: 'p1', name: '虚构站A' }],
      offers: [{ id: 'o1', providerId: 'p1', upstreamName: 'demo-model', group: '默认分组' }],
      scores: { o1: { status: 'healthy', samples: 3, confidence: 'high', availability: 1, fingerprintRate: 1, truncationRate: 1, billingRate: 1, ttftMs: 120, evidenceAt: '2026-12-31T00:00:00Z' } },
      settings: { probeIntervalMinutes: 60, scoreMaxAgeHours: 6 },
    },
  })
  ok(html.includes('主动探测'), '渲染探针说明卡')
  ok(html.includes('demo-model') && html.includes('健康'), '渲染模型行与状态徽标')
  ok(html.includes('data-detail-for="o1"'), '渲染可展开的详情行')
}

// ── overview：空态与有数据 ────────────────────────────────────────────────
console.log('\n=== overview 视图 ===')
{
  const noop = () => ''
  const baseCtx = {
    t,
    esc,
    icon: () => '<svg></svg>',
    priceSym: () => '$',
    money: (v) => String(v),
    dispAmount: (v) => v,
    statsHtml: () => '<div class="stats"></div>',
    overviewCardsHtml: () => '<div class="cards"></div>',
    overviewBoardsHtml: () => '<div class="boards"></div>',
    overviewCaptureRow: () => '',
    loadOverviewMonitor: () => {},
    overviewIssuesOpen: false,
    OVERVIEW_ISSUE_PREVIEW: 3,
    setOverviewSub: () => {},
    setPageSubFor: () => {},
  }
  const empty = renderOverviewView({
    ...baseCtx,
    state: { providers: [], offers: [], scores: {}, credentials: [], summary: {}, siteRanking: [] },
  })
  ok(empty.includes('从添加一个中转站开始'), '没有站点时显示概览空态')

  const subs = []
  const html = renderOverviewView({
    ...baseCtx,
    setOverviewSub: (v) => subs.push(v),
    setPageSubFor: (tab, text) => subs.push(`${tab}:${text}`),
    state: {
      providers: [{ id: 'p1', name: '虚构站A', quotaRemaining: 12, currency: 'CNY' }],
      offers: [{ id: 'o1', providerId: 'p1' }],
      scores: { o1: { status: 'healthy', routable: true } },
      credentials: [{ id: 'c1', providerId: 'p1' }],
      summary: { providerTotal: 1, providerCount: 1, offerCount: 1, ignoredOfferCount: 0 },
      probeTotal: 3,
      siteRanking: [{ providerId: 'p1', score: 88, uptime: 1, avgQuality: 1, avgTtft: 120, probes: 3 }],
    },
  })
  ok(html.includes('虚构站A'), '站点速览渲染站点名')
  ok(html.includes('88'), '站点速览渲染长期评分')
  ok(html.includes('一切正常'), '没有问题时显示一切正常')
  ok(subs.some((s) => s.includes('1 个站点')), '副标题带站点与供给统计')
}

if (failures() > 0) {
  console.log(`\n失败 ${failures()} 项`)
  process.exit(1)
}
console.log('\n全部通过')
