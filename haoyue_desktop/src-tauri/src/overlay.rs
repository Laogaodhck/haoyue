//! 电脑操作浮层：AI 操作桌面期间在主屏顶部展示不拦截鼠标的提示浮层，
//! 按 Esc 立即取消当前会话的电脑操作（与 `src/main/computer-overlay.ts` 行为对齐）。

use serde_json::json;
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::state::AppState;

pub const OVERLAY_LABEL: &str = "computer-overlay";

#[derive(Default)]
pub struct OverlayState {
    pub window: Option<WebviewWindow>,
    pub active: bool,
    pub session_id: Option<String>,
    pub hide_timer: Option<tauri::async_runtime::JoinHandle<()>>,
}

fn clear_hide_timer(state: &AppState) {
    let mut overlay = state.overlay.lock().unwrap();
    if let Some(timer) = overlay.hide_timer.take() {
        timer.abort();
    }
}

fn ensure_overlay_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(existing) = app.get_webview_window(OVERLAY_LABEL) {
        return Some(existing);
    }
    let (mut x, mut y, mut width, mut height) = (0.0_f64, 0.0_f64, 1920.0_f64, 1080.0_f64);
    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor();
        x = monitor.position().x as f64 / scale;
        y = monitor.position().y as f64 / scale;
        width = monitor.size().width as f64 / scale;
        height = monitor.size().height as f64 / scale;
    }
    let builder =
        WebviewWindowBuilder::new(app, OVERLAY_LABEL, WebviewUrl::App("overlay.html".into()))
            .title("Haoyue Overlay")
            .position(x, y)
            .inner_size(width, height)
            .transparent(true)
            .decorations(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .focused(false)
            .resizable(false)
            .shadow(false)
            .visible(false);
    // 自动化运行时与主窗口共用同一份 WebView2 调试参数，避免 EnvironmentOptions 不一致导致创建失败。
    #[cfg(windows)]
    let builder = match crate::paths::automation_browser_args() {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };
    let window = builder.build();
    match window {
        Ok(window) => {
            // 不拦截鼠标、不抢焦点：浮层只是给用户看的提示层。
            let _ = window.set_ignore_cursor_events(true);
            let _ = window.set_focusable(false);
            Some(window)
        }
        Err(error) => {
            eprintln!("[overlay] 创建电脑操作浮层失败: {error}");
            None
        }
    }
}

pub fn show_overlay(app: &AppHandle, session_id: Option<String>) {
    let state = app.state::<AppState>();
    clear_hide_timer(&state);
    {
        let mut overlay = state.overlay.lock().unwrap();
        overlay.active = true;
        overlay.session_id = session_id.clone();
    }
    let Some(window) = ensure_overlay_window(app) else {
        return;
    };
    let _ = window.set_always_on_top(true);
    let _ = app.emit_to(OVERLAY_LABEL, "overlay:active", true);
    if !window.is_visible().unwrap_or(false) {
        let _ = window.show();
    }
    {
        let mut overlay = state.overlay.lock().unwrap();
        overlay.window = Some(window);
    }
    register_escape_hotkey(app, session_id);
}

fn register_escape_hotkey(app: &AppHandle, session_id: Option<String>) {
    crate::shortcuts::set_escape_hotkey(app, true, session_id);
}

fn unregister_escape_hotkey(app: &AppHandle) {
    crate::shortcuts::set_escape_hotkey(app, false, None);
}

/// Esc 被按下：立即收起浮层并向 Runtime 发送取消请求。
pub fn handle_escape_pressed(app: &AppHandle) {
    let state = app.state::<AppState>();
    let session_id = {
        let registry = state.hotkeys.lock().unwrap();
        let shared = registry.escape_session.clone();
        drop(registry);
        let current = shared.lock().unwrap().clone();
        current
    };
    hide_overlay(app, true);
    if let Some(session_id) = session_id {
        let daemon = state.daemon.clone();
        tauri::async_runtime::spawn(async move {
            let _ = daemon
                .request(
                    "agent.cancel",
                    json!({ "sessionId": session_id }),
                    Some(5_000),
                )
                .await;
        });
    }
}

/// `immediate=false` 时走 340ms 淡出，再隐藏（对齐 Electron 版）。
pub fn hide_overlay(app: &AppHandle, immediate: bool) {
    let state = app.state::<AppState>();
    clear_hide_timer(&state);
    {
        let mut overlay = state.overlay.lock().unwrap();
        overlay.active = false;
        overlay.session_id = None;
    }
    unregister_escape_hotkey(app);
    let _ = app.emit_to(OVERLAY_LABEL, "overlay:active", false);
    let window = app.get_webview_window(OVERLAY_LABEL);
    let Some(window) = window else {
        return;
    };
    if immediate {
        let _ = window.hide();
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(340)).await;
        let _ = window.hide();
    });
}

/// 延迟 900ms 隐藏：给「电脑操作收尾」留出结束动画时间。
/// 若浮层已经进入新的激活周期（timer 被替换）则本次隐藏自然作废。
pub fn schedule_hide_overlay(app: &AppHandle) {
    let state = app.state::<AppState>();
    clear_hide_timer(&state);
    let app_handle = app.clone();
    let timer = tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(900)).await;
        let state = app_handle.state::<AppState>();
        let still_inactive = {
            let mut overlay = state.overlay.lock().unwrap();
            if overlay.active {
                false
            } else {
                overlay.hide_timer = None;
                true
            }
        };
        if still_inactive {
            if let Some(window) = app_handle.get_webview_window(OVERLAY_LABEL) {
                let _ = window.hide();
            }
        }
    });
    state.overlay.lock().unwrap().hide_timer = Some(timer);
}

pub fn destroy_overlay(app: &AppHandle) {
    let state = app.state::<AppState>();
    clear_hide_timer(&state);
    unregister_escape_hotkey(app);
    {
        let mut overlay = state.overlay.lock().unwrap();
        overlay.active = false;
        overlay.session_id = None;
        overlay.window = None;
    }
    if let Some(window) = app.get_webview_window(OVERLAY_LABEL) {
        let _ = window.close();
    }
}

pub fn is_overlay_active(app: &AppHandle) -> bool {
    app.state::<AppState>().overlay.lock().unwrap().active
}

pub fn overlay_session(app: &AppHandle) -> Option<String> {
    app.state::<AppState>()
        .overlay
        .lock()
        .unwrap()
        .session_id
        .clone()
}
