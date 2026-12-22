// 由 commands.rs 按领域拆分，保留原有 Tauri 命令与行为。

use super::*;

// ---------------------------------------------------------------------------
// 开机自启 / 快捷键 / 崩溃转储
// ---------------------------------------------------------------------------

fn auto_launch() -> Option<auto_launch::AutoLaunch> {
    let executable = std::env::current_exe().ok()?;
    let mut builder = auto_launch::AutoLaunchBuilder::new();
    builder
        .set_app_name("Haoyue")
        .set_app_path(&executable.to_string_lossy())
        .set_args(&["--hidden"]);
    builder.build().ok()
}

#[tauri::command]
pub fn startup_get() -> StartupItemState {
    let supported = cfg!(any(target_os = "windows", target_os = "macos"));
    if !supported {
        return StartupItemState {
            supported: false,
            enabled: false,
            configurable: false,
            message: Some("当前平台不支持开机自启设置".into()),
        };
    }
    let enabled = auto_launch()
        .and_then(|launcher| launcher.is_enabled().ok())
        .unwrap_or(false);
    if paths::is_dev() {
        return StartupItemState {
            supported: true,
            enabled,
            configurable: false,
            message: Some("开发模式或未打包版本不支持切换开机自启，安装版可用".into()),
        };
    }
    StartupItemState {
        supported: true,
        enabled,
        configurable: true,
        message: None,
    }
}

#[tauri::command]
pub fn startup_set(enabled: bool) -> StartupItemState {
    let current = startup_get();
    if !current.supported || !current.configurable {
        return current;
    }
    let Some(launcher) = auto_launch() else {
        return StartupItemState {
            message: Some("无法初始化开机自启配置".into()),
            ..current
        };
    };
    let result = if enabled {
        launcher.enable()
    } else {
        launcher.disable()
    };
    if let Err(error) = result {
        return StartupItemState {
            message: Some(error.to_string()),
            ..current
        };
    }
    startup_get()
}

#[tauri::command]
pub fn shortcuts_get(state: State<'_, AppState>) -> Vec<ShortcutBindingState> {
    state.shortcuts.lock().unwrap().clone()
}

#[tauri::command]
pub fn shortcuts_set(app: AppHandle, bindings: Value) -> Vec<ShortcutBindingState> {
    crate::shortcuts::save_shortcuts(&app, bindings)
}

#[tauri::command]
pub fn crash_dumps() -> CrashDumpInfo {
    let dir = paths::user_data_dir().join("crash-dumps");
    let mut files: Vec<CrashDumpFile> = Vec::new();
    if let Ok(entries) = std::fs::read_dir(&dir) {
        for entry in entries.flatten() {
            let Ok(metadata) = entry.metadata() else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            files.push(CrashDumpFile {
                name: entry.file_name().to_string_lossy().to_string(),
                size_bytes: metadata.len(),
                modified_at: metadata
                    .modified()
                    .map(crate::util::system_time_to_iso8601)
                    .unwrap_or_else(|_| crate::util::iso8601_now()),
            });
        }
    }
    files.sort_by(|left, right| right.modified_at.cmp(&left.modified_at));
    CrashDumpInfo {
        dir: dir.to_string_lossy().to_string(),
        files,
    }
}

/// 初始化崩溃目录并只保留最近 10 个转储（.dmp / .meta），避免长期使用无限增长。
pub fn prepare_crash_dump_dir() {
    let dir = paths::user_data_dir().join("crash-dumps");
    let _ = std::fs::create_dir_all(&dir);
    let Ok(entries) = std::fs::read_dir(&dir) else {
        return;
    };
    let mut dumps: Vec<(std::time::SystemTime, PathBuf)> = entries
        .flatten()
        .filter_map(|entry| {
            let name = entry.file_name().to_string_lossy().to_string();
            if !name.ends_with(".dmp") && !name.ends_with(".meta") {
                return None;
            }
            let modified = entry.metadata().ok()?.modified().ok()?;
            Some((modified, entry.path()))
        })
        .collect();
    dumps.sort_by_key(|entry| std::cmp::Reverse(entry.0));
    for (_, stale) in dumps.into_iter().skip(10) {
        let _ = std::fs::remove_file(stale);
    }
}
