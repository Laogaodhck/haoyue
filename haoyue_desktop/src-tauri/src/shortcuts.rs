//! 全局快捷键：显示/隐藏窗口、新建任务、截图提问、产物中心，以及浮层激活期的 Esc 取消。
//!
//! 绑定持久化在 `userData/shortcuts.json`（与 Electron 版同一份文件），
//! 键位串与 Electron Accelerator 写法一致（如 `Control+Alt+Space`）。
//!
//! 实现说明：`global_hotkey::GlobalHotKeyManager` 在 Windows 上持有窗口句柄（非 Send），
//! 不能放进 Tauri 的全局状态；因此由一条专属线程独占管理器，其他线程通过通道下发
//! 「重注册 / 开关 Esc」指令，热键事件回调再转回应用动作。

use std::collections::HashMap;
use std::fs;
use std::str::FromStr;
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::Duration;

use global_hotkey::hotkey::{Code, HotKey};
use global_hotkey::{GlobalHotKeyEvent, GlobalHotKeyManager, HotKeyState};
use serde_json::{Value, json};
use tauri::{AppHandle, Manager};

use crate::models::ShortcutBindingState;
use crate::notify::show_notification;
use crate::state::{AppState, send_app_action};

#[allow(dead_code)]
pub const SHORTCUT_IDS: [&str; 5] = [
    "toggle-window",
    "new-task",
    "screenshot",
    "open-assets",
    "ask-selection",
];

fn shortcut_defs() -> [(&'static str, &'static str, &'static str); 5] {
    [
        ("toggle-window", "显示 / 隐藏窗口", "Control+Alt+Space"),
        ("new-task", "新建任务", "Control+Alt+N"),
        ("screenshot", "截图提问", "Control+Alt+Shift+S"),
        ("open-assets", "产物中心", "Control+Alt+A"),
        ("ask-selection", "划词提问", "Control+Alt+Q"),
    ]
}

fn def_for(id: &str) -> (&'static str, &'static str) {
    for (def_id, label, default_accelerator) in shortcut_defs() {
        if def_id == id {
            return (label, default_accelerator);
        }
    }
    ("快捷键", "")
}

pub fn initial_states() -> Vec<ShortcutBindingState> {
    shortcut_defs()
        .iter()
        .map(|(id, label, default_accelerator)| ShortcutBindingState {
            id: id.to_string(),
            label: label.to_string(),
            accelerator: default_accelerator.to_string(),
            default_accelerator: default_accelerator.to_string(),
            registered: false,
            error: None,
        })
        .collect()
}

fn prefs_file() -> std::path::PathBuf {
    crate::paths::user_data_dir().join("shortcuts.json")
}

fn read_shortcut_prefs() -> HashMap<String, String> {
    let mut result = HashMap::new();
    let Ok(text) = fs::read_to_string(prefs_file()) else {
        return result;
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&text) else {
        return result;
    };
    for (id, _, _) in shortcut_defs() {
        if let Some(accelerator) = map.get(id).and_then(Value::as_str) {
            result.insert(id.to_string(), accelerator.trim().to_string());
        }
    }
    result
}

fn write_shortcut_prefs(accelerators: &HashMap<String, String>) {
    let mut map = serde_json::Map::new();
    for (id, _, _) in shortcut_defs() {
        if let Some(accelerator) = accelerators.get(id) {
            map.insert(id.to_string(), Value::String(accelerator.clone()));
        }
    }
    if let Some(parent) = prefs_file().parent() {
        let _ = fs::create_dir_all(parent);
    }
    let _ = fs::write(
        prefs_file(),
        format!(
            "{}\n",
            serde_json::to_string_pretty(&Value::Object(map)).unwrap_or_default()
        ),
    );
}

/// 存在全局状态里的热键视图（不含任何非 Send 的原生管理器句柄）。
pub struct HotkeyRegistry {
    /// 电脑操作浮层激活期间按 Esc 要取消的会话 id（热键线程处理 Esc 时读取）。
    pub escape_session: Arc<Mutex<Option<String>>>,
}

impl Default for HotkeyRegistry {
    fn default() -> Self {
        Self {
            escape_session: Arc::new(Mutex::new(None)),
        }
    }
}

enum HotkeyCommand {
    /// 按给定 (id, accelerator) 列表重注册全部快捷键，回传每个绑定的最终状态。
    Apply {
        entries: Vec<(String, String)>,
        reply: Sender<Vec<ShortcutBindingState>>,
    },
    /// 启用/停用浮层激活期的全局 Esc 热键。
    SetEscape { enabled: bool },
}

static HOTKEY_TX: OnceLock<Mutex<Option<Sender<HotkeyCommand>>>> = OnceLock::new();

fn send_command(command: HotkeyCommand) -> bool {
    let Some(lock) = HOTKEY_TX.get() else {
        return false;
    };
    let sender = lock.lock().unwrap().clone();
    match sender {
        Some(sender) => sender.send(command).is_ok(),
        None => false,
    }
}

fn run_action(app: &AppHandle, action: &str) {
    match action {
        "toggle-window" => crate::state::toggle_main_window(app),
        "new-task" => send_app_action(app, json!({ "type": "new-task" })),
        "open-assets" => send_app_action(app, json!({ "type": "open-assets" })),
        "screenshot" => {
            let app_handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let path = tauri::async_runtime::spawn_blocking(
                    crate::screenshot::capture_screenshot_to_file,
                )
                .await;
                match path {
                    Ok(Ok(file)) => send_app_action(
                        &app_handle,
                        json!({ "type": "screenshot", "path": file.to_string_lossy() }),
                    ),
                    Ok(Err(error)) => show_notification(&app_handle, "截图提问失败", &error),
                    Err(error) => {
                        show_notification(&app_handle, "截图提问失败", &error.to_string())
                    }
                }
            });
        }
        "ask-selection" => {
            let app_handle = app.clone();
            tauri::async_runtime::spawn(async move {
                let result =
                    tauri::async_runtime::spawn_blocking(crate::selection::capture_selected_text)
                        .await;
                match result {
                    Ok(Ok(text)) if !text.trim().is_empty() => send_app_action(
                        &app_handle,
                        json!({ "type": "ask-selection", "text": text }),
                    ),
                    Ok(Ok(_)) => show_notification(
                        &app_handle,
                        "划词提问",
                        "未检测到选中文字，请先在目标应用中选中文字再按快捷键",
                    ),
                    Ok(Err(error)) => show_notification(&app_handle, "划词提问失败", &error),
                    Err(error) => {
                        show_notification(&app_handle, "划词提问失败", &error.to_string())
                    }
                }
            });
        }
        _ => {}
    }
}

fn build_binding(
    id: &str,
    accelerator: &str,
    registered: bool,
    error: Option<String>,
) -> ShortcutBindingState {
    let (label, default_accelerator) = def_for(id);
    ShortcutBindingState {
        id: id.to_string(),
        label: label.to_string(),
        accelerator: accelerator.to_string(),
        default_accelerator: default_accelerator.to_string(),
        registered,
        error,
    }
}

fn hotkey_thread(app: AppHandle, rx: Receiver<HotkeyCommand>) {
    let manager = match GlobalHotKeyManager::new() {
        Ok(manager) => manager,
        Err(error) => {
            eprintln!("[shortcuts] 全局快捷键初始化不可用: {error}");
            // 管理器不可用：后续指令全部回「不支持」，避免调用方干等。
            while let Ok(command) = rx.recv() {
                if let HotkeyCommand::Apply { entries, reply } = command {
                    let states = entries
                        .iter()
                        .map(|(id, accelerator)| {
                            build_binding(
                                id,
                                accelerator,
                                false,
                                Some("当前系统不支持全局快捷键".into()),
                            )
                        })
                        .collect();
                    let _ = reply.send(states);
                }
            }
            return;
        }
    };

    // 热键 id → 快捷键动作 id；Esc 单独记录。
    let binding_table: Arc<Mutex<HashMap<u32, String>>> = Arc::new(Mutex::new(HashMap::new()));
    let escape_hotkey: Arc<Mutex<Option<HotKey>>> = Arc::new(Mutex::new(None));
    {
        let handle = app.clone();
        let escape = escape_hotkey.clone();
        let table_for_events = binding_table.clone();
        // 通过事件回调分发按键：Pressed 才触发，Released 忽略。
        GlobalHotKeyEvent::set_event_handler(Some(move |event: GlobalHotKeyEvent| {
            if event.state() != HotKeyState::Pressed {
                return;
            }
            let is_escape = escape
                .lock()
                .unwrap()
                .as_ref()
                .map(|hotkey| hotkey.id() == event.id())
                .unwrap_or(false);
            if is_escape {
                crate::overlay::handle_escape_pressed(&handle);
                return;
            }
            let action = table_for_events.lock().unwrap().get(&event.id()).cloned();
            if let Some(action) = action {
                run_action(&handle, &action);
            }
        }));
    }

    let mut registered: Vec<HotKey> = Vec::new();
    while let Ok(command) = rx.recv() {
        match command {
            HotkeyCommand::Apply { entries, reply } => {
                if !registered.is_empty() {
                    let _ = manager.unregister_all(&registered);
                    registered.clear();
                }
                binding_table.lock().unwrap().clear();
                let e2e = crate::paths::is_e2e();
                let states: Vec<ShortcutBindingState> = entries
                    .iter()
                    .map(|(id, accelerator)| {
                        if accelerator.trim().is_empty() {
                            return build_binding(
                                id,
                                accelerator,
                                false,
                                Some("快捷键格式无效".into()),
                            );
                        }
                        let hotkey = match HotKey::from_str(accelerator.trim()) {
                            Ok(hotkey) => hotkey,
                            Err(_) => {
                                return build_binding(
                                    id,
                                    accelerator,
                                    false,
                                    Some("快捷键格式无效".into()),
                                );
                            }
                        };
                        if e2e {
                            // E2E 模式下跳过真实注册，避免抢占系统键位。
                            binding_table
                                .lock()
                                .unwrap()
                                .insert(hotkey.id(), id.clone());
                            return build_binding(id, accelerator, true, None);
                        }
                        match manager.register(hotkey) {
                            Ok(()) => {
                                registered.push(hotkey);
                                binding_table
                                    .lock()
                                    .unwrap()
                                    .insert(hotkey.id(), id.clone());
                                build_binding(id, accelerator, true, None)
                            }
                            Err(error) => build_binding(
                                id,
                                accelerator,
                                false,
                                Some(format!("注册失败（可能被其它应用占用）：{error}")),
                            ),
                        }
                    })
                    .collect();
                let _ = reply.send(states);
            }
            HotkeyCommand::SetEscape { enabled } => {
                let mut current = escape_hotkey.lock().unwrap();
                if let Some(existing) = current.take() {
                    let _ = manager.unregister(existing);
                }
                if enabled {
                    let escape = HotKey::new(None, Code::Escape);
                    match manager.register(escape) {
                        Ok(()) => {
                            *current = Some(escape);
                        }
                        Err(error) => {
                            eprintln!("[overlay] 注册 Esc 取消热键失败: {error}");
                        }
                    }
                }
                drop(current);
            }
        }
    }
}

/// 初始化全局快捷键线程并注册（在 setup 中调用一次）。
pub fn init_shortcuts(app: &AppHandle) -> Vec<ShortcutBindingState> {
    let (tx, rx) = mpsc::channel::<HotkeyCommand>();
    let _ = HOTKEY_TX.set(Mutex::new(Some(tx)));
    let app_handle = app.clone();
    let spawned = std::thread::Builder::new()
        .name("haoyue-hotkeys".into())
        .spawn(move || hotkey_thread(app_handle, rx));
    if let Err(error) = spawned {
        eprintln!("[shortcuts] 启动全局快捷键线程失败: {error}");
    }
    register_global_shortcuts(app)
}

/// 按 prefs 重新注册全部全局快捷键，返回每个绑定的最终状态。
pub fn register_global_shortcuts(app: &AppHandle) -> Vec<ShortcutBindingState> {
    let state = app.state::<AppState>();
    let prefs = read_shortcut_prefs();
    let entries: Vec<(String, String)> = shortcut_defs()
        .iter()
        .map(|(id, _, default_accelerator)| {
            let accelerator = prefs
                .get(*id)
                .filter(|value| !value.is_empty())
                .cloned()
                .unwrap_or_else(|| default_accelerator.to_string());
            (id.to_string(), accelerator)
        })
        .collect();
    let (reply_tx, reply_rx) = mpsc::channel();
    let states = if send_command(HotkeyCommand::Apply {
        entries: entries.clone(),
        reply: reply_tx,
    }) {
        reply_rx
            .recv_timeout(Duration::from_secs(3))
            .unwrap_or_else(|_| {
                entries
                    .iter()
                    .map(|(id, accelerator)| {
                        build_binding(id, accelerator, false, Some("全局快捷键服务未响应".into()))
                    })
                    .collect()
            })
    } else {
        entries
            .iter()
            .map(|(id, accelerator)| {
                build_binding(
                    id,
                    accelerator,
                    false,
                    Some("当前系统不支持全局快捷键".into()),
                )
            })
            .collect()
    };
    *state.shortcuts.lock().unwrap() = states.clone();
    states
}

/// 浮层显示/隐藏时开关全局 Esc 取消热键；`session` 同时写入共享状态供热键回调读取。
pub fn set_escape_hotkey(app: &AppHandle, enabled: bool, session: Option<String>) {
    let state = app.state::<AppState>();
    {
        let registry = state.hotkeys.lock().unwrap();
        *registry.escape_session.lock().unwrap() = if enabled { session.clone() } else { None };
    }
    let _ = send_command(HotkeyCommand::SetEscape { enabled });
}

/// `shortcuts:set`：保存绑定并重新注册；返回最新的全部绑定状态。
pub fn save_shortcuts(app: &AppHandle, bindings: Value) -> Vec<ShortcutBindingState> {
    let mut prefs = read_shortcut_prefs();
    if let Value::Object(map) = bindings {
        for (id, _, _) in shortcut_defs() {
            if let Some(value) = map.get(id).and_then(Value::as_str) {
                let trimmed = value.trim();
                if trimmed.is_empty() {
                    prefs.remove(id);
                } else {
                    prefs.insert(id.to_string(), trimmed.to_string());
                }
            }
        }
    }
    write_shortcut_prefs(&prefs);
    register_global_shortcuts(app)
}
