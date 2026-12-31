# 桌面版发布清单（Windows x64）

适用阶段 4（签名安装与手动升级）与阶段 8（可选签名更新）。本机无 Rust 工具链时
只能做静态核对，以下步骤必须在 Windows 构建机完成并记录结果。

## 发布前

1. 版本号同步：`package.json`、`desktop/Cargo.toml`、`desktop/tauri.conf.json`、
   `site/index.html`、`site/en.html`、`README.md`、`README.en.md`。
2. 准备官方 Node 24 LTS（x64）可执行文件，锁定版本与 SHA256：
   ```powershell
   $env:MAPI_NODE_SHA256 = '<官方 node.exe SHA256>'
   cd desktop
   node scripts/prepare-resources.mjs --node 'C:\path\to\node.exe'
   ```
3. 生成图标：`cargo tauri icon ..\docs\logo.png`（`icons/icon.ico` 不入库，构建时生成）。
4. 核对 `desktop/resources/app` 允许清单：不得包含 `db.json`、`master.key`、
   真实 Key、用量数据、临时文件（`make-release-manifest.mjs` 会再查一遍）。
5. 构建：`cargo tauri build --bundles nsis`（NSIS 当前用户安装 + WebView2 引导）。
6. Authenticode 签名与可信时间戳（证书主体、费用、私钥保管人由负责人确认）。
7. 生成清单并验签：
   ```powershell
   node scripts/make-release-manifest.mjs --installer ..\target\release\bundle\nsis\ManageAPI_<ver>_x64-setup.exe
   ```
   未签名或签名无效时脚本以非 0 退出，不得分发。
8. 安装包与 `release-manifest.json` 作为 GitHub Release 附加资产上传；源码 zip 保持原流程。

## 干净机验收

- 未预装 Node 的 Windows 机器：安装后开始菜单可打开，无终端闪窗，断网可启动。
- 缺 WebView2：显示引导安装；断网缺组件时给出离线安装说明。
- 数据目录：首次安装生成 `~/.manage-api`；升级/回装/卸载不删除数据、备份与浏览器配置。
- 坏库保护：用虚构的坏 `db.json` + 备份目录启动，应显示「数据保护：已暂停启动」，
  原文件不被覆盖，并给出备份候选与现场副本路径。
- 已有 CLI/DSH 实例：提示冲突，不杀掉外部进程；托盘退出只停止桌面自启的实例。
- 托盘：关窗后仍在后台服务；托盘「打开面板 / 复制地址 / 退出并停止网关」可用。

## 手动升级与回退（首版）

- 升级：下载新签名整包，保留上一兼容包；升级前确认启动备份存在。
- 回退：卸载当前版本并安装上一个兼容签名包；不要清理 `~/.manage-api` 与备份目录。
- 自动更新（阶段 8，可选）：Tauri updater 通过 HTTPS 清单 + 内置公钥验签，
  更新私钥与 Windows 代码签名证书分开保管；首版不启用。

## 已知未在本机验证

- `cargo tauri dev/build` 未在本机执行（无 Rust 工具链）。
- 安装包体积、冷启动耗时（建议首开 p95 ≤ 5 秒）、空闲内存、WebView2 拖拽/剪贴板/DPI
  需在构建机与干净机实测后回填。
