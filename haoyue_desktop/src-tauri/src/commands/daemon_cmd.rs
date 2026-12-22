// 由 commands.rs 按领域拆分，保留原有 Tauri 命令与行为。

use super::*;

// ---------------------------------------------------------------------------
// Daemon / 连接设置
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn daemon_connect(state: State<'_, AppState>) -> CommandResult<DaemonState> {
    Ok(state.daemon.connect().await)
}

#[tauri::command]
pub async fn daemon_request(
    state: State<'_, AppState>,
    method: String,
    params: Option<Value>,
    options: Option<DaemonRequestOptions>,
) -> CommandResult<DaemonRpcResult> {
    let timeout_ms = options.and_then(|options| options.timeout_ms);
    let result = match state
        .daemon
        .request(&method, params.unwrap_or(Value::Null), timeout_ms)
        .await
    {
        Ok(message) => DaemonRpcResult::ok(message),
        Err(error) => DaemonRpcResult::err(
            error.code.clone(),
            error.message.clone(),
            error.method.clone().unwrap_or_else(|| method.clone()),
        ),
    };
    Ok(result)
}

#[tauri::command]
pub fn connection_get(state: State<'_, AppState>) -> ConnectionSettingsView {
    settings_view(&state.connection.lock().unwrap())
}

#[tauri::command]
pub async fn connection_set(
    app: AppHandle,
    update: ConnectionUpdate,
) -> CommandResult<ConnectionSetResult> {
    let state = app.state::<AppState>();
    let candidate = {
        let current = state.connection.lock().unwrap();
        merged_connection_update(&current, &update)
    };
    if let Some(problem) = connection_settings_problem(&candidate) {
        return Ok(ConnectionSetResult {
            ok: false,
            error: Some(problem),
        });
    }
    if candidate.mode == "lan" && candidate.token.is_none() {
        return Ok(ConnectionSetResult {
            ok: false,
            error: Some("请填写局域网 Runtime 的握手令牌".into()),
        });
    }
    if let Err(error) = write_connection_settings(&connection_file(), &candidate) {
        return Ok(ConnectionSetResult {
            ok: false,
            error: Some(error.to_string()),
        });
    }
    apply_connection_settings(&state, candidate.clone());
    if candidate.mode == "lan" {
        let daemon = state.daemon.clone();
        tauri::async_runtime::spawn(async move {
            let _ = daemon.connect().await;
        });
        return Ok(ConnectionSetResult {
            ok: true,
            error: None,
        });
    }
    Ok(match crate::supervisor::ensure_daemon_running(&app).await {
        Ok(()) => ConnectionSetResult {
            ok: true,
            error: None,
        },
        Err(error) => ConnectionSetResult {
            ok: false,
            error: Some(error),
        },
    })
}

#[tauri::command]
pub async fn connection_test(
    state: State<'_, AppState>,
    update: ConnectionUpdate,
) -> CommandResult<ConnectionTestResult> {
    let candidate = {
        let current = state.connection.lock().unwrap();
        merged_connection_update(&current, &update)
    };
    if let Some(problem) = connection_settings_problem(&candidate) {
        return Ok(test_result_error(String::new(), problem));
    }
    if candidate.mode == "lan" && candidate.token.is_none() {
        return Ok(test_result_error(
            String::new(),
            "请填写局域网 Runtime 的握手令牌",
        ));
    }
    let (target, auth) = connection_target(&candidate);
    let endpoint = target.label();
    Ok(match probe_connection(&target, &auth).await {
        Ok(protocol_version) => ConnectionTestResult {
            ok: true,
            endpoint,
            error: None,
            protocol_version,
        },
        Err(error) => ConnectionTestResult {
            ok: false,
            endpoint,
            error: Some(error.message),
            protocol_version: None,
        },
    })
}

#[tauri::command]
pub fn connection_reveal_token(state: State<'_, AppState>) -> Option<String> {
    state.connection.lock().unwrap().token.clone()
}

#[tauri::command]
pub fn connection_local_token() -> Option<String> {
    read_daemon_token()
}

#[tauri::command]
pub fn overlay_active(app: AppHandle) -> bool {
    crate::overlay::is_overlay_active(&app)
}

#[tauri::command]
pub fn approval_current(app: AppHandle) -> serde_json::Value {
    crate::approval::payload_to_value(crate::approval::current_payload(&app))
}

/// 审批弹窗的「允许 / 拒绝」：转发 `agent.respondApproval` 给 Runtime，随后收起弹窗。
/// 与 Electron 通知按钮一致，失败时不阻塞界面（主窗口内仍可重新处理该审批）。
#[tauri::command]
pub async fn approval_respond(app: AppHandle, call_id: String, approve: bool) -> CommandResult<()> {
    let daemon = {
        let state = app.state::<AppState>();
        state.daemon.clone()
    };
    let _ = daemon
        .request(
            "agent.respondApproval",
            serde_json::json!({ "callId": call_id, "approve": approve }),
            Some(8_000),
        )
        .await;
    crate::approval::dismiss(&app);
    Ok(())
}

#[tauri::command]
pub fn approval_open_main(app: AppHandle) {
    crate::approval::open_in_main(&app);
}

#[tauri::command]
pub fn window_minimize(app: AppHandle) {
    if let Some(window) = crate::state::main_window(&app) {
        let _ = window.minimize();
    }
}

/// 切换最大化并返回切换后的状态（true = 已最大化）。
#[tauri::command]
pub fn window_toggle_maximize(app: AppHandle) -> bool {
    let Some(window) = crate::state::main_window(&app) else {
        return false;
    };
    let maximized = window.is_maximized().unwrap_or(false);
    let _ = if maximized {
        window.unmaximize()
    } else {
        window.maximize()
    };
    !maximized
}

#[tauri::command]
pub fn window_maximized(app: AppHandle) -> bool {
    crate::state::main_window(&app)
        .and_then(|window| window.is_maximized().ok())
        .unwrap_or(false)
}

/// 自绘关闭按钮：走与系统关闭按钮相同的 CloseRequested 流程（最小化到托盘 / 退出提示）。
#[tauri::command]
pub fn window_close(app: AppHandle) {
    if let Some(window) = crate::state::main_window(&app) {
        let _ = window.close();
    }
}

/// E2E 专用：模拟一条 daemon 审批请求以驱动审批弹窗（仅 debug 构建且 `HAOYUE_E2E=1` 时可用）。
///
/// WebDriver/CDP 冒烟无法让真实 Runtime 按需发出 `approval_request`，因此提供该受控入口；
/// 正式安装包（release）与普通运行均返回错误，不暴露任何能力。
#[tauri::command]
pub async fn e2e_show_approval(app: AppHandle) -> CommandResult<bool> {
    if !cfg!(debug_assertions) || !paths::is_e2e() {
        return Err("E2E 命令仅在 debug 构建且 HAOYUE_E2E=1 时可用".into());
    }
    let message: DaemonMessage = serde_json::from_value(serde_json::json!({
        "event": "approval_request",
        "data": "E2E 模拟命令执行",
        "details": { "callId": "e2e-approval-1", "tool": "shell", "reason": "E2E UI 冒烟" }
    }))
    .map_err(|error| error.to_string())?;
    Ok(crate::approval::show_approval(&app, &message))
}

/// E2E 专用：返回托盘与全局快捷键的注册状态，供 UI 冒烟断言（仅 debug + `HAOYUE_E2E=1`）。
#[tauri::command]
pub fn e2e_runtime_probe(app: AppHandle) -> CommandResult<Value> {
    if !cfg!(debug_assertions) || !paths::is_e2e() {
        return Err("E2E 命令仅在 debug 构建且 HAOYUE_E2E=1 时可用".into());
    }
    let shortcuts = app.state::<AppState>().shortcuts.lock().unwrap().len();
    let tray_ready = app.tray_by_id("main").is_some();
    Ok(serde_json::json!({
        "trayReady": tray_ready,
        "shortcutCount": shortcuts,
    }))
}
