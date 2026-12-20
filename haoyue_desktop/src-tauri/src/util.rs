//! 通用小工具：时间格式化、数值换算、NOW 等。

use std::time::{SystemTime, UNIX_EPOCH};

/// 把 Unix 毫秒时间戳格式化为 `YYYY-MM-DDTHH:MM:SS.mmmZ`（与 JS `Date.toISOString()` 一致）。
pub fn iso8601_from_millis(millis: i64) -> String {
    let clamped = millis.max(0);
    let secs = clamped / 1000;
    let ms = clamped % 1000;
    let days = secs / 86_400;
    let secs_of_day = secs % 86_400;
    let hour = secs_of_day / 3600;
    let minute = (secs_of_day % 3600) / 60;
    let second = secs_of_day % 60;
    // Howard Hinnant 的 civil_from_days 算法（1970-01-01 起的天数 → 公历年月日）。
    let z = days + 719_468;
    let era = if z >= 0 { z } else { z - 146_096 } / 146_097;
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let y = yoe + era * 400;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let day = doy - (153 * mp + 2) / 5 + 1;
    let month = if mp < 10 { mp + 3 } else { mp - 9 };
    let year = if month <= 2 { y + 1 } else { y };
    format!(
        "{:04}-{:02}-{:02}T{:02}:{:02}:{:02}.{:03}Z",
        year, month, day, hour, minute, second, ms
    )
}

pub fn iso8601_now() -> String {
    iso8601_from_millis(now_millis())
}

pub fn now_millis() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.as_millis() as i64)
        .unwrap_or(0)
}

pub fn system_time_to_iso8601(time: SystemTime) -> String {
    match time.duration_since(UNIX_EPOCH) {
        Ok(duration) => iso8601_from_millis(duration.as_millis() as i64),
        Err(error) => {
            let millis = error.duration().as_millis() as i64;
            iso8601_from_millis(-millis)
        }
    }
}

/// 按 JS `Math.round((bytes / 1024^3) * 10) / 10` 的十进制定点取整。
pub fn round_gb(bytes: u64) -> f64 {
    let gb = bytes as f64 / (1024f64 * 1024f64 * 1024f64);
    (gb * 10.0).round() / 10.0
}

/// 路径工具：文件扩展名（小写、带点；无扩展名返回空串），与 Node `path.extname().toLowerCase()` 相近。
pub fn extension_lower(path: &std::path::Path) -> String {
    path.extension()
        .map(|ext| format!(".{}", ext.to_string_lossy().to_lowercase()))
        .unwrap_or_default()
}

pub fn file_name_string(path: &std::path::Path) -> String {
    path.file_name()
        .map(|name| name.to_string_lossy().to_string())
        .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn iso8601_matches_js_format() {
        assert_eq!(iso8601_from_millis(0), "1970-01-01T00:00:00.000Z");
        assert_eq!(
            iso8601_from_millis(1_700_000_000_123),
            "2023-11-14T22:13:20.123Z"
        );
        assert_eq!(
            iso8601_from_millis(1_724_112_000_000),
            "2024-08-20T00:00:00.000Z"
        );
    }

    #[test]
    fn round_gb_rounds_to_one_decimal() {
        assert_eq!(round_gb(16 * 1024 * 1024 * 1024), 16.0);
        assert_eq!(round_gb(1024 * 1024 * 1024), 1.0);
    }

    #[test]
    fn extension_lower_is_dotted() {
        use std::path::Path;
        assert_eq!(extension_lower(Path::new("a/B.PNG")), ".png");
        assert_eq!(extension_lower(Path::new("noext")), "");
    }
}
