//! 豆包式桌面悬浮球：独立透明置顶小窗（对应 Electron 版 `createFloatingBallWindow`）。
//! 点击中心按钮调用 `floating_ball_open_main` 打开并聚焦主窗口。

use tauri::{AppHandle, WebviewUrl, WebviewWindowBuilder};

pub const FLOATING_BALL_LABEL: &str = "floating-ball";
const BALL_SIZE: f64 = 64.0;

/// 在主屏工作区右下角创建 64×64 透明悬浮球；E2E 环境跳过，避免干扰截图与断言。
pub fn create(app: &AppHandle) {
    if std::env::var("HAOYUE_E2E").ok().as_deref() == Some("1") {
        return;
    }
    let mut builder = WebviewWindowBuilder::new(
        app,
        FLOATING_BALL_LABEL,
        WebviewUrl::App("ball.html".into()),
    )
    .title("Haoyue 悬浮球")
    .inner_size(BALL_SIZE, BALL_SIZE)
    .resizable(false)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .shadow(false)
    .focused(false)
    .visible(true);
    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor();
        let width = monitor.size().width as f64 / scale;
        let height = monitor.size().height as f64 / scale;
        builder = builder.position(width - BALL_SIZE - 28.0, height - BALL_SIZE - 104.0);
    }
    if let Err(error) = builder.build() {
        eprintln!("创建悬浮球窗口失败：{error}");
    }
}
