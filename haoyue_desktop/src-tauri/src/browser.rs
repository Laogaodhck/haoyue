//! 内置浏览器的原生子 WebView（Tauri 壳专用，替代 Electron `<webview>` 与 iframe 降级）。
//!
//! 右侧「浏览」页签在 Tauri 下通过 `Window::add_child` 把一个独立 WebView2 子视图
//! 浮在主 WebView 上方，位置/尺寸由渲染进程按占位元素 `getBoundingClientRect()` 上报（物理像素）。
//! 访问边界与 `web_guard.rs`（Electron `web-guard.ts`）共用同一份白名单：
//! 地址栏提交前由 `web_check_url` 校验一次，页面内所有顶层导航再由 `on_navigation` 兜底拦截，
//! 命中白名单外站点时 emit `web:blocked`；`window.open` / `target=_blank` 经初始化脚本收敛为同视图导航。
//!
//! 子 WebView 的 label 为 `browser`，不在 `capabilities/default.json` 的窗口白名单内，
//! 且其文档来源为外部 http(s) 源、能力未声明 `remote.urls`，因此远端页面无法调用任何 Tauri 命令。

use serde::Serialize;
use tauri::webview::{PageLoadEvent, WebviewBuilder};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, PhysicalPosition, PhysicalSize,
    Position, Rect, Size, Url, WebviewUrl,
};
use url::Url as ParsedUrl;

use crate::models::WebBlockedNotice;
use crate::state::AppState;
use crate::web_guard::evaluate_url;

/// 子 WebView 的标签（同时是 `Manager::get_webview` 的查询键）。
pub const BROWSER_LABEL: &str = "browser";
/// 子 WebView 状态变化（加载中 / 当前地址 / 可前进后退 / 错误）→ 主窗口渲染进程。
pub const EVENT_BROWSER_STATE: &str = "browser:state";
/// 与 Electron 版同名的事件：命中白名单外站点。
pub const EVENT_WEB_BLOCKED: &str = "web:blocked";

/// 历史记录最多保留的条目数，防止长时间浏览无限增长。
const MAX_HISTORY_ENTRIES: usize = 200;

/// 注入到每个被浏览页面的保护脚本：把弹窗收敛为同视图导航，统一受 `on_navigation` 白名单管辖。
const BROWSER_INIT_SCRIPT: &str = r#"
(() => {
  if (window.__haoyueBrowserGuardInstalled) return;
  try { Object.defineProperty(window, '__haoyueBrowserGuardInstalled', { value: true }); } catch (_) {}
  const nativeOpen = window.open;
  window.open = function (url) {
    try {
      if (url) {
        const target = new URL(String(url), window.location.href);
        if (target.protocol === 'http:' || target.protocol === 'https:') {
          window.location.assign(target.href);
        }
      }
    } catch (_) {}
    return null;
  };
  window.__haoyueBrowserNativeOpen = nativeOpen;
  document.addEventListener('click', (event) => {
    try {
      const anchor = event.target && event.target.closest ? event.target.closest('a[href]') : null;
      if (!anchor) return;
      if (anchor.target && anchor.target !== '_self') {
        anchor.target = '_self';
      }
    } catch (_) {}
  }, true);
  document.addEventListener('auxclick', (event) => {
    if (event.button === 1 && event.target && event.target.closest) {
      const anchor = event.target.closest('a[href]');
      if (anchor) event.preventDefault();
    }
  }, true);
})();
"#;

/// 子 WebView 在主窗口客户区内的物理像素边界。
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct BrowserBounds {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

impl BrowserBounds {
    /// 宽或高不足 1px 视为不可见（面板折叠 / 页签隐藏）。
    pub fn is_visible(&self) -> bool {
        self.width >= 1.0 && self.height >= 1.0
    }

    /// 转为 Tauri 物理像素矩形（负坐标夹到 0，避免越出窗口客户区）。
    pub fn to_rect(self) -> Rect {
        Rect {
            position: Position::Physical(PhysicalPosition::new(
                self.x.max(0.0).round() as i32,
                self.y.max(0.0).round() as i32,
            )),
            size: Size::Physical(PhysicalSize::new(
                self.width.max(1.0).round() as u32,
                self.height.max(1.0).round() as u32,
            )),
        }
    }
}

/// Rust 侧浏览状态（历史栈 + 最近上报的边界）。
#[derive(Debug, Clone, Default)]
pub struct BrowserState {
    pub history: Vec<String>,
    /// 当前历史条目下标；`history` 为空时无意义。
    pub cursor: usize,
    pub loading: bool,
    pub error: Option<String>,
    pub bounds: Option<BrowserBounds>,
}

/// 推送给渲染进程的状态快照（camelCase，对齐 `NativeBrowserState` TS 类型）。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BrowserUiState {
    pub url: String,
    pub loading: bool,
    pub can_back: bool,
    pub can_forward: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

/// 一次顶层导航相对现有历史栈的语义。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum HistoryMove {
    /// 新页面：截断前进栈后追加。
    Push,
    /// 命中上一条历史：后退。
    Back,
    /// 命中原前进栈的下一条：前进。
    Forward,
    /// 与当前条目相同（刷新 / 重定向回来）：不变。
    Same,
}

/// 判断一次导航应如何更新历史栈（纯函数）。
pub fn classify_navigation(history: &[String], cursor: usize, url: &str) -> HistoryMove {
    if history.is_empty() {
        return HistoryMove::Push;
    }
    let current = cursor.min(history.len() - 1);
    if history[current] == url {
        return HistoryMove::Same;
    }
    if current > 0 && history[current - 1] == url {
        return HistoryMove::Back;
    }
    if current + 1 < history.len() && history[current + 1] == url {
        return HistoryMove::Forward;
    }
    HistoryMove::Push
}

/// 把一次已放行的导航写入历史栈（纯函数，便于单测）。
pub fn apply_navigation(state: &mut BrowserState, url: &str) {
    match classify_navigation(&state.history, state.cursor, url) {
        HistoryMove::Same => {}
        HistoryMove::Back => {
            state.cursor = state.cursor.saturating_sub(1);
        }
        HistoryMove::Forward => {
            state.cursor = (state.cursor + 1).min(state.history.len().saturating_sub(1));
        }
        HistoryMove::Push => {
            let keep = if state.history.is_empty() {
                0
            } else {
                (state.cursor + 1).min(state.history.len())
            };
            state.history.truncate(keep);
            state.history.push(url.to_string());
            if state.history.len() > MAX_HISTORY_ENTRIES {
                let overflow = state.history.len() - MAX_HISTORY_ENTRIES;
                state.history.drain(0..overflow);
            }
            state.cursor = state.history.len() - 1;
        }
    }
}

/// 生成推送给前端的只读快照（纯函数）。
pub fn snapshot(state: &BrowserState) -> BrowserUiState {
    let url = if state.history.is_empty() {
        String::new()
    } else {
        let index = state.cursor.min(state.history.len() - 1);
        state.history[index].clone()
    };
    let can_back = !state.history.is_empty() && state.cursor > 0;
    let can_forward = !state.history.is_empty() && state.cursor + 1 < state.history.len();
    BrowserUiState {
        url,
        loading: state.loading,
        can_back,
        can_forward,
        error: state.error.clone(),
    }
}

fn emit_state(app: &AppHandle) {
    let state = app.state::<AppState>();
    let snapshot = {
        let guard = state.browser.lock().unwrap();
        snapshot(&guard)
    };
    let _ = app.emit(EVENT_BROWSER_STATE, snapshot);
}

fn emit_blocked(app: &AppHandle, url: &str, reason: &str) {
    let notice = WebBlockedNotice {
        url: url.to_string(),
        reason: Some(reason.to_string()),
    };
    let _ = app.emit(EVENT_WEB_BLOCKED, notice);
}

fn current_rules(app: &AppHandle) -> Vec<crate::web_guard::WebRule> {
    let rules = {
        let state = app.state::<AppState>();
        let cached = state.web_rules.lock().unwrap().clone();
        cached
    };
    rules
}

fn set_error(app: &AppHandle, url: &str, reason: String) {
    {
        let state = app.state::<AppState>();
        let mut guard = state.browser.lock().unwrap();
        guard.loading = false;
        guard.error = Some(reason.clone());
    }
    emit_blocked(app, url, &reason);
    emit_state(app);
}

/// `on_navigation`：子 WebView 每一次顶层导航（地址栏、页内链接、脚本跳转、历史前进后退）都先过白名单。
fn handle_navigation(app: &AppHandle, target: &Url) -> bool {
    let url = target.as_str();
    if target.scheme() != "http" && target.scheme() != "https" {
        let reason = format!("仅允许 http/https 访问（收到 {}）。", target.scheme());
        {
            let state = app.state::<AppState>();
            let mut guard = state.browser.lock().unwrap();
            guard.loading = false;
            guard.error = Some(reason.clone());
        }
        emit_blocked(app, url, &reason);
        emit_state(app);
        return false;
    }
    let rules = current_rules(app);
    let verdict = evaluate_url(url, &rules);
    if !verdict.allowed {
        let reason = verdict
            .reason
            .unwrap_or_else(|| "该地址不在允许列表中".into());
        set_error(app, url, reason);
        return false;
    }
    {
        let state = app.state::<AppState>();
        let mut guard = state.browser.lock().unwrap();
        guard.loading = true;
        guard.error = None;
        apply_navigation(&mut guard, url);
    }
    emit_state(app);
    true
}

fn parse_browser_url(raw: &str) -> Result<Url, String> {
    let parsed = ParsedUrl::parse(raw.trim()).map_err(|error| format!("URL 无法解析：{error}"))?;
    if parsed.scheme() != "http" && parsed.scheme() != "https" {
        return Err(format!(
            "仅支持 http/https 网址（收到 {}）",
            parsed.scheme()
        ));
    }
    Ok(parsed)
}

/// 在子 WebView 中打开白名单内的地址；首次调用时创建子 WebView。
pub fn open(app: &AppHandle, raw_url: &str) -> Result<(), String> {
    let target = parse_browser_url(raw_url)?;
    let rules = current_rules(app);
    let verdict = evaluate_url(target.as_str(), &rules);
    if !verdict.allowed {
        let reason = verdict
            .reason
            .unwrap_or_else(|| "该地址不在允许列表中".into());
        set_error(app, target.as_str(), reason.clone());
        return Err(reason);
    }
    if let Some(webview) = app.get_webview(BROWSER_LABEL) {
        webview
            .navigate(target)
            .map_err(|error| format!("导航失败：{error}"))?;
        return Ok(());
    }
    create_child_webview(app, target)
}

fn create_child_webview(app: &AppHandle, url: Url) -> Result<(), String> {
    let Some(window) = app.get_window("main") else {
        return Err("主窗口不存在，无法创建内置浏览器视图".into());
    };
    let bounds = {
        let state = app.state::<AppState>();
        let guard = state.browser.lock().unwrap();
        guard.bounds
    };
    let (position, size) = match bounds {
        Some(bounds) if bounds.is_visible() => {
            let rect = bounds.to_rect();
            (rect.position, rect.size)
        }
        // 渲染进程尚未上报边界：先以 1×1 创建并隐藏，等 `browser_set_bounds` 到达后再定位显示。
        _ => (
            Position::Logical(LogicalPosition::new(0.0, 0.0)),
            Size::Logical(LogicalSize::new(1.0, 1.0)),
        ),
    };

    let nav_app = app.clone();
    let load_app = app.clone();
    let builder = WebviewBuilder::new(BROWSER_LABEL, WebviewUrl::External(url))
        .initialization_script(BROWSER_INIT_SCRIPT)
        .on_navigation(move |target| handle_navigation(&nav_app, target))
        .on_page_load(move |_webview, payload| {
            let finished = payload.event() == PageLoadEvent::Finished;
            let url = payload.url().as_str().to_string();
            {
                let state = load_app.state::<AppState>();
                let mut guard = state.browser.lock().unwrap();
                guard.loading = !finished;
                if finished {
                    guard.error = None;
                    // 页内跳转（hash / history API）不一定触发 on_navigation，这里按完成事件补记历史。
                    apply_navigation(&mut guard, &url);
                }
            }
            emit_state(&load_app);
        });
    let webview = window
        .add_child(builder, position, size)
        .map_err(|error| format!("创建内置浏览器视图失败：{error}"))?;
    if !bounds.map(|value| value.is_visible()).unwrap_or(false) {
        let _ = webview.hide();
    }
    Ok(())
}

/// 渲染进程上报占位元素的物理像素位置与尺寸；宽高不足 1px 时隐藏子 WebView。
pub fn set_bounds(app: &AppHandle, x: f64, y: f64, width: f64, height: f64) {
    let bounds = BrowserBounds {
        x: if x.is_finite() { x } else { 0.0 },
        y: if y.is_finite() { y } else { 0.0 },
        width: if width.is_finite() { width } else { 0.0 },
        height: if height.is_finite() { height } else { 0.0 },
    };
    {
        let state = app.state::<AppState>();
        state.browser.lock().unwrap().bounds = Some(bounds);
    }
    let Some(webview) = app.get_webview(BROWSER_LABEL) else {
        return;
    };
    if !bounds.is_visible() {
        let _ = webview.hide();
        return;
    }
    let _ = webview.set_bounds(bounds.to_rect());
    let _ = webview.show();
}

/// 隐藏子 WebView（页签切走 / 面板关闭但组件仍挂载时，避免浮在其他面板上方）。
pub fn hide(app: &AppHandle) {
    if let Some(webview) = app.get_webview(BROWSER_LABEL) {
        let _ = webview.hide();
    }
}

/// 销毁子 WebView 并清空历史（组件卸载时调用）。
pub fn close(app: &AppHandle) {
    if let Some(webview) = app.get_webview(BROWSER_LABEL) {
        let _ = webview.close();
    }
    {
        let state = app.state::<AppState>();
        let mut guard = state.browser.lock().unwrap();
        guard.history.clear();
        guard.cursor = 0;
        guard.loading = false;
        guard.error = None;
    }
    emit_state(app);
}

fn eval_in_browser(app: &AppHandle, script: &str) {
    if let Some(webview) = app.get_webview(BROWSER_LABEL) {
        let _ = webview.eval(script.to_string());
    }
}

pub fn go_back(app: &AppHandle) {
    eval_in_browser(app, "history.back()");
}

pub fn go_forward(app: &AppHandle) {
    eval_in_browser(app, "history.forward()");
}

pub fn reload(app: &AppHandle) {
    if let Some(webview) = app.get_webview(BROWSER_LABEL) {
        let _ = webview.reload();
    }
}

pub fn stop(app: &AppHandle) {
    eval_in_browser(app, "window.stop()");
}

#[cfg(test)]
mod tests {
    use super::*;

    fn history(urls: &[&str], cursor: usize) -> BrowserState {
        BrowserState {
            history: urls.iter().map(|url| url.to_string()).collect(),
            cursor,
            loading: false,
            error: None,
            bounds: None,
        }
    }

    #[test]
    fn push_truncates_forward_entries() {
        let mut state = history(
            &["https://a.test/", "https://b.test/", "https://c.test/"],
            0,
        );
        assert_eq!(
            classify_navigation(&state.history, state.cursor, "https://d.test/"),
            HistoryMove::Push
        );
        apply_navigation(&mut state, "https://d.test/");
        assert_eq!(state.history, vec!["https://a.test/", "https://d.test/"]);
        assert_eq!(state.cursor, 1);
        let snap = snapshot(&state);
        assert!(snap.can_back);
        assert!(!snap.can_forward);
        assert_eq!(snap.url, "https://d.test/");
    }

    #[test]
    fn back_forward_and_reload_classification() {
        let urls = ["https://a.test/", "https://b.test/", "https://c.test/"];
        assert_eq!(
            classify_navigation(&state_urls(&urls), 2, "https://c.test/"),
            HistoryMove::Same
        );
        assert_eq!(
            classify_navigation(&state_urls(&urls), 2, "https://b.test/"),
            HistoryMove::Back
        );
        assert_eq!(
            classify_navigation(&state_urls(&urls), 0, "https://b.test/"),
            HistoryMove::Forward
        );
        assert_eq!(
            classify_navigation(&state_urls(&urls), 1, "https://a.test/"),
            HistoryMove::Back
        );
        assert_eq!(
            classify_navigation(&state_urls(&urls), 1, "https://c.test/"),
            HistoryMove::Forward
        );
        assert_eq!(
            classify_navigation(&state_urls(&urls), 1, "https://z.test/"),
            HistoryMove::Push
        );
        assert_eq!(
            classify_navigation(&[], 0, "https://a.test/"),
            HistoryMove::Push
        );

        let mut state = history(&urls, 2);
        apply_navigation(&mut state, "https://b.test/");
        assert_eq!(state.cursor, 1);
        let snap = snapshot(&state);
        assert!(snap.can_back && snap.can_forward);
        assert_eq!(snap.url, "https://b.test/");

        apply_navigation(&mut state, "https://c.test/");
        assert_eq!(state.cursor, 2);
        assert!(snapshot(&state).can_back);
        assert!(!snapshot(&state).can_forward);
    }

    fn state_urls(urls: &[&str]) -> Vec<String> {
        urls.iter().map(|url| url.to_string()).collect()
    }

    #[test]
    fn history_is_capped_and_snapshot_handles_empty_state() {
        let empty = BrowserState::default();
        let snap = snapshot(&empty);
        assert_eq!(snap.url, "");
        assert!(!snap.can_back && !snap.can_forward && !snap.loading);

        let mut state = BrowserState::default();
        for index in 0..(MAX_HISTORY_ENTRIES + 5) {
            apply_navigation(&mut state, &format!("https://site{index}.test/"));
        }
        assert_eq!(state.history.len(), MAX_HISTORY_ENTRIES);
        assert_eq!(state.cursor, MAX_HISTORY_ENTRIES - 1);
        assert_eq!(
            state.history.first().map(String::as_str),
            Some("https://site5.test/"),
            "最旧的条目被淘汰"
        );
        assert_eq!(
            state.history.last().map(String::as_str),
            Some("https://site204.test/")
        );
    }

    #[test]
    fn bounds_visibility_and_rect_conversion() {
        let hidden = BrowserBounds {
            x: -20.0,
            y: 10.0,
            width: 0.4,
            height: 300.0,
        };
        assert!(!hidden.is_visible());
        let visible = BrowserBounds {
            x: -20.0,
            y: 12.6,
            width: 640.4,
            height: 480.6,
        };
        assert!(visible.is_visible());
        let rect = visible.to_rect();
        match (rect.position, rect.size) {
            (Position::Physical(position), Size::Physical(size)) => {
                assert_eq!((position.x, position.y), (0, 13));
                assert_eq!((size.width, size.height), (640, 481));
            }
            _ => panic!("应转换为物理像素矩形"),
        }
    }

    #[test]
    fn browser_url_requires_http_or_https() {
        assert!(parse_browser_url("https://example.com/a").is_ok());
        assert!(parse_browser_url("http://localhost:5173/").is_ok());
        let error = parse_browser_url("file:///C:/Windows/win.ini").unwrap_err();
        assert!(error.contains("仅支持 http/https"));
        let error = parse_browser_url("javascript:alert(1)").unwrap_err();
        assert!(error.contains("仅支持 http/https"));
        assert!(parse_browser_url("not a url").is_err());
    }

    #[test]
    fn init_script_rewrites_popups_to_same_view() {
        assert!(BROWSER_INIT_SCRIPT.contains("window.open = function"));
        assert!(BROWSER_INIT_SCRIPT.contains("window.location.assign"));
        assert!(BROWSER_INIT_SCRIPT.contains("anchor.target = '_self'"));
        // 脚本本身必须是合法 JS 片段（至少括号配平，防止模板被误改）。
        let opens = BROWSER_INIT_SCRIPT.matches('(').count();
        let closes = BROWSER_INIT_SCRIPT.matches(')').count();
        assert_eq!(opens, closes, "初始化脚本括号必须配平");
        let braces_open = BROWSER_INIT_SCRIPT.matches('{').count();
        let braces_close = BROWSER_INIT_SCRIPT.matches('}').count();
        assert_eq!(braces_open, braces_close, "初始化脚本花括号必须配平");
    }
}
