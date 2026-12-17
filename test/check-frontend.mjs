/**
 * 前端关键路径自检（Node 直接跑，不需要浏览器）。
 *
 * ## 为什么要这个文件
 *
 * 后端有 100+ 个检查，前端只有少数几个「HTML 字符串包含某段」的断言。
 * 但 2026-11-02 实际踩到的两个 bug 都在前端，而且都**不是**「渲染错了」，
 * 是「渲染对了但事件到不了」：
 *
 *   1. 全局搜索的结果按钮用了 `data-tab`，被主点击处理器里「切页」的分支
 *      更早劫持并 `return`，永远走不到自己的处理器。
 *   2. 路由页第一次点进去连不上活动流——首次 render() 在 setTab() 之前，
 *      那时 #view-route 还是 hidden，连接逻辑走了「不可见就不连」的分支。
 *
 * 这两类问题的共同点：**静态 HTML 断言抓不到，真浏览器点一遍才知道**。
 * 所以这个文件测三样东西：
 *
 *   A. 依赖注入契约（bindRouteView / bindFreeRelay 之类必须传出全部依赖）
 *   B. 「动作名 → 处理器」必须真的存在（grep 源码，不执行浏览器）
 *   C. 关键 DOM 契约：data-* 属性不能撞上更早的分支
 *
 * 用法：node test/check-frontend.mjs
 */
import { readFile } from 'node:fs/promises'

let failed = 0
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed += 1
    console.error(`  ✗ ${msg}${extra ? `  ${extra}` : ''}`)
  }
}

const app = await readFile(new URL('../web/app.js', import.meta.url), 'utf8')
const routeView = await readFile(new URL('../web/route-view.js', import.meta.url), 'utf8')
const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8')

console.log('[A] 依赖注入契约')
{
  // route-view.js 不读全局 state，全靠 bindRouteView 注入
  ok(routeView.includes('export function bindRouteView'), 'route-view 有 bindRouteView')
  ok(/let deps = null/.test(routeView), 'route-view 用 deps 容器而不是全局')
  // 反向检查：不该出现裸的 `state.` 引用（deps.state. 除外）
  const bareState = [...routeView.matchAll(/(?<![\w.$])state\./g)]
  ok(bareState.length === 0, `route-view 无裸 state 引用（发现 ${bareState.length} 处）`)
  // app.js 里必须真的把依赖传进去
  ok(/bindRouteView\(\{\s*state,\s*t,\s*esc,\s*icon,\s*\$/.test(app.replace(/\s+/g, ' ')),
    'app.js 调 bindRouteView 时传齐了 state/t/esc/icon/$')
}

console.log('[B] 数据动作 → 处理器 必须成对存在')
{
  // 这些是「渲染出的按钮」必须有的处理器名。缺一个就是「点了没反应」。
  // ⚠️ 这里要认两种写法：
  //   a) 直接分支：`if (action === 'xxx')`
  //   b) 表驱动：`const X_FIELDS = { 'xxx': ... }` + `if (X_FIELDS[action])`
  // 只查 a) 会误报——路由组那 7 个单选设置是表驱动的（7 个字段共用一段逻辑，
  // 写 7 个 if 反而是坏味道）。
  const REQUIRED_ACTIONS = [
    'rg-new', 'rg-use', 'rg-del', 'rg-algo', 'rg-toggle',
    'rg-expand', 'rg-collapse', 'rg-up', 'rg-down', 'rg-unpattern',
    'rg-model-list', 'rg-first-token', 'rg-all-busy',
    'rg-context', 'rg-session-keep', 'rg-effort', 'rg-effort-level',
    'gs-hit', 'export-menu',
  ]
  for (const act of REQUIRED_ACTIONS) {
    const direct = app.includes(`action === '${act}'`)
    const table = app.includes(`'${act}':`)
    ok(direct || table, `处理器存在：${act}${table && !direct ? '（表驱动）' : ''}`)
  }
  ok(app.includes("data-act=" + String.fromCharCode(34) + "rg-add" + String.fromCharCode(34)), "rg-add 有 change 处理")
}

console.log('[D] 长期验证（令牌续期）与插件版对齐')
{
  ok(app.includes('function tokenExpiryInfo'), '到期四态函数存在')
  ok(app.includes('function tokenRenewalBadge') && app.includes('仅手动'), '续期方式徽章（含仅手动）')
  ok(app.includes('function tokenLastRenewText') && app.includes('tokenRenewError'), '上次续期结果含失败原文')
  ok(app.includes('sessionRenewWarning') && app.includes('只能撑到过期'), '会话导入站的红字警告')
  ok(app.includes('function tokenHealthSummary') && app.includes('后台静默') && app.includes('需人工辅助'), '站点区总览按四档计数')
  ok(app.includes('function testRenewMessage') && app.includes('no-refresh-token'), '续期探测结果翻译（含 no-refresh-token）')
  ok(html.includes('id="token-renew-result"'), '弹窗里有续期结果容器')
  ok(app.includes('function renewalGuide') && app.includes("act: 'renew-chain'"), '续期弹窗由 renewalGuide 给出结论与「立即续期」按钮')
  ok(app.includes('${renewalTile(p)}'), '站点卡续期格复用 renewalTile（与续期弹窗同口径）')
  ok(app.includes("action === 'test-renew'"), 'test-renew 有处理器（点了不会没反应）')
  ok(app.includes('/test-renew'), '请求打到后端 test-renew 端点')
}

console.log('[C] data-* 属性不能撞上更早的分支')
{
  // 主点击处理器里「切页」分支是：
  //   const tab = event.target.closest('[data-tab]')
  //   if (tab) { setTab(...); return }
  // 它在 data-act 之前，所以任何**要自己处理点击**的元素都不能带 data-tab。
  //
  // 这里把「全局搜索结果按钮」当样本钉住：它带了 data-gs-tab。
  ok(routeView.includes('data-gs-tab') || app.includes('data-gs-tab'),
    '全局搜索结果用 data-gs-tab（不用 data-tab）')
  const gsHitBlock = app.slice(app.indexOf("action === 'gs-hit'"), app.indexOf("action === 'gs-hit'") + 400)
  ok(gsHitBlock.includes('dataset.gsTab'), 'gs-hit 处理器读 dataset.gsTab')

  // 切页分支本身存在的确认（如果哪天它被挪到 data-act 之后，这条会提醒复核）
  const tabBranch = app.indexOf("event.target.closest('[data-tab]')")
  const actBranch = app.indexOf("event.target.closest('[data-act]')")
  ok(tabBranch > 0 && actBranch > 0 && tabBranch < actBranch,
    '切页分支确实在 data-act 之前（所以 data-tab 会被劫持）')
}

console.log('[D] SSE 连接时机')
{
  // setTab 切到 route 时必须显式连接：首次 render() 早于 setTab，那时 view 还 hidden。
  // 2026-11-02 改成懒加载后，连接挂在 loadRouteView().then 里，所以这里查的是
  // 「切到 route 的分支里出现了 routeConnect」，而不是固定写法。
  const routeBranch = app.slice(app.indexOf("if (name === 'route')"), app.indexOf("if (name === 'route')") + 400)
  ok(routeBranch.includes('routeConnect'), 'setTab 切到 route 时显式 routeConnect')
  ok(routeBranch.includes('loadRouteView'), '切页时通过 loadRouteView 加载（懒加载）')
  ok(app.includes('routeDisconnect'), '离开路由页时断开')
  // route-view 内部要有幂等保护，否则每次 render 都重建连接
  ok(routeView.includes("routeConnState === 'live') return"), 'routeConnect 幂等（已连着就不重建）')

  // 懒加载的关键：首屏不该下载 route-view（否则「按需」等于没做，实测踩到过）
  ok(/if \(view\.hidden && !routeViewMod\) return/.test(app),
    'renderRoute 在页面不可见且未加载时直接返回（首屏不下 31KB）')
  ok(app.includes('routeViewLoading'), '并发加载共享同一个 Promise（不重复下载）')
}

console.log('[E] 页面清单一致性')
{
  // TABS 里的每个 tab 都必须在 index.html 里有 view 容器
  const tabsMatch = app.match(/const TABS = \[([^\]]+)\]/)
  ok(Boolean(tabsMatch), 'app.js 有 TABS 定义')
  if (tabsMatch) {
    const tabs = tabsMatch[1].split(',').map((s) => s.trim().replace(/['"]/g, '')).filter(Boolean)
    for (const t of tabs) {
      ok(html.includes(`id="view-${t}"`), `TABS 里的 ${t} 有对应 view 容器`)
    }
    // 导航按钮：TABS 里的每个 tab 都该能从侧边栏点到（否则那页打不开）
    // free 是显式隐藏的（HIDDEN_TABS），跳过
    for (const t of tabs) {
      if (t === 'free') continue
      ok(html.includes(`data-tab="${t}"`), `侧边栏有 ${t} 入口`)
    }
  }
}

console.log('[F] 关键交互元素带无障碍标签')
{
  // 探针页的筛选下拉曾经 7 个都没有标签（2026-11-02 修）
  ok(app.includes("探针筛选"), "探针筛选有 aria-label")
  ok(app.includes("自动探测间隔单位"), "探测间隔单位有 aria-label")
  ok(app.includes("自动探测间隔数值"), "探测间隔数值有 aria-label")
}

console.log('[G] 列设置：勾掉的列必须「表头 / 单元格 / CSS」三件齐全')
{
  // 加一列要同时改三处：GWLOG_COLS 的开关、th/td 的 data-col、style.css 的规则。
  // 只加 th 不加 td 的话列设置勾掉那一列，表头消失而数据照着显示，整张表错位。
  const css = await readFile(new URL('../web/style.css', import.meta.url), 'utf8')
  const colsBlock = app.slice(app.indexOf('const GWLOG_COLS'), app.indexOf(']' + String.fromCharCode(10) + 'let hiddenCols'))
  const keys = [...colsBlock.matchAll(/\['([a-z]+)'/g)].map((m) => m[1])
  ok(keys.includes('cachehit'), '网关页最近请求有「命中率」列开关')
  for (const key of keys) {
    ok(
      app.includes(`data-col="${key}"`),
      `列 ${key} 在表格里有 data-col`,
    )
    ok(
      css.includes(`.hide-col-${key} [data-col='${key}']`),
      `列 ${key} 有对应的 hide-col CSS 规则`,
    )
  }
  // 命中率列必须是独立一格，不能只藏在 TOKEN 的 tooltip 里（那正是这次的诉求）
  ok(
    /data-col="cachehit">\$\{cacheHit\}/.test(app),
    '命中率单独一格渲染（不再只是缓存 token 的 tooltip）',
  )
  ok(/function hitCell\(/.test(app), 'hitCell 存在（命中率带迷你比例条）')
}

// ── 站点页「最近调价」：容器已从密钥面板移除（不属于基础 Key 管理），
//    后台加载/行头小点逻辑保留，供其它入口复用 ──────────────────────────
ok(/function loadPriceChanges\(/.test(app), 'loadPriceChanges 存在（展开时才拉，不进 /api/state）')
ok(/api\('GET', `\/api\/price-changes\?providerId=/.test(app), '按站点过滤请求调价记录')
ok(/data-drift="\$\{esc\(p\.id\)\}"/.test(app) && /price-drift-dot/.test(app), '行头有调价小点（默认 hidden）')
ok(/\.price-drift-dot[^{]*\{[^}]*\}/.test(app) || app.includes('price-drift-dot'), '小点有样式/类名')
ok(/refreshDriftMarks\(\)/.test(app) && /days=7/.test(app), '小点用 7 天窗口刷新（与列表 30 天分开）')
ok(/dot\.hidden = !ids\.has\(dot\.dataset\.drift\)/.test(app), '小点只在有变更时显示（否则隐藏）')

// ── 模型能力覆盖面板（原版 web）──────────────────────────────────────
{
  ok(/data-act="open-model-caps"/.test(app), '决策页有「模型能力」入口')
  ok(/id="model-caps-modal"/.test(await readFile(new URL('../web/index.html', import.meta.url), 'utf8')), '有模型能力弹窗容器')
  ok(/\/api\/model-capabilities/.test(app), '面板从 /api/model-capabilities 取当前值')
  ok(/PATCH', '\/api\/settings', \{ modelOverrides/.test(app), '保存走 PATCH /api/settings {modelOverrides}')
  ok(/clear-model-caps/.test(app) && /delete next\[modelId\]/.test(app), '「清除覆盖」删键回落')

  // 解析函数行为：用假 row 喂四组输入
  const vm = await import('node:vm')
  const m = /function readModelOverrideRow\(row\) \{[\s\S]*?\n\}/.exec(app)
  if (!m) { failed += 1; console.log('  ✗ 没找到 readModelOverrideRow') } else {
    const sandbox = { Error, Number, String, Boolean, JSON }
    vm.createContext(sandbox)
    vm.runInContext(m[0], sandbox)
    const row = (fields) => ({ querySelector: (sel) => {
      const key = /data-field="([^"]+)"/.exec(sel)?.[1]
      return fields[key] === undefined ? null : fields[key]
    } })
    const ctx = sandbox.readModelOverrideRow(row({
      contextWindow: { value: '500000' }, maxTokens: { value: '65536' },
      image: { checked: true }, efforts: { value: 'low, high' }, noReasoning: { checked: false },
    }))
    ok(ctx.contextWindow === 500000 && ctx.maxTokens === 65536, '读出头两个数字')
    ok(JSON.stringify(ctx.inputModalities) === '["text","image"]', '勾图片 → text+image')
    ok(JSON.stringify(ctx.reasoningEfforts) === '["low","high"]', '档位按逗号切分')

    const textOnly = sandbox.readModelOverrideRow(row({ image: { checked: false }, noReasoning: { checked: false } }))
    ok(JSON.stringify(textOnly.inputModalities) === '["text"]' && textOnly.reasoningEfforts === undefined, '不勾图片=仅文字；没填档位=不写')

    const noReason = sandbox.readModelOverrideRow(row({ image: { checked: true }, noReasoning: { checked: true }, efforts: { value: 'low' } }))
    ok(JSON.stringify(noReason.reasoningEfforts) === '[]', '勾「不支持推理」→ 空数组（明确否定）')

    let threw = null
    try { sandbox.readModelOverrideRow(row({ contextWindow: { value: '-5' } })) } catch (e) { threw = e }
    ok(threw !== null, '负数前端就拦')
  }
}

// ── 令牌到期语义与通知（原版 web）──────────────────────────────────
{
  ok(app.includes('function tokenDeadlineLine'), 'web 有到期语义函数 tokenDeadlineLine')
  // 2026-12 改版：到期结论只留徽章 + 时间 + 档位/原因；「必须在 X 前…」那套长文案
  // 与 longTerm 根因重复，整段撤掉（卡片与详情都不再各说一遍）
  ok(!app.includes('tokenDeadlineHtml'), '到期长文案不再内联（只留徽章 + 到期时间）')
  ok(/token:\$\{p\.id\}|`token:\$\{p\.id\}/.test(app) || app.includes('token:${p.id}'), '通知中心有令牌到期条目')
  ok(app.includes('系统会自动续期'), '可自动续的文案在')
  ok(app.includes('前到 Chrome 重新登录该站'), '通知中心写明必须重登（Chrome）')

  const vm = await import('node:vm')
  const m = /function tokenDeadlineLine\(p\) \{[\s\S]*?\n\}/.exec(app)
  if (!m) { failed += 1; console.log('  ✗ 没找到 tokenDeadlineLine') } else {
    const sandbox = { fmtDateTime: (v) => '@' + v }
    vm.createContext(sandbox)
    vm.runInContext(m[0], sandbox)
    const auto = sandbox.tokenDeadlineLine({ tokenDeadline: { expiresAt: '2026-12-09T12:00:00Z', autoRenewable: true, level: 'warn' } })
    ok(auto && auto.danger === false && auto.text.includes('会自动续期') && auto.text.includes('@2026-12-09T12:00:00Z'), '可自动续：普通色 + 具体日期', auto && auto.text)
    const manual = sandbox.tokenDeadlineLine({ tokenDeadline: { expiresAt: '2026-12-07T00:00:00Z', autoRenewable: false, level: 'urgent' } })
    ok(manual && manual.danger === true && manual.text.includes('必须在') && manual.text.includes('重新登录'), '必须重登：红字 + 具体日期', manual && manual.text)
    ok(sandbox.tokenDeadlineLine({}) === null, '没有到期信息时不出这一行')

    // 三态文案：验证码拦截 / 有凭据但失败 / 完全没凭据
    const captcha = sandbox.tokenDeadlineLine({ tokenDeadline: { expiresAt: '2026-12-07T00:00:00Z', autoRenewable: false }, autoLogin: { captchaBlocked: true } })
    ok(captcha && captcha.danger === true && captcha.text.includes('验证码') && captcha.text.includes('Chrome'), '验证码站：说清楚只能浏览器同步', captcha && captcha.text)
    const retryable = sandbox.tokenDeadlineLine({ tokenDeadline: { expiresAt: '2026-12-07T00:00:00Z', autoRenewable: false }, autoLogin: { canAutoLogin: true } })
    ok(retryable && retryable.text.includes('测试续期'), '有凭据但失败：指向「测试续期」', retryable && retryable.text)
    const noCred = sandbox.tokenDeadlineLine({ tokenDeadline: { expiresAt: '2026-12-07T00:00:00Z', autoRenewable: false }, autoLogin: { canAutoLogin: false } })
    ok(noCred && noCred.text.includes('填写账号密码'), '没凭据：提示先填账号启用自动登录', noCred && noCred.text)
  }
}

// ── 长期验证三档（原版 web）────────────────────────────────────────
{
  ok(app.includes('function longTermBadge'), 'web 有档位函数 longTermBadge')
  ok(app.includes('完全自动') && app.includes('后台静默') && app.includes('需人工辅助') && app.includes('需手动'), '总览按四档计数')
  ok(/longTermTier\(p\) === 'silent'\) continue/.test(app), '完全自动的站不再进到期通知（不打扰）')

  const vm = await import('node:vm')
  const m = /function longTermBadge\(p\) \{[\s\S]*?\n\}/.exec(app)
  if (!m) { failed += 1; console.log('  ✗ 没找到 longTermBadge') } else {
    const sandbox = {}
    vm.createContext(sandbox)
    const mt = /function longTermTier\(p\) \{[\s\S]*?\n\}/.exec(app)
    vm.runInContext((mt ? mt[0] + '\n' : '') + m[0], sandbox)
    const a = sandbox.longTermBadge({ longTerm: { tier: 'auto', reason: '有账号密码，可自动重登' } })
    ok(a.cls === 'ok', 'auto → 绿「完全自动」', a.label)
    const c = sandbox.longTermBadge({ longTerm: { tier: 'conditional', reason: '只存了 refresh_token，失效后需手动' } })
    ok(c.cls === 'warn', 'conditional → 黄「需人工辅助」', c.label)
    const man = sandbox.longTermBadge({ longTerm: { tier: 'manual', reason: '无凭据，需重新登录' } })
    ok(man.cls === 'manual' && man.label === '未开启自动续期', 'manual → 橙「未开启自动续期」（红留给「已失效」，不混用）', man.label)
    ok(sandbox.longTermBadge({}).label === '未开启自动续期', '老 daemon 没字段时按未开启自动续期（保守）')
    // 半自动/需手动必须带根因；长期自动不带
    const manRc = sandbox.longTermBadge({ longTerm: { tier: 'manual', reason: '无凭据，需重新登录', rootCause: { code: 'no-credentials', text: '没有任何免人工凭据（账号密码 / refresh_token / Chrome 登录态），只能人工登录一次' } } })
    ok(manRc.rootCause && manRc.rootCause.code === 'no-credentials', '需手动带出根因（为什么不能全自动）')
    ok(a.rootCause === null, '长期自动不出根因')
    const condRc = sandbox.longTermBadge({ longTerm: { tier: 'conditional', reason: '只存了 refresh_token', rootCause: { code: 'refresh-only', text: '站点只发了短期 refresh_token、没有账号密码' } } })
    ok(condRc.rootCause && condRc.rootCause.code === 'refresh-only', '半自动也带根因')
  }

  // 橙色档：颜色必须走 token 体系，不许写裸色值
  const css = await readFile(new URL('../web/style.css', import.meta.url), 'utf8')
  ok(/--manual:\s*#[0-9a-f]{6}/i.test(css) && /--manual-soft:\s*#[0-9a-f]{6}/i.test(css), '浅色档新增 --manual / --manual-soft 橙色 token')
  ok(/--manual:\s*rgba\(/.test(css) || /--manual:\s*#[0-9a-f]{6}/i.test(css.slice(css.indexOf("data-theme='dark'"))), '深色档也给了橙色 token')
  ok(/\.badge\.manual\s*\{[^}]*var\(--manual-soft\)[^}]*var\(--manual\)/.test(css), '.badge.manual 用橙色 token（不写裸色值）')

  // 根因渲染：半自动/需手动才出一行，长期自动不出
  ok(app.includes('function longTermRootCauseText'), 'web 有根因取值函数')
  {
    const vm = await import('node:vm')
    const m1 = /function longTermBadge\(p\) \{[\s\S]*?\n\}/.exec(app)
    const m2 = /function longTermRootCauseText\(p\) \{[\s\S]*?\n\}/.exec(app)
    const m0 = /function longTermTier\(p\) \{[\s\S]*?\n\}/.exec(app)
    if (!m1 || !m2 || !m0) { failed += 1; console.log('  ✗ 没找到根因函数') } else {
      const sandbox = {}
      vm.createContext(sandbox)
      vm.runInContext(m0[0] + '\n' + m1[0] + '\n' + m2[0], sandbox)
      const text = sandbox.longTermRootCauseText({ longTerm: { tier: 'manual', rootCause: { code: 'captcha-login', text: '站点登录强制人机验证（ALTCHA），程序无法通过' } } })
      ok(text.includes('程序无法通过'), '根因一句话直接说明「卡在哪」，不是复述失败', text)
      ok(sandbox.longTermRootCauseText({ longTerm: { tier: 'auto' } }) === '', '长期自动不显示根因')
      ok(sandbox.longTermRootCauseText({}) === '', '老 daemon 没根因字段时不出空行')
    }
  }
  // 2026-12 改版：卡片只留一行摘要，根因全文收进「详情」弹窗（openLongTermModal），
  // 不再在窄列里和 tokenDeadline、续期链、错误原文挤成一堵墙。
  ok(app.includes('lt-status lt-status--${guide.tone}') && app.includes('class="lt-timeline"'),
    '详情弹窗按「状态灯 → 事实 → 时间线」渲染（根因收进「为什么」一行）')
  ok(app.includes('function openLongTermModal') && app.includes('function closeLongTermModal'), '「详情」弹窗有开/关函数')
  ok(html.includes('id="longterm-modal"') && html.includes('id="longterm-modal-body"'), 'index.html 里有详情弹窗容器')
  ok(app.includes("'longterm-modal'"), 'Esc 能收起详情弹窗')
  ok(app.includes('var(--manual)'), '根因这行用橙色 token 着色')
  ok(/longTermRootCauseText\(p\) \? t\('根因：\{why\}'/.test(app), '到期通知也带根因一句话')
}

// ── 长期能力探测 UI（原版 web）──────────────────────────────────────
{
  ok(app.includes('function longTermEvidenceText'), 'web 有探测依据函数')
  ok(app.includes("action === 'probe-longterm'") && app.includes('/probe-longterm`'), '重新检测走 probe-longterm 处理器')
  ok(/probe-longterm`, \{ full: true \}/.test(app), '按钮走 full=true 深探')

  const vm = await import('node:vm')
  const m = /function longTermEvidenceText\(probe\) \{[\s\S]*?\n\}/.exec(app)
  if (!m) { failed += 1; console.log('  ✗ 没找到 longTermEvidenceText') } else {
    const sandbox = {}
    vm.createContext(sandbox)
    vm.runInContext(m[0], sandbox)
    const full = sandbox.longTermEvidenceText({ evidence: { browser: 'found-valid', refresh: 'ok', login: 'untested' } })
    ok(full.includes('Chrome 登录态有效') && full.includes('refresh 正常') && full.includes('账号未验证'), '证据翻译成三句人话', full)
    const invalid = sandbox.longTermEvidenceText({ evidence: { browser: 'found-invalid', refresh: 'n/a', login: 'n/a' } })
    ok(invalid.includes('已失效'), '失效的登录态如实写「已失效」', invalid)
    const unknown = sandbox.longTermEvidenceText({ evidence: { browser: 'unknown', refresh: 'n/a', login: 'n/a' } })
    ok(unknown.includes('未验证'), '校验超时写「未验证」而不是「无效」', unknown)
    const cap = sandbox.longTermEvidenceText({ evidence: { browser: 'not-found', refresh: 'fail', login: 'captcha' } })
    ok(cap.includes('验证码拦'), '验证码如实写进依据', cap)
    ok(sandbox.longTermEvidenceText(null) === '' && sandbox.longTermEvidenceText({}) === '', '没探测过就不写依据')
  }
}

// ── 续期链 UI（原版 web）──────────────────────────────────────────
{
  ok(app.includes("act: 'renew-chain'") && app.includes('立即续期'), '续期操作按钮统一为「立即续期」')
  ok(/\/renew-chain`/.test(app), '按钮打 POST /api/providers/:id/renew-chain')
  ok(app.includes('function renewChainSummary') && app.includes('function renewChainStepsLines'), 'web 有续期链结果渲染函数')
  const vm = await import('node:vm')
  const pick = (name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(app)
  const src = [pick('renewMethodLabel'), pick('renewChainSummary'), pick('renewChainStepsLines')].filter(Boolean).map((m) => m[0]).join('\n')
  if (!src) { failed += 1; console.log('  ✗ 没找到续期链函数') } else {
    const sandbox = { fmtDateTime: (iso) => `T(${iso})` }
    vm.createContext(sandbox)
    vm.runInContext(src, sandbox)
    const renewed = sandbox.renewChainSummary({ final: 'renewed', method: 'login', expiresAt: '2026-12-09T00:00:00Z' })
    ok(renewed.includes('已自动续期到') && renewed.includes('账号密码登录'), '成功：写「已自动续期到 X（账号密码登录）」', renewed)
    const failedChain = sandbox.renewChainSummary({ final: 'failed', steps: [{ name: '账号密码登录', ok: false, error: '被验证码拦：ALTCHA' }] })
    ok(failedChain === '全链失败，卡在：被验证码拦：ALTCHA', '失败：写「全链失败，卡在：<原文>」', failedChain)
    const lines = sandbox.renewChainStepsLines({ steps: [{ name: '账号密码登录', ok: false, error: '被验证码拦' }, { name: 'refresh 刷新', ok: true, error: null }, { name: '生成长期令牌', ok: null, error: '跳过' }] })
    ok(lines.length === 3 && lines[0].startsWith('✗') && lines[1].startsWith('✓'), '每步 ✓/✗ + 原文（跳过的用 · ）', JSON.stringify(lines))
    ok(sandbox.renewMethodLabel('browser') === '浏览器登录态' && sandbox.renewMethodLabel('long-lived') === '长期令牌', '方法名翻成人话')
    ok(sandbox.renewChainSummary(null) === '', '没跑过链就不写这一行')
  }
  // 同样收进详情弹窗：卡片只留「详情」按钮
  ok(app.includes('lt-tl-k">为什么') && app.includes('lt-tl-k">下一步'),
    '详情弹窗把「为什么 / 下一步」写进时间线（不再堆诊断区）')
  const css = await readFile(new URL('../web/style.css', import.meta.url), 'utf8')
  ok(/\.badge\.ok\s*\{/.test(css) && /\.badge\.warn\s*\{/.test(css) && /\.badge\.manual\s*\{/.test(css), '三档颜色都在：绿(ok)/黄(warn)/橙(manual)')
}

// ── 站点卡收敛成一行 + 登录按钮不再卡死（2026-12）────────────────────
{
  ok(app.includes('${renewalTile(p)}'), '站点卡用 renewalTile 一行显示自动续期状态')
  ok(app.includes('data-act="open-longterm"'), '摘要行有「详情」按钮（点开看全文）')
  ok(app.includes('function shortText'), '短原因有截断函数（卡片上不换行）')
  ok(html.includes('data-act="toggle-token-import"') && html.includes('id="form-import-session"'),
    '粘贴令牌导入有独立入口（折叠区默认收起）')
  const cssNow = await readFile(new URL('../web/style.css', import.meta.url), 'utf8')
  ok(/\.lt-summary \.lt-reason[^{]*\{[^}]*text-overflow:\s*ellipsis[^}]*white-space:\s*nowrap/.test(cssNow),
    '短原因溢出用省略号、不换行')
  ok(!app.includes('tokenDeadlineHtml'),
    '到期长文案只留徽章，卡片与详情不各说一遍（不再与 longTerm 打架）')
  // 卡片徽章不许堆成一片：清掉「自动刷新」独立徽章、不再单独占一行说浏览器同步
  {
    const m = /<b class="lt-summary">([\s\S]*?)<\/b>/.exec(app)
    const line = m ? m[1] : ''
    const badges = (line.match(/class="badge /g) || []).length
    ok(badges <= 3, '长期验证摘要行最多 3 个徽章（状态 / 档位，不堆成一片）', String(badges))
    ok(!line.includes('tokenRenewalBadge'), '摘要行不再单独放「自动刷新」徽章（信息并进档位）')
    ok(!/<span>\$\{browserSyncText\(p\)\}<\/span>/.test(app),
      '「浏览器同步：…」不再单独占一行（收进「立即同步」按钮 title）')
  }

  // 登录按钮：20 秒硬超时（AbortController）+ finally 恢复，失败原因写进 #token-login-error
  ok(app.includes('LOGIN_REQUEST_TIMEOUT_MS = 45000'), '登录请求有 45 秒硬超时')
  ok(/timeoutMs: LOGIN_REQUEST_TIMEOUT_MS/.test(app), '登录请求把超时传给 api()')
  ok(app.includes('const controller = timeoutMs > 0 ? new AbortController() : null'), 'api() 用 AbortController 实现超时')
  ok(/submitBtn\.textContent = '登录中…'/.test(app), '提交期间按钮文案换成「登录中…」')
  ok(/\} finally \{\s*if \(submitBtn\) \{\s*submitBtn\.disabled = false/.test(app),
    'finally 里恢复按钮（成功/失败/超时/取消都恢复）')
  ok(app.includes('submitBtn.textContent = originalLabel'), '恢复原按钮文案')
  ok(app.includes('登录超时：'), '超时原因写进 #token-login-error')
  ok(app.includes('网络请求失败：'), '网络失败原因写进 #token-login-error')
}

// ── 一键验证捕获：打开站点 → 人机验证 → 自动导入（2026-12）──────────────
{
  ok(app.includes('/capture-login`'), 'POST 打到 /api/providers/:id/capture-login')
  ok(app.includes('/capture-login/status'), '优先轮询后端状态端点（权威口径）')
  ok(app.includes("api('GET', '/api/state'") && app.includes('allowStateFallback'), '状态端点缺失时用 /api/state 指纹兜底')
  ok(app.includes('CAPTURE_POLL_MS = 2000'), '每 2 秒轮询一次')
  ok(app.includes('CAPTURE_MAX_WAIT_MS = 180000'), '最多等 3 分钟（180s）就收手')
  ok(app.includes("phase = 'captured'") && app.includes("phase = 'timeout'"), 'captured / timeout 两态都落到界面')
  ok(/if \(\$\('#login-modal'\)\?\.hidden \|\| cancelledByButton\(\)\) \{\s*phase = 'cancelled'/.test(app), '关弹窗或点「取消等待」都终止循环（不再写）')
  ok(/\} finally \{\s*if \(button\) \{\s*button\.disabled = false/.test(app), 'finally 恢复按钮（成功/失败/超时/取消都恢复）')
  ok(app.includes('没读到新令牌'), 'timeout 文案说清下一步怎么办')
  ok(app.includes('已抓到浏览器里的新令牌并自动导入'), 'captured 文案说清结果与档位')
  ok(app.includes('function setCaptureLoginStatus') && html.includes('id="capture-login-status"'), '进度状态行容器存在')
  ok(app.includes('function captureLoginFingerprint'), '比较的是令牌指纹（不把令牌带进前端逻辑）')
  ok(app.includes("action === 'capture-login'"), '按钮有处理器（点了不会没反应）')
  // 后端新口径 reason：already-valid / new-token / timeout 三种说法
  ok(app.includes("reason === 'already-valid'") && app.includes('浏览器登录态已是最新'), 'already-valid：说「已是最新，令牌可用」')
  ok(app.includes("reason === 'new-token'") && app.includes('已抓到新令牌并自动导入'), 'new-token：说「已抓到新令牌并自动导入」')
  ok(app.includes('但不能自动续期——到期后请重登一次'), '令牌能用但续期链失败时，如实说明「不能自动续期、到期要重登」而不是报失败')
  ok(app.includes('expiresAt = started.expiresAt || null') && app.includes('const expiresText = captureExpiryText('), '到期时间优先取后端返回值，缺了才回落本地字段')
  // 详情弹窗的独立「立即同步」快捷入口
  {
    const start = app.indexOf('function openLongTermModal')
    const modalSrc = app.slice(start, start + 6000)
    ok(modalSrc.includes('lt-primary-actions') && modalSrc.includes('data-act="${esc(spec.act)}"'), '详情弹窗按 guide 渲染主/次操作按钮')
    ok(modalSrc.includes('cancel-browser-login'), '主操作是自动登录时附「取消后台登录」')
    ok(app.includes("if (!$('#longterm-modal')?.hidden) openLongTermModal(providerId)"), '同步完就地刷新详情弹窗')
    ok(app.includes('/sync-from-browser'), '立即同步直调 sync-from-browser（不等新登录）')
  }
}

// ── 「网站令牌」弹窗：首选在上、少见收起（2026-12）──────────────────────
{
  const iLogin = html.indexOf('id="form-login"')
  const iAdv = html.indexOf('id="token-advanced"')
  ok(iLogin > 0 && iAdv > 0 && iLogin < iAdv, '账号登录表单排在令牌导入之前（首选方式在最上面）')
  const detailsTag = (/<details id="token-advanced"[^>]*>/.exec(html) || [''])[0]
  ok(detailsTag && !/\sopen[\s>=]/.test(detailsTag), '令牌导入默认收起（<details> 无 open）')
  ok(app.includes("advanced.open = false"), '每次打开弹窗都把折叠区收回')
  ok(app.includes("advanced.open = true"), '从详情跳「导入/长期令牌」时先展开折叠区（否则跳不过去）')
  ok(html.includes('<summary>导入令牌</summary>') && html.includes('粘贴令牌导入'), '折叠区标题是「导入令牌」，另有「粘贴令牌导入」一键按钮')
  // 优先方式里紧跟一个轻量入口，不再占一大块
  const capBlock = html.slice(iLogin, iAdv)
  ok(!/padding:10px 12px;border:1px dashed/.test(capBlock), '验证入口不再是大边框块（一行小字+按钮）')
  // 输入框：2 行、不撑满
  const ta = (/<textarea name="session"[^>]*>/.exec(html) || [''])[0]
  ok(/rows="2"/.test(ta), '令牌输入框 3 行减到 2 行')
  const cssLogin = await readFile(new URL('../web/style.css', import.meta.url), 'utf8')
  ok(/\.login-advanced-body textarea \{ width: 100%;/.test(cssLogin), '令牌输入框撑满分区宽度（样式统一管，不再写死 max-width）')
  // 冗长说明收敛
  ok(!html.includes('如何取得登录响应'), '「如何取得登录响应」整段删掉')
  // 底部四个按钮仍在
  for (const label of ['登录并保存', '自动登录', '取消后台登录', '用浏览器手动登录', '粘贴令牌导入']) {
    ok(capBlock.includes(label), `新面板按钮还在：${label}`)
  }
  ok(app.includes("if (providerId) await runCaptureLogin(providerId, actionButton)") || app.includes('runCaptureLogin('), '验证入口仍走 capture-login')
}

// ── already-valid 文案：必须带到期时间，不许「到期 —」（2026-12）────────
{
  ok(app.includes('function captureExpiryText'), '有到期文案助手（解析失败整段不写）')
  const vm = await import('node:vm')
  const pick = (name) => new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`).exec(app)
  const m1 = pick('fmtDateTime')
  const m2 = pick('captureExpiryText')
  ok(Boolean(m1 && m2), '两个函数都取得到')
  if (m1 && m2) {
    const sandbox = {}
    vm.createContext(sandbox)
    vm.runInContext(`${m1[0]}\n${m2[0]}`, sandbox)
    const good = sandbox.captureExpiryText('2026-12-06T09:37:52.000Z', null)
    ok(/^（到期 \d{2}-\d{2} \d{2}:\d{2}）$/.test(good), `能解析的时间输出「（到期 MM-DD HH:mm）」（${good}）`)
    ok(sandbox.captureExpiryText(undefined, null, '') === '', '没有时间时整段不写，不会出现「到期 —」')
    ok(sandbox.captureExpiryText('not-a-date') === '', '解析失败也不写，不会出现「到期 —」')
    ok(sandbox.captureExpiryText(null, '2026-12-06T09:37:52.000Z') !== '', '第一个来源缺失时回落下一个来源')
  }
  const helperBody = (/function captureExpiryText\([\s\S]*?\n\}/.exec(app) || [''])[0]
  ok(/Number\.isFinite\(Date\.parse\(value\)\)/.test(helperBody), '助手先判可解析再拼 fmtDateTime（「到期 —」的根因）')
  ok(app.includes('到期后请重登一次'), '续期链失败时说「到期后请重登一次」')
  ok(app.includes('已自动续期到'), '续期链成功时说「已自动续期到 X」')
  ok(app.includes('const chainFailed'), '成功/失败两条文案分开写')
  ok(!app.includes('当前档位：${badge.label}'), '文案收短后不再拖「当前档位」等尾巴')
  // 同类的「到期 —」隐患一起收掉
  ok(!/result\.expiresAt \? `，新到期 \$\{fmtDateTime/.test(app), '续期探测也先判可解析')
  ok(app.includes('captureExpiryText(result.expiresAt)'), '浏览器同步的到期文案走同一个助手')
}

// ── 自动登录（后台浏览器）按钮（2026-12）────────────────────────────────
{
  ok(html.includes('data-act="browser-login"'), '令牌弹窗有「自动登录（后台浏览器）」按钮')
  ok(html.includes('>自动登录</button>'), '按钮文案就是用户看到的名字（自动登录）')
  ok(app.includes("action === 'browser-login'"), '按钮有处理器')
  ok(app.includes('/browser-login`'), 'POST 打到 /api/providers/:id/browser-login')
  ok(app.includes('BROWSER_LOGIN_TIMEOUT_MS = 120000'), '请求超时给 120 秒（Turnstile 实测 13.7s 起）')
  ok(app.includes('后台浏览器登录中…'), '等待期间按钮文案「后台浏览器登录中…」')
  // 四态
  ok(app.includes("phase === 'captured'") && app.includes("phase === 'needs-manual'"),
    'captured / needs-manual 两态各有分支')
  ok(app.includes("result?.phase || 'failed'"), '其它情况按 failed 处理（不给空白）')
  ok(app.includes('已自动登录并导入'), 'captured 文案「已自动登录并导入（到期 X）；续期链：…」')
  ok(app.includes('浏览器没能自动过验证'), 'needs-manual 文案让用户手动过一次')
  ok(app.includes('升级网关后可用'), '后端 404 时提示「升级网关后可用」')
  ok(app.includes('自动登录失败：'), 'failed 时显示后端原文')
  // needs-manual 要把焦点引到手动入口
  ok(app.includes("querySelector('[data-act=\"capture-login\"]')") && app.includes('manualBtn?.focus()'),
    'needs-manual 时焦点直接引到手动入口')
  // finally 恢复
  ok(/\} finally \{\s*if \(button\) \{\s*button\.disabled = false/.test(app), 'finally 恢复按钮（四态都恢复）')
  ok(app.includes('后台浏览器登录超时（2 分钟）') && app.includes('手动过一次'),
    '超时文案说清怎么办')
  ok(app.includes('captureExpiryText(') && app.includes("result && result.expiresAt"), 'captured 的到期时间走同一套兜底（不出现「到期 —」）')
}

// ── needs-manual 不再把人引去「站点验证」死路（2026-12）──────────────────
{
  ok(app.includes('result && result.keepOpen === true'), '按 keepOpen 严格判定窗口是否已弹出')
  ok(app.includes('窗口已弹出（标题含「ManageAPI 站点验证」）'), 'keepOpen：让用户在我们弹出的窗口里完成验证')
  ok(app.includes('最多 10 分钟'), 'keepOpen：说清有效时间')
  ok(app.includes('请改用「打开站点完成验证并自动导入」手动过一次'), '无 keepOpen：才提示改用手动入口')
  {
    // 只有「窗口没留」时才把焦点引到手动入口
    const iGuard = app.indexOf('if (!keepOpen) {')
    const seg = app.slice(iGuard, iGuard + 320)
    ok(iGuard > 0 && seg.includes("querySelector('[data-act=\"capture-login\"]')"), '焦点跳转被 !keepOpen 守住（keepOpen 时不误导）')
  }
  ok(app.includes('若该站把令牌放在浏览器会话存储里，这里读不到，请改用「自动登录（后台浏览器）」'),
    '站点验证超时补一句「会话存储读不到、改用自动登录」')
  // keepOpen 文案里不能出现指向「站点验证」的指引
  const iKeep = app.indexOf('窗口已弹出（标题含')
  const iNext = app.indexOf(": `浏览器没能自动过验证", iKeep)
  ok(iKeep > 0 && iNext > iKeep, '两条文案是三元分支（不是拼在一起）')
}

// ── 自动登录带上输入框里的账号密码（2026-12）────────────────────────────
{
  const iFn = app.indexOf('async function runBrowserLogin')
  // 用函数边界而不是固定长度：这段代码还在长，写死长度会把后面的断言切掉
  const iFnEnd = app.indexOf('\n// ── ', iFn)
  const fnSrc = app.slice(iFn, iFnEnd > iFn ? iFnEnd : iFn + 9000)
  ok(fnSrc.includes("document.querySelector('#form-login')"), '自动登录会读当前登录表单')
  ok(fnSrc.includes('typedCred = typedUser') && fnSrc.includes('{ user: typedUser }'), '只填账号也算一组凭据（沿用已存密码），两样都空才不带')
  ok(fnSrc.includes('typedCred || {}'), '有凭据就带，没有就发空对象（交给库里已保存的）')
  ok(!/typedPassword\s*=\s*String\([^)]*\)\.trim\(\)/.test(fnSrc), '密码不 trim（首尾空格是合法密码，trim 会静默登不上）')
  ok(fnSrc.includes('loginForm.elements.password.value = \'\''), '成功后就地清空密码框')
  ok(app.includes('请先填账号密码：输入框里没有，库里也没有保存过。'), 'needs-credentials 只在两处都没有时出现')
  ok(!app.includes('先在账号密码区填一次账号密码，才能自动登录'), '旧误导文案已撤掉')
  ok(app.includes('const inlineShown = () =>') && app.includes('if (!inlineShown()) toast('), '行内已显示时不再弹重复 toast')
}

// ── 交出窗口后前端要自己发现「验证成功」（2026-12，用户实测：验证完网关没反应）
{
  ok(app.includes('const BROWSER_LOGIN_POLL_MS = 2500'), '交出窗口后每 2.5 秒查一次状态')
  ok(app.includes('const BROWSER_LOGIN_POLL_MAX_MS = 600000'), '最多等 10 分钟（与后端接管窗口时长一致）')
  ok(app.includes('if (keepOpen) startBrowserLoginPoll(providerId, browserLoginBaseline)'), '只有窗口真留给人时才轮询')
  const iPoll = app.indexOf('function startBrowserLoginPoll')
  const iPollEnd = app.indexOf('\nfunction startBrowserLoginPoll', iPoll)
  const pollSrc = app.slice(iPoll, iPollEnd > iPoll ? iPollEnd : iPoll + 4000)
  ok(pollSrc.includes('captureLoginFingerprint(provider) !== baseline.fingerprint'), '成功判据：令牌指纹变化')
  ok(pollSrc.includes("bl.phase === 'captured' && String(bl.at || '') !== baseline.browserLoginAt"), '旧 captured 不算（必须比对时间戳，否则点击后立刻谎报成功）')
  ok(app.includes("browserLoginAt: (beforeLogin && beforeLogin.browserLogin && beforeLogin.browserLogin.at) || ''"), '基线带上 browserLogin.at')
  ok(pollSrc.includes("bl.phase === 'failed' || bl.phase === 'timeout'"), '后端判失败/超时也要停表并如实说明')
  ok(app.split('stopBrowserLoginPoll()').length - 1 >= 4, '停表入口齐全（定义/自动登录入口/捕获入口/Esc 关弹窗）')
  ok(app.includes('正在等你完成验证…（还剩') && app.includes('验证完会自动刷新'), '等待期间文案是活的（带剩余时间）')
}

// ── 账号密码「填一次就记住」（2026-12）────────────────────────────────────
{
  const pwTag = (/<input name="password"[^>]*>/.exec(html) || [''])[0]
  ok(pwTag && !/\srequired/.test(pwTag), '密码框不再是 required（留空=沿用已保存）')
  ok(pwTag.includes('留空 = 沿用已保存的密码'), '密码框占位写明「留空沿用」')
  ok(app.includes("form.elements.user.value = provider?.loginUserName || ''"), '打开弹窗预填账号（后端只给用户名）')
  // 行为变了：打开时先清空，再由 login-credential 把库里那份填进来（不再「永远留空」）
  ok(app.includes("form.elements.password.value = ''") && app.includes("provider?.hasLoginCred"), '打开弹窗先把密码框清空，占位按有无已保存凭据切换')
  ok(app.includes('已保存（留空即沿用上次密码）'), '有已保存凭据时的占位文案')
  {
    const iCred = app.indexOf('const typedCred = typedUser')
    const seg = app.slice(iCred, iCred + 260)
    ok(seg.includes('{ user: typedUser }'), '只填账号时只发 user（后端配已存密码）')
    ok(seg.includes('{ user: typedUser, password: typedPassword }'), '两样都填才带 password')
  }
  ok(app.includes("...(data.password ? { password: data.password } : {})"), '「登录并启用续期」空密码时不发 password 字段')
  ok(app.includes("user: String(data.user || '').trim()"), '登录请求的账号 trim 过')
}

// ── 验证码类型人工标注（用户要求：人第一次登录就知道类型，标一次别再探）──
{
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8')
  const sel = html.slice(html.indexOf('id="captcha-kind-select"'), html.indexOf('id="captcha-kind-select"') + 900)
  const values = [...sel.matchAll(/<option value="([^"]*)"/g)].map((m) => m[1])
  ok(!!sel, '「验证码类型」下拉在网站令牌弹窗里')
  ok(JSON.stringify(values) === JSON.stringify(['', 'none', 'turnstile', 'image', 'slider', 'altcha']),
    '下拉六个候选齐全：自动探测 / 无 / Turnstile / 图片点选 / 滑块 / ALTCHA', values.join(','))
  ok(html.includes('自动探测（默认）') && html.includes('图片 / 点选验证（需要人过）'), '候选项是用户看得懂的话')

  ok(app.includes('const CAPTCHA_KIND_META = {'), '有验证码类型元信息表（标签 + 一句说明）')
  ok(app.includes("captchaSel.value = String(provider?.captchaKind || '')"), '打开弹窗时按后端 captchaKind 回填（空=自动探测）')
  ok(app.includes('captchaSel.dataset.prev = captchaSel.value'), '记住原值，供保存失败时回滚')

  const handler = app.slice(app.indexOf("if (event.target.id === 'captcha-kind-select')"), app.indexOf("if (event.target.id === 'captcha-kind-select')") + 1200)
  ok(handler.includes("api('PATCH', `/api/providers/${providerId}`, { captchaKind: next || null })"),
    '改选后立刻 PATCH 保存；空值传 null（恢复自动探测）', )
  ok(handler.includes('const prev = String(sel.dataset.prev ?? \'\')') && handler.includes('sel.value = prev'),
    '保存失败把下拉恢复回原值')
  ok(handler.includes('没保存上：${error.message}'), '保存失败显示后端错误原文')
  ok(handler.includes('refreshCaptchaKindHint()') && handler.includes('render()'), '保存成功后同步提示并重绘')
  ok(app.includes('已标注为：${info.label}，后台登录不再探测'), '保存成功给一行短反馈')

  ok(app.includes('function captchaNeedsHuman(value)'), '有「只能人过」判定（image/slider/altcha）')
  ok(app.includes('已标注为「${info.label}」：点它会直接打开窗口并填好账号密码'),
    '标成需人过时，自动登录按钮 title 改成「直接打开窗口等你过验证」')
  ok(app.includes("const captchaMark = p.captchaKind ?"), '已标注的站把类型并进卡片 title（不新增行，保持一行摘要）')
}

// ── 长流程必须能中断（用户实测：空密码误点，转起来就没法停）──
{
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8')
  // ① 取消入口存在，且默认收起（不占常态版面）
  const cancelBtn = html.slice(html.indexOf('data-act="cancel-browser-login"'), html.indexOf('data-act="cancel-browser-login"') + 220)
  ok(!!cancelBtn && cancelBtn.includes('hidden'), '「取消后台登录」按钮在页面上、默认隐藏（运行中才出现）')

  // ② 运行中把它显示出来，收尾时藏回去
  ok(app.includes('function setLongRunCancelVisible') && app.includes("btn.hidden = !visible"),
    '运行中显示取消按钮、结束后收起（改的是 hidden，不是新建按钮）')
  ok(app.includes("const run = beginLongRun('browser-login', providerId)"), '自动登录一开始就登记「可取消」状态并放出取消按钮')
  ok(app.includes("const run = beginLongRun('capture-login', providerId)"), '站点验证等待也登记可取消状态')
  ok(app.includes("endLongRun('browser-login', run)") && app.includes("endLongRun('capture-login', run)"),
    '两条长流程都在 finally 里收尾（成功/失败/取消/超时都恢复）')

  // ③ 点取消发的是 cancel 端点
  const handler = app.slice(app.indexOf("if (action === 'cancel-browser-login')"), app.indexOf("if (action === 'browser-login')"))
  ok(handler.includes("api('POST', `/api/providers/${providerId}/browser-login/cancel`, {}, null, { timeoutMs: 15000 })"),
    '点「取消后台登录」发 POST /api/providers/:id/browser-login/cancel')
  ok(handler.includes('已取消（后台浏览器已关，令牌没有改动）'), '取消成功后状态行写「已取消…令牌没有改动」')
  ok(handler.includes("error?.status === 404") && handler.includes('已经结束了'),
    '取消请求 404（这轮已结束）也恢复 UI 并说清楚')
  ok(handler.includes('没有这个接口') && handler.includes('当前网关还没有「取消」这个能力'),
    '区分两种 404：路由不存在说「升级网关后可用」，不假装是已经结束')
  ok(/finally \{[\s\S]{0,120}setLongRunCancelVisible\('browser-login', false\)/.test(handler),
    '取消请求失败也在 finally 里恢复按钮（不会永久禁用）')

  // ④ 后端回 phase='cancelled' 时的文案
  ok(/phase === 'cancelled'[\s\S]{0,200}已取消（后台浏览器已关，令牌没有改动）/.test(app),
    "收到 phase='cancelled' 显示「已取消…令牌没有改动」")
  ok(/if \(run\.cancelled\)[\s\S]{0,120}已取消（后台浏览器已关，令牌没有改动）/.test(app),
    '取消导致那次 POST 抛错时也按「已取消」处理，不谎报失败')

  // ⑤ 站点验证的等待循环能被按钮取消（且不写库）
  ok(/if \(\$\('#login-modal'\)\?\.hidden \|\| cancelledByButton\(\)\) \{\s*phase = 'cancelled'/.test(app),
    '站点验证等待循环：点「取消等待」立刻退出（不再读、不再写）')
  const capCancel = app.slice(app.indexOf("if (action === 'cancel-capture-login')"), app.indexOf("if (action === 'browser-login')"))
  ok(capCancel.includes('run.cancelled = true') && capCancel.includes('已取消等待'), '「取消等待」只翻本地标志、不发请求，并写明确文案')

  // ⑥ 空凭据别开始：不发请求、直接把焦点给账号框
  const guardIdx = app.indexOf("if (!typedCred && !beforeLogin?.hasLoginCred)")
  const postIdx = app.indexOf("api('POST', `/api/providers/${providerId}/browser-login`")
  ok(guardIdx > 0 && guardIdx < postIdx, '空凭据在发请求之前就拦住（账号密码都没填、库里也没存）')
  ok(/先填账号密码[\s\S]{0,200}focus\(\)/.test(app.slice(guardIdx, guardIdx + 400)), '拦截后把焦点送回账号输入框')
}

// ── 库里有密码就填出来（用户：「库里有密码，就让它显示出来呀」）──
{
  const html = await readFile(new URL('../web/index.html', import.meta.url), 'utf8')
  ok(app.includes("api('GET', `/api/providers/${providerId}/login-credential`"),
    '打开弹窗会拉 GET /api/providers/:id/login-credential（单独接口，不进 /api/state）')
  ok(app.includes("fillSavedPassword(providerId, provider, form)"), 'openLoginModal 里真的发起了这次拉取')
  ok(app.includes('if (saved)') || app.includes('pw.value = saved'), '拿到 password 就填进密码框')
  ok(app.includes("if (form.dataset.passwordEdited === '1' || pw.value) return"),
    '用户已经编辑过密码框就不覆盖（异步回来晚了不抢输入）')
  ok(app.includes('bindSavedPasswordEditFlag') && app.includes("pw.addEventListener('input'"),
    '用 input 事件置「已编辑」标记')
  ok(app.includes("pw.placeholder = provider?.hasLoginCred ? '留空 = 沿用已保存的密码' : '首次登录请填密码'"),
    '库里没有密码时框留空，占位按有无已保存凭据切换')
  ok(/catch \(error\) \{[\s\S]{0,160}status === 404\) return/.test(app.slice(app.indexOf('async function fillSavedPassword'))),
    '接口 404（网关没升级）时静默退回旧行为，不报错不弹 toast')
  ok(app.includes('已填入库里保存的密码') && app.includes('要换新的就直接改这个框'), '填好后给一行说明，别让人以为框里是自己填的')
  ok(app.includes("form.dataset.passwordEdited = ''"), '每次打开弹窗重置编辑标记（不会沿用上一次的状态）')
  // 拦截口径没被改坏：仍然只在「框里没有 + 库里也没有」时才拦
  ok(app.includes('if (!typedCred && !beforeLogin?.hasLoginCred)'), '空凭据拦截口径保持：框空且库里没存才拦')
}

// ── 后台登录改异步：立刻返回、2 秒轮询状态、成功后同步余额 ──
{
  const iStart = app.indexOf('// ── 后台登录的异步启动 + 状态轮询')
  const seg = app.slice(iStart, iStart + 6000)
  ok(app.includes('const BROWSER_LOGIN_STATUS_POLL_MS = 2000'), '状态轮询间隔 2 秒')
  ok(app.includes('/browser-login/status'), '轮询读 GET /api/providers/:id/browser-login/status')
  ok(app.includes('const BROWSER_LOGIN_START_TIMEOUT_MS = 120000'),
    'POST 超时留足 120 秒：新后端立刻返回、老同步后端也不误判（异步靠 backend 而不是靠掐客户端）')
  ok(/timeoutMs: BROWSER_LOGIN_START_TIMEOUT_MS/.test(app), 'POST 用启动超时（异步启动契约）')
  ok(app.includes('function browserLoginStatusResult(status)') && app.includes("['starting', 'running', 'idle'].includes(earlyPhase)"),
    '兼容两种后端：直接给最终态（老网关/?sync=1）就采用，给 starting/running 才轮询')
  ok(app.includes('正在启动独立浏览器…'), '点完立刻有「正在启动独立浏览器…」文案')
  ok(app.includes('独立浏览器已启动，正在加载登录页'), '启动后文案进到「加载登录页」阶段')
  ok(app.includes('BROWSER_LOGIN_FINAL_PHASES = [\'captured\', \'needs-manual\', \'needs-credentials\', \'failed\', \'cancelled\', \'timeout\']'),
    'status 的最终态集合齐全（captured/needs-manual/needs-credentials/failed/cancelled/timeout）')
  const dispatch = app.slice(app.indexOf("const phase = result?.phase"), app.indexOf("const phase = result?.phase") + 9000)
  ok(dispatch.includes("phase === 'captured'") && dispatch.includes("phase === 'needs-manual'") &&
      dispatch.includes("phase === 'needs-credentials'") && dispatch.includes("phase === 'cancelled'") &&
      dispatch.includes("phase === 'timeout'"), '最终态都接到现有分支（成功/交人/无凭据/取消/超时/失败）')

  // 余额同步
  ok(app.includes('function waitBalanceSynced(') && app.includes('正在同步余额…'), '成功后进入余额同步轮询并显示「正在同步余额…」')
  ok(app.includes('const BALANCE_SYNC_POLL_MS = 2000') && app.includes('const BALANCE_SYNC_MAX_MS = 40000'), '余额轮询 2 秒一次、最多 40 秒')
  ok(app.includes('余额还没同步上，可点卡片上的「立即同步」'), '余额没等到时给下一步，不谎报成功也不报失败')
  ok(app.includes('function providerBalanceSignature(') && app.includes('providerBalanceSignature(p) !== baselineSignature'),
    '比的是余额指纹（数值+更新时间），不是无条件等')
  ok(app.includes('try { window.focus() } catch {}'), '成功后 best-effort 把面板窗口要回来（失败忽略）')

  // 取消在这条异步流程里仍可用
  ok(seg.includes('if (run && run.cancelled) return { phase: \'cancelled\' }'), '轮询里检查取消标志（点了取消立刻收手）')
  ok(app.includes("if (action === 'cancel-browser-login')"), '取消按钮仍走 cancel 接口')
}

// ── 流程结束按钮状态 / 正文不拼续期链（用户截图：已经出结果了按钮还在转）──
{
  const iFn = app.indexOf('async function runBrowserLogin')
  const iFnEnd = app.indexOf('\n// ── ', iFn)
  const fnSrc = app.slice(iFn, iFnEnd > iFn ? iFnEnd : iFn + 12000)

  // ① 进余额同步阶段就把按钮换掉、取消收起，不能还写「登录中」
  ok(app.includes('const enterBalanceSyncStage = () => {'), '有「进入余额同步阶段」的显式处理')
  const stageSrc = app.slice(app.indexOf('const enterBalanceSyncStage = () => {'), app.indexOf('const enterBalanceSyncStage = () => {') + 320)
  ok(stageSrc.includes("button.textContent = '同步余额中…'"), '同步余额时按钮改成「同步余额中…」')
  ok(stageSrc.includes("setLongRunCancelVisible('browser-login', false)"), '同步余额时收起「取消后台登录」（登录那步已经结束）')
  const iEnter = fnSrc.indexOf('enterBalanceSyncStage()')
  const iWait = fnSrc.indexOf('syncBalanceAfterLogin(providerId')
  ok(iEnter > 0 && iWait > iEnter, '先换按钮状态，再去等余额（顺序对）')
  ok(app.includes('return waitBalanceSynced(providerId, baselineSignature, run)'),
    'syncBalanceAfterLogin 内部才去等余额（组合关系没断）')

  // ② 所有结束路径都收尾：finally 里 endLongRun + 恢复按钮，且余额等待在 try 内
  ok(/\} finally \{[\s\S]{0,160}endLongRun\('browser-login', run\)/.test(fnSrc), 'finally 里一定 endLongRun（异常/超时也跑到）')
  ok(/\} finally \{[\s\S]{0,400}button\.disabled = false[\s\S]{0,200}button\.(?:textContent|innerHTML) = originalLabel/.test(fnSrc),
    'finally 里恢复按钮文字与可用状态（不会永远停在「登录中」）')
  const iFinally = fnSrc.indexOf('} finally {')
  ok(iWait > 0 && iFinally > iWait, '余额同步在 try 里，所以它的超时/报错同样会走到 finally 收尾')

  // ③ 正文只留结论，续期链细节进 title
  ok(fnSrc.includes('const head = `已导入${expiresText}${closedNote(now)}`'), '成功正文收成一句「已导入（到期 X）」')
  ok(!/const line = `已自动登录并导入\$\{expiresText\}\$\{summary \? `；续期链/.test(app), '正文不再把续期链拼进去')
  ok(fnSrc.includes('const detailTitle = [') && fnSrc.includes('summary ? `续期链：${summary}` : \'\''), '续期链摘要挪进 title')
  ok(fnSrc.includes('renewChainStepsLines(result.chain)'), '每步结果也进 title（悬停可查，正文不糊）')
  ok(/const say = \(line, isError = false, titleText = ''\)/.test(app) && app.includes('if (box) box.title = titleText || line'),
    'say() 支持 title，状态行悬停能看到全文')
}

// ── 登录后余额必须自己刷出来（用户：得手动刷新页面才看到余额）──
{
  const iWait = app.indexOf('async function waitBalanceSynced')
  const iWaitEnd = app.indexOf('\n}', iWait)
  const waitSrc = app.slice(iWait, iWaitEnd > iWait ? iWaitEnd : iWait + 1500)

  // ① 不依赖弹窗：整段里不能有「弹窗关了就直接 return」
  ok(!/login-modal'\)\?\.hidden\)\s*return/.test(waitSrc), '余额轮询不看弹窗开没开（关了也继续盯）')
  ok(waitSrc.includes('if (run && run.cancelled) return null'), '只有「用户点了取消」才停（其余照常等）')
  const iPoll = app.indexOf('function startBrowserLoginPoll')
  const iPollEnd = app.indexOf('\nfunction startBrowserLoginPoll', iPoll)
  const pollSrc2 = app.slice(iPoll, iPollEnd > iPoll ? iPollEnd : iPoll + 4000)
  ok(!pollSrc2.includes('watchingModal'), '「等你验证」的轮询也去掉了 watchingModal 提前退出')
  ok(pollSrc2.includes('syncBalanceAfterLogin(providerId, balanceBaseline)'), '交人验证成功后同样跑余额同步（不只自动登录那条路）')

  // ② autoRefresh 关掉时，登录成功仍强制静默刷一次（只这一次，不改开关）
  ok(app.includes('async function noteLoginSuccess(') && app.includes("if (!autoRefresh)"),
    'autoRefresh 关闭时也有补刷分支')
  ok(/async function noteLoginSuccess\([\s\S]{0,400}api\('GET', '\/api\/state'/.test(app),
    '补刷就是静默拉一次 /api/state 并 render（不改用户开关）')
  ok(app.includes('await noteLoginSuccess(providerId)'), '成功分支里确实调用了这条补刷')
  ok(/lastLoginSuccessAt\.set\(providerId, Date\.now\(\)\)/.test(app), '记下「刚登录成功」的时间戳')

  // ③ 判据包含 balanceCheckedAt / tokenStatus
  const iSig = app.indexOf('function providerBalanceSignature(')
  const sigSrc = app.slice(iSig, iSig + 400)
  ok(sigSrc.includes('balanceCheckedAt'), '余额判据含 balanceCheckedAt（后端异步采集时间）')
  ok(sigSrc.includes('tokenStatus'), '余额判据含 tokenStatus（令牌恢复也算已更新）')

  // ④ visibilitychange：关掉自动刷新时，刚登录过（5 分钟内）也补刷
  // 页面里有两处 visibilitychange：分组胶囊量高（靠前）与登录补刷（靠后）。
  // 这里要验的是登录补刷那一处，取最后一次出现。
  const iVis = app.lastIndexOf("document.addEventListener('visibilitychange'")
  const visSrc = app.slice(iVis, iVis + 500)
  ok(visSrc.includes('lastLoginSuccessAt.values()') && visSrc.includes('5 * 60 * 1000'),
    '切回页面时：5 分钟内登录过就补一次静默刷新（关掉自动刷新也生效）')
  ok(visSrc.includes('if (autoRefresh)'), '开着自动刷新时仍走原来的补刷逻辑（没被改坏）')
}

// ── 登录成功就收工：关掉弹窗 + 一条悬浮提示（用户：留框像没登上）──
{
  const iFn = app.indexOf('async function runBrowserLogin')
  const iFnEnd = app.indexOf('\n// ── ', iFn)
  const fnSrc = app.slice(iFn, iFnEnd > iFn ? iFnEnd : iFn + 14000)

  // ① 收工是单一函数，两条成功路径都调它（轮询那条曾漏掉关框）
  ok(app.includes('function finishLoginSuccess(providerId, expiresText) {'), '有统一收工函数 finishLoginSuccess')
  const finSrc = app.slice(app.indexOf('function finishLoginSuccess('), app.indexOf('function finishLoginSuccess(') + 400)
  ok(finSrc.includes('renderKeepScroll()') && finSrc.includes('closeLoginModalOnSuccess()') && finSrc.includes('登录成功，令牌已更新'),
    '收工函数内含 重绘(保滚动) → 关框 → toast 三件事')
  const iFinRender = finSrc.indexOf('renderKeepScroll()')
  const iFinClose = finSrc.indexOf('closeLoginModalOnSuccess()')
  const iFinToast = finSrc.indexOf('登录成功，令牌已更新')
  ok(iFinRender >= 0 && iFinRender < iFinClose && iFinClose < iFinToast, '收工顺序：先 render 再关框再提示')
  ok(app.includes('function closeLoginModalOnSuccess()') &&
     /function closeLoginModalOnSuccess\(\)[\s\S]{0,240}modal\.hidden = true[\s\S]{0,120}delete modal\.dataset\.provider/.test(app),
    '关框独一出口：hidden 置 true 并清掉 dataset.provider（不留半开状态）')

  // ② 两条路径都走同一个收工函数
  ok(fnSrc.includes('finishLoginSuccess(providerId, expiresText)'), 'POST 直接 captured 的路径调用收工函数')
  {
    const iPoll = app.indexOf('function startBrowserLoginPoll')
    const iPollEnd = app.indexOf('\nfunction ', iPoll + 10)
    const pollSrc = app.slice(iPoll, iPollEnd > iPoll ? iPollEnd : iPoll + 4000)
    ok(pollSrc.includes('finishLoginSuccess(providerId, captureExpiryText(provider.adminTokenExpiresAt))'),
      '等验证轮询发现 captured 的路径也调用同一个收工函数（不再各写一遍）')
    ok(!pollSrc.includes('modal.hidden = true'), '轮询那条不再自己写一套关框逻辑（统一入口）')
  }

  // ② 成功提示
  ok(/toast\(`\$\{providerNameOf\(providerId\)\} 登录成功，令牌已更新/.test(app), '成功弹一条「<站名> 登录成功，令牌已更新（到期 …）」')

  // ③ 不成功的分支不许关框
  ok(fnSrc.includes("const tokenRejected = String((result && result.reason) || '') === 'captured-token-invalid'"),
    '「读到的令牌站点不认」不算成功，框留着让人过验证')
  const onlyInCaptured = (() => {
    // 收工调用只应出现在 captured 分支里：统计 captured 到 needs-manual 之间的出现次数
    const a = fnSrc.indexOf("if (phase === 'captured')")
    const b = fnSrc.indexOf("} else if (phase === 'needs-manual')")
    const seg = a >= 0 && b > a ? fnSrc.slice(a, b) : ''
    const inCaptured = (seg.match(/finishLoginSuccess\(/g) || []).length
    const total = (fnSrc.match(/finishLoginSuccess\(/g) || []).length
    return { inCaptured, total }
  })()
  ok(onlyInCaptured.inCaptured > 0 && onlyInCaptured.inCaptured === onlyInCaptured.total,
    'needs-manual / needs-credentials / cancelled / failed / timeout 分支都不调收工（不关框）', JSON.stringify(onlyInCaptured))

  // ④ 余额到了、框已关 → 补一条轻量 toast
  ok(/if \(synced && !LOGIN_MODAL_OPEN\(\)\) \{[\s\S]{0,160}余额已同步/.test(app),
    '余额到达时若弹窗已关，补一条「余额已同步」提示（两条成功路径都有）')
  ok((app.match(/toast\(`\$\{providerNameOf\(providerId\)\} 余额已同步/g) || []).length >= 2,
    '余额补提示两条路径都在，且带站名（只一条，失败/超时静默）')

  // ⑤ 关框不影响余额轮询（沿用上一轮：轮询不看弹窗、只有取消才停）
  ok(!/login-modal'\)\?\.hidden\)\s*return/.test(app.slice(app.indexOf('async function waitBalanceSynced'), app.indexOf('async function waitBalanceSynced') + 1200)),
    '关框不会让余额轮询提前退出（不削弱上一轮的修复）')

  // ⑥ 「打开站点完成验证」成功后同样收工
  const iCap = app.indexOf('async function runCaptureLogin')
  const iCapEnd = app.indexOf('\n// ── ', iCap)
  const capSrc = app.slice(iCap, iCapEnd > iCap ? iCapEnd : iCap + 12000)
  ok(capSrc.includes('capModal.hidden = true') && capSrc.includes('登录成功，令牌已更新'),
    '站点验证成功后也关框 + 弹「登录成功，令牌已更新」')
}

// ── 批量忽略 / 通配 / 对外放行（模型一多了要能一次处理）──
{
  // 抓函数源码：真跑，不做字符串永真断言
  const extractFn = (name) => {
    const start = app.indexOf(name)
    if (start < 0) return ''
    const rest = app.slice(start + name.length)
    const nextFn = rest.search(/\n(?:async )?function |\ndocument\.addEventListener|\n\/\/ ── /)
    return app.slice(start, nextFn < 0 ? app.length : start + name.length + nextFn)
  }
  const globSrc = extractFn('function igGlobMatch')
  ok(globSrc.length > 0, '找到 igGlobMatch 源码（下面按真函数跑）')
  const igGlobMatch = new Function(`${globSrc}; return igGlobMatch`)()
  ok(igGlobMatch('qwen*', 'qwen-2.5-max') === true && igGlobMatch('qwen*', 'deepseek-4.1-flash') === false,
    '通配 qwen* 命中 qwen 开头、不命中别的')
  ok(igGlobMatch('*-preview', 'k3-preview') === true && igGlobMatch('*-preview', 'k3') === false, '通配 *-preview 命中后缀')
  ok(igGlobMatch('QWEN*', 'qwen-2.5') === true, '通配大小写不敏感')
  ok(igGlobMatch('a.b*c', 'axbZZc') === false && igGlobMatch('a.b*c', 'a.bXXXXc') === true, '通配里的 . 按字面量、不当正则')
  ok(igGlobMatch('', 'anything') === false, '空模式不命中任何模型')

  // 组装四个动作函数，注入桩
  const actionsSrc = [
    extractFn('async function bulkIgnoreChecked'),
    extractFn('async function ignoreByGlob'),
    extractFn('async function exposeOnlyChecked'),
    extractFn('async function exposeReset'),
  ].join('\n')
  ok(actionsSrc.includes('bulkIgnoreChecked') && actionsSrc.includes('exposeOnlyChecked'), '四个动作函数源码齐')
  const build = (overrides = {}) => {
    const calls = []
    const toasts = []
    const state = { settings: { ignoredModels: ['old-model'] } }
    const params = {
      api: async (m, p, b) => { calls.push({ m, p, b }); return { settings: { ignoredModels: [] } } },
      state,
      confirm: () => true,
      toast: (msg) => toasts.push(String(msg)),
      knownModels: () => [
        { id: 'qwen-2.5', display: 'qwen-2.5', names: ['qwen-2.5'] },
        { id: 'qwen-3', display: 'qwen-3', names: ['qwen-3'] },
        { id: 'k3-preview', display: 'k3-preview', names: ['k3-preview'] },
      ],
      openIgnoredModels: () => {},
      render: () => {},
      identityOf: (n) => String(n || '').toLowerCase(),
      $: (sel) => (sel === '#ig-glob' ? { value: (overrides.glob || '') } : null),
      igChecked: new Set(overrides.checked || []),
      igGlob: '',
      igFilter: 'all',
    }
    // 真实现：用同一份 globSrc 里取出来的 igGlobMatch
    params.igGlobHits = (pattern, rows) =>
      (rows || []).filter(
        (row) =>
          igGlobMatch(pattern, row.id) ||
          igGlobMatch(pattern, row.display) ||
          (row.names || []).some((n) => igGlobMatch(pattern, n)),
      )
    const factory = new Function(
      ...Object.keys(params),
      `${actionsSrc}
       return { bulkIgnoreChecked, ignoreByGlob, exposeOnlyChecked, exposeReset }`,
    )
    const fns = factory(...Object.values(params))
    return { ...fns, calls, toasts, params }
  }

  // ① 勾选后批量忽略：请求体带所选模型
  {
    const t1 = build({ checked: ['qwen-2.5', 'k3-preview'] })
    await t1.bulkIgnoreChecked(true)
    const call = t1.calls[0]
    ok(call && call.m === 'PATCH' && call.p === '/api/settings', '批量忽略发 PATCH /api/settings')
    ok(call && JSON.stringify(call.b.enforceIgnored) === JSON.stringify(['qwen-2.5', 'k3-preview']),
      '请求体里的 enforceIgnored 就是所选那几个模型', JSON.stringify(call && call.b && call.b.enforceIgnored))
    ok(call && call.b.ignoredModels.includes('qwen-2.5') && call.b.ignoredModels.includes('old-model'),
      '忽略名单是「原有 + 本次所选」（不丢历史）')
  }

  // ①b 用户点「取消」就一个请求都不发
  {
    const t2 = build({ checked: ['qwen-2.5'] })
    t2.params.confirm = null
    const fns2 = (() => {
      const p2 = { ...t2.params, confirm: () => false }
      return new Function(...Object.keys(p2), `${actionsSrc} return { bulkIgnoreChecked }`)(...Object.values(p2))
    })()
    await fns2.bulkIgnoreChecked(true)
    ok(t2.calls.length === 0, '确认框点「取消」时一个请求都不发')
  }

  // ② 通配：先本地试算命中，再发请求（请求里的 id 与命中数一致）
  {
    const t3 = build({ glob: 'qwen*' })
    await t3.ignoreByGlob()
    const call = t3.calls[0]
    ok(call && call.m === 'PATCH' && call.p === '/api/settings', '通配忽略也发 PATCH /api/settings')
    ok(call && JSON.stringify(call.b.enforceIgnored) === JSON.stringify(['qwen-2.5', 'qwen-3']),
      '通配 qwen* 命中 2 个模型，发出去的也是这 2 个', JSON.stringify(call && call.b && call.b.enforceIgnored))
  }
  // ②b 没命中就什么都不改
  {
    const t4 = build({ glob: 'zzz*' })
    await t4.ignoreByGlob()
    ok(t4.calls.length === 0 && t4.toasts.some((m) => m.includes('没有命中')), '通配没命中：不发请求并说明')
  }

  // ③ 只放行所选 → PUT /api/gateway/expose，body 是 custom + model 规则
  {
    const t5 = build({ checked: ['qwen-2.5', 'k3-preview'] })
    await t5.exposeOnlyChecked()
    const call = t5.calls[0]
    ok(call && call.m === 'PUT' && call.p === '/api/gateway/expose', '「只放行所选」发 PUT /api/gateway/expose')
    ok(call && call.b.mode === 'custom' && call.b.rules.length === 2 &&
       call.b.rules.every((r) => r.type === 'model') &&
       call.b.rules[0].modelKey === 'qwen-2.5',
      'body 是 {mode:custom, rules:[{type:model, modelKey}]}', JSON.stringify(call && call.b))
  }

  // ④ 恢复全部放行
  {
    const t6 = build({})
    await t6.exposeReset()
    const settingsCall = t6.calls.find((c) => c.m === 'PATCH' && c.p === '/api/settings')
    const exposeCall = t6.calls.find((c) => c.m === 'PUT' && c.p === '/api/gateway/expose')
    ok(settingsCall && Array.isArray(settingsCall.b.ignoredModels) && settingsCall.b.ignoredModels.length === 0,
      '「全部放行」先清空忽略名单', JSON.stringify(settingsCall && settingsCall.b))
    ok(exposeCall && exposeCall.b.mode === 'all' && Array.isArray(exposeCall.b.rules) && exposeCall.b.rules.length === 0,
      '「全部放行」再恢复对外输出 {mode:all, rules:[]}', JSON.stringify(exposeCall && exposeCall.b))
  }

  // ⑤ 面板上有这些控件 + 当前放行状态文案
  ok(html.includes('group-models') || app.includes('ig-split'), '忽略模型面板仍在（没被这轮改坏）')
  ok(app.includes('data-ig-check=') && app.includes('data-ig-bulk-checked'), '右栏每行有复选框，且有「忽略所选」按钮')
  ok(app.includes('data-ig-glob-run') && app.includes('按此通配忽略'), '有通配输入与「按此通配忽略」按钮')
  ok(app.includes("data-ig-filter=\"ignored\"") || app.includes("'只看已忽略'"), '有「只看已忽略」筛选')
  ok(app.includes("'只看已放行'"), '有「只看已放行」筛选')
  ok(app.includes('function exposedModelKeys()') && !app.includes('exposeStateText'),
    '面板头不再重复显示「对外输出：全部放行」（用户要求删掉）')
  ok(/const hitFilter =[\s\S]{0,220}igFilter === 'ignored'/.test(app), '筛选与搜索叠加（hitSearch && hitFilter）')
}

// 「结论优先」档已删除（2026-12-12 用户要求）：这一组断言守的是它的次行渲染
// （decMsText / decTokensText / decTodayUsageIndex / scoreExplain 截断），功能没了，一起删。

// ── 文案清扫：长说明收进 title、版本区别不再单占一块 ──
{
  const entry = await readFile(new URL('../web/instance-entry.js', import.meta.url), 'utf8')
  const i18n = await readFile(new URL('../web/i18n.js', import.meta.url), 'utf8')

  // ② 版本区别只在 title 里，不再有专门的说明块
  ok(!entry.includes('instance-entry-note'), '网关页那块「版本区别」说明已删除（不再单独占一块）')
  ok(!entry.includes("createElement('p')"), '也不再往网关页插说明段落')
  ok(entry.includes('badge.title = `${explain}'), '说明文字收进顶部版本号的 title（悬停可见）')
  ok(entry.includes('此域名始终连接这台电脑的正式实例'), '那条解释的原话还在（只是挪了位置，没丢信息）')

  // ① 几条长说明：原文只在 title 里，正文换成了短句
  // 局域网卡片只在开启后出现（关闭时整块不渲染），不再有「关闭时…」的正文说明
  const longSentences = [
    ['其中 {n} 个模型在不同站写法不一', '同模型合并的详细说明'],
    ['点左边的模型组', '忽略面板的导览说明'],
  ]
  for (const [needle, label] of longSentences) {
    const idx = app.indexOf(needle)
    const before = idx > 0 ? app.slice(Math.max(0, idx - 200), idx) : ''
    // 长说明要么收在 title 里，要么收在「标题后的问号」展开区（qHint）里——
    // 两种都不允许默认铺在正文占地方
    ok(idx > 0 && (before.includes('title=') || before.includes('qHint(')), `${label}：收在 title / 问号里，正文不再铺开`)
  }
  // 正文换成了这些短句
  const shortForms = [
    '{n} 个模型跨站写法不一，已合并排序。',
    '灰=已忽略（不参与比价/决策/探针/网关），橙=在用。',
  ]
  for (const text of shortForms) ok(app.includes(text), `正文短句在：${text.slice(0, 14)}…`)
  ok(app.includes('pricing-sheet-tab') && app.includes("tabBtn('verify'") && app.includes("tabBtn('bill'"), '价格校验与账单核对都已搬进定价弹窗')
  ok(app.includes('pricingToolCache') && app.includes('pricingToolCache.verify = html'), '两个工具页签的结果按站点缓存（切走再切回不丢）')
  ok(app.includes('void calibPreviewRun()'), '点开「价格校验」自动读一次目标与花费')
  ok(app.includes('void runBillCalibrate()'), '点开「账单核对」自动读一次账单')
  ok(
    app.includes('<div id="calib-report" class="pricing-tool-result">${pricingToolCache.verify}</div>') &&
      app.includes('<div id="calib-result" class="pricing-tool-result">${pricingToolCache.bill}</div>'),
    '重建面板时把缓存结果写回（页签不会又变空）',
  )

  // ③ 空状态最多一行：不许有「导览式」长文案
  {
    const emptyRe = /class="empty[^"]*"[^>]*>\s*<p[^>]*>([^<]{80,})/g
    let hit = null
    let m
    while ((m = emptyRe.exec(app))) { hit = m[1]; break }
    ok(!hit, '没有超过 80 字的空状态文案（空状态最多一行）', hit ? hit.slice(0, 60) : '')
    ok(!app.includes('这里会展示'), '没有「这里会展示 X、Y、Z」这种导览式空状态')
  }

  // ④ 中英两份都在：新短句必须有英文条目（否则切英文会露中文）
  for (const text of shortForms) {
    const key = text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    ok(new RegExp(`'${key}':\\s*'`).test(i18n), `英文词典收录了：${text.slice(0, 14)}…`)
  }
}

// ── 分组别名：只改显示，不动内部键 ──
{
  const cssNow = await readFile(new URL('../web/style.css', import.meta.url), 'utf8')
  const extractFn = (name) => {
    const start = app.indexOf(name)
    if (start < 0) return ''
    const rest = app.slice(start + name.length)
    const nextFn = rest.search(/\n(?:async )?function |\ndocument\.addEventListener|\n\/\/ ── /)
    return app.slice(start, nextFn < 0 ? app.length : start + name.length + nextFn)
  }
  const tStub = (key, vars) => String(key).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? vars[k] : m))
  const escStub = (v) => String(v == null ? '' : v).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]))

  const factory = (stateObj) => {
    const body = [
      extractFn('function groupAliasOf'),
      extractFn('function groupDisplay'),
      extractFn('function groupChipHtml'),
      extractFn('async function renameGroup'),
      extractFn('function mergeStatePatch'),
      extractFn('async function saveGroupAlias'),
    ].join('\n')
    const calls = []
    const toasts = []
    const api = async (m, p, b) => { calls.push({ m, p, b }); return stateObj }
    const promptFn = () => promptReturn
    let promptReturn = ''
    const fns = new Function(
      'state', 't', 'esc', 'groupChipOf', 'api', 'render', 'toast', 'prompt', 'encodeURIComponent', 'providerPrompt',
      `${body} return { groupAliasOf, groupDisplay, groupChipHtml, renameGroup, saveGroupAlias }`,
    )(
      stateObj,
      tStub,
      escStub,
      () => 'chip-class',
      api,
      () => {},
      (m) => toasts.push(String(m)),
      (...a) => promptFn(...a),
      encodeURIComponent,
      { set v(x) { promptReturn = x }, get v() { return promptReturn } },
    )
    return { fns, calls, toasts, setPrompt: (v) => { promptReturn = v } }
  }

  // ① 显示：有别名用别名、没别名用原名
  {
    const st = { settings: { groupAliases: { 'p1::国模-007 p哥 dsv4.1': '我的便宜站' } } }
    const { fns } = factory(st)
    ok(fns.groupDisplay('p1', '国模-007 p哥 dsv4.1') === '我的便宜站', '有别名时显示别名')
    ok(fns.groupDisplay('p1', '别的分组') === '别的分组', '没有别名时显示原名')
    ok(fns.groupAliasOf('p1', '国模-007 p哥 dsv4.1') === '我的便宜站', '别名按 providerId::原分组名 查')
    ok(fns.groupDisplay('p2', '国模-007 p哥 dsv4.1') === '国模-007 p哥 dsv4.1', '别名不跨站串用')
  }

  // ④ 有别名时 chip 的 title 带原名 + 小圆点标记
  {
    const st = { settings: { groupAliases: { 'p1::g1': '我的分组' } } }
    const { fns } = factory(st)
    const html = fns.groupChipHtml('p1', 'g1')
    ok(html.includes('我的分组'), 'chip 上显示别名')
    ok(html.includes('原名：g1'), 'chip 的 title 里保留原名（悬停可查）')
    ok(html.includes('ga-dot') && html.includes('data-aliased="1"'), '有别名时带视觉标记')
    const plain = fns.groupChipHtml('p1', 'other')
    ok(!plain.includes('ga-dot') && !plain.includes('data-aliased'), '没别名时不加标记')
  }

  // ②③ 改名：PUT + 留空发 null
  {
    const st = { settings: { groupAliases: { 'p1::g1': '旧名字' } } }
    const { fns, calls, toasts, setPrompt } = factory(st)
    setPrompt('  新名字  ')
    await fns.renameGroup('p1', 'g1')
    ok(calls.length === 1 && calls[0].m === 'PUT' && calls[0].p === '/api/providers/p1/group-alias',
      '改名发 PUT /api/providers/:id/group-alias', JSON.stringify(calls[0] && calls[0].p))
    ok(calls[0].b.group === 'g1' && calls[0].b.alias === '新名字',
      'body 是 {group: 原始分组名, alias: 自定义名}（去空白）', JSON.stringify(calls[0].b))
    ok(toasts.some((m) => m.includes('已改名') && m.includes('原名 g1')), '成功后 toast 写明原名')

    const t2 = factory(st)
    t2.setPrompt('')
    await t2.fns.renameGroup('p1', 'g1')
    ok(t2.calls[0] && t2.calls[0].b.alias === null, '留空发 alias: null（清除别名）')

    const t3 = factory(st)
    t3.setPrompt(null)
    await t3.fns.renameGroup('p1', 'g1')
    ok(t3.calls.length === 0, '点取消不发请求')
  }

  // ⑤ 内部键仍用原始 group（别名只出现在显示层）
  ok(app.includes('function groupAliasOf(providerId, group)') && app.includes('state.settings?.groupAliases'),
    '别名存在 settings.groupAliases 里')
  ok((app.match(/groupAliasOf\(/g) || []).length <= 6, 'groupAliasOf 只在显示层被调用（没扩散到逻辑里）',
    String((app.match(/groupAliasOf\(/g) || []).length))
  ok(app.includes("groupChipOf(p.id, k.group)") && app.includes('groupChipOf(providerId, group)'),
    'chip 的样式类仍按原始 group 算（不是按别名）')
  ok(/await api\('PUT', `\/api\/providers\/\$\{encodeURIComponent\(providerId\)\}\/group-alias`, \{[\s\S]{0,80}group,/.test(app),
    '改名请求带的是原始 group 变量，不是 groupDisplay 的结果')
  ok(!/groupDisplay\([^)]*\)\s*(?:,|\])/.test(app.slice(app.indexOf('function exposedModelKeys'), app.indexOf('function exposedModelKeys') + 600)),
    '对外放行（expose）里没有拿别名当 key')
  ok(cssNow.includes('.ga-dot'), '别名小圆点样式在')

  // 入口：站点卡分组胶囊双击即可改名
  ok(app.includes('data-act="rename-group"'), '站点卡的分组胶囊带改名铅笔')
  ok(app.includes("document.addEventListener('dblclick'") && app.includes('beginInlineGroupRename(chip, providerId, group)'),
    '双击分组胶囊进入内联改名（单击仍是看清单，不冲突）')
  ok(app.includes('function beginInlineGroupRename(') && app.includes("input.className = 'ga-input'"),
    '内联改名：chip 就地变输入框，Enter / 失焦保存，Esc 取消')
  ok(!app.includes("data-rename-group") || !/data-col="group"[^>]*data-rename-group/.test(app),
    '决策页行内的 chip 上没有改名入口（那儿太挤）')
  ok(/focusout[\s\S]{0,1100}?saveGroupAlias\(providerId, group, next, \{ allowClear: false \}\)/.test(app),
    '分组标题失焦直接保存别名（不弹 prompt）')
  ok(/scope: \{ providerId, group: group \|\| '' \},[\s\S]{0,180}?title: group \? groupDisplay\(providerId, group\) : t\('未指定分组'\)/.test(app),
    '分组弹窗标题显示别名，内部 scope 仍用原始 group')
  ok(!app.includes('stripGroupRatioText') && !app.includes('groupRatioTagOf'),
    '分组名不再自动剥离尾部倍率')
  ok(/function groupTitleEl\(target\) \{\s*return target\?\.closest\?\.\('#group-models-title\[data-rename-group\]'\) \|\| null/.test(app),
    '编辑态关闭时失焦事件也不会读 undefined.length')
  {
    const mergeSrc = /function mergeStatePatch\(patch\) \{[\s\S]*?\n\}/.exec(app)?.[0]
    ok(Boolean(mergeSrc), '有统一的状态补丁合并函数')
    if (mergeSrc) {
      const merge = new Function('state', `${mergeSrc}; return mergeStatePatch`)({ providers: ['a'], settings: { x: 1 } })
      const merged = merge({ providers: undefined, settings: { x: 2 } })
      ok(Array.isArray(merged.providers) && merged.providers.length === 1, '部分状态里 providers 缺失不会抹掉原值')
      ok(merged.settings.x === 2, '部分状态里明确返回的键仍会更新')
    }
    ok(/async function saveGroupAlias[\s\S]{0,900}?state = mergeStatePatch\(result\.state \|\| result\)/.test(app),
      '分组别名保存解包接口返回的完整状态再合并（不刷新立即生效）')
    const serverSrc = await readFile(new URL('../daemon/server.js', import.meta.url), 'utf8')
    const aliasRoute = serverSrc.slice(serverSrc.indexOf("route('PUT', /^\\/api\\/providers"), serverSrc.indexOf("route('PATCH', /^\\/api\\/providers"))
    ok(aliasRoute.includes('state: await buildState()'),
      '别名接口等新状态组装完成后才返回，避免前端立刻拿到旧别名')
    ok(/state = light && state \? mergeStatePatch\(next\) : next/.test(app),
      '自动刷新的轻量状态也走同一个安全合并')
  }
  {
    const renameBlock = app.slice(app.indexOf('let groupTitleOriginal'), app.indexOf("document.addEventListener('click'", app.indexOf('let groupTitleOriginal')))
    ok(!/\.innerText\b/.test(renameBlock), '标题回退统一用 textContent，不读 detached 节点的 innerText')
    ok(/focusout[\s\S]*?next === groupTitleOriginal[\s\S]*?return/.test(renameBlock),
      '删空标题时不发 PUT，直接显示原名')
    ok(/\{\s*allowClear: false\s*\}/.test(renameBlock), '标题改名禁止把别名保存成空串')
    const inlineBody = [
      extractFn('function mergeStatePatch'),
      extractFn('async function saveGroupAlias'),
    ].join('\n')
    const localState = { settings: { groupAliases: {} } }
    let putBody = null
    const src = new Function('state', 'api', 'render', 'toast', 'encodeURIComponent',
      `${inlineBody} return { mergeStatePatch, saveGroupAlias }`)(
      localState,
      async (m, p, b) => { putBody = { m, p, b }; return {} },
      () => {}, () => {}, encodeURIComponent,
    )
    ok(await src.saveGroupAlias('p1', '国模-005 特殊渠道 ×0.05', '我的分组', { allowClear: false }) === true,
      '标题改名可直接复用别名保存 helper')
    ok(putBody && putBody.b.group === '国模-005 特殊渠道 ×0.05' && putBody.b.alias === '我的分组',
      '保存别名时 group 仍是原始名，不带显示层清理结果')
    const unboxSrc = new Function('state', 'api', 'render', 'toast', 'encodeURIComponent',
      `${inlineBody} return { mergeStatePatch, saveGroupAlias, getState: () => state }`)(
      { settings: { groupAliases: {} } },
      async () => ({ state: { settings: { groupAliases: { 'p1::g1': '新名字' } } } }),
      () => {}, () => {}, encodeURIComponent,
    )
    await unboxSrc.saveGroupAlias('p1', 'g1', '新名字')
    ok(unboxSrc.getState().settings.groupAliases['p1::g1'] === '新名字',
      '接口把完整状态放在 state 字段时也要解包合并')
  }
}

console.log('')
console.log('\n[批量建 Key] 站点定价页按分组多选，只创建所选的 Key')
{
  ok(app.includes('const siteCatalogKeySelection = new Set()'), '选择只存分组名，不缓存 Key 原文')
  ok(app.includes('data-act="catalog-pick-group-key"') && app.includes('catalog-create-selected-keys'),
    '分组胶囊可直接勾选，并有单独的创建按钮')
  ok(app.includes('/key-groups') && app.includes('/create-group-keys'),
    '候选分组与创建各走一个接口')
  ok(/concurrency:\s*2/.test(app), '前端默认 2 并发，不做无限并发')
  const pickHandler = app.slice(app.indexOf("if (action === 'catalog-pick-group-key')"), app.indexOf("if (action === 'catalog-create-selected-keys')"))
  ok(pickHandler.length > 0 && !/info\?\.selectable/.test(pickHandler), '分组勾选不因不可建 Key 被拦住')
  ok(!/catalog-pick-chip[^`]*disabled/.test(app), '分组胶囊保留浏览能力，不输出 disabled')
  const cssBulk = await readFile(new URL('../web/style.css', import.meta.url), 'utf8')
  ok(cssBulk.includes('.catalog-pick-chip.is-key-picked'), '勾选态有独立样式')
}

console.log('\n[自动登录回归] 手动选验证码 + 已有登录态入口都要在新面板上可用')
{
  ok(html.includes('id="captcha-kind-select"'), '验证码类型下拉仍在登录弹窗里（标一次就不再探测）')
  ok(html.includes('id="captcha-kind-hint"'), '验证码类型有可见反馈节点（保存成功/失败能看到）')
  ok(app.includes("if (hint) hint.textContent = info.note || ''"), '刷新提示时回填当前验证码类型说明')
  ok(app.includes("api('PATCH', `/api/providers/${providerId}`, { captchaKind: next || null })"), '下拉变更会持久化 captchaKind（空值恢复自动探测）')
  ok(app.includes('后台登录不再探测'), '保存成功提示明确「后台登录不再探测」')
  ok(html.includes('data-act="capture-login"') && html.includes('data-act="cancel-capture-login"'), '手动完成验证并自动取令牌的入口与取消按钮都在')
  ok(app.includes("if (action === 'capture-login')"), '手动验证入口有处理器（复用已有登录态/等新令牌）')
  ok(app.includes('reason === \'already-valid\'') && app.includes('浏览器登录态已是最新'), '已有有效登录态直接提示「已是最新」，不再重复登录')
}

if (failed) {
  console.log(`${failed} 项失败`)
  process.exit(1)
}
console.log('全部通过 ✓')