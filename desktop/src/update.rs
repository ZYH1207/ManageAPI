//! 可选签名更新（阶段 8）：由用户主动触发，经 HTTPS 清单 + 内置公钥验签。
//!
//! 启用步骤（需在构建机完成）：
//!   1. `cargo tauri signer generate -w ~/.tauri/manageapi.key` 生成更新签名密钥；
//!   2. 把公钥写入 tauri.conf.json 的 `plugins.updater.pubkey`；
//!   3. 在 `plugins.updater.endpoints` 填写 HTTPS 更新清单地址；
//!   4. 私钥与 Windows 代码签名证书分开保管，不提交进仓库。
//!
//! 本文件不直接发起下载/安装，只提供检查与「用户同意后安装」的入口；
//! 安装前应先确认启动备份存在、自有 daemon 已退出（见 docs/desktop-release.md）。

use tauri::{AppHandle, Manager};

#[derive(Debug, Clone, serde::Serialize)]
pub struct UpdateInfo {
    pub available: bool,
    pub version: Option<String>,
    pub notes: Option<String>,
}

/// 检查更新（不自动安装）。未配置 updater 插件时返回不可用。
pub async fn check(app: &AppHandle) -> Result<UpdateInfo, String> {
    #[cfg(feature = "updater")]
    {
        use tauri_plugin_updater::UpdaterExt;
        let updater = app.updater().map_err(|e| e.to_string())?;
        match updater.check().await.map_err(|e| e.to_string())? {
            Some(update) => Ok(UpdateInfo {
                available: true,
                version: Some(update.version.clone()),
                notes: update.body.clone(),
            }),
            None => Ok(UpdateInfo {
                available: false,
                version: None,
                notes: None,
            }),
        }
    }
    #[cfg(not(feature = "updater"))]
    {
        let _ = app;
        Ok(UpdateInfo {
            available: false,
            version: None,
            notes: None,
        })
    }
}

/// 用户确认后下载并安装；失败时保留当前版本，不做静默重试。
pub async fn install(app: &AppHandle) -> Result<(), String> {
    #[cfg(feature = "updater")]
    {
        use tauri_plugin_updater::UpdaterExt;
        let updater = app.updater().map_err(|e| e.to_string())?;
        if let Some(update) = updater.check().await.map_err(|e| e.to_string())? {
            update
                .download_and_install(|_chunk, _total| {}, || {})
                .await
                .map_err(|e| e.to_string())?;
        }
        Ok(())
    }
    #[cfg(not(feature = "updater"))]
    {
        let _ = app;
        Err("此构建未启用签名更新（见 desktop/src/update.rs 与 docs/desktop-release.md）".into())
    }
}

/// 供托盘/菜单调用前确认应用句柄可用（占位，避免未启用 feature 时的死代码警告）。
pub fn updater_enabled(app: &AppHandle) -> bool {
    let _ = app;
    cfg!(feature = "updater")
}
