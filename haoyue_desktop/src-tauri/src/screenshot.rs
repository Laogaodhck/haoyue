//! 截图提问：抓取主屏画面为 PNG 文件（临时目录，最多保留 24 小时）。
//!
//! Windows 走 GDI BitBlt（无额外原生依赖）；其它平台暂时降级返回错误提示。

use std::fs;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

pub fn screenshot_dir() -> PathBuf {
    std::env::temp_dir().join("haoyue-screenshots")
}

fn cleanup_old_screenshots(dir: &std::path::Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    let cutoff = SystemTime::now()
        .checked_sub(Duration::from_secs(24 * 60 * 60))
        .unwrap_or(SystemTime::UNIX_EPOCH);
    for entry in entries.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if !name.starts_with("screenshot-") || !name.ends_with(".png") {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if let Ok(modified) = metadata.modified() {
            if modified < cutoff {
                let _ = fs::remove_file(entry.path());
            }
        }
    }
}

/// 抓取主屏并写入 `screenshot-<毫秒>.png`，返回文件路径。
pub fn capture_screenshot_to_file() -> Result<PathBuf, String> {
    let dir = screenshot_dir();
    fs::create_dir_all(&dir).map_err(|error| format!("无法创建截图目录：{error}"))?;
    cleanup_old_screenshots(&dir);
    let image = capture_primary_screen()?;
    let file = dir.join(format!("screenshot-{}.png", crate::util::now_millis()));
    image
        .save(&file)
        .map_err(|error| format!("截图写入失败：{error}"))?;
    Ok(file)
}

fn capture_primary_screen() -> Result<image::RgbaImage, String> {
    #[cfg(windows)]
    {
        windows_gdi::capture_primary_screen()
    }
    #[cfg(not(windows))]
    {
        Err("当前平台暂不支持全局快捷键截图提问，请使用输入框的图片上传".into())
    }
}

#[cfg(windows)]
mod windows_gdi {
    use image::RgbaImage;
    use windows_sys::Win32::Graphics::Gdi::{
        BitBlt, CreateCompatibleBitmap, CreateCompatibleDC, DeleteDC, DeleteObject, GetDC,
        GetDIBits, ReleaseDC, SelectObject, BITMAPINFO, BITMAPINFOHEADER, BI_RGB, DIB_RGB_COLORS,
        SRCCOPY,
    };
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetSystemMetrics, SM_CXSCREEN, SM_CYSCREEN};

    pub fn capture_primary_screen() -> Result<RgbaImage, String> {
        unsafe {
            let width = GetSystemMetrics(SM_CXSCREEN);
            let height = GetSystemMetrics(SM_CYSCREEN);
            if width <= 0 || height <= 0 {
                return Err("没有捕获到屏幕内容".into());
            }
            let screen_dc = GetDC(std::ptr::null_mut());
            if screen_dc.is_null() {
                return Err("无法获取屏幕设备上下文".into());
            }
            let memory_dc = CreateCompatibleDC(screen_dc);
            if memory_dc.is_null() {
                ReleaseDC(std::ptr::null_mut(), screen_dc);
                return Err("无法创建内存设备上下文".into());
            }
            let bitmap = CreateCompatibleBitmap(screen_dc, width, height);
            if bitmap.is_null() {
                DeleteDC(memory_dc);
                ReleaseDC(std::ptr::null_mut(), screen_dc);
                return Err("无法创建位图".into());
            }
            let previous = SelectObject(memory_dc, bitmap);
            let copied = BitBlt(memory_dc, 0, 0, width, height, screen_dc, 0, 0, SRCCOPY);

            let result: Result<RgbaImage, String> = if copied == 0 {
                Err("屏幕抓取失败（BitBlt）".into())
            } else {
                let stride = width as usize * 4;
                let mut bgra = vec![0u8; stride * height as usize];
                let mut header: BITMAPINFO = std::mem::zeroed();
                header.bmiHeader = BITMAPINFOHEADER {
                    biSize: std::mem::size_of::<BITMAPINFOHEADER>() as u32,
                    biWidth: width,
                    // 负高度 = 自顶向下扫描，省去逐行翻转。
                    biHeight: -height,
                    biPlanes: 1,
                    biBitCount: 32,
                    biCompression: BI_RGB,
                    biSizeImage: 0,
                    biXPelsPerMeter: 0,
                    biYPelsPerMeter: 0,
                    biClrUsed: 0,
                    biClrImportant: 0,
                };
                let lines = GetDIBits(
                    memory_dc,
                    bitmap,
                    0,
                    height as u32,
                    bgra.as_mut_ptr() as *mut core::ffi::c_void,
                    &mut header,
                    DIB_RGB_COLORS,
                );
                if lines == 0 {
                    Err("屏幕像素读取失败（GetDIBits）".into())
                } else {
                    let mut rgba = Vec::with_capacity(bgra.len());
                    for pixel in bgra.as_chunks::<4>().0 {
                        rgba.extend_from_slice(&[pixel[2], pixel[1], pixel[0], 255]);
                    }
                    RgbaImage::from_raw(width as u32, height as u32, rgba)
                        .ok_or_else(|| "屏幕图像组装失败".to_string())
                }
            };

            SelectObject(memory_dc, previous);
            DeleteObject(bitmap);
            DeleteDC(memory_dc);
            ReleaseDC(std::ptr::null_mut(), screen_dc);

            let image = result?;
            // 与 Electron 版 thumbnailSize(1920x1080) 对齐：超大屏等比缩小，控制体积。
            let (width_f, height_f) = (image.width() as f64, image.height() as f64);
            if width_f > 1920.0 || height_f > 1080.0 {
                let scale = (1920.0 / width_f).min(1080.0 / height_f);
                let target_w = ((width_f * scale).round() as u32).max(1);
                let target_h = ((height_f * scale).round() as u32).max(1);
                Ok(image::imageops::resize(
                    &image,
                    target_w,
                    target_h,
                    image::imageops::FilterType::Triangle,
                ))
            } else {
                Ok(image)
            }
        }
    }
}
