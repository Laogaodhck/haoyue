//! 系统通知（审批提醒、计划任务提醒、Runtime 崩溃提示）。

use tauri::{AppHandle, Runtime};
use tauri_plugin_notification::NotificationExt;

pub fn show_notification<R: Runtime>(app: &AppHandle<R>, title: &str, body: &str) {
    let _ = app.notification().builder().title(title).body(body).show();
}
