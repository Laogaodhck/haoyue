// 由 commands.rs 按领域拆分，保留原有 Tauri 命令与行为。

use super::*;

// ---------------------------------------------------------------------------
// 环境探测 / 产物中心
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn system_detect() -> EnvironmentDetection {
    envdetect::detect_environment().await
}

#[tauri::command]
pub async fn assets_list(app: AppHandle, roots: Vec<String>) -> Vec<AssetItem> {
    let list: Vec<String> = roots
        .into_iter()
        .filter_map(|root| require_absolute_path(&root).ok())
        .take(64)
        .collect();
    assets::ensure_asset_watchers(&app, &list);
    let scan_roots = list.clone();
    tauri::async_runtime::spawn_blocking(move || assets::list_workspace_assets(&scan_roots))
        .await
        .unwrap_or_default()
}

#[tauri::command]
pub async fn assets_thumbnail(path: String) -> Option<String> {
    let file_path = require_absolute_path(&path).ok()?;
    tauri::async_runtime::spawn_blocking(move || assets::thumbnail_data_url(&file_path))
        .await
        .ok()
        .flatten()
}

#[tauri::command]
pub async fn assets_trash(paths: Vec<String>) -> AssetTrashResult {
    let list: Vec<String> = paths
        .into_iter()
        .filter_map(|path| require_absolute_path(&path).ok())
        .take(500)
        .collect();
    tauri::async_runtime::spawn_blocking(move || assets::trash_assets(&list))
        .await
        .unwrap_or(AssetTrashResult {
            trashed: Vec::new(),
            failed: Vec::new(),
        })
}

#[tauri::command]
pub async fn assets_preview(path: String) -> CommandResult<DocumentPreviewResult> {
    let file_path = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || assets::preview_document_file(&file_path))
        .await
        .map_err(|error| error.to_string().into())
}
