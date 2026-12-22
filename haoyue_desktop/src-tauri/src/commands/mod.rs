//! Tauri 命令层：与 `src/preload/index.ts` 暴露的 `window.haoyue` API 一一对应。

//! 按领域拆分为子模块（app / update / system / assets / project / browser / daemon），
//! 各子模块通过 `use super::*` 复用本模块的导入与路径/连接辅助函数；原 `commands::*` 路径保持不变。

//! Tauri 命令层：与 `src/preload/index.ts` 暴露的 `window.haoyue` API 一一对应。
//!
//! 所有接收路径的命令都先做「绝对路径 + 长度」校验（对应 `ipc-guard.ts` 的 requireAbsolutePath），
//! 防止渲染层被攻破后把相对路径按主进程 cwd 解析到意料之外的位置。

use std::path::{Path, PathBuf};
use std::process::Command;

use serde_json::Value;
use tauri::{AppHandle, Manager, State};

use crate::connection::{
    connection_settings_problem, merged_connection_update, settings_view, test_result_error,
    write_connection_settings,
};
use crate::daemon::{
    DaemonAuth, DaemonTarget, default_local_target, probe_connection, read_daemon_token,
};
use crate::models::*;
use crate::state::{AppState, main_window};
use crate::{accel, assets, browser, envdetect, paths, project, updates, web_guard};

const MAX_TOTAL_IMAGE_BYTES: u64 = 40 * 1024 * 1024;
const MAX_AUDIO_BYTES: u64 = 30 * 1024 * 1024;
const MAX_VIDEO_BYTES: u64 = 150 * 1024 * 1024;
const MAX_SAVE_TEXT_BYTES: usize = 32 * 1024 * 1024;

/// 路径参数校验：必须是绝对路径且长度合法，否则拒绝（对应 requireAbsolutePath）。
fn require_absolute_path(value: &str) -> Result<String, String> {
    if value.is_empty() || value.chars().count() > 4096 || !Path::new(value).is_absolute() {
        return Err("无效的路径参数".into());
    }
    Ok(value.to_string())
}

fn connection_file() -> PathBuf {
    paths::user_data_dir().join("connection.json")
}

fn connection_target(settings: &ConnectionSettings) -> (DaemonTarget, DaemonAuth) {
    if settings.mode == "lan" {
        (
            DaemonTarget::Tcp {
                host: settings.host.clone(),
                port: settings.port,
            },
            DaemonAuth::Proof {
                token: settings.token.clone().unwrap_or_default(),
            },
        )
    } else {
        (default_local_target(), DaemonAuth::Local)
    }
}

/// 应用连接偏好到唯一的 DaemonClient（有变化时由 configure 断开旧连接）。
pub fn apply_connection_settings(state: &AppState, settings: ConnectionSettings) {
    *state.connection.lock().unwrap() = settings.clone();
    let (target, auth) = connection_target(&settings);
    state.daemon.configure(target, auth);
}

fn image_media_type(extension: &str) -> Option<&'static str> {
    match extension {
        ".png" => Some("image/png"),
        ".jpg" | ".jpeg" => Some("image/jpeg"),
        ".webp" => Some("image/webp"),
        ".gif" => Some("image/gif"),
        _ => None,
    }
}

fn audio_media_type(extension: &str) -> Option<&'static str> {
    match extension {
        ".mp3" => Some("audio/mpeg"),
        ".wav" => Some("audio/wav"),
        ".ogg" | ".opus" => Some("audio/ogg"),
        ".m4a" => Some("audio/mp4"),
        ".flac" => Some("audio/flac"),
        _ => None,
    }
}

fn video_media_type(extension: &str) -> Option<&'static str> {
    match extension {
        ".mp4" | ".m4v" => Some("video/mp4"),
        ".webm" => Some("video/webm"),
        ".mov" => Some("video/quicktime"),
        _ => None,
    }
}

mod app;
mod assets_cmd;
mod browser_cmd;
mod daemon_cmd;
mod error;
mod project_cmd;
mod system;
mod update;

pub use app::*;
pub use assets_cmd::*;
pub use browser_cmd::*;
pub use daemon_cmd::*;
pub use error::*;
pub use project_cmd::*;
pub use system::*;
pub use update::*;
