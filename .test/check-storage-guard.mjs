/**
 * store.readDb 的版本保护：
 *   - version > DB_VERSION 必须抛 StorageError，不能静默读写；
 *   - version < DB_VERSION 的老库仍按原逻辑迁移。
 *
 * 全程使用 tmpHome() 创建的临时目录，不碰真实数据。
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { eq, failures, ok, tmpHome } from './lib/harness.mjs'

const home = await tmpHome('mapi-storage-guard-')
process.env.MANAGE_API_HOME = home

const { readDb, StorageError } = await import('../core/store.js')

// ---- 1. 未来版本：必须拒绝
{
  await writeFile(
    join(home, 'db.json'),
    JSON.stringify({ version: 99, providers: [], credentials: [] }),
    'utf8',
  )
  let error = null
  try {
    await readDb()
  } catch (caught) {
    error = caught
  }
  ok(error instanceof StorageError, 'version 99 抛 StorageError')
  ok(/更新版本/.test(error?.message || ''), '错误信息说明数据由更新版本写入')
  ok(/升级/.test(error?.message || ''), '错误信息提示升级')
}

// ---- 2. 老版本：迁移仍工作（v1 → v3，令牌从 Key 挪到站点）
{
  await writeFile(
    join(home, 'db.json'),
    JSON.stringify({
      version: 1,
      settings: {},
      providers: [{ id: 'p1', name: '老站' }],
      credentials: [{ id: 'c1', providerId: 'p1', adminToken: 'tok-1' }],
      offers: [],
      probes: [],
    }),
    'utf8',
  )
  const db = await readDb()
  eq(db.version, 3, 'version 1 的库迁移到当前版本 3')
  eq(db.providers[0].adminToken, 'tok-1', 'v1→v2：Key 上的令牌迁到站点')
  ok(Boolean(db.monitor), 'v2→v3：补齐 monitor 默认结构')
}

if (failures() > 0) {
  console.error(`${failures()} 项失败`)
  process.exit(1)
}
console.log('\ncheck-storage-guard: 全部通过')
