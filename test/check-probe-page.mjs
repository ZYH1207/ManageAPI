/**
 * 探针页改版自检（纯静态，不联网）。
 *
 * 钉住三件事：
 *   1. 进页面直接就是 Lite 探测 / 全量探测 两个按钮，不再有「探测全部」先展开一步
 *   2. 两个按钮各自悬停（title）讲清发几个请求、测什么
 *   3. 筛选器支持多选（站点 / 分组 / 模型都是复选列表），多选后一键探测
 *   4. Lite / 全量方案悬停卡；站点 / 模型切换；筛选弹层每行不挤压
 *
 * 用法：node test/check-probe-page.mjs
 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const app = await readFile(join(ROOT, 'web/app.js'), 'utf8')
const css = await readFile(join(ROOT, 'web/style.css'), 'utf8')

let failed = 0
const ok = (cond, label, extra) => {
  if (cond) console.log(`  ✓ ${label}`)
  else {
    failed += 1
    console.error(`  ✗ ${label}${extra ? `  ← ${extra}` : ''}`)
  }
}

console.log('— 1. 直接两个按钮，不再先展开 —')
{
  ok(!app.includes('data-act="probe-all"'), '不再有「探测全部」展开按钮（data-act="probe-all"）')
  ok(!app.includes('probeModeOpen'), '不再有 probeModeOpen 展开状态')
  ok(/probeRunMode\('probe-all-lite',/.test(app) && /probeRunMode\('probe-all-full',/.test(app), 'Lite 探测与全量探测两个按钮都在')
  const seg = app.slice(app.indexOf("probeRunMode('probe-all-lite'"), app.indexOf("probeRunMode('probe-all-full'") + 200)
  ok(!/probeModeOpen\s*\?/.test(seg), '两个按钮无条件渲染（进页面就显示）')
  ok(/data-act="\$\{action\}"[^>]*title="\$\{esc\(tip\)\}"/.test(app) && /probeRunMode\('probe-all-lite',[\s\S]{0,300}?liteTip\)/.test(app),
    'Lite 按钮悬停用 liteTip（发出请求与判定项说明）')
  ok(/probeRunMode\('probe-all-full',[\s\S]{0,300}?fullTip\)/.test(app), '全量按钮悬停用 fullTip')
  ok(app.includes('每个模型只发 2 个请求') && app.includes('每个模型发 4 个请求'), '两条说明写明 Lite 2 发 / 全量 4 发')
}

console.log('— 2. 筛选多选（站点 / 分组 / 模型）—')
{
  ok(/const probeFilters = \{ providerIds: new Set\(\), groups: new Set\(\), models: new Set\(\) \}/.test(app),
    '筛选状态是三个 Set（站点 / 分组 / 模型）')
  ok(app.includes('function probeFilterActive()'), '有 filter 激活判定（空集合 = 不限制）')
  ok(/probeFilters\.providerIds\.size === 0 \|\| probeFilters\.providerIds\.has\(o\.providerId\)/.test(app), '站点按多选集合过滤')
  ok(/probeFilters\.groups\.size === 0 \|\| probeFilters\.groups\.has\(o\.group \|\| ''\)/.test(app), '分组按多选集合过滤')
  ok(/probeFilters\.models\.size === 0 \|\| probeFilters\.models\.has\(o\.upstreamName\)/.test(app), '模型按多选集合过滤')
  ok(app.includes('data-probe-filter="${field}" value="${esc(v)}"') && app.includes('type="checkbox"'),
    '筛选弹层里是复选列表（checkbox 带 data-probe-filter）')
  ok(app.includes("filterChecks('providerId'") && app.includes("filterChecks('group'") && app.includes("filterChecks('model'"),
    '站点 / 分组 / 模型三组都是多选列表')
  ok(app.includes('probeFilters.providerIds.clear()') && app.includes('probeFilters.groups.clear()') && app.includes('probeFilters.models.clear()'),
    '清除筛选把三个多选集合一起清空')
  ok(app.includes('if (input.checked) set.add(input.value)') && app.includes('else set.delete(input.value)'),
    '勾选/取消勾选改对应集合')
  ok(app.includes('probeFilterOpen') && app.includes('data-probe-filter-menu'),
    '多选时弹层跨重绘保持展开（每勾一项不会把弹层关掉）')
  ok(css.includes('.probe-filter-opt') && /\.probe-filter-opts\s*\{[^}]*max-height/.test(css),
    '多选列表有自己的样式与滚动高度')
}

console.log('— 2.5 探测其余：跳过 1 小时内明确不可用 —')
{
  ok(app.includes("const PROBE_SKIP_BAD_KEY = 'manageapi.probeSkipBad'")
    && app.includes("localStorage.getItem(PROBE_SKIP_BAD_KEY) !== '0'"),
    '跳过开关记在本地，默认开启')
  ok(app.includes('const PROBE_SKIP_BAD_MS = 60 * 60 * 1000'), '明确不可用证据窗口为 1 小时')
  ok(app.includes('function probeFreshUnavailable(') && app.includes('function probeRunTargetsOf('),
    '有「明确不可用」判定与本次探测目标过滤')
  ok(app.includes('id="probe-skip-bad"') && app.includes("if (input.id === 'probe-skip-bad')"),
    '探针页有跳过明确不可用的勾选项与变更处理')
  ok(/probeRunMode\('probe-all-lite', t\('Lite 探测（\{n\} 个）', \{ n: probeRunTargets\.length \}\)/.test(app)
    && /probeRunMode\('probe-all-full', t\('全量探测（\{n\} 个）', \{ n: probeRunTargets\.length \}\)/.test(app)
    && app.includes('const targets = probeRunTargetsOf(allTargets)'),
    'Lite / 全量按钮与点击处理都用过滤后的剩余目标')

  const fnStart = app.indexOf('function probeFreshUnavailable(')
  const fnEnd = app.indexOf('\n}', fnStart) + 2
  const check = new Function('PROBE_SKIP_BAD_MS', `${app.slice(fnStart, fnEnd)}; return probeFreshUnavailable`)(60 * 60 * 1000)
  const now = Date.now()
  const recent = new Date(now - 10 * 60 * 1000).toISOString()
  const old = new Date(now - 61 * 60 * 1000).toISOString()
  ok(check({}, { lastProbeAt: recent, blocked: { kind: 'credential' } }, now) === true,
    '1 小时内 Key 无效（credential 冷却）会跳过')
  ok(check({}, { lastProbeAt: recent, manualRoutable: false, manualFailureReason: 'Key 无效' }, now) === true,
    '1 小时内手动探测明确不可用会跳过')
  ok(check({}, { lastProbeAt: recent, lastProbe: { ok: false } }, now) === true,
    '1 小时内最近一次探测失败会跳过（Key 冷却到期后仍认 1 小时证据）')
  ok(check({}, { lastProbeAt: recent, status: 'unstable' }, now) === true
    && check({}, { lastProbeAt: recent, status: 'degraded', integrityFaults: ['指纹不符'] }, now) === true,
    '1 小时内不稳定 / 结果可疑会跳过')
  ok(check({}, { lastProbeAt: recent, status: 'healthy' }, now) === false,
    '1 小时内健康的仍会探（没有「不好用」证据）')
  ok(check({}, { lastProbeAt: recent, status: 'inconclusive' }, now) === false,
    '证据不足不算明确不可用，会继续探')
  ok(check({}, { lastProbeAt: old, blocked: { kind: 'credential' }, lastProbe: { ok: false } }, now) === false,
    '超过 1 小时的旧失败证据不再跳过，会重新探')
  ok(check({}, { channelUnavailable: true, status: 'unknown' }, now) === true,
    '渠道主模型已报不可用（channelUnavailable）也算不可用，直接跳过')
  ok(check({}, null, now) === false && check({}, { lastProbeAt: recent, status: 'unknown' }, now) === false,
    '没探过 / 没有证据的会探')
}

console.log('— 3. 方案悬停卡 / 展示切换 / 弹层排版 —')
{
  ok(/probeRunMode\('probe-all-lite',[\s\S]{0,300}?liteTip\)/.test(app) && app.includes('class="probe-scheme-card" role="tooltip">${esc(tip)}'),
    'Lite 按钮旁有悬停方案卡，文案复用 liteTip')
  ok(/probeRunMode\('probe-all-full',[\s\S]{0,300}?fullTip\)/.test(app),
    '全量按钮旁有悬停方案卡，文案复用 fullTip')
  ok(css.includes('.probe-run-mode:hover > .probe-scheme-card') && css.includes('.probe-run-mode:focus-within > .probe-scheme-card'),
    '悬停与键盘聚焦都能展开方案卡')
  ok(app.includes('PROBE_VIEW_MODE_KEY') && app.includes('probeViewMode'),
    '展示口径记在本地，切换后刷新仍在')
  ok(app.includes('data-act="set-probe-view" data-mode="site"') && app.includes('data-act="set-probe-view" data-mode="model"'),
    '站点模式 / 模型模式两个切换按钮都在')
  ok(app.includes("if (action === 'set-probe-view')") && /localStorage\.setItem\(PROBE_VIEW_MODE_KEY/.test(app),
    '切换按钮有处理逻辑并写回本地')
  ok(/if \(siteModeActive\) \{[\s\S]{0,600}for \(const provider of providersWithOffers\)/.test(app),
    '站点模式按站点分组')
  ok(/identityOf\(offer\.modelKey \|\| offer\.upstreamName\)/.test(app) && /displayModel\(id\)/.test(app),
    '模型模式复用身份键 / 展示名，不另写归一化')
  ok(/\.probe-filter-opt input \{[^}]*flex: 0 0 16px/.test(css),
    '复选项 checkbox 固定 16px 靠左，不再被挤到行中间')
  ok(/\.probe-filter-opt span \{[^}]*min-width: 0;[^}]*text-overflow: ellipsis/.test(css),
    '复选项文字在剩余宽度内省略，不撑破弹层')
  ok(/\.probe-filter-menu \.colmenu-pop \{[^}]*min-width: 340px/.test(css),
    '筛选弹层加宽，站名 / 模型名能显示完整')
  ok(app.includes("esc(siteModeActive ? t('模型 / 分组') : t('站点 / 模型'))"),
    '模型模式表头是站点 / 模型，站点模式表头是模型 / 分组')
  ok(/probe-site-line[^\n]{0,200}providerName\(offer\.providerId\)/.test(app) && /groupChipHtml\(offer\.providerId, offer\.group\)/.test(app),
    '模型行的第一列保留分组胶囊，并在分组上方写站点')
  ok(app.includes('<span class="probe-no-group">${esc(t(\'默认分组\'))}</span>'),
    '供给没填分组时在同一位置标默认分组')
  ok(/<span class="probe-site-group">\$\{siteModeActive \? '' : `<span class="probe-site-line">/.test(app) &&
     /probeActionHtml\(offer\.id\)/.test(app),
    '站点模式也显示分组胶囊（只省掉站点名，站点已在表头），分组不再看不到')
  ok(/\.probe-site-group \{[^}]*flex-direction: column; align-items: flex-start/.test(css) && /\.probe-site-line \{[^}]*font-size: 10\.5px/.test(css),
    '站点小字与分组胶囊竖排、左对齐')
  ok(/\.probe-model \{[^}]*flex-direction: column/.test(css)
    && /<span class="probe-name">[^\n]*<\/span><span class="probe-site-group">/.test(app),
    '模型名在上、分组在下，不再并排互挤')
}

console.log('— 4. 探测进度：每个被探测的模型行各自显示，结束后不残留 —')
{
  const server = await readFile(join(ROOT, 'daemon/server.js'), 'utf8')
  const runner = await readFile(join(ROOT, 'daemon/probe-runner.js'), 'utf8')
  ok(app.includes("asyncJob: true") && app.includes('/api/probes/stream/'),
    '手动探测走异步任务 + 进度流，不再用固定 toast')
  ok(server.includes('probeJobs') && server.includes('/api\\/probes\\/stream\\/'),
    '服务端提供探测任务进度流')
  ok(runner.includes('onProgress = null') && runner.includes("stage: 'requests'") && runner.includes("stage: 'done'"),
    'runner 按预检 / 发请求 / 完成推真实阶段')
  ok(app.includes('function probeActionHtml') && app.includes('data-probe-action=') &&
     app.includes('class="probe-row-prog') && /<td class="num">\$\{probeActionHtml\(offer\.id\)\}/.test(app),
    '每行探测按钮原位切换进度条，不再挤模型名 / 分组')
  ok(!/<span class="probe-name">[^\n]*\$\{probeRowProgressHtml/.test(app),
    '模型名后面不再硬插进度块')
  ok(/\.probe-row-prog-bar i/.test(css) && /\.probe-row-prog\.running/.test(css),
    '行内进度条有样式（进行中 / 完成 / 失败）')
  ok(/offers\[data\.offerId\] = \{[\s\S]{0,140}stage: data\.stage/.test(app), 'SSE 的 stage 事件按 offerId 落到各自的行')
  ok(!app.includes('class="probe-progress'), '不再有那条看不出是谁在跑的总进度条')
  ok(app.includes('const finish = (result) =>') && app.includes('try { source.close() }') && app.includes('resolve(result)'),
    'watchProbeJob 定义了 finish：done/close 真的会结束等待（之前 finish 未定义 → 永远卡在「正在启动探测…」）')
  ok(!app.includes('source.onmessage = handle'), '只监听具名 SSE 事件，同一帧不会进 handle 两次')
  ok(/if \(job\.done\) closeStream\(\)/.test(server) && server.includes('if (!res.writableEnded) res.end()'),
    '服务端推完 close 会结束响应；晚连上来的连接也能收尾')
  ok(app.includes('scheduleProbeProgressClear') && app.includes('}, 3000)'),
    '任务收尾后延迟收起行内进度，不残留在页面上')
  ok(app.includes('不重置整个 offers') && app.includes('entry?.jobId === jobId'),
    '并发探测不重置其他行进度，收尾只清理本任务的行')
  ok(/const runningText = stageText/.test(app) && app.includes('stageText = String(p.message'),
    '进度条文字实时显示当前阶段（预检 / 1/4 指纹…）')
  const probeSrc = await readFile(join(ROOT, 'core/probe/probe.js'), 'utf8')
  ok(probeSrc.includes('onStep = null') && probeSrc.includes('onStep?.({ index, total: totalSteps, label })')
    && probeSrc.includes('3/4 缓存预热') && probeSrc.includes('4/4 缓存复测')
    && runner.includes('onStep: (step) => emit('),
    '探测请求按 1/4…4/4 逐步上报阶段')
  ok(runner.includes("stage: 'done', ok: false, message: `预检未过（${pre.layer}）：${pre.error}`"),
    '预检失败也会发 done 阶段收尾（行内进度不会一直卡在「连接站点 / 检查 Key」）')
  ok(runner.includes("stage: 'done', ok: false, message: 'Key 解密失败'") && runner.includes("stage: 'done', ok: false, message: '站点不存在'"),
    'Key 解密失败 / 站点不存在这些提前退出也发 done 收尾')
  ok(app.includes('const tip = stageText || text'), '行内「探测失败」悬停能看到失败原因原文')
}

console.log('— 5. 渠道状态应用到模型状态：探针页 / 决策页只展示不改路由 —')
{
  const server = await readFile(join(ROOT, 'daemon/server.js'), 'utf8')
  const i18n = await readFile(join(ROOT, 'web/i18n.js'), 'utf8')
  ok(/channelFallback: channelFallbackFor\(db, offerId, score\)/.test(server),
    '状态接口把渠道兜底挂在独立字段，不改 score.status / tags / admission')
  ok(/channelStatus:\s*(?:score\.channelStatus \|\| )?channelStatusForOffer\(/.test(server) && /metrics, channelStatus \}/.test(server),
    '评分与决策候选都携带独立 channelStatus，供两个页面打渠道状态徽章')
  ok(/\['unknown', 'inconclusive', 'stale'\]\.includes\(score\.status\)/.test(server),
    'channelFallback 只在无当前探针结论（unknown / inconclusive / stale）时挂')
  ok(server.includes('if (!status || !status.status || status.status === \'unknown\') return null'),
    '渠道状态不存在（含 unknown）就不标，不编造结论')
  ok(server.includes('channelStatusForOffer(channelMetricsStore, offer)') && server.includes("source: 'channel'"),
    '兜底复用严格模型归因 helper，并标出来源')
  ok(server.includes('item?.primaryModel && names.has(channelNorm(item.primaryModel))'),
    '渠道状态只归因到 primaryModel 对得上的模型，不按分组套给同组其它模型')
  ok(app.includes('score?.channelStatus || score?.channelFallback') && app.includes('channelStatusBadge(channel)'),
    '探针页使用 channelStatus 并复用统一渠道状态徽章')
  ok(app.includes('channelModelStatusOf') && app.includes("error: { label: '不可用'") && app.includes("degraded: { label: '降级'"),
    '渠道错误/失败/离线映射为不可用，降级映射为降级')
  ok(app.includes('来自渠道状态：主模型报错接入准入失败，降级只提示；不改探针评分'),
    '徽章提示明确主模型报错接入准入、降级只提示')
  ok(!app.includes('channelGroupNote') && /\.probe-channel-group \{/.test(css) === false
    && app.includes('渠道分组') && app.includes('${t(\'渠道分组\')}：${groupDisplay'),
    '状态列不再重复显示「渠道分组」小字（分组已在首列，渠道分组仅留在悬浮说明/详情）')
  ok(!/\.probe-channel-src \{/.test(css) && app.includes('from-channel'),
    '渠道徽章不再挂「· 渠道」来源小标，改用信号图标区分来源')
  ok(app.includes("if (name === 'decision' || name === 'probes')") && app.includes('ensureDecisionChannelMetrics()'),
    '进探针页预热渠道状态后台缓存，再刷 state 才看得到兜底')
  ok(i18n.includes("'来自渠道状态：主模型报错接入准入失败，降级只提示；不改探针评分'"),
    '新增渠道状态说明有中英词典')
  ok(!/scores\[offerId\] = \{[^}]*status: channel/.test(server),
    '没有把渠道状态写回探针评分状态字段')
}

console.log('— 6. 网关 key 三态：选择模型 / 智能决策 / 可选智能 —')
{
  ok(app.includes('data-act="gwkey-manual-mode"') && app.includes('data-act="gwkey-smart-mode"')
    && app.includes('data-act="gwkey-optional-smart-mode"'),
    '三种 Key 模型模式按钮都在')
  ok(app.includes("['manual', 'smart', 'optionalSmart'].includes(record?.modelAccessMode)"),
    '前端识别 optionalSmart 模式，不当成旧数据回落')
  ok(app.includes('data-optional-smart-mode='), '模型选择弹层区分可选智能')
  const server = await readFile(join(ROOT, 'daemon/server.js'), 'utf8')
  ok(server.includes('inv.gatewayKeyOptionalSmartActive(keyRecord)') && server.includes('inv.gatewayKeyOptionalSmartActive(auth.keyRecord)'),
    '服务端鉴权与 /v1/models 都按可选智能范围输出')
  const inv = await readFile(join(ROOT, 'core/model/inventory.js'), 'utf8')
  ok(inv.includes('normalizeGatewayKeyModelMode') && inv.includes('gatewayOffersForSmartKey'),
    '模式归一化与供给过滤共用一套口径')
}

console.log(failed === 0 ? '\n全部通过 ✓' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
