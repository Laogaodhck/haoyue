//! Daemon 事件的主进程副作用：审批系统通知、电脑操作浮层、计划任务通知，
//! 最后把原始事件广播给渲染进程（`daemon:event`）。

use tauri::{AppHandle, Emitter};

use crate::models::DaemonMessage;
use crate::notify::show_notification;
use crate::overlay;
use crate::state::main_window;

pub fn on_daemon_message(app: &AppHandle, message: &DaemonMessage) {
    // 审批请求：窗口不在前台时弹出置顶审批弹窗（允许 / 拒绝 / 在应用中查看）。
    // Tauri 的系统通知不支持操作按钮，因此交互改由 approval.rs 的独立小窗口承载。
    if message.event == "approval_request" {
        let focused = main_window(app)
            .map(|window| window.is_focused().unwrap_or(false))
            .unwrap_or(false);
        if !focused {
            crate::approval::show_approval(app, message);
        }
    }

    // 浮层绑定发起电脑操作的会话：别的会话跑完工具时不能把它收走。
    let overlay_session = overlay::overlay_session(app);
    let from_overlay_session = overlay_session.is_none() || message.session_id == overlay_session;
    if message.event == "tool_start"
        && (message.data == "computer" || message.data == "computer_inspect")
    {
        overlay::show_overlay(app, message.session_id.clone());
    } else if message.event == "tool_done"
        && from_overlay_session
        && (message.data.contains("computer") || overlay::is_overlay_active(app))
    {
        overlay::schedule_hide_overlay(app);
    } else if matches!(message.event.as_str(), "done" | "cancelled" | "error")
        && from_overlay_session
    {
        overlay::hide_overlay(app, true);
    }

    // 最近会话等状态变化时刷新托盘菜单（节流后异步执行）。
    if matches!(
        message.event.as_str(),
        "done" | "cancelled" | "error" | "schedule.updated" | "session.created" | "session.deleted"
    ) {
        crate::tray::mark_dirty(app);
    }

    show_schedule_native_notification(app, message);
    let _ = app.emit("daemon:event", message);
}

fn non_empty_or(value: String, fallback: &str) -> String {
    if value.is_empty() {
        fallback.to_string()
    } else {
        value
    }
}

pub fn show_schedule_native_notification(app: &AppHandle, message: &DaemonMessage) {
    if message.event == "schedule.upcoming" {
        let name = non_empty_or(message.detail_text("name"), "计划任务");
        show_notification(
            app,
            "计划任务提醒",
            &format!("一分钟后「{name}」将自动执行"),
        );
        return;
    }
    if message.event != "schedule.updated" {
        return;
    }
    let name = {
        let by_name = message.detail_text("name");
        if !by_name.is_empty() {
            by_name
        } else {
            non_empty_or(message.detail_text("taskId"), "计划任务")
        }
    };
    let status = message.detail_text("status");
    let error = message.detail_text("error");
    if status == "cancelled" {
        show_notification(app, "计划任务已取消", &format!("「{name}」已取消"));
        return;
    }
    if status == "error" {
        let suffix = if error.is_empty() {
            String::new()
        } else {
            format!("：{error}")
        };
        show_notification(
            app,
            "计划任务执行失败",
            &format!("「{name}」执行失败{suffix}"),
        );
        return;
    }
    show_notification(app, "计划任务完成", &format!("「{name}」已完成"));
}

/// 成功连接后刷新托盘菜单，让「最近会话」尽快出现（连接切换后旧菜单数据已过时）。
pub fn on_daemon_connected(app: &AppHandle) {
    crate::tray::mark_dirty(app);
}
