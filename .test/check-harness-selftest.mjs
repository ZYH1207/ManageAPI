/**
 * harness.mjs 自检：ok / eq / sleep / tmpHome / startMock / startDaemon /
 * waitFor / api 都能用。
 *
 * 不依赖外部服务；端口取 runner 注入的 MANAGE_API_TEST_*，直接单跑时用默认段。
 */
import { api, eq, failures, ok, sleep, startDaemon, startMock, tmpHome, waitFor } from './lib/harness.mjs'

const home = await tmpHome('mapi-selftest-')
ok(home.includes('mapi-selftest-'), 'tmpHome 创建隔离数据目录')
eq(1 + 1, 2, 'eq 对相等值返回通过')
eq({ a: [1, 2] }, { a: [1, 2] }, 'eq 做深比较')

const before = Date.now()
await sleep(30)
ok(Date.now() - before >= 25, 'sleep 至少等待指定时间')

const mock = await startMock({
  port: Number(process.env.MANAGE_API_TEST_UP_PORT || 5200),
  mode: 'good',
})
try {
  const models = await waitFor(async () => {
    try {
      const res = await fetch(`${mock.base}/v1/models`)
      if (!res.ok) return null
      return res.json()
    } catch {
      return null
    }
  }, 10_000)
  ok(Array.isArray(models.data) && models.data.length > 0, 'startMock 启动并可访问 /v1/models')
} finally {
  await mock.stop()
}

const daemon = await startDaemon({
  home,
  port: Number(process.env.MANAGE_API_TEST_APP_PORT || 4500),
})
try {
  const health = await api('GET', '/api/health', undefined, daemon.base)
  ok(health.ok === true, 'startDaemon 启动并通过 /api/health 就绪')

  const state = await api('GET', '/api/state', undefined, daemon.base)
  eq(state.providers, [], 'api 读取 /api/state（空库）')
} finally {
  await daemon.stop()
}

if (failures() > 0) {
  console.error(`${failures()} 项失败`)
  process.exit(1)
}
console.log('\ncheck-harness-selftest: 全部通过')
