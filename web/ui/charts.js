/**
 * 图表与站点配色纯函数模块（无框架、无第三方依赖）。
 * 调用方注入文案/格式化函数，方便在 Node 里做纯函数测试。
 */

/** 站点配色按 providerId 稳定取色（18 槽，两两色相至少差 20°） */
export const SERIES_SLOTS = 18

export function seriesSlotOf(providerId) {
  const text = String(providerId || '')
  let hash = 2166136261
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i)
    hash = Math.imul(hash, 16777619)
  }
  return (hash >>> 0) % SERIES_SLOTS
}

/** 给一组 providerId 分槽：按 id 排序依次落座，槽被占了就往后找空位，结果对同一组站点稳定 */
export function seriesHueMap(providerIds = []) {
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

export function seriesColorOf(providerId, dark = false, hueMap = null) {
  const hue = hueMap?.get(providerId) ?? Math.round((seriesSlotOf(providerId) * 360) / SERIES_SLOTS)
  return dark ? `hsl(${hue} 62% 66%)` : `hsl(${hue} 52% 45%)`
}

/** 明暗两套色一起挂在元素上，切主题不用重新渲染（CSS 变量按 data-theme 选） */
export function seriesVarsOf(providerId, hueMap = null) {
  return `--series:${seriesColorOf(providerId, false, hueMap)};--series-dark:${seriesColorOf(
    providerId,
    true,
    hueMap,
  )}`
}

/**
 * 用量页按天柱图：柱高按 token 总量，提供键盘可聚焦的柱与可展开的数据表。
 * ctx: { dayEntries, tokenTotal, formatTokens, t, esc }
 */
export function usageBarsHtml(ctx) {
  const { dayEntries = [], tokenTotal, formatTokens, t, esc } = ctx
  const maxTokens = Math.max(1, ...dayEntries.map(([, row]) => tokenTotal(row)))
  const showLabels = dayEntries.length <= 10
  const bars = dayEntries
    .map(([day, row], index) => {
      const total = tokenTotal(row)
      const height = total ? Math.max(Math.round((total / maxTokens) * 100), 3) : 1
      const label = showLabels || index % 5 === 0 || index === dayEntries.length - 1 ? day.slice(5) : ''
      const aria = t('{day}：{total} token，{req} 次请求', {
        day,
        total: formatTokens(total),
        req: row.requests || 0,
      })
      return `<div class="bar-item ${total ? '' : 'zero'}" title="${esc(aria)}">
      <div class="bar" style="height:${height}%" role="img" tabindex="0" aria-label="${esc(aria)}"></div>
      <span class="bar-label">${label}</span>
    </div>`
    })
    .join('')

  const rows = dayEntries
    .map(
      ([day, row]) => `<tr>
        <td class="mono">${esc(day)}</td>
        <td class="num">${row.requests || 0}</td>
        <td class="num">${formatTokens(row.input)}</td>
        <td class="num">${formatTokens(row.output)}</td>
        <td class="num">${formatTokens(tokenTotal(row))}</td>
      </tr>`,
    )
    .join('')

  return `<div class="bars">${bars}</div>
    <details class="chart-data">
      <summary>${t('查看数据表')}</summary>
      <div class="table-wrap">
        <table>
          <thead><tr><th>${t('日期')}</th><th class="num">${t('请求')}</th><th class="num">${t('输入')}</th><th class="num">${t('输出')}</th><th class="num">${t('合计')}</th></tr></thead>
          <tbody>${rows}</tbody>
        </table>
      </div>
    </details>`
}

/**
 * 余额与花费趋势 SVG（概览页）。
 * options.helpers: { t, esc, priceSym, money, dispPrice }
 */
export function monitorChartSvg(balanceSeries = [], spendSeries = [], options = {}) {
  const { t, esc, priceSym, money, dispPrice } = options.helpers || {}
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
    seriesVarsOf: seriesVars = () => '',
    fx = 7.2,
  } = options
  const isAll = selected === 'ALL'
  const accent = isAll ? 'var(--accent)' : colorOf(selected)
  const accentDark = isAll ? 'var(--accent)' : colorOf(selected, true)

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
        bars += `<rect class="spend-seg" style="${seriesVars(pid)}" x="${(cx - barW / 2).toFixed(1)}" y="${y1.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(0.8, y0 - y1).toFixed(1)}" rx="1" opacity="0.85" />`
        acc += v
      }
    } else {
      const v = spendVals[i]
      if (v <= 0) return
      const y1 = ySpend(v)
      bars += `<rect x="${(cx - barW / 2).toFixed(1)}" y="${y1.toFixed(1)}" width="${barW.toFixed(1)}" height="${Math.max(1, padT + innerH - y1).toFixed(1)}" rx="1" fill="${accent}" opacity="0.3" />`
    }
  })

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
