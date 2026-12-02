# 重构清单 v2：三刀 + 一次整理

> 上一版（`refactor-layer-inventory.md`）是**现状地图**，这一版是**行动清单**。
> 结论：不建六层目录，只做四处改动。每处独立提交、独立回滚。

## 0. 为什么砍掉原计划的四成

原计划要建 `kernel/ domain/ app/ ports/ adapters/ infra/` 六个目录、每层一个 `index.js` 端口、一个 import 守卫脚本。

砍掉的核心理由：**单人项目 + 单进程 + 无数据库 + 零依赖，那些分层的经典动机（团队并行、多入口复用、可替换存储）都不成立。** 剩下的只有两个真动机：

1. **已经发生过的事故**（`fx→store→monitor→pricing` 循环，代码注释里记着 `check-fx` 直接 `ReferenceError`）
2. **已经写在注释里的定时炸弹**（`free-relay.js`：改阈值请两边一起改）

就为这两件事付账，不为架构图付账。

## 1. 四件事总览

| # | 事 | 核心动作 | 改动量 | 风险 | 收益 |
|---|---|---|---|---|---|
| ① | 断掉 `fx` 的 IO | 拆成纯/IO 两个文件 | ~60 行移动 + 3 行 import | 极低 | 循环依赖消失，计价链可脱离磁盘运行 |
| ② | 消灭前端规则副本 | 静态服务加 `/kernel/` 白名单 | ~130 行删除 + 30 行路由 | 低 | 「改两边」变成改一处 |
| ③ | 拆 `inventory.js` | 按聚合拆 6 文件 + 转发壳 | 纯搬移 1250 行 | 极低 | 单文件改动面 1250 → 200 |
| ④ | 编排搬出 handler | 只搬 4 块，一行不改 | ~800 行移动 | 中 | `server.js` 2919 → ~2100 |

**做完 ①–③，`server.js` 一行没动，但"改坏另一块"的风险已经降了一半。** ④ 是唯一有真实风险的，所以放最后。

---

## 2. 第一刀：断掉 `fx` 的 IO

### 现状事实

`core/fx.js` 162 行，从第 12 行 `import { readDb, mutate } from './store.js'` 开始就带着 IO。但它的 12 个导出里只有 5 个真的需要磁盘：

| 纯（74 行前） | IO（74 行后） |
|---|---|
| `FX_BASE` / `FX_REFRESH_MS` / `FX_DEFAULT_CNY` / `FX_KEEP` | `readFx` |
| `ensureFx` / `convert` / `isStale` / `shouldRefresh` | `fetchRates` / `refreshFx` |
| | `setManualRate` / `setAutoRate` |

而两个调用方**只需要纯的那半**：

- `core/pricing.js:11` → `import { ensureFx } from './fx.js'`
- `core/monitor.js:14` → `import { ensureFx, FX_DEFAULT_CNY } from './fx.js'`

### 动作

1. 新建 `core/fx-rates.js`：把 74 行前的常量与四个纯函数整体搬过去，**零 import**。
2. `core/fx.js` 瘦身为 IO 半边，顶部 `import ... from './fx-rates.js'`，并 `export *` 回去——保持 `import { ensureFx } from './fx.js'` 这类旧写法仍然可用（兼容壳）。
3. 改两个调用方的 import 指向 `fx-rates.js`（各 1 行）。
4. 删掉 `pricing.js` 里那段 `DISPLAY_FX_DEFAULT` 的注释——它写着"必须是字面量而不能 import `fx.js` 的 `FX_DEFAULT_CNY`，因为循环"，拆完这条理由不存在了，可直接 `import { FX_DEFAULT_CNY }`。

### 判据

```bash
node -e "import('./core/pricing.js').then(()=>console.log('ok'))"
```
- 输出 `ok`，且**不再加载 `store.js`**（可在 `store.js` 顶部临时 `console.error` 验证一次）
- `node .test/check-fx.mjs` 通过
- `bash .test/verify-all.sh` 四组全 0

### 风险

低。唯一要注意的是 `ensureFx(settings)` 的兜底语义——它现在是"settings 里没 fx 就用 7.2"，搬的时候**函数体一个字都不改**。

---

## 3. 第二刀：消灭前端规则副本

### 现状事实

`web/free-relay.js` 第 96–228 行（约 130 行）自己实现了一套 `readQuota` / `daysLeftOf` / `judge` / `ttftOf` / `byTtft` / `byDaysLeft`，与 `core/rank-free.js` + `core/quota.js` 逻辑平行。

但情况比我上次说的更微妙——文件第 285 行写着：

> 服务端已经用 core/rank-free.js 算过闸门和剩余天数，以它为准

也就是说这份副本**只在服务端没算时兜底**（`'daysLeft' in offer` 为假时）。它不是纯粹的重复，是防御性重复。这也意味着：**它更容易与真源漂移，因为一年可能只走到一次。**

### 动作

1. `daemon/server.js` 的 `serveStatic` 前面加一条路由：`/kernel/<file>` → `core/<file>`，**用显式白名单（Set），不要通配**。首批只放两个文件：
   - `quota.js`（零 import，已验证）
   - `rank-free.js`（只 import `quota.js`，已验证）
2. `web/free-relay.js` 删掉 96–228 的副本，改成：
   ```js
   import { rankFreePool } from '/kernel/rank-free.js'
   ```
   兜底分支改为调用 `rankFreePool` 取 `gate` / `daysLeft`。
3. 白名单必须只含**零 IO** 文件。`core/store.js`、`core/inventory.js` 这类永远不许进——不是为了保密，是为了不让浏览器悄悄依赖上存储层。

### 判据

- 免费池页面（中转站侧 / 平台侧）渲染结果与改动前一致（截图对比 `docs/screenshot-free-relay.png`）
- 把 `core/quota.js` 里 `WINDOW_MS` 的 `month` 从 30 天改成 28 天，**只改一处**，刷新页面后列表顺序随之变化
- `bash .test/verify-all.sh` 通过

### 风险

低。风险点是白名单里混进带 IO 的文件——所以白名单要写成显式列表 + 一条注释说明准入条件。

### 后续（可选，不急）

更彻底的做法是让服务端**保证**所有免费池 payload 都带 `gate` / `daysLeft`，然后连兜底分支一起删。那需要逐个校验 `buildState` 的每条路径，收益不大，先记着。

---

## 4. 第三刀：拆 `inventory.js`

### 现状事实

1250 行、31 处 `mutate`、9 个聚合根。它是项目里被 import 最多的模块（`server.js` 里以 `inv.` 前缀调用了近百次）。

### 动作（纯搬移，不改任何函数体）

新建 `core/repos/` 下 6 个文件：

| 文件 | 搬入函数 | 约行 |
|---|---|---:|
| `providers.js` | `createProvider` / `updateProvider` / `reorderProviders` / `deleteProvider` / `setTokenStatus` | 200 |
| `credentials.js` | `createCredential` / `updateCredential` / `deleteCredential` / `revealSecret` / `revealAdminToken` | 100 |
| `offers.js` | `syncOffers` / `duplicateOffer` / `deleteOffer` / `markDelisted` / `hasDuplicateOffer` / `routeableOffers` | 200 |
| `gateway-keys.js` | `ensureGatewayKeys` / `createGatewayKey` / `updateGatewayKey` / `deleteGatewayKey` / `rotateGatewayKey` / `setGatewayEnabled` | 100 |
| `telemetry.js` | `recordProbe` / `addTraffic` / `recordRoutingBatch` / `listRouting` / `setManualOrder` / `recordBillingSample` / `listBillingSamples` / `setFreeQuota` / `consumeFreeQuota` | 300 |
| `login.js` | `reloginAllowed` / `markRelogin` / `clearReloginCooldown` / `loginWithCredentials` / `autoRelogin` | 150 |

`core/inventory.js` 最终只剩：

```js
export * from './repos/providers.js'
export * from './repos/credentials.js'
...
export { declaredPriceCurrency, currencyOf, inferSiteCurrency } from './currency.js'
// 工具函数留在原处或挪到 kernel/format.js
export { newId, nowIso, normalizeGroup, normalizeModelKey, normalizeBaseUrl, normalizeSiteUrl, apiBaseOf }
```

**关键约束：调用方一行都不改。** `server.js` 里的 `inv.createProvider(...)` 照旧能用，因为壳在转发。

### 判据

```bash
git diff --stat                          # 只应出现 6 个新文件 + inventory.js
grep -c "mutate(" core/repos/*.js        # 31 处 mutate 应分散到多个文件，总数不变
git show HEAD:core/inventory.js | grep -c "mutate("   # 应为 31
```
- `bash .test/verify-all.sh` 四组全 0
- `node .test/check-currency.mjs` 54 项全过（它直接 import `inventory.js`，是这个壳的现成验收）

### 风险

极低，但有一个坑：文件里有**模块级常量**（`TRAFFIC_WINDOW_MS` 等）和跨聚合的私有 helper。搬之前先 grep 出所有 module-scope 的 `const`，确认每个只被一个聚合用；被两个用的，提到共享文件里。

---

## 5. 第四刀：编排搬出 handler

### 现状事实

`server.js` 2919 行里，约有 1,740 行是"一个 handler 从头做到尾"的业务编排。先只搬最痛的 4 块（合计 ~800 行）：

| 块 | 位置 | 行数 | 目标 |
|---|---|---:|---|
| `loadProviderPricing` + `applyPricingRow` | 938–1107 | 170 | `core/app/load-pricing.js` |
| `POST /api/providers/:id/sync` | 803–910 | 107 | `core/app/sync-provider.js` |
| `forwardToUpstream` | 2217–2478 | 261 | `core/app/forward-request.js` |
| `handleChatCompletions` | 2479–2752 | 273 | `core/app/chat-completion.js` |

### 动作

1. 剪出来，加 `export`，函数体**一个字不改**（包括那堆注释——它们记着踩过的坑）。
2. 缺的依赖用 `import` 补回原模块（`core/app/` 依赖 `core/repos/` 和 `core/` 里的库，是向下的合法依赖）。
3. `server.js` 顶部 `import * as chat from './app/chat-completion.js'` 之类的接线。
4. **不传依赖、不做注入、不改签名**——第一轮只换位置。

### 判据（这条最重要）

逐字比对，确认是搬移而非改写：

```bash
git show HEAD:daemon/server.js | sed -n '2217,2478p' > /tmp/old.js
diff /tmp/old.js core/app/forward-request.js
```

`diff` 的输出里**只允许出现**：`export` 前缀、import 行、原来在文件顶部的局部常量。出现任何别的差异，说明你顺手改了逻辑——退回去。

再跑：

- `bash .test/verify-all.sh`，**尤其 `commitgate` 组**（它专门守"上游只吐 role 空帧不能算已提交"这个时序）
- `run-gateway.mjs` 必须过

### 风险

中。三个具体坑：

1. **`forwardToUpstream` 的提交边界**——"读到第一个非错误 chunk 才 `writeHead`"这个时序对重试语义是决定性的，**只搬不重写**。
2. **`STREAM_IDLE_MS` / `MAX_GATEWAY_BODY` 这类常量的作用域**——它们现在在文件顶部，搬走时容易漏、容易重复定义成两份。
3. **闭包变量**——`handleChatCompletions` 可能捕获了模块级状态（如 `routingBuffer`）。搬之前先 grep 它引用的所有非参数标识符。

### 第二期（可选，看还疼不疼）

剩余约 940 行：`group-ratio`(118) / `apply-group`(92) / `detect-groups`(133) / `usage-check`(97) / `balance`(75) / 免费池系列(229) / 基准价导入(87) / 导出(27)。做完 `server.js` 约 1,180 行。

**先不做。** 等 ①–④ 落地、用一段时间，看看还剩多少痛点再决定。

---

## 6. 执行顺序与验证

```
① fx 拆分        零风险，30 分钟    → 提交
③ inventory 拆分  纯搬移，1 小时    → 提交
② kernel 白名单   独立，1 小时      → 提交
④ 编排搬出       有风险，半天      → 分 4 次提交，每块一次
```

顺序理由：先用两件零风险的建立手感，再动有风险的。② 可以和任何一步并行。

每步固定动作：

```bash
bash .test/verify-all.sh              # 期望 SUMMARY currency:0 e2e:0 gateway:0 commitgate:0
git add -A && git commit -m "..."
```

回滚 = `git revert <sha>`，单次提交范围可控。

---

## 7. 红线（碰了就必须单独提 PR，不许混进来）

| 不许 | 原因 |
|---|---|
| 改 `db.json` 结构 / 升 `DB_VERSION` | 有过数据丢失事故，不赌迁移 |
| 改任何 HTTP 路径、参数、响应字段名 | 前端和 DSH 插件都在读 |
| 调任何阈值默认值（`scoreMaxAgeHours` / `allowUntrusted` / `balanceWarnUsd` …） | 那是改行为，不是重构 |
| 重写路由 / 评分 / 转发的算法 | 同上 |
| 引 TypeScript / 打包器 / DI 容器 | 会毁掉"零依赖零构建"这个卖点 |
| 建 `ports/` 接口层、写 import 守卫脚本 | 单人项目用不上，是给 20 人团队准备的 |

---

## 8. 这次明确不做的

- 拆 `web/app.js`（5748 行）——它内部是分节的、有注释、读得懂。**收益最低的一项。**
- 拆 `monitor.js`（767 行三层混住）——理想到位，但没人天天改它。等它真的碍事再说。
- 拆 `web/i18n.js`、`web/style.css`——纯资源文件，拆了只会让引用变长。
- 给每个模块建 `index.js` 端口——多一层跳转，少一层可读性。
