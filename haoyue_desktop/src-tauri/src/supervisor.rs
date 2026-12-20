//! 受管 Haoyue Runtime 进程：拉起、就绪探测、日志落盘、崩溃看护（指数退避最多 5 次）与优雅停止。
//!
//! 与 `src/main/index.ts` 的 ensureDaemonRunning / scheduleDaemonRestart / stopManagedDaemon 对齐。

use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{AppHandle, Manager};
use tokio::io::AsyncReadExt;

use crate::log::{redact_log_secrets, DaemonLogSink};
use crate::notify::show_notification;
use crate::paths;
use crate::state::AppState;

const MAX_DAEMON_RESTART_ATTEMPTS: u32 = 5;
const HEALTHY_RUN_SECONDS: u64 = 30;
const READY_ATTEMPTS: usize = 28;

#[derive(Default)]
pub struct DaemonProc {
    pub child: Option<tokio::process::Child>,
    pub log: Option<Arc<DaemonLogSink>>,
    pub stderr_tail: Arc<Mutex<String>>,
    pub restart_attempts: u32,
    pub started_at: Option<Instant>,
    pub restart_timer: Option<tauri::async_runtime::JoinHandle<()>>,
    pub shutting_down: bool,
    pub spawn_id: u64,
    pub last_exit_code: Option<i32>,
}

fn last_non_empty_line(tail: &str) -> String {
    tail.lines()
        .map(str::trim)
        .rfind(|line| !line.is_empty())
        .unwrap_or("")
        .to_string()
}

fn spawn_pipe_reader<R>(mut reader: R, log: Arc<DaemonLogSink>, tail: Option<Arc<Mutex<String>>>)
where
    R: tokio::io::AsyncRead + Unpin + Send + 'static,
{
    tauri::async_runtime::spawn(async move {
        let mut buffer = [0u8; 8192];
        loop {
            match reader.read(&mut buffer).await {
                Ok(0) | Err(_) => break,
                Ok(read) => {
                    let text = String::from_utf8_lossy(&buffer[..read]).to_string();
                    if let Some(tail) = &tail {
                        let redacted = redact_log_secrets(&text);
                        let mut guard = tail.lock().unwrap();
                        guard.push_str(&redacted);
                        if guard.len() > 4000 {
                            let mut cut = guard.len() - 4000;
                            while cut < guard.len() && !guard.is_char_boundary(cut) {
                                cut += 1;
                            }
                            let kept = guard[cut..].to_string();
                            *guard = kept;
                        }
                    }
                    log.append(&text);
                }
            }
        }
    });
}

/// 拉起受管 Runtime 并等待其就绪（或给出启动失败原因）。
///
/// 自动重启定时器会再次调用本函数，形成异步递归；把对外入口装箱成 trait object
/// 以打破 `async fn` 不透明返回类型的循环推断。
pub fn ensure_daemon_running<'a>(
    app: &'a AppHandle,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(ensure_daemon_running_inner(app))
}

async fn ensure_daemon_running_inner(app: &AppHandle) -> Result<(), String> {
    let state = app.state::<AppState>();
    let existing = state.daemon.connect().await;
    if existing.connected {
        return Ok(());
    }

    let executable = paths::resolve_runtime_executable().ok_or_else(|| {
        "Bundled Haoyue Runtime was not found. Rebuild the Desktop release package.".to_string()
    })?;
    let log = Arc::new(DaemonLogSink::open(&paths::log_dir()));
    let stderr_tail: Arc<Mutex<String>> = Arc::new(Mutex::new(String::new()));
    let cwd = if paths::is_dev() {
        paths::default_workspace()
    } else {
        paths::user_data_dir()
    };
    let _ = std::fs::create_dir_all(&cwd);

    let mut command = tokio::process::Command::new(&executable);
    command
        .arg("daemon")
        .current_dir(&cwd)
        .env("HAOYUE_MANAGED_BY_DESKTOP", "1")
        .env("DOTNET_SYSTEM_GLOBALIZATION_INVARIANT", "1")
        .env(
            "DOTNET_BUNDLE_EXTRACT_BASE_DIR",
            paths::user_data_dir().join("dotnet_bundle"),
        )
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    {
        // tokio::process::Command 在 Windows 上自带 creation_flags。
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }

    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) => {
            log.write_marker(&format!("daemon spawn failed: {error}"));
            log.close();
            return Err(error.to_string());
        }
    };
    let stdout = child.stdout.take();
    let stderr = child.stderr.take();
    let spawn_id = {
        let mut proc = state.daemon_proc.lock().unwrap();
        proc.spawn_id += 1;
        proc.shutting_down = false;
        proc.child = Some(child);
        proc.log = Some(log.clone());
        proc.stderr_tail = stderr_tail.clone();
        proc.started_at = None;
        proc.last_exit_code = None;
        proc.spawn_id
    };

    if let Some(stdout) = stdout {
        spawn_pipe_reader(stdout, log.clone(), None);
    }
    if let Some(stderr) = stderr {
        spawn_pipe_reader(stderr, log.clone(), Some(stderr_tail.clone()));
    }

    let watcher_app = app.clone();
    tauri::async_runtime::spawn(async move {
        watch_daemon_exit(watcher_app, spawn_id).await;
    });

    for attempt in 0..READY_ATTEMPTS {
        let delay = if attempt == 0 { 150 } else { 250 };
        tokio::time::sleep(Duration::from_millis(delay)).await;
        let (alive, exit_code) = {
            let proc = state.daemon_proc.lock().unwrap();
            (proc.child.is_some(), proc.last_exit_code)
        };
        if !alive {
            let detail = last_non_empty_line(&stderr_tail.lock().unwrap());
            let reason = if detail.is_empty() {
                "unknown error".to_string()
            } else {
                detail
            };
            let code = exit_code
                .map(|code| code.to_string())
                .unwrap_or_else(|| "unknown".into());
            return Err(format!("Haoyue Runtime exited with code {code}: {reason}"));
        }
        let connected = state.daemon.connect().await;
        if connected.connected {
            let mut proc = state.daemon_proc.lock().unwrap();
            if proc.spawn_id == spawn_id {
                proc.started_at = Some(Instant::now());
                proc.restart_attempts = 0;
            }
            return Ok(());
        }
    }

    let detail = last_non_empty_line(&stderr_tail.lock().unwrap());
    let timed_out_child = {
        let mut proc = state.daemon_proc.lock().unwrap();
        if proc.spawn_id == spawn_id {
            proc.shutting_down = true;
            proc.child.take()
        } else {
            None
        }
    };
    if let Some(mut child) = timed_out_child {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    Err(format!(
        "Haoyue Runtime did not become ready in time. {detail}"
    ))
}

async fn watch_daemon_exit(app: AppHandle, spawn_id: u64) {
    loop {
        tokio::time::sleep(Duration::from_millis(100)).await;
        let exited = {
            let state = app.state::<AppState>();
            let mut proc = state.daemon_proc.lock().unwrap();
            if proc.spawn_id != spawn_id {
                return;
            }
            let Some(child) = proc.child.as_mut() else {
                return;
            };
            match child.try_wait() {
                Ok(None) => continue,
                Ok(Some(status)) => {
                    proc.child = None;
                    proc.last_exit_code = status.code();
                    Some((
                        status.code(),
                        proc.log.take(),
                        proc.stderr_tail.clone(),
                        proc.shutting_down,
                    ))
                }
                Err(_) => {
                    proc.child = None;
                    Some((None, proc.log.take(), proc.stderr_tail.clone(), true))
                }
            }
        };
        let Some((exit_code, log, stderr_tail, shutting_down)) = exited else {
            continue;
        };

        let code_text = exit_code
            .map(|code| code.to_string())
            .unwrap_or_else(|| "null".into());
        #[cfg(unix)]
        let signal_text = {
            use std::os::unix::process::ExitStatusExt;
            "unknown".to_string()
        };
        #[cfg(not(unix))]
        let signal_text = "none".to_string();
        let _ = signal_text;
        if let Some(log) = log.as_ref() {
            log.write_marker(&format!(
                "daemon exit code={code_text} signal={signal_text}"
            ));
            log.close();
        }
        if exit_code != Some(0) {
            eprintln!("[supervisor] Haoyue Runtime 异常退出（code={code_text}）");
        }

        let state = app.state::<AppState>();
        if shutting_down || state.is_quitting.load(std::sync::atomic::Ordering::SeqCst) {
            return;
        }
        if state.connection.lock().unwrap().mode != "local" {
            return;
        }

        let reason_line = last_non_empty_line(&stderr_tail.lock().unwrap());
        let reason = if reason_line.is_empty() {
            "未留下错误输出".to_string()
        } else {
            reason_line
        };
        let (attempts_after, healthy_reset) = {
            let mut proc = state.daemon_proc.lock().unwrap();
            let healthy = proc
                .started_at
                .map(|started| started.elapsed() >= Duration::from_secs(HEALTHY_RUN_SECONDS))
                .unwrap_or(false);
            if healthy {
                proc.restart_attempts = 0;
            }
            (proc.restart_attempts, healthy)
        };
        let _ = healthy_reset;
        if attempts_after >= MAX_DAEMON_RESTART_ATTEMPTS {
            show_notification(
                &app,
                "Haoyue Runtime 已退出",
                &format!("{reason}（自动重启多次失败，完整记录见 logs/daemon.log）"),
            );
            return;
        }
        let next_attempt = attempts_after + 1;
        let backoff_ms = (1_000u64 << (next_attempt - 1).min(5)).min(30_000);
        {
            let mut proc = state.daemon_proc.lock().unwrap();
            proc.restart_attempts = next_attempt;
        }
        eprintln!(
            "[supervisor] {backoff_ms}ms 后尝试第 {next_attempt}/{MAX_DAEMON_RESTART_ATTEMPTS} 次自动重启 Haoyue Runtime"
        );
        let app_handle = app.clone();
        let timer = tauri::async_runtime::spawn(async move {
            tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
            let state = app_handle.state::<AppState>();
            if state.is_quitting.load(std::sync::atomic::Ordering::SeqCst) {
                return;
            }
            if state.connection.lock().unwrap().mode != "local" {
                return;
            }
            if let Err(error) = ensure_daemon_running(&app_handle).await {
                show_notification(&app_handle, "Haoyue Runtime 重启失败", &error);
            }
        });
        let mut proc = state.daemon_proc.lock().unwrap();
        if proc.spawn_id == spawn_id {
            proc.restart_timer = Some(timer);
        }
        return;
    }
}

/// 退出前优雅停掉受管 Runtime：发 shutdown → 等 1.5s → 超时强杀；未托管时仅断开连接。
pub async fn stop_managed_daemon(app: &AppHandle) {
    let state = app.state::<AppState>();
    let has_child = {
        let mut proc = state.daemon_proc.lock().unwrap();
        if let Some(timer) = proc.restart_timer.take() {
            timer.abort();
        }
        proc.shutting_down = true;
        proc.child.is_some()
    };
    if !has_child {
        state.daemon.disconnect();
        return;
    }
    // daemon 的 shutdown 走同一套 JSON-RPC：给 1s 响应窗口，失败不阻塞退出。
    let _ = tokio::time::timeout(
        Duration::from_millis(1_000),
        state.daemon.request("shutdown", json!({}), Some(1_000)),
    )
    .await;
    state.daemon.disconnect();

    for _ in 0..15 {
        let alive = state.daemon_proc.lock().unwrap().child.is_some();
        if !alive {
            break;
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    let leftover = {
        let mut proc = state.daemon_proc.lock().unwrap();
        proc.child.take()
    };
    if let Some(mut child) = leftover {
        let _ = child.kill().await;
        let _ = child.wait().await;
    }
    let log = state.daemon_proc.lock().unwrap().log.take();
    if let Some(log) = log {
        log.write_marker("daemon stopped by desktop shutdown");
        log.close();
    }
}
