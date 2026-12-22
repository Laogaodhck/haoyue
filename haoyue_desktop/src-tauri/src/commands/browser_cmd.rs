// 由 commands.rs 按领域拆分，保留原有 Tauri 命令与行为。

use super::*;

// ---------------------------------------------------------------------------
// 可视化浏览器
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn web_check_url(app: AppHandle, url: String) -> WebNavigationCheck {
    web_guard::check_browser_url(&app, &url).await
}

#[tauri::command]
pub fn web_open_external(url: String) {
    if url.starts_with("https://") || url.starts_with("http://") {
        let _ = open::that(url);
    }
}

/// 在原生子 WebView 中打开地址（白名单校验 + 首次创建子视图）。
#[tauri::command]
pub async fn browser_open(app: AppHandle, url: String) -> CommandResult<()> {
    browser::open(&app, &url).map_err(Into::into)
}

/// 渲染进程上报占位元素的物理像素边界（x / y / width / height）。
#[tauri::command]
pub fn browser_set_bounds(app: AppHandle, x: f64, y: f64, width: f64, height: f64) {
    browser::set_bounds(&app, x, y, width, height);
}

#[tauri::command]
pub fn browser_hide(app: AppHandle) {
    browser::hide(&app);
}

#[tauri::command]
pub fn browser_close(app: AppHandle) {
    browser::close(&app);
}

#[tauri::command]
pub fn browser_back(app: AppHandle) {
    browser::go_back(&app);
}

#[tauri::command]
pub fn browser_forward(app: AppHandle) {
    browser::go_forward(&app);
}

#[tauri::command]
pub fn browser_reload(app: AppHandle) {
    browser::reload(&app);
}

#[tauri::command]
pub fn browser_stop(app: AppHandle) {
    browser::stop(&app);
}
