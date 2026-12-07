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

端到端部分仍可单独跑：

```sh
npm run test:e2e      # = node .test/run-e2e.mjs（需先起 mock 站 + 4399 实例）
```

## 每个脚本的运行环境

runner 为每个子进程：

- 用 `mkdtemp()` 建一个独立的 `MANAGE_API_HOME`（退出时清理自己创建的那些）；
- 把 `MANAGE_API_BACKUP_DIR` 指到该临时目录下，避免污染真实备份；
- 从 **4500–4599 / 5200–5299** 端口段按序号分配端口，通过
  `MANAGE_API_TEST_APP_PORT` / `MANAGE_API_TEST_UP_PORT` 传入。

存量测试多数仍写死端口、自建临时目录，因此顺序执行；新测试应使用下面的 harness。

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
| `tmpHome(prefix?)` | 新建隔离数据目录，进程退出时只清理自己创建的目录 |

不要迁移存量测试；它们保持各自的内联 helper。
