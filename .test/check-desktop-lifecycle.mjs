/**
 * 桌面模式生命周期检查（阶段 2）：
 *   - --desktop 输出结构化就绪消息（协议版本 / PID / 实际端口 / 状态）
 *   - 同目录实例锁冲突时不启动、不写库
 *   - 首选端口被占用时顺延到下一个端口
 *   - 坏库 / 空库 / 缺 master.key / 有历史数据迹象但缺主库 → 暂停初始化并另存现场
 *   - --parent-watch 下 stdin EOF 触发退出并释放锁
 *   - 普通 CLI 启动不受影响
 */
import { spawn } from 'node:child_process'
import { mkdir, readFile, readdir, rename, rmdir, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { join } from 'node:path'
import { api, eq, failures, ok, sleep, startDaemon, tmpHome, waitFor } from './lib/harness.mjs'
import { ROOT } from './lib/harness.mjs'

function spawnDaemon(home, extraArgs = [], { stdin = 'ignore' } = {}) {
  const child = spawn(process.execPath, [join(ROOT, 'daemon', 'index.js'), ...extraArgs], {
    cwd: ROOT,
    env: { ...process.env, MANAGE_API_HOME: home, MANAGE_API_BACKUP_DIR: join(home, 'backups') },
    stdio: [stdin, 'pipe', 'pipe'],
    windowsHide: true,
  })
  let output = ''
  const append = (c) => (output += c.toString())
  child.stdout.on('data', append)
  child.stderr.on('data', append)
  return { child, logs: () => output }
}

function readyLines(text) {
  return text
    .split(/\r?\n/)
    .filter((line) => line.startsWith('MANAGEAPI_READY '))
    .map((line) => {
      try {
        return JSON.parse(line.slice('MANAGEAPI_READY '.length))
      } catch {
        return null
      }
    })
    .filter(Boolean)
}

function waitExit(child, timeoutMs = 10_000) {
  return new Promise((resolve) => {
    if (child.exitCode !== null) return resolve(child.exitCode)
    const timer = setTimeout(() => resolve(null), timeoutMs)
    child.once('exit', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

const portFree = (port) =>
  new Promise((resolve) => {
    const s = createServer()
    s.once('error', () => resolve(false))
    s.listen(port, '127.0.0.1', () => s.close(() => resolve(true)))
  })

async function pickFreePort(start) {
  for (let p = start; p < start + 40; p += 1) if (await portFree(p)) return p
  throw new Error('没有空闲端口')
}

// ── 1. 全新安装：结构化就绪消息 + 锁文件回写实际端口 ─────────────────────
console.log('\n=== 1. 全新安装与就绪消息 ===')
{
  const home = await tmpHome('mapi-desktop-fresh-')
  const port = await pickFreePort(4600)
  const daemon = await startDaemon({ home, port, extraArgs: ['--desktop'] })
  try {
    const lines = readyLines(daemon.logs())
    const ready = lines.find((l) => l.status === 'ready')
    ok(Boolean(ready), '输出了 MANAGEAPI_READY 就绪行')
    eq(ready?.protocol, 1, '协议版本为 1')
    eq(ready?.pid, daemon.child.pid, '就绪行里的 PID 与子进程一致')
    eq(ready?.port, daemon.port, '就绪行里的端口与实际监听端口一致')
    const lock = JSON.parse(await readFile(join(home, 'daemon.lock'), 'utf8'))
    eq(lock.port, daemon.port, '锁文件回写了实际端口')
    const health = await api('GET', '/api/health', undefined, daemon.base)
    eq(health.ok, true, '健康检查通过')
    ok((await readdir(home)).includes('db.json'), '全新安装正常生成了 db.json')
  } finally {
    await daemon.stop()
  }
}

// ── 2. 锁冲突 ─────────────────────────────────────────────────────────────
console.log('\n=== 2. 实例锁冲突 ===')
{
  const home = await tmpHome('mapi-desktop-lock-')
  const port = await pickFreePort(4610)
  const first = await startDaemon({ home, port, extraArgs: ['--desktop'] })
  try {
    const second = spawnDaemon(home, ['--desktop', '--port', String(port + 1)])
    const code = await waitExit(second.child)
    ok(code === 1, '第二个实例以退出码 1 结束', `实际 ${code}`)
    const lines = readyLines(second.logs())
    ok(lines.some((l) => l.status === 'blocked' && l.code === 'lock-conflict'), '输出了 lock-conflict 状态行')
    ok(!lines.some((l) => l.status === 'ready'), '冲突实例不会发出 ready 行')
    const health = await api('GET', '/api/health', undefined, first.base)
    eq(health.ok, true, '原实例不受影响')
  } finally {
    await first.stop()
  }
}

// ── 3. 端口顺延 ───────────────────────────────────────────────────────────
console.log('\n=== 3. 首选端口被占用时顺延 ===')
{
  const home = await tmpHome('mapi-desktop-port-')
  const occupied = await pickFreePort(4620)
  const blocker = createServer()
  await new Promise((resolve) => blocker.listen(occupied, '127.0.0.1', resolve))
  const d = spawnDaemon(home, ['--desktop', '--port', String(occupied)])
  try {
    const ready = await waitFor(() => readyLines(d.logs()).find((l) => l.status === 'ready'), 20_000)
    ok(ready.port > occupied, '顺延到下一个端口', `${occupied} → ${ready.port}`)
    const res = await fetch(`http://127.0.0.1:${ready.port}/api/health`)
    eq(res.ok, true, '顺延后的端口可以访问')
  } finally {
    try { d.child.kill() } catch {}
    await waitExit(d.child)
    await new Promise((resolve) => blocker.close(resolve))
  }
}

// ── 4. 坏库保护 ───────────────────────────────────────────────────────────
console.log('\n=== 4. 坏库暂停初始化并另存现场 ===')
{
  const home = await tmpHome('mapi-desktop-corrupt-')
  await mkdir(join(home, 'backups', '2026-01-02_030405'), { recursive: true })
  await writeFile(join(home, 'backups', '2026-01-02_030405', 'db.json'), JSON.stringify({ version: 3, settings: {}, providers: [] }))
  const broken = '{"version":3,"settings":{'
  await writeFile(join(home, 'db.json'), broken)
  const d = spawnDaemon(home, ['--desktop', '--port', String(await pickFreePort(4630))])
  const code = await waitExit(d.child)
  ok(code === 2, '坏库以退出码 2 结束', `实际 ${code}`)
  const blocked = readyLines(d.logs()).find((l) => l.status === 'blocked')
  eq(blocked?.code, 'db-corrupt', '状态码为 db-corrupt')
  ok(Boolean(blocked?.backup), '报告了最近备份候选', String(blocked?.backup))
  ok(Boolean(blocked?.scene), '另存了现场文件', String(blocked?.scene))
  eq(await readFile(join(home, 'db.json'), 'utf8'), broken, '原始坏库未被覆盖')
  const recovery = await readdir(join(home, 'recovery'))
  ok(recovery.some((n) => n.startsWith('db.json.db-corrupt-')), 'recovery 目录里有现场副本')
}

// ── 5. 有历史数据迹象但缺主库 ─────────────────────────────────────────────
console.log('\n=== 5. 缺主库但有历史数据迹象 ===')
{
  const home = await tmpHome('mapi-desktop-missing-')
  await writeFile(join(home, 'usage.json'), JSON.stringify({ version: 1, days: {} }))
  const d = spawnDaemon(home, ['--desktop', '--port', String(await pickFreePort(4640))])
  const code = await waitExit(d.child)
  eq(code, 2, '以退出码 2 结束')
  const blocked = readyLines(d.logs()).find((l) => l.status === 'blocked')
  eq(blocked?.code, 'db-missing', '状态码为 db-missing')
  const files = await readdir(home)
  ok(!files.includes('db.json'), '没有创建空库覆盖历史')
}

// ── 6. 有密文但缺 master.key ──────────────────────────────────────────────
console.log('\n=== 6. 有密文但缺 master.key ===')
{
  const home = await tmpHome('mapi-desktop-key-')
  await writeFile(
    join(home, 'db.json'),
    JSON.stringify({
      version: 3,
      settings: {},
      providers: [],
      credentials: [{ id: 'c1', providerId: 'p1', secret: { iv: 'AA==', tag: 'BB==', data: 'CC==' } }],
    }),
  )
  const d = spawnDaemon(home, ['--desktop', '--port', String(await pickFreePort(4650))])
  const code = await waitExit(d.child)
  eq(code, 2, '以退出码 2 结束')
  eq(readyLines(d.logs()).find((l) => l.status === 'blocked')?.code, 'missing-master-key', '状态码为 missing-master-key')
}

// ── 7. parent-watch：stdin EOF 退出并释放锁 ───────────────────────────────
console.log('\n=== 7. parent-watch EOF 退出 ===')
{
  const home = await tmpHome('mapi-desktop-watch-')
  const port = await pickFreePort(4660)
  const d = spawnDaemon(home, ['--desktop', '--parent-watch', '--port', String(port)], { stdin: 'pipe' })
  const ready = await waitFor(() => readyLines(d.logs()).find((l) => l.status === 'ready'), 20_000)
  ok(ready.port === port, '守护进程已就绪')
  d.child.stdin.end()
  const code = await waitExit(d.child, 12_000)
  ok(code !== null, '父进程管道关闭后守护进程退出', `exit=${code}`)
  const files = await readdir(home)
  ok(!files.includes('daemon.lock'), '锁文件已释放')
  // 重启同一目录应当成功
  const again = await startDaemon({ home, port, extraArgs: ['--desktop'] })
  try {
    eq((await api('GET', '/api/health', undefined, again.base)).ok, true, '重启后同一目录可正常启动')
  } finally {
    await again.stop()
  }
}

// ── 8. 普通 CLI 启动不受影响 ──────────────────────────────────────────────
console.log('\n=== 8. 普通 CLI 启动 ===')
{
  const home = await tmpHome('mapi-desktop-cli-')
  const daemon = await startDaemon({ home, port: await pickFreePort(4670) })
  try {
    eq((await api('GET', '/api/health', undefined, daemon.base)).ok, true, '普通 CLI 正常启动')
    ok(readyLines(daemon.logs()).length === 0, '普通 CLI 不输出桌面就绪行')
  } finally {
    await daemon.stop()
  }
}

// ── 9. 运行中数据文件异常：请求失败但不崩溃 ───────────────────────────────
console.log('\n=== 9. 运行中数据文件异常 ===')
{
  const home = await tmpHome('mapi-desktop-writefail-')
  const daemon = await startDaemon({ home, port: await pickFreePort(4680), extraArgs: ['--desktop'] })
  try {
    await rename(join(home, 'db.json'), join(home, 'db.json.bak'))
    await mkdir(join(home, 'db.json'))
    const res = await fetch(`${daemon.base}/api/settings`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ costBasis: 'measured' }),
    })
    ok(res.status >= 500, '数据文件不可读时写请求返回 5xx', `实际 ${res.status}`)
    const health = await api('GET', '/api/health', undefined, daemon.base)
    eq(health.ok, true, '守护进程仍然存活')
    await rmdir(join(home, 'db.json'))
    await rename(join(home, 'db.json.bak'), join(home, 'db.json'))
  } finally {
    await daemon.stop()
  }
}

if (failures() > 0) {
  console.log(`\n失败 ${failures()} 项`)
  process.exit(1)
}
console.log('\n全部通过')
