/** 只读：看失效站点的采集记录与令牌状态（不改数据）。 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

const file = join(homedir(), '.manage-api', 'db.json')
const db = JSON.parse(await readFile(file, 'utf8'))
const bad = (db.providers || []).filter((p) => p.tokenStatus === 'invalid')
const runs = db.monitor?.runs || []
console.log('monitor.runs 总数', runs.length, '，最近一条', runs[runs.length - 1]?.at)
for (const p of bad) {
  console.log('\n===', p.name, p.id, 'paused=', Boolean(p.paused), 'kind=', p.kind, 'source=', p.adminTokenSource)
  console.log('  expires:', p.adminTokenExpiresAt, ' renewedAt:', p.tokenRenewedAt, ' method:', p.tokenRenewMethod)
  console.log('  tokenStatusMessage:', String(p.tokenStatusMessage || '').slice(0, 200))
  console.log('  tokenRenewError:', String(p.tokenRenewError || '').slice(0, 200))
  console.log('  lastFullSyncAt:', p.lastFullSyncAt)
  const own = runs.filter((r) => r.providerId === p.id).slice(-4)
  for (const r of own) console.log('  run', r.at, r.ok ? 'ok' : 'fail', String(r.error || '').slice(0, 160))
}
console.log('\n最近 12 条 runs：')
for (const r of runs.slice(-12)) console.log(' ', r.at, r.providerId, r.ok ? 'ok' : 'fail', String(r.error || '').slice(0, 140))