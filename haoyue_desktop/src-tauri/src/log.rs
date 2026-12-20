//! daemon 原生日志落盘、密钥脱敏与日志尾部读取。
//!
//! 与 `src/main/daemon-log.ts` 行为对齐：8 MB 轮转、按行脱敏、尾部 512 KB 窗口。

use std::fs::{self, File, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use regex::Regex;
use std::sync::OnceLock;

use crate::models::DaemonLogTail;
use crate::util::iso8601_now;

const MAX_LOG_BYTES: u64 = 8 * 1024 * 1024;
/// 未遇到换行时最多暂存这么多字节；超过就按原文脱敏后立即写出。
const MAX_PENDING_CHARS: usize = 64 * 1024;
/// 一次最多读入的尾部字节窗口。
const TAIL_WINDOW_BYTES: u64 = 512 * 1024;
const MAX_TAIL_LINES: usize = 2000;

fn secret_key_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| {
        Regex::new(r#"(?i)\b(api[_-]?key|authorization|proxy[_-]?authorization|access[_-]?token|refresh[_-]?token|token|client[_-]?secret|password|secret)\s*"?\s*[=:]\s*"?\s*[^\s"',;}\]]+"#).unwrap()
    })
}

fn bearer_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)\b(Bearer|Basic)\s+[A-Za-z0-9+/=._-]{8,}").unwrap())
}

fn sk_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"\bsk-[A-Za-z0-9_-]{12,}").unwrap())
}

/// 服务商报错原文可能带密钥片段：统一抹成 `<已脱敏>`。
///
/// 先抹 `Bearer xxx` / `Basic xxx`，再抹 `key=value` / `key: value`：
/// 否则 `Authorization: Bearer xxx` 会被键名规则先吃掉 `Bearer` 而把令牌原文留在日志里。
pub fn redact_log_secrets(text: &str) -> String {
    let step1 = bearer_re().replace_all(text, |caps: &regex::Captures| {
        let scheme = caps.get(1).map(|m| m.as_str()).unwrap_or_default();
        format!("{scheme} <已脱敏>")
    });
    let step2 = secret_key_re().replace_all(&step1, |caps: &regex::Captures| {
        let key = caps.get(1).map(|m| m.as_str()).unwrap_or_default();
        format!("{key}=<已脱敏>")
    });
    sk_re().replace_all(&step2, "sk-<已脱敏>").to_string()
}

/// 把 daemon 原生输出（stdout / stderr）落盘。`append` 线程安全、可跨任务共享。
pub struct DaemonLogSink {
    inner: Mutex<SinkInner>,
}

struct SinkInner {
    file: Option<File>,
    pending: String,
}

impl DaemonLogSink {
    fn silent() -> Self {
        Self {
            inner: Mutex::new(SinkInner {
                file: None,
                pending: String::new(),
            }),
        }
    }

    pub fn open(log_dir: &Path) -> Self {
        let file = match open_log_file(log_dir) {
            Some(file) => file,
            None => return Self::silent(),
        };
        let sink = Self {
            inner: Mutex::new(SinkInner {
                file: Some(file),
                pending: String::new(),
            }),
        };
        sink.write_raw(&format!("\n===== daemon spawn {} =====\n", iso8601_now()));
        sink
    }

    fn write_raw(&self, text: &str) {
        let mut inner = self.inner.lock().unwrap();
        if let Some(file) = inner.file.as_mut() {
            let _ = file.write_all(text.as_bytes());
        }
    }

    /// 追加原始输出（按换行聚合，整行脱敏后落盘）。
    pub fn append(&self, chunk: &str) {
        let mut guard = self.inner.lock().unwrap();
        let SinkInner { file, pending } = &mut *guard;
        let Some(file) = file.as_mut() else {
            return;
        };
        pending.push_str(chunk);
        let Some(last_break) = pending.rfind('\n') else {
            if pending.len() > MAX_PENDING_CHARS {
                let redacted = redact_log_secrets(pending);
                let _ = file.write_all(redacted.as_bytes());
                pending.clear();
            }
            return;
        };
        let complete: String = pending.drain(..=last_break).collect();
        let redacted = redact_log_secrets(&complete);
        let _ = file.write_all(redacted.as_bytes());
    }

    /// 写入分隔标记（先排空半行，避免插进上一行中间）。
    pub fn write_marker(&self, line: &str) {
        let mut guard = self.inner.lock().unwrap();
        let SinkInner { file, pending } = &mut *guard;
        let Some(file) = file.as_mut() else {
            return;
        };
        if !pending.is_empty() {
            let pending_text = std::mem::take(pending);
            let redacted = redact_log_secrets(&pending_text);
            let _ = file.write_all(redacted.as_bytes());
        }
        let text = format!("\n----- {} -----\n", redact_log_secrets(line));
        let _ = file.write_all(text.as_bytes());
    }

    pub fn close(&self) {
        let mut guard = self.inner.lock().unwrap();
        let SinkInner { file, pending } = &mut *guard;
        if let Some(file) = file.as_mut() {
            if !pending.is_empty() {
                let pending_text = std::mem::take(pending);
                let redacted = redact_log_secrets(&pending_text);
                let _ = file.write_all(redacted.as_bytes());
            }
            let _ = file.flush();
        }
        *file = None;
        pending.clear();
    }
}

fn open_log_file(log_dir: &Path) -> Option<File> {
    if fs::create_dir_all(log_dir).is_err() {
        return None;
    }
    let path = log_dir.join("daemon.log");
    if let Ok(metadata) = fs::metadata(&path) {
        if metadata.len() > MAX_LOG_BYTES {
            let prev = log_dir.join("daemon.prev.log");
            let _ = fs::remove_file(&prev);
            let _ = fs::rename(&path, &prev);
        }
    }
    OpenOptions::new().create(true).append(true).open(path).ok()
}

/// 读取 daemon.log 末尾若干行（脱敏后）。纯同步：文件上限 8 MB。
pub fn read_daemon_log_tail(log_dir: &Path, lines: usize) -> DaemonLogTail {
    let path: PathBuf = log_dir.join("daemon.log");
    let path_string = path.to_string_lossy().to_string();
    let wanted = lines.clamp(1, MAX_TAIL_LINES);
    if !path.exists() {
        return DaemonLogTail {
            path: path_string,
            text: String::new(),
            total_bytes: 0,
            skipped_bytes: 0,
            error: None,
        };
    }

    let mut total_bytes: u64 = 0;
    let mut skipped_bytes: u64 = 0;
    let body_result: std::io::Result<String> = (|| {
        let mut file = File::open(&path)?;
        let size = file.metadata()?.len();
        total_bytes = size;
        let start = size.saturating_sub(TAIL_WINDOW_BYTES);
        let offset = if start > 0 {
            // 窗口边界多半落在半行上：向前找到上一个换行，丢掉半行。
            let mut probe = [0u8; 1];
            let mut offset = start;
            while offset > 0 {
                file.seek(SeekFrom::Start(offset - 1))?;
                if file.read(&mut probe)? == 0 {
                    break;
                }
                if probe[0] == b'\n' {
                    break;
                }
                offset -= 1;
            }
            offset
        } else {
            0
        };
        skipped_bytes = offset;
        file.seek(SeekFrom::Start(offset))?;
        let mut buffer = Vec::with_capacity((size - offset) as usize);
        file.read_to_end(&mut buffer)?;
        Ok(String::from_utf8_lossy(&buffer).to_string())
    })();

    let body = match body_result {
        Ok(body) => body,
        Err(error) => {
            return DaemonLogTail {
                path: path_string,
                text: String::new(),
                total_bytes,
                skipped_bytes: 0,
                error: Some(error.to_string()),
            };
        }
    };

    let mut rows: Vec<&str> = body
        .split('\n')
        .map(|row| row.trim_end_matches('\r'))
        .collect();
    if rows.len() > 1 && rows.last() == Some(&"") {
        rows.pop();
    }
    let kept = if rows.len() > wanted {
        &rows[rows.len() - wanted..]
    } else {
        &rows[..]
    };
    DaemonLogTail {
        path: path_string,
        text: redact_log_secrets(&kept.join("\n")).trim().to_string(),
        total_bytes,
        skipped_bytes,
        error: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn redacts_common_secret_shapes() {
        let text = "Authorization: Bearer abcdefghijklmnop api_key=\"sk-1234567890abcdef\" password=hunter2 sk-abcdefghijklmn";
        let redacted = redact_log_secrets(text);
        assert!(!redacted.contains("abcdefghijklmnop"));
        assert!(!redacted.contains("hunter2"));
        assert!(!redacted.contains("sk-1234567890abcdef"));
        assert!(!redacted.contains("sk-abcdefghijklmn"));
        assert!(redacted.contains("<已脱敏>"));
    }

    #[test]
    fn tail_reads_last_lines_and_skips_window_prefix() {
        let dir = std::env::temp_dir().join(format!("haoyue-log-test-{}", std::process::id()));
        let _ = fs::create_dir_all(&dir);
        let path = dir.join("daemon.log");
        fs::write(&path, "line1\napi_key=secret-value\nline3\nline4\n").unwrap();
        let tail = read_daemon_log_tail(&dir, 2);
        assert_eq!(tail.text, "line3\nline4");
        assert_eq!(tail.skipped_bytes, 0);
        assert!(tail.total_bytes > 0);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn sink_flushes_pending_on_marker_and_close() {
        let dir = std::env::temp_dir().join(format!("haoyue-log-sink-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let sink = DaemonLogSink::open(&dir);
        sink.append("partial token=abc");
        sink.write_marker("daemon exit code=1 signal=none");
        sink.close();
        let content = fs::read_to_string(dir.join("daemon.log")).unwrap();
        assert!(content.contains("partial token=<已脱敏>"));
        assert!(content.contains("----- daemon exit code=1 signal=none -----"));
        let _ = fs::remove_dir_all(&dir);
    }
}
