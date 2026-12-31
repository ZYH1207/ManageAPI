/**
 * 比价页纯模板：只接收数据与格式化函数，返回 HTML 字符串。
 * 事件仍由 app.js 统一委托；筛选、折叠与状态留在 app.js。
 */
export function renderPricingView(ctx) {
  const {
    state,
    filters,
    collapsedPanels,
    t,
    esc,
    providerName,
    groupChipOf,
    groupNameHtml,
    priceText,
    priceSym,
    searchEmptyHtml,
    cacheHitTitle,
  } = ctx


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
    return `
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

  return `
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

