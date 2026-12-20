//! 可视化浏览器访问边界（与 `src/main/web-guard.ts` / C# `WebSiteAllowlist.cs` 对齐）。
//!
//! localhost / 127.x / ::1 始终放行；规则形如 `scheme://host[:port]`，
//! host 支持前导 `*.` 通配（根域需单独添加）；仅 http/https 参与匹配。
//! 白名单为空时只允许本地主机。

use std::sync::OnceLock;

use regex::Regex;
use serde::Serialize;
use url::Url;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct WebRule {
    pub scheme: String,
    pub host: String,
    pub port: Option<String>,
}

#[derive(Debug, Clone)]
pub struct UrlVerdict {
    pub allowed: bool,
    pub reason: Option<String>,
}

fn has_scheme() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^[a-z][a-z0-9+.-]*://").unwrap())
}

fn host_port() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"(?i)^[a-z0-9.-]+:\d+(?:[/?#]|$)").unwrap())
}

fn digits_only() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"^\d+$").unwrap())
}

/// 补齐 scheme：host:port 视为本地 http 服务，裸主机名默认 https。
pub fn with_scheme(input: &str) -> String {
    let trimmed = input.trim();
    if has_scheme().is_match(trimmed) {
        return trimmed.to_string();
    }
    if host_port().is_match(trimmed) {
        return format!("http://{trimmed}");
    }
    format!("https://{trimmed}")
}

/// 本地主机判定：localhost / ::1 / 127.x.x.x（剥离 IPv6 方括号后再比）。
pub fn is_local_host(host: &str) -> bool {
    let normalized = host
        .trim_matches(|ch| ch == '[' || ch == ']')
        .to_lowercase();
    normalized == "localhost" || normalized == "::1" || normalized.starts_with("127.")
}

/// 解析单条规则；形态不合法一律返回 None。
pub fn parse_rule(entry: &str) -> Option<WebRule> {
    let trimmed = entry.trim();
    let scheme_end = trimmed.find("://")?;
    if scheme_end == 0 {
        return None;
    }
    let scheme = trimmed[..scheme_end].to_lowercase();
    if scheme != "http" && scheme != "https" {
        return None;
    }
    let mut host_part = &trimmed[scheme_end + 3..];
    if let Some(slash) = host_part.find('/') {
        host_part = &host_part[..slash];
    }
    if host_part.is_empty() {
        return None;
    }
    let mut host_part = host_part.to_string();
    let mut port: Option<String> = None;
    if host_part.starts_with('[') {
        if let Some(close) = host_part.find(']') {
            if host_part[close + 1..].starts_with(':') {
                port = Some(host_part[close + 2..].to_string());
                host_part.truncate(close + 1);
            }
        }
    } else if host_part.matches(':').count() == 1 {
        let colon = host_part.find(':').unwrap();
        let port_part = host_part[colon + 1..].to_string();
        host_part.truncate(colon);
        if port_part.is_empty()
            || !digits_only().is_match(&port_part)
            || port_part.parse::<u32>().map(|n| n > 65535).unwrap_or(true)
        {
            return None;
        }
        port = Some(port_part);
    }

    let host = host_part.to_lowercase();
    if host.is_empty() || (host.contains('*') && !host.starts_with("*.")) || host == "*" {
        return None;
    }
    Some(WebRule { scheme, host, port })
}

fn rejected(reason: impl Into<String>) -> UrlVerdict {
    UrlVerdict {
        allowed: false,
        reason: Some(reason.into()),
    }
}

/// 单条 URL 的白名单裁决；rules 为空时只放行本地主机。
pub fn evaluate_url(raw_url: &str, rules: &[WebRule]) -> UrlVerdict {
    let Ok(uri) = Url::parse(raw_url) else {
        return rejected(format!("URL 无法解析：{raw_url}"));
    };
    let scheme = match uri.scheme() {
        "https" => "https",
        "http" => "http",
        other => {
            return rejected(format!("仅允许 http/https 访问（收到 {other}）。"));
        }
    };
    let hostname = uri.host_str().unwrap_or("");
    if is_local_host(hostname) {
        return UrlVerdict {
            allowed: true,
            reason: None,
        };
    }
    let origin = uri.origin().ascii_serialization();
    if rules.is_empty() {
        return rejected(format!(
            "内置浏览器默认只允许本地主机：{origin} 需要先在「设置 → 允许的网站」中加入白名单。"
        ));
    }

    let host = hostname.to_lowercase();
    let port = if uri.port().is_some() {
        uri.port().map(|value| value.to_string())
    } else {
        None
    };
    for rule in rules {
        if rule.scheme != scheme {
            continue;
        }
        if rule.port.is_some() && rule.port != port {
            continue;
        }
        if let Some(suffix) = rule.host.strip_prefix("*.") {
            // 只放行子域，根域需单独添加。
            if host.ends_with(&format!(".{suffix}")) {
                return UrlVerdict {
                    allowed: true,
                    reason: None,
                };
            }
        } else if rule.host == host {
            return UrlVerdict {
                allowed: true,
                reason: None,
            };
        }
    }

    rejected(format!(
        "外部网站访问受白名单限制：{origin} 不在允许列表中。可在「设置 → 允许的网站」添加该站点后重试。"
    ))
}

/// 解析 `web.allowedGet` 返回的 JSON 负载。
pub fn parse_allowed_sites(data: &str) -> Vec<WebRule> {
    let Ok(serde_json::Value::Object(map)) = serde_json::from_str::<serde_json::Value>(data) else {
        return Vec::new();
    };
    let Some(serde_json::Value::Array(items)) = map.get("allowedSites") else {
        return Vec::new();
    };
    items
        .iter()
        .filter_map(|item| item.as_str().and_then(parse_rule))
        .collect()
}

/// 地址栏提交前的校验：补 scheme → 校验协议 → 对照白名单，回填规范化地址。
pub async fn check_browser_url(
    app: &tauri::AppHandle,
    raw: &str,
) -> crate::models::WebNavigationCheck {
    use crate::models::WebNavigationCheck;
    use tauri::Manager;

    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return WebNavigationCheck {
            ok: false,
            url: None,
            reason: Some("请输入网址".into()),
        };
    }
    let Ok(uri) = Url::parse(&with_scheme(trimmed)) else {
        return WebNavigationCheck {
            ok: false,
            url: None,
            reason: Some(format!("无法识别的网址：{raw}")),
        };
    };
    if uri.scheme() != "http" && uri.scheme() != "https" {
        return WebNavigationCheck {
            ok: false,
            url: None,
            reason: Some(format!("仅支持 http/https 网址（收到 {}）", uri.scheme())),
        };
    }

    // 白名单从 daemon 现读；读取失败（daemon 尚未就绪）按空列表处理：只放行本地主机。
    let state = app.state::<crate::state::AppState>();
    let daemon = state.daemon.clone();
    let mut rules: Vec<WebRule> = Vec::new();
    if let Ok(response) = daemon
        .request("web.allowedGet", serde_json::json!({}), Some(5_000))
        .await
    {
        rules = parse_allowed_sites(&response.data);
    }
    *state.web_rules.lock().unwrap() = rules.clone();

    let href = uri.as_str().to_string();
    let verdict = evaluate_url(&href, &rules);
    if verdict.allowed {
        WebNavigationCheck {
            ok: true,
            url: Some(href),
            reason: None,
        }
    } else {
        WebNavigationCheck {
            ok: false,
            url: None,
            reason: verdict.reason,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn with_scheme_handles_host_port_and_bare_host() {
        assert_eq!(with_scheme("example.com"), "https://example.com");
        assert_eq!(with_scheme("localhost:5173"), "http://localhost:5173");
        assert_eq!(with_scheme("127.0.0.1:8080/x"), "http://127.0.0.1:8080/x");
        assert_eq!(with_scheme("http://a.com"), "http://a.com");
        assert_eq!(with_scheme("  https://a.com  "), "https://a.com");
    }

    #[test]
    fn parse_rule_matches_contract_examples() {
        assert_eq!(
            parse_rule("https://Example.com/path"),
            Some(WebRule {
                scheme: "https".into(),
                host: "example.com".into(),
                port: None
            })
        );
        assert_eq!(
            parse_rule("http://localhost:3000"),
            Some(WebRule {
                scheme: "http".into(),
                host: "localhost".into(),
                port: Some("3000".into())
            })
        );
        assert_eq!(
            parse_rule("https://*.example.com"),
            Some(WebRule {
                scheme: "https".into(),
                host: "*.example.com".into(),
                port: None
            })
        );
        assert!(parse_rule("example.com").is_none(), "裸域名必须拒绝");
        assert!(parse_rule("ftp://example.com").is_none());
        assert!(parse_rule("https://example.com:70000").is_none());
        assert!(parse_rule("https://exa*mple.com").is_none());
        assert!(parse_rule("https://*").is_none());
        assert!(parse_rule("https://[::1]:8080").is_some());
    }

    #[test]
    fn evaluate_url_allows_local_and_blocked_by_default() {
        let verdict = evaluate_url("http://localhost:5173/", &[]);
        assert!(verdict.allowed);
        assert!(evaluate_url("http://127.0.0.1:8080/", &[]).allowed);
        assert!(evaluate_url("http://[::1]:3000/", &[]).allowed);
        let blocked = evaluate_url("https://example.com/", &[]);
        assert!(!blocked.allowed);
        assert!(blocked.reason.unwrap().contains("默认只允许本地主机"));
        let bad_scheme = evaluate_url("ftp://example.com/", &[]);
        assert!(bad_scheme.reason.unwrap().contains("仅允许 http/https"));
    }

    #[test]
    fn evaluate_url_respects_rules_wildcards_and_ports() {
        let rules: Vec<WebRule> = [
            "https://example.com",
            "https://*.docs.example.com",
            "http://localhost:3000",
            "http://192.168.1.10:8080",
        ]
        .iter()
        .map(|entry| parse_rule(entry).unwrap())
        .collect();
        assert!(evaluate_url("https://example.com/a", &rules).allowed);
        assert!(
            !evaluate_url("http://example.com/", &rules).allowed,
            "scheme 必须匹配"
        );
        assert!(evaluate_url("https://api.docs.example.com/", &rules).allowed);
        assert!(
            !evaluate_url("https://docs.example.com/", &rules).allowed,
            "通配不含根域"
        );
        assert!(evaluate_url("http://192.168.1.10:8080/x", &rules).allowed);
        assert!(!evaluate_url("http://192.168.1.10:9090/x", &rules).allowed);
        assert!(!evaluate_url("https://192.168.1.10:8080/x", &rules).allowed);
    }
}
