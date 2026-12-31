/**
 * 概览页纯模板：接收状态与格式化函数，返回 HTML 字符串。
 * 数据加载（loadOverviewMonitor）与副标题状态由调用方注入。
 */
export function renderOverviewView(ctx) {
  const {
    state,
    t,
    esc,
    icon,
    priceSym,
    money,
    dispAmount,
    statsHtml,
    overviewCardsHtml,
    overviewBoardsHtml,
    overviewCaptureRow,
    loadOverviewMonitor,
    overviewIssuesOpen,
    OVERVIEW_ISSUE_PREVIEW,
    setOverviewSub,
    setPageSubFor,
  } = ctx

  const scores = state.scores || {}
  const providers = state.providers
  loadOverviewMonitor()

  if (providers.length === 0) {
    setOverviewSub('还没有数据')
    setPageSubFor('overview', '还没有数据')
    return `
      <div class="empty">
        <h3>从添加一个中转站开始</h3>
        <p>填上地址和一个 Key，同步模型列表，就能看到跨站比价。</p>
        <button class="primary" data-act="add-provider">${icon('plus')}新增站点</button>
      </div>`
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
  const sub = `${state.summary.providerTotal ?? state.summary.providerCount} 个站点（在售 ${state.summary.providerCount}） · ${state.summary.offerCount} 条模型供给${
    summaryIgnored > 0 ? `（另有 ${summaryIgnored} 条在忽略名单里）` : ''
  } · ${state.probeTotal} 次探测`
  setOverviewSub(sub)
  setPageSubFor('overview', sub)

  return `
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
