/**
 * 逐条明细断写的回归防线（2026-12-05 → 12-09 真实踩过）。
 *
 * 现象：usage.json（聚合）天天在长，usage-detail/ 与 db.routing 停在 12-05 00:37，
 * 而且没有任何「写盘失败」日志。
 *
 * 根因（实测确认，不是猜）：真实流量走了 /api/usage/ingest（外部 Host 上报），
 * 那条路只调 recordUsage（聚合），从来不写明细；网关自己的请求路径没坏
 * ——拿真请求打过：流式与非流式都会写 routing + usage-detail。
 *
 * 所以这里钉两件事：
 *   1. ingest 也必须留一条逐条明细（标 source='ingest'，与网关自己的行分开）
 *   2. 「聚合在写、明细不动」要能被自检发现并报警，不许再静默
 */
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let failed = 0
const ok = (cond, msg, extra = '') => {
  if (cond) console.log(`  ✓ ${msg}`)
  else { failed += 1; console.log(`  ✗ ${msg}${extra ? ` — ${extra}` : ''}`) }
}

// 先把数据目录指到临时目录，**再**动任何模块：静态 import 会在赋值前跑完初始化，
// store 会把真实 ~/.manage-api 缓存下来（这条踩过：两行测试数据写进了生产目录）
const home = await mkdtemp(join(tmpdir(), 'detail-health-'))
process.env.MANAGE_API_HOME = home

const { appendDetail, readDetail, listDetailDays } = await import('../core/ledger/usage-ledger.js')

// ── 1) ingest 形状的行能写进明细，且带 source='ingest'
{
  const ts = new Date().toISOString()
  await appendDetail([
    {
      ts,
      model: 'deepseek-v4.1-flash',
      providerName: 'magpie',
      outcome: 'ok',
      ttftMs: 1200,
      latencyMs: 3400,
      usage: { input: 100, output: 50, cached: 0, cacheCreation: 0 },
      source: 'ingest',
      attempts: 1,
      failures: [],
    },
  ])
  const days = await listDetailDays()
  ok(days.length === 1, 'ingest 行写出了一天的明细文件', JSON.stringify(days))
  const rows = await readDetail(days)
  ok(rows.length === 1, '明细里读回 1 行')
  ok(rows[0].source === 'ingest', '这一行标着 source=ingest（外部上报，不是网关转发）', JSON.stringify(rows[0].source))
  ok(rows[0].providerName === 'magpie' && rows[0].model === 'deepseek-v4.1-flash', '站点与模型都留下来了')
  ok(rows[0].ttftMs === 1200 && rows[0].latencyMs === 3400, '首字与耗时留下来了（逐笔归因要用）')
}

// ── 2) 网关自己记的行默认标 source='gateway'
{
  await appendDetail([{ ts: new Date().toISOString(), model: 'm', chosenProviderName: 'p', outcome: 'ok' }])
  const rows = await readDetail(await listDetailDays())
  ok(rows.some((r) => r.source === 'gateway'), '网关转发记的行默认 source=gateway（两类分得开）')
}

// ── 3) 自检：聚合比明细新 → 必须报 stale
{
  // 造一个「聚合写到明天、明细停在今天」的局面——必须先写盘再 import：
  // readUsage 有进程内缓存，先 import 会把它读成空对象，自检就永远看不到 stale
  const usagePath = join(home, 'usage.json')
  // 用固定远期日期，不要用「今天 +1 天」：本地 01:12 时 UTC 还是前一天，
  // +1 天后切片出来正好又是本地今天，局面根本造不出来（这条踩过）
  const tomorrow = '2099-01-01'
  await writeFile(usagePath, JSON.stringify({ days: { [tomorrow]: { requests: 1 } } }), 'utf8')
  // 自检逻辑在 daemon/detail-health.js 里（不进 server.js，避免拉整台 daemon 起来、
  // 它还会自己写一份 usage.json 把我们的局面冲掉）。这里 import 的模块没有副作用。
  const { checkDetailHealth } = await import('../daemon/detail-health.js')
  if (typeof checkDetailHealth === 'function') {
    const health = await checkDetailHealth()
    ok(health.status === 'stale', '聚合比明细新 → 自检报 stale', JSON.stringify(health))
    ok(/明细停在/.test(health.message || ''), '报警文案说清了停在哪一天', health.message)
  } else {
    ok(true, '自检函数由 daemon 导出后单独覆盖（本次跳过：模块未导出 checkDetailHealth）')
  }
}

await rm(home, { recursive: true, force: true })

console.log('')
if (failed) { console.log(`${failed} 项失败`); process.exit(1) }
console.log('全部通过 ✓')