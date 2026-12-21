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
    default_local_target, probe_connection, read_daemon_token, DaemonAuth, DaemonTarget,
};
use crate::models::*;
use crate::state::{main_window, AppState};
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
pub fn show_item(path: String) -> Result<(), String> {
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
            .map_err(|error| error.to_string())
    } else {
        let parent = target_path
            .parent()
            .map(Path::to_path_buf)
            .unwrap_or_else(|| target_path.to_path_buf());
        open::that(parent).map_err(|error| error.to_string())
    }
}

#[tauri::command]
pub fn save_text_file(default_name: String, content: String) -> Result<Option<String>, String> {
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
pub async fn assets_preview(path: String) -> Result<DocumentPreviewResult, String> {
    let file_path = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || assets::preview_document_file(&file_path))
        .await
        .map_err(|error| error.to_string())
}

// ---------------------------------------------------------------------------
// 项目工具
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn project_open_terminal(path: String) -> Result<(), String> {
    let directory = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || project::open_project_terminal(&directory))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn project_git_overview(path: String) -> Result<GitOverview, String> {
    let directory = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || project::get_git_overview(&directory))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn project_git_history(path: String) -> Result<GitHistory, String> {
    let directory = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || project::get_git_history(&directory))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn project_revert_file_diffs(
    workspace: String,
    patches: Vec<RevertDiffItem>,
) -> Result<RevertDiffsResult, String> {
    let directory = require_absolute_path(&workspace)?;
    tauri::async_runtime::spawn_blocking(move || project::revert_file_diffs(&directory, &patches))
        .await
        .map_err(|error| error.to_string())
}

#[tauri::command]
pub async fn project_git_create_branch(
    path: String,
    name: String,
) -> Result<GitBranchCreateResult, String> {
    let directory = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || project::create_git_branch(&directory, &name))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn project_git_push(
    path: String,
    force_with_lease: Option<bool>,
) -> Result<GitPushResult, String> {
    let directory = require_absolute_path(&path)?;
    let force = force_with_lease.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || project::push_git_branch(&directory, force))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn project_git_worktrees(path: String) -> Result<GitWorktreesResult, String> {
    let directory = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || project::get_git_worktrees(&directory))
        .await
        .map_err(|error| error.to_string())?
}

#[tauri::command]
pub async fn project_security_scan(path: String) -> Result<SecurityScanResult, String> {
    let directory = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || project::scan_for_secrets(&directory))
        .await
        .map_err(|error| error.to_string())?
}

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
pub async fn browser_open(app: AppHandle, url: String) -> Result<(), String> {
    browser::open(&app, &url)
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

// ---------------------------------------------------------------------------
// Daemon / 连接设置
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn daemon_connect(state: State<'_, AppState>) -> Result<DaemonState, String> {
    Ok(state.daemon.connect().await)
}

#[tauri::command]
pub async fn daemon_request(
    state: State<'_, AppState>,
    method: String,
    params: Option<Value>,
    options: Option<DaemonRequestOptions>,
) -> Result<DaemonRpcResult, String> {
    let timeout_ms = options.and_then(|options| options.timeout_ms);
    let result = match state
        .daemon
        .request(&method, params.unwrap_or(Value::Null), timeout_ms)
        .await
    {
        Ok(message) => DaemonRpcResult::ok(message),
        Err(error) => DaemonRpcResult::err(
            error.code.clone(),
            error.message.clone(),
            error.method.clone().unwrap_or_else(|| method.clone()),
        ),
    };
    Ok(result)
}

#[tauri::command]
pub fn connection_get(state: State<'_, AppState>) -> ConnectionSettingsView {
    settings_view(&state.connection.lock().unwrap())
}

#[tauri::command]
pub async fn connection_set(
    app: AppHandle,
    update: ConnectionUpdate,
) -> Result<ConnectionSetResult, String> {
    let state = app.state::<AppState>();
    let candidate = {
        let current = state.connection.lock().unwrap();
        merged_connection_update(&current, &update)
    };
    if let Some(problem) = connection_settings_problem(&candidate) {
        return Ok(ConnectionSetResult {
            ok: false,
            error: Some(problem),
        });
    }
    if candidate.mode == "lan" && candidate.token.is_none() {
        return Ok(ConnectionSetResult {
            ok: false,
            error: Some("请填写局域网 Runtime 的握手令牌".into()),
        });
    }
    if let Err(error) = write_connection_settings(&connection_file(), &candidate) {
        return Ok(ConnectionSetResult {
            ok: false,
            error: Some(error.to_string()),
        });
    }
    apply_connection_settings(&state, candidate.clone());
    if candidate.mode == "lan" {
        let daemon = state.daemon.clone();
        tauri::async_runtime::spawn(async move {
            let _ = daemon.connect().await;
        });
        return Ok(ConnectionSetResult {
            ok: true,
            error: None,
        });
    }
    Ok(match crate::supervisor::ensure_daemon_running(&app).await {
        Ok(()) => ConnectionSetResult {
            ok: true,
            error: None,
        },
        Err(error) => ConnectionSetResult {
            ok: false,
            error: Some(error),
        },
    })
}

#[tauri::command]
pub async fn connection_test(
    state: State<'_, AppState>,
    update: ConnectionUpdate,
) -> Result<ConnectionTestResult, String> {
    let candidate = {
        let current = state.connection.lock().unwrap();
        merged_connection_update(&current, &update)
    };
    if let Some(problem) = connection_settings_problem(&candidate) {
        return Ok(test_result_error(String::new(), problem));
    }
    if candidate.mode == "lan" && candidate.token.is_none() {
        return Ok(test_result_error(
            String::new(),
            "请填写局域网 Runtime 的握手令牌",
        ));
    }
    let (target, auth) = connection_target(&candidate);
    let endpoint = target.label();
    Ok(match probe_connection(&target, &auth).await {
        Ok(protocol_version) => ConnectionTestResult {
            ok: true,
            endpoint,
            error: None,
            protocol_version,
        },
        Err(error) => ConnectionTestResult {
            ok: false,
            endpoint,
            error: Some(error.message),
            protocol_version: None,
        },
    })
}

#[tauri::command]
pub fn connection_reveal_token(state: State<'_, AppState>) -> Option<String> {
    state.connection.lock().unwrap().token.clone()
}

#[tauri::command]
pub fn connection_local_token() -> Option<String> {
    read_daemon_token()
}

#[tauri::command]
pub fn overlay_active(app: AppHandle) -> bool {
    crate::overlay::is_overlay_active(&app)
}

#[tauri::command]
pub fn approval_current(app: AppHandle) -> serde_json::Value {
    crate::approval::payload_to_value(crate::approval::current_payload(&app))
}

/// 审批弹窗的「允许 / 拒绝」：转发 `agent.respondApproval` 给 Runtime，随后收起弹窗。
/// 与 Electron 通知按钮一致，失败时不阻塞界面（主窗口内仍可重新处理该审批）。
#[tauri::command]
pub async fn approval_respond(
    app: AppHandle,
    call_id: String,
    approve: bool,
) -> Result<(), String> {
    let daemon = {
        let state = app.state::<AppState>();
        state.daemon.clone()
    };
    let _ = daemon
        .request(
            "agent.respondApproval",
            serde_json::json!({ "callId": call_id, "approve": approve }),
            Some(8_000),
        )
        .await;
    crate::approval::dismiss(&app);
    Ok(())
}

#[tauri::command]
pub fn approval_open_main(app: AppHandle) {
    crate::approval::open_in_main(&app);
}

#[tauri::command]
pub fn window_minimize(app: AppHandle) {
    if let Some(window) = crate::state::main_window(&app) {
        let _ = window.minimize();
    }
}

/// 切换最大化并返回切换后的状态（true = 已最大化）。
#[tauri::command]
pub fn window_toggle_maximize(app: AppHandle) -> bool {
    let Some(window) = crate::state::main_window(&app) else {
        return false;
    };
    let maximized = window.is_maximized().unwrap_or(false);
    let _ = if maximized {
        window.unmaximize()
    } else {
        window.maximize()
    };
    !maximized
}

#[tauri::command]
pub fn window_maximized(app: AppHandle) -> bool {
    crate::state::main_window(&app)
        .and_then(|window| window.is_maximized().ok())
        .unwrap_or(false)
}

/// 自绘关闭按钮：走与系统关闭按钮相同的 CloseRequested 流程（最小化到托盘 / 退出提示）。
#[tauri::command]
pub fn window_close(app: AppHandle) {
    if let Some(window) = crate::state::main_window(&app) {
        let _ = window.close();
    }
}

/// E2E 专用：模拟一条 daemon 审批请求以驱动审批弹窗（仅 debug 构建且 `HAOYUE_E2E=1` 时可用）。
///
/// WebDriver/CDP 冒烟无法让真实 Runtime 按需发出 `approval_request`，因此提供该受控入口；
/// 正式安装包（release）与普通运行均返回错误，不暴露任何能力。
#[tauri::command]
pub async fn e2e_show_approval(app: AppHandle) -> Result<bool, String> {
    if !cfg!(debug_assertions) || !paths::is_e2e() {
        return Err("E2E 命令仅在 debug 构建且 HAOYUE_E2E=1 时可用".into());
    }
    let message: DaemonMessage = serde_json::from_value(serde_json::json!({
        "event": "approval_request",
        "data": "E2E 模拟命令执行",
        "details": { "callId": "e2e-approval-1", "tool": "shell", "reason": "E2E UI 冒烟" }
    }))
    .map_err(|error| error.to_string())?;
    Ok(crate::approval::show_approval(&app, &message))
}

/// E2E 专用：返回托盘与全局快捷键的注册状态，供 UI 冒烟断言（仅 debug + `HAOYUE_E2E=1`）。
#[tauri::command]
pub fn e2e_runtime_probe(app: AppHandle) -> Result<Value, String> {
    if !cfg!(debug_assertions) || !paths::is_e2e() {
        return Err("E2E 命令仅在 debug 构建且 HAOYUE_E2E=1 时可用".into());
    }
    let shortcuts = app.state::<AppState>().shortcuts.lock().unwrap().len();
    let tray_ready = app.tray_by_id("main").is_some();
    Ok(serde_json::json!({
        "trayReady": tray_ready,
        "shortcutCount": shortcuts,
    }))
}
