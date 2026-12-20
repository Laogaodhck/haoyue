//! 系统托盘：显示主窗口 / 新建任务 / 产物中心 / 最近会话 / 暂停与恢复计划任务 / 退出。
//!
//! 菜单包含实时数据（最近会话、计划任务状态），由后台看门狗按脏标记
//! （500ms 防抖 + 1s 最小间隔）即时重建菜单，并以 60 秒兜底定时刷新。

use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::Duration;

use serde_json::{json, Value};
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Manager, Wry};

use crate::notify::show_notification;
use crate::state::{main_window, send_app_action, show_main_window, AppState};

const TRAY_ID: &str = "main";

static LAST_REFRESH_MS: AtomicU64 = AtomicU64::new(0);
/// 最近一次标记「托盘菜单需要刷新」的时间戳（毫秒，0 表示无待处理变更）。
static DIRTY_AT_MS: AtomicU64 = AtomicU64::new(0);

/// 脏标记合并窗口：事件后等待这么久再刷新，合并同一轮里连续到达的多个事件。
const DIRTY_DEBOUNCE_MS: u64 = 500;
/// 两次重建菜单的最小间隔，避免重建风暴。
const MIN_REFRESH_INTERVAL_MS: u64 = 1_000;
/// 看门狗轮询周期。
const WATCHDOG_TICK_MS: u64 = 250;
/// 兜底定时刷新周期（最近会话的 `updatedAt` 等未必伴随事件）。
const PERIODIC_REFRESH_SECS: u64 = 60;

fn paused_schedules_file() -> PathBuf {
    crate::paths::user_data_dir().join("paused-schedules.json")
}

fn read_paused_schedules() -> Vec<String> {
    let Ok(text) = fs::read_to_string(paused_schedules_file()) else {
        return Vec::new();
    };
    match serde_json::from_str::<Value>(&text) {
        Ok(Value::Array(items)) => items
            .into_iter()
            .filter_map(|item| item.as_str().map(|text| text.to_string()))
            .collect(),
        _ => Vec::new(),
    }
}

fn write_paused_schedules(ids: &[String]) {
    let payload = if ids.is_empty() {
        "[]\n".to_string()
    } else {
        format!(
            "{}\n",
            serde_json::to_string_pretty(ids).unwrap_or_else(|_| "[]".into())
        )
    };
    if let Some(parent) = paused_schedules_file().parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(paused_schedules_file(), payload);
}

struct TraySessionRow {
    id: Option<String>,
    title: Option<String>,
    updated_at: Option<String>,
}

fn parse_session_rows(data: &str, collected: &mut Vec<TraySessionRow>) {
    let Ok(Value::Array(items)) = serde_json::from_str::<Value>(data) else {
        return;
    };
    for item in items {
        let Some(object) = item.as_object() else {
            continue;
        };
        collected.push(TraySessionRow {
            id: object.get("id").and_then(Value::as_str).map(str::to_string),
            title: object
                .get("title")
                .and_then(Value::as_str)
                .map(str::to_string),
            updated_at: object
                .get("updatedAt")
                .and_then(Value::as_str)
                .map(str::to_string),
        });
    }
}

async fn recent_tray_sessions(app: &AppHandle) -> Vec<TraySessionRow> {
    let daemon = app.state::<AppState>().daemon.clone();
    let mut collected: Vec<TraySessionRow> = Vec::new();

    if let Ok(response) = daemon
        .request(
            "session.list",
            json!({ "global": true, "includeArchived": false }),
            Some(5_000),
        )
        .await
    {
        parse_session_rows(&response.data, &mut collected);
    }

    if let Ok(response) = daemon.request("project.list", json!({}), Some(5_000)).await {
        if let Ok(Value::Array(projects)) = serde_json::from_str::<Value>(&response.data) {
            for project in projects.into_iter().take(8) {
                let Some(path) = project.get("path").and_then(Value::as_str) else {
                    continue;
                };
                if let Ok(sessions) = daemon
                    .request(
                        "session.list",
                        json!({ "workspace": path, "includeArchived": false }),
                        Some(5_000),
                    )
                    .await
                {
                    parse_session_rows(&sessions.data, &mut collected);
                }
            }
        }
    }

    let mut seen = std::collections::HashSet::new();
    collected.retain(|row| match &row.id {
        Some(id) => seen.insert(id.clone()),
        None => false,
    });
    collected.sort_by(|left, right| {
        let a = left.updated_at.clone().unwrap_or_default();
        let b = right.updated_at.clone().unwrap_or_default();
        b.cmp(&a)
    });
    collected.truncate(5);
    collected
}

async fn pause_all_schedules(app: &AppHandle) {
    let daemon = app.state::<AppState>().daemon.clone();
    let result: Result<(), String> = async {
        let response = daemon
            .request("schedule.list", json!({}), Some(8_000))
            .await
            .map_err(|error| error.message)?;
        let rows =
            serde_json::from_str::<Value>(&response.data).map_err(|error| error.to_string())?;
        let enabled_ids: Vec<String> = match rows {
            Value::Array(items) => items
                .into_iter()
                .filter_map(|item| {
                    let object = item.as_object()?;
                    if object.get("enabled").and_then(Value::as_bool) == Some(false) {
                        return None;
                    }
                    object.get("id").and_then(Value::as_str).map(str::to_string)
                })
                .collect(),
            _ => Vec::new(),
        };
        if enabled_ids.is_empty() {
            show_notification(app, "计划任务", "当前没有处于启用状态的计划任务");
            return Ok(());
        }
        let mut paused: Vec<String> = Vec::new();
        for id in enabled_ids {
            if daemon
                .request("schedule.toggle", json!({ "id": id }), Some(8_000))
                .await
                .is_ok()
            {
                paused.push(id);
            }
        }
        let mut merged = read_paused_schedules();
        for id in &paused {
            if !merged.contains(id) {
                merged.push(id.clone());
            }
        }
        write_paused_schedules(&merged);
        show_notification(
            app,
            "计划任务已暂停",
            &format!("已暂停 {} 个计划任务，可从托盘菜单恢复", paused.len()),
        );
        Ok(())
    }
    .await;
    if let Err(error) = result {
        show_notification(app, "暂停计划任务失败", &error);
    }
}

async fn resume_paused_schedules(app: &AppHandle) {
    let paused = read_paused_schedules();
    if paused.is_empty() {
        show_notification(app, "计划任务", "没有由托盘暂停的计划任务需要恢复");
        return;
    }
    let daemon = app.state::<AppState>().daemon.clone();
    let mut resumed = 0usize;
    for id in &paused {
        if daemon
            .request("schedule.toggle", json!({ "id": id }), Some(8_000))
            .await
            .is_ok()
        {
            resumed += 1;
        }
    }
    write_paused_schedules(&[]);
    show_notification(
        app,
        "计划任务已恢复",
        &format!("已恢复 {resumed} 个计划任务"),
    );
}

fn truncate_title(title: &str) -> String {
    let collapsed = title.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed.chars().take(36).collect()
}

async fn build_tray_menu(app: &AppHandle) -> Option<Menu<Wry>> {
    // 先完成全部异步请求：菜单项（dyn IsMenuItem 不含 Send 约束）不能跨 await 持有。
    let sessions = recent_tray_sessions(app).await;
    let separator = || PredefinedMenuItem::separator(app).ok();
    let item = |id: &str, text: &str, enabled: bool| {
        MenuItem::with_id(app, id.to_string(), text, enabled, None::<&str>).ok()
    };

    let mut items: Vec<Box<dyn tauri::menu::IsMenuItem<Wry>>> = Vec::new();
    if let Some(entry) = item("show-main", "显示主窗口", true) {
        items.push(Box::new(entry));
    }
    if let Some(entry) = item("new-task", "新建任务", true) {
        items.push(Box::new(entry));
    }
    if let Some(entry) = item("open-assets", "产物中心", true) {
        items.push(Box::new(entry));
    }
    if let Some(entry) = separator() {
        items.push(Box::new(entry));
    }

    if !sessions.is_empty() {
        if let Some(heading) = item("recent-sessions-heading", "最近会话", false) {
            items.push(Box::new(heading));
        }
        for session in sessions {
            let Some(id) = session.id.as_deref().filter(|id| !id.is_empty()) else {
                continue;
            };
            let raw_title = session.title.unwrap_or_default();
            let title = if raw_title.trim().is_empty() {
                "未命名任务".to_string()
            } else {
                raw_title
            };
            if let Some(entry) = item(&format!("session:{id}"), &truncate_title(&title), true) {
                items.push(Box::new(entry));
            }
        }
        if let Some(entry) = separator() {
            items.push(Box::new(entry));
        }
    }

    if let Some(entry) = item("pause-schedules", "暂停全部计划任务", true) {
        items.push(Box::new(entry));
    }
    if let Some(entry) = item("resume-schedules", "恢复已暂停的计划任务", true) {
        items.push(Box::new(entry));
    }
    if let Some(entry) = separator() {
        items.push(Box::new(entry));
    }
    if let Some(entry) = item("exit", "退出", true) {
        items.push(Box::new(entry));
    }

    let refs: Vec<&dyn tauri::menu::IsMenuItem<Wry>> =
        items.iter().map(|entry| entry.as_ref()).collect();
    Menu::with_items(app, &refs).ok()
}

/// 重建并应用托盘菜单（实时最近会话）。
pub async fn refresh_tray_menu(app: &AppHandle) {
    LAST_REFRESH_MS.store(crate::util::now_millis() as u64, Ordering::SeqCst);
    if let Some(menu) = build_tray_menu(app).await {
        if let Some(tray) = app.tray_by_id(TRAY_ID) {
            let _ = tray.set_menu(Some(menu));
        }
    }
}

/// 会话/计划任务状态变化后标记托盘菜单为脏；由后台看门狗合并后刷新。
///
/// 旧实现每次调用都 spawn 一个 800ms 定时器，被 1.5s 节流拦下时直接丢弃，
/// 导致最后一次变更可能一直等到 60s 定时刷新才生效。现在只写入时间戳，
/// 看门狗在 `DIRTY_DEBOUNCE_MS` 后必然刷新（最小间隔 `MIN_REFRESH_INTERVAL_MS`）。
pub fn mark_dirty(_app: &AppHandle) {
    DIRTY_AT_MS.store(crate::util::now_millis() as u64, Ordering::SeqCst);
}

/// 看门狗单步决策：返回 true 表示本轮应重建托盘菜单。
///
/// `now_ms`/`last_refresh_ms` 为 0 表示尚未刷新过。
fn should_refresh_tray(dirty_at_ms: u64, now_ms: u64, last_refresh_ms: u64) -> bool {
    if dirty_at_ms == 0 {
        return false;
    }
    if now_ms.saturating_sub(dirty_at_ms) < DIRTY_DEBOUNCE_MS {
        return false;
    }
    if last_refresh_ms != 0 && now_ms.saturating_sub(last_refresh_ms) < MIN_REFRESH_INTERVAL_MS {
        return false;
    }
    true
}

fn handle_menu_event(app: &AppHandle, id: &str) {
    match id {
        "show-main" => show_main_window(app),
        "new-task" => send_app_action(app, json!({ "type": "new-task" })),
        "open-assets" => send_app_action(app, json!({ "type": "open-assets" })),
        "pause-schedules" => {
            let app_handle = app.clone();
            tauri::async_runtime::spawn(async move { pause_all_schedules(&app_handle).await });
        }
        "resume-schedules" => {
            let app_handle = app.clone();
            tauri::async_runtime::spawn(async move { resume_paused_schedules(&app_handle).await });
        }
        "exit" => {
            crate::state::shutdown_and_exit(app.clone());
        }
        other => {
            if let Some(session_id) = other.strip_prefix("session:") {
                if !session_id.is_empty() {
                    send_app_action(
                        app,
                        json!({ "type": "open-session", "sessionId": session_id }),
                    );
                }
            }
        }
    }
}

/// 创建托盘图标（setup 主线程调用一次），并启动周期性菜单刷新。
pub fn create_tray(app: &AppHandle) {
    let Ok(menu) = Menu::with_items(
        app,
        &[
            &MenuItem::with_id(app, "show-main", "显示主窗口", true, None::<&str>).unwrap(),
            &MenuItem::with_id(app, "new-task", "新建任务", true, None::<&str>).unwrap(),
            &MenuItem::with_id(app, "open-assets", "产物中心", true, None::<&str>).unwrap(),
            &PredefinedMenuItem::separator(app).unwrap(),
            &MenuItem::with_id(
                app,
                "pause-schedules",
                "暂停全部计划任务",
                true,
                None::<&str>,
            )
            .unwrap(),
            &MenuItem::with_id(
                app,
                "resume-schedules",
                "恢复已暂停的计划任务",
                true,
                None::<&str>,
            )
            .unwrap(),
            &PredefinedMenuItem::separator(app).unwrap(),
            &MenuItem::with_id(app, "exit", "退出", true, None::<&str>).unwrap(),
        ],
    ) else {
        eprintln!("[tray] 初始化托盘菜单失败，已跳过系统托盘");
        return;
    };

    let mut builder = TrayIconBuilder::with_id(TRAY_ID)
        .tooltip("Haoyue（浩玥）")
        .menu(&menu)
        .show_menu_on_left_click(false)
        .on_menu_event(|app, event| {
            handle_menu_event(app, event.id().as_ref());
        })
        .on_tray_icon_event(|tray, event| match event {
            TrayIconEvent::Click {
                button: MouseButton::Left,
                button_state: MouseButtonState::Up,
                ..
            }
            | TrayIconEvent::DoubleClick {
                button: MouseButton::Left,
                ..
            } => {
                show_main_window(tray.app_handle());
            }
            _ => {}
        });
    if let Some(icon) = app.default_window_icon() {
        builder = builder.icon(icon.clone());
    }
    if let Err(error) = builder.build(app) {
        eprintln!("[tray] 创建系统托盘失败（已跳过）：{error}");
        return;
    }

    // 单一后台看门狗：250ms 轮询脏标记（500ms 防抖 + 1s 最小间隔），
    // 同时保留 60s 兜底刷新，覆盖不伴随事件的会话标题/时间变化。
    let app_handle = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(2_000)).await;
        DIRTY_AT_MS.store(0, Ordering::SeqCst);
        refresh_tray_menu(&app_handle).await;
        let mut last_periodic = std::time::Instant::now();
        loop {
            tokio::time::sleep(Duration::from_millis(WATCHDOG_TICK_MS)).await;
            if last_periodic.elapsed() >= Duration::from_secs(PERIODIC_REFRESH_SECS) {
                DIRTY_AT_MS.store(0, Ordering::SeqCst);
                refresh_tray_menu(&app_handle).await;
                last_periodic = std::time::Instant::now();
                continue;
            }
            let now_ms = crate::util::now_millis() as u64;
            let dirty_at = DIRTY_AT_MS.load(Ordering::SeqCst);
            let last_refresh = LAST_REFRESH_MS.load(Ordering::SeqCst);
            if !should_refresh_tray(dirty_at, now_ms, last_refresh) {
                continue;
            }
            // 清除本次已消费的脏标记；若等待期间有新事件写入则保留其时间戳，
            // 下一轮（越过最小间隔后）会再次刷新。
            let _ = DIRTY_AT_MS.compare_exchange(dirty_at, 0, Ordering::SeqCst, Ordering::SeqCst);
            refresh_tray_menu(&app_handle).await;
        }
    });
}

#[allow(dead_code)]
pub fn has_main_window(app: &AppHandle) -> bool {
    main_window(app).is_some()
}

#[cfg(test)]
mod tests {
    use super::should_refresh_tray;

    #[test]
    fn dirty_refresh_waits_for_debounce_and_min_interval() {
        // 无脏标记永不刷新
        assert!(!should_refresh_tray(0, 10_000, 0));
        // 刚标记 100ms：处于防抖窗口
        assert!(!should_refresh_tray(10_000, 10_100, 0));
        // 防抖满 500ms 且从未刷新过：立即刷新
        assert!(should_refresh_tray(10_000, 10_500, 0));
        // 距上次刷新不足 1s：继续等待
        assert!(!should_refresh_tray(10_000, 10_800, 10_000));
        // 距上次刷新满 1s：刷新（不会丢尾，最多等 1s 而非 60s）
        assert!(should_refresh_tray(10_000, 11_000, 10_000));
        // 防抖窗口内的新事件不会提前触发
        assert!(!should_refresh_tray(20_000, 20_300, 19_000));
        // 连续事件合并：只按最后一次时间戳 + 防抖计算
        assert!(!should_refresh_tray(20_000, 20_400, 19_000));
        assert!(should_refresh_tray(20_000, 20_500, 19_000));
    }
}
