#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod daemon;
mod tray;
#[allow(dead_code)]
mod update;

use daemon::{find_app_dir, find_node_binary, start, stop_handle, DaemonHandle};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;
use tauri::{AppHandle, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

fn escape_html(input: &str) -> String {
    input
        .replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

fn open_external(url: &str) {
    #[cfg(windows)]
    {
        let _ = Command::new("cmd").args(["/c", "start", "", url]).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = Command::new("open").arg(url).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = Command::new("xdg-open").arg(url).spawn();
    }
}

fn show_error(window: &WebviewWindow, title: &str, detail: &str) {
    let html = format!(
        "<!doctype html><html lang=\"zh-CN\"><head><meta charset=\"utf-8\"><title>{title}</title>\
         <style>body{{font-family:system-ui,'Microsoft YaHei',sans-serif;background:#fafafa;color:#14161a;padding:40px;line-height:1.7}}\
         h1{{font-size:18px;font-weight:600}}pre{{white-space:pre-wrap;background:#fff;border:1px solid #e6e6e9;border-radius:10px;padding:16px;font-size:13px}}</style></head>\
         <body><h1>{title}</h1><pre>{detail}</pre><p>可关闭窗口后重试，或从托盘退出 ManageAPI。</p></body></html>",
        title = escape_html(title),
        detail = escape_html(detail),
    );
    let _ = window.eval(&format!(
        "document.open();document.write({});document.close();",
        serde_json::to_string(&html).unwrap_or_else(|_| "\"\"".to_string())
    ));
    let _ = window.show();
    let _ = window.set_focus();
}

pub fn shutdown_and_exit(app: AppHandle) {
    let state = app.state::<Arc<Mutex<Option<DaemonHandle>>>>();
    stop_handle(&state);
    app.exit(0);
}

fn main() {
    let builder = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.unminimize();
                let _ = window.set_focus();
            }
        }));
    #[cfg(feature = "updater")]
    let builder = builder.plugin(tauri_plugin_updater::Builder::new().build());
    builder
        .setup(|app| {
            let window = WebviewWindowBuilder::new(
                app,
                "main",
                WebviewUrl::External("about:blank".parse().unwrap()),
            )
            .title("ManageAPI")
            .inner_size(1280.0, 860.0)
            .min_inner_size(900.0, 600.0)
            .visible(false)
            .disable_drag_drop_handler()
            .on_navigation(|url: &tauri::Url| {
                // 主窗口只允许本机回环地址与内部页面；外链交给系统浏览器
                let local = matches!(url.host_str(), Some("127.0.0.1") | Some("localhost"));
                let internal = matches!(url.scheme(), "about" | "tauri");
                if local || internal {
                    return true;
                }
                open_external(url.as_str());
                false
            })
            .build()?;

            let win_for_close = window.clone();
            window.on_window_event(move |event| {
                if let WindowEvent::CloseRequested { api, .. } = event {
                    // 关窗收托盘，网关继续服务
                    api.prevent_close();
                    let _ = win_for_close.hide();
                }
            });

            let resource_dir = app
                .path()
                .resource_dir()
                .unwrap_or_else(|_| std::env::current_dir().unwrap_or_default());
            let exe_dir = std::env::current_exe()
                .ok()
                .and_then(|p| p.parent().map(|x| x.to_path_buf()))
                .unwrap_or_else(|| resource_dir.clone());
            // 开发模式（未经 tauri CLI 打包）下资源仍在 desktop/ 源目录里，兜底从 CARGO_MANIFEST_DIR 找
            let dev_dir = std::path::PathBuf::from(env!("CARGO_MANIFEST_DIR"));
            let node = find_node_binary(&resource_dir, &exe_dir)
                .or_else(|| find_node_binary(&dev_dir.join("resources"), &dev_dir.join("binaries")));
            let app_dir = find_app_dir(&resource_dir)
                .or_else(|| find_app_dir(&dev_dir.join("resources")));
            let (node, app_dir) = match (node, app_dir) {
                (Some(node), Some(app_dir)) => (node, app_dir),
                _ => {
                    show_error(&window, "安装资源不完整", "未找到随包携带的 Node 或 app 资源，请重新安装。");
                    return Ok(());
                }
            };

            let started = match start(&node, &app_dir, 4319) {
                Ok(started) => started,
                Err(err) => {
                    show_error(&window, "无法启动本地服务", &err);
                    return Ok(());
                }
            };
            app.manage(started.handle.clone());
            let stderr_tail = started.stderr_tail.clone();
            let ready_rx = started.ready_rx;
            let ready_window = window.clone();
            std::thread::spawn(move || match ready_rx.recv_timeout(Duration::from_secs(20)) {
                Ok(ready) if ready.status == "ready" => {
                    let url = ready
                        .url
                        .clone()
                        .unwrap_or_else(|| format!("http://127.0.0.1:{}/", ready.port.unwrap_or(4319)));
                    if let Ok(parsed) = url.parse() {
                        let _ = ready_window.navigate(parsed);
                    }
                    let _ = ready_window.show();
                    let _ = ready_window.set_focus();
                }
                Ok(ready) => {
                    let title = match ready.code.as_deref() {
                        Some("lock-conflict") => "已有 ManageAPI 实例在运行",
                        Some("db-corrupt") | Some("db-empty") | Some("db-missing") | Some("missing-master-key") => {
                            "数据保护：已暂停启动"
                        }
                        Some("db-newer-version") => "数据版本比程序新",
                        _ => "无法启动本地服务",
                    };
                    let mut detail = ready.message.clone().unwrap_or_default();
                    if let Some(backup) = &ready.backup {
                        detail.push_str(&format!("\n最近备份候选：{backup}"));
                    }
                    if let Some(scene) = &ready.scene {
                        detail.push_str(&format!("\n现场副本：{scene}"));
                    }
                    show_error(&ready_window, title, &detail);
                }
                Err(_) => {
                    let logs = stderr_tail
                        .lock()
                        .map(|v| v.join("\n"))
                        .unwrap_or_default();
                    show_error(
                        &ready_window,
                        "本地服务启动超时",
                        if logs.is_empty() { "20 秒内未收到就绪消息。" } else { &logs },
                    );
                }
            });

            tray::build_tray(app.handle())?;
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            if let tauri::RunEvent::ExitRequested { .. } = event {
                let state = app.state::<Arc<Mutex<Option<DaemonHandle>>>>();
                stop_handle(&state);
            }
        });
}
