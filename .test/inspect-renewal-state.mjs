/** 只读检查线上库里的登录态/续期现状（不改任何数据，不联网）。用法：node .test/inspect-renewal-state.mjs */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { homedir } from 'node:os'

const file = process.env.MANAGE_API_HOME
  ? join(process.env.MANAGE_API_HOME, 'db.json')
  : join(homedir(), '.manage-api', 'db.json')
const db = JSON.parse(await readFile(file, 'utf8'))
const now = Date.now()

function renewModeOf(p) {
  if (!p) return null
  if (!['login', 'session'].includes(p.adminTokenSource)) return null
  if (p.kind === 'sub2api' && p.refreshTokenEnc) return 'refresh'
  if (p.adminTokenSource === 'login' && p.loginCred) return 'login'
  return null
}

const age = (iso) => {
  if (!iso) return '—'
  const t = Date.parse(iso)
  if (!Number.isFinite(t)) return String(iso)
  const min = Math.round((now - t) / 60000)
  const abs = Math.abs(min)
  const text = abs >= 1440 ? `${(abs / 1440).toFixed(1)}d` : abs >= 60 ? `${(abs / 60).toFixed(1)}h` : `${abs}m`
  return min >= 0 ? `${text} 前` : `${text} 后`
}

const providers = db.providers || []
console.log(`库：${file}`)
console.log(`站点 ${providers.length} 个；采集间隔 ${db.settings?.monitorIntervalMinutes ?? '(未设)'} 分钟；上次采集 ${age(db.monitor?.lastRunAt)}`)
console.log('')
const pad = (s, n) => String(s ?? '').padEnd(n)
console.log(pad('站点', 22), pad('系别', 9), pad('来源', 8), pad('状态', 8), pad('可续', 8), pad('到期', 12), pad('上次续期', 14), '错误')
for (const p of providers) {
  const expires = p.adminTokenExpiresAt ? age(p.adminTokenExpiresAt) : '—'
  console.log(
    pad((p.name || p.id).slice(0, 20), 22),
    pad(p.kind || '?', 9),
    pad(p.adminTokenSource || '无', 8),
    pad(p.tokenStatus || '未验', 8),
    pad(renewModeOf(p) || '—', 8),
    pad(expires, 12),
    pad(age(p.tokenRenewedAt), 14),
    String(p.tokenRenewError || '').slice(0, 60),
  )
}
const withSession = providers.filter((p) => ['login', 'session'].includes(p.adminTokenSource))
console.log('')
console.log(`有登录态 ${withSession.length} 个；可自动续 ${withSession.filter((p) => renewModeOf(p)).length} 个；令牌已失效 ${withSession.filter((p) => p.tokenStatus === 'invalid').length} 个`)
const spend = db.monitor?.siteSpend || {}
const spendSites = Object.keys(spend)
console.log(`有账单记录的站点 ${spendSites.length} 个`)
