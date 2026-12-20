//! 桌面端与渲染层之间的数据模型（与 `src/shared/ipc.ts` 一一对应）。
//!
//! 所有结构体统一 `camelCase` 序列化，保证渲染层的 `window.haoyue` 桥接与
//! Electron 版保持同一份契约。

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

// ---------------------------------------------------------------------------
// 应用信息
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppInfo {
    pub version: String,
    pub platform: String,
    pub supports_mica: bool,
    pub default_workspace: String,
    pub documents_path: String,
    pub user_profile_path: String,
    pub log_dir: String,
    pub daemon_log_file: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub e2e: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MediaPayload {
    pub data: String,
    pub media_type: String,
    pub size_bytes: usize,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SkillFileSelection {
    pub paths: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub warning: Option<String>,
}

// ---------------------------------------------------------------------------
// Daemon 协议
// ---------------------------------------------------------------------------

fn de_string_lenient<'de, D>(deserializer: D) -> Result<String, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    Ok(match value {
        Value::String(text) => text,
        Value::Null => String::new(),
        other => other.to_string(),
    })
}

fn de_details_lenient<'de, D>(deserializer: D) -> Result<Option<Map<String, Value>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    match value {
        Value::Object(map) => Ok(Some(map)),
        _ => Ok(None),
    }
}

fn de_string_opt_lenient<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    let value = Value::deserialize(deserializer)?;
    Ok(match value {
        Value::String(text) => Some(text),
        Value::Null => None,
        other => Some(other.to_string()),
    })
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonMessage {
    #[serde(default)]
    pub id: i64,
    #[serde(default)]
    pub event: String,
    #[serde(default, deserialize_with = "de_string_lenient")]
    pub data: String,
    #[serde(default, deserialize_with = "de_details_lenient")]
    pub details: Option<Map<String, Value>>,
    #[serde(
        default,
        rename = "sessionId",
        deserialize_with = "de_string_opt_lenient"
    )]
    pub session_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_method: Option<String>,
}

impl DaemonMessage {
    pub fn detail_text(&self, key: &str) -> String {
        self.details
            .as_ref()
            .and_then(|map| map.get(key))
            .and_then(|value| value.as_str())
            .map(|text| text.to_string())
            .unwrap_or_default()
    }
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DaemonState {
    pub connected: bool,
    pub endpoint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRpcError {
    pub code: String,
    pub message: String,
    pub method: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum DaemonRpcResult {
    Ok { ok: bool, message: DaemonMessage },
    Err { ok: bool, error: DaemonRpcError },
}

impl DaemonRpcResult {
    pub fn ok(message: DaemonMessage) -> Self {
        DaemonRpcResult::Ok { ok: true, message }
    }
    pub fn err(code: String, message: String, method: String) -> Self {
        DaemonRpcResult::Err {
            ok: false,
            error: DaemonRpcError {
                code,
                message,
                method,
            },
        }
    }
}

/// 契约错误码（与 contracts/daemon-contract.json 一致）。
pub const DAEMON_ERROR_CODES: &[&str] = &[
    "requestFailed",
    "invalidRequest",
    "unknownMethod",
    "invalidParams",
    "notFound",
    "conflict",
    "unauthorized",
    "versionMismatch",
    "internalError",
];

/// 与 `src/shared/daemon-contract.gen.ts` 的 DAEMON_PROTOCOL_VERSION 保持一致。
pub const DAEMON_PROTOCOL_VERSION: &str = "2.2";

#[derive(Debug, Clone, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct DaemonRequestOptions {
    #[serde(default)]
    pub timeout_ms: Option<u64>,
}

// ---------------------------------------------------------------------------
// 连接设置
// ---------------------------------------------------------------------------

pub const DEFAULT_LAN_PORT: u16 = 47_615;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSettings {
    pub mode: String,
    pub host: String,
    pub port: u16,
    pub token: Option<String>,
}

impl Default for ConnectionSettings {
    fn default() -> Self {
        Self {
            mode: "local".into(),
            host: String::new(),
            port: DEFAULT_LAN_PORT,
            token: None,
        }
    }
}

impl ConnectionSettings {
    pub fn normalized(mut self) -> Self {
        self.mode = if self.mode == "lan" {
            "lan".into()
        } else {
            "local".into()
        };
        self.host = self.host.trim().to_string();
        self.token = self
            .token
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty());
        if self.port < 1024 {
            self.port = DEFAULT_LAN_PORT;
        }
        self
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSettingsView {
    pub mode: String,
    pub host: String,
    pub port: u16,
    pub has_token: bool,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionUpdate {
    pub mode: String,
    #[serde(default)]
    pub host: String,
    #[serde(default)]
    pub port: u16,
    /// 省略 = 保留已保存令牌；null = 清除；字符串 = 替换。
    #[serde(default)]
    pub token: Option<Option<String>>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionTestResult {
    pub ok: bool,
    pub endpoint: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub protocol_version: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ConnectionSetResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// 更新
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct UpdateCheckResult {
    pub status: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct UpdateStatus {
    pub phase: String,
    pub current_version: String,
    pub channel: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_notes: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub release_date: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transferred: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    pub can_install: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub manual_download: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub skipped_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_checked_at: Option<String>,
}

/// 本地模型 GPU 加速扩展（CUDA 12）状态。精简安装包默认只带 CPU 后端，
/// 扩展包按需下载并解压到 Runtime 目录后重启生效。
#[derive(Debug, Clone, Serialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct AccelStatus {
    pub supported: bool,
    pub installed: bool,
    /// `unsupported` | `idle` | `downloading` | `installed` | `error`
    pub phase: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub latest_version: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub progress: Option<u32>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub transferred: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub total: Option<u64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

// ---------------------------------------------------------------------------
// 桌面集成
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StartupItemState {
    pub supported: bool,
    pub enabled: bool,
    pub configurable: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ShortcutBindingState {
    pub id: String,
    pub label: String,
    pub accelerator: String,
    pub default_accelerator: String,
    pub registered: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashDumpFile {
    pub name: String,
    pub size_bytes: u64,
    pub modified_at: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CrashDumpInfo {
    pub dir: String,
    pub files: Vec<CrashDumpFile>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DaemonLogTail {
    pub path: String,
    pub text: String,
    pub total_bytes: u64,
    pub skipped_bytes: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// 环境探测
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedLocalRuntime {
    pub id: String,
    pub label: String,
    pub available: bool,
    pub endpoint: String,
    pub models: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalModelRecommendation {
    pub min_memory_gb: u32,
    pub label: String,
    pub note: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EnvironmentDetection {
    pub platform: String,
    pub cpu_count: usize,
    pub total_memory_gb: f64,
    pub free_memory_gb: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub disk_free_gb: Option<f64>,
    pub gpus: Vec<String>,
    pub local_runtimes: Vec<DetectedLocalRuntime>,
    pub recommendations: Vec<LocalModelRecommendation>,
}

// ---------------------------------------------------------------------------
// 产物中心
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AssetItem {
    pub path: String,
    pub workspace: String,
    pub workspace_name: String,
    pub name: String,
    pub kind: String,
    pub extension: String,
    pub size_bytes: u64,
    pub modified_at: String,
    pub relative_path: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AssetTrashFailure {
    pub path: String,
    pub error: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct AssetTrashResult {
    pub trashed: Vec<String>,
    pub failed: Vec<AssetTrashFailure>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DocumentPreviewResult {
    pub ok: bool,
    pub kind: String,
    pub content: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

impl DocumentPreviewResult {
    pub fn text_error(error: impl Into<String>) -> Self {
        Self {
            ok: false,
            kind: "text".into(),
            content: String::new(),
            error: Some(error.into()),
        }
    }
}

// ---------------------------------------------------------------------------
// 项目工具（Git / 安全扫描）
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitOverview {
    pub is_repository: bool,
    pub root: String,
    pub branch: String,
    pub status: Vec<String>,
    pub diff: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitCommit {
    pub hash: String,
    pub short_hash: String,
    pub author: String,
    pub authored_at: String,
    pub subject: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct GitHistory {
    pub commits: Vec<GitCommit>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GitBranchCreateResult {
    pub ok: bool,
    pub branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
pub struct GitPushResult {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct GitWorktreeEntry {
    pub path: String,
    pub branch: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub head: Option<String>,
    pub bare: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct GitWorktreesResult {
    pub worktrees: Vec<GitWorktreeEntry>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertDiffItem {
    pub file_path: String,
    pub diff: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RevertDiffFailure {
    pub file_path: String,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct RevertDiffsResult {
    pub reverted: Vec<String>,
    pub failed: Vec<RevertDiffFailure>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityFinding {
    pub file: String,
    pub line: usize,
    pub kind: String,
    pub severity: String,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SecurityScanResult {
    pub findings: Vec<SecurityFinding>,
    pub scanned_files: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

// ---------------------------------------------------------------------------
// 可视化浏览器白名单
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize)]
pub struct WebNavigationCheck {
    pub ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Serialize)]
#[allow(dead_code)]
pub struct WebBlockedNotice {
    pub url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
}
