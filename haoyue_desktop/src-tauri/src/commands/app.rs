// 由 commands.rs 按领域拆分，保留原有 Tauri 命令与行为。

use super::*;

// ---------------------------------------------------------------------------
// 应用信息 / 对话框 / 文件通道
// ---------------------------------------------------------------------------

#[tauri::command]
pub fn app_info() -> AppInfo {
    paths::app_info()
}

#[tauri::command]
pub fn daemon_log_tail(lines: Option<u32>) -> DaemonLogTail {
    crate::log::read_daemon_log_tail(&paths::log_dir(), lines.unwrap_or(200) as usize)
}

#[tauri::command]
pub fn select_workspace() -> Option<String> {
    rfd::FileDialog::new()
        .set_title("选择项目文件夹")
        .pick_folder()
        .map(|path| path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn select_skill_files() -> SkillFileSelection {
    let files = rfd::FileDialog::new()
        .set_title("导入全局技能")
        .add_filter("Skill 文件", &["md", "zip"])
        .pick_files()
        .unwrap_or_default();
    SkillFileSelection {
        paths: files
            .into_iter()
            .map(|path| path.to_string_lossy().to_string())
            .collect(),
        warning: None,
    }
}

#[tauri::command]
pub fn select_model_directory() -> Option<String> {
    rfd::FileDialog::new()
        .set_title("选择模型目录")
        .pick_folder()
        .map(|path| path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn select_gguf_file() -> Option<String> {
    rfd::FileDialog::new()
        .set_title("选择 GGUF 模型文件")
        .add_filter("GGUF 模型", &["gguf"])
        .pick_file()
        .map(|path| path.to_string_lossy().to_string())
}

#[tauri::command]
pub fn select_files() -> Vec<String> {
    rfd::FileDialog::new()
        .set_title("选择文件")
        .pick_files()
        .unwrap_or_default()
        .into_iter()
        .map(|path| path.to_string_lossy().to_string())
        .collect()
}

#[tauri::command]
pub fn read_file_base64(path: String) -> Option<MediaPayload> {
    let file_path = require_absolute_path(&path).ok()?;
    let file_path = Path::new(&file_path);
    let extension = crate::util::extension_lower(file_path);
    let media_type = image_media_type(&extension)?;
    let metadata = std::fs::metadata(file_path).ok()?;
    if !metadata.is_file() || metadata.len() > MAX_TOTAL_IMAGE_BYTES {
        return None;
    }
    let bytes = std::fs::read(file_path).ok()?;
    Some(MediaPayload {
        data: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes),
        media_type: media_type.to_string(),
        size_bytes: bytes.len(),
    })
}

#[tauri::command]
pub fn read_media_base64(path: String) -> Option<MediaPayload> {
    let file_path = require_absolute_path(&path).ok()?;
    let file_path = Path::new(&file_path);
    let extension = crate::util::extension_lower(file_path);
    let (media_type, cap) = if let Some(kind) = audio_media_type(&extension) {
        (kind, MAX_AUDIO_BYTES)
    } else {
        let kind = video_media_type(&extension)?;
        (kind, MAX_VIDEO_BYTES)
    };
    let metadata = std::fs::metadata(file_path).ok()?;
    if !metadata.is_file() || metadata.len() > cap {
        return None;
    }
    let bytes = std::fs::read(file_path).ok()?;
    Some(MediaPayload {
        data: base64::Engine::encode(&base64::engine::general_purpose::STANDARD, &bytes),
        media_type: media_type.to_string(),
        size_bytes: bytes.len(),
    })
}

#[tauri::command]
pub fn show_item(path: String) -> CommandResult<()> {
    let target = require_absolute_path(&path)?;
    let target_path = Path::new(&target);
    if cfg!(target_os = "windows") {
        let mut command = Command::new("explorer");
        command.arg(format!("/select,{target}"));
        let _ = command.spawn();
        Ok(())
    } else if cfg!(target_os = "macos") {
        Command::new("open")
            .args(["-R", &target])
            .spawn()
            .map(|_| ())
            .map_err(|error| error.to_string().into())
    } else {
        let parent = target_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| target_path.to_path_buf());
        open::that(parent).map_err(|error| error.to_string().into())
    }
}

#[tauri::command]
pub fn save_text_file(default_name: String, content: String) -> CommandResult<Option<String>> {
    if content.len() > MAX_SAVE_TEXT_BYTES {
        return Err("导出内容超过 32 MB，已拒绝保存".into());
    }
    let suggested = if default_name.trim().is_empty() {
        "export.txt".to_string()
    } else {
        default_name.trim().to_string()
    };
    let Some(path) = rfd::FileDialog::new()
        .set_title("保存文件")
        .set_file_name(&suggested)
        .save_file()
    else {
        return Ok(None);
    };
    std::fs::write(&path, content.as_bytes()).map_err(|error| error.to_string())?;
    Ok(Some(path.to_string_lossy().to_string()))
}

#[tauri::command]
pub fn close_app(app: AppHandle) {
    if let Some(window) = main_window(&app) {
        let _ = window.close();
    }
}

#[tauri::command]
pub fn open_devtools(app: AppHandle) {
    if let Some(window) = main_window(&app) {
        window.open_devtools();
    }
}

#[tauri::command]
pub fn notify(app: AppHandle, title: String, body: String) {
    crate::notify::show_notification(&app, &title, &body);
}

#[tauri::command]
pub fn set_theme(app: AppHandle, theme: String) {
    let Some(window) = main_window(&app) else {
        return;
    };
    let target = match theme.as_str() {
        "light" => Some(tauri::Theme::Light),
        "dark" => Some(tauri::Theme::Dark),
        "system" => None,
        _ => return,
    };
    let _ = window.set_theme(target);
}

#[tauri::command]
pub fn open_path(path: String) -> String {
    let Ok(target) = require_absolute_path(&path) else {
        return "无效的路径参数".into();
    };
    match open::that(&target) {
        Ok(()) => String::new(),
        Err(error) => error.to_string(),
    }
}

/// 悬浮球点击：打开并聚焦主窗口（供悬浮球独立页面直接 invoke）。
#[tauri::command]
pub fn floating_ball_open_main(app: AppHandle) {
    crate::state::show_main_window(&app);
}
