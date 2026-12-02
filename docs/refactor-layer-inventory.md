# 分层重构 · 功能归属清单（重构前）

> 用途：动手搬代码之前的对照表。左列是**现状在哪**（文件 + 函数 + 行号），右列是**目标归属**。
> 行数为现状统计，`core` 31 个文件 / `daemon` 6 / `web` 6，合计 22,955 行。
> 标 ⚠ 的是边界有争议、需要拍板的项，集中列在文末第 5 节。

---

## 1. 总览：六层与现状分布

| 层 | 现状主要位置 | 估算行数 | 目标 |
|---|---|---:|---|
| 展示层 | `web/*` | ~11,000 | 拆成 state / api / views / format |
| 入口层 | `daemon/server.js` + `index.js` + `scheduler.js` | ~3,200 | 路由薄化，业务下沉 |
| **应用层** | **不存在，散落在 handler 与 runner 里** | **0** | **新建，约 800–1000 行** |
| 领域内核 | `core/{pricing,currency,fx,score,router,free,rank-free,quota,…}` | ~2,000 | 抽掉 IO，Node/浏览器共用 |
| 出站适配层 | `core/{providers,model-plaza,balance,probe,platforms/*}` + 仓储 | ~4,600 | 统一端口契约 |
| 基础设施 | `core/{fsx,store,dates,backup}` + `instance-lock` | ~400 | 基本不动 |

**最大结论：应用层是零。** 这就是为什么 `server.js` 会长到 2919 行、`inventory.js` 会长到 1250 行——本该放在应用层和仓储层的编排逻辑，没有地方可去。

---

## 2. 展示层（约 11,000 行）

| 功能 | 现状 | 目标 |
|---|---|---|
| 九个页面渲染 | `web/app.js`: `renderOverview` / `renderPricing` / `renderDecision` / `renderProbes` / `renderGateway` / `renderUsage` / `renderBenchmark` / `renderMonitor` / `renderContacts` | `views/<page>.js`，一页一文件 |
| 站点页大块渲染 | `providersHtml`(985)、`syncPanelHtml`、`syncActionsHtml` | `views/providers.js` |
| 免费池渲染 | `web/free-relay.js`(368)、`web/free-platform.js`(504)、`renderFree`、`renderPfAccounts` | `views/free/*` |
| 弹窗 | `renderGroupModal`、`openGroupPicker`、`renderUsageCheck`、`probeDetailHtml`、`fxNoteHtml` | `components/modal-*.js` |
| 事件绑定 | `bindSiteSearch`、`bindAddProviderForm`，以及大量 `data-act` 委托 | 随视图就近，或 `actions/` |
| 格式化 | `esc` / `money` / `dispPrice` / `priceText` / `dispAmount` / `fmtDateTime` / `showUsd` / `priceSym` / `rateCny` | `format.js`（应改成 import 内核，见 4-③） |
| 状态与刷新 | 全局 `state`、`api()`、`refreshState`、`scheduleRefresh`、`autoRefresh`、`HEAVY_TABS` | `state-store.js` + `api-client.js` |
| 通知中心 | `buildNotifications` / `renderNotifications` / `localStorage` 已读集合 | `views/notifications.js` |
| 国际化 | `web/i18n.js`(1238) | 原位保留，`t()` 注入 |
| 样式 | `web/style.css`(2071) | 原位保留，可后续按页拆分 |

**边界**：展示层不认 `db.json` 的字段，只认 BFF 给的视图模型。现状违反点见 3-⚠。

---

## 3. 入口层（约 3,200 行）

### 3.1 该留在入口层的

| 功能 | 现状 | 说明 |
|---|---|---|
| 路由表（53 条） | `server.js` `route()` + 53 个 `route(...)` 调用 | 目标：`routes/*.js`，一组一文件 |
| 请求工具 | `json` / `readBody` / `HttpError` / `nonNegative` / `clampInt` / `hostIsLocal` | `http/` 工具，纯技术 |
| 静态服务 | `serveStatic` + `MIME` 表 | 需加 `/kernel/` 白名单（见 4-③） |
| 网关准入 | `authorizeGateway`、`openaiError` | 验 Key、查启用、查额度，属"门禁"不算业务 |
| 视图模型组装 | `buildState`(324)、`buildSiteRanking`、`buildProviderViews`、`buildModelIndex`、`buildFreePoolSection`、`buildGatewaySection`、`buildDecisions`、`scoresFor`、`freePlatformState`、`currencyReconcileView`、`monitorView`、`redactSecrets` | → `views/*.js`。**这是 BFF 的正经职责**，不用下沉 |
| 进程启动 | `daemon/index.js`(179)：参数解析、端口探测、`--open`、优雅退出 | 保留 |
| 定时器注册 | `daemon/scheduler.js`(123) | 保留为"装配"，被调用的编排下沉 |

### 3.2 长在入口层、但属于应用层（要搬走）

| 功能 | 现状位置 | 搬去哪 |
|---|---|---|
| 同步一个站（拉模型/余额/分组/落价） | `POST /api/providers/:id/sync` handler（802→910，约 110 行） | `app/sync-provider.js` |
| 应用分组 | `apply-group`、`group-ratio`、`restore-ratio`、`detect-groups` 四个 handler | `app/apply-group.js` |
| 用量核对 | `usage-check` handler（约 90 行，含 token 估算与站点上报比对） | `app/check-usage.js` |
| 价格装载 | `loadProviderPricing`(938→1087，**142 行**) + `applyPricingRow`(1090→1107，18 行) | `app/load-pricing.js` |
| 设置补丁 | `applyFxSettings` / `applyProbeSettings` / `applyDisplaySettings` / `applyIgnoredModels` / `applyDshSettings` / `applyPanelIgnoredModels` / `applySettingsPatch` | `app/update-settings.js` |
| 汇率刷新 | `POST /api/fx/refresh` | `app/refresh-fx.js` |
| 币种体检 | `currencyReconcileView` + `POST /api/currency/recheck` | 视图留入口层，重算进 `app/reconcile-currency.js` |
| 平台连接（OAuth 轮询） | `platformConnector`、`windowFromReset`、`quotaPatch`、`refreshAccountQuota`(1813→1903，**90 行**) | `app/connect-platform.js` |
| 网关请求主体 | `handleChatCompletions`(2479→2752，**270 行**) | `app/chat-completion.js` |
| 转发一站 | `forwardToUpstream`(2217→2478，**260 行**) | `app/forward-request.js`（**只搬不重写**） |
| 代理转发 | `handleProxy`(2753→2805) | `app/proxy.js` |
| 探针编排 | `daemon/probe-runner.js`(93) | `app/run-probes.js` |
| 监控采集编排 | `daemon/monitor-runner.js`(194) | `app/collect-monitor.js` |
| 记账缓冲 ⚠ | `queueRouting` / `flushRouting` / `bufferTraffic` / `flushTraffic`(2094→2189) | 争议见 5-⑤ |

---

## 4. 领域内核（约 2,000 行，零 IO）

| 域 | 现状文件 | 现有函数 | 问题 |
|---|---|---|---|
| 计价 | `pricing.js`(378) | `resolveOfferPrice` / `offerCost` / `rankByModel` / `summarize` / `headline` | 干净，只差 `fx` 依赖 |
| 币种 | `currency.js`(127) | `normalizeCurrency` / `declaredPriceCurrency` / `inferSiteCurrency` / `currencyOf` | **干净，零 import，是全项目的标杆** |
| 币种体检 | `currency-reconcile.js`(136) | `planCurrencyReconcile`(纯) / `reconcileCurrencies` / `applyCurrencyReconcile` | 纯/IO 混在一个文件，需拆 |
| 汇率 | `fx.js`(162) | `ensureFx` / `convert` / `isStale` / `shouldRefresh`（纯）<br>`readFx` / `fetchRates` / `refreshFx` / `setManualRate` / `setAutoRate`（IO） | ⚠ **`import { readDb, mutate }`，纯度被击穿，是 TDZ 循环的源头** |
| 评分 | `score.js`(477) | `scoreOffers` / `isRoutable` / `longTermScores` / `effectiveCost` | 干净 |
| 失败分类 | `failure.js`(102) | `classifyFailure` / `cooldownUntil` / `failureScope` | 干净 |
| 质量信号 | `quality-signals.js`(77) | `estimateTokens` / `estimateRequestTokens` / `checkRealResponse` | 干净 |
| 免费闸门 | `free.js`(88) | `isFreeOffer` / `splitOffers` / `parseFreeModel` / `resolvePool` | 干净，但前端有一份副本 ⚠ |
| 免费池排序 | `rank-free.js`(147) | `rankFreePool` | 同上 |
| 配额 | `quota.js`(135) | `normalizeQuota` / `resetIfDue` / `consumeQuota` / `remaining` / `usedRatio` / `daysLeft` | 干净 |
| 选站 | `router.js`(177) | `selectCandidates` / `listPublicModels` / `explain` | 干净，且已被两条主干共用 ✓ |
| 基准价 | `model-prices.js`(71) | `resolveReference` / `listReference` / `REFERENCE_PRICES` 常量表 | 干净 |
| 标识归一 | **`inventory.js` 前 100 行** | `normalizeGroup` / `normalizeModelKey` / `normalizeBaseUrl` / `normalizeSiteUrl` / `apiBaseOf` | ⚠ 纯函数被埋在仓储文件里 |
| 预设目录 | `catalog.js`(162) | `PRESET_SITES` / `PRESET_PLATFORMS` / 两个 list 函数 | 静态数据，归内核或 config |
| 落价规则 ⚠ | `inventory.js`: `applySitePricing`(706→829，**124 行**) | 倍率/价格/币种怎么写回供给 | 争议见 5-① |
| 站点单价 | `monitor.js`: `siteUnitPrice` / `spendFactorOf` / `buildSpendSummary` | 纯计算，埋在 767 行的监控文件里 | 需拆出 |

**硬规则**：这一层不许出现 `node:` 前缀的 import，不许出现 `fetch`、`readFile`、`Date.now()` 以外的副作用。

---

## 5. 出站适配层（约 4,600 行）

### 5.1 站点适配（全部打 HTTP，统一成一个端口）

| 能力 | 现状 | 目标契约 |
|---|---|---|
| 列模型 | `providers.listModels` | `listModels(ctx)` |
| 探站点类型 | `providers.detectProviderKind` | `detectKind(ctx)` |
| 查余额 | `providers.tryBalance` / `tryBalanceWithKeys` / `balance.readVendorBalance` | `balance(ctx)` |
| 拉分组/渠道 | `providers.fetchAvailableChannels` / `model-plaza.fetchModelPlaza` / `flattenPlaza` | `groups(ctx)` |
| 拉公告 | `providers.fetchAnnouncements` | `announcements(ctx)` |
| 拉账单 | `providers.fetchSiteDailySpend` / `fetchSiteUsage` | `usage(ctx)` |
| 拉令牌表 | `providers.fetchTokenList` / `matchTokenBySecret` | `tokens(ctx)` |
| 拉站内价目 | `providers.fetchProviderPricing` | `pricing(ctx)` |
| 登录 | `providers.loginProvider` | `login(ctx)` |
| 探针 | `probe.probeModel` / `probeCache` | `chat(ctx)` |
| 转发 | `server.forwardToUpstream`（在入口层） | `forward(ctx)` ⚠ 见 5-⑥ |

⚠ 这 12 个能力挤在 `providers.js` 一个 819 行文件里，覆盖 new-api / sub2api / openai 兼容 / 自建 四类站，**但没有按 `kind` 分流**，靠 `if (kind === ...)` 在里面打补丁。是拆成 `adapters/upstream/{newapi,sub2api,openai}.js` 还是保持单文件按方法分，见 5-⑦。

### 5.2 平台连接器（已经是正确姿势 ✓）

| 文件 | 内容 | 评价 |
|---|---|---|
| `platforms/connector.js`(51) | `registerConnector` / `getConnector` / `callConnector` | **这套注册表 + 安全调用是整个项目的架构范本**，站点适配应该照抄 |
| `platforms/workbuddy.js`(730) | 三个变体（workbuddy / workbuddy-cn / codebuddy） | 原位 |
| `platforms/zcode.js`(485) | 本地凭据读取 + 配额 | 原位 |
| `platforms/manual.js`(34) | 手工导入 | 原位 |
| `platforms/ledger.js`(152) | 消费/签到台账 | 原位 |

### 5.3 仓储（读写本地文件）

| 存储 | 现状 | 承载内容 |
|---|---|---|
| `store.js`(281) | `readDb` / `writeDb` / `readDbCached` / `mutate` / 加解密 / `emptyDb` | 主库 `db.json` |
| `inventory.js`(1250) | **31 处 `mutate`** | 见下方拆分表 |
| `benchmark.js`(162) | `readBenchmarks` / `writeBenchmarks` / `mutateBenchmarks` / `setBenchmark` / … | `benchmark.json` |
| `usage.js`(206) | `readUsage` / `recordUsage` / `usageSummary` / `tokensUsedByKey` | `usage.json` |
| `monitor.js`(767) | `applySnapshot` / `recordRun` / `markAlertsRead` / `markAnnouncementsRead` / `buildMonitorView` | 时序数据 + 视图 + 规则，三层混住 ⚠ |
| `platforms/store.js`(292) | 平台/账号 CRUD | `free.json` |
| `backup.js`(169) | `backupNow` / `startBackupScheduler` | 备份目录 |

### 5.4 `inventory.js` 的拆分方案（1250 行 → 6 个文件）

| 聚合根 | 函数 | 行数估 |
|---|---|---:|
| 站点 | `createProvider` / `updateProvider` / `reorderProviders` / `deleteProvider` / `setTokenStatus` | ~200 |
| 凭据 | `createCredential` / `updateCredential` / `deleteCredential` / `revealSecret` / `revealAdminToken` | ~100 |
| 供给 | `syncOffers` / `duplicateOffer` / `deleteOffer` / `markDelisted` / `hasDuplicateOffer` / `routeableOffers` | ~200 |
| 网关凭据 | `ensureGatewayKeys` / `createGatewayKey` / `updateGatewayKey` / `deleteGatewayKey` / `rotateGatewayKey` / `setGatewayEnabled` | ~100 |
| 探针记录 | `recordProbe` | ~40 |
| 免费配额 | `setFreeQuota` / `consumeFreeQuota` | ~50 |
| 定价写入 ⚠ | `applySitePricing` / `setGroupRatio` / `restoreSiteRatio` | ~180 |
| 计数与日志 | `addTraffic` / `recordRoutingBatch` / `listRouting` / `setManualOrder` / `recordBillingSample` / `listBillingSamples` | ~180 |
| 登录态 | `reloginAllowed` / `markRelogin` / `clearReloginCooldown` / `loginWithCredentials` / `autoRelogin` | ~150 |

**拆法**：新建 `repos/providers.js` 等 6 个文件，原 `inventory.js` 改成只做 `export * from ...` 的转发壳——**调用方一行都不用改**。

---

## 6. 基础设施（约 400 行）

| 文件 | 内容 | 动作 |
|---|---|---|
| `fsx.js`(39) | `renameWithRetry` / `writeFileAtomic` / `writeJsonAtomic` | 不动 |
| `store.js` 的 IO 半边 | `dataDir` / `dbPath` / 加解密 / `writeChain` | 不动 |
| `dates.js`(30) | `localDayKey` / `localMonthStart` / `localWeekStart` | 不动 |
| `daemon/instance-lock.js`(135) | 单实例锁 | 不动 |
| `daemon/index.js` | 端口探测、`--open` | 不动 |

### 落盘文件归属（重构期间一个都不许改结构）

| 文件 | 内容 | 版本 |
|---|---|---|
| `db.json` | settings / providers / credentials / offers / probes / monitor | `DB_VERSION = 3` |
| `benchmark.json` | 基准价表 | — |
| `usage.json` | 用量流水 | — |
| `free.json` | 免费池平台/账号/台账 | — |
| `master.key` | AES-256-GCM 密钥（0600） | — |
| `manage-api-backups/` | 每日备份 | — |

---

## 7. 待你拍板的 8 处边界

| # | 问题 | 我的建议 |
|---|---|---|
| ① | `applySitePricing`（124 行，纯规则）放内核还是仓储？ | **内核**。它是"倍率/价格/币种怎么落"的唯一规则，放仓储会让规则随存储实现走。 |
| ② | `store.emptyDb()` 是数据 schema，放哪？ | **domain/schema.js**。仓储只负责搬运，不该定义业务字段。 |
| ③ | 前端那份闸门副本怎么消？ | 静态服务加 `/kernel/` 白名单，浏览器直接 `import` 内核纯函数。零构建，改完 `free-relay.js` 那份副本即可删。 |
| ④ | `monitor.js` 767 行三层混住，拆不拆？ | **拆三个**：`monitor/rules.js`（纯）、`monitor/repo.js`（时序写）、`views/monitor.js`（视图组装）。 |
| ⑤ | `queueRouting` / `bufferTraffic` 归入口层还是应用层？ | **应用层**。入口层有状态就等于有业务，这是 `server.js` 变胖的根因之一。 |
| ⑥ | `forwardToUpstream` 算适配器还是应用层？ | **拆**：连接/写包体的技术部分进适配器，重试/降级/记账的决策留应用层。但**第一轮只搬不改**。 |
| ⑦ | `providers.js` 按 `kind` 拆文件，还是保持单文件？ | **第一轮保持单文件**，只把它归到 `adapters/upstream/` 下。拆文件等契约统一后再做。 |
| ⑧ | `daemon/scheduler.js` 归哪？ | **入口层**，只保留"注册定时器"。被它调用的编排（探针、采集、汇率、备份）全在应用层。 |

---

## 8. 这次不做的事

- 不改 `db.json` 结构、不升 `DB_VERSION`、不做数据迁移
- 不改任何 HTTP 接口的路径、参数、响应字段名
- 不改前端视觉、不改 i18n 文案
- 不引 TypeScript / 打包器 / DI 容器 / 事件总线
- 不重写路由算法、不调任何阈值默认值
