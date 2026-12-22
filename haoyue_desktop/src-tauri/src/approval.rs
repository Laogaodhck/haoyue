//! 审批交互弹窗：Tauri 的系统通知不支持「允许 / 拒绝」操作按钮，
//! 因此主窗口不在前台时弹出置顶的小窗口承载审批操作（对应 Electron 版
//! `showApprovalNotification` 的 actions：允许 / 拒绝 / 点击打开主窗口定位审批）。

use serde::Serialize;
use serde_json::{Value, json};
use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

use crate::models::DaemonMessage;
use crate::state::{AppState, send_app_action, show_main_window};

pub const APPROVAL_LABEL: &str = "approval";

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct ApprovalPayload {
    pub call_id: String,
    pub tool: String,
    pub reason: String,
    /// 拼好的正文摘要（`摘要或工具名 · 原因`，最多 180 字符），与 Electron 通知正文一致。
    pub body: String,
}

/// 从 `approval_request` 事件提取审批弹窗所需的展示数据；缺少 callId 时返回 None。
pub fn approval_payload(message: &DaemonMessage) -> Option<ApprovalPayload> {
    let call_id = message.detail_text("callId");
    if call_id.is_empty() {
        return None;
    }
    let tool = {
        let raw = message.detail_text("tool");
        if raw.is_empty() {
            "工具调用".to_string()
        } else {
            raw
        }
    };
    let reason = message.detail_text("reason");
    let summary = message.data.trim().to_string();
    let first = if summary.is_empty() {
        tool.clone()
    } else {
        summary
    };
    let combined = if reason.is_empty() {
        first
    } else {
        format!("{first} · {reason}")
    };
    let body: String = combined.chars().take(180).collect();
    let body = if body.is_empty() {
        "需要你的审批".to_string()
    } else {
        body
    };
    Some(ApprovalPayload {
        call_id,
        tool,
        reason,
        body,
    })
}

fn ensure_approval_window(app: &AppHandle) -> Option<WebviewWindow> {
    if let Some(existing) = app.get_webview_window(APPROVAL_LABEL) {
        return Some(existing);
    }
    let builder =
        WebviewWindowBuilder::new(app, APPROVAL_LABEL, WebviewUrl::App("approval.html".into()))
            .title("需要你的审批")
            .inner_size(440.0, 220.0)
            .resizable(false)
            .always_on_top(true)
            .center()
            .visible(false);
    // 自动化运行时与主窗口共用同一份 WebView2 调试参数，避免 EnvironmentOptions 不一致导致创建失败。
    #[cfg(windows)]
    let builder = match crate::paths::automation_browser_args() {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };
    let window = match builder.build() {
        Ok(window) => window,
        Err(error) => {
            eprintln!("[approval] 创建审批弹窗失败: {error}");
            return None;
        }
    };
    // 关闭弹窗只隐藏不销毁，下次审批复用同一窗口。
    let window_for_close = window.clone();
    window.on_window_event(move |event| {
        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
            api.prevent_close();
            let _ = window_for_close.hide();
        }
    });
    Some(window)
}

/// 主窗口不在前台时展示审批弹窗（并广播 `approval:current` 给弹窗页面）。
pub fn show_approval(app: &AppHandle, message: &DaemonMessage) -> bool {
    let Some(payload) = approval_payload(message) else {
        return false;
    };
    let state = app.state::<AppState>();
    *state.approval.lock().unwrap() = Some(payload.clone());
    let Some(window) = ensure_approval_window(app) else {
        return false;
    };
    let _ = window.set_always_on_top(true);
    let _ = app.emit_to(APPROVAL_LABEL, "approval:current", &payload);
    if !window.is_visible().unwrap_or(false) {
        let _ = window.show();
    }
    let _ = window.set_focus();
    true
}

/// 当前待审批内容（弹窗页面加载完成时主动查询，避免错过事件）。
pub fn current_payload(app: &AppHandle) -> Option<ApprovalPayload> {
    app.state::<AppState>().approval.lock().unwrap().clone()
}

/// 清空待审批内容并隐藏弹窗（已响应或主窗口重新获得焦点时调用）。
pub fn dismiss(app: &AppHandle) {
    if let Some(state) = app.try_state::<AppState>() {
        *state.approval.lock().unwrap() = None;
    }
    if let Some(window) = app.get_webview_window(APPROVAL_LABEL) {
        let _ = window.hide();
    }
}

/// 从审批弹窗跳回主窗口并定位到对应审批卡片。
pub fn open_in_main(app: &AppHandle) {
    let call_id = current_payload(app)
        .map(|payload| payload.call_id)
        .filter(|id| !id.is_empty());
    dismiss(app);
    show_main_window(app);
    if let Some(call_id) = call_id {
        send_app_action(app, json!({ "type": "open-approval", "callId": call_id }));
    }
}

/// `approval:current` 事件载荷的 JSON 形态（供命令返回值复用）。
pub fn payload_to_value(payload: Option<ApprovalPayload>) -> Value {
    match payload {
        Some(payload) => serde_json::to_value(payload).unwrap_or(Value::Null),
        None => Value::Null,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn message(data: &str, details: &str) -> DaemonMessage {
        serde_json::from_str(&format!(
            r#"{{"event":"approval_request","data":{data},"details":{details}}}"#
        ))
        .unwrap()
    }

    #[test]
    fn builds_payload_from_summary_and_reason() {
        let msg = message(
            r#""执行 rm -rf build""#,
            r#"{"callId":"call-1","tool":"shell","reason":"需要写入工作区"}"#,
        );
        let payload = approval_payload(&msg).unwrap();
        assert_eq!(payload.call_id, "call-1");
        assert_eq!(payload.tool, "shell");
        assert_eq!(payload.body, "执行 rm -rf build · 需要写入工作区");
    }

    #[test]
    fn falls_back_to_tool_name_and_truncates_long_body() {
        let long = "很长的摘要".repeat(60);
        let msg = message(
            &format!(r#""{long}""#),
            r#"{"callId":"call-2","tool":"write_file"}"#,
        );
        let payload = approval_payload(&msg).unwrap();
        assert_eq!(payload.tool, "write_file");
        assert_eq!(payload.body.chars().count(), 180);

        let bare = message("null", r#"{"callId":"call-3"}"#);
        let payload = approval_payload(&bare).unwrap();
        assert_eq!(payload.tool, "工具调用");
        assert_eq!(payload.body, "工具调用");
    }

    #[test]
    fn ignores_messages_without_call_id_or_wrong_event_shape() {
        assert!(approval_payload(&message(r#""x""#, r#"{"tool":"shell"}"#)).is_none());
        assert!(approval_payload(&message(r#""x""#, r#"{"callId":""}"#)).is_none());
        assert_eq!(payload_to_value(None), Value::Null);
        let msg = message(r#""x""#, r#"{"callId":"c","tool":"t","reason":"r"}"#);
        let value = payload_to_value(approval_payload(&msg));
        assert_eq!(value["callId"], "c");
        assert_eq!(value["tool"], "t");
        assert_eq!(value["reason"], "r");
        assert_eq!(value["body"], "x · r");
    }
}
