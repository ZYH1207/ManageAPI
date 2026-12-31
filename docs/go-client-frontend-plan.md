# ManageAPI · Go 桌面客户端与前端重写规划

## 结论摘要

推荐 Windows x64 首发，锁定 **Wails v3.2.0 + Go 1.26.x**，随包带 Node 24 LTS。Go 负责窗口、托盘、自有进程和安装升级协调。Node 继续独占数据、网关、管理 API 和面板静态文件。浏览器和桌面加载同一份面板。先验证 WebView2 导航隔离和 Windows 进程归属，再投入九页迁移。

**前端从空目录开始**，采用 React + 严格 TypeScript + Vite + Ant Design + TanStack Query + ECharts + react-i18next。用概览建立第一套可复制的页面和测试，按路由切换整页。迁移期间保留旧版入口，发布包在独立目录组装。推荐不提交 dist，保留预构建下载包的零安装体验，旧版退役后从 Git 源码首次运行面板需要一次构建。此取舍待拍板。

首版用签名 NSIS 整包手动升级。阶段 0–2 沿用现有成果，从阶段 3 开始估算，首发 **44–64 人日**，可选自动更新另计 6–10 人日。首发范围含 Windows 安装、九页功能对齐和回归，不含证书采购等待、其他操作系统和新增业务能力。

## 现状与约束

基线为 `feat/desktop-client` 的 `433d578` 及本地桌面工作区。当前分支缺少旧规划，按 `git show d1c6807:docs/client-frontend-plan.md` 读取 `feat/client-frontend-plan` 上的版本。旧文的 Tauri 和原生 ESM 路线由本方案替代。0.6.5 是已有规划背景，根包仍为 0.6.4，Tauri 配置为 0.6.5，实际交付版本由负责人确认。

| 已核对的入口 | 对实施的影响 |
|---|---|
| `README.md`、`package.json`、`docs/refactor-plan.md`、`core/` | 根项目 Node ≥20，运行零第三方依赖。路由评分、价格折算、探测、用量及存储以 core 为准，面板只展示或提交参数。前端工具链独立安装。 |
| `docs/testing.md`、`.test/check-desktop-lifecycle.mjs` | 阶段 0–2 已有测试隔离、坏库保护和结构化就绪行。九组覆盖首次启动、锁冲突、端口顺延、坏库、缺库、缺密钥、EOF 后重启、普通 CLI、运行中写失败。继续跑原验收，补壳级故障覆盖。 |
| `daemon/index.js`、`daemon/desktop-guard.js` | 先取数据目录锁，桌面预检先于启动备份和业务写入。保护现场和候选备份提示由 daemon 给出。普通 CLI 保持独立入口。 |
| `daemon/server.js` | 79 处业务路由注册。管理接口用相对 `/api/`，网关仍走 `/v1`、`/v1beta`、`/free/v1`。静态根固定为相邻的 `../web`，仅 `/` 特判为 index.html，按文件返回并要求重新验证缓存。 |
| `desktop/src/{main,daemon,tray,update}.rs`、`desktop/tauri.conf.json`、`desktop/scripts/` | 借鉴隐藏启动、托盘、标准流管道、20 秒超时、用户级安装和资源清单。现有句柄保留首选端口、导航放行范围过宽、更新测试有占位断言，均须用行为测试重新确认。旧打包脚本带 Tauri 目标三元组与路径假设。 |
| `web/` | app.js 约 10,026 行、style.css 2,894 行、i18n.js 2,613 行、index.html 1,504 行。已有 views 下 overview、usage、pricing、probes，另有 ui/charts.js 与 free-platform、free-relay 模块。只复用行为清单、语义和测试样例。 |

## 桌面方案与技术边界

### 版本与窗口

截至 2026-12-31，v3.2.0 已正式发布，模块声明 Go 1.26.0。固定模块、wails3 CLI、Go 补丁版本和构建工具校验值，禁用 nightly 自动漂移。当前环境未检测到 Go 和 wails3，工具链及下表的系统行为均**需验证**。

| 路线 | 选择依据与风险 |
|---|---|
| **v3.2.0，推荐** | 原生系统托盘、单实例、窗口事件、更新包都在同一套 API。单人维护减少第三方托盘消息循环整合。正式版较新，旧教程和 v2 API 容易混入，按锁定标签示例做最小验证。 |
| v2.17.8，备选 | 有 SingleInstanceLock、HideWindowOnClose、OnBeforeClose，维护时间长。托盘另接 Windows 实现，需再测 UI 线程、退出和 DPI。仅当 v3 在目标机有阻断问题且 v2 复现通过时启用。 |

- 用 `application.Options.SingleInstance` 的稳定 UniqueID 区分正式与测试通道，同一用户重复启动通过 OnSecondInstanceLaunch 恢复、显示并聚焦现有窗口。先拿壳单实例再启动 Node，启动中只记录显示意图。独立 CLI 仍由数据锁裁定。
- 默认窗口 1280×860，最小 900×600，受可用屏幕约束。先建本地启动页，慢启动可见进度。`app.SystemTray.New()` 提供打开、复制当前网关地址、退出。未就绪禁用复制，Explorer 重启后托盘恢复需验证。托盘不可用时保留可见窗口和退出入口。
- `RegisterHook(events.Common.WindowClosing)` 在正常运行时取消关闭并隐藏，最小化遵循系统行为。显式退出设置一次性退出标志，拦截重复关闭请求，等待停机完成后允许 Quit。ShouldQuit 管退出门控，OnShutdown 兜底释放资源。系统注销时限需验证。隐藏时网关持续服务，恢复时触发面板补拉。
- Windows 10/11 x64 使用共享 Evergreen WebView2。安装器先查运行时，缺失时用随包微软 Bootstrapper 在线安装，另提供包含 Evergreen Standalone Installer 的离线包。校验微软签名、退出码与重启要求。启动时二次检查，缺失则用原生对话框给出修复路径。验证普通用户、断网、企业禁装策略、缩放和多屏。固定版运行时增加安全更新负担。

资料：[v3.2.0 发布](https://github.com/wailsapp/wails/releases/tag/v3.2.0) · [Go 要求](https://github.com/wailsapp/wails/blob/v3.2.0/v3/go.mod) · [托盘示例](https://github.com/wailsapp/wails/blob/v3.2.0/v3/examples/systray-menu/main.go) · [v2 选项](https://wails.io/docs/reference/options/) · [WebView2 分发](https://learn.microsoft.com/microsoft-edge/webview2/concepts/distribution)

### 进程和资源归属

采用随包官方 Node x64 + 原样 ESM 文件树。沿用 Node 文件相对路径和子进程行为，避免 SEA 资源解包与 Bun 兼容矩阵。Tauri 可供对照，Electron 会额外携带 Chromium，纯 Node 仍需原生托盘和窗口集成。Rust 壳在切换前保留可运行基线，切换后结束双栈维护。网关数据面继续由 Node 执行，只有真实负载剖析证明持续 CPU 瓶颈、事件循环延迟超标且 JS 优化无效，才另案评估局部原生模块和兼容成本。

拟新增目录与职责如下。

```text
desktop-go/
  go.mod, go.sum, main.go             固定依赖、装配应用、单实例
  internal/shell/{window,tray}.go     窗口、托盘、退出状态机
  internal/sidecar/paths.go           开发与安装资源定位
  internal/sidecar/process_windows.go Job、管道、启动和等待
  internal/sidecar/ready.go           协议解析与错误分类，配套 *_test.go
  internal/panel/handler.go           本地启动页、错误页、导航策略
  assets/                            壳图标和本地页
  build/windows/                     清单、图标、NSIS 与版本信息
  scripts/                           暂存、验收、签名清单
frontend/
  package.json, package-lock.json, vite.config.ts, tsconfig.json
  src/{app,api,features,ui,theme,locales}/
  tests/{contracts,e2e,visual}/
```

1. 从 os.Executable 定位安装目录，按清单找 `runtime/node.exe` 与 `app/{package.json,daemon/,core/,web/}`，cwd 指向 app。按旧 prepare-resources 脚本核对全部运行时依赖、许可证、SHA-256 和架构，实测含空格、中文、只读安装路径。开发显式给定仓库根和 Node 绝对路径，生产拒绝缺件或路径越界。用户数据沿用 daemon 默认位置，安装目录、日志与 WebView profile 独立。测试专用目录由 fixture 注入。
2. 创建不可继承的 Job 句柄，以 x/sys/windows 设置 `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`。优先在创建时用 `PROC_THREAD_ATTRIBUTE_JOB_LIST` 绑定，备选挂起创建、分配 Job、恢复主线程。具体 Go 封装、嵌套 Job 和企业环境兼容性**需验证**。仅传递所需管道端，分配失败清退未运行的自有子进程并报错。Job 仅管本次 Node 进程树，壳和外部 CLI 在外。实测浏览器登录派生进程是否受退出牵连。
3. 隐藏控制台直接启动 `runtime/node.exe daemon/index.js --desktop --parent-watch --port 4319`，保持 stdin 写端。并发排空 stdout/stderr，唯一等待者回收子进程。按行识别 stdout 行首 `MANAGEAPI_READY `，兼容分包、CRLF、杂项日志。daemon 的 512 字符裁剪只处理 message，解析器独立设 64 KiB 行上限，超长丢弃到换行并继续排空。stderr 只保留内存脱敏诊断，禁止原文渲染或持久化。
4. 校验 JSON 的 protocol=1、pid 等于本次子进程、ts、status。ready 还需 gatewayEnabled 为布尔、port 为首选至首选+10 的合法整数、url 与用该端口重建的 `http://127.0.0.1:<port>` 一致，仅接受空路径或根路径。daemon 对 EADDRINUSE 最多追加 10 次。单一运行状态供窗口、托盘、帮助和复制共用。实际端口是唯一依据。ready 在尝试更新锁之后、部分初始化和 stdin 看护之前发出。禁代理、禁重定向短探测 `/api/health` 的 ok/at，确认子进程仍存活后展示。健康响应仅判可用性。
5. blocked 的 `lock-conflict` 读取 conflict 中 pid、port、startedAt，提示已有实例及重试，退出码 1。退出码 2 对应 `db-missing`、`db-unreadable`、`db-empty`、`db-corrupt`、`db-newer-version`、`missing-master-key`。按 code 展示本地双语说明，按需显示可空的 scene、backup 路径。引导用户核实备份与密钥配对，保留现场，恢复由用户决定。缺行退出、端口全占、协议异常、20 秒超时、运行中退出各有错误页和重试。重试须等旧进程退出，按启动代次丢弃迟到消息，禁止自动接管其他实例。
6. 显式退出先停止页面请求、禁用托盘操作、关闭 stdin 写端。daemon 收到 EOF 后刷新网关缓冲与响应存储并关闭 server，自有 5 秒兜底。壳等待 10 秒，再终止自有 Job 并记录非正常退出。正常退出后释放句柄。壳崩溃时 Job 可防残留，硬终止可能损失最后一批缓冲，单独验证重启及锁释放。面板暂停网关仅调用既有 API。

### 导航隔离是首个交付门槛

推荐 Wails Assets.Handler 仅托管可信启动、错误和容器页。容器按本次 ready 生成严格 CSP，frame-src 只指向实际回环 origin，默认拒绝其他来源。面板在跨源 iframe 内加载，sandbox 最小开放 scripts、same-origin，按实测增补表单或下载。禁顶层导航和弹窗，子框架自身跨源跳转靠父页 CSP 限制。重启先销毁旧框架再换策略。容器只处理来源和 source 窗口均匹配、字段符合枚举的消息。外链需用户明确操作、校验 HTTPS 目标并经本地确认后用系统浏览器打开。无任意命令、文件、凭据或 URL 的 Go 绑定。

**需验证** Wails 运行时注入范围、容器响应头是否实际生效、WebView2 本地网络权限、跨源存储分区、剪贴板授权、导入导出、焦点、主题、旧版 window.open 和隐藏时暂停轮询。验收覆盖跨端口、重定向、新窗口、外部协议及壳能力隔离。旧版受限动作在迁移期可用系统浏览器打开同一面板。普通窗口虽可 SetURL，但 v3.2.0 的 Windows navigationStarting 实现未提供这里所需的完整拒绝保证，实验嵌入视图 AllowedOrigins 不能直接套用。如框架兼容性失败，仅在证明普通窗口能通过受支持的 WebView2 NavigationStarting / NewWindowRequested 拦截及隔离原生绑定后改直连。两者失败则冻结桌面发布，浏览器版继续交付。

资料：[窗口实现](https://github.com/wailsapp/wails/blob/v3.2.0/v3/pkg/application/webview_window_windows.go) · [application 源码](https://github.com/wailsapp/wails/tree/v3.2.0/v3/pkg/application)

## 新面板技术栈与设计系统

| 领域 | 推荐与取舍 |
|---|---|
| 视图与类型 | React 函数组件 + TS strict + Vite。Vue 3 的 SFC、组合式 API 和 Element Plus 也适合表单，模板较集中。选 React 看重 Ant Design 复杂表格、表单和测试样例覆盖，限制 effect 只处理外部同步，避免 AI 在组件内复制取数。Preact、Solid 等节省体积但增加组件适配或样例筛选工作。 |
| 组件 | Ant Design 按需引入，ConfigProvider 统一主题、弹窗与语言。仅封装金额、时间、状态、可复制敏感字段、筛选表格等跨页语义。相较自行组合无样式组件，减少键盘交互和表单验证的重复维护。 |
| 图表 | ECharts 按需注册折线、柱图、散点、tooltip、缩放和渲染器，按路由懒加载。Recharts 更易写简单趋势，密集探针序列和多维价格比较更适合统一用 ECharts。实例随容器 resize，卸载释放，附可读表格。 |
| 状态 | TanStack Query 管服务端缓存、失效与请求取消，表单草稿由组件持有，URL hash 管页面，少量偏好用 Context。首版省去 Redux/Zustand 和多套定时器。 |
| 国际化 | react-i18next 按 feature 拆 zh/en 稳定语义键，Intl 格式化金额、百分比、日期。组件库 locale、图例、校验、提示、托盘和错误页同步覆盖。CI 比较键与插值变量；运行时回退中文，测试中缺键即失败。 |
| 测试 | tsc、ESLint、Vitest + Testing Library + MSW 覆盖契约和交互；Playwright 驱动隔离的真实 daemon，保留已有 CDP 截图和 Node 回归。WebView2 安装版另测。依赖兼容版本、Vite 所需 Node 补丁和包体基线在样板页锁定，需验证。 |

### 单人维护的接口约定

- `src/api` 集中封装相对路径 fetch、AbortSignal、JSON、HTTP 状态和运行时字段校验。分别处理直接 state、嵌套 state、局部结果、error.status/data/needConfirm。写请求禁自动重试，确认后仅重放一次明确动作。登录轮询与取消独立收尾。对照 server.js 用虚构响应做契约测试，禁止从真实用户导出 fixture。
- 统一刷新控制器保留 15 秒节奏。pricing、decision 取全量，其余 `/api/state?light=1` 只省略 decisions，合并时保留上一次有效值。DSH 专用 `panel=1` 单独处理。隐藏暂停、恢复补拉，编辑、排序、保存期间保护草稿。按来源、时间范围、站点构造查询键，取消或丢弃过期响应，合并并发刷新。手动刷新同步当前 monitor 或 usage。关闭库默认的重复焦点刷新。
- gatewayEnabled、路由、costBasis 等操作成功后按返回结果更新并使关联查询失效。金额与选站依据沿用服务端。state/settings 中可能含明文 Key，进入缓存前最小化，显隐与复制只在明确操作时处理。禁止持久化查询、记录原始响应、HAR、trace、真实截图。偏好兼容 `manageapi.lang` 及 theme、autorefresh、sidebarCollapsed、readNotifs 对应旧键。端口或浏览器 profile 变化会分隔存储，需验证降级默认值。
- 每次迁移一个 feature，提交范围包括 API 映射、组件、双语、假数据、行为测试、四组截图评审记录。概览作为样板，清单逐项核对旧按钮、确认、成功、失败、取消和刷新结果。禁止全局 DOM 翻译、跨页直接改缓存和复制旧 app.js。

### 视觉与交互验收

保留浅色主色 `#0f766e` 和深色强调 `#34d399`，分离背景、面板、边线、弱文本、成功、警告、失败语义 token。采用 4/8/12/16/24 px 间距、8 px 圆角、14 px 正文、20 px 页标题、等宽数字。正文对比度至少 4.5:1，控件与焦点至少 3:1。状态同时用图标和文字，站点按稳定 ID 配色，明暗主题共享图例语义。

桌面左侧可折叠导航，顶部显示标题、有效范围、最后刷新时间和主要操作。概览先放可用性与异常，再看趋势和站点；表格固定表头和关键列，对齐单位与小数，长名称可查完整值。用量用时间序列，价格用同单位比较，探针呈现成功率和延迟分布。缺测显示破折号，零值显示 0。首次加载骨架屏、空数据给下一步、后台失败保留旧数据并标时间、危险操作列明影响并确认。

在 1280×860、900×600、390×844 验收。窄屏导航抽屉化，筛选可折叠，次要列进详情，仅数据表内部允许横滚，触控目标尽量达到 44 px。键盘可完成筛选、排序、弹窗关闭与焦点返回；拖拽排序提供上下移按钮。验证 200% 缩放、减弱动画与英文长文本。

## 构建、托管与切换

**选择 daemon 同源托管完整面板**。壳仅嵌入可信容器和故障 UI。这样 CLI、浏览器和桌面使用同一个接口、同一套资源，避免在 Go 再引入 CORS、网关代理和业务绑定。全程沿用 daemon/index.js、server.js、desktop-guard.js 和 core 的现有行为。

- 开发时先用隔离 fixture 启动 daemon，读取实际 ready 端口传给 Vite。开发服务器只监听 127.0.0.1，固定开发端口，`/api` 代理至实际回环地址并改写 Host。非 GET/DELETE 按接口发 JSON。帮助和复制用只读开发目标构造网关地址，生产用面板自身 location.origin。禁止把 Vite 端口写入客户端配置。WebView2 验收用构建产物。
- Vite 使用相对 base `./`、hash 路由、带内容哈希的 JS/CSS。静态服务对 html、js、css、json、svg、ico 有明确 MIME，字体、mjs 等类型需验证，首版优先系统字体与打包 JS。测试入口、动态 chunk、刷新、离线加载与资源缺失。禁止外部 CDN。
- 每次构建创建仓库外独立暂存目录，组装 app/daemon、core、package.json 和 web。双入口包保留旧根 `/#usage`，新入口为 `/next/index.html#usage`。必须写全文件名，`/next/` 和 history 深链缺少回退。新导航按已验收路由表执行整页切换，切换前确认未保存草稿，旧版通过独立入口或壳菜单体验新版。只运行当前页面的一套轮询。独立验收包把新版放根目录，便于复用 CDP 脚本。
- 切主时新版放 web 根，保留独立旧版前端回退包，与同版本 daemon 和 Node 配套。旧 HTML 引用根路径资源，不能直接移入 legacy 子目录。回退由安装器或重新部署完整同版本包执行，先停自有实例。保留 `#providers` → `#monitor`、`#help`、`?help=1`、联系与通知入口及旧书签。验证 DSH 内嵌入口、主题与独立忽略名单。
- **不提交 frontend/dist 或生成的 web 资产**。迁移期间 Git clone 仍可直接 `node daemon/index.js` 看旧版。退役后开发者首次执行 `npm --prefix frontend ci`、`npm --prefix frontend run build:source`，再 `node daemon/index.js`。拟建 build:source 在干净检出中生成未跟踪的 web，遇已有源码或非本次管理的文件停止，避免覆盖。发布时另附已带 web 的运行 zip，用户只需 Node；桌面包连 Node 一起提供。保留源码 zip，明确两种包用途。若必须支持裸 clone 零构建，则改为审核并提交 CI 可复现的 web 快照，承担产物差异审查成本。

## 逐页迁移与退役条件

九个导航域按下表顺序启用。每行都须满足共同标准，再验收该行操作。先覆盖读多写少的页面，再处理会改变路由、凭据和外部登录的流程。

| 顺序与入口 | 对齐的行为与独立验收 | 截图重点 |
|---|---|---|
| 1 概览 #overview | 对照 state 汇总、服务状态、异常列表、快捷跳转和手动刷新。usageRanges 含 DSH，核对混合来源数据。 | 正常总览、异常、空站点 |
| 2 用量 #usage | /api/usage 按 days、source 切换，默认 gateway。快速切换范围时最后一次选择生效，明细、趋势、币种、合计与 fixture 一致。 | 多来源、无记录、长时间轴 |
| 3 基准 #benchmark | /api/benchmarks 列表、筛选、排序、seed、导入与 rebuild。非法文件有定位提示，取消无写入，成功后刷新。 | 对比表、导入错误 |
| 4 价格 #pricing | 全量 state、站点价表、分组倍率与币种换算按旧样例核对，明确区分未知价格与免费。 | 长模型名、分组价格弹窗 |
| 5 探针 #probes | /api/probes/run 单项及批量触发、进行中防重复、失败与恢复、历史和延迟图对齐。 | 运行中、部分失败 |
| 6 监控与站点 #monitor | /api/monitor、collect 与 providers 的增改、同步、分组、登录状态与取消、完整同步。模拟确认与失败，草稿不被轮询覆盖。 | 监控区、滚动到站点、编辑弹窗 |
| 7 决策 #decision | 全量 decisions、筛选、排序、PUT /api/decisions/:model/order，失败回滚。PATCH /api/settings 修改 costBasis 后复核选站和价格联动。 | 排序前后、确认和失败 |
| 8 网关 #gateway | PATCH /api/gateway、routing、keys 轮换和复制。取消无写入，启停不退出进程，顺延后地址正确，用 mock 验证网关请求。 | 启停、密钥遮罩、轮换确认 |
| 9 免费服务 #free | 覆盖 #free/relay 与 #free/platform、平台与账号、授权 connect/poll、过期取消、额度展示与中继地址。用模拟平台验证，真实外部登录兼容性需验证。 | 默认页、两子页、授权和额度异常 |

每页共同标准如下。

- 同一虚构 fixture 比对旧版数据与用户可观察结果，验证直达、刷新、返回、加载、空、失败、重试、重复点击、轮询竞态和未保存离开。多页共用的帮助、通知、联系、侧栏、主题、语言和自动刷新在样板阶段完成。
- 每页固定数据、时间、字体环境，中文/英文 × 浅色/深色四组截图，补小屏和关键弹窗。首轮人工确认新版基准，此后差异需复核。两轮中英往返文案非空、确实变化并还原，英文无意外中文，变量、复数、tooltip、图轴及 aria 标签可读。截图及报告只进系统临时目录或受控 CI 产物。
- 保留旧 `check-lang.mjs`、`check-i18n-leaks.mjs`、`capture-shots.mjs` 的验收语义。当前依赖 .brand .sub、#page-title、#lang-btn、.content、.sites-head 和多个 modal。为新版加选择器适配并实际打开延迟渲染的弹窗，校验目标路由和非空内容。当前脚本拼接 `APP/#…`，新版使用独立根目录验收包。完整回归每组保留 12 个页面视点和 groups、help、lang、dark 共 16 张，另测每页四种真实组合，避免脚本内部切换主题造成漏测。
- 在测试环境复用 `.test/lib/fixture.mjs`、harness 和 recycle 约定。隔离用户主目录、数据、备份、Chrome profile 与端口，检查子进程归属。默认应用 4400、CDP 9222，冲突按实际地址设置 SHOT_APP/I18N_APP 和 SHOT_CDP/I18N_CDP。绝不接管现用浏览器。按 AGENTS 使用回收站助手，仓库内禁止临时脚本和截图。

**退役门槛**：九页、别名和跨页操作全绿，浏览器与安装版均过验收，新版默认运行一个完整发布周期且无阻断回归，验证同版本回退包可用。`.test/check-usage-view.mjs` 直接导入四个旧视图，`check-free-platform.mjs` 和 `check-free-quota-view.mjs` 依赖旧 free-platform.js。先逐条建立新组件等价断言，将根离线测试中的纯数据与黑箱断言保留在 Node 可执行层，CI 必跑两套，做故障注入证明能捕获原回归。依赖解除前保留旧模块。最后独立 PR 退役旧 web 源码、选择器适配旧分支和 Tauri 工具链，按仓库保护规则执行，保留发布记录与可恢复版本。

## 分阶段实施计划

下列命令从仓库根运行，Windows 使用 PowerShell，verify-all 使用 Bash。**当前已有** `npm test`、`node .test/check-desktop-lifecycle.mjs`、`bash .test/verify-all.sh` 及下述 CDP 入口。其余为对应阶段需交付的命令契约，本次只规划。每阶段运行表内每条命令，另跑根 `npm test`，退出码均为 0。沿用离线串行和现有故障注入标准。原阶段 0–2 不重复计费。

| 阶段与交付 | 变更范围 | 验收命令与判据 | 风险与回退 | 人日 |
|---|---|---|---|---:|
| 0–2 已有基线 | docs/testing.md、.test/、daemon/ 只读对照 | `node .test/check-desktop-lifecycle.mjs`<br>`bash .test/verify-all.sh`<br>九组与 currency、responses、e2e、gateway、commitgate 五组通过 | 基线失败先定位环境与既有回归，暂停切换 | 0 |
| 3 Windows 原型 | desktop-go/main.go、go.mod、internal/shell、panel、sidecar、assets | `go -C desktop-go test ./...`<br>`go -C desktop-go run . --smoke`<br>在隔离环境打开旧面板，验证单实例、托盘、隐藏、跨源阻断、Job 崩溃联动 | 导航或 Job 不达标时保留浏览器和原壳 | 4–6 |
| 4 生命周期和暂存包 | desktop-go/internal/sidecar、scripts/stage.mjs、smoke.mjs | `node desktop-go/scripts/stage.mjs --ui legacy`<br>`node desktop-go/scripts/smoke.mjs --suite lifecycle`<br>验证 11 个端口边界、blocked 全码、无行、错 PID、超时、EOF、硬退出和二次启动 | 管道堵塞、误接管，退回原型，禁发布 | 4–6 |
| 5 样板与并存 | frontend/ 工具链、app、api、ui、theme、locales、overview、tests；暂存脚本和 CDP 适配 | `npm --prefix frontend ci`<br>`npm --prefix frontend run check`<br>`node desktop-go/scripts/stage.mjs --ui dual`<br>`npm --prefix frontend run verify:pages -- overview`<br>双入口、相对资源和四组截图通过 | 深链或样式失败，默认旧根，关闭新入口 | 6–8 |
| 6 用量、基准、价格 | frontend/src/features/{usage,benchmark,pricing}、api、图表与 tests | `npm --prefix frontend run verify:pages -- usage benchmark pricing`<br>对照金额、来源、分组、导入和竞态 | 口径差异按页切回旧入口 | 5–7 |
| 7 探针和监控 | features/{probes,monitor}、providers 接口、登录与分组组件 | `npm --prefix frontend run verify:pages -- probes monitor`<br>覆盖批量失败、授权取消、草稿与重复提交 | 外部登录不兼容时保留旧站点入口 | 6–9 |
| 8 决策与网关 | features/{decision,gateway}、settings、路由与确认组件 | `npm --prefix frontend run verify:pages -- decision gateway`<br>`bash .test/verify-all.sh`<br>排序持久化、切换计价、密钥操作和代理回归通过 | 写入结果不符立即关闭新版写入口，重新读取服务端状态 | 5–7 |
| 9 免费服务与全路由 | features/free、别名、跨页测试、.test/ 下三项旧模块依赖 | `npm --prefix frontend run verify:pages -- free`<br>`npm --prefix frontend run verify:all`<br>双子页、授权、额度及九页全量回归通过 | 旧断言缺失或授权异常，保留双入口 | 5–8 |
| 10 切主与手动发布 | desktop-go/build/windows、scripts、frontend 构建、README、docs/desktop-release.md | `node desktop-go/scripts/stage.mjs --ui new`<br>`node desktop-go/scripts/release.mjs --candidate`<br>`node desktop-go/scripts/smoke.mjs --suite installer`<br>在干净 VM 验签、覆盖升级、取消、重启与回退 | WebView2、签名或升级异常，暂停分发，恢复同版旧 UI 包 | 6–9 |
| 11 观察后退役 | web/、desktop/、.test/、CI、分发说明 | `npm --prefix frontend run build:source`<br>`npm --prefix frontend run verify:all`<br>`bash .test/verify-all.sh`<br>干净检出与运行 zip 均通过，无旧模块导入 | 依赖未解则延后退役，必要时回退独立 PR | 3–4 |
| 12 可选自动更新 | desktop-go/internal/update、独立安装引导器、发布清单与测试 | `go -C desktop-go test ./internal/update/...`<br>`node desktop-go/scripts/smoke.mjs --suite update`<br>拒绝错签、降级、错架构，断网、占用和中断均可恢复 | 停用自动通道，恢复手动下载 | 6–10 |

阶段 3–11 共 44–64 人日，其中切主前含阶段 10 为 41–60 人日。单人顺序估算，观察周期另计。阶段 3、4、8、10、12 建议高强度审查系统边界和写操作，其余按样板逐页常规审查。

拟建 `check` 串行跑类型、lint、单测、构建。`verify:pages` 先执行 check，在独立临时根组装当前页面，启动 fixture 和浏览器，运行所选页面 Playwright、双语和截图检查，失败返回非零。`verify:all` 覆盖全部页面、双入口迁移期兼容及下列 CDP 验收。独立环境先执行 frontend ci，安装锁定的 Playwright 浏览器或配置可用 Chrome。smoke 自建隔离环境，安装相关套件在一次性 Windows VM 中运行。签名候选构建仅在受控发布环境执行，缺签即失败。

已有 CDP 命令可在隔离应用和 Chrome 已启动后单独复核，按 SHOT_LANG=zh/en、SHOT_THEME=light/dark 分四次运行截图命令，SHOT_OUT 按组合分目录。

```powershell
node .test/check-lang.mjs
node .test/check-i18n-leaks.mjs
npm run shots
```

## 签名、安装与升级

**首版手动整包升级**。固定 Node 24 x64 具体补丁和官方分发校验值，保留原始 Node 签名和许可证。受控 Windows 构建在独立版本目录组装 Go exe、runtime、app 和资源清单。校验全部文件摘要，先对自有可执行文件签 Authenticode，再生成当前用户 NSIS 安装包并签名，使用 SHA-256 与可信时间戳。核对发布者、证书链、微软运行时和最终哈希，密钥放受控签名服务。干净 VM 用 §Get-AuthenticodeSignature§ 检查 Valid，验证 SmartScreen、Defender、普通用户安装和卸载。新证书信誉及误报处理时间需验证，保留可复现构建信息以便供应商复核。

安装器提示退出，向同用户壳发出有界停机请求，等待自有 daemon 释放后再切换完整版本目录。外部进程仍占用时中止并提示。首次启动以 ready、health、面板资源加载成功为回执。中断保留上一套可启动文件，失败优先回同 daemon 版本的旧 UI。遇数据格式升级，仅允许已确认可读的版本恢复。安装、卸载与回滚均须保留用户数据、备份和密钥。以合成数据测升级前后读写、坏库保护和卸载后重装。

**可选自动更新**。Wails v3 的 app.Updater 有 GitHub provider、签名校验和 Windows 二进制替换助手。先验证其清单协议与 NSIS 载荷兼容性。Go 侧仍需编排版本与通道策略、最小可升级版本、签名清单与内置公钥、架构和整包哈希、限时下载、取消重试、安装前 Authenticode 复验、用户确认、停机、独立引导器、重启回执和中断恢复。拒绝降级及不完整包。单 exe 替换会遗留旧 Node 与面板，禁止用于多文件版本切换。可借鉴旧 make-release-manifest.mjs 的字段，签名格式与密钥轮换须另测。[Wails updater](https://github.com/wailsapp/wails/tree/v3.2.0/v3/pkg/updater)

实施时核对远程最新 release/x.y.z，从该分支建 feat 分支并提 PR。没有开发版本分支时按负责人已确认的适用版本从 main 建立。按 AGENTS 扫描差异，发现真实 Key、数据、账号、用量或临时产物即停止提交并报告。正式发布由负责人同步 package.json、官网中英页面和桌面元数据，PR 经至少一人批准合入 main，打新标签，上传源码 zip、预构建运行包、签名安装器和校验清单。

## 主要风险与明确不建议做的事

| 风险信号 | 处置 |
|---|---|
| 关闭窗口后托盘消失、旧端口仍可打开、壳崩溃留下 Node | 阶段 3–4 阻断，先修进程和导航，禁止放宽到任意 localhost。 |
| 双实例争用数据、坏库或备份密钥不匹配 | 停在本地错误页。禁止抢锁、按进程名结束 Node、自动建库、覆盖恢复或把数据目录放进安装包。 |
| 组件库首屏变慢、图表包过大 | 样板页记录冷启动到可操作时间、首屏传输量和空闲内存，固定同机数据进行比较。预算需验证，超出时先检查重复依赖和懒加载。 |
| agent 迁移遗漏、翻译漂移、截图误绿 | 一页一份行为清单，关键断言模拟失败，审查差异。禁止用隐藏占位 DOM、跳过原测试或批量接受截图替代验证。 |
| 分发路径过多、长期背负双前端 | 首发聚焦 Windows x64 与手动整包，暂缓跨平台、双壳长期维护、差分更新、网关重写和自建通用组件库。 |

## 需要拍板的问题

1. **Git 裸克隆还要直接打开新版面板吗？** 推荐接受首次构建，Git 只跟踪源码和锁文件，发布另附零构建运行 zip。
2. **首发平台和运行时覆盖到哪里？** 推荐 Windows 10/11 x64、Evergreen，线上小包和离线完整包各一份，其他架构后续按需求排期。
3. **遇到已有 CLI 或 DSH 占锁时是否允许桌面附着？** 推荐首版只提示已有实例并允许重试，退出权限限本次自启进程。
4. **旧入口保留多久？** 推荐九页通过后切主，保留同版本回退包并观察一个完整发布周期，再独立退役旧前端与 Tauri。
5. **签名与更新投入如何安排？** 推荐首发落实稳定发布者证书和手动签名整包升级，完成一次真实跨版本升级演练后再批准自动更新。
