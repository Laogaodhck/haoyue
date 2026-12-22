//! 命令层统一错误类型。
//!
//! Tauri 命令跨 IPC 边界只向渲染进程返回字符串错误（与 Electron preload 的
//! rejected Error message 对齐），但 Rust 内部用独立类型承接，避免在签名里
//! 散落裸 `String` 并便于后续按错误类别做映射/日志。序列化结果仍是纯字符串，
//! 因此前端现有 `error.message` 处理无需改动。

use std::fmt;

use serde::{Serialize, Serializer};

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandError {
    message: String,
}

impl fmt::Display for CommandError {
    fn fmt(&self, formatter: &mut fmt::Formatter<'_>) -> fmt::Result {
        formatter.write_str(&self.message)
    }
}

impl std::error::Error for CommandError {}

impl From<String> for CommandError {
    fn from(message: String) -> Self {
        Self { message }
    }
}

impl From<&str> for CommandError {
    fn from(message: &str) -> Self {
        Self {
            message: message.to_string(),
        }
    }
}

impl Serialize for CommandError {
    fn serialize<S>(&self, serializer: S) -> Result<S::Ok, S::Error>
    where
        S: Serializer,
    {
        serializer.serialize_str(&self.message)
    }
}

/// 命令层统一返回类型别名。
pub type CommandResult<T> = Result<T, CommandError>;
