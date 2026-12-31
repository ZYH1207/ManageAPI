//! 系统托盘：打开面板 / 复制地址 / 退出并停止网关。

use std::sync::{Arc, Mutex};
use tauri::menu::{Menu, MenuItem};
use tauri::tray::TrayIconBuilder;
use tauri::{AppHandle, Manager};

use crate::daemon::DaemonHandle;

pub fn build_tray(app: &AppHandle) -> tauri::Result<()> {
    let open = MenuItem::with_id(app, "open", "打开面板", true, None::<&str>)?;
    let copy = MenuItem::with_id(app, "copy", "复制地址", true, None::<&str>)?;
    let quit = MenuItem::with_id(app, "quit", "退出并停止网关", true, None::<&str>)?;
    let menu = Menu::with_items(app, &[&open, &copy, &quit])?;

    let mut builder = TrayIconBuilder::with_id("main-tray")
        .menu(&menu)
        .tooltip("ManageAPI")
        .on_menu_event(|app, event| match event.id.as_ref() {
            "open" => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.unminimize();
                    let _ = window.set_focus();
                }
            }
            "copy" => {
                let state = app.state::<Arc<Mutex<Option<DaemonHandle>>>>();
                let url = state
                    .lock()
                    .ok()
                    .and_then(|g| g.as_ref().map(|d| d.base_url.clone()))
                    .unwrap_or_else(|| "http://127.0.0.1:4319/".to_string());
                if let Some(window) = app.get_webview_window("main") {
                    let script = format!(
                        "navigator.clipboard && navigator.clipboard.writeText({})",
                        serde_json::to_string(&url).unwrap_or_else(|_| "\"\"".to_string())
                    );
                    let _ = window.eval(&script);
                }
            }
            "quit" => {
                crate::shutdown_and_exit(app.clone());
            }
            _ => {}
        });

    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    builder.build(app)?;
    Ok(())
}
