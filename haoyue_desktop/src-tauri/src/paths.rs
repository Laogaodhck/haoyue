//! 路径约定：userData / 日志目录 / 运行时可执行文件定位。
//!
//! userData 目录沿用 Electron 版的 `app.getPath('userData')`：
//! `%APPDATA%/haoyue-desktop`（Linux 为 `~/.config/haoyue-desktop`），
//! 这样 Rust 壳与既有 Electron 版可以共享同一份连接设置、快捷键和日志。

use std::path::{Path, PathBuf};

use crate::models::AppInfo;

/// Electron `app.getName()` 读取 package.json 的 `name` 字段。
pub const APP_DIR_NAME: &str = "haoyue-desktop";
pub const APP_VERSION: &str = env!("CARGO_PKG_VERSION");

pub fn home_dir() -> PathBuf {
    dirs::home_dir().unwrap_or_else(|| PathBuf::from("."))
}

pub fn user_data_dir() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| home_dir().join(".config"))
        .join(APP_DIR_NAME)
}

pub fn documents_dir() -> PathBuf {
    dirs::document_dir().unwrap_or_else(|| home_dir().join("Documents"))
}

pub fn log_dir() -> PathBuf {
    user_data_dir().join("logs")
}

pub fn daemon_log_file() -> PathBuf {
    log_dir().join("daemon.log")
}

/// 是否开发模式（未打包）。Tauri 壳以 debug/release 构建区分。
pub fn is_dev() -> bool {
    cfg!(debug_assertions) || std::env::var("HAOYUE_DEV").ok().as_deref() == Some("1")
}

pub fn is_e2e() -> bool {
    std::env::var("HAOYUE_E2E").ok().as_deref() == Some("1")
}

/// 自动化（WebDriver / CDP）运行时透传的 WebView2 调试参数。
///
/// wry 会无条件写入自己的 `additionalBrowserArguments`，从而覆盖 WebView2 的
/// `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 环境变量；这里在 debug 构建且
/// `TAURI_WEBVIEW_AUTOMATION=true` 时把该环境变量显式交给所有自建 WebView
/// （主窗口、审批弹窗、操作浮层），并保证它们共用同一份 WebView2 Environment 选项。
/// 正式安装包（release）恒返回 None，不开启调试端口。
pub fn automation_browser_args() -> Option<String> {
    if !cfg!(debug_assertions) {
        return None;
    }
    if std::env::var("TAURI_WEBVIEW_AUTOMATION").ok().as_deref() != Some("true") {
        return None;
    }
    std::env::var("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS")
        .ok()
        .filter(|args| !args.trim().is_empty())
}

/// 平台标识与 Node 的 `process.platform` 保持一致。
pub fn platform_name() -> &'static str {
    if cfg!(target_os = "windows") {
        "win32"
    } else if cfg!(target_os = "macos") {
        "darwin"
    } else {
        "linux"
    }
}

/// 开发模式默认工作区：仓库根目录（`src-tauri/..` = haoyue_desktop，再上一级 = 仓库根）。
pub fn default_workspace() -> PathBuf {
    if is_dev() {
        Path::new(env!("CARGO_MANIFEST_DIR"))
            .parent()
            .and_then(Path::parent)
            .map(Path::to_path_buf)
            .unwrap_or_else(user_data_dir)
    } else {
        user_data_dir()
    }
}

/// 与 Electron `BrowserWindow` 默认 capability 对齐：当前面板不需要 Mica（原生标题栏）。
pub fn supports_mica() -> bool {
    false
}

pub fn app_info() -> AppInfo {
    AppInfo {
        version: APP_VERSION.to_string(),
        platform: platform_name().to_string(),
        supports_mica: supports_mica(),
        default_workspace: default_workspace().to_string_lossy().to_string(),
        documents_path: documents_dir().to_string_lossy().to_string(),
        user_profile_path: home_dir().to_string_lossy().to_string(),
        log_dir: log_dir().to_string_lossy().to_string(),
        daemon_log_file: daemon_log_file().to_string_lossy().to_string(),
        e2e: if is_e2e() { Some(true) } else { None },
    }
}

/// 定位随包/开发目录中的 Haoyue Runtime 可执行文件（`haoyue.exe` / `haoyue`）。
pub fn resolve_runtime_executable() -> Option<PathBuf> {
    let executable = if cfg!(target_os = "windows") {
        "haoyue.exe"
    } else {
        "haoyue"
    };
    let platform_rid = if cfg!(target_os = "windows") {
        "win-x64"
    } else {
        "linux-x64"
    };

    let mut candidates: Vec<PathBuf> = Vec::new();
    if let Ok(configured) = std::env::var("HAOYUE_RUNTIME_EXECUTABLE") {
        let trimmed = configured.trim();
        if !trimmed.is_empty() {
            candidates.push(PathBuf::from(trimmed));
        }
    }
    let manifest_dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    let desktop_dir = manifest_dir
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default();
    let repo_dir = desktop_dir
        .parent()
        .map(Path::to_path_buf)
        .unwrap_or_default();

    if is_dev() {
        // 开发版：haoyue_desktop/runtime/<rid>/haoyue.exe
        candidates.push(
            desktop_dir
                .join("runtime")
                .join(platform_rid)
                .join(executable),
        );
        candidates.push(desktop_dir.join("runtime").join("win-x64").join(executable));
        candidates.push(
            repo_dir
                .join("haoyue_cli")
                .join("bin")
                .join("Debug")
                .join("net10.0")
                .join(executable),
        );
        candidates.push(
            repo_dir
                .join("haoyue_cli")
                .join("bin")
                .join("Release")
                .join("net10.0")
                .join(platform_rid)
                .join("publish")
                .join(executable),
        );
        candidates.push(
            repo_dir
                .join("haoyue_cli")
                .join("bin")
                .join("Release")
                .join("net10.0")
                .join("win-x64")
                .join("publish")
                .join(executable),
        );
    } else if let Ok(exe) = std::env::current_exe() {
        let exe_dir = exe.parent().map(Path::to_path_buf).unwrap_or_default();
        // 安装版（参考 Electron resourcesPath/runtime/haoyue.exe）
        candidates.push(exe_dir.join("runtime").join(executable));
        candidates.push(exe_dir.join("resources").join("runtime").join(executable));
        candidates.push(exe_dir.join("..").join("runtime").join(executable));
        // 兜底：不打包、直接从仓库 target/release 运行时，仍能找到 haoyue_desktop/runtime/<rid>/haoyue.exe。
        // 打包安装后 exe 旁没有 runtime 目录才会走到这里，不影响安装版优先级。
        candidates.push(
            desktop_dir
                .join("runtime")
                .join(platform_rid)
                .join(executable),
        );
        candidates.push(desktop_dir.join("runtime").join("win-x64").join(executable));
    }

    let found = candidates
        .into_iter()
        .find(|candidate| candidate.is_file())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(metadata) = std::fs::metadata(&found) {
            let mode = metadata.permissions().mode();
            if mode & 0o111 == 0 {
                let _ = std::fs::set_permissions(&found, std::fs::Permissions::from_mode(0o755));
            }
        }
    }
    Some(found)
}
