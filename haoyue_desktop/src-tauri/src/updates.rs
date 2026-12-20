//! 更新检查与更新状态机（对齐 `update-check.ts` / `update-manager.ts`）。
//!
//! Rust 壳不内置静默安装器（无 electron-updater）：
//! 所有平台都采用「自动检查 GitHub Releases → 引导前往发布页下载」模式，
//! 状态机字段（phase / channel / skippedVersion / manualDownload 等）与 Electron 版保持一致。

use std::fs;
use std::path::PathBuf;
use std::sync::OnceLock;
use std::time::{Duration, Instant};

use regex::Regex;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager};

use crate::models::{UpdateCheckResult, UpdateStatus};
use crate::paths::{self, APP_VERSION};
use crate::state::AppState;
use crate::util::iso8601_now;

pub const UPDATE_REPO: &str = "Laogaodhck/haoyue";
pub const RELEASES_PAGE: &str = "https://github.com/Laogaodhck/haoyue/releases";
const CHECK_INTERVAL: Duration = Duration::from_secs(10 * 60);
const CHECK_TIMEOUT: Duration = Duration::from_secs(8);
const AUTO_CHECK_DELAY_MS: u64 = 4_000;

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

pub struct UpdateManagerState {
    pub status: UpdateStatus,
    pub prefs: UpdatePrefs,
    pub checking: bool,
    pub current_version: String,
    pub enabled: bool,
}

fn prefs_file() -> PathBuf {
    paths::user_data_dir().join("update-prefs.json")
}

fn normalize_update_channel(value: Option<&str>) -> String {
    if value == Some("beta") {
        "beta".into()
    } else {
        "stable".into()
    }
}

pub fn read_update_prefs(file: &std::path::Path) -> UpdatePrefs {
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

pub fn write_update_prefs(file: &std::path::Path, prefs: &UpdatePrefs) {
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
        manual_download: Some(true),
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

/// 手动/自动检查更新。`manual=true` 时把此前跳过的版本重新纳入候选。
pub async fn check(app: &AppHandle, manual: bool) -> UpdateStatus {
    let state = app.state::<AppState>();
    let current_version = {
        let mut guard = state.updates.lock().unwrap();
        if !guard.enabled || guard.checking {
            return guard.status.clone();
        }
        guard.checking = true;
        guard.current_version.clone()
    };
    publish_status(app, |manager| {
        manager.status.phase = "checking".into();
        manager.status.message = None;
        manager.status.progress = None;
        manager.status.can_install = false;
    });
    finish_check(app, manual, current_version).await
}

async fn finish_check(app: &AppHandle, manual: bool, current_version: String) -> UpdateStatus {
    let result =
        tauri::async_runtime::spawn_blocking(move || check_for_update_blocking(&current_version))
            .await
            .unwrap_or_else(|_| UpdateCheckResult {
                status: "unavailable".into(),
                version: None,
                url: None,
                error: Some("检查更新任务失败".into()),
            });

    match result.status.as_str() {
        "update" => {
            let version = result.version.unwrap_or_default();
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
                    manager.status.manual_download = Some(true);
                    manager.status.progress = None;
                    manager.status.last_checked_at = Some(iso8601_now());
                    manager.status.message = Some(format!("已跳过版本 v{version}"));
                });
            }
            if skipped && manual {
                let state = app.state::<AppState>();
                {
                    let mut guard = state.updates.lock().unwrap();
                    if guard.prefs.skipped_version == version {
                        guard.prefs.skipped_version.clear();
                    }
                    write_update_prefs(&prefs_file(), &guard.prefs);
                }
            }
            publish_status(app, |manager| {
                manager.checking = false;
                manager.status.phase = "available".into();
                manager.status.latest_version = Some(version.clone());
                manager.status.skipped_version = if manager.prefs.skipped_version.is_empty() {
                    None
                } else {
                    Some(manager.prefs.skipped_version.clone())
                };
                manager.status.can_install = false;
                manager.status.manual_download = Some(true);
                manager.status.progress = None;
                manager.status.last_checked_at = Some(iso8601_now());
                manager.status.message =
                    Some(format!("发现新版本 v{version}，请前往 Releases 下载安装包"));
            })
        }
        "latest" => publish_status(app, |manager| {
            manager.checking = false;
            manager.status.phase = "not-available".into();
            manager.status.latest_version = result.version.clone();
            manager.status.can_install = false;
            manager.status.progress = None;
            manager.status.last_checked_at = Some(iso8601_now());
            manager.status.message = None;
        }),
        _ => publish_status(app, |manager| {
            manager.checking = false;
            manager.status.phase = "error".into();
            manager.status.message = Some(
                result
                    .error
                    .clone()
                    .unwrap_or_else(|| "检查更新失败".into()),
            );
            manager.status.last_checked_at = Some(iso8601_now());
        }),
    }
}

pub fn skip_version(app: &AppHandle, version: Option<String>) -> UpdateStatus {
    let state = app.state::<AppState>();
    let target = {
        let guard = state.updates.lock().unwrap();
        version
            .filter(|value| !value.trim().is_empty())
            .unwrap_or_else(|| guard.status.latest_version.clone().unwrap_or_default())
            .trim()
            .to_string()
    };
    if target.is_empty() {
        return get_status(app);
    }
    {
        let mut guard = state.updates.lock().unwrap();
        guard.prefs.skipped_version = target.clone();
        guard.checking = false;
        write_update_prefs(&prefs_file(), &guard.prefs);
    }
    publish_status(app, |manager| {
        if matches!(manager.status.phase.as_str(), "downloaded" | "downloading") {
            manager.status.phase = "idle".into();
        }
        manager.status.skipped_version = Some(target.clone());
        manager.status.can_install = false;
        manager.status.message = Some(format!("已跳过版本 v{target}"));
    })
}

pub fn set_channel(app: &AppHandle, channel: &str) -> UpdateStatus {
    let normalized = normalize_update_channel(Some(channel));
    let (enabled, current_version) = {
        let state = app.state::<AppState>();
        let mut guard = state.updates.lock().unwrap();
        guard.prefs.channel = normalized.clone();
        write_update_prefs(&prefs_file(), &guard.prefs);
        let enabled = guard.enabled;
        let current_version = guard.current_version.clone();
        if enabled && !guard.checking {
            guard.checking = true;
        }
        (enabled, current_version)
    };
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

/// 安装更新：Rust 壳采用引导下载模式，`canInstall` 始终为 false，这里安全空操作。
pub fn install(_app: &AppHandle) {}

// ---------------------------------------------------------------------------
// 版本比较与 GitHub Releases 查询（纯函数，便于单测）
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
    if a_pre < b_pre {
        -1
    } else {
        1
    }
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
    RE.get_or_init(|| Regex::new(r"^\d+\.\d+\.\d+").unwrap())
}

/// 同步查询 GitHub Releases 最新正式版（不下载、不执行任何远端代码）。
pub fn check_for_update_blocking(current_version: &str) -> UpdateCheckResult {
    let url = format!("https://api.github.com/repos/{UPDATE_REPO}/releases/latest");
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(CHECK_TIMEOUT))
        .http_status_as_error(false)
        .build();
    let agent: ureq::Agent = config.into();
    let unavailable = |error: String| UpdateCheckResult {
        status: "unavailable".into(),
        version: None,
        url: None,
        error: Some(error),
    };

    let mut response = match agent
        .get(&url)
        .header("Accept", "application/vnd.github+json")
        .header("User-Agent", "Haoyue-Desktop")
        .call()
    {
        Ok(response) => response,
        Err(error) => return unavailable(error.to_string()),
    };
    let http_status = response.status().as_u16();
    if !(200..300).contains(&http_status) {
        return unavailable(format!("HTTP {http_status}"));
    }
    let body = match response.body_mut().read_to_string() {
        Ok(body) => body,
        Err(error) => return unavailable(error.to_string()),
    };
    let Ok(release) = serde_json::from_str::<Value>(&body) else {
        return unavailable("发布信息解析失败".into());
    };
    let tag = release
        .get("tag_name")
        .and_then(Value::as_str)
        .unwrap_or("");
    let version = normalize_version(tag);
    if !version_re().is_match(&version) {
        return unavailable("版本号无法解析".into());
    }
    let html_url = release.get("html_url").and_then(Value::as_str);
    let release_url = release_url_of(html_url);
    UpdateCheckResult {
        status: if is_newer_version(&version, current_version) {
            "update".into()
        } else {
            "latest".into()
        },
        version: Some(version),
        url: Some(release_url),
        error: None,
    }
}

/// `app:check-update`：带 10 分钟缓存（手动刷新传 `force=true`）。
pub async fn query_latest_version(app: &AppHandle, force: bool) -> UpdateCheckResult {
    if !force {
        let state = app.state::<AppState>();
        let cached = state.update_cache.lock().unwrap().clone();
        if let Some((at, result)) = cached {
            if at.elapsed() < CHECK_INTERVAL {
                return result;
            }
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
}
