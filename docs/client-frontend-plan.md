# ManageAPI 桌面客户端与前端改版规划

## 结论摘要

**Windows x64 首发，选 Tauri 2 做窗口和托盘，随包带官方 Node，复用现有 daemon 和原生 Web 面板。** 用户从开始菜单打开面板，关窗收至托盘，网关继续服务。托盘提供“退出并停止网关”。浏览器和桌面共用一份 web/，源码用户继续用 `node daemon/index.js`，根包零第三方依赖、前端零构建。Rust 工具链只用于制作桌面版。

先让离线测试能在空白机器上重复运行，再修九页共用的可读性、窄屏和键盘交互，用现有面板跑通桌面分发。**首个签名安装版（阶段 0–4）预计 20–31 人日**，随后按用量与概览、比价与探针、复杂交互页分批改版，累计 **34–52 人日**。签名证书办理时间另计。首版手动升级，自动更新另需 4–7 人日。以上按单人开发、自测估算，需验证。

**Rust 先限于桌面壳。** 网关继续由单个 Node 进程持锁和写盘。先测 WebView2 拖拽、剪贴板、启动和退出；若目标机器无法稳定支持关键操作，再以同一组场景验证 Electron。网关数据面重写须有可复现的性能瓶颈和语义对照结果。

## 现状评估

基线为当前工作树 `main`，HEAD `7140052`，包版本 0.6.4。行数按源文件物理行统计，含注释和空行。

| 位置 | 核对结果 | 对方案的影响 |
| --- | --- | --- |
| [README](../README.md)、[package.json](../package.json) | 本地跨站比价、质量探测、统一网关，还有免费池、监控和用量。ESM，Node ≥20，bin 指向 daemon/index.js，files 列出 core、daemon、web。start 直接运行，dev 加 --open | 桌面包带上根 package.json 确立 ESM 语义，启动同一入口，省去 --open |
| [daemon/index.js](../daemon/index.js)、[instance-lock.js](../daemon/instance-lock.js) | 建目录后用硬链接抢占 daemon.lock，记录 PID、端口、启动时间，再启动备份、对齐币种、补网关 Key、监听、回写实际端口、启动后台任务 | 按数据目录互斥。启动可能写库，不能当作只读探测。锁里早期端口可能只是首选值 |
| [daemon/server.js](../daemon/server.js) | 7,226 行。同一服务分派 /api/、/v1/、/v1beta/、/free/。serveStatic 按 import.meta.url 定位 ../web 并限制目录，静态资源 no-cache，管理 JSON no-store。回环监听、检查 Host，管理方法除 GET、DELETE 外要求 JSON，HEAD 按 GET 处理 | 保留相对请求、MIME 和同源边界。/api/health 仅含 ok、at，能证明可达，无法证明实例归属 |
| [core/](../core/) 与 [daemon/](../daemon/) | 63 个 JS 共 23,021 行，另有 6 个 JS 共 8,327 行，合计 31,348 行。router.selectCandidates、score.scoreOffers/isRoutable、pricing.offerCost、probe.probeModel 分管选站、证据、计价和探测。protocols/、http.js、wire.js、usage.js、response-store.js 处理协议、代理、计量与会话 | UI 消费服务端结果。已有 browser/、platforms/、notify/ 和 daemon/scheduler.js，复用现成登录、续期和调度 |
| [web/](../web/) | index.html 1,504 行，app.js 10,703 行，style.css 2,835 行，i18n.js 2,607 行，free-platform.js 504 行，free-relay.js 379 行。浏览器直接加载模块，app.js 有 170 处 style= 文本 | 可按现有免费页模块提取纯展示逻辑。先归并重复样式，保留数据驱动的动态宽度与进度 |
| [重构清单](refactor-plan.md) | 强调独立变更和回退，存储结构、HTTP 契约、阈值和转发算法各自独立评审。旧文中的 server.js 2,919 行、app.js 5,748 行已经过时。当前仍存在 pricing → fx、inventory.js、免费页兜底副本，静态服务未提供 /kernel/ | 旧计划四项工作独立安排。此次只提取确实要改版的页面，搬移与行为修改分别验收 |

### 需要保留的面板行为

- **路由与刷新。** [app.js](../web/app.js#L894) 用 TABS、RENDERERS 和 setTab 管九页。旧 #providers 转 #monitor，免费页支持 #free/relay 和 #free/platform，#help 可独立打开。首次全量读取，15 秒轮询只重绘当前页，其他页标脏。比价和决策拉完整状态，其他页 light=1 只裁 decisions，需要合并旧状态。输入、拖动、保存排序和后台隐藏期间避开自动刷新。保留请求合并、焦点及滚动恢复、概览监控 60 秒缓存和手动刷新联动。
- **数据口径。** [buildState](../daemon/server.js#L701) 中网页用路由级 ignoredModels，DSH 的 panel=1 用 panelIgnoredModels。概览 `usageRanges` 包括 DSH 直连，用量页默认仅网关。用量页 tokenTotal 取输入加输出，概览主数还加缓存读，缓存副文案又计入缓存写。月限额还兼容历史行。应标出数据来源与分项，统一总数的产品定义需验证，避免借改版更改计费规则。[用量聚合](../core/usage.js) · [旧记录测试](../.test/check-gateway-fixes.mjs#L385)
- **排序与费用。** 决策页切换 costBasis 会 PATCH 设置并改变选站。保留 decision.slot、basis、chosenOfferId、manualOrder 和旧数据兜底。免费中转站优先使用服务端 gate、daysLeft。免费池耗尽默认 402，显式允许时才可能转付费。平台积分的 cycleRemaining 为 0 时必须展示 0。[免费页](../web/free-relay.js#L265) · [额度测试](../.test/check-free-quota-view.mjs)
- **视觉基线。** 核对 docs 的 20 张 PNG 和 site/assets 的 20 张 WebP，均为 1440×900。概览并排指标下方是趋势和榜单，比价、决策按模型铺宽表，探针按站分组。延用中性灰底、青绿色主色、细分隔和系统字体。现有截图缺窄屏证据。CSS 在 ≤1100px 隐藏网关徽标，到 ≤820px 才在更多菜单内恢复，821–1100px 的状态入口优先修复。[概览](screenshot-overview.png) · [比价](screenshot-pricing.png) · [英文暗色决策](../site/assets/shot-decision-en-dark.webp) · [探针](../site/assets/shot-probes-light.webp) · [样式](../web/style.css#L615)

### 验收基线与缺口

[run-offline.mjs](../.test/run-offline.mjs) 扫描 70 个 check 和 13 个 run 脚本，去掉自身，按当前排除表计算为 **71 个执行、13 个报告跳过**，后者含两个不匹配命名规则的工具。每项 120 秒，串行，失败后汇总。分配端口段为 4500–4599 和 5200–5299，存量脚本也用 4399、4400、5104 等固定端口。离线、端到端、CDP 应分时跑。[测试说明](testing.md) · [共享测试工具](../.test/lib/harness.mjs)

| 核对到的问题 | 验收处理 |
| --- | --- |
| [check-cost-basis](../.test/check-cost-basis.mjs#L16) 与 [check-offpeak-routing](../.test/check-offpeak-routing.mjs#L12) 写死开发者真实数据目录并复制整目录，绕过 runner 的数据隔离 | 阶段 0 换成确定性虚构供给、缓存样本与峰谷价，必须能证明排序发生变化。复用 [时段测试](../.test/check-decision-slot.mjs) 的指定时段样例，核对 peakFactor 断言值 1 与提示文字 2 的差异 |
| runner、harness 和若干子脚本直接递归删除临时目录。[backup.js](../core/backup.js) 的 .trash 是应用内部目录，还会清除过期批次 | 本机验收先处理测试清理路径，按 AGENTS.md 用指定回收站助手，不能处理就保留并报告。备份保留政策单独评审，安装和回滚不调用数据清理 |
| [verify-all.sh](../.test/verify-all.sh) 实际有五组，末尾 echo 汇总。e2e、gateway 均用 good/good/bogus；[mock-upstream](../.test/mock-upstream.mjs) 没有 bogus 模式 | e2e 改用 good/degraded/truncated，gateway 用 good/good/fail，commitgate 用 good/good/roleonly。补断言和汇总失败退出码。[run-gateway](../.test/run-gateway.mjs) 还会输出测试 Key，日志需脱敏 |
| [check-lang](../.test/check-lang.mjs) 默认 4319，往返差异主要打印；[漏翻检查](../.test/check-i18n-leaks.mjs) 和 [截图](../.test/capture-shots.mjs) 默认 4400，使用不同环境变量。截图默认写 docs | 显式对准同一虚构实例和独立 Chrome 配置。检查英文确实改变、两轮复原，消除空选择器带来的假通过。截图隔离到仓库外 |

本次规划在 Node v24.24.0 下核对了 daemon/index.js、daemon/server.js、web 四份 JS 和 run-offline.mjs 的语法。限定文件读取范围为仓库，运行 .test/ 下的 check-summary、check-free-quota-view、check-free-relay、check-spend-by-provider、check-score-verdict、check-probe-billing、check-price-normalize、check-cost-model、check-decision-mode、check-decision-slot、check-order-reason，11 项退出码均为 0。free-relay 主要打印案例，另核对了额度耗尽和排序输出。**全量离线、端到端、现场浏览器和安装包需验证**。

## 方案对比与推荐

### 客户端形态

| 选择 | 窗口、进程和分发 | 维护代价与结论 |
| --- | --- | --- |
| **Tauri 2 + Node sidecar** | Windows 借 WebView2 渲染，Rust 托盘和单实例，独立 Node 跑现有入口。NSIS 可做当前用户安装，后续可接签名更新插件 | 维护 Rust、MSVC 和 WebView2 兼容测试，复用 stdin 看护，减少自带浏览器维护。首选，实包体积与总内存需验证 |
| Electron | 自带 Chromium 和 Node。JS 主进程管 BrowserWindow、Tray、单实例。utilityProcess 可承载 Node，父子通信需适配消息端口，不能直接照搬 stdin EOF 看护 | 渲染版本稳定，JS 上手快，需跟进 Chromium 和 Node 补丁。关闭 Node 集成、启用隔离和沙箱。WebView2 阻断关键操作时备选 |
| Node + 托盘 | Node 核心无托盘，需要原生助手或依赖。--open 可自动开浏览器，Edge 应用模式还要处理浏览器安装、配置和窗口复用 | 改善启动成本低，但窗口归属、退出、签名和升级仍需自行处理。适合作为源码入口 |
| C# + WebView2 | WinForms/WPF 可管通知区、单实例、进程和安装，仍需 WebView2 与 Node | 适合明确只做 Windows 且熟悉 .NET 的维护者。跨平台需另写宿主。PWA 能保存面板入口，无法独立冷启动本机 daemon |

依据见 [Tauri 托盘](https://v2.tauri.app/learn/system-tray/)、[单实例插件](https://v2.tauri.app/plugin/single-instance/)、[Electron 子进程](https://www.electronjs.org/docs/latest/api/utility-process) 和 [Electron 安全配置](https://www.electronjs.org/docs/latest/tutorial/security)。

### 运行时与资源

| 方式 | 与现有代码的匹配度 | 选择 |
| --- | --- | --- |
| 官方 Node 可执行文件 + 原始 ESM 文件树 | 保留顶层 await、动态 import、相对静态目录、HTTP 流、子进程和 fs 行为。文件较多，需随包维护补丁 | **首选**。以受支持的 Node 24 LTS 补丁版为候选，发行时锁定版本、架构、哈希和许可证，需验证 |
| Node SEA | Node 24 文档中的注入主脚本用 CommonJS，需要外部 ESM 引导或合并脚本与资产映射，修改二进制后还要处理签名 | 单文件收益有限，Web 资源和安装器仍需管理。其他主版本能力需重新验证 |
| Bun build --compile | 生成独立二进制，同时更换 JS 运行时。需复验代理、SSE 背压和断连、硬链接锁、浏览器子进程、静态目录与数据兼容 | 仅在体积成为实测问题时独立实验。系统安装 Node 可供开发，普通用户免装 |

桌面工程建议独立放在 desktop/，含 Cargo.toml、Cargo.lock、tauri.conf.json、src/ 和打包清单。以 externalBin 引入按目标三元组命名的 Node，Windows x64 预置名可用 `node-x86_64-pc-windows-msvc.exe`。资源映射到同一 app/ 下的 package.json、daemon/、core/、web/，附发行许可证。Rust 解析安装后的绝对路径，以隐藏控制台方式直接启动，显式配置管道，持续消费 stdout/stderr。运行时独立于 PATH、当前工作目录和 npm。构建时校验官方 Node，安装后验证资源清单，避免继承会注入脚本的 Node 启动选项。实测中文、空格、只读安装路径和断网启动。

参考 [Tauri sidecar](https://v2.tauri.app/develop/sidecar/)、[资源映射](https://v2.tauri.app/develop/resources/)、[Node 24 SEA](https://nodejs.org/docs/latest-v24.x/api/single-executable-applications.html)、[Bun 编译](https://bun.com/docs/compiler/executables) 和 [Node 版本周期](https://nodejs.org/en/about/previous-releases)。

### 启动、归属与退出

| 事件 | 建议行为 | 必须可检查的结果 |
| --- | --- | --- |
| 双击或重复启动 | 首先注册 Tauri 单实例插件，首版每用户一个桌面窗口，第二次唤醒既有窗口。daemon 仍以目录锁裁决 | 连点 10 次只有一个主窗，目标目录只有一个持锁进程和一份调度 |
| 自启 daemon | Rust 传绝对入口、--parent-watch、明确首选端口，保留 stdin 写端。新增仅桌面启用的结构化就绪消息，含协议版本、PID、实际端口和状态码，独立前缀逐行限长解析。监听、锁回写和看护就绪后发出 | 交叉核对子进程句柄、PID、锁、监听端口归属，再访问 /api/health。超时先取 20 秒，需验证。显示“仍在启动、重试、查看诊断”，重试前确认上次自启进程退出 |
| CLI 或 DSH 已运行 | 锁冲突时等实际端口更新，核对锁前后一致、本用户进程、监听 PID、回环地址和健康响应。已知兼容实例显示归属，允许用户选择连接。归属或版本无法确认时提示回原宿主打开或从原宿主退出 | 附着时使用外部 daemon 自带面板。关窗、退出和升级均保留外部进程。旧版识别与进程归属核对方式需验证，不能确认时首版仅交付冲突提示 |
| 4319 已占用 | 沿用 EADDRINUSE 顺延，首选端口外至多再试 10 个。只打开确认过的实际 origin。托盘、网关页、双语帮助展示相同地址，提示外部工具修改 Base URL | 不访问占用原端口的陌生服务。连续 11 个端口被占时给出更换首选端口和重试入口。外部工具由用户决定何时更新 |
| 关窗、暂停 | 关窗收托盘，首次解释后台仍会探测与记账。托盘提供打开、复制地址和退出。网页暂停由 /api/gateway 管理，续期仍运行。托盘不可用时保留可恢复窗口 | 隐藏 60 秒仍能发请求。恢复后按刷新保护补拉。区分暂停、进程断开与正常运行，外部实例菜单写“退出面板” |
| 自有进程退出 | 主动退出前提示长流可能中断并允许取消。关闭 stdin 触发原 shutdown，等待 server.close、flushGatewayBuffers、flushResponseStore、子进程退出和锁释放。现有 5 秒后走兜底，壳建议等待 10 秒，超时报告异常 | 验证正常退出、启动中父进程崩溃、流中退出、磁盘失败和重启。需验证调度首次 timeout、在途 usage 写入与刷盘错误。退出码不足以证明数据完整，禁止按进程名结束 Node |
| 子进程崩溃或端口易主 | 销毁失效面板或回到壳内离线页，停止对旧源的轮询。瞬时故障只为自启进程退避重试一次，锁冲突和数据异常交由用户处理 | 无循环重启、重复写入和旧端口误连。休眠唤醒、注销、托盘重建需验证 |

面板直接加载 `http://127.0.0.1:<实际端口>/`。[网关页](../web/app.js#L6276) 依赖 location.origin，OpenAI 与 Responses 复制 /v1，Anthropic 和 Gemini 复制根地址，免费入口 /free/v1。[双语帮助](../web/index.html#L453) 有写死的 4319，改为显示实际地址或明确“默认端口”。限定主窗导航目标，面板不授予文件、进程或更新 IPC 权限。站点后台及授权外链经受控的 HTTP(S) 系统打开方式处理，同源 #help 在应用内打开。现有登录验证可能唤起独立 Chromium，WebView2 和 Chrome/Edge 配置各自隔离。[Tauri 权限](https://v2.tauri.app/security/capabilities/) · [浏览器依赖](../core/browser/chrome-cdp.js)

**原型优先验证 Windows 拖拽。** Tauri 默认接管 WebView2 拖放，主窗应设 `dragDropEnabled=false`。分别测试 .prov-pri 的跨页排序、.dec-grip 的模型内排序和失败回退。另测 Clipboard API、外链、登录后回到面板、125%/150% DPI。浏览器、WebView2 与不同端口的 localStorage 相互隔离，首版语言和主题按各自偏好初始化。[窗口配置](https://v2.tauri.app/reference/config/#dragdropenabled) · [拖拽实现](../web/app.js#L9827)

### 数据保护与分发

1. **数据定位。** 由 [store.js](../core/store.js) 解释 MANAGE_API_HOME，默认 ~/.manage-api，备份默认在同级 manage-api-backups。尊重 MANAGE_API_BACKUP_DIR 和 MANAGE_API_BACKUP_KEEP，启动和每 24 小时备份，默认留 30 份。双击启动时核对自定义路径与 CLI 一致。Rust 只处理路径、锁元数据、安装资源和进程状态。业务文件由 Node 使用原串行写链和同目录原子替换，DB_VERSION 保持 3。
2. **敏感数据。** 上游凭据用 AES-256-GCM，master.key 按需生成，Windows chmod 0600 不能替代 ACL。网关 Key 存在 `settings.gateway.keys`，管理状态含完整值，responses.json 可含明文对话。数据、备份和浏览器配置均按当前用户限制访问，保留必要系统权限，ACL 继承需验证。日志只记版本、阶段、错误码、端口、耗时，禁止记录请求体、查询参数、状态快照、密钥和对话。[网关凭据](../core/inventory.js#L921) · [管理视图](../daemon/server.js#L588) · [会话文件](../core/response-store.js)
3. **首次运行与恢复。** readDb 遇文件缺失返回空库对象，ensureGatewayKeys 会写库。桌面模式在拿锁后、首次业务写入和备份轮转前由 Node 区分新安装和历史库异常。发现已有数据迹象或备份而主库缺失、异常为空、解析失败，或已有密文却缺密钥时，暂停初始化，先核对备份、另存现场，优先在独立目录验证最近可用同批 db.json、master.key 和旁路文件，再按恢复流程处理。无密文的新库可能尚无 master.key。高版本数据拒写。备份清单覆盖六个文件，browser-profiles/、cache-samples/ 等原目录同样保留。升级、卸载与回退只触及安装资源。[备份实现](../core/backup.js) · [版本保护](../.test/check-storage-guard.mjs)
4. **签名安装。** 当前用户 NSIS 配 Evergreen WebView2，缺失时引导安装，断网缺组件提供离线安装说明。保留官方 Node 签名，壳和安装程序用 Authenticode 与可信时间戳，核对发布者及哈希。干净机测试普通用户、Defender、SmartScreen 和运行时隔离。签名后仍可能有信誉提示，误报走厂商复核并暂停该包分发。证书来源、费用和目标 Windows 版本需验证。[安装器](https://v2.tauri.app/distribute/windows-installer/) · [Windows 签名](https://v2.tauri.app/distribute/sign/windows/) · [WebView2 分发](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)
5. **升级。** 首版手动下载签名整包，保留上一兼容包。后续由 Rust 用 Tauri updater 经 HTTPS 获取清单，内置更新公钥验签，更新私钥与 Windows 证书分开保管。用户同意后先验包、确认可恢复备份、等待自有 daemon 退出，再调用安装步骤，Windows 此时会自动退出壳。安装后核对版本、健康及数据可读性。失败回装前核对数据兼容。断网或签名异常时继续使用已装版。[更新插件](https://v2.tauri.app/plugin/updater/)

## Rust 边界

| 时点 | Rust 负责 | JS 负责 |
| --- | --- | --- |
| 原型 | 窗口、单实例、托盘、进程句柄与管道、导航限制、启动故障页 | daemon、所有 web/、网关、调度、存储 |
| 分发版 | 安装资源定位、依赖检测、脱敏诊断、可选签名更新 | 同步、代理、浏览器验证、探针、定价、路由、记账、备份和会话 |
| 达到性能门槛后 | 独立验证流式转发热点，先用合成事件离线对照 | 保留唯一选站和记账权，Node 管理凭据和文件。若需跨进程传敏感材料，单独评审边界 |

[转发路径](../daemon/server.js#L6233) 暂存 role、心跳和空内容帧，正常等正文、推理或工具调用才提交，还有 64 KiB 暂存上限和非标准流兜底。提交前可换站，提交后走协议内错误。还需区分客户端取消、已完成后断开、上游断流，兼顾背压、免费回落、月限额和 Responses 续接。当前没有剖析证据说明重写这段会改善用户等待时间。

**重写立项门槛**（建议值，需验证）

1. 固定机器、运行时、电源模式和 mock 的分片、首帧延迟及请求大小。对比直连与网关，1、8、32 并发，流式和非流式各预热 1 分钟、采样 5 分钟、重复 3 轮。统计本地增量延迟 p50/p95/p99、CPU、事件循环延迟、RSS 和错误率，单列 15 秒轮询和监控的影响。
2. 仅在实际目标负载可复现，且三轮均出现额外首字 p95 超 20ms 或单核持续超 80% 并伴随排队，剖析又显示转发占 CPU 至少 40% 时启动原型。先消除重复 JSON 处理与写入阻塞。若时间花在上游、磁盘或 WebView，优化对应部分。
3. 原型须使目标瓶颈下降至少 30%，四方言、流式提交、取消、重试、错误事件、用量与选站对照零语义差异，内存和其他延迟无明显劣化。只用合成流重放，避免重复真实发单。未达标即回 JS。压测驱动立项时另建，现有回归套件只验行为。

另案估算为基准与定位 3–5 人日、单路径原型 8–12、四方言和流控迁移 25–40、记账衔接、差异回放与回退 15–25，共 **51–82 人日**。仅估转发数据面，双实现长期维护和跨平台适配另计。

## 前端方案

### 推荐 A，按改版范围提取原生模块

| 方案 | 开发和交付 | i18n、暗色及测试 | 迁移与回退 |
| --- | --- | --- | --- |
| **A 原生 ESM + CSS 设计规范** | 保留改完刷新、零构建、无第三方运行依赖 | 复用中文词典、DOM 翻译、data-theme、hash、选择器和 Node 纯渲染测试 | 约 17–25 人日，含全局样式和九页改版。每页先提取再改样式，可逐页回退 |
| B Vite + Preact | Preact 适合小范围试点。Vue、Svelte、Solid 也能表达响应式状态，均需管理构建链、锁文件和静态产物 | 框架重绘与 translateDom 可能争用节点。组件需显式 t()，暗色变量沿用，重测截图、焦点、拖排和 DOM 选择器 | 估 35–60 人日。先单挂载点，保留旧 renderer。失败撤销该页入口。提交 dist 会增加源码与产物同步成本 |
| C 原生 Web Components | 自定义元素可零构建，Light DOM 适合隔离少量控件 | Shadow DOM 会阻断现有文本遍历、样式、事件委托和 CDP 查询。Light DOM 仍要管理重连与卸载 | 估 22–35 人日。先试单控件，回退为 HTML 模板，暂不推广全站 |

均按同一页面范围估算，需验证。若以后多页反复出现草稿丢失、局部渲染与手工状态同步难以维护，再拿用量页对比 B 的维护工时和交互延迟。

### 文件落点与接口约定

- [index.html](../web/index.html) 保留导航、视图容器、对话框和中英帮助。[app.js](../web/app.js) 管唯一 state、api、路由、轮询、缓存和动作分发。保留 error.status、error.data、needConfirm、超时和取消语义。切换区间只应用最后一次选择的结果。
- 先搬 renderUsage 的纯模板至拟新增 web/views/usage.js，随后按改版情况提取 overview.js、pricing.js、probes.js。仿照 [free-platform.js](../web/free-platform.js) 传页面数据、筛选值、格式化函数、esc 和 t，返回标记，事件由 app.js 委托。原有模块路径和导出供测试继续使用。出现复用后再提 web/ui/charts.js 或 format.js。同源相对 import，浏览器只加载 web 资源。
- [i18n.js](../web/i18n.js) 保留中文整串词典、变量模式和 WeakMap 复位。新增动态文案用 t()，静态节点用 data-i18n 系列，重绘后局部 translateDom，切回中文先恢复原文。初始化和切换都设置 html.lang 及 data-lang。覆盖双语帮助块、title、placeholder 和 aria-label。用户输入与站点内容转义并独立于翻译文案。
- 保留 manageapi.lang、manageapi.theme、manageapi.sidebarCollapsed、manageapi.autorefresh。主题优先级依次为 URL 参数、已保存选择、系统偏好。存储不可用时回到内存默认值，覆盖当前直接读取 localStorage 的初始化路径。托盘与故障页提供中英文，先随系统语言，需验证。

### 设计规范

| 项目 | 取值与行为 |
| --- | --- |
| 颜色 | 沿用 --bg、--surface、--text、--muted、--accent。浅色依次 #fafafa、#fff、#14161a、#616a76、#0f766e，暗色 #0b0d10、#111418、#e8edf3、#98a4b3、#34d399。主按钮前景 #fff / #06231b。成功、警告、错误和信息均配图标与文字 |
| 可读性 | 当前用量柱和开关焦点用 --accent-mid，浅色 #99f6e4 对白底约 1.26∶1。改用 --accent 的实色边界或焦点环，浅色对白底约 5.47∶1。普通文本至少 4.5∶1，大字、关键图形边界和焦点至少 3∶1。暗色透明叠层按合成色复测 |
| 尺度 | 系统中文字体，等宽数字 tabular-nums，金额和 token 右对齐。说明 12、密表 13、正文 14、区块标题 16、页标题与指标 22px。行高 1.5。间距 4/8/12/16/24/32px，控件圆角 8、卡片 12px，普通行 44、密表 36px，触屏主要操作至少 44×44px |
| 外壳 | >1100px 用 216px 侧栏，可收至 64px；821–1100px 优先紧凑侧栏，保留网关状态、刷新和更多；≤820px 保留横滑导航并滚到选中项，内容单列；≤560px 操作换行，对话框近全屏，底部保留确认区。窄屏覆盖侧栏折叠样式，回桌面恢复偏好 |
| 组件 | 复用 button、.badge、.card、.table-wrap、.seg、.modal 和 toast。一个操作区一个主动作，忙碌态保宽、防重复提交。表头标单位和 scope，排序列标 aria-sort，长模型名可复制全文，只有表格容器横滚。窄屏固定列不能挡住编辑按钮 |
| 键盘 | 通用 :focus-visible 2px 实线、偏移 2px。选中页标 aria-current，折叠按钮标 aria-expanded。复用已有 modalStack、Tab 循环与焦点恢复，Esc 从目前遍历关闭改为只退最上层。拖排提供上移、下移和置顶。减少动效偏好覆盖过渡，读屏只播报操作结果与状态变化 |
| 状态 | 无站点给“添加站点”，无用量给“配置网关”，筛空给“清除筛选”。首次加载保留布局，超过约 300ms 显示占位和 aria-busy。刷新失败保留最后成功数据、时间与重试。初次断连可重连，桌面可从托盘重启自有服务。错误显示脱敏原因，写入失败保留草稿，禁止自动重放写请求 |

### 页面与图表

| 页面 | 首屏与交互 | 可检查结果 |
| --- | --- | --- |
| 概览、用量 | 顶部网关状态、待处理告警、余额和真实花费，再放趋势与榜单。复用 monitorChartSvg 的余额折线和按站账单柱，颜色按 providerId 固定。用量保留 7/30/90 天日柱，样式与 SVG 分开。每图提供数据表、键盘和触屏详情 | 真实花费取 spendSeries，同日与账单卡相符。未采集、零值和缺 usage 分开显示。用量标“仅网关”，概览标明直连范围。90 天图用方向键移动日期，避免连续 Tab 90 次 |
| 比价、基准价 | 每模型显示最优可比报价、次选差额与单位。相同模型、币种、时段和计费口径用从零起的横条配精确价。峰谷、实测、来源见表头或详情。基准价保留来源、缺项、编辑和保存反馈 | 归一后才比较 /1K 与 /M，按次单列。未定价显示“待补价”，零价明确归免费池。换展示币种后选中候选一致，编辑跨一次刷新仍可保存 |
| 探针、决策 | 探针以四列小图展示指纹通过、未截断、计费正常、缓存观测，前三项范围 0–100%，缓存标来源。附样本数、证据时间、TTFT 和展开详情。决策先给当前候选和原因，再展开排序键和人工调整 | 区分无证据、冷却、过期、可疑与健康，缓存未测显示缺值。探测前提示请求成本和最多 20 个目标。单行操作与整行展开互不误触。调序失败复原，峰谷切换保留手动顺序 |
| 站点、免费、网关 | 站点保留搜索、分页、分组价格和同步详情。免费平台优先本周期余额，中转站显示 gate 与剩余天数。网关先展示实际地址、状态、Key 尾号与复制，再列月限额和最近决策 | 授权取消可恢复，免费两栏和付费回落标识清楚。新建或轮换 Key 只在必要时展示，关闭提示后回掩码。日志区分完成后断开、主动取消和站方失败 |

## 分阶段计划

按 [AGENTS.md](../AGENTS.md) 从实施时最新远程 release 分支建 feat/ 或 fix/ 分支，缺 release 时先确认版本。每阶段独立交付，大阶段按页面或行为拆 PR，回退用对应反向 PR。发布按负责人确认、版本同步、审批合入 main、标签、源码 zip 和 GitHub Release 流程，桌面安装包作为附加资产。

命令默认从仓库根逐条执行。**阶段 0 完成隔离后，每阶段均需串行跑 `npm test` 和 `bash .test/verify-all.sh`**，Windows 使用带 GNU timeout 的 Git Bash。表中列出增量命令。新增文件的命令在对应阶段交付后可用。桌面打包在独立构建环境完成，数据、截图、缓存和产物放仓库外。

| 阶段与交付 | 改动范围 | 验收命令与通过条件 | 风险及回退 | 人日 |
| --- | --- | --- | --- | ---: |
| 0 可复现基线 | .test/check-cost-basis.mjs、check-offpeak-routing.mjs、run-offline.mjs、lib/harness.mjs、涉及清理的子脚本、verify-all.sh、run-e2e.mjs、run-gateway.mjs、check-lang.mjs、docs/testing.md | `node .test/check-decision-slot.mjs`<br>`node .test/check-cost-model.mjs`<br>隔离完成后跑两条全量命令。空白机器只允许回环网络即可过，保留原 71 项覆盖，五组全 0，注入故障能改变结果 | 防止假数据让断言空跑，供给必须换序。按测试文件回退，失去隔离时暂停受影响的执行路径 | 3–5 |
| 1 全站可读性和窄屏入口 | web/style.css、index.html、app.js 外观、菜单、初始失败页与焦点，i18n.js | `node --check web/app.js`<br>`node .test/check-lang.mjs`<br>`node .test/check-i18n-leaks.mjs`<br>按下方流程跑四组合。1024px 能控制网关，390px 无整页横滚，两轮语言往返一致 | 全局样式波及九页。新变量逐组件替换，按控件回退样式与文案 | 3–4 |
| 2 可托管 daemon | daemon/index.js、instance-lock.js，必要时 scheduler.js，新增 .test/check-desktop-lifecycle.mjs。就绪消息与异常库保护限定桌面模式 | `node .test/check-instance-backup.mjs`<br>`node .test/check-storage-guard.mjs`<br>`node .test/check-desktop-lifecycle.mjs`<br>覆盖锁竞争、端口顺延、坏库、已有备份、EOF、再启动、写入失败。普通 CLI、--open、DSH 看护仍可用 | 启动时序和退出竞态。停用新增模式，回退入口 PR，保留原锁与备份顺序 | 4–6 |
| 3 Windows 试用壳 | 新增 desktop/Cargo.toml、Cargo.lock、tauri.conf.json、src/main.rs、src/daemon.rs、src/tray.rs 与资源准备步骤，web/index.html 双语帮助地址 | `cargo test --locked --manifest-path desktop/Cargo.toml`<br>`cargo tauri dev --no-watch`（desktop/ 内）<br>通过下方桌面场景，免终端开窗，拖拽、复制、外链和托盘正常 | WebView2 兼容或误连。停用桌面入口，CLI 继续使用同一 web/，按实测决定是否验证 Electron | 5–8 |
| 4 签名安装与手动升级 | desktop/ 的打包清单、图标、签名配置引用，README.md、README.en.md、site/index.html、site/en.html 安装说明 | `cargo tauri build --bundles nsis`（desktop/ 内）<br>`Get-AuthenticodeSignature -LiteralPath $env:MAPI_INSTALLER`<br>签名 Valid 且发布者正确，干净机器未预装 Node 仍可运行。覆盖升级、回装与卸载后数据完整 | 证书、组件或文件占用问题。暂停分发问题包，回装上个兼容签名包或用源码版，保留发布标签与数据 | 5–8 |
| 5 用量与概览试点 | web/views/usage.js、overview.js、web/ui/charts.js、app.js、style.css、i18n.js，按需加 .test/check-usage-view.mjs | `node .test/check-summary.mjs`<br>`node .test/check-spend-by-provider.mjs`<br>`node .test/check-usage-source.mjs`<br>`npm run shots`<br>卡图同日同来源一致，7→90→30 快速切换不被旧结果覆盖，零值和缺值可区分 | 统计范围混用。先原样提取后改图，逐页恢复原 renderer | 4–6 |
| 6 比价和探针表格 | web/views/pricing.js、probes.js、app.js、style.css、i18n.js，基准价编辑沿用原入口 | `node .test/check-price-normalize.mjs`<br>`node .test/check-probe-billing.mjs`<br>`node .test/check-score-verdict.mjs`<br>`npm run shots`<br>单位、峰谷、样本和折叠明细匹配响应。草稿、焦点和滚动跨轮询保留 | 排名漂移或草稿丢失。按表格回退，复用原编辑处理器与数据口径 | 4–6 |
| 7 复杂交互与发布素材 | web/app.js 的 monitor、decision、gateway、benchmark 区，web/free-*.js、index.html、style.css、i18n.js。验收后单独更新 docs/screenshot-*.png、site/assets/shot-*.webp | `node .test/check-order-reason.mjs`<br>`node .test/check-free-quota-view.mjs`<br>`node .test/check-panel-ignored.mjs`<br>`node .test/check-i18n-leaks.mjs`<br>重跑四组合与桌面场景，覆盖调序保存失败、分组、免费两栏、复制与轮换 | 多页联动或素材误含数据。页面与素材独立回退，截图仅用虚构样本 | 6–9 |
| 8 可选签名更新 | desktop/src/update.rs、tauri.conf.json、发布清单与签名流程，新增 desktop/tests/updater.rs | `cargo test --locked --manifest-path desktop/Cargo.toml --test updater`<br>`cargo tauri build --bundles nsis`（desktop/ 内）<br>覆盖有效升级、坏签名、断网、降级、取消、长流和安装失败 | 安装时提前关壳。停发更新清单，恢复签名整包手动升级 | 4–7 |

### 思考强度建议

使用 agent 实施时，按阶段设置思考强度：

| 阶段 | 思考强度 | 原因 |
| --- | --- | --- |
| 0 测试基线隔离 | high | 改测试工具链，容易出现假通过 |
| 1 全站样式 / 可访问性 / 窄屏 | medium，自查时 high | 机械替换为主，共享样式影响九页 |
| 2 daemon 生命周期、锁、端口 | high 或 xhigh | 并发、退出竞态与数据保护，风险最高 |
| 3 Windows 试用壳 | high | 新语言新工程，进程守护和就绪协议易出错 |
| 4 签名安装 | medium | 流程与配置为主，按清单执行 |
| 5–7 前端分页改版 | medium，涉及状态、轮询、i18n 时 high | 以抽取和样式为主，逐页验收 |
| 8 可选签名更新 | high | 验签、回滚与升级时序 |
| 独立评审 agent | high | 需要主动找漏洞 |

默认 high；纯搬运、纯样式用 medium；阶段 2、3 及卡住的缺陷用 xhigh；max 仅在反复修不好时临时使用。

### 验收命令的环境与判据

**离线和端到端。** 阶段 0 先处理两处真实库复制、runner、harness 与子脚本的临时清理。使用仓库外新目录，隔离数据、备份、浏览器配置。本机清理按全局规则使用 `D:\AgentData\ops\Send-ToRecycleBin.ps1`，受保护项目只报告。预检固定端口，遇占用中止该组并报告，防止写到已有服务。新 Node 测试复用 harness，原生测试放在 desktop/，避免 npm test 依赖 Rust 或 Chrome。

```sh
npm test
bash .test/verify-all.sh
```

判据为零失败、零超时。新增测试计入总数，禁止扩大排除表掩盖失败。核对 `SUMMARY currency:0 responses:0 e2e:0 gateway:0 commitgate:0`，且正常、掉包、截断均有对应记录，503 确有换站，roleonly 先失败、尝试至少两次、下游有内容和 [DONE]。另关注 check-protocols、check-responses、check-client-abort、check-gateway-fixes、check-backup-trash。单独执行 npm run test:e2e 需预先启动 4399 和三个 mock，不能替代编排。

**浏览器验收。** 在独立 PowerShell 会话、仓库根执行，使用带全局 WebSocket 的 Node 24 和 Chrome。先结束其他测试，确认 4400、9222 空闲。用无真实账号、禁止外部网络的测试环境。以下预设 Chrome 标准路径，其他位置换成实际路径。截图和数据写入仓库外的新目录。展示探针约 6 小时过期，过期后另起新目录。

```powershell
$qa = Join-Path ([IO.Path]::GetTempPath()) ('mapi-ui-' + [guid]::NewGuid().ToString('N'))
New-Item -ItemType Directory -Path $qa -ErrorAction Stop
$env:MANAGE_API_HOME = Join-Path $qa 'data'
$env:MANAGE_API_BACKUP_DIR = Join-Path $qa 'backups'
$env:MANAGE_API_BROWSER_HOME = Join-Path $qa 'browser'
$env:SHOT_APP = 'http://127.0.0.1:4400'
$env:I18N_APP = $env:SHOT_APP
$env:SHOT_CDP = 'http://127.0.0.1:9222'
$env:I18N_CDP = $env:SHOT_CDP
$chrome = Join-Path $env:ProgramFiles 'Google\Chrome\Application\chrome.exe'
npm run seed:showcase
if ($LASTEXITCODE -ne 0) { throw '展示数据准备失败' }
$app = Start-Process node -ArgumentList 'daemon/index.js --port 4400' -WindowStyle Hidden -PassThru
```

等待启动，确认监听归属和健康响应后再开专用浏览器。check-lang 在目标 origin 设置中文，首个页面应先完成导航。

```powershell
if ((Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 4400 -State Listen -ErrorAction Stop).OwningProcess -ne $app.Id) { throw '实例不匹配' }
if ((Invoke-RestMethod "$env:SHOT_APP/api/health").ok -ne $true) { throw '实例未就绪' }
$cdp = Start-Process -FilePath $chrome -WindowStyle Hidden -PassThru -ArgumentList ('--headless=new --remote-debugging-port=9222 --user-data-dir="' + $qa + '\chrome" ' + $env:SHOT_APP)
```

确认调试端口归属与页面地址，逐条执行检查。仅在以上环境内运行表中的 `npm run shots`，且每次使用新建的 SHOT_OUT。

```powershell
if ((Get-NetTCPConnection -LocalAddress 127.0.0.1 -LocalPort 9222 -State Listen -ErrorAction Stop).OwningProcess -ne $cdp.Id) { throw '浏览器不匹配' }
(Invoke-RestMethod "$env:SHOT_CDP/json/list").url
node .test/check-lang.mjs
node .test/check-i18n-leaks.mjs
foreach ($lang in 'zh','en') {
  foreach ($theme in 'light','dark') {
    $env:SHOT_LANG = $lang
    $env:SHOT_THEME = $theme
    $env:SHOT_OUT = Join-Path $qa "$lang-$theme"
    New-Item -ItemType Directory -Path $env:SHOT_OUT -ErrorAction Stop
    npm run shots
    if ($LASTEXITCODE -ne 0) { throw "截图失败 $lang-$theme" }
    (Get-ChildItem -LiteralPath $env:SHOT_OUT -Filter '*.png').Count
  }
}
```

每组现有 12 个页面视角及分组、帮助、语言、暗色共 16 张，最后一张专测暗色。核对中英文切换无残留、漏翻为 0。保留 .content、.sites-head、#lang-btn、#theme-btn、data-act=prov-panel 和 data-panel=groups 等脚本定位点。对照同一虚构样本，允许时钟和相对时间差异。脚本固定 1440×900，另在带界面的专用浏览器或 WebView2 补测 1280、1024、820、390、320px 和 200% 缩放。检查长英文、窄表、焦点、菜单和弹窗。官网 WebP 按 [site/README](../site/README.md) 质量 82、单张目标 100KB 内。结束后由隔离测试环境关闭本轮专用进程，确认端口释放，临时数据按本机规则处理。

**桌面验收。** 构建机预装 Rust stable MSVC、Windows 构建工具、Tauri CLI 2，准备匹配三元组的官方 Node 和资源，锁定工具与依赖版本。进入 desktop/ 后执行表中 cargo tauri 命令，开发与打包前置步骤均核验资源，开发模式使用打包版同样的动态回环地址。将 MAPI_INSTALLER 设为待测安装器绝对路径。开发机先用 `cargo tauri info` 核对环境，签名包在干净 Windows 测试机用合成数据复测。

| 场景 | 放行判据 |
| --- | --- |
| 冷启动、重复启动、缺 WebView2 | 无系统 Node、无终端闪窗、开始菜单直达概览。组件齐全时断网可开。缺组件时可见安装指引。记录 10 次冷启动至可操作耗时、安装包大小、壳与所有子进程的空闲工作集，建议首开 p95 ≤5 秒，目标机需验证 |
| 端口、CLI、DSH | 隔离环境占用 4319，核对实际端口、锁、帮助、复制地址；再测连续占满、持锁 CLI、DSH 退出与重启。退出桌面后外部进程仍在运行 |
| 面板与协议 | 同一合成数据在 Chrome 和 WebView2 各跑九页。验证长英文、暗色、拖排、剪贴板与取消授权。直接对安装包启动的实际端口用本地 mock 验证四方言、免费池和流式换站。源码测试另起 daemon 无法证明安装资源完整 |
| 数据和恢复 | 覆盖全新、老库、较新版本库、缺库有备份、缺密钥、文件占用。用虚构凭据验证升级和回装后能调用，核对用量、路由与会话可读，卸载后数据、备份、浏览器配置保留。报告仅记结果 |
| 异常结束 | 隐藏窗口保持流式请求，显式退出确认长流处理，模拟父进程失联、子进程崩溃、休眠与更新失败。无孤儿 daemon、无重复调度或旧端口误连，重启可拿锁 |

## 风险清单

| 优先级 | 风险 | 处置与停止条件 |
| --- | --- | --- |
| P0 | 测试复制真实数据、误连 4399/4400、日志或资源含 Key | 先交付虚构夹具和端口归属检查，打包按允许清单逐项核对。发现真实数据立即停止存档与发布 |
| P0 | 空库覆盖历史、双进程写入、升级丢密钥 | 锁前禁止业务写入，锁后检查历史和恢复线索。合成恢复案例失败就阻止分发 |
| P0 | 端口误认、页面获得系统权限、地址错误 | 就绪消息和进程归属交叉确认，限制导航与原生权限。无法确认身份时只给故障提示 |
| P1 | 退出丢最后一批用量、流被中断、更新提前关壳 | 复测慢流、背压、写失败和取消。刷盘与安装顺序未证实前维持手动升级 |
| P1 | WebView2 拖排失效、刷新丢草稿、榜单或翻译漂移 | 双宿主同数据对照，先回退出错视图。关键操作无法修复时比较 Electron 原型的启动、内存、包体和维护成本 |
| P1 | 单人维护补丁与签名压力过大 | 限一个架构和一种安装器。记录版本、签名与干净机复测时间。macOS 的 WKWebView、签名公证，Linux 的 WebKitGTK、托盘和发行包均另估，需验证 |

## 不建议做的事

- 避免把 Rust 网关重写、数据库迁移、计价算法调整和桌面发布捆在一起。单写进程和现有 JSON 结构足以支撑这次交付。
- 避免同时引入框架、全局状态库、第三方图表和第二套 UI。原生模块、CSS 变量与图表交互已覆盖首批需求。
- 避免复制面板、映射整个 core/、向回环以外地址开放管理端或授予页面通用命令执行能力。免费池收敛若涉及静态路由，按旧重构清单另提最小白名单 PR。
- 避免首发同时做多平台、系统服务、开机自启和静默强制更新。保留用户对后台运行、退出和升级时机的控制。

## 需要你拍板的 5 个问题

| 问题 | 推荐选项 | 取舍 |
| --- | --- | --- |
| 1. 首发支持哪些平台与安装环境？ | **Windows x64、当前用户 NSIS、Evergreen WebView2**，缺组件提供离线安装指引 | 若要求全程断网且机器没有 WebView2，首包就要带离线运行时，增加体积 |
| 2. 是否接受独立桌面构建链？ | **接受 Tauri 2 + 官方 Node sidecar，Rust 限于壳** | 桌面发布者维护 Rust 和 Node 补丁，源码用户保留 Node 直跑路径 |
| 3. 关窗与已有 CLI/DSH 实例怎么处理？ | **关窗收托盘，退出只停止自启实例；已验证外部实例由用户选择连接** | 常驻时探针等任务仍可能消耗额度。归属不明只提示冲突 |
| 4. 首发前端做到哪一步？ | **先交付全局样式、可访问性与窄屏修正，沿用原生 ESM。分页面改版随后发** | 可在 20–31 人日节点试用。要求九页全部改完一起发则按 34–52 人日排期 |
| 5. 是否投入 Windows 签名和自动更新维护？ | **公开分发前落实 Authenticode 与时间戳，首版手动升级，自动更新后置** | 先确认签名主体、预算和私钥保管人。自动更新还需长期维护独立签名和恢复演练 |
