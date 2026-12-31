/** 端到端验证：三个 mock 站 → 同步模型 → 探针 → 评分 → 断言。 */
// 默认端口写死，方便照着 README 直接跑；本机端口被占时用 E2E_BASE 指到实际实例。
// verify-all.sh 的 e2e 分组会起三个 mock 站：good:5101 degraded:5102 truncated:5103。
const BASE = process.env.E2E_BASE || 'http://127.0.0.1:4399'

let fails = 0
const ok = (cond, label, extra = '') => {
  if (cond) console.log(`  ✓ ${label}${extra ? ` —— ${extra}` : ''}`)
  else {
    fails += 1
    console.log(`  ✗ ${label}${extra ? ` —— ${extra}` : ''}`)
  }
}

async function api(method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await res.json()
  if (!res.ok) throw new Error(`${path}: ${data.error || res.status}`)
  return data
}

const stations = [
  { name: '正常站', url: 'http://127.0.0.1:5101/v1', expect: 'good' },
  { name: '掉包站', url: 'http://127.0.0.1:5102/v1', expect: 'degraded' },
  { name: '砍额度站', url: 'http://127.0.0.1:5103/v1', expect: 'truncated' },
]

let state = await api('GET', '/api/state')
for (const station of stations) {
  state = await api('POST', '/api/providers', { name: station.name, baseUrl: station.url })
  const provider = state.providers.find((p) => p.name === station.name)
  await api('POST', '/api/credentials', { providerId: provider.id, label: '默认', secret: `sk-test-${provider.id}` })
  const synced = await api('POST', `/api/providers/${provider.id}/sync`, {})
  console.log(`${station.name}: 同步到 ${synced.sync.fetched} 个模型`)
  ok(Number(synced.sync?.fetched) > 0, `${station.name} 同步到模型`)
}

console.log('\n开始探测…')
state = await api('POST', '/api/probes/run', { limit: 20 })

console.log('\n=== 单次探测结果 ===')
for (const r of state.probeResults) {
  const provider = state.providers.find((p) => p.id === r.providerId)?.name
  console.log(
    `${String(provider).padEnd(6)} ${String(r.model).padEnd(14)} ` +
    `ok=${r.ok} 指纹=${r.fingerprintOk} 截断=${r.truncated} 虚报=${r.billingInflated} ttft=${r.ttftMs}ms`,
  )
  if (r.fingerprintOk === false) console.log(`         原始输出: ${r.fingerprintRaw}`)
  if (r.truncationDetail) console.log(`         截断细节: ${r.truncationDetail}`)
}

console.log('\n=== 断言：探测判据 ===')
const probeOf = (name) => {
  const provider = state.providers.find((p) => p.name === name)
  return state.probeResults.find((r) => r.providerId === provider?.id)
}
const goodProbe = probeOf('正常站')
const degradedProbe = probeOf('掉包站')
const truncatedProbe = probeOf('砍额度站')
ok(goodProbe?.ok === true, '正常站探测成功')
ok(goodProbe?.fingerprintOk === true, '正常站指纹通过')
ok(goodProbe?.truncated === false, '正常站未被截断')
ok(degradedProbe?.fingerprintOk === false, '掉包站被识别为指纹不通过')
ok(truncatedProbe?.truncated === true, '砍额度站被识别为截断')

console.log('\n=== 聚合评分 ===')
for (const [offerId, score] of Object.entries(state.scores)) {
  const offer = state.offers.find((o) => o.id === offerId)
  const provider = state.providers.find((p) => p.id === offer.providerId)?.name
  console.log(
    `${String(provider).padEnd(6)} ${String(offer.upstreamName).padEnd(14)} ` +
    `状态=${score.status} 可用=${score.availability} 完整性=${score.integrity?.toFixed(2)} ` +
    `质量=${score.quality?.toFixed(2)} 可路由=${score.routable}`,
  )
}

console.log('\n=== 断言：聚合评分 ===')
const scoreOf = (name) => {
  const provider = state.providers.find((p) => p.name === name)
  const offer = state.offers.find((o) => o.providerId === provider?.id)
  return offer ? state.scores[offer.id] : null
}
const goodScore = scoreOf('正常站')
const degradedScore = scoreOf('掉包站')
const truncatedScore = scoreOf('砍额度站')
ok(goodScore?.routable === true, '正常站可路由')
ok(goodScore?.status === 'healthy', '正常站状态 healthy', `实际 ${goodScore?.status}`)
ok(degradedScore?.routable === false, '掉包站不可路由', `实际 ${degradedScore?.status}`)
ok(
  Number.isFinite(truncatedScore?.integrity) && truncatedScore.integrity < 1,
  '砍额度站完整性被扣分（截断证据已计入评分）',
  `integrity=${truncatedScore?.integrity}`,
)

console.log(fails === 0 ? '\n全部通过' : `\n失败 ${fails} 项`)
process.exit(fails === 0 ? 0 : 1)
