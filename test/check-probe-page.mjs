/**
 * 探针页改版自检（纯静态，不联网）。
 *
 * 钉住三件事：
 *   1. 进页面直接就是 Lite 探测 / 全量探测 两个按钮，不再有「探测全部」先展开一步
 *   2. 两个按钮各自悬停（title）讲清发几个请求、测什么
 *   3. 筛选器支持多选（站点 / 分组 / 模型都是复选列表），多选后一键探测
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
  ok(app.includes('data-act="probe-all-lite"') && app.includes('data-act="probe-all-full"'), 'Lite 探测与全量探测两个按钮都在')
  const seg = app.slice(app.indexOf('data-act="probe-all-lite"') - 400, app.indexOf('data-act="probe-all-full"') + 200)
  ok(!/probeModeOpen\s*\?/.test(seg), '两个按钮无条件渲染（进页面就显示）')
  ok(/data-act="probe-all-lite"[^>]*title="\$\{esc\(liteTip\)\}"/.test(app), 'Lite 按钮悬停用 liteTip（发出请求与判定项说明）')
  ok(/data-act="probe-all-full"[^>]*title="\$\{esc\(fullTip\)\}"/.test(app), '全量按钮悬停用 fullTip')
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

console.log(failed === 0 ? '\n全部通过 ✓' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
