//! 产物中心（Asset Hub）：扫描工作区 `.haoyue/outputs`，提供缩略图、文档预览、回收站清理与目录监听。

use std::collections::{HashMap, HashSet};
use std::fs;
use std::path::{Path, PathBuf};

use base64::Engine as _;
use notify::{RecursiveMode, Watcher};
use serde_json::json;
use tauri::{AppHandle, Emitter, Manager};

use crate::models::{
    AssetItem, AssetTrashFailure, AssetTrashResult, DocumentPreviewResult, MediaPayload,
};
use crate::ooxml::preview_office_buffer;
use crate::state::AppState;
use crate::util::{extension_lower, file_name_string, iso8601_from_millis};

const MAX_SCAN_DEPTH: usize = 4;
const MAX_ASSETS: usize = 3000;
const MAX_OFFICE_PREVIEW_BYTES: u64 = 60 * 1024 * 1024;
const MAX_TEXT_PREVIEW_BYTES: u64 = 1024 * 1024;
const MAX_TEXT_PREVIEW_CHARS: usize = 200_000;
const MAX_THUMBNAIL_SOURCE_BYTES: u64 = 40 * 1024 * 1024;
const THUMBNAIL_EXTENSIONS: &[&str] = &[".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp"];

const TEXT_EXTENSIONS: &[&str] = &[
    ".txt",
    ".md",
    ".markdown",
    ".json",
    ".jsonl",
    ".csv",
    ".tsv",
    ".log",
    ".xml",
    ".yaml",
    ".yml",
    ".ini",
    ".toml",
    ".html",
    ".htm",
    ".py",
    ".cs",
    ".ts",
    ".js",
    ".sql",
    ".css",
];

/// 与 `shared/ipc.ts` 的 AssetKind 一致。
pub fn asset_kind_for(extension: &str) -> &'static str {
    match extension.to_lowercase().as_str() {
        ".png" | ".jpg" | ".jpeg" | ".webp" | ".gif" | ".bmp" => "image",
        ".mp4" | ".webm" | ".mov" | ".m4v" | ".mkv" => "video",
        ".docx" | ".doc" | ".pdf" | ".md" | ".txt" | ".rtf" => "document",
        ".xlsx" | ".xls" | ".csv" => "sheet",
        ".pptx" | ".ppt" => "slides",
        ".mp3" | ".wav" | ".ogg" | ".m4a" | ".flac" | ".opus" => "audio",
        _ => "other",
    }
}

fn collect_files(dir: &Path, depth: usize, found: &mut Vec<PathBuf>) {
    if depth > MAX_SCAN_DEPTH || found.len() >= MAX_ASSETS {
        return;
    }
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        if found.len() >= MAX_ASSETS {
            return;
        }
        // DirEntry::file_type 不跟随符号链接：链接文件/目录直接跳过，避免越界扫描与循环。
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let full = entry.path();
        if file_type.is_dir() {
            collect_files(&full, depth + 1, found);
        } else if file_type.is_file() {
            found.push(full);
        }
    }
}

/// 扫描给定根目录（工作区/用户目录）下的 `.haoyue/outputs`，返回按修改时间倒序的资产列表。
pub fn list_workspace_assets(roots: &[String]) -> Vec<AssetItem> {
    let mut items: Vec<AssetItem> = Vec::new();
    let mut seen: HashSet<PathBuf> = HashSet::new();
    for root in roots {
        let root = root.trim();
        if root.is_empty() {
            continue;
        }
        let root_path = PathBuf::from(root);
        let outputs_dir = root_path.join(".haoyue").join("outputs");
        let mut files: Vec<PathBuf> = Vec::new();
        collect_files(&outputs_dir, 0, &mut files);
        let workspace_name = {
            let name = file_name_string(&root_path);
            if name.is_empty() {
                root.to_string()
            } else {
                name
            }
        };
        for file in files {
            if !seen.insert(file.clone()) {
                continue;
            }
            let Ok(metadata) = fs::metadata(&file) else {
                continue;
            };
            if !metadata.is_file() {
                continue;
            }
            let extension = extension_lower(&file);
            let modified_at = metadata
                .modified()
                .map(crate::util::system_time_to_iso8601)
                .unwrap_or_else(|_| iso8601_from_millis(0));
            let relative_path = file
                .strip_prefix(&outputs_dir)
                .map(|rest| rest.to_string_lossy().to_string())
                .unwrap_or_default();
            let relative_path = relative_path.trim_start_matches(['\\', '/']).to_string();
            items.push(AssetItem {
                path: file.to_string_lossy().to_string(),
                workspace: root.to_string(),
                workspace_name: workspace_name.clone(),
                name: file_name_string(&file),
                kind: asset_kind_for(&extension).to_string(),
                extension,
                size_bytes: metadata.len(),
                modified_at,
                relative_path,
            });
        }
    }
    items.sort_by(|left, right| right.modified_at.cmp(&left.modified_at));
    items
}

/// 把指定文件移入系统回收站；不存在的文件记为失败但不中断批量操作。
pub fn trash_assets(paths: &[String]) -> AssetTrashResult {
    let mut trashed = Vec::new();
    let mut failed = Vec::new();
    for path in paths {
        match trash::delete(path) {
            Ok(()) => trashed.push(path.clone()),
            Err(error) => failed.push(AssetTrashFailure {
                path: path.clone(),
                error: error.to_string(),
            }),
        }
    }
    AssetTrashResult { trashed, failed }
}

/// 读取图片并生成 320px 缩略图（PNG data URL）；不支持的扩展名或读取失败返回 None。
pub fn thumbnail_data_url(path: &str) -> Option<String> {
    let path_ref = Path::new(path);
    let extension = extension_lower(path_ref);
    if !THUMBNAIL_EXTENSIONS.contains(&extension.as_str()) {
        return None;
    }
    let metadata = fs::metadata(path_ref).ok()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > MAX_THUMBNAIL_SOURCE_BYTES {
        return None;
    }
    let image = image::open(path_ref).ok()?;
    let (width, height) = (image.width(), image.height());
    let resized = if width > 320 || height > 320 {
        let scale = 320.0 / (width.max(height) as f64);
        let target_w = ((width as f64 * scale).round() as u32).max(1);
        let target_h = ((height as f64 * scale).round() as u32).max(1);
        image::imageops::resize(
            &image,
            target_w,
            target_h,
            image::imageops::FilterType::Triangle,
        )
    } else {
        image.to_rgba8()
    };
    let mut bytes: Vec<u8> = Vec::new();
    let mut cursor = std::io::Cursor::new(&mut bytes);
    image::DynamicImage::ImageRgba8(resized)
        .write_to(&mut cursor, image::ImageFormat::Png)
        .ok()?;
    Some(format!(
        "data:image/png;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&bytes)
    ))
}

/// 文档预览入口：Office OOXML 解析成 HTML，文本类返回原文，其余类型给出可展示说明。
pub fn preview_document_file(path: &str) -> DocumentPreviewResult {
    let path_ref = Path::new(path);
    let extension = extension_lower(path_ref);
    let metadata = match fs::metadata(path_ref) {
        Ok(metadata) => metadata,
        Err(error) => return DocumentPreviewResult::text_error(error.to_string()),
    };
    if !metadata.is_file() {
        return DocumentPreviewResult::text_error("目标不是文件");
    }
    if matches!(extension.as_str(), ".docx" | ".xlsx" | ".pptx") {
        if metadata.len() > MAX_OFFICE_PREVIEW_BYTES {
            return DocumentPreviewResult::text_error("文档超过 60 MB，已跳过应用内预览");
        }
        let bytes = match fs::read(path_ref) {
            Ok(bytes) => bytes,
            Err(error) => return DocumentPreviewResult::text_error(error.to_string()),
        };
        return match preview_office_buffer(&extension, &bytes) {
            Ok(preview) => DocumentPreviewResult {
                ok: true,
                kind: preview.kind.to_string(),
                content: preview.content,
                error: None,
            },
            Err(error) => DocumentPreviewResult::text_error(error),
        };
    }
    if TEXT_EXTENSIONS.contains(&extension.as_str()) {
        if metadata.len() > MAX_TEXT_PREVIEW_BYTES {
            return DocumentPreviewResult::text_error("文本文件超过 1 MB，请使用系统默认程序打开");
        }
        let bytes = match fs::read(path_ref) {
            Ok(bytes) => bytes,
            Err(error) => return DocumentPreviewResult::text_error(error.to_string()),
        };
        let text = String::from_utf8_lossy(&bytes).to_string();
        let content = if text.chars().count() > MAX_TEXT_PREVIEW_CHARS {
            let truncated: String = text.chars().take(MAX_TEXT_PREVIEW_CHARS).collect();
            format!("{truncated}\n…（已截断）")
        } else {
            text
        };
        return DocumentPreviewResult {
            ok: true,
            kind: "text".into(),
            content,
            error: None,
        };
    }
    if extension == ".pdf" {
        return DocumentPreviewResult::text_error("PDF 暂不支持应用内解析，请点击「系统打开」查看");
    }
    DocumentPreviewResult::text_error(format!(
        "暂不支持预览 {} 文件，请使用系统默认程序打开",
        if extension.is_empty() {
            "该类型"
        } else {
            &extension
        }
    ))
}

/// 读取图片/媒体文件为 data URL（供渲染层 `readFileBase64` / `readMediaBase64` 使用）。
#[allow(dead_code)]
pub fn read_media_payload(path: &str, max_bytes: u64) -> Option<MediaPayload> {
    let path_ref = Path::new(path);
    let extension = extension_lower(path_ref);
    let media_type = match extension.as_str() {
        ".png" => "image/png",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".webp" => "image/webp",
        ".gif" => "image/gif",
        ".bmp" => "image/bmp",
        ".svg" => "image/svg+xml",
        ".mp4" => "video/mp4",
        ".webm" => "video/webm",
        ".mov" => "video/quicktime",
        ".m4v" => "video/x-m4v",
        ".mp3" => "audio/mpeg",
        ".wav" => "audio/wav",
        ".ogg" => "audio/ogg",
        ".m4a" => "audio/mp4",
        ".flac" => "audio/flac",
        ".opus" => "audio/opus",
        ".pdf" => "application/pdf",
        _ => return None,
    };
    let metadata = fs::metadata(path_ref).ok()?;
    if !metadata.is_file() || metadata.len() == 0 || metadata.len() > max_bytes {
        return None;
    }
    let bytes = fs::read(path_ref).ok()?;
    Some(MediaPayload {
        data: base64::engine::general_purpose::STANDARD.encode(&bytes),
        media_type: media_type.to_string(),
        size_bytes: bytes.len(),
    })
}

// ---------------------------------------------------------------------------
// 产物目录监听
// ---------------------------------------------------------------------------

fn schedule_asset_change(app: &AppHandle) {
    let state = app.state::<AppState>();
    let mut timer = state.asset_watch_timer.lock().unwrap();
    if timer.is_some() {
        return;
    }
    let app_handle = app.clone();
    let handle = tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_millis(350)).await;
        {
            let state = app_handle.state::<AppState>();
            *state.asset_watch_timer.lock().unwrap() = None;
        }
        let _ = app_handle.emit("assets:changed", json!({}));
    });
    *timer = Some(handle);
}

/// 为每个工作区的 `.haoyue/outputs` 挂上递归监听（新增工作区时增量添加，已有不重复挂）。
pub fn ensure_asset_watchers(app: &AppHandle, roots: &[String]) {
    let state = app.state::<AppState>();
    for root in roots {
        let root = root.trim();
        if root.is_empty() {
            continue;
        }
        {
            let watchers = state.asset_watchers.lock().unwrap();
            if watchers.contains_key(root) {
                continue;
            }
        }
        let dir = PathBuf::from(root).join(".haoyue").join("outputs");
        if !dir.is_dir() {
            continue;
        }
        let app_handle = app.clone();
        let watcher =
            notify::recommended_watcher(move |event: Result<notify::Event, notify::Error>| {
                if event.is_ok() {
                    schedule_asset_change(&app_handle);
                }
            });
        let Ok(mut watcher) = watcher else {
            continue;
        };
        if watcher.watch(&dir, RecursiveMode::Recursive).is_ok() {
            state
                .asset_watchers
                .lock()
                .unwrap()
                .insert(root.to_string(), watcher);
        }
    }
}

#[allow(dead_code)]
pub fn watched_roots(app: &AppHandle) -> HashMap<String, usize> {
    let state = app.state::<AppState>();
    let watchers = state.asset_watchers.lock().unwrap();
    watchers.keys().map(|key| (key.clone(), 1usize)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn asset_kind_table_matches_contract() {
        assert_eq!(asset_kind_for(".PNG"), "image");
        assert_eq!(asset_kind_for(".mp4"), "video");
        assert_eq!(asset_kind_for(".docx"), "document");
        assert_eq!(asset_kind_for(".xlsx"), "sheet");
        assert_eq!(asset_kind_for(".pptx"), "slides");
        assert_eq!(asset_kind_for(".mp3"), "audio");
        assert_eq!(asset_kind_for(".bin"), "other");
    }

    #[test]
    fn scans_outputs_sorted_by_mtime_and_relative_path() {
        let root = std::env::temp_dir().join(format!("haoyue-assets-test-{}", std::process::id()));
        let outputs = root.join(".haoyue").join("outputs").join("sub");
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&outputs).unwrap();
        let older = root.join(".haoyue").join("outputs").join("a.png");
        let newer = outputs.join("b.md");
        fs::write(&older, b"x").unwrap();
        std::thread::sleep(std::time::Duration::from_millis(30));
        fs::write(&newer, b"# hi").unwrap();

        let items = list_workspace_assets(&[root.to_string_lossy().to_string()]);
        assert_eq!(items.len(), 2);
        assert_eq!(items[0].name, "b.md");
        assert_eq!(items[0].kind, "document");
        assert_eq!(
            items[0].relative_path,
            "sub\\b.md".replace('\\', std::path::MAIN_SEPARATOR_STR)
        );
        assert_eq!(items[1].name, "a.png");
        assert_eq!(items[1].relative_path, "a.png");
        assert!(!items[0].modified_at.is_empty());
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn preview_text_truncates_and_reports_unsupported() {
        let root = std::env::temp_dir().join(format!("haoyue-preview-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let note = root.join("note.md");
        fs::write(&note, "你好，浩玥").unwrap();
        let preview = preview_document_file(&note.to_string_lossy());
        assert!(preview.ok);
        assert_eq!(preview.kind, "text");
        assert_eq!(preview.content, "你好，浩玥");

        let pdf = root.join("a.pdf");
        fs::write(&pdf, b"%PDF").unwrap();
        let preview = preview_document_file(&pdf.to_string_lossy());
        assert!(!preview.ok);
        assert!(preview.error.unwrap().contains("PDF"));

        let bin = root.join("a.bin");
        fs::write(&bin, b"\0").unwrap();
        let preview = preview_document_file(&bin.to_string_lossy());
        assert!(!preview.ok);
        assert!(preview.error.unwrap().contains("暂不支持预览 .bin"));

        let missing = preview_document_file(&root.join("nope.txt").to_string_lossy());
        assert!(!missing.ok);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn media_payload_rejects_unknown_or_oversized() {
        let root = std::env::temp_dir().join(format!("haoyue-media-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let png = root.join("a.png");
        fs::write(&png, b"\x89PNG\r\n\x1a\n").unwrap();
        let payload = read_media_payload(&png.to_string_lossy(), 1024).unwrap();
        assert_eq!(payload.media_type, "image/png");
        assert_eq!(payload.size_bytes, 8);
        assert!(read_media_payload(&png.to_string_lossy(), 4).is_none());
        let unknown = root.join("a.xyz");
        fs::write(&unknown, b"1").unwrap();
        assert!(read_media_payload(&unknown.to_string_lossy(), 1024).is_none());
        let _ = fs::remove_dir_all(&root);
    }
}
