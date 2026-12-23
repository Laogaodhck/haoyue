//! Haoyue（浩玥）桌面端 —— Rust / Tauri 2 原生壳。
//!
//! 结构对应 Electron 版 `src/main/index.ts`：
//! - 主窗口 / 托盘 / 全局快捷键 / 系统通知 / 电脑操作浮层
//! - 受管 Haoyue Runtime（daemon）的拉起、看护与优雅停止
//! - 与 `window.haoyue` 契约一致的 Tauri 命令层（见 `commands.rs`）
//!
//! 渲染层仍是既有的 Vue 3 应用（`out/renderer`），通过 `tauri-bridge.ts` 注入
//! `window.haoyue`，Electron 版与 Rust 版共享同一份前端代码。

#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod accel;
mod approval;
mod assets;
mod browser;
mod commands;
mod connection;
mod daemon;
mod envdetect;
mod events;
mod floating_ball;
mod log;
mod models;
mod notify;
mod ooxml;
mod overlay;
mod paths;
mod project;
mod screenshot;
mod selection;
mod shortcuts;
mod state;
mod supervisor;
mod tray;
mod updates;
mod util;
mod web_guard;

use std::sync::Arc;
use std::sync::atomic::Ordering;
use std::time::Duration;

use tauri::{
    AppHandle, Manager, RunEvent, Url, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};

use crate::daemon::DaemonClient;
use crate::state::AppState;

fn is_app_url(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => true,
        "http" | "https" => matches!(
            url.host_str(),
            Some("tauri.localhost") | Some("localhost") | Some("127.0.0.1")
        ),
        "about" | "data" | "blob" => true,
        _ => false,
    }
}

fn handle_main_close(app: &AppHandle) {
    let app_handle = app.clone();
    // 首次关闭询问「最小化到托盘 / 退出应用」，并在 userData 写入标记避免反复打扰（H26）。
    let flag_path = paths::user_data_dir().join("tray-close-explained");
    if !flag_path.exists() {
        let choice = rfd::MessageDialog::new()
            .set_level(rfd::MessageLevel::Info)
            .set_title("关闭窗口后要继续运行吗？")
            .set_description(
                "最小化到托盘会保留 Haoyue Runtime 与正在运行的任务，可从系统托盘重新打开窗口。",
            )
            .set_buttons(rfd::MessageButtons::OkCancelCustom(
                "最小化到托盘".into(),
                "退出应用".into(),
            ))
            .show();
        let quit = match &choice {
            rfd::MessageDialogResult::Custom(text) => text == "退出应用",
            _ => false,
        };
        if quit {
            state::shutdown_and_exit(app_handle);
            return;
        }
        if let Some(parent) = flag_path.parent() {
            let _ = std::fs::create_dir_all(parent);
        }
        let _ = std::fs::write(&flag_path, "1");
    }
    if let Some(window) = state::main_window(&app_handle) {
        let _ = window.hide();
    }
}

fn create_main_window(app: &AppHandle) -> tauri::Result<()> {
    let builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Haoyue（浩玥）")
        .inner_size(1280.0, 820.0)
        .min_inner_size(760.0, 620.0)
        // 无边框：与 Electron 版 titleBarStyle:'hidden' 一致，标题栏自绘窗口按钮，
        // 拖动与双击最大化由 data-tauri-drag-region（Tauri 注入的 drag.js）驱动。
        .decorations(false)
        .visible(false)
        .on_navigation(|url| {
            if is_app_url(url) {
                return true;
            }
            // 主窗口绝不允许被导航到外部页面：外链一律交给系统浏览器。
            if url.scheme() == "http" || url.scheme() == "https" {
                let _ = open::that(url.as_str());
            }
            false
        })
        .on_page_load(|window: WebviewWindow, payload| {
            if payload.event() == tauri::webview::PageLoadEvent::Finished {
                // 页面就绪：补发此前排队的主进程动作（托盘/快捷键触发的）。
                let handle = window.app_handle().clone();
                crate::state::flush_pending_actions(&handle);
            }
        });

    // 自动化运行时（WebDriver/CDP）把 WebView2 调试参数透传给主窗口，仅 debug 构建生效。
    #[cfg(windows)]
    let builder = match paths::automation_browser_args() {
        Some(args) => builder.additional_browser_args(&args),
        None => builder,
    };

    let window = builder.build()?;

    let start_hidden = app.state::<AppState>().start_hidden;
    let show_window = window.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(120)).await;
        if !start_hidden {
            let _ = show_window.show();
        }
    });

    let app_for_event = app.clone();
    window.on_window_event(move |event| match event {
        WindowEvent::CloseRequested { api, .. } => {
            let state = app_for_event.state::<AppState>();
            if state.is_quitting.load(Ordering::SeqCst) {
                return;
            }
            api.prevent_close();
            handle_main_close(&app_for_event);
        }
        // 用户回到主窗口（例如点击审批卡片处理）后收起审批弹窗，避免遗留置顶小窗。
        WindowEvent::Focused(true) => {
            crate::approval::dismiss(&app_for_event);
        }
        _ => {}
    });
    Ok(())
}

async fn startup_flow(app: AppHandle) {
    let state = app.state::<AppState>();
    let settings = state.connection.lock().unwrap().clone();
    if settings.mode == "lan" {
        // 远程模式：不拉起本机 Runtime，也不弹启动失败框；连不上由设置页与重连提示引导。
        if !settings.host.is_empty() {
            let _ = state.daemon.connect().await;
        }
        return;
    }
    if let Err(error) = supervisor::ensure_daemon_running(&app).await {
        eprintln!("Unable to start Haoyue Runtime: {error}");
        // E2E 冒烟（CI 无 Runtime 环境）跳过阻塞式模态框，避免卡住首屏验证。
        if !paths::is_e2e() {
            let _ = rfd::MessageDialog::new()
                .set_level(rfd::MessageLevel::Error)
                .set_title("Haoyue Runtime 启动失败")
                .set_description(error)
                .show();
        }
    }
}

fn main() {
    let app = tauri::Builder::default()
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| {
            state::show_main_window(app);
        }))
        .plugin(tauri_plugin_notification::init())
        .setup(|app| {
            let handle = app.handle().clone();
            commands::prepare_crash_dump_dir();

            let daemon = Arc::new(DaemonClient::new(handle.clone()));
            let state = AppState::new(daemon);
            // 连接偏好必须在任何 daemon 访问之前应用：它决定连接本机还是局域网。
            let settings = state.connection.lock().unwrap().clone();
            commands::apply_connection_settings(&state, settings);
            app.manage(state);

            create_main_window(&handle)?;
            floating_ball::create(&handle);
            tray::create_tray(&handle);
            shortcuts::init_shortcuts(&handle);
            updates::spawn_auto_check(handle.clone());

            let startup_handle = handle.clone();
            tauri::async_runtime::spawn(async move {
                startup_flow(startup_handle).await;
            });
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::app_info,
            commands::daemon_log_tail,
            commands::select_workspace,
            commands::select_skill_files,
            commands::select_model_directory,
            commands::select_gguf_file,
            commands::select_files,
            commands::read_file_base64,
            commands::read_media_base64,
            commands::show_item,
            commands::save_text_file,
            commands::close_app,
            commands::open_devtools,
            commands::notify,
            commands::set_theme,
            commands::open_path,
            commands::check_update,
            commands::updates_status,
            commands::updates_check,
            commands::updates_skip,
            commands::updates_set_channel,
            commands::updates_install,
            commands::accel_status,
            commands::accel_install,
            commands::accel_import,
            commands::accel_remove,
            commands::startup_get,
            commands::startup_set,
            commands::shortcuts_get,
            commands::shortcuts_set,
            commands::crash_dumps,
            commands::system_detect,
            commands::assets_list,
            commands::assets_thumbnail,
            commands::assets_trash,
            commands::assets_preview,
            commands::project_open_terminal,
            commands::project_git_overview,
            commands::project_git_history,
            commands::project_revert_file_diffs,
            commands::project_git_create_branch,
            commands::project_git_push,
            commands::project_git_worktrees,
            commands::project_security_scan,
            commands::web_check_url,
            commands::web_open_external,
            commands::browser_open,
            commands::browser_set_bounds,
            commands::browser_hide,
            commands::browser_close,
            commands::browser_back,
            commands::browser_forward,
            commands::browser_reload,
            commands::browser_stop,
            commands::daemon_connect,
            commands::daemon_request,
            commands::connection_get,
            commands::connection_set,
            commands::connection_test,
            commands::connection_reveal_token,
            commands::connection_local_token,
            commands::overlay_active,
            commands::approval_current,
            commands::approval_respond,
            commands::approval_open_main,
            commands::window_minimize,
            commands::window_toggle_maximize,
            commands::window_maximized,
            commands::window_close,
            commands::floating_ball_open_main,
            commands::e2e_show_approval,
            commands::e2e_runtime_probe,
        ])
        .build(tauri::generate_context!())
        .expect("Haoyue 桌面壳初始化失败");

    app.run(|app_handle, event| {
        if let RunEvent::Exit = event {
            // 兜底清理：无论从哪条路径退出，都关闭浮层并断开 daemon。
            overlay::destroy_overlay(app_handle);
            if let Some(state) = app_handle.try_state::<AppState>() {
                state.daemon.disconnect();
            }
        }
    });
}
