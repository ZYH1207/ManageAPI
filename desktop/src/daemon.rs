//! Node sidecar 守护进程管理：启动、解析 MANAGEAPI_READY 就绪行、退出时优雅停止。

use serde::Deserialize;
use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::mpsc::{self, Receiver};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

#[cfg(windows)]
use std::os::windows::process::CommandExt;
#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

pub const READY_PREFIX: &str = "MANAGEAPI_READY ";

#[derive(Debug, Clone, Deserialize)]
pub struct ReadyLine {
    pub protocol: Option<u32>,
    pub pid: Option<u32>,
    pub status: String,
    pub port: Option<u16>,
    pub url: Option<String>,
    pub code: Option<String>,
    pub message: Option<String>,
    pub backup: Option<String>,
    pub scene: Option<String>,
}

pub struct DaemonHandle {
    pub child: Child,
    pub stdin: Option<ChildStdin>,
    pub port: u16,
    pub base_url: String,
}

impl DaemonHandle {
    /// 关闭 stdin 触发 daemon 的 --parent-watch shutdown，最多等 10 秒，超时才强杀。
    pub fn stop(&mut self) {
        self.stdin.take();
        let deadline = Instant::now() + Duration::from_secs(10);
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => return,
                Ok(None) => {
                    if Instant::now() >= deadline {
                        break;
                    }
                    thread::sleep(Duration::from_millis(100));
                }
                Err(_) => break,
            }
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

pub struct Started {
    pub handle: Arc<Mutex<Option<DaemonHandle>>>,
    pub ready_rx: Receiver<ReadyLine>,
    pub stderr_tail: Arc<Mutex<Vec<String>>>,
}

/// 找随包携带的官方 Node 可执行文件。externalBin 在不同 Tauri 版本/打包方式下
/// 可能位于可执行文件同目录或资源目录，这里按优先级逐个尝试。
pub fn find_node_binary(resource_dir: &Path, exe_dir: &Path) -> Option<PathBuf> {
    let names = [
        "node-x86_64-pc-windows-msvc.exe",
        "node-x86_64-pc-windows-gnu.exe",
        "node.exe",
    ];
    let roots = [exe_dir.to_path_buf(), resource_dir.to_path_buf(), resource_dir.join("binaries")];
    for root in roots {
        for name in names {
            let candidate = root.join(name);
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

/// 随包携带的 app/（package.json、daemon/、core/、web/）。
pub fn find_app_dir(resource_dir: &Path) -> Option<PathBuf> {
    let direct = resource_dir.join("app");
    if direct.join("daemon").join("index.js").is_file() {
        return Some(direct);
    }
    let nested = resource_dir.join("resources").join("app");
    if nested.join("daemon").join("index.js").is_file() {
        return Some(nested);
    }
    None
}

pub fn start(node: &Path, app_dir: &Path, preferred_port: u16) -> Result<Started, String> {
    let entry = app_dir.join("daemon").join("index.js");
    let mut cmd = Command::new(node);
    cmd.arg(&entry)
        .arg("--desktop")
        .arg("--parent-watch")
        .arg("--port")
        .arg(preferred_port.to_string())
        .current_dir(app_dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    cmd.creation_flags(CREATE_NO_WINDOW);

    let mut child = cmd
        .spawn()
        .map_err(|e| format!("启动 Node sidecar 失败：{e}"))?;
    let stdin = child.stdin.take();
    let stdout = child.stdout.take().ok_or_else(|| "无法读取 sidecar stdout".to_string())?;
    let stderr = child.stderr.take();

    let (tx, rx) = mpsc::channel::<ReadyLine>();
    thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if let Some(payload) = line.strip_prefix(READY_PREFIX) {
                match serde_json::from_str::<ReadyLine>(payload) {
                    Ok(ready) => {
                        let _ = tx.send(ready);
                    }
                    Err(err) => eprintln!("[desktop] 无法解析就绪行：{err}"),
                }
            }
        }
    });

    let stderr_tail = Arc::new(Mutex::new(Vec::<String>::new()));
    if let Some(stderr) = stderr {
        let tail = Arc::clone(&stderr_tail);
        thread::spawn(move || {
            let reader = BufReader::new(stderr);
            for line in reader.lines().map_while(Result::ok) {
                if let Ok(mut buf) = tail.lock() {
                    buf.push(line);
                    if buf.len() > 200 {
                        let overflow = buf.len() - 200;
                        buf.drain(0..overflow);
                    }
                }
            }
        });
    }

    let handle = Arc::new(Mutex::new(Some(DaemonHandle {
        child,
        stdin,
        port: preferred_port,
        base_url: format!("http://127.0.0.1:{preferred_port}/"),
    })));

    Ok(Started { handle, ready_rx: rx, stderr_tail })
}

/// 停止并释放 sidecar（幂等）。
pub fn stop_handle(handle: &Arc<Mutex<Option<DaemonHandle>>>) {
    if let Ok(mut guard) = handle.lock() {
        if let Some(mut daemon) = guard.take() {
            daemon.stop();
        }
    }
}
