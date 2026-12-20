//! 连接偏好：本机 Runtime（命名管道 / unix socket）或局域网 Runtime（TCP + 挑战应答）。
//!
//! 持久化在 `userData/connection.json`，与 daemon 自身的 `~/.haoyue/config.json` 独立。

use std::fs;
use std::path::Path;

use crate::models::{
    ConnectionSettings, ConnectionSettingsView, ConnectionTestResult, ConnectionUpdate,
    DEFAULT_LAN_PORT,
};

/// 校验用户提交的连接参数；返回可直接展示的中文错误，合法时返回 None。
pub fn connection_settings_problem(value: &ConnectionSettings) -> Option<String> {
    if value.mode != "local" && value.mode != "lan" {
        return Some("连接方式无效".into());
    }
    if value.mode == "local" {
        return None;
    }
    if value.host.is_empty() {
        return Some("请填写局域网 Runtime 的地址".into());
    }
    if value.host.chars().count() > 253
        || value
            .host
            .chars()
            .any(|ch| ch.is_whitespace() || ch == '/' || ch == '\\')
    {
        return Some("地址格式无效".into());
    }
    if value.port < 1024 {
        return Some("端口需在 1024–65535 之间".into());
    }
    None
}

/// 读盘结果一律归一化：损坏 / 手改的文件退回默认值，不让桌面启动失败。
pub fn normalize_connection_settings(raw: serde_json::Value) -> ConnectionSettings {
    let serde_json::Value::Object(map) = raw else {
        return ConnectionSettings::default();
    };
    let port = map
        .get("port")
        .and_then(|value| value.as_u64())
        .filter(|port| (1024..=65535).contains(port))
        .map(|port| port as u16)
        .unwrap_or(DEFAULT_LAN_PORT);
    ConnectionSettings {
        mode: if map.get("mode").and_then(|v| v.as_str()) == Some("lan") {
            "lan".into()
        } else {
            "local".into()
        },
        host: map
            .get("host")
            .and_then(|v| v.as_str())
            .map(|host| host.trim().to_string())
            .unwrap_or_default(),
        port,
        token: map
            .get("token")
            .and_then(|v| v.as_str())
            .map(|token| token.trim().to_string())
            .filter(|token| !token.is_empty()),
    }
}

pub fn read_connection_settings(file: &Path) -> ConnectionSettings {
    match fs::read_to_string(file) {
        Ok(text) => match serde_json::from_str::<serde_json::Value>(&text) {
            Ok(value) => normalize_connection_settings(value),
            Err(_) => ConnectionSettings::default(),
        },
        Err(_) => ConnectionSettings::default(),
    }
}

pub fn write_connection_settings(
    file: &Path,
    settings: &ConnectionSettings,
) -> std::io::Result<()> {
    if let Some(parent) = file.parent() {
        fs::create_dir_all(parent)?;
    }
    let text = format!(
        "{}\n",
        serde_json::to_string_pretty(settings).unwrap_or_default()
    );
    fs::write(file, text)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // 已存在的文件不受 open 模式约束，显式收紧到 0600。
        let _ = fs::set_permissions(file, fs::Permissions::from_mode(0o600));
    }
    Ok(())
}

/// 合并 `connection:set` 的增量更新：token 缺省保留、null 清除、字符串替换。
pub fn merged_connection_update(
    current: &ConnectionSettings,
    update: &ConnectionUpdate,
) -> ConnectionSettings {
    let token = match &update.token {
        None => current.token.clone(),
        Some(None) => None,
        Some(Some(value)) => Some(value.clone()),
    };
    let port = if update.port == 0 {
        DEFAULT_LAN_PORT
    } else {
        update.port
    };
    ConnectionSettings {
        mode: update.mode.clone(),
        host: update.host.clone(),
        port,
        token,
    }
    .normalized()
}

pub fn settings_view(settings: &ConnectionSettings) -> ConnectionSettingsView {
    ConnectionSettingsView {
        mode: settings.mode.clone(),
        host: settings.host.clone(),
        port: settings.port,
        has_token: settings
            .token
            .as_ref()
            .map(|t| !t.is_empty())
            .unwrap_or(false),
    }
}

pub fn test_result_error(endpoint: String, error: impl Into<String>) -> ConnectionTestResult {
    ConnectionTestResult {
        ok: false,
        endpoint,
        error: Some(error.into()),
        protocol_version: None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_corrupt_and_clamps_port() {
        let settings = normalize_connection_settings(serde_json::json!({
            "mode": "lan", "host": " 192.168.1.8 ", "port": 80, "token": "  "
        }));
        assert_eq!(settings.mode, "lan");
        assert_eq!(settings.host, "192.168.1.8");
        assert_eq!(settings.port, DEFAULT_LAN_PORT);
        assert_eq!(settings.token, None);

        let fallback = normalize_connection_settings(serde_json::Value::Null);
        assert_eq!(fallback.mode, "local");
        assert_eq!(fallback.port, DEFAULT_LAN_PORT);
    }

    #[test]
    fn validates_lan_fields() {
        let mut settings = ConnectionSettings {
            mode: "lan".into(),
            host: String::new(),
            port: 47615,
            token: None,
        };
        assert_eq!(
            connection_settings_problem(&settings).as_deref(),
            Some("请填写局域网 Runtime 的地址")
        );
        settings.host = "a b".into();
        assert_eq!(
            connection_settings_problem(&settings).as_deref(),
            Some("地址格式无效")
        );
        settings.host = "192.168.1.2".into();
        settings.port = 80;
        assert_eq!(
            connection_settings_problem(&settings).as_deref(),
            Some("端口需在 1024–65535 之间")
        );
        settings.port = 47615;
        assert!(connection_settings_problem(&settings).is_none());
    }

    #[test]
    fn merge_update_keeps_clears_or_replaces_token() {
        let current = ConnectionSettings {
            mode: "lan".into(),
            host: "10.0.0.2".into(),
            port: 47615,
            token: Some("keep".into()),
        };
        let keep = merged_connection_update(
            &current,
            &ConnectionUpdate {
                mode: "lan".into(),
                host: "10.0.0.3".into(),
                port: 47615,
                token: None,
            },
        );
        assert_eq!(keep.token.as_deref(), Some("keep"));
        let clear = merged_connection_update(
            &current,
            &ConnectionUpdate {
                mode: "local".into(),
                host: String::new(),
                port: 0,
                token: Some(None),
            },
        );
        assert_eq!(clear.token, None);
        assert_eq!(clear.port, DEFAULT_LAN_PORT);
        let replace = merged_connection_update(
            &current,
            &ConnectionUpdate {
                mode: "lan".into(),
                host: "10.0.0.4".into(),
                port: 50000,
                token: Some(Some(" new ".into())),
            },
        );
        assert_eq!(replace.token.as_deref(), Some("new"));
        assert_eq!(replace.port, 50000);
    }
}
