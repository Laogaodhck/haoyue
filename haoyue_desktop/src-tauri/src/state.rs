//! 全局应用状态与主窗口/应用动作辅助函数。

use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Instant;

use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::accel::AccelState;
use crate::approval::ApprovalPayload;
use crate::daemon::DaemonClient;
use crate::models::{ConnectionSettings, ShortcutBindingState, UpdateCheckResult};
use crate::overlay::OverlayState;
use crate::shortcuts::HotkeyRegistry;
use crate::supervisor::DaemonProc;
use crate::updates::UpdateManagerState;
use crate::web_guard::WebRule;

pub struct AppState {
    #[allow(dead_code)]
    pub app: AppHandle,
    pub daemon: Arc<DaemonClient>,
    pub connection: Mutex<ConnectionSettings>,
    pub page_loaded: AtomicBool,
    pub pending_actions: Mutex<Vec<Value>>,
    pub is_quitting: AtomicBool,
    pub start_hidden: bool,
    pub daemon_proc: Mutex<DaemonProc>,
    pub updates: Mutex<UpdateManagerState>,
    /// 本地模型 GPU 加速扩展（CUDA 12）状态。
    pub accel: Mutex<AccelState>,
    pub update_cache: Mutex<Option<(Instant, UpdateCheckResult)>>,
    pub shortcuts: Mutex<Vec<ShortcutBindingState>>,
    pub hotkeys: Mutex<HotkeyRegistry>,
    pub asset_watchers: Mutex<HashMap<String, notify::RecommendedWatcher>>,
    pub asset_watch_timer: Mutex<Option<tauri::async_runtime::JoinHandle<()>>>,
    pub web_rules: Mutex<Vec<WebRule>>,
    pub overlay: Mutex<OverlayState>,
    /// 审批弹窗当前展示的待审批内容（无待处理时为 None）。
    pub approval: Mutex<Option<ApprovalPayload>>,
    /// 内置浏览器的原生子 WebView 状态（历史栈 / 上报的边界）。
    pub browser: Mutex<crate::browser::BrowserState>,
}

impl AppState {
    pub fn new(app: AppHandle, daemon: Arc<DaemonClient>) -> Self {
        let start_hidden = std::env::args().any(|arg| arg == "--hidden");
        let connection = crate::connection::read_connection_settings(
            &crate::paths::user_data_dir().join("connection.json"),
        );
        let updates = crate::updates::initial_state();
        Self {
            app,
            daemon,
            connection: Mutex::new(connection),
            page_loaded: AtomicBool::new(false),
            pending_actions: Mutex::new(Vec::new()),
            is_quitting: AtomicBool::new(false),
            start_hidden,
            daemon_proc: Mutex::new(DaemonProc::default()),
            updates: Mutex::new(updates),
            accel: Mutex::new(crate::accel::initial_state()),
            update_cache: Mutex::new(None),
            shortcuts: Mutex::new(crate::shortcuts::initial_states()),
            hotkeys: Mutex::new(HotkeyRegistry::default()),
            asset_watchers: Mutex::new(HashMap::new()),
            asset_watch_timer: Mutex::new(None),
            web_rules: Mutex::new(Vec::new()),
            overlay: Mutex::new(OverlayState::default()),
            approval: Mutex::new(None),
            browser: Mutex::new(crate::browser::BrowserState::default()),
        }
    }
}

pub fn main_window(app: &AppHandle) -> Option<tauri::WebviewWindow> {
    app.get_webview_window("main")
}

pub fn show_main_window(app: &AppHandle) {
    let Some(window) = main_window(app) else {
        return;
    };
    if window.is_minimized().unwrap_or(false) {
        let _ = window.unminimize();
    }
    if !window.is_visible().unwrap_or(false) {
        let _ = window.show();
    }
    let _ = window.set_focus();
}

pub fn toggle_main_window(app: &AppHandle) {
    let Some(window) = main_window(app) else {
        return;
    };
    let visible = window.is_visible().unwrap_or(false);
    let focused = window.is_focused().unwrap_or(false);
    if visible && focused {
        let _ = window.hide();
    } else {
        show_main_window(app);
    }
}

/// 主进程 → 渲染进程的应用级动作：必先展示主窗口。
/// 页面尚未加载完成时先入队，待前端就绪后统一补发，避免事件丢失。
pub fn send_app_action(app: &AppHandle, action: Value) {
    show_main_window(app);
    let state = app.state::<AppState>();
    if state.page_loaded.load(Ordering::SeqCst) {
        let _ = app.emit("app:action", action);
    } else {
        state.pending_actions.lock().unwrap().push(action);
    }
}

pub fn flush_pending_actions(app: &AppHandle) {
    let state = app.state::<AppState>();
    state.page_loaded.store(true, Ordering::SeqCst);
    let pending: Vec<Value> = {
        let mut queue = state.pending_actions.lock().unwrap();
        std::mem::take(&mut *queue)
    };
    for action in pending {
        let _ = app.emit("app:action", action);
    }
}

/// 退出应用：先优雅停掉受管 Runtime，再退出进程。
pub fn shutdown_and_exit(app: AppHandle) {
    {
        let state = app.state::<AppState>();
        if state.is_quitting.swap(true, Ordering::SeqCst) {
            return;
        }
    }
    tauri::async_runtime::spawn(async move {
        crate::supervisor::stop_managed_daemon(&app).await;
        crate::overlay::destroy_overlay(&app);
        app.exit(0);
    });
}
