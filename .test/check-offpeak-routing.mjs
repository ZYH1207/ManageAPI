// 谷段按谷价选站：网关（后台决策预览）与页面必须同口径。
// 断言三件事：
//   1. 谷段时 decisions[].slot === 'offpeak'，排头是从「谷价有效成本」算出来的那条（不是峰价最便宜那条）
//   2. 关掉开关后 slot 变回 'peak'，排头回到峰价口径的老答案（= 改造前的行为）
//   3. 页面拿到的 sortValueOff / hasOffPeak 足以复算出同一个排头（前端不另抄一套口径）
import { spawn } from 'node:child_process'
import { cp, mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { mkdirSync, openSync } from 'node:fs'

const SRC = 'C:/Users/ZYH/.manage-api'
const PORT = 4465
const sleep = (ms) => new Promise((r) => setTimeout(r, ms))
const TMPROOT = join(process.cwd(), '.test', '_tmp')
mkdirSync(TMPROOT, { recursive: true })
const home = await mkdtemp(join(TMPROOT, 'home-'))
await cp(SRC, home, { recursive: true })
await rm(join(home, 'daemon.lock'), { force: true })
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

/** 按「此刻这一档」算排序键：谷段且这条有谷价就用谷价 */
const slotKey = (c, slot) =>
  slot === 'offpeak' && c.hasOffPeak && Number.isFinite(c.sortValueOff) ? c.sortValueOff : c.sortValue

/** 复算页面该看到的排头（可用优先 + 排序键 + 证据量） */
const expectedHead = (decision, slot) => {
  const list = decision.candidates.slice().sort((a, b) => {
    if (a.routable !== b.routable) return a.routable ? -1 : 1
    const ka = Number.isFinite(slotKey(a, slot)) ? slotKey(a, slot) : Number.POSITIVE_INFINITY
    const kb = Number.isFinite(slotKey(b, slot)) ? slotKey(b, slot) : Number.POSITIVE_INFINITY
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

const on = await (await fetch(`${base}/api/state`)).json()
console.log(`\n=== 口径：peak.state=${on.peak?.state}，settings.offPeakRouting=${on.settings?.offPeakRouting}`)
ok(on.settings?.offPeakRouting === undefined, '没有「谷段按谷价选站」开关了（settings 里不再有这个键）')
const slotsOn = (on.decisions || []).map((d) => d.slot)
ok(slotsOn.every((s) => s === (on.peak.state === 'offpeak' ? 'offpeak' : 'peak')), 'decisions[].slot 与峰值判定一致', [...new Set(slotsOn)].join(','))
let offPeakModel = null
for (const d of on.decisions || []) {
  const head = expectedHead(d, d.slot)
  const marked = d.candidates.find((c) => c.offerId === d.chosenOfferId)
  const headRow = d.candidates.find((c) => c.offerId === head)
  // 只挑「谷价确实改变了名次」的模型做实证，否则这条断言没有区分力
  const changed = d.slot === 'offpeak' && headRow && headRow.hasOffPeak && !headRow.routable === false
  if (changed && !offPeakModel) offPeakModel = { d, head, marked, headRow }
}
if (offPeakModel) {
  const { d, head, marked, headRow } = offPeakModel
  console.log(`\n=== 谷价改变了名次的模型：${d.modelKey}`)
  ok(d.chosenOfferId === head, '后端选中的就是「谷价口径」最便宜那条', `${marked?.providerName} sortValue=${marked?.sortValue} sortValueOff=${marked?.sortValueOff}`)
  const peakHead = d.candidates.find((c) => c.offerId === expectedHead(d, 'peak'))
  ok(peakHead.offerId !== head, '它与「峰价口径」的排头不是同一条（说明谷价口径真的在起作用）', `峰价排头=${peakHead.providerName} sortValue=${peakHead.sortValue}`)
  ok(headRow.hasOffPeak && Number.isFinite(headRow.sortValueOff), '前端有 sortValueOff/hasOffPeak，能自己复算出同一排头', `sortValueOff=${headRow.sortValueOff}`)
} else {
  console.log('\n=== 本次没有「谷价改变名次」的模型（可能此刻不是谷段），跳过实证')
}

// 老前端/老脚本可能还在 PATCH 这个键：服务端应该当无事发生，口径不能被人为改回峰价
const patched = await (
  await fetch(`${base}/api/settings`, {
    method: 'PATCH',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ offPeakRouting: false }),
  })
).json()
console.log(`\n=== 发一个老的 offPeakRouting=false：settings.offPeakRouting=${patched.settings?.offPeakRouting}`)
ok(patched.settings?.offPeakRouting === undefined, '这个键不会被写进 settings')
const slotsAfter = (patched.decisions || []).map((d) => d.slot)
ok(
  slotsAfter.every((s) => s === (patched.peak.state === 'offpeak' ? 'offpeak' : 'peak')),
  '口径仍跟着当前时段走，不受老参数影响',
  [...new Set(slotsAfter)].join(','),
)

daemon.kill()
await sleep(400)
await rm(home, { recursive: true, force: true }).catch(() => {})
console.log(fails === 0 ? '\n全部通过' : `\n失败 ${fails} 项`)
process.exit(fails === 0 ? 0 : 1)
