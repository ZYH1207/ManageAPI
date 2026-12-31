# ManageAPI 桌面客户端（Tauri 2 + Node sidecar）

Windows x64 首发。桌面壳只负责窗口、托盘、单实例、进程守护与分发；网关和面板仍由
随包的官方 Node 运行现有 `daemon/index.js`，加载同一份 `web/`。源码用户继续用
`node daemon/index.js`，不依赖桌面构建链。

## 目录

- `src/main.rs`：窗口（限制导航到本机回环地址，外链交给系统浏览器）、关窗收托盘、
  启动 sidecar、解析 `MANAGEAPI_READY` 就绪行、错误页、退出清理。
- `src/daemon.rs`：Node sidecar 启动/停止（`--desktop --parent-watch`）、就绪行解析、
  查找随包 Node 与 `app/` 资源。
- `src/tray.rs`：托盘菜单（打开面板 / 复制地址 / 退出并停止网关）。
- `tauri.conf.json`、`capabilities/default.json`：Tauri 2 配置与最小权限（只授予 `core:default`）。
- `scripts/prepare-resources.mjs`：准备 `binaries/node-x86_64-pc-windows-msvc.exe` 与
  `resources/app/`（package.json、daemon/、core/、web/），可校验 Node SHA256。
- `resources/`、`binaries/`、`target/` 为构建产物，不入库。

## 构建前置（构建机）

- Rust stable MSVC、Visual Studio 生成工具、WebView2 运行时（开发机）
- `cargo install tauri-cli --version "^2"`
- 官方 Node 24 LTS 补丁版（Windows x64）可执行文件；发布构建设置
  `MAPI_NODE_SHA256` 锁定哈希

## 命令（在 `desktop/` 下执行）

```powershell
# 1. 生成图标（仓库只带 icon.png 源图）
cargo tauri icon ..\docs\logo.png

# 2. 准备资源（复制 Node sidecar 与 app/）
$env:MAPI_NODE_SHA256 = '<官方 node.exe 的 SHA256>'
node scripts/prepare-resources.mjs --node 'C:\path\to\node.exe'

# 3. 开发运行
cargo tauri dev --no-watch

# 4. 构建签名安装包（阶段 4）
cargo tauri build --bundles nsis
```

## 阶段说明

- **阶段 3（当前）**：窗口/托盘/单实例/进程守护脚手架已就位；需在 Windows 构建机
  `cargo tauri dev` 实测拖拽（`dragDropEnabled=false`）、剪贴板、外链、125%/150% DPI。
- **阶段 4**：NSIS 当前用户安装、WebView2 引导、Authenticode 签名与时间戳在构建机
  配置；安装包作为 GitHub Release 附加资产。卸载/升级只触及安装资源，不清理用户数据。
- **阶段 8（可选）**：`src/update.rs` 已提供更新检查/安装入口，Cargo feature `updater`
  启用 `tauri-plugin-updater`（HTTPS 清单 + 内置公钥验签）；需配置 `plugins.updater.pubkey`
  与 `endpoints`，测试命令 `cargo test --manifest-path desktop/Cargo.toml --features updater`。
  首版仍用手动下载签名整包升级。

## 已知待验证项（需在构建机确认）

- Tauri 2 的 `externalBin` 在打包后的实际落点（`daemon.rs` 已按可执行文件同目录、
  资源目录、资源目录下 `binaries/` 依次查找）。
- 首次启动若 `MANAGEAPI_READY` 超时 20 秒，壳会显示 stderr 尾部日志与重试提示。
- 资源目录里的 `app/` 由 `prepare-resources.mjs` 生成；发布前按允许清单核对，确保不含
  真实 Key、`master.key`、`db.json`、用量数据与临时文件。
