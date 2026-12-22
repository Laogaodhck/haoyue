//! 受管 Haoyue Runtime 进程：拉起、就绪探测、日志落盘、崩溃看护（指数退避最多 5 次）与优雅停止。
//!
//! 与 `src/main/index.ts` 的 ensureDaemonRunning / scheduleDaemonRestart / stopManagedDaemon 对齐。

use std::process::Stdio;
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use serde_json::json;
use tauri::{AppHandle, Manager, Runtime};
use tokio::io::AsyncReadExt;

use crate::log::{DaemonLogSink, redact_log_secrets};
use crate::notify::show_notification;
use crate::paths;
use crate::state::AppState;

const MAX_DAEMON_RESTART_ATTEMPTS: u32 = 5;
const HEALTHY_RUN_SECONDS: u64 = 30;
const READY_ATTEMPTS: usize = 28;
/// 优雅停止宽限：最多等 15 × 100ms = 1.5s 让 Runtime 自行退出，超时强制结束。
const STOP_GRACE_TICKS: usize = 15;
const STOP_POLL_MS: u64 = 100;

/// Runtime 退出后的处置决策（纯函数抽出便于单测覆盖崩溃重启上限与健康重置）。
#[derive(Debug, PartialEq, Eq)]
enum ExitAction {
    /// 主动停止 / 应用退出 / 非本机模式：不重启。
    Stop,
    /// 连续异常退出达到上限：放弃重启并通知用户。
    Exhausted,
    /// 按指数退避安排下一次重启。
    Retry { next_attempt: u32, backoff_ms: u64 },
}

fn restart_backoff_ms(next_attempt: u32) -> u64 {
    (1_000u64 << next_attempt.saturating_sub(1).min(5)).min(30_000)
}

fn plan_exit_restart(
    shutting_down: bool,
    quitting: bool,
    local_mode: bool,
    attempts_before: u32,
    healthy: bool,
) -> ExitAction {
    if shutting_down || quitting || !local_mode {
        return ExitAction::Stop;
    }
    // 稳定运行超过 HEALTHY_RUN_SECONDS 视为恢复健康，重启计数清零。
    let attempts = if healthy { 0 } else { attempts_before };
    if attempts >= MAX_DAEMON_RESTART_ATTEMPTS {
        return ExitAction::Exhausted;
    }
    let next_attempt = attempts + 1;
    ExitAction::Retry {
        next_attempt,
        backoff_ms: restart_backoff_ms(next_attempt),
    }
}

/// 根据退出时刻的进程状态决定处置方式，并在需要重试时累计重启计数；`now` 可注入便于测试。
fn decide_exit_action(
    proc: &mut DaemonProc,
    shutting_down: bool,
    quitting: bool,
    local_mode: bool,
    now: Instant,
) -> ExitAction {
    let healthy = proc
        .started_at
        .map(|started| {
            now.saturating_duration_since(started) >= Duration::from_secs(HEALTHY_RUN_SECONDS)
        })
        .unwrap_or(false);
    let action = plan_exit_restart(
        shutting_down,
        quitting,
        local_mode,
        proc.restart_attempts,
        healthy,
    );
    if let ExitAction::Retry { next_attempt, .. } = &action {
        proc.restart_attempts = *next_attempt;
    }
    action
}

/// 停止子进程的结果：宽限期内自行退出（`exited_on_own=true`）或超时后被强制结束。
#[derive(Debug, PartialEq, Eq)]
struct StopOutcome {
    exited_on_own: bool,
    exit_code: Option<i32>,
}

/// 宽限期轮询等待子进程自行退出；超时则 `kill` 并 `wait` 回收，避免留下僵尸/孤儿进程。
/// 抽出为独立异步函数，便于用真实子进程做集成测试（正常退出、宽限内退出、超时强杀）。
async fn stop_child(
    child: &mut tokio::process::Child,
    grace_ticks: usize,
    poll_ms: u64,
) -> StopOutcome {
    for _ in 0..grace_ticks {
        match child.try_wait() {
            Ok(Some(status)) => {
                return StopOutcome {
                    exited_on_own: true,
                    exit_code: status.code(),
                };
            }
            Ok(None) => {}
            Err(_) => break,
        }
        tokio::time::sleep(Duration::from_millis(poll_ms)).await;
    }
    if let Ok(Some(status)) = child.try_wait() {
        return StopOutcome {
            exited_on_own: true,
            exit_code: status.code(),
        };
    }
    let _ = child.kill().await;
    let status = child.wait().await.ok();
    StopOutcome {
        exited_on_own: false,
        exit_code: status.and_then(|value| value.code()),
    }
}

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
pub fn ensure_daemon_running<'a, R: Runtime>(
    app: &'a AppHandle<R>,
) -> std::pin::Pin<Box<dyn std::future::Future<Output = Result<(), String>> + Send + 'a>> {
    Box::pin(ensure_daemon_running_inner(app))
}

async fn ensure_daemon_running_inner<R: Runtime>(app: &AppHandle<R>) -> Result<(), String> {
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
        let _ = stop_child(&mut child, STOP_GRACE_TICKS, STOP_POLL_MS).await;
    }
    Err(format!(
        "Haoyue Runtime did not become ready in time. {detail}"
    ))
}

/// 退避计时结束后执行真正的自动重启（生产路径，由 `watch_daemon_exit` 注入）。
fn schedule_default_restart<R: Runtime>(
    app_handle: AppHandle<R>,
    _spawn_id: u64,
    backoff_ms: u64,
) -> tauri::async_runtime::JoinHandle<()> {
    tauri::async_runtime::spawn(async move {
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
    })
}

/// 看护主循环：轮询子进程退出 → 回收并落盘退出信息 → 按退避决策停止 / 放弃 / 安排重启计时器。
/// `schedule_restart` 默认是生产重启路径，测试可注入替身以在 MockRuntime 下覆盖整条事件循环。
async fn watch_daemon_exit_loop<R, F>(app: AppHandle<R>, spawn_id: u64, schedule_restart: F)
where
    R: Runtime,
    F: Fn(AppHandle<R>, u64, u64) -> tauri::async_runtime::JoinHandle<()> + Send + Sync + 'static,
{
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
        let quitting = state.is_quitting.load(std::sync::atomic::Ordering::SeqCst);
        let local_mode = state.connection.lock().unwrap().mode == "local";
        let action = {
            let mut proc = state.daemon_proc.lock().unwrap();
            decide_exit_action(
                &mut proc,
                shutting_down,
                quitting,
                local_mode,
                Instant::now(),
            )
        };
        match action {
            ExitAction::Stop => return,
            ExitAction::Exhausted => {
                let reason_line = last_non_empty_line(&stderr_tail.lock().unwrap());
                let reason = if reason_line.is_empty() {
                    "未留下错误输出".to_string()
                } else {
                    reason_line
                };
                show_notification(
                    &app,
                    "Haoyue Runtime 已退出",
                    &format!("{reason}（自动重启多次失败，完整记录见 logs/daemon.log）"),
                );
                return;
            }
            ExitAction::Retry {
                next_attempt,
                backoff_ms,
            } => {
                eprintln!(
                    "[supervisor] {backoff_ms}ms 后尝试第 {next_attempt}/{MAX_DAEMON_RESTART_ATTEMPTS} 次自动重启 Haoyue Runtime"
                );
                let timer = schedule_restart(app.clone(), spawn_id, backoff_ms);
                let mut proc = state.daemon_proc.lock().unwrap();
                if proc.spawn_id == spawn_id {
                    proc.restart_timer = Some(timer);
                }
                return;
            }
        }
    }
}

/// 看护生产入口：使用默认重启调度（真实 `ensure_daemon_running`）。
async fn watch_daemon_exit<R: Runtime>(app: AppHandle<R>, spawn_id: u64) {
    watch_daemon_exit_loop(app, spawn_id, schedule_default_restart::<R>).await;
}

/// 退出前优雅停掉受管 Runtime：发 shutdown → 等 1.5s → 超时强杀；未托管时仅断开连接。
pub async fn stop_managed_daemon<R: Runtime>(app: &AppHandle<R>) {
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

    // 宽限期轮询等待子进程自行退出；超时后强制结束（STOP_GRACE_TICKS × STOP_POLL_MS）。
    for _ in 0..STOP_GRACE_TICKS {
        let alive = state.daemon_proc.lock().unwrap().child.is_some();
        if !alive {
            break;
        }
        tokio::time::sleep(Duration::from_millis(STOP_POLL_MS)).await;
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn backoff_grows_exponentially_and_caps_at_30s() {
        assert_eq!(restart_backoff_ms(1), 1_000);
        assert_eq!(restart_backoff_ms(2), 2_000);
        assert_eq!(restart_backoff_ms(3), 4_000);
        assert_eq!(restart_backoff_ms(4), 8_000);
        assert_eq!(restart_backoff_ms(5), 16_000);
        // 第 6 次理论上 32s，被上限截到 30s
        assert_eq!(restart_backoff_ms(6), 30_000);
        assert_eq!(restart_backoff_ms(60), 30_000);
        // 防御异常输入（0 不允许左移溢出，按第 1 次处理）
        assert_eq!(restart_backoff_ms(0), 1_000);
    }

    #[test]
    fn exit_plan_stops_when_shutting_down_quitting_or_remote() {
        assert_eq!(
            plan_exit_restart(true, false, true, 0, false),
            ExitAction::Stop,
            "主动停止不重启"
        );
        assert_eq!(
            plan_exit_restart(false, true, true, 0, false),
            ExitAction::Stop,
            "应用退出中不重启"
        );
        assert_eq!(
            plan_exit_restart(false, false, false, 0, false),
            ExitAction::Stop,
            "远程（局域网）模式不拉起本机 Runtime"
        );
    }

    #[test]
    fn exit_plan_retries_until_cap_then_exhausts() {
        for (attempts_before, expected_next, expected_backoff) in
            [(0, 1, 1_000), (1, 2, 2_000), (3, 4, 8_000), (4, 5, 16_000)]
        {
            assert_eq!(
                plan_exit_restart(false, false, true, attempts_before, false),
                ExitAction::Retry {
                    next_attempt: expected_next,
                    backoff_ms: expected_backoff,
                }
            );
        }
        assert_eq!(
            plan_exit_restart(false, false, true, MAX_DAEMON_RESTART_ATTEMPTS, false),
            ExitAction::Exhausted,
            "达到 5 次上限后放弃重启并通知用户"
        );
    }

    #[test]
    fn healthy_run_resets_restart_attempts() {
        // 已稳定运行超过 30s：即便此前已用满 5 次重启额度，也重新从第 1 次开始计数。
        assert_eq!(
            plan_exit_restart(false, false, true, MAX_DAEMON_RESTART_ATTEMPTS, true),
            ExitAction::Retry {
                next_attempt: 1,
                backoff_ms: 1_000,
            }
        );
        assert_eq!(
            plan_exit_restart(false, false, true, 3, true),
            ExitAction::Retry {
                next_attempt: 1,
                backoff_ms: 1_000,
            }
        );
    }

    #[test]
    fn graceful_stop_grace_period_is_1_5_seconds() {
        assert_eq!(
            STOP_GRACE_TICKS as u64 * STOP_POLL_MS,
            1_500,
            "优雅停止等待 1.5s 后应强制结束子进程"
        );
    }

    // -----------------------------------------------------------------------
    // 真实子进程集成测试：验证宽限等待、正常退出码回收与超时强杀。
    // -----------------------------------------------------------------------

    fn spawn_shell(script: &str) -> tokio::process::Child {
        let mut command = if cfg!(windows) {
            let mut command = tokio::process::Command::new("cmd.exe");
            command.args(["/C", script]);
            command
        } else {
            let mut command = tokio::process::Command::new("sh");
            command.args(["-c", script]);
            command
        };
        command
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        command.spawn().expect("测试子进程应启动成功")
    }

    /// 快速异常退出（模拟 Runtime 崩溃）：stop_child 应直接回收并带回真实退出码。
    #[tokio::test]
    async fn stop_child_reports_exit_code_of_fast_crash() {
        let mut child = spawn_shell("exit 7");
        let started = Instant::now();
        let outcome = stop_child(&mut child, 40, 25).await;
        assert!(outcome.exited_on_own, "进程自行退出不应被标记为强杀");
        assert_eq!(outcome.exit_code, Some(7), "应保留子进程真实退出码");
        assert!(
            started.elapsed() < Duration::from_secs(5),
            "快速退出不应等满宽限期（实际 {:?}）",
            started.elapsed()
        );
        assert!(matches!(child.try_wait(), Ok(Some(_))), "子进程应已被回收");
    }

    /// 宽限期内自行退出（模拟 Runtime 收到 shutdown 后优雅退出）：不触发强杀。
    #[tokio::test]
    async fn stop_child_waits_for_graceful_exit_within_grace_period() {
        let script = if cfg!(windows) {
            "ping -n 2 127.0.0.1 > nul & exit 0"
        } else {
            "sleep 0.6; exit 0"
        };
        let mut child = spawn_shell(script);
        let started = Instant::now();
        // 宽限 4s（40 × 100ms），进程约 0.6~1s 后自行退出。
        let outcome = stop_child(&mut child, 40, 100).await;
        let elapsed = started.elapsed();
        assert!(outcome.exited_on_own, "宽限期内自行退出不应被强杀");
        assert_eq!(outcome.exit_code, Some(0));
        assert!(
            elapsed >= Duration::from_millis(300),
            "应确实等待过一段宽限"
        );
        assert!(
            elapsed < Duration::from_secs(6),
            "不应等满宽限（实际 {elapsed:?}）"
        );
    }

    /// 卡死不退出的进程：宽限期结束后被强杀并回收，不留下孤儿进程。
    #[tokio::test]
    async fn stop_child_force_kills_when_grace_expires() {
        let script = if cfg!(windows) {
            "ping -n 30 127.0.0.1 > nul"
        } else {
            "sleep 30"
        };
        let mut child = spawn_shell(script);
        let started = Instant::now();
        // 宽限 3 × 50ms = 150ms，远小于进程自身存活时间。
        let outcome = stop_child(&mut child, 3, 50).await;
        let elapsed = started.elapsed();
        assert!(!outcome.exited_on_own, "超时未退出应标记为强制结束");
        assert!(
            elapsed >= Duration::from_millis(140),
            "应等满宽限期再强杀（实际 {elapsed:?}）"
        );
        assert!(
            elapsed < Duration::from_secs(5),
            "强杀应及时完成（实际 {elapsed:?}）"
        );
        assert!(
            matches!(child.try_wait(), Ok(Some(_))),
            "被强杀的子进程应已回收"
        );
    }

    /// 真实替身进程连续崩溃：每轮拉起-退出后调用与生产看护循环相同的决策函数，
    /// 验证退避序列 1/2/4/8/16 s 递增、第 6 次异常退出达到上限返回 Exhausted 并停止重启。
    #[tokio::test]
    async fn crash_loop_with_real_stand_in_processes_exhausts_attempts() {
        let mut proc = DaemonProc::default();
        let mut actions = Vec::new();
        for round in 1..=6 {
            let mut child = spawn_shell("exit 3");
            // 等待真实替身进程退出并回收，拿到真实退出码。
            let mut code = None;
            for _ in 0..200 {
                if let Ok(Some(status)) = child.try_wait() {
                    code = status.code();
                    break;
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
            assert_eq!(code, Some(3), "第 {round} 轮替身进程应异常退出并回收");
            // 模拟看护循环完成回收后的状态：子进程已清空、从未进入健康运行期。
            proc.child = None;
            proc.started_at = None;
            let action = decide_exit_action(&mut proc, false, false, true, Instant::now());
            actions.push(action);
        }
        let expected = vec![
            ExitAction::Retry {
                next_attempt: 1,
                backoff_ms: 1_000,
            },
            ExitAction::Retry {
                next_attempt: 2,
                backoff_ms: 2_000,
            },
            ExitAction::Retry {
                next_attempt: 3,
                backoff_ms: 4_000,
            },
            ExitAction::Retry {
                next_attempt: 4,
                backoff_ms: 8_000,
            },
            ExitAction::Retry {
                next_attempt: 5,
                backoff_ms: 16_000,
            },
            ExitAction::Exhausted,
        ];
        assert_eq!(actions, expected);
        assert_eq!(proc.restart_attempts, MAX_DAEMON_RESTART_ATTEMPTS);
        // 达到上限后继续崩溃仍保持 Exhausted，不再安排第 6 次重启。
        assert_eq!(
            decide_exit_action(&mut proc, false, false, true, Instant::now()),
            ExitAction::Exhausted
        );
    }

    /// 稳定运行超过 30 s 后再次崩溃：重启计数清零，从第 1 次退避重新开始。
    #[tokio::test]
    async fn crash_after_healthy_run_resets_restart_attempts() {
        let mut child = spawn_shell("exit 9");
        let outcome = stop_child(&mut child, 40, 25).await;
        assert_eq!(outcome.exit_code, Some(9));
        let started = Instant::now()
            .checked_sub(Duration::from_secs(HEALTHY_RUN_SECONDS + 1))
            .expect("系统运行时间应大于 31s");
        let mut proc = DaemonProc {
            restart_attempts: 4,
            started_at: Some(started),
            ..Default::default()
        };
        let action = decide_exit_action(&mut proc, false, false, true, Instant::now());
        assert_eq!(
            action,
            ExitAction::Retry {
                next_attempt: 1,
                backoff_ms: 1_000,
            },
            "健康运行超过 30s 后崩溃应清零重启计数"
        );
        assert_eq!(proc.restart_attempts, 1);
    }

    struct NoopSink;

    impl crate::daemon::DaemonEventSink for NoopSink {
        fn emit_state(&self, _state: &crate::models::DaemonState) {}
        fn on_connected(&self) {}
        fn on_message(&self, _message: &crate::models::DaemonMessage) {}
    }

    /// 整条看护事件循环（MockRuntime + 真实子进程 + Tauri 异步运行时计时器）：
    /// 子进程异常退出 → 看护循环回收并记录退出码 → 安排指数退避计时器 → 计时结束触发自动重启。
    #[tokio::test]
    async fn watch_loop_reaps_child_schedules_backoff_and_fires_restart_on_mock_runtime() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        use tauri::test::{MockRuntime, mock_app};

        let app = mock_app();
        let daemon = Arc::new(crate::daemon::DaemonClient::with_sink(
            Arc::new(NoopSink),
            crate::daemon::DaemonTarget::Path("mock-daemon".into()),
            crate::daemon::DaemonAuth::Local,
        ));
        let state = AppState::new(daemon);
        state.connection.lock().unwrap().mode = "local".into();
        {
            let mut proc = state.daemon_proc.lock().unwrap();
            proc.spawn_id = 7;
            proc.started_at = None;
            proc.restart_attempts = 0;
            proc.child = Some(spawn_shell("exit 3"));
        }
        app.manage(state);

        let restarted = Arc::new(AtomicUsize::new(0));
        let backoffs = Arc::new(Mutex::new(Vec::<u64>::new()));
        let restarted_for_timer = restarted.clone();
        let backoffs_for_timer = backoffs.clone();
        let scheduler =
            move |_app: AppHandle<MockRuntime>, scheduled_spawn_id: u64, backoff_ms: u64| {
                assert_eq!(scheduled_spawn_id, 7);
                backoffs_for_timer.lock().unwrap().push(backoff_ms);
                let restarted = restarted_for_timer.clone();
                tauri::async_runtime::spawn(async move {
                    tokio::time::sleep(Duration::from_millis(backoff_ms)).await;
                    restarted.fetch_add(1, Ordering::SeqCst);
                })
            };

        let watch_started = Instant::now();
        let watcher =
            tauri::async_runtime::spawn(watch_daemon_exit_loop(app.handle().clone(), 7, scheduler));

        let mut scheduled = false;
        for _ in 0..100 {
            if !backoffs.lock().unwrap().is_empty() {
                scheduled = true;
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert!(scheduled, "看护循环应检测到子进程退出并安排重启计时器");
        assert_eq!(*backoffs.lock().unwrap(), vec![1_000], "首次崩溃退避 1s");

        {
            let state = app.state::<AppState>();
            let proc = state.daemon_proc.lock().unwrap();
            assert!(proc.child.is_none(), "退出子进程应已被回收");
            assert_eq!(proc.last_exit_code, Some(3));
            assert_eq!(proc.restart_attempts, 1);
            assert!(proc.restart_timer.is_some(), "重启计时器句柄应已记录");
        }
        tokio::time::timeout(Duration::from_secs(2), watcher)
            .await
            .expect("安排重启后看护循环应返回")
            .unwrap();

        let deadline = Instant::now() + Duration::from_secs(3);
        while restarted.load(Ordering::SeqCst) == 0 && Instant::now() < deadline {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
        assert_eq!(
            restarted.load(Ordering::SeqCst),
            1,
            "退避计时结束后应触发自动重启回调"
        );
        let elapsed = watch_started.elapsed();
        assert!(
            elapsed >= Duration::from_millis(900),
            "应等待约 1s 退避后再重启（实际 {elapsed:?}）"
        );
    }
}
