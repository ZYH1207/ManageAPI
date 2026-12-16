/**
 * V4.1 Flash 版本判定自检（纯函数 + 静态接线）。
 *
 * 规则（用户第三版，之前「裸名=1017」已作废）：
 *   名字含 1017 → 1017；名字含 0910（含 expires-on-0910）→ 0910；
 *   **其它一律「未标注」**——裸名也算（rapid 同时卖裸名与 -0910，证明裸名不是别名）；
 *   站点描述里写了版本 → 用描述；人工覆盖最高优先；未标注绝不并入任何一类。
 *
 * 钉住八件事：
 *   ① `-1017` → 1017   ② 裸名/`-hc` → 未标注   ③ `-0910` / `-expires-on-0910` → 0910
 *   ④ 站点描述里的版本能认（北辰那种「名字没写、站点写了」）
 *   ⑤ 名字与描述冲突时**名字优先**
 *   ⑥ 描述里的日期（2026-10-17）不误判
 *   ⑦ 人工覆盖优先，清除后回落自动判定
 *   ⑧ 采集的站点文本有长度上限（不把大对象塞库）
 *
 * 用法：node test/check-flash-version.mjs
 */
import { readFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..')
const load = (rel) => import(pathToFileURL(join(ROOT, rel)).href)

let failed = 0
function ok(cond, message, extra) {
  if (cond) console.log(`  ✓ ${message}`)
  else {
    failed += 1
    console.error(`  ✗ ${message}${extra ? `  ← ${extra}` : ''}`)
  }
}
const eq = (actual, expected, message) => ok(actual === expected, `${message}（实际 ${actual}）`)

const { flashVersionOf, flashVersionFromText, resolveFlashVersion, flashOverrideOf, summarizeFlashVersion } =
  await load('core/pricing/flash-version.js')

const dbOf = (overrides = {}) => ({ settings: { flashVersionOverrides: overrides } })

console.log('[1] 名字里带日期的判定')
{
  eq(flashVersionOf('deepseek-v4.1-flash-1017'), 'v1017', '-1017 → 1017')
  eq(flashVersionOf('deepseek-v4.1-flash-0910'), 'v0910', '-0910 → 0910')
  eq(flashVersionOf('deepseek-v4.1-flash-expires-on-0910'), 'v0910', '-expires-on-0910 → 0910')
  eq(flashVersionOf('deepseek-4.1-flash-1017'), 'v1017', '横线写法同样认')
  eq(flashVersionOf('deepseek-v4.1-flash-1214'), 'v1214', '-1214 → 1214')
  eq(flashVersionFromText('DeepSeek-V4.1-Flash-1214'), 'v1214', '站点描述里的 1214 能认')
}

console.log('[2] 裸名与无日期变体 → 未标注（不猜）')
{
  for (const name of ['deepseek-v4.1-flash', 'deepseek-4.1-flash', 'deepseek-flash', 'deepseek-v4.1-flash-hc']) {
    eq(flashVersionOf(name), 'unknown', `「${name}」→ unknown`)
  }
  eq(flashVersionOf('gpt-5.5'), null, '不是这个家族 → null（不画徽章）')
  eq(flashVersionOf('deepseek-v4-flash'), null, 'v4-flash 是另一档模型，不参与版本判定')
}

console.log('[3] 未标注不会被并进 1017 / 0910（用户红线）')
{
  const a = flashVersionOf('deepseek-v4.1-flash')
  ok(a !== 'v1017' && a !== 'v0910', '裸名既不是 1017 也不是 0910')
  // 已知版本 + 未标注：只是「部分没写版本」，不是 1017/0910 混了，所以降一档报
  const g = summarizeFlashVersion([
    { site: '甲', version: 'v1017', source: 'name' },
    { site: '乙', version: 'unknown', source: 'none' },
  ])
  eq(g.version, 'v1017', '已知版本 + 未标注 → 仍报已知版本')
  eq(g.partial, true, '标成 partial（部分未知）')
  eq(g.unknownCount, 1, '报出未标注的条数')
  // 只有 1017 与 0910 同时出现才是真正的「混了」
  const c = summarizeFlashVersion([
    { site: '甲', version: 'v1017', source: 'name' },
    { site: '乙', version: 'v0910', source: 'name' },
  ])
  eq(c.version, 'conflict', '1017 与 0910 同时出现 → 报警')
  ok(Boolean(c.parts?.v1017) && Boolean(c.parts?.v0910), '冲突里分别列出是哪几站')
  // 人工标注相同版本：不管来自几个站、几个分组，都合并成同一个版本组
  const same = summarizeFlashVersion([
    { site: '甲', version: 'v1214', source: 'manual' },
    { site: '乙', version: 'v1214', source: 'name' },
  ])
  eq(same.version, 'v1214', '同版本自动合并')
  eq(same.manual, true, '合并组保留人工标注标记')
}

console.log('[4] 站点描述里写了版本 → 用描述（北辰那种情况）')
{
  const r = resolveFlashVersion(dbOf(), {
    providerId: 'p_x', modelKey: 'deepseek-v4.1-flash', upstreamName: 'deepseek-v4.1-flash',
    groupName: '国模福利分组（内含DS-v4.1-flash-1017）',
  })
  eq(r.version, 'v1017', '裸名 + 分组名写 1017 → 判 1017')
  eq(r.source, 'group', '依据来源标成分组名')
  const none = resolveFlashVersion(dbOf(), {
    providerId: 'p_x', modelKey: 'deepseek-v4.1-flash', upstreamName: 'deepseek-v4.1-flash',
    groupName: '国模福利分组',
  })
  eq(none.version, 'unknown', '分组名里没有版本 → 仍未标注')
  eq(none.source, 'none', '来源标成无依据')
}

console.log('[4b] 分组名里写了版本 → 用分组名（北辰的真实情况）')
{
  // 真实分组名：「[GM1]Deepseek-v4.1(1017)/Minimax-m3.1」，模型名是裸名
  const r = resolveFlashVersion(dbOf(), {
    providerId: 'p_x', modelKey: 'deepseek-v4.1-flash', upstreamName: 'deepseek-v4.1-flash',
    groupName: '[GM1]Deepseek-v4.1(1017)/Minimax-m3.1',
  })
  eq(r.version, 'v1017', '模型名是裸名、分组名带 1017 → 判 1017')
  eq(r.source, 'group', '依据来源标成分组名')
  const g = resolveFlashVersion(dbOf(), {
    providerId: 'p_x', modelKey: 'deepseek-v4.1-flash', upstreamName: 'deepseek-v4.1-flash',
    groupName: 'Deepseek-v4.1(0910)-旧版',
  })
  eq(g.version, 'v0910', '分组名带 0910 → 判 0910')
}

console.log('[5] 名字与描述冲突 → 名字优先')
{
  const r = resolveFlashVersion(dbOf(), {
    providerId: 'p_x', modelKey: 'deepseek-v4.1-flash-0910', upstreamName: 'deepseek-v4.1-flash-0910',
    groupName: '国模分组（内含DS-v4.1-flash-1017）',
  })
  eq(r.version, 'v0910', '名字写 0910、描述写 1017 → 以名字为准')
  eq(r.source, 'name', '来源标成模型名')
}

console.log('[6] 描述里的日期不误判')
{
  eq(flashVersionFromText('2026-10-17 更新'), null, '「2026-10-17 更新」不会被当成 1017')
  eq(flashVersionFromText('版本 1017'), 'v1017', '「版本 1017」能认')
  eq(flashVersionFromText('升级于 2026-10-17，即 1017 版'), 'v1017', '同段里真有 1017 才认')
  eq(flashVersionFromText('价格 0.1017 元'), null, '0.1017 这种小数不算（前后是数字）')
  eq(flashVersionFromText('0910 快照'), 'v0910', '「0910 快照」能认')
}

console.log('[7] 人工覆盖：最高优先，清除后回落自动')
{
  const group = '国模分组（内含DS-v4.1-flash-1017）'
  const key = `p_x::deepseek-v4.1-flash::${group}`
  const db = dbOf({ [key]: '0910' })
  const r = resolveFlashVersion(db, {
    providerId: 'p_x', modelKey: 'deepseek-v4.1-flash', upstreamName: 'deepseek-v4.1-flash', groupName: group,
  })
  eq(r.version, 'v0910', '覆盖压过分组名')
  eq(r.source, 'manual', '来源标成人工指定')
  eq(flashOverrideOf(db, 'p_x', 'deepseek-v4.1-flash', group), 'v0910', '覆盖表按「站 × 模型 × 分组」读得出来')
  // 清除后回落
  const cleared = resolveFlashVersion(dbOf({}), {
    providerId: 'p_x', modelKey: 'deepseek-v4.1-flash', upstreamName: 'deepseek-v4.1-flash', groupName: group,
  })
  eq(cleared.version, 'v1017', '清掉覆盖后回落到分组名')
  eq(cleared.source, 'group', '来源回到分组名')
  // 覆盖只影响这一站、这一分组
  eq(flashOverrideOf(db, 'p_y', 'deepseek-v4.1-flash', group), null, '别的站不受影响')
  eq(flashOverrideOf(db, 'p_x', 'deepseek-v4.1-flash', '别的分组'), null, '同站别的分组不受影响')
}

console.log('[8] 覆盖按「站 × 模型 × 分组」隔离 + 名字与分组冲突')
{
  // 北辰实证：同一个 provider + 同一个裸名，3 个分组里 2 个 1017、1 个未标注
  const db = dbOf({ 'p_x::deepseek-v4.1-flash::[GM3]Deepseek专线': '0910' })
  const g1 = resolveFlashVersion(db, {
    providerId: 'p_x', modelKey: 'deepseek-v4.1-flash', upstreamName: 'deepseek-v4.1-flash',
    groupName: '[GM1]国模福利分组（内含DS-v4.1-flash-1017）',
  })
  eq(g1.version, 'v1017', 'GM1 走分组名 → 1017')
  const g3 = resolveFlashVersion(db, {
    providerId: 'p_x', modelKey: 'deepseek-v4.1-flash', upstreamName: 'deepseek-v4.1-flash',
    groupName: '[GM3]Deepseek专线',
  })
  eq(g3.version, 'v0910', 'GM3 有人工指定 → 0910（同站同模型不同分组互不影响）')
  eq(g3.source, 'manual', '来源是人工指定')
  const conflict = resolveFlashVersion(dbOf(), {
    providerId: 'p_x', modelKey: 'deepseek-v4.1-flash-0910', upstreamName: 'deepseek-v4.1-flash-0910',
    groupName: '国模分组（内含DS-v4.1-flash-1017）',
  })
  eq(conflict.version, 'v0910', '名字 0910 / 分组 1017 → 以名字为准')
  eq(conflict.source, 'name', '来源标成模型名')
  ok(conflict.nameGroupConflict && conflict.nameGroupConflict.group === 'v1017', '冲突信息里带上分组给的那个版本')
  const noConflict = resolveFlashVersion(dbOf(), {
    providerId: 'p_x', modelKey: 'deepseek-v4.1-flash-1017', upstreamName: 'deepseek-v4.1-flash-1017',
    groupName: 'V4.1(1017)',
  })
  eq(noConflict.nameGroupConflict, null, '两边一致时不算冲突')
}

console.log('[9] 接线：版本徽章、动态标注、页面口径一致')
{
  const appSrc = await readFile(join(ROOT, 'web', 'app.js'), 'utf8')
  ok(/flashVersionChipHtml\(decision\.flashVersion/.test(appSrc), '决策页组头挂版本徽章')
  ok(/data-act="set-flash-version"/.test(appSrc), '徽章可点（人工指定入口）')
  ok(/4 位月日版本号/.test(appSrc), '人工标注提示允许 1214 等新版本')
  ok(/依据：\$\{srcLabel\}/.test(appSrc), '悬停写明依据来源')
  ok(/ver-chip\.v0910|\.ver-chip\.v1017/.test(await readFile(join(ROOT, 'web', 'style.css'), 'utf8')), '历史版本样式可分')
  ok(!/groupRatioTagOf/.test(appSrc), '分组倍率后缀不再统一重画')
  ok(!/stripGroupRatioText/.test(appSrc), '分组名尾部倍率串保持原样')
  ok(/priceSubLine/.test(appSrc), '价格列保留原厂百分比')
  ok(!/const priceSub =[\s\S]{0,800}?中转站/.test(appSrc) && /moneyPlain\(candidate\.inCnyPerMtok\)/.test(appSrc), '价格细目去掉「中转站」并用最简数字')
  ok(/data-col="site"><span class="cell-main">\$\{esc\(candidate\.providerName \|\| '—'\)\}<\/span>[\s\S]{0,250}?class="cell-name/.test(appSrc), '模型名在站点名右侧同一行')

  const daemonSrc = await readFile(join(ROOT, 'daemon', 'server.js'), 'utf8')
  ok(/route\('PUT', \/\^\\\/api\\\/flash-version\$\/,/.test(daemonSrc), '有 PUT /api/flash-version 写入口')
  ok(/normalizeFlashVersion/.test(daemonSrc), '服务端接受任意 4 位月日版本')
  ok(/groupName: offerRecord\?\.group \|\| c\.group/.test(daemonSrc), '判定读的是供给自己的分组名（北辰那种）')
  for (const rel of ['core/pricing/pricing.js', 'core/pricing/price-board.js']) {
    ok(!(await readFile(join(ROOT, rel), 'utf8')).includes('flash-version'), `${rel} 没引用版本判定（不参与计算）`)
  }
}

console.log(failed === 0 ? '\n✓ 全部通过' : `\n✗ ${failed} 条失败`)
process.exit(failed === 0 ? 0 : 1)
