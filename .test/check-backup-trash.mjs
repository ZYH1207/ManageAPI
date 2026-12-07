/**
 * 备份保留策略：过期备份先进 <backupRoot>/.trash/<timestamp>/，不直接永久删除。
 *
 * 造 3 份旧备份 + keep=1，再跑一次 backupNow：
 *   - 备份根目录只剩最新一份；
 *   - 3 份旧备份完整地待在 .trash 的批次目录里（含内部文件）。
 *
 * 全程使用 tmpHome() 创建的临时目录，不碰真实备份。
 */
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { eq, failures, ok, tmpHome } from './lib/harness.mjs'

const home = await tmpHome('mapi-backup-trash-')
const backupRoot = join(home, 'backups')
process.env.MANAGE_API_HOME = home
process.env.MANAGE_API_BACKUP_DIR = backupRoot
process.env.MANAGE_API_BACKUP_KEEP = '1'

const { backupNow } = await import('../core/backup.js')

// 一份有业务内容的库，避免被「空库跳过备份」挡掉
await writeFile(
  join(home, 'db.json'),
  JSON.stringify({
    version: 3,
    settings: {},
    providers: [{ id: 'p1', name: '测试站' }],
    credentials: [],
    offers: [],
    probes: [],
  }),
  'utf8',
)

const oldNames = ['2026-01-01_000001', '2026-01-01_000002', '2026-01-01_000003']
for (const name of oldNames) {
  const dir = join(backupRoot, name)
  await mkdir(dir, { recursive: true })
  await writeFile(join(dir, 'marker.txt'), `old-${name}`, 'utf8')
}

const result = await backupNow({ reason: 'trash-test', keep: 1 })
ok(Boolean(result.path), 'backupNow 生成新备份')

const rootDirs = (await readdir(backupRoot, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory() && /^\d{4}-\d{2}-\d{2}_\d{6}/.test(entry.name))
  .map((entry) => entry.name)
eq(rootDirs, [result.path.split(/[\\/]/).pop()], '保留策略只留下最新一份备份')

const trashRoot = join(backupRoot, '.trash')
const batches = (await readdir(trashRoot, { withFileTypes: true })).filter((entry) => entry.isDirectory())
eq(batches.length, 1, '过期备份被移入 .trash 的一个批次目录')

const batchDir = join(trashRoot, batches[0].name)
const moved = (await readdir(batchDir, { withFileTypes: true }))
  .filter((entry) => entry.isDirectory())
  .map((entry) => entry.name)
  .sort()
eq(moved, [...oldNames].sort(), '3 份旧备份都进了回收目录')

const marker = await readFile(join(batchDir, oldNames[0], 'marker.txt'), 'utf8')
eq(marker, `old-${oldNames[0]}`, '回收目录里的备份内容完整（没有被清空或截断）')

if (failures() > 0) {
  console.error(`${failures()} 项失败`)
  process.exit(1)
}
console.log('\ncheck-backup-trash: 全部通过')
