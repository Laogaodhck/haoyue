//! 更新检查、后台下载与安装状态机（对齐 Electron 版 `update-manager.ts` 的状态字段）。
//!
//! Windows 打包版（Tauri 壳）：检查 GitHub Releases → 找到 `Haoyue-Rust-Setup-<版本>-win-x64.exe`
//! 与 `SHA256SUMS.txt` 后自动后台下载 → 流式下载同时计算 SHA-256 并与清单比对 →
//! `phase=downloaded / canInstall=true` → `updates.install()` 拉起 NSIS 静默安装（`/S`）并优雅退出，
//! 安装结束后重新拉起应用。
//!
//! 其他平台或发布资产缺失时降级为「引导前往发布页手动下载」，`manualDownload=true`。

use std::fs;
use std::io::{Read, Write};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::Value;
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

use crate::models::{UpdateCheckResult, UpdateStatus};
use crate::paths::{self, APP_VERSION};
use crate::state::AppState;
use crate::util::iso8601_now;

pub const UPDATE_REPO: &str = "Laogaodhck/haoyue";
pub const RELEASES_PAGE: &str = "https://github.com/Laogaodhck/haoyue/releases";
const CHECK_INTERVAL: Duration = Duration::from_secs(10 * 60);
const CHECK_TIMEOUT: Duration = Duration::from_secs(8);
const CHECKSUMS_TIMEOUT: Duration = Duration::from_secs(15);
/// 下载时单次网络读取的停滞超时（不是整包超时，避免大包在慢速网络被误杀）。
const DOWNLOAD_STALL_TIMEOUT: Duration = Duration::from_secs(30);
/// 建立连接超时（直连 github.com 受阻时尽快失败并切到下一个候选源）。
const DOWNLOAD_CONNECT_TIMEOUT: Duration = Duration::from_secs(15);
/// 域名解析超时（重定向到 release-assets.githubusercontent.com 等域名时避免无限等待）。
const DOWNLOAD_RESOLVE_TIMEOUT: Duration = Duration::from_secs(10);
/// 等待响应头超时。
const DOWNLOAD_RESPONSE_TIMEOUT: Duration = Duration::from_secs(20);
/// 慢启动探测窗口：连接建立后若在窗口内收到的有效数据低于阈值，且还有备用源，则切换下载源。
const SLOW_SOURCE_WINDOW: Duration = Duration::from_secs(25);
const SLOW_SOURCE_MIN_BYTES: u64 = 512 * 1024;

/// 慢源判定：仅在还有备用源时启用，避免把「唯一可用但很慢」的源也提前中断。
fn is_source_too_slow(
    has_alternative: bool,
    elapsed: Duration,
    received_this_attempt: u64,
) -> bool {
    has_alternative
        && elapsed >= SLOW_SOURCE_WINDOW
        && received_this_attempt < SLOW_SOURCE_MIN_BYTES
}
const AUTO_CHECK_DELAY_MS: u64 = 4_000;
const MAX_RELEASE_JSON_BYTES: u64 = 2 * 1024 * 1024;
const MAX_CHECKSUM_FILE_BYTES: u64 = 1024 * 1024;
const DOWNLOAD_BUFFER_BYTES: usize = 64 * 1024;
const PROGRESS_UNKNOWN_TOTAL_STEP: u64 = 1024 * 1024;
const MAX_RELEASE_NOTES_CHARS: usize = 4_000;

/// Rust/Tauri 壳安装器在 Release 中的资产名前缀（与 `.github/workflows/release.yml` 保持一致）。
pub const RUST_INSTALLER_PREFIX: &str = "Haoyue-Rust-Setup-";
/// CUDA12 加速扩展包（精简安装包按需下载后解压到 Runtime 的 `runtimes/win-x64/native/cuda12`）。
pub const CUDA_EXTENSION_PREFIX: &str = "Haoyue-Cuda12-Extension-";
pub const CHECKSUMS_ASSET_NAME: &str = "SHA256SUMS.txt";
const TRUSTED_DOWNLOAD_PREFIX: &str = "https://github.com/Laogaodhck/haoyue/releases/download/";
/// 国内网络直连 `github.com` 常被重置/超时；直连失败时依次尝试这些镜像前缀（前缀 + 完整 GitHub URL）。
/// 可通过环境变量 `HAOYUE_DOWNLOAD_MIRRORS`（逗号分隔，设为空或 `none` 可禁用）覆盖。
const DEFAULT_DOWNLOAD_MIRRORS: [&str; 1] = ["https://gh-proxy.com/"];
const DOWNLOAD_MIRROR_ENV: &str = "HAOYUE_DOWNLOAD_MIRRORS";
const MAX_DOWNLOAD_MIRRORS: usize = 5;

#[derive(Debug, Clone)]
pub struct UpdatePrefs {
    pub channel: String,
    pub skipped_version: String,
}

impl Default for UpdatePrefs {
    fn default() -> Self {
        Self {
            channel: "stable".into(),
            skipped_version: String::new(),
        }
    }
}

/// 已下载并通过校验、等待安装的安装包。
#[derive(Debug, Clone)]
pub struct PendingInstaller {
    pub version: String,
    pub path: PathBuf,
}

pub struct UpdateManagerState {
    pub status: UpdateStatus,
    pub prefs: UpdatePrefs,
    pub checking: bool,
    pub current_version: String,
    pub enabled: bool,
    /// 是否有后台下载任务在跑（跳版本 / 切换通道 / 重新检查前会先作废旧任务）。
    pub downloading: bool,
    /// 下载代次：作废旧任务时自增，旧任务在下次进度/结束回调时发现代次不匹配即安静退出。
    pub download_generation: u64,
    /// 已下载完成、可安装的安装包。
    pub pending_installer: Option<PendingInstaller>,
}

/// 一次发布查询的完整结果（供状态机决定是否自动下载）。
#[derive(Debug, Clone)]
pub struct ReleaseInfo {
    pub version: String,
    pub release_url: String,
    pub release_notes: Option<String>,
    pub release_date: Option<String>,
    pub installer_name: String,
    pub installer_url: Option<String>,
    /// GitHub Release API 返回的官方资产摘要（`digest: "sha256:<hex>"`），用于镜像下载时的信任锚点。
    pub installer_sha256: Option<String>,
    pub checksums_url: Option<String>,
    pub checksums_sha256: Option<String>,
    /// 精简安装包配套的 CUDA12 加速扩展包（缺失时表示该版本只支持 CPU 推理）。
    pub cuda_extension_url: Option<String>,
    pub cuda_extension_size: Option<u64>,
    pub cuda_extension_sha256: Option<String>,
}

/// 官方摘要锚点：来自 GitHub Release API 的 `digest` 字段（由 GitHub 计算，不依赖下载镜像）。
#[derive(Debug, Clone, Default)]
pub struct DigestAnchors {
    pub checksums_sha256: Option<String>,
    pub target_sha256: Option<String>,
}

#[derive(Debug)]
pub(crate) enum DownloadError {
    /// 任务已被新的检查 / 跳版本 / 切换通道作废，不需要更新状态。
    Cancelled,
    Failed(String),
}

fn prefs_file() -> PathBuf {
    paths::user_data_dir().join("update-prefs.json")
}

fn updates_dir() -> PathBuf {
    paths::user_data_dir().join("updates")
}

fn normalize_update_channel(value: Option<&str>) -> String {
    if value == Some("beta") {
        "beta".into()
    } else {
        "stable".into()
    }
}

pub fn read_update_prefs(file: &Path) -> UpdatePrefs {
    let Ok(text) = fs::read_to_string(file) else {
        return UpdatePrefs::default();
    };
    let Ok(Value::Object(map)) = serde_json::from_str::<Value>(&text) else {
        return UpdatePrefs::default();
    };
    UpdatePrefs {
        channel: normalize_update_channel(map.get("channel").and_then(Value::as_str)),
        skipped_version: map
            .get("skippedVersion")
            .and_then(Value::as_str)
            .map(|value| value.trim().to_string())
            .unwrap_or_default(),
    }
}

pub fn write_update_prefs(file: &Path, prefs: &UpdatePrefs) {
    if let Some(parent) = file.parent() {
        let _ = fs::create_dir_all(parent);
    }
    let payload = serde_json::json!({
        "channel": prefs.channel,
        "skippedVersion": prefs.skipped_version,
    });
    let _ = fs::write(
        file,
        format!(
            "{}\n",
            serde_json::to_string_pretty(&payload).unwrap_or_default()
        ),
    );
}

/// 更新器是否启用：仅打包版（release 且非 E2E）启用。
fn updater_enabled() -> bool {
    !paths::is_dev() && !paths::is_e2e()
}

fn disabled_reason() -> &'static str {
    if cfg!(any(target_os = "windows", target_os = "linux")) {
        "开发模式或未打包版本不启用自动更新"
    } else {
        "当前平台暂不支持应用内自动更新，请从发布页下载新版本"
    }
}

pub fn initial_state() -> UpdateManagerState {
    let prefs = read_update_prefs(&prefs_file());
    let enabled = updater_enabled();
    let status = UpdateStatus {
        phase: if enabled { "idle" } else { "disabled" }.into(),
        current_version: APP_VERSION.to_string(),
        channel: prefs.channel.clone(),
        latest_version: None,
        release_notes: None,
        release_date: None,
        progress: None,
        transferred: None,
        total: None,
        can_install: false,
        manual_download: Some(!cfg!(target_os = "windows")),
        skipped_version: if prefs.skipped_version.is_empty() {
            None
        } else {
            Some(prefs.skipped_version.clone())
        },
        message: if enabled {
            None
        } else {
            Some(disabled_reason().to_string())
        },
        last_checked_at: None,
    };
    UpdateManagerState {
        status,
        prefs,
        checking: false,
        current_version: APP_VERSION.to_string(),
        enabled,
        downloading: false,
        download_generation: 0,
        pending_installer: None,
    }
}

/// 启动后延迟 4 秒静默检查一次（对齐 Electron 版 autoCheckDelayMs）。
pub fn spawn_auto_check(app: AppHandle) {
    let enabled = updater_enabled();
    if !enabled {
        return;
    }
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(AUTO_CHECK_DELAY_MS)).await;
        let _ = check(&app, false).await;
    });
}

pub fn get_status(app: &AppHandle) -> UpdateStatus {
    app.state::<AppState>()
        .updates
        .lock()
        .unwrap()
        .status
        .clone()
}

/// 在锁内修改状态 → 释放锁 → 广播 `updates:status-changed`。
pub fn publish_status<F: FnOnce(&mut UpdateManagerState)>(
    app: &AppHandle,
    apply: F,
) -> UpdateStatus {
    let state = app.state::<AppState>();
    let status = {
        let mut guard = state.updates.lock().unwrap();
        apply(&mut guard);
        guard.status.clone()
    };
    let _ = app.emit("updates:status-changed", &status);
    status
}

/// 仅当 `generation` 仍是当前下载代次时应用变更并广播（旧下载任务的回调直接丢弃）。
fn publish_if_current<F: FnOnce(&mut UpdateManagerState)>(
    app: &AppHandle,
    generation: u64,
    apply: F,
) -> bool {
    let state = app.state::<AppState>();
    let status = {
        let mut guard = state.updates.lock().unwrap();
        if !guard.downloading || guard.download_generation != generation {
            return false;
        }
        apply(&mut guard);
        guard.status.clone()
    };
    let _ = app.emit("updates:status-changed", &status);
    true
}

/// 作废当前下载任务并取回待清理的安装包（调用方在释放锁后删除文件）。
fn cancel_active_download(guard: &mut UpdateManagerState) -> Option<PendingInstaller> {
    guard.download_generation = guard.download_generation.wrapping_add(1);
    guard.downloading = false;
    guard.pending_installer.take()
}

fn remove_pending_file(pending: Option<PendingInstaller>) {
    if let Some(pending) = pending {
        let _ = fs::remove_file(&pending.path);
    }
}

/// 手动/自动检查更新。`manual=true` 时把此前跳过的版本重新纳入候选。
pub async fn check(app: &AppHandle, manual: bool) -> UpdateStatus {
    let state = app.state::<AppState>();
    let current_version = {
        let mut guard = state.updates.lock().unwrap();
        if !guard.enabled || guard.checking || guard.downloading {
            return guard.status.clone();
        }
        guard.checking = true;
        guard.current_version.clone()
    };
    publish_status(app, |manager| {
        manager.status.phase = "checking".into();
        manager.status.message = None;
        manager.status.progress = None;
        manager.status.transferred = None;
        manager.status.total = None;
        manager.status.can_install = false;
    });
    finish_check(app, manual, current_version).await
}

fn fail_check(app: &AppHandle, message: String) -> UpdateStatus {
    publish_status(app, |manager| {
        manager.checking = false;
        manager.status.phase = "error".into();
        manager.status.can_install = false;
        manager.status.progress = None;
        manager.status.transferred = None;
        manager.status.total = None;
        manager.status.message = Some(message);
        manager.status.last_checked_at = Some(iso8601_now());
    })
}

async fn finish_check(app: &AppHandle, manual: bool, current_version: String) -> UpdateStatus {
    let fetched = tauri::async_runtime::spawn_blocking(fetch_latest_release_blocking).await;
    let release = match fetched {
        Ok(Ok(release)) => release,
        Ok(Err(error)) => return fail_check(app, error),
        Err(_) => return fail_check(app, "检查更新任务失败".into()),
    };

    if !is_newer_version(&release.version, &current_version) {
        return publish_status(app, |manager| {
            manager.checking = false;
            manager.status.phase = "not-available".into();
            manager.status.latest_version = Some(release.version.clone());
            manager.status.release_notes = None;
            manager.status.release_date = None;
            manager.status.can_install = false;
            manager.status.progress = None;
            manager.status.transferred = None;
            manager.status.total = None;
            manager.status.last_checked_at = Some(iso8601_now());
            manager.status.message = None;
        });
    }

    let version = release.version.clone();
    let state = app.state::<AppState>();
    let skipped = {
        let guard = state.updates.lock().unwrap();
        guard.prefs.skipped_version == version && !version.is_empty()
    };
    if skipped && !manual {
        return publish_status(app, |manager| {
            manager.checking = false;
            manager.status.phase = "idle".into();
            manager.status.latest_version = Some(version.clone());
            manager.status.can_install = false;
            manager.status.manual_download = Some(!cfg!(target_os = "windows"));
            manager.status.progress = None;
            manager.status.transferred = None;
            manager.status.total = None;
            manager.status.last_checked_at = Some(iso8601_now());
            manager.status.message = Some(format!("已跳过版本 v{version}"));
        });
    }
    if skipped && manual {
        let mut guard = state.updates.lock().unwrap();
        if guard.prefs.skipped_version == version {
            guard.prefs.skipped_version.clear();
        }
        write_update_prefs(&prefs_file(), &guard.prefs);
    }

    let auto_download = can_auto_install(&release);
    publish_status(app, |manager| {
        manager.checking = false;
        manager.status.phase = "available".into();
        manager.status.latest_version = Some(release.version.clone());
        manager.status.release_notes = release.release_notes.clone();
        manager.status.release_date = release.release_date.clone();
        manager.status.skipped_version = if manager.prefs.skipped_version.is_empty() {
            None
        } else {
            Some(manager.prefs.skipped_version.clone())
        };
        manager.status.can_install = false;
        manager.status.manual_download = Some(!auto_download);
        manager.status.progress = None;
        manager.status.transferred = None;
        manager.status.total = None;
        manager.status.last_checked_at = Some(iso8601_now());
        manager.status.message = Some(if auto_download {
            format!("发现新版本 v{}，正在后台下载安装包…", release.version)
        } else {
            format!(
                "发现新版本 v{}，请前往 Releases 下载安装包",
                release.version
            )
        });
    });

    if auto_download {
        let generation = {
            let mut guard = state.updates.lock().unwrap();
            let removed = cancel_active_download(&mut guard);
            drop(guard);
            remove_pending_file(removed);
            let mut guard = state.updates.lock().unwrap();
            guard.downloading = true;
            guard.download_generation = guard.download_generation.wrapping_add(1);
            guard.download_generation
        };
        spawn_download(app.clone(), generation, release);
    }
    get_status(app)
}

/// 只有 Windows 打包版且发布资产齐全（安装器 + SHA256SUMS.txt）时才启用应用内下载安装。
fn can_auto_install(release: &ReleaseInfo) -> bool {
    cfg!(target_os = "windows")
        && release.installer_url.is_some()
        && release.checksums_url.is_some()
}

fn spawn_download(app: AppHandle, generation: u64, release: ReleaseInfo) {
    let (Some(installer_url), Some(checksums_url)) =
        (release.installer_url.clone(), release.checksums_url.clone())
    else {
        publish_if_current(&app, generation, |manager| {
            manager.downloading = false;
            manager.status.manual_download = Some(true);
            manager.status.message = Some(format!(
                "发现新版本 v{}，请前往 Releases 下载安装包",
                release.version
            ));
        });
        return;
    };
    let version = release.version.clone();
    let filename = release.installer_name.clone();
    let anchors = DigestAnchors {
        checksums_sha256: release.checksums_sha256.clone(),
        target_sha256: release.installer_sha256.clone(),
    };
    let mirrors = download_mirror_prefixes();
    let dir = updates_dir();
    let progress_app = app.clone();
    let cancel_app = app.clone();
    tauri::async_runtime::spawn(async move {
        // 先同步广播「开始下载」，让前端从 available 切到 downloading。
        emit_download_progress(&app, generation, 0, None);
        let downloaded = tauri::async_runtime::spawn_blocking(move || {
            let mut last_percent: Option<u32> = None;
            let mut last_emitted_bytes: u64 = 0;
            let mut on_progress = |transferred: u64, total: Option<u64>| {
                let percent = total
                    .filter(|value| *value > 0)
                    .map(|value| (transferred.min(value).saturating_mul(100) / value) as u32);
                let should_emit = match (percent, last_percent) {
                    (Some(current), Some(last)) => current != last,
                    (Some(_), None) => true,
                    (None, _) => {
                        transferred == 0
                            || transferred.saturating_sub(last_emitted_bytes)
                                >= PROGRESS_UNKNOWN_TOTAL_STEP
                    }
                };
                if !should_emit {
                    return;
                }
                last_percent = percent;
                last_emitted_bytes = transferred;
                emit_download_progress(&progress_app, generation, transferred, total);
            };
            download_and_verify_with_options_blocking(
                DownloadOptions {
                    installer_url: &installer_url,
                    checksums_url: &checksums_url,
                    anchors: &anchors,
                    mirrors: &mirrors,
                    dest_dir: &dir,
                    filename: &filename,
                },
                &mut on_progress,
                &|| is_download_cancelled(&cancel_app, generation),
            )
        })
        .await;

        let outcome = match downloaded {
            Ok(result) => result,
            Err(_) => Err(DownloadError::Failed("下载任务线程异常退出".into())),
        };
        match outcome {
            Ok(path) => {
                let size = fs::metadata(&path).map(|meta| meta.len()).unwrap_or(0);
                publish_if_current(&app, generation, |manager| {
                    manager.downloading = false;
                    manager.pending_installer = Some(PendingInstaller {
                        version: version.clone(),
                        path: path.clone(),
                    });
                    manager.status.phase = "downloaded".into();
                    manager.status.progress = Some(100);
                    manager.status.transferred = Some(size);
                    manager.status.total = Some(size);
                    manager.status.can_install = true;
                    manager.status.manual_download = Some(false);
                    manager.status.message = Some(format!(
                        "新版本 v{version} 已下载并通过 SHA-256 校验，点击「重启并安装」完成升级"
                    ));
                });
            }
            Err(DownloadError::Cancelled) => {}
            Err(DownloadError::Failed(message)) => {
                publish_if_current(&app, generation, |manager| {
                    manager.downloading = false;
                    manager.pending_installer = None;
                    manager.status.phase = "error".into();
                    manager.status.can_install = false;
                    manager.status.progress = None;
                    manager.status.transferred = None;
                    manager.status.total = None;
                    manager.status.message = Some(format!("下载更新失败：{message}"));
                });
            }
        }
    });
}

fn is_download_cancelled(app: &AppHandle, generation: u64) -> bool {
    let state = app.state::<AppState>();
    let guard = state.updates.lock().unwrap();
    !guard.downloading || guard.download_generation != generation
}

fn emit_download_progress(app: &AppHandle, generation: u64, transferred: u64, total: Option<u64>) {
    let percent = total
        .filter(|value| *value > 0)
        .map(|value| (transferred.min(value).saturating_mul(100) / value).min(100) as u32);
    publish_if_current(app, generation, |manager| {
        let version = manager.status.latest_version.clone().unwrap_or_default();
        manager.status.phase = "downloading".into();
        manager.status.progress = percent;
        manager.status.transferred = Some(transferred);
        manager.status.total = total;
        manager.status.can_install = false;
        manager.status.manual_download = Some(false);
        manager.status.message = Some(match percent {
            Some(value) => format!("正在下载新版本 v{version}（{value}%）…"),
            None => format!("正在下载新版本 v{version}…"),
        });
    });
}

pub fn skip_version(app: &AppHandle, version: Option<String>) -> UpdateStatus {
    let state = app.state::<AppState>();
    let (target, removed) = {
        let mut guard = state.updates.lock().unwrap();
        let target = version
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| guard.status.latest_version.clone().unwrap_or_default())
            .trim()
            .to_string();
        if target.is_empty() {
            return guard.status.clone();
        }
        guard.prefs.skipped_version = target.clone();
        guard.checking = false;
        write_update_prefs(&prefs_file(), &guard.prefs);
        let removed = cancel_active_download(&mut guard);
        (target, removed)
    };
    remove_pending_file(removed);
    publish_status(app, |manager| {
        if matches!(manager.status.phase.as_str(), "downloaded" | "downloading") {
            manager.status.phase = "idle".into();
        }
        manager.status.skipped_version = Some(target.clone());
        manager.status.can_install = false;
        manager.status.progress = None;
        manager.status.transferred = None;
        manager.status.total = None;
        manager.status.message = Some(format!("已跳过版本 v{target}"));
    })
}

pub fn set_channel(app: &AppHandle, channel: &str) -> UpdateStatus {
    let normalized = normalize_update_channel(Some(channel));
    let (enabled, current_version, removed) = {
        let state = app.state::<AppState>();
        let mut guard = state.updates.lock().unwrap();
        guard.prefs.channel = normalized.clone();
        write_update_prefs(&prefs_file(), &guard.prefs);
        let removed = cancel_active_download(&mut guard);
        let enabled = guard.enabled;
        let current_version = guard.current_version.clone();
        if enabled && !guard.checking {
            guard.checking = true;
        }
        (enabled, current_version, removed)
    };
    remove_pending_file(removed);
    let status = publish_status(app, |manager| {
        manager.status.channel = normalized.clone();
        manager.status.phase = if enabled { "idle" } else { "disabled" }.into();
        manager.status.message = if enabled {
            None
        } else {
            Some(disabled_reason().to_string())
        };
        manager.status.can_install = false;
        manager.status.progress = None;
        manager.status.transferred = None;
        manager.status.total = None;
        if enabled {
            // 与 Electron 版一致：切换通道后立刻开始一次静默检查。
            manager.status.phase = "checking".into();
        }
    });
    if enabled {
        let app_handle = app.clone();
        tauri::async_runtime::spawn(async move {
            finish_check(&app_handle, false, current_version).await;
        });
    }
    status
}

/// 安装已下载并校验通过的更新（Windows：NSIS 静默安装 + 自动重启应用）。
/// 没有待安装的安装包时安全空操作。
pub fn install(app: &AppHandle) {
    let state = app.state::<AppState>();
    let pending = {
        let mut guard = state.updates.lock().unwrap();
        let latest = guard.status.latest_version.clone().unwrap_or_default();
        match guard.pending_installer.take() {
            Some(pending) if pending.version == latest && pending.path.is_file() => {
                guard.status.can_install = false;
                guard.status.message = Some(format!("正在退出并安装 v{}…", pending.version));
                Some(pending)
            }
            _ => None,
        }
    };
    let Some(pending) = pending else {
        return;
    };
    let _ = app.emit("updates:status-changed", get_status(app));

    // 升级前数据库快照：调用同版本 Runtime CLI 的在线备份命令，失败则中止安装并保留待安装包。
    // 测试钩子（只记录安装脚本）下跳过，避免单测启动真实 Runtime 进程。
    #[cfg(target_os = "windows")]
    if std::env::var_os("HAOYUE_INSTALL_SCRIPT_OUT").is_none() {
        let from_version = app.package_info().version.to_string();
        if let Err(error) = backup_database_before_update(&from_version, &pending.version) {
            publish_status(app, |manager| {
                manager.pending_installer = Some(pending.clone());
                manager.status.phase = "downloaded".into();
                manager.status.can_install = true;
                manager.status.message = Some(format!("升级前数据库备份失败：{error}"));
            });
            return;
        }
    }

    #[cfg(target_os = "windows")]
    let spawned = spawn_windows_installer(&pending.path);
    #[cfg(not(target_os = "windows"))]
    let spawned: Result<(), String> = Err("当前平台不支持应用内安装".into());

    match spawned {
        Ok(()) => crate::state::shutdown_and_exit(app.clone()),
        Err(error) => {
            publish_status(app, |manager| {
                manager.pending_installer = Some(pending.clone());
                manager.status.phase = "downloaded".into();
                manager.status.can_install = true;
                manager.status.message = Some(format!("启动安装程序失败：{error}"));
            });
        }
    }
}

/// 组装 Windows 下由隐藏 `cmd.exe` 执行的安装脚本：
/// 先短暂等待本进程退出（`ping` 充当无控制台延时），再 `/S` 静默安装，安装结束后拉起新版本。
/// 若 Tauri NSIS 安装器自身已拉起应用，单实例插件会把重复实例折叠到已有窗口。
fn build_windows_install_script(installer: &str, relaunch_exe: &str) -> String {
    format!("ping -n 2 127.0.0.1 > nul & \"{installer}\" /S && start \"\" \"{relaunch_exe}\"")
}

#[cfg(target_os = "windows")]
fn launch_windows_install_script(script: &str, hook: Option<&Path>) -> Result<(), String> {
    // 测试/E2E 钩子：设置 HAOYUE_INSTALL_SCRIPT_OUT 时只记录将执行的安装脚本，
    // 不真正拉起 NSIS 安装器，便于验证 install() 的状态转换与脚本内容。
    if let Some(path) = hook {
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        return fs::write(path, script).map_err(|error| error.to_string());
    }
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;
    const DETACHED_PROCESS: u32 = 0x0000_0008;

    // 注意：不能用 `Command::args(["/C", script])` —— Rust 的默认参数转义会把脚本里的
    // `"` 转成 `\"`，而 cmd.exe 不认反斜杠转义，带引号的安装器/重启路径会执行失败。
    // 这里用 `raw_arg` 按 cmd 规则原样拼接：`/D /S /C "<script>"`（/S 去掉最外层引号，
    // 脚本内部的引号保留给路径使用）。
    let mut command = Command::new("cmd.exe");
    command
        .raw_arg(format!("/D /S /C \"{script}\""))
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW | DETACHED_PROCESS);
    command
        .spawn()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

/// 安装器 Authenticode 校验结果判定（纯函数，便于单测）。
/// - `Valid`：证书链与哈希均有效，放行；
/// - `NotSigned`：未配置签名强制要求的构建允许（兼容未配置证书的灰度版本）；
///   当构建期设置了 `HAOYUE_REQUIRE_SIGNED_UPDATE=1`（Release 配置证书时注入）则拒绝；
/// - 其余状态（`HashMismatch` / `NotTrusted` / `UnknownError` 等）：一律拒绝，
///   避免被替换或证书链异常的安装器被静默执行。
fn installer_signature_verdict(status: &str, require_signed: bool) -> Result<(), String> {
    match status.trim() {
        "Valid" => Ok(()),
        "NotSigned" if !require_signed => Ok(()),
        "NotSigned" => Err("安装器未签名，当前发布通道要求 Authenticode 签名".into()),
        other => Err(format!("安装器 Authenticode 校验失败：{other}")),
    }
}

/// 调用 Windows 自带的 `Get-AuthenticodeSignature` 校验安装器签名。
/// 这里只依赖系统组件，不引入额外 crate；校验在 SHA-256 摘要比对之后、拉起安装器之前执行。
#[cfg(target_os = "windows")]
fn verify_windows_installer_signature(installer: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let output = Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "$ErrorActionPreference='Stop'; (Get-AuthenticodeSignature -LiteralPath $env:HAOYUE_SIGNATURE_TARGET).Status.ToString()",
        ])
        .env("HAOYUE_SIGNATURE_TARGET", installer)
        .stdin(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .output()
        .map_err(|error| format!("无法启动 Authenticode 校验：{error}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("Authenticode 校验命令失败：{}", stderr.trim()));
    }
    let status = String::from_utf8_lossy(&output.stdout);
    let require_signed = matches!(option_env!("HAOYUE_REQUIRE_SIGNED_UPDATE"), Some("1"));
    installer_signature_verdict(&status, require_signed)
}

#[cfg(target_os = "windows")]
fn spawn_windows_installer(installer: &Path) -> Result<(), String> {
    let exe = std::env::current_exe().map_err(|error| error.to_string())?;
    let script = build_windows_install_script(&installer.to_string_lossy(), &exe.to_string_lossy());
    let hook = std::env::var_os("HAOYUE_INSTALL_SCRIPT_OUT").map(PathBuf::from);
    if hook.is_none() {
        verify_windows_installer_signature(installer)?;
    }
    launch_windows_install_script(&script, hook.as_deref())
}

/// 升级前快照默认保留份数（按修改时间倒序保留最新 5 份）。
pub const PRE_UPGRADE_BACKUP_KEEP: usize = 5;
/// 升级前数据库快照子目录（相对 Haoyue 主目录）。
pub const PRE_UPGRADE_BACKUP_SUBDIR: &str = "backups/pre-upgrade";

/// 升级前快照目录：优先读取 HAOYUE_HOME（与 Runtime HaoyuePaths 保持一致），否则 ~/.haoyue。
pub fn pre_upgrade_backup_dir() -> PathBuf {
    let home = std::env::var_os("HAOYUE_HOME")
        .filter(|value| !value.to_string_lossy().trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| paths::home_dir().join(".haoyue"));
    home.join(PRE_UPGRADE_BACKUP_SUBDIR)
}

/// 清理旧版本号中的路径分隔符等不安全字符，避免生成越界文件名。
pub fn sanitize_version_for_backup(version: &str) -> String {
    version
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || ch == '.' || ch == '-' {
                ch
            } else {
                '_'
            }
        })
        .collect()
}

/// 生成升级前快照路径：haoyue-v&lt;from&gt;-to-v&lt;to&gt;-&lt;unix 秒&gt;.db。
pub fn pre_upgrade_backup_path(
    directory: &Path,
    from_version: &str,
    to_version: &str,
    unix_seconds: u64,
) -> PathBuf {
    directory.join(format!(
        "haoyue-v{}-to-v{}-{}.db",
        sanitize_version_for_backup(from_version),
        sanitize_version_for_backup(to_version),
        unix_seconds
    ))
}

/// 仅保留目录中最新 `keep` 份 `.db` 快照（修改时间倒序）。
pub fn prune_pre_upgrade_backups(directory: &Path, keep: usize) {
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
        .filter_map(|entry| entry.ok())
        .map(|entry| entry.path())
        .filter(|path| path.extension().and_then(|ext| ext.to_str()) == Some("db"))
        .filter_map(|path| {
            let modified = fs::metadata(&path).and_then(|meta| meta.modified()).ok()?;
            Some((modified, path))
        })
        .collect();
    files.sort_by_key(|(modified, _)| std::cmp::Reverse(*modified));
    for (_, path) in files.into_iter().skip(keep) {
        let _ = fs::remove_file(path);
    }
}

/// 升级前调用 Runtime CLI `haoyue db backup <path>` 生成一致性快照，并清理超出保留份数的旧快照。
#[cfg(target_os = "windows")]
pub fn backup_database_before_update(
    from_version: &str,
    to_version: &str,
) -> Result<PathBuf, String> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{SystemTime, UNIX_EPOCH};
    const CREATE_NO_WINDOW: u32 = 0x0800_0000;

    let runtime = paths::resolve_runtime_executable()
        .ok_or_else(|| "找不到 Haoyue Runtime 可执行文件".to_string())?;
    let directory = pre_upgrade_backup_dir();
    fs::create_dir_all(&directory).map_err(|error| format!("无法创建快照目录：{error}"))?;
    let seconds = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_secs();
    let destination = pre_upgrade_backup_path(&directory, from_version, to_version, seconds);
    let mut child = Command::new(&runtime)
        .arg("db")
        .arg("backup")
        .arg(&destination)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()
        .map_err(|error| format!("无法启动 Runtime 备份命令：{error}"))?;
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                if !status.success() {
                    return Err(format!(
                        "Runtime 备份命令退出码 {}",
                        status.code().unwrap_or(-1)
                    ));
                }
                break;
            }
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Err("Runtime 备份命令超时（60 秒）".into());
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(100)),
            Err(error) => return Err(format!("等待 Runtime 备份命令失败：{error}")),
        }
    }
    let metadata =
        fs::metadata(&destination).map_err(|error| format!("未生成数据库快照：{error}"))?;
    if metadata.len() == 0 {
        return Err("数据库快照为空文件".into());
    }
    prune_pre_upgrade_backups(&directory, PRE_UPGRADE_BACKUP_KEEP);
    Ok(destination)
}

// ---------------------------------------------------------------------------
// 版本比较、发布信息解析与安装包下载（纯函数，便于单测）
// ---------------------------------------------------------------------------

pub fn normalize_version(raw: &str) -> String {
    let trimmed = raw.trim();
    let stripped = trimmed
        .strip_prefix('v')
        .or_else(|| trimmed.strip_prefix('V'))
        .unwrap_or(trimmed);
    stripped.to_string()
}

fn parse_version(raw: &str) -> (Vec<i64>, String) {
    let normalized = normalize_version(raw);
    let mut parts = normalized.splitn(2, '-');
    let core = parts.next().unwrap_or("");
    let prerelease = parts.next().unwrap_or("").to_string();
    let numbers = core
        .split('.')
        .map(|part| part.trim().parse::<i64>().unwrap_or(0))
        .collect();
    (numbers, prerelease)
}

/// 语义化版本比较：>0 表示 left 更新，<0 更旧，0 相同；预发布版低于正式版。
pub fn compare_versions(left: &str, right: &str) -> i64 {
    let (a_core, a_pre) = parse_version(left);
    let (b_core, b_pre) = parse_version(right);
    let len = a_core.len().max(b_core.len());
    for index in 0..len {
        let diff =
            a_core.get(index).copied().unwrap_or(0) - b_core.get(index).copied().unwrap_or(0);
        if diff != 0 {
            return diff;
        }
    }
    if a_pre == b_pre {
        return 0;
    }
    if a_pre.is_empty() {
        return 1;
    }
    if b_pre.is_empty() {
        return -1;
    }
    if a_pre < b_pre { -1 } else { 1 }
}

pub fn is_newer_version(latest: &str, current: &str) -> bool {
    compare_versions(latest, current) > 0
}

fn release_url_of(value: Option<&str>) -> String {
    match value {
        Some(url) if url.starts_with("https://github.com/") => url.to_string(),
        _ => RELEASES_PAGE.to_string(),
    }
}

fn version_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    // 严格 semver：只允许数字、点与 `-`/`+` 后的字母数字标识，杜绝带路径分隔符的 tag 进入文件名。
    RE.get_or_init(|| Regex::new(r"^\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$").unwrap())
}

/// Release 资产名是否为受信任的下载地址（仅本仓库 Releases 下的资产）。
pub fn is_trusted_download_url(url: &str) -> bool {
    url.starts_with(TRUSTED_DOWNLOAD_PREFIX)
        && url.len() > TRUSTED_DOWNLOAD_PREFIX.len()
        && !url.contains("..")
        && !url.chars().any(|ch| ch.is_whitespace())
        && !url.chars().any(|ch| ch.is_control())
}

/// Rust 壳安装器在 Release 中的资产文件名。
pub fn rust_installer_name(version: &str) -> String {
    format!("{RUST_INSTALLER_PREFIX}{version}-win-x64.exe")
}

/// CUDA12 加速扩展包在 Release 中的资产文件名。
pub fn cuda_extension_name(version: &str) -> String {
    format!("{CUDA_EXTENSION_PREFIX}{version}-win-x64.zip")
}

/// 截断过长的发布说明（按字符截断，避免切坏 UTF-8）。
pub fn normalize_release_notes(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.chars().count() <= MAX_RELEASE_NOTES_CHARS {
        return trimmed.to_string();
    }
    let mut out: String = trimmed.chars().take(MAX_RELEASE_NOTES_CHARS).collect();
    out.push_str("\n…");
    out
}

/// 解析 GitHub Release 资产自带的官方 SHA-256 摘要（格式 `sha256:<64 位十六进制>`）；
/// 缺失或格式异常时返回 None（不影响其余字段解析，下载时仍可用 `SHA256SUMS.txt` 校验）。
pub fn parse_asset_sha256_digest(asset: &Value) -> Option<String> {
    let raw = asset.get("digest").and_then(Value::as_str)?.trim();
    let hex = raw.strip_prefix("sha256:")?.to_ascii_lowercase();
    (hex.len() == 64 && hex.bytes().all(|byte| byte.is_ascii_hexdigit())).then_some(hex)
}

/// 从 GitHub `releases/latest` 响应解析发布信息（纯函数）。
pub fn extract_release_info(release: &Value) -> Result<ReleaseInfo, String> {
    let tag = release
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    let version = normalize_version(tag);
    if version.is_empty() || version.len() > 64 || !version_re().is_match(&version) {
        return Err("版本号无法解析".into());
    }
    let release_url = release_url_of(release.get("html_url").and_then(Value::as_str));
    let release_notes = release
        .get("body")
        .and_then(Value::as_str)
        .map(normalize_release_notes)
        .filter(|text| !text.is_empty());
    let release_date = release
        .get("published_at")
        .and_then(Value::as_str)
        .map(str::to_string);
    let installer_name = rust_installer_name(&version);
    let cuda_extension_name = cuda_extension_name(&version);
    let asset = |name: &str| -> Option<(String, Option<u64>, Option<String>)> {
        release
            .get("assets")
            .and_then(Value::as_array)
            .and_then(|assets| {
                assets.iter().find_map(|asset| {
                    let asset_name = asset.get("name").and_then(Value::as_str)?;
                    if asset_name != name {
                        return None;
                    }
                    let url = asset.get("browser_download_url").and_then(Value::as_str)?;
                    is_trusted_download_url(url).then(|| {
                        (
                            url.to_string(),
                            asset.get("size").and_then(Value::as_u64),
                            parse_asset_sha256_digest(asset),
                        )
                    })
                })
            })
    };
    let installer_asset = asset(&installer_name);
    let checksums_asset = asset(CHECKSUMS_ASSET_NAME);
    let cuda_asset = asset(&cuda_extension_name);
    Ok(ReleaseInfo {
        installer_url: installer_asset.as_ref().map(|(url, _, _)| url.clone()),
        installer_sha256: installer_asset.as_ref().and_then(|(_, _, sha)| sha.clone()),
        checksums_url: checksums_asset.as_ref().map(|(url, _, _)| url.clone()),
        checksums_sha256: checksums_asset.as_ref().and_then(|(_, _, sha)| sha.clone()),
        cuda_extension_url: cuda_asset.as_ref().map(|(url, _, _)| url.clone()),
        cuda_extension_size: cuda_asset.as_ref().and_then(|(_, size, _)| *size),
        cuda_extension_sha256: cuda_asset.as_ref().and_then(|(_, _, sha)| sha.clone()),
        installer_name,
        version,
        release_url,
        release_notes,
        release_date,
    })
}

/// 同步查询 GitHub Releases 最新正式版的完整信息（不下载、不执行任何远端代码）。
pub fn fetch_latest_release_blocking() -> Result<ReleaseInfo, String> {
    let url = format!("https://api.github.com/repos/{UPDATE_REPO}/releases/latest");
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(CHECK_TIMEOUT))
        .http_status_as_error(false)
        .build();
    let agent: ureq::Agent = config.into();
    let mut response = agent
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Haoyue-Desktop")
        .call()
        .map_err(|error| error.to_string())?;
    let http_status = response.status().as_u16();
    if !(200..300).contains(&http_status) {
        return Err(format!("HTTP {http_status}"));
    }
    let body = response
        .body_mut()
        .with_config()
        .limit(MAX_RELEASE_JSON_BYTES)
        .read_to_string()
        .map_err(|error| error.to_string())?;
    let release =
        serde_json::from_str::<Value>(&body).map_err(|_| "发布信息解析失败".to_string())?;
    extract_release_info(&release)
}

/// 同步查询 GitHub Releases 最新正式版（兼容旧调用：只返回状态/版本/发布页）。
pub fn check_for_update_blocking(current_version: &str) -> UpdateCheckResult {
    match fetch_latest_release_blocking() {
        Ok(release) => UpdateCheckResult {
            status: if is_newer_version(&release.version, current_version) {
                "update".into()
            } else {
                "latest".into()
            },
            version: Some(release.version),
            url: Some(release.release_url),
            error: None,
        },
        Err(error) => UpdateCheckResult {
            status: "unavailable".into(),
            version: None,
            url: None,
            error: Some(error),
        },
    }
}

/// 从 `SHA256SUMS.txt`（`sha256sum *` 格式：`<64位十六进制>  <文件名>`）中找出指定文件的摘要。
pub fn parse_sha256sums(text: &str, filename: &str) -> Option<String> {
    for line in text.lines() {
        let line = line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        let mut parts = line.splitn(2, char::is_whitespace);
        let hash = parts.next().unwrap_or("").trim().to_ascii_lowercase();
        if hash.len() != 64 || !hash.bytes().all(|byte| byte.is_ascii_hexdigit()) {
            continue;
        }
        let raw_name = parts.next().unwrap_or("").trim_start();
        let name = raw_name
            .trim_start_matches('*')
            .trim_start_matches("./")
            .trim();
        if name == filename {
            return Some(hash);
        }
    }
    None
}

/// 清理下载目录中过期的包残留，只保留本次目标文件及其 `.part` 断点。
pub(crate) fn cleanup_download_dir(dir: &Path, keep_filename: &str) {
    let keep_part = format!("{keep_filename}.part");
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name == keep_filename || name == keep_part {
            continue;
        }
        if entry
            .file_type()
            .map(|kind| kind.is_file())
            .unwrap_or(false)
        {
            let _ = fs::remove_file(entry.path());
        }
    }
}

/// 解析一段逗号分隔的镜像前缀：仅接受 `https://` 开头、以 `/` 结尾、无空白/控制字符的前缀。
fn parse_mirror_list(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() || trimmed.eq_ignore_ascii_case("none") {
        return Vec::new();
    }
    let mut out: Vec<String> = Vec::new();
    for part in trimmed.split(',') {
        let prefix = part.trim();
        if prefix.len() > 200 || !prefix.starts_with("https://") || !prefix.ends_with('/') {
            continue;
        }
        if prefix
            .chars()
            .any(|ch| ch.is_whitespace() || ch.is_control())
        {
            continue;
        }
        if !out.iter().any(|existing| existing == prefix) {
            out.push(prefix.to_string());
            if out.len() >= MAX_DOWNLOAD_MIRRORS {
                break;
            }
        }
    }
    out
}

/// 解析镜像前缀列表：仅接受 `https://` 开头、以 `/` 结尾、无空白/控制字符的前缀；
/// 运行期环境变量 `HAOYUE_DOWNLOAD_MIRRORS` 优先；未设置时优先使用构建期注入的
/// 自有对象存储/CDN 前缀 `HAOYUE_OFFICIAL_MIRROR_BASE`，最后才回退到兼容镜像。
/// 显式设为空串或 `none` 表示禁用镜像。
pub fn parse_download_mirrors(raw: Option<&str>) -> Vec<String> {
    if let Some(raw) = raw {
        return parse_mirror_list(raw);
    }
    if let Some(official) = option_env!("HAOYUE_OFFICIAL_MIRROR_BASE") {
        let official = parse_mirror_list(official);
        if !official.is_empty() {
            return official;
        }
    }
    DEFAULT_DOWNLOAD_MIRRORS
        .iter()
        .map(|prefix| prefix.to_string())
        .collect()
}

/// 读取当前生效的下载镜像前缀（`HAOYUE_DOWNLOAD_MIRRORS` 未设置时使用默认镜像）。
pub fn download_mirror_prefixes() -> Vec<String> {
    let raw = std::env::var(DOWNLOAD_MIRROR_ENV).ok();
    parse_download_mirrors(raw.as_deref())
}

/// 生成下载候选地址：官方 GitHub Release 主站优先，随后依次为「镜像前缀 + 官方 URL」。
/// 镜像只改变传输路径，不改写目标路径；内容仍必须通过官方摘要校验。
pub fn build_download_candidates(primary_url: &str, mirrors: &[String]) -> Vec<String> {
    let mut out = vec![primary_url.to_string()];
    for prefix in mirrors {
        let candidate = format!("{prefix}{primary_url}");
        if candidate != primary_url && !out.contains(&candidate) {
            out.push(candidate);
        }
    }
    out
}

fn fetch_checksum_text_once(agent: &ureq::Agent, url: &str) -> Result<String, String> {
    let mut response = agent
        .get(url)
        .header("User-Agent", "Haoyue-Desktop")
        .call()
        .map_err(|error| format!("获取校验清单失败：{error}"))?;
    let status = response.status().as_u16();
    if !(200..300).contains(&status) {
        return Err(format!("获取校验清单失败：HTTP {status}"));
    }
    response
        .body_mut()
        .with_config()
        .limit(MAX_CHECKSUM_FILE_BYTES)
        .read_to_string()
        .map_err(|error| format!("读取校验清单失败：{error}"))
}

/// 按候选顺序获取 `SHA256SUMS.txt`：若提供了官方资产摘要（来自 GitHub Release API），
/// 清单内容本身也必须与摘要一致，防止镜像返回被篡改的清单。
fn fetch_verified_checksum_text(
    checksums_url: &str,
    expected_sha256: Option<&str>,
    mirrors: &[String],
    is_cancelled: &dyn Fn() -> bool,
) -> Result<String, DownloadError> {
    let failed = |message: String| DownloadError::Failed(message);
    let checksums_agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(Some(CHECKSUMS_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .into();
    let candidates = build_download_candidates(checksums_url, mirrors);
    let mut errors: Vec<String> = Vec::new();
    for (index, candidate) in candidates.iter().enumerate() {
        if is_cancelled() {
            return Err(DownloadError::Cancelled);
        }
        let label = if index == 0 {
            "主站".to_string()
        } else {
            format!("镜像 {index}")
        };
        match fetch_checksum_text_once(&checksums_agent, candidate) {
            Ok(text) => {
                if let Some(expected) = expected_sha256 {
                    let actual = hex::encode(Sha256::digest(text.as_bytes()).as_slice());
                    if !actual.eq_ignore_ascii_case(expected) {
                        errors.push(format!(
                            "{label}：校验清单 SHA-256 与官方资产摘要不一致（期望 {expected}，实际 {actual}）"
                        ));
                        continue;
                    }
                }
                return Ok(text);
            }
            Err(message) => errors.push(format!("{label}：{message}")),
        }
    }
    Err(failed(format!("获取校验清单失败（{}）", errors.join("；"))))
}

/// 解析并确定目标文件的官方 SHA-256：
/// 1. 尝试从 `SHA256SUMS.txt`（主站失败自动回退镜像）读取目标条目，清单自身受官方资产摘要约束；
/// 2. 若清单与 GitHub Release API 提供的目标资产摘要同时存在，两者必须一致；
/// 3. 清单不可用时，若 API 提供了目标资产摘要则直接以该官方摘要为准。
pub(crate) fn resolve_expected_sha256_blocking(
    checksums_url: &str,
    filename: &str,
    anchors: &DigestAnchors,
    mirrors: &[String],
    is_cancelled: &dyn Fn() -> bool,
) -> Result<String, DownloadError> {
    let failed = |message: String| DownloadError::Failed(message);
    if is_cancelled() {
        return Err(DownloadError::Cancelled);
    }
    let anchored_target = anchors
        .target_sha256
        .as_deref()
        .map(str::trim)
        .filter(|value| value.len() == 64 && value.bytes().all(|byte| byte.is_ascii_hexdigit()))
        .map(str::to_ascii_lowercase);
    match fetch_verified_checksum_text(
        checksums_url,
        anchors.checksums_sha256.as_deref(),
        mirrors,
        is_cancelled,
    ) {
        Ok(sums_text) => match parse_sha256sums(&sums_text, filename) {
            Some(from_sums) => {
                if let Some(anchor) = anchored_target
                    && !anchor.eq_ignore_ascii_case(&from_sums)
                {
                    return Err(failed(format!(
                        "SHA256SUMS.txt 与官方资产摘要不一致（清单 {from_sums}，官方 {anchor}）"
                    )));
                }
                Ok(from_sums)
            }
            None => match anchored_target {
                Some(anchor) => Ok(anchor),
                None => Err(failed(format!("校验清单中未找到 {filename} 的 SHA-256"))),
            },
        },
        Err(DownloadError::Cancelled) => Err(DownloadError::Cancelled),
        Err(DownloadError::Failed(sums_error)) => match anchored_target {
            Some(anchor) => Ok(anchor),
            None => Err(failed(sums_error)),
        },
    }
}

/// 解析 `Content-Range: bytes <start>-<end>/<total|*>`；格式异常返回 `None`。
fn parse_content_range(header: &str) -> Option<(u64, u64, Option<u64>)> {
    let rest = header.trim().strip_prefix("bytes ")?.trim();
    let (range, total) = rest.split_once('/')?;
    let (start, end) = range.split_once('-')?;
    let start: u64 = start.trim().parse().ok()?;
    let end: u64 = end.trim().parse().ok()?;
    if end < start {
        return None;
    }
    let total = match total.trim() {
        "*" => None,
        value => Some(value.parse::<u64>().ok()?),
    };
    if let Some(total) = total
        && end >= total
    {
        return None;
    }
    Some((start, end, total))
}

/// 流式计算整个文件的 SHA-256（断点续传后需要覆盖 `.part` 中的既有前缀）。
fn sha256_file_blocking(path: &Path) -> std::io::Result<String> {
    let file = fs::File::open(path)?;
    let mut reader = std::io::BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; DOWNLOAD_BUFFER_BYTES];
    loop {
        let read = reader.read(&mut buffer)?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize().as_slice()))
}

/// 单次下载尝试的结果：成功 / 丢弃 `.part` 后从头重试 / 失败（中断类失败保留 `.part` 供续传）。
enum DownloadAttempt {
    Done,
    RetryFresh,
    Failed(DownloadError),
}

/// 单个候选下载源（地址、目标摘要与 `.part` 路径）的参数集合。
struct PayloadSource<'a> {
    agent: &'a ureq::Agent,
    url: &'a str,
    expected_hash: &'a str,
    part_path: &'a Path,
}

/// 单次下载尝试：`.part` 已存在且允许续传时带 `Range: bytes=<已有字节>-` 请求，
/// 服务器返回 206 则追加写入，返回 200（忽略 Range）则从头覆盖；写完后对整份文件做 SHA-256。
fn download_payload_attempt(
    source: &PayloadSource<'_>,
    allow_resume: bool,
    has_alternative: bool,
    on_progress: &mut dyn FnMut(u64, Option<u64>),
    is_cancelled: &dyn Fn() -> bool,
) -> DownloadAttempt {
    let PayloadSource {
        agent,
        url,
        expected_hash,
        part_path,
    } = *source;
    let failed = |message: String| DownloadAttempt::Failed(DownloadError::Failed(message));
    let existing_len = if allow_resume {
        fs::metadata(part_path)
            .map(|meta| if meta.is_file() { meta.len() } else { 0 })
            .unwrap_or(0)
    } else {
        0
    };
    let mut request = agent.get(url).header("User-Agent", "Haoyue-Desktop");
    if existing_len > 0 {
        request = request.header("Range", format!("bytes={existing_len}-"));
    }
    let attempt_started = Instant::now();
    let mut received_this_attempt: u64 = 0;
    let mut response = match request.call() {
        Ok(response) => response,
        Err(error) => return failed(format!("下载安装包失败：{error}")),
    };
    let status = response.status().as_u16();
    let content_range = response
        .headers()
        .get("content-range")
        .and_then(|value| value.to_str().ok())
        .map(str::to_string);
    let (mut transferred, total, resume_offset) = match status {
        206 => {
            let Some((start, _end, total)) = content_range.as_deref().and_then(parse_content_range)
            else {
                return if existing_len > 0 {
                    DownloadAttempt::RetryFresh
                } else {
                    failed("下载响应缺少有效的 Content-Range".into())
                };
            };
            if start != existing_len {
                // 服务器返回的起点与本地断点不一致，丢弃旧断点从头下载。
                return DownloadAttempt::RetryFresh;
            }
            (existing_len, total, existing_len)
        }
        200 => (0, response.body().content_length(), 0),
        416 => {
            if existing_len > 0 {
                // 本地 `.part` 可能已完整：若 `bytes */<total>` 与本地大小一致且摘要匹配则直接完成。
                let remote_total = content_range.as_deref().and_then(|raw| {
                    raw.trim()
                        .strip_prefix("bytes */")
                        .and_then(|value| value.trim().parse::<u64>().ok())
                });
                if remote_total == Some(existing_len)
                    && sha256_file_blocking(part_path).ok().as_deref() == Some(expected_hash)
                {
                    return DownloadAttempt::Done;
                }
                return DownloadAttempt::RetryFresh;
            }
            return failed(format!("下载安装包失败：HTTP {status}"));
        }
        _ => return failed(format!("下载安装包失败：HTTP {status}")),
    };
    if let Some(total) = total
        && transferred > total
    {
        return if resume_offset > 0 {
            DownloadAttempt::RetryFresh
        } else {
            failed("下载数据超出预期大小".into())
        };
    }
    let mut file = if resume_offset > 0 {
        match fs::OpenOptions::new().append(true).open(part_path) {
            Ok(file) => std::io::BufWriter::new(file),
            Err(_) => return DownloadAttempt::RetryFresh,
        }
    } else {
        match fs::File::create(part_path) {
            Ok(file) => std::io::BufWriter::new(file),
            Err(error) => return failed(format!("创建临时文件失败：{error}")),
        }
    };
    let mut reader = response.body_mut().as_reader();
    let mut buffer = vec![0u8; DOWNLOAD_BUFFER_BYTES];
    on_progress(transferred, total);

    let over_size = |value: u64, total: Option<u64>| total.is_some_and(|total| value > total);
    let loop_result: Result<(), DownloadError> = loop {
        if is_cancelled() {
            break Err(DownloadError::Cancelled);
        }
        let read = match reader.read(&mut buffer) {
            Ok(read) => read,
            Err(error) => break Err(DownloadError::Failed(format!("下载中断：{error}"))),
        };
        if read == 0 {
            break Ok(());
        }
        transferred += read as u64;
        received_this_attempt += read as u64;
        if let Err(error) = file.write_all(&buffer[..read]) {
            break Err(DownloadError::Failed(format!("写入安装包失败：{error}")));
        }
        if over_size(transferred, total) {
            break Err(DownloadError::Failed("下载数据超出预期大小".into()));
        }
        if is_source_too_slow(
            has_alternative,
            attempt_started.elapsed(),
            received_this_attempt,
        ) {
            break Err(DownloadError::Failed(
                "当前下载源速度过慢，已切换到备用源".into(),
            ));
        }
        on_progress(transferred, total);
    };
    // 无论取消、中断还是完成都先刷盘，保证已收到的字节留在 `.part` 中供下次续传。
    let flush_result = file.flush();
    drop(file);
    if let Err(error) = flush_result {
        return failed(format!("写入安装包失败：{error}"));
    }
    if let Err(error) = loop_result {
        return match error {
            DownloadError::Cancelled => DownloadAttempt::Failed(DownloadError::Cancelled),
            DownloadError::Failed(message) if message.contains("超出预期大小") => {
                if resume_offset > 0 {
                    DownloadAttempt::RetryFresh
                } else {
                    let _ = fs::remove_file(part_path);
                    failed(message)
                }
            }
            DownloadError::Failed(message) => {
                // 网络中断 / 停滞超时：保留 `.part`，下次从断点继续。
                DownloadAttempt::Failed(DownloadError::Failed(format!(
                    "{message}（已保留断点，可重试续传）"
                )))
            }
        };
    }
    if transferred == 0 {
        let _ = fs::remove_file(part_path);
        return failed("下载到的安装包为空".into());
    }
    if let Some(total) = total
        && transferred != total
    {
        return failed(format!(
            "下载不完整（{transferred}/{total} 字节，已保留断点可重试续传）"
        ));
    }
    let actual_hash = match sha256_file_blocking(part_path) {
        Ok(hash) => hash,
        Err(error) => return failed(format!("读取安装包失败：{error}")),
    };
    if actual_hash != expected_hash {
        if resume_offset > 0 {
            // 旧断点可能来自损坏/被篡改的数据：丢弃后从头重试一次。
            return DownloadAttempt::RetryFresh;
        }
        let _ = fs::remove_file(part_path);
        return failed(format!(
            "安装包 SHA-256 校验失败（期望 {expected_hash}，实际 {actual_hash}）"
        ));
    }
    DownloadAttempt::Done
}

/// 从单个候选地址流式下载到 `.part` 并校验官方 SHA-256（支持 `.part` 断点续传）。
/// 最多两次尝试：先尝试续传；若旧断点不可用或续传后校验失败，则删除 `.part` 从头再下。
fn download_payload_once(
    source: &PayloadSource<'_>,
    has_alternative: bool,
    on_progress: &mut dyn FnMut(u64, Option<u64>),
    is_cancelled: &dyn Fn() -> bool,
) -> Result<(), DownloadError> {
    let part_path = source.part_path;
    let mut allow_resume = true;
    for attempt in 0..2 {
        match download_payload_attempt(
            source,
            allow_resume,
            has_alternative,
            on_progress,
            is_cancelled,
        ) {
            DownloadAttempt::Done => return Ok(()),
            DownloadAttempt::RetryFresh => {
                let _ = fs::remove_file(part_path);
                allow_resume = false;
                if attempt == 1 {
                    return Err(DownloadError::Failed(
                        "下载的新鲜重试仍未通过校验".to_string(),
                    ));
                }
            }
            DownloadAttempt::Failed(error) => return Err(error),
        }
    }
    Err(DownloadError::Failed("下载重试次数已用尽".into()))
}

/// 一次下载校验请求的参数集合（主站/校验清单地址、官方摘要锚点与镜像列表）。
pub(crate) struct DownloadOptions<'a> {
    pub installer_url: &'a str,
    pub checksums_url: &'a str,
    pub anchors: &'a DigestAnchors,
    pub mirrors: &'a [String],
    pub dest_dir: &'a Path,
    pub filename: &'a str,
}

/// 获取官方校验摘要 → 按候选顺序（官方主站 → 镜像）流式下载并校验 → 原子落盘。
/// 任何一个候选源下载的内容都必须通过官方 SHA-256，镜像不可信但无法伪造内容。
/// `on_progress(已下载字节, 总字节)`；`is_cancelled()` 返回 true 时尽快中止并返回 `Cancelled`。
pub(crate) fn download_and_verify_with_options_blocking(
    options: DownloadOptions<'_>,
    on_progress: &mut dyn FnMut(u64, Option<u64>),
    is_cancelled: &dyn Fn() -> bool,
) -> Result<PathBuf, DownloadError> {
    let DownloadOptions {
        installer_url,
        checksums_url,
        anchors,
        mirrors,
        dest_dir,
        filename,
    } = options;
    let failed = |message: String| DownloadError::Failed(message);
    if is_cancelled() {
        return Err(DownloadError::Cancelled);
    }
    let expected_hash =
        resolve_expected_sha256_blocking(checksums_url, filename, anchors, mirrors, is_cancelled)?;
    if is_cancelled() {
        return Err(DownloadError::Cancelled);
    }

    fs::create_dir_all(dest_dir).map_err(|error| failed(format!("创建更新目录失败：{error}")))?;
    cleanup_download_dir(dest_dir, filename);
    let part_path = dest_dir.join(format!("{filename}.part"));
    let final_path = dest_dir.join(filename);
    // 注意：不预先删除 `.part` —— 上次中断/取消留下的断点由 `download_payload_once` 通过 Range 续传。

    let download_agent: ureq::Agent = ureq::Agent::config_builder()
        .timeout_global(None)
        // 注意：`timeout_per_call` 是单次 HTTP 交换的总时长上限，会把超过 30s 的大包下载误杀；
        // 这里必须用 `timeout_per_read` 做「单次读取停滞超时」，慢速网络下只要持续有数据就不断开。
        .timeout_per_read(Some(DOWNLOAD_STALL_TIMEOUT))
        .timeout_resolve(Some(DOWNLOAD_RESOLVE_TIMEOUT))
        .timeout_connect(Some(DOWNLOAD_CONNECT_TIMEOUT))
        .timeout_recv_response(Some(DOWNLOAD_RESPONSE_TIMEOUT))
        .http_status_as_error(false)
        .build()
        .into();
    let candidates = build_download_candidates(installer_url, mirrors);
    let mut errors: Vec<String> = Vec::new();
    for (index, candidate) in candidates.iter().enumerate() {
        if is_cancelled() {
            // 取消时保留 `.part`，下次下载可断点续传。
            return Err(DownloadError::Cancelled);
        }
        let source = PayloadSource {
            agent: &download_agent,
            url: candidate,
            expected_hash: &expected_hash,
            part_path: &part_path,
        };
        match download_payload_once(
            &source,
            index + 1 < candidates.len(),
            on_progress,
            is_cancelled,
        ) {
            Ok(()) => {
                if final_path.exists() {
                    let _ = fs::remove_file(&final_path);
                }
                fs::rename(&part_path, &final_path).map_err(|error| {
                    let _ = fs::remove_file(&part_path);
                    failed(format!("保存安装包失败：{error}"))
                })?;
                return Ok(final_path);
            }
            Err(DownloadError::Cancelled) => {
                return Err(DownloadError::Cancelled);
            }
            Err(DownloadError::Failed(message)) => {
                // 中断类失败保留 `.part`（下一次候选源/下一次重试可续传）；
                // 校验失败与空文件已由下载函数内部清理。
                let label = if index == 0 {
                    "主站".to_string()
                } else {
                    format!("镜像 {index}")
                };
                errors.push(format!("{label}：{message}"));
            }
        }
    }
    Err(failed(format!("所有下载源均失败（{}）", errors.join("；"))))
}

/// 兼容旧调用：不带官方摘要锚点、不启用镜像（仅单测与本地假 HTTP 使用）。
#[cfg(test)]
pub(crate) fn download_and_verify_blocking(
    installer_url: &str,
    checksums_url: &str,
    dest_dir: &Path,
    filename: &str,
    on_progress: &mut dyn FnMut(u64, Option<u64>),
    is_cancelled: &dyn Fn() -> bool,
) -> Result<PathBuf, DownloadError> {
    let anchors = DigestAnchors::default();
    download_and_verify_with_options_blocking(
        DownloadOptions {
            installer_url,
            checksums_url,
            anchors: &anchors,
            mirrors: &[],
            dest_dir,
            filename,
        },
        on_progress,
        is_cancelled,
    )
}

/// `app:check-update`：带 10 分钟缓存（手动刷新传 `force=true`）。
pub async fn query_latest_version(app: &AppHandle, force: bool) -> UpdateCheckResult {
    if !force {
        let state = app.state::<AppState>();
        let cached = state.update_cache.lock().unwrap().clone();
        if let Some((at, result)) = cached
            && at.elapsed() < CHECK_INTERVAL
        {
            return result;
        }
    }
    let result = tauri::async_runtime::spawn_blocking(|| check_for_update_blocking(APP_VERSION))
        .await
        .unwrap_or_else(|_| UpdateCheckResult {
            status: "unavailable".into(),
            version: None,
            url: None,
            error: Some("检查更新任务失败".into()),
        });
    let state = app.state::<AppState>();
    // 离线/限流等临时失败不缓存：下次打开检查弹窗或重新检查时应立即重试。
    if result.status != "unavailable" {
        *state.update_cache.lock().unwrap() = Some((Instant::now(), result.clone()));
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use std::io::{BufRead, BufReader};
    use std::net::TcpListener;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Mutex};
    use std::thread;

    #[test]
    fn normalize_and_compare_versions_like_js() {
        assert_eq!(normalize_version(" v1.2.3 "), "1.2.3");
        assert_eq!(normalize_version("V2.0.0"), "2.0.0");
        assert!(compare_versions("1.3.0", "1.2.9") > 0);
        assert!(compare_versions("1.2.9", "1.3.0") < 0);
        assert_eq!(compare_versions("1.2.0", "1.2.0"), 0);
        assert_eq!(compare_versions("1.2", "1.2.0"), 0);
        // 预发布版低于正式版
        assert!(compare_versions("2.0.0-beta.1", "2.0.0") < 0);
        assert!(compare_versions("2.0.0", "2.0.0-beta.1") > 0);
        assert!(is_newer_version("1.3.50", "1.3.49"));
        assert!(!is_newer_version("1.3.49", "1.3.49"));
        assert!(!is_newer_version("1.3.48", "1.3.49"));
    }

    #[test]
    fn release_url_only_trusts_github() {
        assert_eq!(
            release_url_of(Some(
                "https://github.com/Laogaodhck/haoyue/releases/tag/v1.4.0"
            )),
            "https://github.com/Laogaodhck/haoyue/releases/tag/v1.4.0"
        );
        assert_eq!(
            release_url_of(Some("https://evil.example/x")),
            RELEASES_PAGE
        );
        assert_eq!(release_url_of(None), RELEASES_PAGE);
    }

    #[test]
    fn prefs_roundtrip_and_corrupt_fallback() {
        let dir = std::env::temp_dir().join(format!("haoyue-update-prefs-{}", std::process::id()));
        let file = dir.join("update-prefs.json");
        let _ = fs::remove_dir_all(&dir);
        let prefs = UpdatePrefs {
            channel: "beta".into(),
            skipped_version: " 1.4.0 ".into(),
        };
        write_update_prefs(&file, &prefs);
        let read = read_update_prefs(&file);
        assert_eq!(read.channel, "beta");
        assert_eq!(read.skipped_version, "1.4.0");
        fs::write(&file, "not json").unwrap();
        let fallback = read_update_prefs(&file);
        assert_eq!(fallback.channel, "stable");
        assert_eq!(fallback.skipped_version, "");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn installer_name_and_trusted_urls() {
        assert_eq!(
            rust_installer_name("1.4.0"),
            "Haoyue-Rust-Setup-1.4.0-win-x64.exe"
        );
        assert!(is_trusted_download_url(
            "https://github.com/Laogaodhck/haoyue/releases/download/v1.4.0/Haoyue-Rust-Setup-1.4.0-win-x64.exe"
        ));
        assert!(!is_trusted_download_url(
            "https://github.com/evil/haoyue/releases/download/v1.4.0/x.exe"
        ));
        assert!(!is_trusted_download_url(
            "https://github.com/Laogaodhck/haoyue/releases/download/../../../evil.exe"
        ));
        assert!(!is_trusted_download_url(
            "http://github.com/Laogaodhck/haoyue/releases/download/v1.4.0/x.exe"
        ));
        assert!(!is_trusted_download_url(
            "https://github.com/Laogaodhck/haoyue/releases/download/"
        ));
    }

    fn sample_release(tag: &str) -> Value {
        json!({
            "tag_name": tag,
            "html_url": format!("https://github.com/Laogaodhck/haoyue/releases/tag/{tag}"),
            "body": "  ## 更新\n- 修复若干问题  ",
            "published_at": "2026-12-20T08:00:00Z",
            "assets": [
                { "name": "Haoyue-Setup-1.4.0.exe", "browser_download_url": "https://github.com/Laogaodhck/haoyue/releases/download/v1.4.0/Haoyue-Setup-1.4.0.exe" },
                { "name": "Haoyue-Rust-Setup-1.4.0-win-x64.exe", "browser_download_url": "https://github.com/Laogaodhck/haoyue/releases/download/v1.4.0/Haoyue-Rust-Setup-1.4.0-win-x64.exe" },
                { "name": "Haoyue-Cuda12-Extension-1.4.0-win-x64.zip", "size": 123456789, "browser_download_url": "https://github.com/Laogaodhck/haoyue/releases/download/v1.4.0/Haoyue-Cuda12-Extension-1.4.0-win-x64.zip" },
                { "name": "SHA256SUMS.txt", "browser_download_url": "https://github.com/Laogaodhck/haoyue/releases/download/v1.4.0/SHA256SUMS.txt" }
            ]
        })
    }

    #[test]
    fn extract_release_info_picks_rust_installer_and_checksums() {
        let info = extract_release_info(&sample_release("v1.4.0")).unwrap();
        assert_eq!(info.version, "1.4.0");
        assert_eq!(
            info.release_url,
            "https://github.com/Laogaodhck/haoyue/releases/tag/v1.4.0"
        );
        assert_eq!(
            info.release_notes.as_deref(),
            Some("## 更新\n- 修复若干问题")
        );
        assert_eq!(info.release_date.as_deref(), Some("2026-12-20T08:00:00Z"));
        assert_eq!(
            info.installer_url.as_deref(),
            Some(
                "https://github.com/Laogaodhck/haoyue/releases/download/v1.4.0/Haoyue-Rust-Setup-1.4.0-win-x64.exe"
            )
        );
        assert_eq!(
            info.checksums_url.as_deref(),
            Some("https://github.com/Laogaodhck/haoyue/releases/download/v1.4.0/SHA256SUMS.txt")
        );
        assert_eq!(
            info.cuda_extension_url.as_deref(),
            Some(
                "https://github.com/Laogaodhck/haoyue/releases/download/v1.4.0/Haoyue-Cuda12-Extension-1.4.0-win-x64.zip"
            )
        );
        assert_eq!(info.cuda_extension_size, Some(123456789));
        assert_eq!(
            cuda_extension_name("1.4.0"),
            "Haoyue-Cuda12-Extension-1.4.0-win-x64.zip"
        );
    }

    #[test]
    fn extract_release_info_rejects_bad_tags_and_untrusted_assets() {
        assert!(extract_release_info(&sample_release("nightly")).is_err());
        assert!(extract_release_info(&sample_release("v1.4.0/../../evil")).is_err());
        assert!(extract_release_info(&sample_release("")).is_err());
        let mut release = sample_release("v1.4.0");
        release["assets"][1]["browser_download_url"] =
            json!("https://evil.example/Haoyue-Rust-Setup-1.4.0-win-x64.exe");
        release["assets"][2]["browser_download_url"] =
            json!("https://evil.example/Haoyue-Cuda12-Extension-1.4.0-win-x64.zip");
        release["assets"][3]["browser_download_url"] = json!("https://evil.example/SHA256SUMS.txt");
        let info = extract_release_info(&release).unwrap();
        assert!(info.installer_url.is_none());
        assert!(info.checksums_url.is_none());
        assert!(info.cuda_extension_url.is_none());
        // 缺资产（例如旧版本 Release 只有 Electron 包）时优雅降级为 None。
        release["assets"] = json!([]);
        let info = extract_release_info(&release).unwrap();
        assert!(info.installer_url.is_none());
        assert!(info.checksums_url.is_none());
        assert!(info.cuda_extension_url.is_none());
        assert!(info.cuda_extension_size.is_none());
    }

    #[test]
    fn release_notes_truncate_by_chars() {
        let long = "更".repeat(MAX_RELEASE_NOTES_CHARS + 10);
        let notes = normalize_release_notes(&long);
        assert_eq!(notes.chars().count(), MAX_RELEASE_NOTES_CHARS + 2);
        assert!(notes.ends_with("\n…"));
        assert_eq!(normalize_release_notes("  hi  "), "hi");
    }

    #[test]
    fn parse_sha256sums_matches_gnu_format() {
        let hash = "a".repeat(64);
        let other = "b".repeat(64);
        let text = format!(
            "{other}  Haoyue-Setup-1.4.0.exe\n{hash} *Haoyue-Rust-Setup-1.4.0-win-x64.exe\n{other}  ./SHA256SUMS.txt\n"
        );
        assert_eq!(
            parse_sha256sums(&text, "Haoyue-Rust-Setup-1.4.0-win-x64.exe"),
            Some(hash.clone())
        );
        assert_eq!(parse_sha256sums(&text, "SHA256SUMS.txt"), Some(other));
        assert_eq!(parse_sha256sums(&text, "missing.exe"), None);
        // 非 64 位摘要的行被忽略
        assert_eq!(
            parse_sha256sums("deadbeef  target.exe\n", "target.exe"),
            None
        );
    }

    #[test]
    fn installer_signature_verdict_accepts_valid_and_gates_unsigned() {
        assert!(installer_signature_verdict("Valid", true).is_ok());
        assert!(installer_signature_verdict("Valid", false).is_ok());
        assert!(installer_signature_verdict("NotSigned", false).is_ok());
        assert!(installer_signature_verdict("NotSigned", true).is_err());
        for bad in ["HashMismatch", "NotTrusted", "UnknownError", ""] {
            assert!(
                installer_signature_verdict(bad, false).is_err(),
                "{bad} 必须拒绝"
            );
        }
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_install_script_is_silent_and_relaunches() {
        let script = build_windows_install_script(
            r"C:\Users\laogao\AppData\Local\Temp\Updates\Haoyue-Rust-Setup-1.4.0-win-x64.exe",
            r"C:\Users\laogao\AppData\Local\Haoyue\haoyue-desktop.exe",
        );
        assert!(script.contains("\\Updates\\Haoyue-Rust-Setup-1.4.0-win-x64.exe\" /S"));
        assert!(script.contains(
            "&& start \"\" \"C:\\Users\\laogao\\AppData\\Local\\Haoyue\\haoyue-desktop.exe\""
        ));
        assert!(script.starts_with("ping -n 2 127.0.0.1 > nul & "));
    }

    #[cfg(target_os = "windows")]
    #[test]
    fn windows_install_hook_writes_script_without_spawning() {
        let dir = std::env::temp_dir().join(format!("haoyue-install-hook-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let hook = dir.join("nested").join("install-script.txt");
        let script = build_windows_install_script(
            r"C:\Temp\Haoyue-Rust-Setup-1.4.0-win-x64.exe",
            r"C:\Local\haoyue-desktop.exe",
        );
        launch_windows_install_script(&script, Some(&hook)).expect("钩子应写入安装脚本");
        assert_eq!(fs::read_to_string(&hook).unwrap(), script);
        // 目标不可写（路径是目录）时返回错误而不是 panic。
        let error = launch_windows_install_script(&script, Some(&dir)).unwrap_err();
        assert!(!error.is_empty());
        let _ = fs::remove_dir_all(&dir);
    }

    /// 不走钩子时真实拉起 `cmd.exe` 执行脚本（验证 DETACHED_PROCESS / CREATE_NO_WINDOW 启动链路）；
    /// 用无害的 `echo` 替身脚本，不真正运行 NSIS 安装器。
    #[cfg(target_os = "windows")]
    #[test]
    fn windows_install_launcher_runs_script_without_hook() {
        let dir =
            std::env::temp_dir().join(format!("haoyue-install-launch-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let marker = dir.join("launched.txt");
        let script = format!(
            "ping -n 2 127.0.0.1 > nul & echo launched> \"{}\"",
            marker.display()
        );
        launch_windows_install_script(&script, None).expect("无钩子时应真实拉起 cmd.exe");
        let mut content = String::new();
        for _ in 0..100 {
            if let Ok(text) = fs::read_to_string(&marker)
                && text.contains("launched")
            {
                content = text;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(
            content.contains("launched"),
            "真实拉起的安装脚本应执行并写出标记文件"
        );
        let _ = fs::remove_dir_all(&dir);
    }

    /// 极简本地 HTTP 服务：按路径返回预设内容，每个连接只处理一次请求后关闭。
    fn serve_once(routes: Vec<(String, Vec<u8>)>) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let base = format!("http://127.0.0.1:{port}");
        let handle = thread::spawn(move || {
            for _ in 0..routes.len() {
                let Ok((stream, _)) = listener.accept() else {
                    break;
                };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
                    continue;
                }
                // 读完请求头
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                        break;
                    }
                }
                let path = request_line
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("/")
                    .to_string();
                let mut writer = stream;
                match routes
                    .iter()
                    .find(|(route, _)| *route == path || path.ends_with(route.as_str()))
                {
                    Some((_, body)) => {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = writer.write_all(header.as_bytes());
                        let _ = writer.write_all(body);
                    }
                    None => {
                        let _ = writer.write_all(
                            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                    }
                }
                let _ = writer.flush();
            }
        });
        (base, handle)
    }

    #[test]
    fn download_verifies_checksum_and_reports_progress() {
        let payload: Vec<u8> = (0..(300 * 1024u32)).map(|i| (i % 251) as u8).collect();
        let digest = hex::encode(Sha256::digest(&payload).as_slice());
        let filename = "Haoyue-Rust-Setup-1.4.0-win-x64.exe";
        let sums = format!("{digest}  {filename}\n").into_bytes();
        let (base, server) = serve_once(vec![
            ("/SHA256SUMS.txt".into(), sums),
            (format!("/{filename}"), payload.clone()),
        ]);
        let dir = std::env::temp_dir().join(format!("haoyue-update-dl-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        // 预置一个过期残留文件，确认会被清理。
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("old-version.exe"), b"stale").unwrap();

        let mut progress: Vec<(u64, Option<u64>)> = Vec::new();
        let result = download_and_verify_blocking(
            &format!("{base}/{filename}"),
            &format!("{base}/SHA256SUMS.txt"),
            &dir,
            filename,
            &mut |transferred, total| progress.push((transferred, total)),
            &|| false,
        )
        .expect("校验通过应成功落盘");
        assert_eq!(result, dir.join(filename));
        assert_eq!(fs::read(&result).unwrap(), payload);
        assert!(!dir.join(format!("{filename}.part")).exists());
        assert!(!dir.join("old-version.exe").exists(), "过期残留应被清理");
        assert_eq!(progress.first(), Some(&(0, Some(payload.len() as u64))));
        assert_eq!(
            progress.last(),
            Some(&(payload.len() as u64, Some(payload.len() as u64)))
        );
        assert!(progress.windows(2).all(|pair| pair[0].0 <= pair[1].0));
        let _ = fs::remove_dir_all(&dir);
        server.join().unwrap();
    }

    #[test]
    fn download_rejects_checksum_mismatch_and_missing_entry() {
        let payload = b"tampered installer bytes".to_vec();
        let wrong_digest = "0".repeat(64);
        let filename = "Haoyue-Rust-Setup-1.4.0-win-x64.exe";
        let (base, server) = serve_once(vec![
            (
                "/SHA256SUMS.txt".into(),
                format!("{wrong_digest}  {filename}\n").into_bytes(),
            ),
            (format!("/{filename}"), payload.clone()),
        ]);
        let dir = std::env::temp_dir().join(format!("haoyue-update-bad-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let error = download_and_verify_blocking(
            &format!("{base}/{filename}"),
            &format!("{base}/SHA256SUMS.txt"),
            &dir,
            filename,
            &mut |_, _| {},
            &|| false,
        )
        .unwrap_err();
        match error {
            DownloadError::Failed(message) => {
                assert!(message.contains("SHA-256 校验失败"), "实际错误：{message}")
            }
            DownloadError::Cancelled => panic!("不应被取消"),
        }
        assert!(!dir.join(filename).exists(), "校验失败不得落盘安装包");
        assert!(
            !dir.join(format!("{filename}.part")).exists(),
            "临时文件应被清理"
        );
        let _ = fs::remove_dir_all(&dir);
        server.join().unwrap();

        // 清单里没有该文件名：在下载前就失败。
        let (base, server) = serve_once(vec![(
            "/SHA256SUMS.txt".into(),
            format!("{wrong_digest}  other.exe\n").into_bytes(),
        )]);
        let error = download_and_verify_blocking(
            &format!("{base}/{filename}"),
            &format!("{base}/SHA256SUMS.txt"),
            &dir,
            filename,
            &mut |_, _| {},
            &|| false,
        )
        .unwrap_err();
        match error {
            DownloadError::Failed(message) => assert!(message.contains("未找到")),
            DownloadError::Cancelled => panic!("不应被取消"),
        }
        server.join().unwrap();
    }

    #[test]
    fn download_can_be_cancelled_mid_flight() {
        let payload = vec![7u8; 200 * 1024];
        let digest = hex::encode(Sha256::digest(&payload).as_slice());
        let filename = "Haoyue-Rust-Setup-1.4.0-win-x64.exe";
        let (base, server) = serve_once(vec![
            (
                "/SHA256SUMS.txt".into(),
                format!("{digest}  {filename}\n").into_bytes(),
            ),
            (format!("/{filename}"), payload),
        ]);
        let dir = std::env::temp_dir().join(format!("haoyue-update-cancel-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let cancelled = Arc::new(AtomicBool::new(false));
        let flag = cancelled.clone();
        let seen_progress = Arc::new(Mutex::new(0usize));
        let counter = seen_progress.clone();
        let result = download_and_verify_blocking(
            &format!("{base}/{filename}"),
            &format!("{base}/SHA256SUMS.txt"),
            &dir,
            filename,
            &mut |transferred, _| {
                if transferred > 0 {
                    *counter.lock().unwrap() += 1;
                    flag.store(true, Ordering::SeqCst);
                }
            },
            &|| cancelled.load(Ordering::SeqCst),
        );
        assert!(matches!(result, Err(DownloadError::Cancelled)));
        assert!(!dir.join(filename).exists(), "被取消的下载不得留下安装包");
        let part = dir.join(format!("{filename}.part"));
        assert!(
            part.is_file() && part.metadata().unwrap().len() > 0,
            "被取消的下载应保留 .part 断点供下次续传"
        );
        let _ = fs::remove_dir_all(&dir);
        // 服务器可能仍在等第二次连接（取消发生在安装包下载中途，第二个请求已建立），直接丢弃即可。
        drop(server);
    }

    fn closed_base() -> String {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        format!("http://127.0.0.1:{port}")
    }

    #[test]
    fn extract_release_info_parses_official_asset_digests() {
        let valid = "Ab".repeat(32).to_lowercase();
        let mut release = sample_release("v1.4.0");
        release["assets"][1]["digest"] = json!(format!("sha256:{valid}"));
        release["assets"][2]["digest"] = json!(format!("sha256:{}", "c".repeat(64)));
        release["assets"][3]["digest"] = json!(format!("sha256:{}", "d".repeat(64)));
        let info = extract_release_info(&release).unwrap();
        assert_eq!(info.installer_sha256.as_deref(), Some(valid.as_str()));
        assert_eq!(info.cuda_extension_sha256, Some("c".repeat(64)));
        assert_eq!(info.checksums_sha256, Some("d".repeat(64)));

        // 非法格式 / 非 sha256 前缀的 digest 一律忽略，不影响其余字段解析。
        release["assets"][1]["digest"] = json!("sha512:abcdef");
        release["assets"][2]["digest"] = json!(format!("sha256:{}", "z".repeat(64)));
        release["assets"][3]["digest"] = json!(null);
        let info = extract_release_info(&release).unwrap();
        assert!(info.installer_sha256.is_none());
        assert!(info.cuda_extension_sha256.is_none());
        assert!(info.checksums_sha256.is_none());
        assert!(info.installer_url.is_some(), "摘要异常不应影响下载地址解析");
    }

    #[test]
    fn download_mirrors_parse_and_build_candidates() {
        assert_eq!(
            parse_download_mirrors(None),
            vec!["https://gh-proxy.com/".to_string()]
        );
        assert!(parse_download_mirrors(Some("")).is_empty());
        assert!(parse_download_mirrors(Some("none")).is_empty());
        assert!(parse_download_mirrors(Some(" NONE ")).is_empty());
        // 只接受 https + 以 / 结尾 + 无空白；去重并保持顺序。
        let parsed = parse_download_mirrors(Some(
            "https://a.example/, http://insecure.example/, https://b.example, https://c.example/ , https://a.example/, https://d.example/, https://e.example/, https://f.example/, https://g.example/",
        ));
        assert_eq!(
            parsed,
            vec![
                "https://a.example/",
                "https://c.example/",
                "https://d.example/",
                "https://e.example/",
                "https://f.example/"
            ],
            "非法项被忽略、去重且最多 5 个"
        );
        let primary = "https://github.com/Laogaodhck/haoyue/releases/download/v1.4.0/a.exe";
        let candidates = build_download_candidates(
            primary,
            &[
                "https://gh-proxy.com/".to_string(),
                "https://gh-proxy.com/".to_string(),
            ],
        );
        assert_eq!(
            candidates,
            vec![
                primary.to_string(),
                format!("https://gh-proxy.com/{primary}")
            ],
            "主站优先且镜像不重复"
        );
        assert_eq!(
            build_download_candidates(primary, &[]),
            vec![primary.to_string()]
        );
    }

    #[test]
    fn mirror_fallback_downloads_when_primary_unreachable() {
        let primary = closed_base();
        let payload: Vec<u8> = (0..(180 * 1024u32)).map(|i| (i % 241) as u8).collect();
        let filename = "Haoyue-Rust-Setup-1.4.0-win-x64.exe";
        let digest = hex::encode(Sha256::digest(&payload).as_slice());
        let sums = format!("{digest}  {filename}\n").into_bytes();
        let sums_digest = hex::encode(Sha256::digest(&sums).as_slice());
        let (mirror_base, server) = serve_once(vec![
            ("/SHA256SUMS.txt".into(), sums),
            (format!("/{filename}"), payload.clone()),
        ]);
        let dir = std::env::temp_dir().join(format!("haoyue-update-mirror-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let anchors = DigestAnchors {
            checksums_sha256: Some(sums_digest),
            target_sha256: Some(digest),
        };
        let installer_url = format!("{primary}/{filename}");
        let checksums_url = format!("{primary}/SHA256SUMS.txt");
        let mirror_list = [format!("{mirror_base}/")];
        let result = download_and_verify_with_options_blocking(
            DownloadOptions {
                installer_url: &installer_url,
                checksums_url: &checksums_url,
                anchors: &anchors,
                mirrors: &mirror_list,
                dest_dir: &dir,
                filename,
            },
            &mut |_, _| {},
            &|| false,
        )
        .expect("主站不可达时应回退镜像并通过官方摘要校验");
        assert_eq!(result, dir.join(filename));
        assert_eq!(fs::read(&result).unwrap(), payload);
        assert!(!dir.join(format!("{filename}.part")).exists());
        let _ = fs::remove_dir_all(&dir);
        server.join().unwrap();
    }

    #[test]
    fn mirror_tampered_checksums_rejected_by_official_digest() {
        let primary = closed_base();
        let filename = "Haoyue-Rust-Setup-1.4.0-win-x64.exe";
        let tampered = b"tampered mirror bytes".to_vec();
        let fake_digest = hex::encode(Sha256::digest(&tampered).as_slice());
        let fake_sums = format!("{fake_digest}  {filename}\n").into_bytes();
        let official_sums_digest = hex::encode(Sha256::digest(b"official sums").as_slice());
        let (mirror_base, server) = serve_once(vec![("/SHA256SUMS.txt".into(), fake_sums)]);
        let dir = std::env::temp_dir().join(format!(
            "haoyue-update-mirror-tamper-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let anchors = DigestAnchors {
            checksums_sha256: Some(official_sums_digest),
            target_sha256: None,
        };
        let installer_url = format!("{primary}/{filename}");
        let checksums_url = format!("{primary}/SHA256SUMS.txt");
        let mirror_list = [format!("{mirror_base}/")];
        let error = download_and_verify_with_options_blocking(
            DownloadOptions {
                installer_url: &installer_url,
                checksums_url: &checksums_url,
                anchors: &anchors,
                mirrors: &mirror_list,
                dest_dir: &dir,
                filename,
            },
            &mut |_, _| {},
            &|| false,
        )
        .unwrap_err();
        match error {
            DownloadError::Failed(message) => assert!(
                message.contains("官方资产摘要不一致"),
                "实际错误：{message}"
            ),
            DownloadError::Cancelled => panic!("不应被取消"),
        }
        assert!(!dir.join(filename).exists());
        assert!(!dir.join(format!("{filename}.part")).exists());
        let _ = fs::remove_dir_all(&dir);
        server.join().unwrap();
    }

    #[test]
    fn target_digest_anchor_used_when_checksums_unavailable() {
        let primary = closed_base();
        let filename = "Haoyue-Rust-Setup-1.4.0-win-x64.exe";
        let payload = b"payload verified by github api digest".to_vec();
        let digest = hex::encode(Sha256::digest(&payload).as_slice());
        // 镜像服务器需处理两个请求：校验清单（404）与安装包（200）。
        let (mirror_base, server) = serve_once(vec![
            ("/unused".into(), b"".to_vec()),
            (format!("/{filename}"), payload.clone()),
        ]);
        let dir = std::env::temp_dir().join(format!(
            "haoyue-update-target-digest-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        let anchors = DigestAnchors {
            checksums_sha256: None,
            target_sha256: Some(digest),
        };
        let installer_url = format!("{primary}/{filename}");
        let checksums_url = format!("{primary}/SHA256SUMS.txt");
        let mirror_list = [format!("{mirror_base}/")];
        let result = download_and_verify_with_options_blocking(
            DownloadOptions {
                installer_url: &installer_url,
                checksums_url: &checksums_url,
                anchors: &anchors,
                mirrors: &mirror_list,
                dest_dir: &dir,
                filename,
            },
            &mut |_, _| {},
            &|| false,
        )
        .expect("清单不可用时应以 GitHub API 官方资产摘要兜底");
        assert_eq!(fs::read(&result).unwrap(), payload);
        let _ = fs::remove_dir_all(&dir);
        server.join().unwrap();
    }

    #[test]
    fn all_sources_failing_reports_aggregated_error_and_leaves_no_files() {
        let primary = closed_base();
        let filename = "Haoyue-Rust-Setup-1.4.0-win-x64.exe";
        let digest = "a".repeat(64);
        let sums = format!("{digest}  {filename}\n").into_bytes();
        let sums_digest = hex::encode(Sha256::digest(&sums).as_slice());
        // 镜像返回合法校验清单（首个请求），但对安装包请求返回 404（第二个请求）。
        let (mirror_base, server) = serve_once(vec![
            ("/SHA256SUMS.txt".into(), sums),
            ("/unused".into(), b"".to_vec()),
        ]);
        let dir =
            std::env::temp_dir().join(format!("haoyue-update-allfail-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let anchors = DigestAnchors {
            checksums_sha256: Some(sums_digest),
            target_sha256: Some(digest),
        };
        let installer_url = format!("{primary}/{filename}");
        let checksums_url = format!("{primary}/SHA256SUMS.txt");
        let mirror_list = [format!("{mirror_base}/")];
        let error = download_and_verify_with_options_blocking(
            DownloadOptions {
                installer_url: &installer_url,
                checksums_url: &checksums_url,
                anchors: &anchors,
                mirrors: &mirror_list,
                dest_dir: &dir,
                filename,
            },
            &mut |_, _| {},
            &|| false,
        )
        .unwrap_err();
        match error {
            DownloadError::Failed(message) => assert!(
                message.contains("所有下载源均失败") && message.contains("主站"),
                "实际错误：{message}"
            ),
            DownloadError::Cancelled => panic!("不应被取消"),
        }
        assert!(!dir.join(filename).exists());
        assert!(!dir.join(format!("{filename}.part")).exists());
        let _ = fs::remove_dir_all(&dir);
        server.join().unwrap();
    }

    /// 支持 `Range: bytes=N-` 的本地 HTTP 服务：记录每次请求（`路径|Range 值`）；
    /// `honor_range=false` 时忽略 Range 始终返回 200 全量。每个连接只处理一次请求。
    fn serve_with_range(
        routes: Vec<(String, Vec<u8>)>,
        honor_range: bool,
    ) -> (String, Arc<Mutex<Vec<String>>>, thread::JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let base = format!("http://127.0.0.1:{port}");
        let log = Arc::new(Mutex::new(Vec::new()));
        let log_clone = log.clone();
        let handle = thread::spawn(move || {
            for _ in 0..routes.len() {
                let Ok((stream, _)) = listener.accept() else {
                    break;
                };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
                    continue;
                }
                let mut range_header: Option<String> = None;
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                        break;
                    }
                    if let Some((name, value)) = line.split_once(':')
                        && name.trim().eq_ignore_ascii_case("range")
                    {
                        range_header = Some(value.trim().to_string());
                    }
                }
                let path = request_line
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("/")
                    .to_string();
                log_clone.lock().unwrap().push(format!(
                    "{path}|{}",
                    range_header.clone().unwrap_or_default()
                ));
                let mut writer = stream;
                match routes
                    .iter()
                    .find(|(route, _)| *route == path || path.ends_with(route.as_str()))
                {
                    Some((_, body)) => {
                        let start = if honor_range {
                            range_header
                                .as_deref()
                                .and_then(|value| value.strip_prefix("bytes="))
                                .and_then(|value| value.trim_end_matches('-').parse::<usize>().ok())
                        } else {
                            None
                        };
                        match start {
                            Some(start) if start < body.len() => {
                                let partial = &body[start..];
                                let header = format!(
                                    "HTTP/1.1 206 Partial Content\r\nContent-Range: bytes {}-{}/{}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                    start,
                                    body.len() - 1,
                                    body.len(),
                                    partial.len()
                                );
                                let _ = writer.write_all(header.as_bytes());
                                let _ = writer.write_all(partial);
                            }
                            Some(_) => {
                                let header = format!(
                                    "HTTP/1.1 416 Range Not Satisfiable\r\nContent-Range: bytes */{}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                                    body.len()
                                );
                                let _ = writer.write_all(header.as_bytes());
                            }
                            None => {
                                let header = format!(
                                    "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                                    body.len()
                                );
                                let _ = writer.write_all(header.as_bytes());
                                let _ = writer.write_all(body);
                            }
                        }
                    }
                    None => {
                        let _ = writer.write_all(
                            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                    }
                }
                let _ = writer.flush();
            }
        });
        (base, log, handle)
    }

    #[test]
    fn resume_continues_partial_download_with_range() {
        let payload: Vec<u8> = (0..(260 * 1024u32)).map(|i| (i % 239) as u8).collect();
        let digest = hex::encode(Sha256::digest(&payload).as_slice());
        let filename = "Haoyue-Rust-Setup-1.4.0-win-x64.exe";
        let sums = format!("{digest}  {filename}\n").into_bytes();
        let half = payload.len() / 2;
        let dir = std::env::temp_dir().join(format!("haoyue-update-resume-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        let part = dir.join(format!("{filename}.part"));
        fs::write(&part, &payload[..half]).unwrap();

        let (base, log, server) = serve_with_range(
            vec![
                ("/SHA256SUMS.txt".into(), sums),
                (format!("/{filename}"), payload.clone()),
            ],
            true,
        );
        let mut progress: Vec<(u64, Option<u64>)> = Vec::new();
        let result = download_and_verify_blocking(
            &format!("{base}/{filename}"),
            &format!("{base}/SHA256SUMS.txt"),
            &dir,
            filename,
            &mut |transferred, total| progress.push((transferred, total)),
            &|| false,
        )
        .expect("应从已有 .part 断点续传并通过校验");
        assert_eq!(fs::read(&result).unwrap(), payload);
        assert!(!part.exists(), "完成后 `.part` 应重命名为正式文件");
        let entries = log.lock().unwrap().clone();
        assert_eq!(entries.len(), 2, "只应有清单与安装包两个请求：{entries:?}");
        assert!(
            entries[1].ends_with(&format!("|bytes={half}-")),
            "安装包请求应携带 Range 断点头：{entries:?}"
        );
        assert_eq!(
            progress.first(),
            Some(&(half as u64, Some(payload.len() as u64)))
        );
        assert_eq!(
            progress.last(),
            Some(&(payload.len() as u64, Some(payload.len() as u64)))
        );
        assert!(progress.windows(2).all(|pair| pair[0].0 <= pair[1].0));
        let _ = fs::remove_dir_all(&dir);
        server.join().unwrap();
    }

    #[test]
    fn resume_restarts_fresh_when_server_ignores_range() {
        let payload: Vec<u8> = (0..(200 * 1024u32)).map(|i| (i % 233) as u8).collect();
        let digest = hex::encode(Sha256::digest(&payload).as_slice());
        let filename = "Haoyue-Rust-Setup-1.4.0-win-x64.exe";
        let sums = format!("{digest}  {filename}\n").into_bytes();
        let dir = std::env::temp_dir().join(format!(
            "haoyue-update-resume-ignore-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // 旧断点是垃圾数据：服务器忽略 Range 返回 200 时必须截断重下而不是追加。
        fs::write(
            dir.join(format!("{filename}.part")),
            vec![0xEEu8; 64 * 1024],
        )
        .unwrap();
        let (base, server) = serve_once(vec![
            ("/SHA256SUMS.txt".into(), sums),
            (format!("/{filename}"), payload.clone()),
        ]);
        let mut progress: Vec<(u64, Option<u64>)> = Vec::new();
        let result = download_and_verify_blocking(
            &format!("{base}/{filename}"),
            &format!("{base}/SHA256SUMS.txt"),
            &dir,
            filename,
            &mut |transferred, total| progress.push((transferred, total)),
            &|| false,
        )
        .expect("服务器不支持 Range 时应从头重下并成功");
        assert_eq!(fs::read(&result).unwrap(), payload);
        assert_eq!(progress.first(), Some(&(0, Some(payload.len() as u64))));
        let _ = fs::remove_dir_all(&dir);
        server.join().unwrap();
    }

    #[test]
    fn resume_discards_tampered_partial_and_retries_fresh() {
        let payload: Vec<u8> = (0..(240 * 1024u32)).map(|i| (i % 227) as u8).collect();
        let digest = hex::encode(Sha256::digest(&payload).as_slice());
        let filename = "Haoyue-Rust-Setup-1.4.0-win-x64.exe";
        let sums = format!("{digest}  {filename}\n").into_bytes();
        let half = payload.len() / 2;
        let dir = std::env::temp_dir().join(format!(
            "haoyue-update-resume-tamper-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        // 旧断点前缀被篡改：续传拼出的文件摘要必然不匹配，应丢弃断点并从头再下一次。
        fs::write(dir.join(format!("{filename}.part")), vec![0xAAu8; half]).unwrap();
        let (base, log, server) = serve_with_range(
            vec![
                ("/SHA256SUMS.txt".into(), sums),
                (format!("/{filename}"), payload.clone()),
                (format!("/{filename}"), payload.clone()),
            ],
            true,
        );
        let result = download_and_verify_blocking(
            &format!("{base}/{filename}"),
            &format!("{base}/SHA256SUMS.txt"),
            &dir,
            filename,
            &mut |_, _| {},
            &|| false,
        )
        .expect("断点校验失败后应从头重下一次并通过");
        assert_eq!(fs::read(&result).unwrap(), payload);
        let entries = log.lock().unwrap().clone();
        assert_eq!(
            entries.len(),
            3,
            "应有清单 + 续传 + 从头重下三个请求：{entries:?}"
        );
        assert!(entries[1].ends_with(&format!("|bytes={half}-")));
        assert!(
            entries[2].ends_with('|'),
            "重下请求不应再带 Range：{entries:?}"
        );
        assert!(!dir.join(format!("{filename}.part")).exists());
        let _ = fs::remove_dir_all(&dir);
        server.join().unwrap();
    }

    #[test]
    fn resume_completes_when_part_already_matches_server_total() {
        let payload: Vec<u8> = (0..(128 * 1024u32)).map(|i| (i % 211) as u8).collect();
        let digest = hex::encode(Sha256::digest(&payload).as_slice());
        let filename = "Haoyue-Rust-Setup-1.4.0-win-x64.exe";
        let sums = format!("{digest}  {filename}\n").into_bytes();
        let dir = std::env::temp_dir().join(format!(
            "haoyue-update-resume-complete-{}",
            std::process::id()
        ));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join(format!("{filename}.part")), &payload).unwrap();
        let (base, log, server) = serve_with_range(
            vec![
                ("/SHA256SUMS.txt".into(), sums),
                (format!("/{filename}"), payload.clone()),
            ],
            true,
        );
        let result = download_and_verify_blocking(
            &format!("{base}/{filename}"),
            &format!("{base}/SHA256SUMS.txt"),
            &dir,
            filename,
            &mut |_, _| {},
            &|| false,
        )
        .expect("已下载完成的 .part 在 416 响应下校验通过应直接落盘");
        assert_eq!(fs::read(&result).unwrap(), payload);
        let entries = log.lock().unwrap().clone();
        assert_eq!(entries.len(), 2, "完成后不应再次下载整包：{entries:?}");
        let _ = fs::remove_dir_all(&dir);
        server.join().unwrap();
    }

    #[test]
    fn slow_source_abort_only_when_alternative_exists() {
        assert!(!is_source_too_slow(false, Duration::from_secs(120), 0));
        assert!(!is_source_too_slow(true, Duration::from_secs(24), 0));
        assert!(is_source_too_slow(true, SLOW_SOURCE_WINDOW, 1024));
        assert!(!is_source_too_slow(
            true,
            SLOW_SOURCE_WINDOW,
            SLOW_SOURCE_MIN_BYTES
        ));
        assert!(!is_source_too_slow(
            true,
            SLOW_SOURCE_WINDOW,
            SLOW_SOURCE_MIN_BYTES + 1
        ));
    }

    #[test]
    fn pre_upgrade_backup_path_sanitizes_versions() {
        let dir = Path::new("C:\\tmp\\backups");
        let path = pre_upgrade_backup_path(dir, "1.3/52", "1.4.0-beta", 1700000000);
        assert_eq!(
            path.file_name().and_then(|name| name.to_str()),
            Some("haoyue-v1.3_52-to-v1.4.0-beta-1700000000.db")
        );
        assert_eq!(sanitize_version_for_backup("a..\\b"), "a.._b");
    }

    #[test]
    fn prune_pre_upgrade_backups_keeps_latest_count_and_ignores_other_files() {
        let dir =
            std::env::temp_dir().join(format!("haoyue-pre-upgrade-prune-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        for index in 0..7 {
            fs::write(
                dir.join(format!(
                    "haoyue-v1.3.52-to-v1.3.53-{}.db",
                    1700000000 + index
                )),
                b"snapshot",
            )
            .unwrap();
        }
        fs::write(dir.join("notes.txt"), b"keep").unwrap();
        prune_pre_upgrade_backups(&dir, PRE_UPGRADE_BACKUP_KEEP);
        let remaining_db = fs::read_dir(&dir)
            .unwrap()
            .filter_map(|entry| entry.ok())
            .filter(|entry| entry.path().extension().and_then(|ext| ext.to_str()) == Some("db"))
            .count();
        assert_eq!(remaining_db, PRE_UPGRADE_BACKUP_KEEP);
        assert!(dir.join("notes.txt").is_file());
        let _ = fs::remove_dir_all(&dir);
    }
}
