/** 只读预检：首轮 tick 会命中哪些「到期前主动续期」的站。不写库、不发请求。 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

const MIN = 10 * 60 * 1000
const MAX = 2 * 60 * 60 * 1000
const home = process.env.MANAGE_API_HOME || join(homedir(), '.manage-api')
const db = JSON.parse(await readFile(join(home, 'db.json'), 'utf8'))
const now = Date.now()
const rows = []
for (const p of db.providers || []) {
  if (p.paused || !p.adminToken) continue
  const mode = p.refreshTokenEnc ? 'refresh' : p.adminTokenSource === 'login' && p.loginCred ? 'login' : null
  if (!mode) continue
  if (p.sessionDead || p.tokenStatus === 'invalid') continue
  const expiresAt = Date.parse(p.adminTokenExpiresAt || '')
  if (!Number.isFinite(expiresAt)) continue
  const issuedAt = Date.parse(p.tokenRenewedAt || '')
  const lifetime = Number.isFinite(issuedAt) && expiresAt > issuedAt ? expiresAt - issuedAt : 0
  const base = Math.min(MAX, Math.max(MIN, lifetime * 0.2))
  const lead = lifetime > 0 ? Math.min(base, lifetime / 2) : base
  const left = expiresAt - now
  rows.push({
    name: p.name,
    mode,
    lifetimeH: lifetime ? Math.round((lifetime / 3600000) * 10) / 10 : null,
    leadMin: Math.round(lead / 60000),
    leftMin: Math.round(left / 60000),
    due: left <= lead,
    dead: Boolean(p.sessionDead),
  })
}
rows.sort((a, b) => a.leftMin - b.leftMin)
for (const r of rows) {
  console.log(
    `${r.due ? '续期' : '跳过'}  ${String(r.name).padEnd(16)} ${String(r.mode).padEnd(8)} 剩余 ${String(r.leftMin).padStart(6)} 分钟 / 提前量 ${String(r.leadMin).padStart(4)} 分钟 / 寿命 ${r.lifetimeH}h`,
  )
}
console.log(`\n共 ${rows.length} 个可续站，首轮会续 ${rows.filter((r) => r.due).length} 个`)
