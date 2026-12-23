//! 全局划词提问：读取前台应用中选中的文字（对应 Electron 版 `selection-capture.ts`）。
//!
//! Windows 上没有无需原生模块的跨进程选区 API，这里等待 80ms 让全局热键修饰键松开，
//! 再模拟一次 Ctrl+C，并通过剪贴板序号变化确认复制确实发生，然后读取 Unicode 文本。
//! 非 Windows 平台返回不支持，由调用方提示用户。

/// 等待全局热键修饰键（Alt/Ctrl）松开后再发送复制，避免组合成 Ctrl+Alt+C。
const HOTKEY_RELEASE_DELAY_MS: u64 = 80;
/// 等待目标应用写入剪贴板的最大时长（每 25ms 检查一次）。
const CLIPBOARD_WAIT_MS: u64 = 500;

/// 读取当前前台应用中选中的文字；没有选中文字时返回空字符串。
pub fn capture_selected_text() -> Result<String, String> {
    #[cfg(windows)]
    {
        windows_capture()
    }
    #[cfg(not(windows))]
    {
        Err("全局划词提问目前仅支持 Windows".to_string())
    }
}

#[cfg(windows)]
fn windows_capture() -> Result<String, String> {
    use std::thread;
    use std::time::Duration;
    use windows_sys::Win32::System::DataExchange::GetClipboardSequenceNumber;
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{VK_C, VK_CONTROL, keybd_event};

    thread::sleep(Duration::from_millis(HOTKEY_RELEASE_DELAY_MS));
    // SAFETY: keybd_event 无指针参数；参数为 Windows 虚拟键码与按键抬起标志。
    let before = unsafe { GetClipboardSequenceNumber() };
    unsafe {
        keybd_event(VK_CONTROL as u8, 0, 0, 0);
        keybd_event(VK_C as u8, 0, 0, 0);
        keybd_event(VK_C as u8, 0, 2, 0);
        keybd_event(VK_CONTROL as u8, 0, 2, 0);
    }
    let attempts = (CLIPBOARD_WAIT_MS / 25).max(1);
    for _ in 0..attempts {
        thread::sleep(Duration::from_millis(25));
        // SAFETY: 查询全局剪贴板序号无指针参数。
        let after = unsafe { GetClipboardSequenceNumber() };
        if after != before
            && let Some(text) = read_clipboard_text()
        {
            return Ok(text);
        }
    }
    Ok(String::new())
}

#[cfg(windows)]
fn read_clipboard_text() -> Option<String> {
    use windows_sys::Win32::System::DataExchange::{
        CloseClipboard, GetClipboardData, IsClipboardFormatAvailable, OpenClipboard,
    };
    use windows_sys::Win32::System::Memory::{GlobalLock, GlobalUnlock};

    const CF_UNICODETEXT: u32 = 13;
    // SAFETY: 以下调用按 Windows 剪贴板 API 约定成对打开/关闭，并在读取后解锁全局内存。
    unsafe {
        if IsClipboardFormatAvailable(CF_UNICODETEXT) == 0 {
            return None;
        }
        if OpenClipboard(std::ptr::null_mut()) == 0 {
            return None;
        }
        let handle = GetClipboardData(CF_UNICODETEXT);
        if handle.is_null() {
            CloseClipboard();
            return None;
        }
        let pointer = GlobalLock(handle) as *const u16;
        if pointer.is_null() {
            CloseClipboard();
            return None;
        }
        let mut length = 0usize;
        while length < 1_000_000 && *pointer.add(length) != 0 {
            length += 1;
        }
        let text = String::from_utf16_lossy(std::slice::from_raw_parts(pointer, length));
        GlobalUnlock(handle);
        CloseClipboard();
        Some(text)
    }
}

#[cfg(all(test, windows))]
mod tests {
    use super::*;

    #[test]
    fn read_clipboard_text_never_panics_without_selection() {
        // 不模拟按键、不修改剪贴板，仅验证当前环境读取路径可安全调用。
        let text = read_clipboard_text().unwrap_or_default();
        assert!(text.len() <= 2_000_000);
    }
}
