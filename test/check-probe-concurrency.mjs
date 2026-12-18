/**
 * 探测并发口径自检（纯调度，不联网）：
 *   每个站点最多 4 条供给同时探测；不同站点之间不设全局上限。
 *
 * 背景：以前是全局 4 路，站多的时候要一波波排队，站少的时候 4 路又空着；
 * 而站点才是限流的单位，同站开太大只会互相打出 429。
 *
 * 用法：node test/check-probe-concurrency.mjs
 */
import { PROBE_PER_PROVIDER_CONCURRENCY, runPerProvider } from '../daemon/probe-runner.js'

let failed = 0
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  ✓ ${msg}`)
  else {
    failed += 1
    console.error(`  ✗ ${msg}${extra ? `  ← ${extra}` : ''}`)
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

console.log('[1] 常量与分池口径')
ok(PROBE_PER_PROVIDER_CONCURRENCY === 4, `每站点并发是 4（实际 ${PROBE_PER_PROVIDER_CONCURRENCY}）`)

console.log('[2] 同一个站最多 4 条同时跑')
{
  const targets = Array.from({ length: 10 }, (_, i) => ({ providerId: 'p_same', id: `o${i}` }))
  let active = 0
  let maxActive = 0
  const seen = new Set()
  await runPerProvider(targets, PROBE_PER_PROVIDER_CONCURRENCY, async (index) => {
    active += 1
    maxActive = Math.max(maxActive, active)
    seen.add(index)
    await sleep(30)
    active -= 1
  })
  ok(maxActive === 4, `同站 10 条，峰值并发 4（实际 ${maxActive}）`)
  ok(seen.size === 10, '10 条全部跑完')
}

console.log('[3] 不同站之间没有全局上限')
{
  const targets = [
    ...Array.from({ length: 6 }, (_, i) => ({ providerId: 'p_a', id: `a${i}` })),
    ...Array.from({ length: 6 }, (_, i) => ({ providerId: 'p_b', id: `b${i}` })),
    ...Array.from({ length: 6 }, (_, i) => ({ providerId: 'p_c', id: `c${i}` })),
  ]
  const activeByProvider = new Map()
  let totalActive = 0
  let maxTotal = 0
  const maxByProvider = new Map()
  await runPerProvider(targets, PROBE_PER_PROVIDER_CONCURRENCY, async (index) => {
    const key = targets[index].providerId
    const now = (activeByProvider.get(key) || 0) + 1
    activeByProvider.set(key, now)
    maxByProvider.set(key, Math.max(maxByProvider.get(key) || 0, now))
    totalActive += 1
    maxTotal = Math.max(maxTotal, totalActive)
    await sleep(40)
    totalActive -= 1
    activeByProvider.set(key, activeByProvider.get(key) - 1)
  })
  for (const key of ['p_a', 'p_b', 'p_c']) {
    ok(maxByProvider.get(key) === 4, `${key} 峰值 4（实际 ${maxByProvider.get(key)}）`)
  }
  ok(maxTotal > 4, `跨站总并发超过 4，说明没有全局上限（实际峰值 ${maxTotal}）`)
  ok(maxTotal <= 12, `总并发不超过 站点数×4（实际 ${maxTotal}）`)
}

console.log('[4] 三条供给的站不会被浪费槽位')
{
  const targets = Array.from({ length: 3 }, (_, i) => ({ providerId: 'p_small', id: `s${i}` }))
  let active = 0
  let maxActive = 0
  await runPerProvider(targets, PROBE_PER_PROVIDER_CONCURRENCY, async () => {
    active += 1
    maxActive = Math.max(maxActive, active)
    await sleep(20)
    active -= 1
  })
  ok(maxActive === 3, `只有 3 条时峰值 3（实际 ${maxActive}）`)
}

console.log(failed === 0 ? '\n全部通过 ✓' : `\n${failed} 项失败`)
process.exit(failed === 0 ? 0 : 1)
