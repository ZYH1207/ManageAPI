/**
 * 探针页纯模板：接收数据与格式化函数，返回 HTML 字符串。
 * 事件由 app.js 委托；折叠状态由调用方传入 Set。
 */
export function renderProbesView(ctx) {
  const {
    state,
    collapsedPanels,
    expandAll,
    t,
    esc,
    pct,
    relTime,
    probeDetailHtml,
    groupChipOf,
    groupNameHtml,
    probesEmptyHtml,
    PROBE_STATUS,
    blockedLabel,
  } = ctx

  const providersWithOffers = state.providers.filter((p) => state.offers.some((o) => o.providerId === p.id))
  if (providersWithOffers.length === 0) return probesEmptyHtml()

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
      const statusCell = score?.blocked
        ? `<span class="badge warn">${esc(blockedLabel(score.blocked))}</span>`
        : `<span class="badge ${status.cls}">${status.label}</span>${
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
        <tr class="detail-row" data-detail-for="${esc(offer.id)}" ${expandAll ? '' : 'hidden'}>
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

  return `${intro}
    <p class="hint">
      指纹 100% 表示每次都精确返回了要求的内容，低于这个值说明上游可能把请求转给了别的模型。
      截断一栏是「没被截断」的比例，计费一栏是「用量正常」的比例。
    </p>
    ${blocks || probesEmptyHtml()}`
}
