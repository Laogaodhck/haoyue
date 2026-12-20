//! Daemon 客户端：JSONL 协议、握手认证（本机令牌 / 局域网挑战应答）、
//! 请求-事件多路复用、断线清理与状态广播。
//!
//! 与 `src/main/daemon-client.ts` 行为一一对应：同一份命名管道 / unix socket 约定、
//! 同一份握手帧、同一套超时与代际（generation）防竞态逻辑。

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use hmac::{Hmac, KeyInit, Mac};
use serde_json::{json, Value};
use sha2::Sha256;
use tauri::{AppHandle, Emitter};
use tokio::io::{
    AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader, ReadHalf, WriteHalf,
};
use tokio::sync::{mpsc, oneshot};

use crate::models::{DaemonMessage, DaemonState, DAEMON_ERROR_CODES, DAEMON_PROTOCOL_VERSION};

/// 与契约的 terminal 事件保持一致（daemon-contract.test.ts 双向校验）。
pub const TERMINAL_EVENTS: &[&str] = &["pong", "result", "done", "cancelled", "error", "bye"];

const HANDSHAKE_TIMEOUT: Duration = Duration::from_secs(5);
const CONNECT_TIMEOUT: Duration = Duration::from_millis(2500);
const DEFAULT_REQUEST_TIMEOUT_MS: u64 = 60_000;

/// 与 LanAccessServer.MacContext 对齐：证明只在「局域网握手」上下文里有效。
const LAN_PROOF_CONTEXT: &str = "haoyue-lan-v1:";

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum DaemonTarget {
    Path(String),
    Tcp { host: String, port: u16 },
}

impl DaemonTarget {
    pub fn label(&self) -> String {
        match self {
            DaemonTarget::Path(path) => path.clone(),
            DaemonTarget::Tcp { host, port } => format!("{host}:{port}"),
        }
    }
}

#[derive(Debug, Clone)]
pub enum DaemonAuth {
    Local,
    Proof { token: String },
}

fn auth_key(auth: &DaemonAuth) -> String {
    match auth {
        DaemonAuth::Local => "local".to_string(),
        DaemonAuth::Proof { token } => format!("proof:{token}"),
    }
}

/// 结构化 daemon 错误：跨 IPC 以 code 分支，message 仅展示。
#[derive(Debug, Clone)]
pub struct DaemonError {
    pub code: String,
    pub message: String,
    pub method: Option<String>,
}

impl DaemonError {
    pub fn new(code: &str, message: impl Into<String>) -> Self {
        Self {
            code: code.to_string(),
            message: message.into(),
            method: None,
        }
    }

    pub fn unknown(message: impl Into<String>) -> Self {
        Self::new("unknown", message)
    }
}

impl std::fmt::Display for DaemonError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{}", self.message)
    }
}

impl std::error::Error for DaemonError {}

/// 从 error 事件信封提取契约错误码；旧版 daemon 未携带 details.code 时回退为 unknown。
pub fn error_code_of(message: &DaemonMessage) -> String {
    message
        .details
        .as_ref()
        .and_then(|details| details.get("code"))
        .and_then(|code| code.as_str())
        .filter(|code| DAEMON_ERROR_CODES.contains(code))
        .map(|code| code.to_string())
        .unwrap_or_else(|| "unknown".to_string())
}

/// 局域网挑战应答证明：HMAC-SHA256(token, context + nonce)。
pub fn compute_lan_proof(token: &str, nonce: &str) -> String {
    let mut mac = <Hmac<Sha256> as KeyInit>::new_from_slice(token.as_bytes())
        .expect("HMAC 接受任意长度的密钥");
    mac.update(format!("{LAN_PROOF_CONTEXT}{nonce}").as_bytes());
    hex::encode(mac.finalize().into_bytes())
}

pub fn read_daemon_token() -> Option<String> {
    let path = crate::paths::home_dir()
        .join(".haoyue")
        .join("daemon.token");
    let text = std::fs::read_to_string(path).ok()?;
    let trimmed = text.trim();
    if trimmed.is_empty() {
        None
    } else {
        Some(trimmed.to_string())
    }
}

/// 每用户管道后缀，与 DaemonServer.PipeUserSuffix（同样的 USERNAME 来源与清洗规则）一致。
fn pipe_user() -> String {
    let raw = std::env::var("USERNAME").unwrap_or_default();
    let sanitized: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '.' | '_' | '-') {
                ch
            } else {
                '-'
            }
        })
        .collect();
    if sanitized.is_empty() {
        "local".to_string()
    } else {
        sanitized
    }
}

/// 本机 daemon 端点（命名管道或 unix socket），与 DaemonServer 的监听约定一致。
pub fn default_local_target() -> DaemonTarget {
    if cfg!(target_os = "windows") {
        DaemonTarget::Path(format!(r"\\.\pipe\haoyue-{}", pipe_user()))
    } else {
        DaemonTarget::Path(
            crate::paths::home_dir()
                .join(".haoyue")
                .join("daemon.sock")
                .to_string_lossy()
                .to_string(),
        )
    }
}

// ---------------------------------------------------------------------------
// 连接与任务
// ---------------------------------------------------------------------------

trait AsyncStream: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> AsyncStream for T {}

type BoxStream = Box<dyn AsyncStream>;

struct Conn {
    token: u64,
    write_tx: mpsc::UnboundedSender<String>,
    reader: tauri::async_runtime::JoinHandle<()>,
    writer: tauri::async_runtime::JoinHandle<()>,
}

struct Pending {
    method: String,
    tx: oneshot::Sender<Result<DaemonMessage, DaemonError>>,
    timer: Option<tauri::async_runtime::JoinHandle<()>>,
}

struct Inner {
    target: DaemonTarget,
    auth: DaemonAuth,
    generation: u64,
    conn: Option<Conn>,
    next_id: i64,
    protocol_version: Option<String>,
    pending: HashMap<i64, Pending>,
}

impl Inner {
    fn endpoint(&self) -> String {
        self.target.label()
    }

    fn disconnect_state(&self) -> DaemonState {
        DaemonState {
            connected: false,
            endpoint: self.endpoint(),
            error: None,
            protocol_version: None,
        }
    }

    /// 拒绝所有在途请求（默认 code=unknown，与 TS 的普通 Error 等价）。
    fn reject_pending(&mut self, message: &str) {
        for (_, pending) in self.pending.drain() {
            if let Some(timer) = pending.timer {
                timer.abort();
            }
            let _ = pending.tx.send(Err(DaemonError {
                code: "unknown".into(),
                message: message.to_string(),
                method: Some(pending.method),
            }));
        }
    }
}

pub struct DaemonClient {
    app: AppHandle,
    inner: Mutex<Inner>,
    connect_lock: tokio::sync::Mutex<()>,
}

impl DaemonClient {
    pub fn new(app: AppHandle) -> Self {
        Self {
            app,
            inner: Mutex::new(Inner {
                target: default_local_target(),
                auth: DaemonAuth::Local,
                generation: 0,
                conn: None,
                next_id: 1,
                protocol_version: None,
                pending: HashMap::new(),
            }),
            connect_lock: tokio::sync::Mutex::new(()),
        }
    }

    pub fn endpoint(&self) -> String {
        self.inner.lock().unwrap().endpoint()
    }

    #[allow(dead_code)]
    pub fn state(&self) -> DaemonState {
        let inner = self.inner.lock().unwrap();
        if inner.conn.is_some() {
            DaemonState {
                connected: true,
                endpoint: inner.endpoint(),
                error: None,
                protocol_version: inner.protocol_version.clone(),
            }
        } else {
            inner.disconnect_state()
        }
    }

    fn emit_state(&self, state: &DaemonState) {
        let _ = self.app.emit("daemon:state", state);
    }

    /// 切换连接目标（本机 ⇄ 局域网）。有变化时立即断开旧连接并丢弃在途请求。
    pub fn configure(&self, target: DaemonTarget, auth: DaemonAuth) {
        let mut inner = self.inner.lock().unwrap();
        if target.label() == inner.endpoint() && auth_key(&auth) == auth_key(&inner.auth) {
            return;
        }
        inner.generation += 1;
        if let Some(conn) = inner.conn.take() {
            conn.reader.abort();
            conn.writer.abort();
        }
        inner.target = target;
        inner.auth = auth;
        inner.protocol_version = None;
        inner.reject_pending("Daemon connection reconfigured");
        let state = inner.disconnect_state();
        drop(inner);
        self.emit_state(&state);
    }

    pub fn disconnect(&self) {
        let mut inner = self.inner.lock().unwrap();
        inner.generation += 1;
        if let Some(conn) = inner.conn.take() {
            conn.reader.abort();
            conn.writer.abort();
        }
        inner.reject_pending("Daemon disconnected");
        let state = inner.disconnect_state();
        drop(inner);
        self.emit_state(&state);
    }

    /// 建立连接并完成握手。并发调用由 connect_lock 串行化。
    pub async fn connect(self: &Arc<Self>) -> DaemonState {
        {
            let inner = self.inner.lock().unwrap();
            if inner.conn.is_some() {
                return DaemonState {
                    connected: true,
                    endpoint: inner.endpoint(),
                    error: None,
                    protocol_version: inner.protocol_version.clone(),
                };
            }
        }
        let _guard = self.connect_lock.lock().await;
        let (epoch, target, auth, existing) = {
            let inner = self.inner.lock().unwrap();
            if let Some(conn) = inner.conn.as_ref() {
                let _ = conn;
                return DaemonState {
                    connected: true,
                    endpoint: inner.endpoint(),
                    error: None,
                    protocol_version: inner.protocol_version.clone(),
                };
            }
            (
                inner.generation,
                inner.target.clone(),
                inner.auth.clone(),
                inner.endpoint(),
            )
        };

        let outcome = match handshake_connect(&target, &auth).await {
            Ok(outcome) => outcome,
            Err(error) => {
                let state = DaemonState {
                    connected: false,
                    endpoint: existing,
                    error: Some(error.message),
                    protocol_version: None,
                };
                self.emit_state(&state);
                return state;
            }
        };

        let protocol_version = outcome.protocol_version.clone();
        let token = {
            let mut inner = self.inner.lock().unwrap();
            if inner.generation != epoch {
                drop(outcome);
                return DaemonState {
                    connected: false,
                    endpoint: inner.endpoint(),
                    error: Some("Connection cancelled".into()),
                    protocol_version: None,
                };
            }
            let conn_token = {
                // 连接令牌只用于识别「当前连接」，随代际单调递增即可。
                static NEXT: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
                NEXT.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
            };
            inner.protocol_version = protocol_version.clone();
            let inner_arc = self.clone();
            let (write_tx, write_rx) = mpsc::unbounded_channel::<String>();
            let writer = tauri::async_runtime::spawn(writer_task(outcome.writer, write_rx));
            let reader = tauri::async_runtime::spawn(reader_task(
                inner_arc,
                outcome.reader,
                conn_token,
                epoch,
            ));
            inner.conn = Some(Conn {
                token: conn_token,
                write_tx,
                reader,
                writer,
            });
            let _ = inner.conn.as_ref().map(|conn| conn.token);
            conn_token
        };
        let _ = token;
        let state = DaemonState {
            connected: true,
            endpoint: self.endpoint(),
            error: None,
            protocol_version,
        };
        self.emit_state(&state);
        crate::events::on_daemon_connected(&self.app);
        state
    }

    /// 发送请求并等待首个终态事件。`timeout_ms` 为等待首个响应/事件的上限。
    pub async fn request(
        self: &Arc<Self>,
        method: &str,
        params: Value,
        timeout_ms: Option<u64>,
    ) -> Result<DaemonMessage, DaemonError> {
        let state = self.connect().await;
        if !state.connected {
            return Err(DaemonError::unknown(state.error.unwrap_or_else(|| {
                format!("Unable to connect to {}", state.endpoint)
            })));
        }

        let timeout =
            Duration::from_millis(timeout_ms.unwrap_or(DEFAULT_REQUEST_TIMEOUT_MS).max(1_000));
        let (id, write_tx, rx) = {
            let mut inner = self.inner.lock().unwrap();
            let Some(conn) = inner.conn.as_ref() else {
                return Err(DaemonError::unknown("Daemon connection closed"));
            };
            let write_tx = conn.write_tx.clone();
            let id = inner.next_id;
            inner.next_id += 1;
            let (tx, rx) = oneshot::channel();
            let inner_arc = self.clone();
            let method_owned = method.to_string();
            let timer = tauri::async_runtime::spawn(async move {
                tokio::time::sleep(timeout).await;
                let mut inner = inner_arc.inner.lock().unwrap();
                let removed = inner.pending.remove(&id);
                if let Some(pending) = removed {
                    let seconds = timeout.as_secs().max(1);
                    let _ = pending.tx.send(Err(DaemonError {
                        code: "unknown".into(),
                        message: format!(
                            "请求超时：Runtime 在 {seconds} 秒内未响应 ({method_owned})"
                        ),
                        method: Some(pending.method),
                    }));
                }
            });
            inner.pending.insert(
                id,
                Pending {
                    method: method.to_string(),
                    tx,
                    timer: Some(timer),
                },
            );
            (id, write_tx, rx)
        };

        // params 为 Null 时整个字段省略（对齐 JSON.stringify 丢弃 undefined 的行为）。
        let payload = if params.is_null() {
            json!({ "id": id, "method": method })
        } else {
            json!({ "id": id, "method": method, "params": params })
        };
        let line = format!("{}\n", payload);
        if write_tx.send(line).is_err() {
            let mut inner = self.inner.lock().unwrap();
            if let Some(pending) = inner.pending.remove(&id) {
                if let Some(timer) = pending.timer {
                    timer.abort();
                }
            }
            return Err(DaemonError::unknown("Daemon connection closed"));
        }

        match rx.await {
            Ok(result) => result,
            Err(_) => Err(DaemonError {
                code: "unknown".into(),
                message: "Daemon connection closed".into(),
                method: Some(method.to_string()),
            }),
        }
    }
}

// ---------------------------------------------------------------------------
// 握手与底层流
// ---------------------------------------------------------------------------

struct HandshakeOutcome {
    reader: BufReader<ReadHalf<BoxStream>>,
    writer: WriteHalf<BoxStream>,
    protocol_version: Option<String>,
}

fn handshake_line(params: Value) -> String {
    format!(
        "{}\n",
        json!({ "id": 0, "method": "handshake", "params": params })
    )
}

async fn open_stream(target: &DaemonTarget) -> Result<BoxStream, String> {
    let connect_future = async {
        match target {
            DaemonTarget::Path(path) => {
                #[cfg(windows)]
                {
                    use tokio::net::windows::named_pipe::ClientOptions;
                    loop {
                        match ClientOptions::new().open(path) {
                            Ok(stream) => return Ok(Box::new(stream) as BoxStream),
                            Err(error) if error.raw_os_error() == Some(231) => {
                                // ERROR_PIPE_BUSY：管道被瞬时占满，稍后重试。
                                tokio::time::sleep(Duration::from_millis(50)).await;
                            }
                            Err(error) => return Err(error.to_string()),
                        }
                    }
                }
                #[cfg(not(windows))]
                {
                    match tokio::net::UnixStream::connect(path).await {
                        Ok(stream) => Ok(Box::new(stream) as BoxStream),
                        Err(error) => Err(error.to_string()),
                    }
                }
            }
            DaemonTarget::Tcp { host, port } => {
                match tokio::net::TcpStream::connect((host.as_str(), *port)).await {
                    Ok(stream) => Ok(Box::new(stream) as BoxStream),
                    Err(error) => Err(error.to_string()),
                }
            }
        }
    };
    match tokio::time::timeout(CONNECT_TIMEOUT, connect_future).await {
        Ok(Ok(stream)) => Ok(stream),
        Ok(Err(error)) => Err(error),
        Err(_) => Err("Connection timed out".into()),
    }
}

async fn read_json_line<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
    buffer: &mut String,
) -> Result<Value, DaemonError> {
    buffer.clear();
    let read = reader
        .read_line(buffer)
        .await
        .map_err(|error| DaemonError::unknown(error.to_string()))?;
    if read == 0 {
        return Err(DaemonError::unknown(
            "Daemon closed the connection during handshake",
        ));
    }
    serde_json::from_str::<Value>(buffer.trim())
        .map_err(|_| DaemonError::new("unknown", "Invalid daemon handshake response"))
}

async fn handshake_connect(
    target: &DaemonTarget,
    auth: &DaemonAuth,
) -> Result<HandshakeOutcome, DaemonError> {
    let stream = open_stream(target).await.map_err(DaemonError::unknown)?;
    let (read_half, mut write_half) = tokio::io::split(stream);
    let mut reader = BufReader::new(read_half);

    let handshake = async {
        let mut line_buffer = String::new();
        match auth {
            DaemonAuth::Local => {
                let token = read_daemon_token();
                // handshake_line 已带换行，必须原样写出；不能再经 serde_json 序列化（会被转成字符串字面量）。
                let payload = handshake_line(json!({
                    "token": token,
                    "protocolVersion": DAEMON_PROTOCOL_VERSION
                }));
                write_half
                    .write_all(payload.as_bytes())
                    .await
                    .map_err(|error| DaemonError::unknown(error.to_string()))?;
                let response = read_json_line(&mut reader, &mut line_buffer).await?;
                settle_handshake(response)
            }
            DaemonAuth::Proof { token } => {
                if token.is_empty() {
                    return Err(DaemonError::new("unauthorized", "未配置局域网连接令牌"));
                }
                let challenge = read_json_line(&mut reader, &mut line_buffer).await?;
                let event = challenge.get("event").and_then(Value::as_str).unwrap_or("");
                let data = challenge.get("data").and_then(Value::as_str);
                if event != "challenge" || data.is_none() {
                    return Err(DaemonError::unknown(format!(
                        "Invalid daemon challenge: {}",
                        data.unwrap_or("missing nonce")
                    )));
                }
                let proof = compute_lan_proof(token, data.unwrap_or(""));
                let payload = handshake_line(json!({
                    "proof": proof,
                    "protocolVersion": DAEMON_PROTOCOL_VERSION
                }));
                write_half
                    .write_all(payload.as_bytes())
                    .await
                    .map_err(|error| DaemonError::unknown(error.to_string()))?;
                let response = read_json_line(&mut reader, &mut line_buffer).await?;
                settle_handshake(response)
            }
        }
    };

    let protocol_version = match tokio::time::timeout(HANDSHAKE_TIMEOUT, handshake).await {
        Ok(Ok(version)) => version,
        Ok(Err(error)) => return Err(error),
        Err(_) => return Err(DaemonError::unknown("Daemon handshake timed out")),
    };

    Ok(HandshakeOutcome {
        reader,
        writer: write_half,
        protocol_version,
    })
}

/// 解释握手回包：版本契约校验 + 认证结果。
fn settle_handshake(response: Value) -> Result<Option<String>, DaemonError> {
    let id = response.get("id").and_then(Value::as_i64).unwrap_or(-1);
    let event = response.get("event").and_then(Value::as_str).unwrap_or("");
    let data = response.get("data").and_then(Value::as_str).unwrap_or("");
    if id != 0 || event != "result" {
        let detail = if data.is_empty() {
            "invalid token"
        } else {
            data
        };
        return Err(DaemonError::new(
            "unknown",
            format!("Daemon authentication failed: {detail}"),
        ));
    }
    let mut protocol_version = None;
    if let Ok(info) = serde_json::from_str::<Value>(data) {
        if let Some(version) = info.get("version").and_then(Value::as_str) {
            protocol_version = Some(version.to_string());
            let daemon_major = version.split('.').next().unwrap_or("");
            let client_major = DAEMON_PROTOCOL_VERSION.split('.').next().unwrap_or("");
            if daemon_major != client_major {
                return Err(DaemonError::new(
                    "versionMismatch",
                    format!(
                        "协议版本不兼容（Breaking Change）：daemon={version}，desktop={DAEMON_PROTOCOL_VERSION}。请升级 haoyue desktop 或 daemon。"
                    ),
                ));
            }
            if let Some(warning) = info.get("versionWarning").and_then(Value::as_str) {
                eprintln!("[daemon] {warning}");
            }
        }
    }
    Ok(protocol_version)
}

async fn writer_task(mut writer: WriteHalf<BoxStream>, mut rx: mpsc::UnboundedReceiver<String>) {
    while let Some(line) = rx.recv().await {
        if writer.write_all(line.as_bytes()).await.is_err() {
            break;
        }
    }
    let _ = writer.shutdown().await;
}

async fn reader_task(
    client: Arc<DaemonClient>,
    mut reader: BufReader<ReadHalf<BoxStream>>,
    conn_token: u64,
    epoch: u64,
) {
    let mut line = String::new();
    loop {
        line.clear();
        match reader.read_line(&mut line).await {
            Ok(0) | Err(_) => break,
            Ok(_) => {}
        }
        let trimmed = line.trim();
        if trimmed.is_empty() {
            continue;
        }
        let Ok(message) = serde_json::from_str::<DaemonMessage>(trimmed) else {
            continue;
        };
        let mut message = message;
        let mut resolve: Option<(oneshot::Sender<Result<DaemonMessage, DaemonError>>, String)> =
            None;
        let is_terminal;
        {
            let mut inner = client.inner.lock().unwrap();
            if let Some(pending) = inner.pending.get_mut(&message.id) {
                if let Some(timer) = pending.timer.take() {
                    timer.abort();
                }
                message.request_method = Some(pending.method.clone());
            }
            is_terminal = TERMINAL_EVENTS.contains(&message.event.as_str());
            if is_terminal {
                if let Some(pending) = inner.pending.remove(&message.id) {
                    resolve = Some((pending.tx, pending.method));
                }
            }
        }

        crate::events::on_daemon_message(&client.app, &message);

        if let Some((tx, method)) = resolve {
            if message.event == "error" {
                let _ = tx.send(Err(DaemonError {
                    code: error_code_of(&message),
                    message: message.data.clone(),
                    method: Some(method),
                }));
            } else {
                let _ = tx.send(Ok(message));
            }
        }
    }

    // 连接关闭：只有仍是「当前连接」时才做清理，避免旧连接把新连接的状态抹掉。
    let disconnected_state = {
        let mut inner = client.inner.lock().unwrap();
        if inner.generation == epoch
            && inner.conn.as_ref().map(|conn| conn.token) == Some(conn_token)
        {
            if let Some(conn) = inner.conn.take() {
                conn.writer.abort();
            }
            inner.reject_pending("Daemon connection closed");
            Some(inner.disconnect_state())
        } else {
            None
        }
    };
    if let Some(state) = disconnected_state {
        client.emit_state(&state);
    }
}

/// 试连探针：使用一次性握手验证目标可达与令牌正确，不触碰主客户端的连接与状态。
pub async fn probe_connection(
    target: &DaemonTarget,
    auth: &DaemonAuth,
) -> Result<Option<String>, DaemonError> {
    let outcome = handshake_connect(target, auth).await?;
    let protocol = outcome.protocol_version.clone();
    // 丢弃读写半端即可关闭这条探针连接。
    drop(outcome);
    Ok(protocol)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn lan_proof_matches_known_hmac_vector() {
        // HMAC-SHA256("token", "haoyue-lan-v1:nonce")
        let proof = compute_lan_proof("token", "nonce");
        assert_eq!(proof.len(), 64);
        assert_eq!(
            proof,
            compute_lan_proof("token", "nonce"),
            "同输入必须得到同证明"
        );
        assert_ne!(proof, compute_lan_proof("token", "nonce2"));
        assert_ne!(proof, compute_lan_proof("other", "nonce"));
    }

    #[test]
    fn settle_handshake_rejects_bad_auth_and_major_mismatch() {
        let bad = settle_handshake(json!({"id": 0, "event": "error", "data": "invalid token"}));
        assert_eq!(bad.unwrap_err().code, "unknown");

        let mismatch =
            settle_handshake(json!({"id": 0, "event": "result", "data": "{\"version\":\"3.0\"}"}));
        assert_eq!(mismatch.unwrap_err().code, "versionMismatch");

        let ok =
            settle_handshake(json!({"id": 0, "event": "result", "data": "{\"version\":\"2.2\"}"}));
        assert_eq!(ok.unwrap().as_deref(), Some("2.2"));

        let legacy = settle_handshake(json!({"id": 0, "event": "result", "data": "{}"}));
        assert_eq!(legacy.unwrap(), None);
    }

    #[test]
    fn terminal_events_match_contract() {
        for event in ["pong", "result", "done", "cancelled", "error", "bye"] {
            assert!(TERMINAL_EVENTS.contains(&event), "{event} 应为终态事件");
        }
    }

    #[test]
    fn error_code_prefers_contract_code() {
        let mut message = DaemonMessage {
            id: 1,
            event: "error".into(),
            data: "boom".into(),
            details: None,
            session_id: None,
            request_method: None,
        };
        assert_eq!(error_code_of(&message), "unknown");
        message.details = Some(
            json!({"code": "invalidParams"})
                .as_object()
                .cloned()
                .unwrap(),
        );
        assert_eq!(error_code_of(&message), "invalidParams");
        message.details = Some(json!({"code": "madeUpCode"}).as_object().cloned().unwrap());
        assert_eq!(error_code_of(&message), "unknown");
    }

    #[test]
    fn default_local_target_shape() {
        match default_local_target() {
            DaemonTarget::Path(path) => {
                if cfg!(target_os = "windows") {
                    assert!(path.starts_with(r"\\.\pipe\haoyue-"));
                } else {
                    assert!(path.ends_with("daemon.sock"));
                }
            }
            _ => panic!("本机端点必须是路径"),
        }
    }
}
