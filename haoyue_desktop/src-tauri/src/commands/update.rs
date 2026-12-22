// 由 commands.rs 按领域拆分，保留原有 Tauri 命令与行为。

use super::*;

// ---------------------------------------------------------------------------
// 更新
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn check_update(app: AppHandle, force: Option<bool>) -> UpdateCheckResult {
    updates::query_latest_version(&app, force.unwrap_or(false)).await
}

#[tauri::command]
pub fn updates_status(app: AppHandle) -> UpdateStatus {
    updates::get_status(&app)
}

#[tauri::command]
pub async fn updates_check(app: AppHandle) -> UpdateStatus {
    updates::check(&app, true).await
}

#[tauri::command]
pub fn updates_skip(app: AppHandle, version: Option<String>) -> UpdateStatus {
    updates::skip_version(&app, version)
}

#[tauri::command]
pub fn updates_set_channel(app: AppHandle, channel: String) -> UpdateStatus {
    updates::set_channel(&app, &channel)
}

#[tauri::command]
pub fn updates_install(app: AppHandle) {
    updates::install(&app);
}

/// 本地模型 GPU 加速扩展（CUDA 12）当前状态。
#[tauri::command]
pub fn accel_status(app: AppHandle) -> AccelStatus {
    accel::get_status(&app)
}

/// 下载并安装 CUDA 12 加速扩展（精简安装包按需补齐 GPU 后端）。
#[tauri::command]
pub async fn accel_install(app: AppHandle) -> AccelStatus {
    accel::install(&app).await
}

/// 移除已安装的 CUDA 12 加速扩展（重启后恢复 CPU 推理）。
#[tauri::command]
pub fn accel_remove(app: AppHandle) -> AccelStatus {
    accel::remove(&app)
}

/// 导入本地已下载的 CUDA 12 加速扩展包（离线场景）；需通过官方 SHA-256 校验后解压。
#[tauri::command]
pub async fn accel_import(app: AppHandle) -> AccelStatus {
    // E2E / 自动化钩子：设置 HAOYUE_ACCEL_IMPORT_PATH 时跳过文件选择对话框。
    let picked = match std::env::var_os("HAOYUE_ACCEL_IMPORT_PATH") {
        Some(path) => Some(PathBuf::from(path)),
        None => tauri::async_runtime::spawn_blocking(|| {
            rfd::FileDialog::new()
                .set_title("导入 CUDA 12 加速扩展包")
                .add_filter("CUDA 12 加速扩展包", &["zip"])
                .pick_file()
        })
        .await
        .unwrap_or(None),
    };
    match picked {
        Some(path) => accel::import_local(&app, path).await,
        None => accel::get_status(&app),
    }
}
