# 测试

## 一条命令跑全部离线测试

```sh
npm test              # = node .test/run-offline.mjs
npm run test:offline  # 同上
```

`run-offline.mjs` 自动发现 `.test/check-*.mjs` 与 `.test/run-*.mjs`，顺序执行，
每个脚本 120 秒超时；失败不会中断后续测试，最后统一汇总（通过 / 失败 / 跳过）。
有失败或超时时退出码非 0。

被显式跳过的脚本：

| 脚本 | 原因 |
| --- | --- |
| `run-e2e` `run-gateway` `run-commit-gate` `run-groups` `run-latency` `run-order` `run-routing-after-probe` `run-usage` `run-weight` | 需要外部手工起 mock 站 / daemon |
| `capture-shots` `check-i18n-leaks` `check-lang` `dump-strings` | 需要本机 Chrome / CDP |

端到端部分用 `bash .test/verify-all.sh` 统一编排（见下）。

## 端到端回归（`bash .test/verify-all.sh`）

脚本会自己起临时 daemon（4399）和 mock 上游，五组结果汇总成一行
`SUMMARY currency:0 responses:0 e2e:0 gateway:0 commitgate:0`，任一组非 0 则脚本退出码非 0。

| 分组 | 脚本 | mock 站模式 |
| --- | --- | --- |
| currency / responses | 纯函数自检 | 不需要 |
| e2e | `run-e2e.mjs` | `good:5101 degraded:5102 truncated:5103` |
| gateway | `run-gateway.mjs` | `good:5101 good:5102 fail:5103` |
| commitgate | `run-commit-gate.mjs` | `good:5101 good:5102 roleonly:5104` |

`run-e2e` / `run-gateway` 自带断言并以退出码表示成败（不再是只打印日志）；
`run-gateway` 日志只输出脱敏后的网关 Key（前缀 + 尾号），不打印完整 Key。

## 每个脚本的运行环境

runner 为每个子进程：

- 用 `mkdtemp()` 建一个独立的 `MANAGE_API_HOME`（运行结束后统一回收）；
- 把 `MANAGE_API_BACKUP_DIR` 指到该临时目录下，避免污染真实备份；
- 从 **4500–4599 / 5200–5299** 端口段按序号分配端口，通过
  `MANAGE_API_TEST_APP_PORT` / `MANAGE_API_TEST_UP_PORT` 传入。

存量测试多数仍写死端口、自建临时目录，因此顺序执行；新测试应使用下面的 harness。
**不要写死或复制本机真实数据目录**（如 `~/.manage-api`），需要 daemon 状态的测试用
`.test/lib/fixture.mjs` 写确定性虚构夹具（站点、模型、探测记录全是编的）。

## 临时目录清理

按 AGENTS.md 的全局数据安全规则：Windows 上不得用 `rm -rf` / `rmSync({ recursive: true })`
永久删除。测试统一调用 `.test/lib/recycle.mjs` 的 `cleanupTmp()` / `cleanupTmpSync()`：

- 只处理系统临时目录（`os.tmpdir()`）下的路径；
- 调用回收站助手 `D:\AgentData\ops\Send-ToRecycleBin.ps1`（可用 `MAPI_RECYCLE_HELPER` 覆盖路径）；
- 助手不可用或失败时保留现场并打印路径，**不退回强制删除**；
- 非 Windows 环境没有回收站助手，按平台常规方式清理自己的临时目录。

## 新测试用 `.test/lib/harness.mjs`

```js
import { ok, eq, sleep, api, startDaemon, startMock, waitFor, tmpHome, failures } from './lib/harness.mjs'

const home = await tmpHome()
const daemon = await startDaemon({ home, port: Number(process.env.MANAGE_API_TEST_APP_PORT) })
try {
  const health = await api('GET', '/api/health', undefined, daemon.base)
  ok(health.ok === true, 'daemon 已就绪')
} finally {
  await daemon.stop()
}
if (failures() > 0) process.exit(1)
```

| 导出 | 作用 |
| --- | --- |
| `ok(cond, msg)` / `eq(actual, expected, msg)` | 断言并记账；`eq` 做深比较 |
| `failures()` | 已失败断言数，用于决定退出码 |
| `sleep(ms)` / `waitFor(fn, timeoutMs)` | 等待 |
| `api(method, path, body, base)` | JSON 调用；非 2xx 抛错 |
| `startDaemon({ home, port, extraArgs })` | 起 daemon（自动挑空闲端口、等 `/api/health`），返回 `{ base, stop(), logs() }` |
| `startMock({ port, mode })` | 起 `.test/mock-upstream.mjs`，返回 `{ base, stop(), logs() }` |
| `tmpHome(prefix?)` | 新建隔离数据目录，进程退出时只回收自己创建的目录 |

`startMock` 支持的 `mode`：`good` 正常站、`degraded` 掉包站（指纹答错 + 虚报用量）、
`truncated` 砍额度站、`fail` chat 一律 503、`roleonly` 只吐 role 帧就收尾。

不要迁移存量测试；它们保持各自的内联 helper（清理已统一改为 `cleanupTmp`）。

## 浏览器验收（语言 / 漏翻 / 截图）

三个脚本共用同一套环境变量，默认对准同一个虚构实例（`seed-showcase` + 4400 端口）和独立 Chrome：

| 变量 | 默认 | 用途 |
| --- | --- | --- |
| `SHOT_APP` / `I18N_APP` | `http://127.0.0.1:4400` | 页面地址（两个变量任选其一，二者等价） |
| `SHOT_CDP` / `I18N_CDP` | `http://127.0.0.1:9222` | 调试端口 |
| `SHOT_OUT` | 系统临时目录下 `mapi-shots-<时间戳>` | 截图输出目录，默认在仓库外 |

- `check-lang.mjs`：快照选择器必须都有内容、英文确实变化、两轮往返一致，否则退出码 1。
- `check-i18n-leaks.mjs`：有漏翻时退出码 1。
- `capture-shots.mjs`：默认写系统临时目录；要更新 `docs/` 或 `site/assets/` 的发布素材时显式传 `SHOT_OUT`。
