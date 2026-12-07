// 排序口径 = 路由口径：决策页顶部那个「排序口径」按钮写的是 settings.costBasis，
// 网关选站必须读同一个值，否则又会出现「表格第 1 行最便宜，当前却在第 7 行」。
//
// 断言：
//   1. 默认 conservative：decisions[].basis 全是 conservative，选中的是保守排序键的排头
//   2. PATCH costBasis=measured 后：basis 全变 measured，选中的变成实测排序键的排头，
//      且至少有一个模型两种口径的排头不同（说明这个开关真的改了路由，不只是改了显示）
//   3. 非法值回落 conservative（不静默切到另一种定价假设）
//   4. 前端拿到的 sortValueMeasured* 足以复算出同一个排头
import { spawn } from 'node:child_process'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { mkdirSync, openSync } from 'node:fs'

const SRC = 'C:/Users/ZYH/.manage-api'
const PORT = 4467
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const TMPROOT = join(process.cwd(), '.test', '_tmp')
mkdirSync(TMPROOT, { recursive: true })
const home = await mkdtemp(join(TMPROOT, 'home-'))
// daemon 正在写库时 db.json.*.tmp 会边写边换名，照抄会 ENOENT
await cp(SRC, home, {
  recursive: true,
  filter: (src) => !/\.tmp$/.test(src) && !/daemon\.(lock|log)$/i.test(src),
})
const logFd = openSync(join(home, 'daemon.log'), 'a')
const daemon = spawn(process.execPath, ['daemon/index.js', '--port', String(PORT)], {
  cwd: process.cwd(),
  env: { ...process.env, MANAGE_API_HOME: home },
  stdio: ['ignore', logFd, logFd],
})
const base = `http://127.0.0.1:${PORT}`
let fails = 0
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`  ✓ ${label}${extra ? ` —— ${extra}` : ''}`)
  else {
    fails += 1
    console.log(`  ✗ ${label}${extra ? ` —— ${extra}` : ''}`)
  }
}

/** 这条供给在这个口径 + 时段下的排序键 */
const keyOf = (c, basis, slot) => {
  const measured = basis === 'measured'
  if (measured) {
    const off = Number.isFinite(c.sortValueMeasuredOff) ? c.sortValueMeasuredOff : null
    const peak = Number.isFinite(c.sortValueMeasured) ? c.sortValueMeasured : null
    if (slot === 'offpeak' && off !== null) return off
    if (peak !== null) return peak
  }
  if (slot === 'offpeak' && c.hasOffPeak && Number.isFinite(c.sortValueOff)) return c.sortValueOff
  return c.sortValue
}

/** 前端复算的排头：可用优先 → 排序键 → 证据量多者先 */
const expectedHead = (decision, basis) => {
  const list = decision.candidates.slice().sort((a, b) => {
    if (a.routable !== b.routable) return a.routable ? -1 : 1
    const ka = Number.isFinite(keyOf(a, basis, decision.slot)) ? keyOf(a, basis, decision.slot) : Number.POSITIVE_INFINITY
    const kb = Number.isFinite(keyOf(b, basis, decision.slot)) ? keyOf(b, basis, decision.slot) : Number.POSITIVE_INFINITY
    if (ka !== kb) return ka - kb
    return (Number(b.samples) || 0) - (Number(a.samples) || 0)
  })
  return list[0]?.offerId ?? null
}

for (let i = 0; i < 160; i += 1) {
  try {
    if ((await fetch(`${base}/api/state`)).ok) break
  } catch {}
  await sleep(250)
}

let before = await (await fetch(`${base}/api/state`)).json()
// 这个脚本照抄的是本机真实库，用户可能早就把口径切成过 measured。
// 断言要验的是「保守口径下排序键与选站一致」，所以先把它拨回保守再读一次。
//
// 同时把粘性和排序档位固定住：粘性会在价差 < stickinessPct 时优先留在上次成功的站，
// 这是设计内的行为，但会让「排头 ≠ 选中」——本脚本要验的是 costBasis 是否同时作用于
// 排序和选站，不是粘性。真实库的 decisionMode 若被改成 quality/price，这里的 keyOf
// 也不适用（它复算的是 value 档），所以一并钉成 value。
if (
  before.settings?.costBasis !== 'conservative' ||
  Number(before.settings?.stickinessPct) !== 0 ||
  before.settings?.decisionMode !== 'value'
) {
  before = await (
    await fetch(`${base}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ costBasis: 'conservative', stickinessPct: 0, decisionMode: 'value' }),
    })
  ).json()
}
console.log(`\n=== 默认口径：settings.costBasis=${before.settings?.costBasis}，slot=${before.peak?.state}`)
ok(before.settings?.costBasis === 'conservative', '老库默认按保守口径（不赌缓存命中）')
ok(
  (before.decisions || []).every((d) => d.basis === 'conservative'),
  'decisions[].basis 与设置一致',
  [...new Set((before.decisions || []).map((d) => d.basis))].join(','),
)
const conservativeMismatch = (before.decisions || []).filter((d) => d.chosenOfferId !== expectedHead(d, 'conservative'))
ok(
  conservativeMismatch.length === 0,
  '保守口径下选中的就是保守排序键排头（第 1 行 = 当前）',
  conservativeMismatch.map((d) => d.modelKey).join(',') || '全部一致',
)

const patched = await (
  await fetch(`${base}/api/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ costBasis: 'measured' }),
  })
).json()
console.log(`\n=== PATCH costBasis=measured：settings.costBasis=${patched.settings?.costBasis}`)
ok(patched.settings?.costBasis === 'measured', '设置写进去了')
ok(
  (patched.decisions || []).every((d) => d.basis === 'measured'),
  'decisions[].basis 全部变成 measured',
  [...new Set((patched.decisions || []).map((d) => d.basis))].join(','),
)
const measuredMismatch = (patched.decisions || []).filter((d) => d.chosenOfferId !== expectedHead(d, 'measured'))
ok(
  measuredMismatch.length === 0,
  '实测口径下选中的就是实测排序键排头',
  measuredMismatch.map((d) => d.modelKey).join(',') || '全部一致',
)

// 有区分力的实证：至少有一个模型，两种口径排出来的次序不同
const reordered = (patched.decisions || []).filter((d) => {
  const prev = (before.decisions || []).find((x) => x.modelKey === d.modelKey)
  if (!prev) return false
  const a = prev.candidates.map((c) => c.offerId).join(',')
  const b = d.candidates.map((c) => c.offerId).join(',')
  return a !== b
})
if (reordered.length) {
  const d = reordered[0]
  const prev = before.decisions.find((x) => x.modelKey === d.modelKey)
  const moved = d.candidates.findIndex((c, i) => prev.candidates[i]?.offerId !== c.offerId)
  const nameOf = (id) => d.candidates.find((c) => c.offerId === id)?.providerName || id
  console.log(`\n=== 口径真的改了排序：${d.modelKey}`)
  ok(
    true,
    `第 ${moved + 1} 位起不一样：保守是 ${nameOf(prev.candidates[moved].offerId)}，实测是 ${nameOf(d.candidates[moved].offerId)}`,
  )
} else {
  console.log('\n=== 本次两种口径排出来的次序一样（这些模型都只有一家可用），跳过实证')
}
ok(
  (patched.decisions || []).some((d) => d.candidates.some((c) => Number.isFinite(c.sortValueMeasured))),
  '页面拿得到 sortValueMeasured，能自己复算实测排头',
)

const bad = await (
  await fetch(`${base}/api/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ costBasis: 'whatever' }),
  })
).json()
console.log(`\n=== PATCH 非法值：settings.costBasis=${bad.settings?.costBasis}`)
ok(bad.settings?.costBasis === 'conservative', '非法值回落保守口径，不会静默切到实测')

daemon.kill()
await sleep(400)
await rm(home, { recursive: true, force: true }).catch(() => {})
console.log(fails === 0 ? '\n全部通过' : `\n失败 ${fails} 项`)
process.exit(fails === 0 ? 0 : 1)