//! 新手引导环境探测：硬件概况 + 本机运行的 Ollama / LM Studio（对齐 `onboarding-detect.ts`）。

use std::sync::OnceLock;
use std::time::Duration;

use serde_json::Value;

use crate::models::{DetectedLocalRuntime, EnvironmentDetection, LocalModelRecommendation};
use crate::util::round_gb;

pub const OLLAMA_ENDPOINT: &str = "http://127.0.0.1:11434";
pub const LMSTUDIO_ENDPOINT: &str = "http://127.0.0.1:1234";

fn str_field(value: &Value, key: &str) -> Option<String> {
    value
        .get(key)
        .and_then(Value::as_str)
        .filter(|text| !text.is_empty())
        .map(str::to_string)
}

/// 解析 Ollama `/api/tags` 响应：取 `name`，缺失时回退 `model`，最多 12 个。
pub fn parse_ollama_models(body: &Value) -> Vec<String> {
    let Some(Value::Array(models)) = body.get("models") else {
        return Vec::new();
    };
    models
        .iter()
        .filter_map(|entry| str_field(entry, "name").or_else(|| str_field(entry, "model")))
        .take(12)
        .collect()
}

/// 解析 LM Studio `/v1/models` 响应：取 `data[].id`，最多 12 个。
pub fn parse_lmstudio_models(body: &Value) -> Vec<String> {
    let Some(Value::Array(data)) = body.get("data") else {
        return Vec::new();
    };
    data.iter()
        .filter_map(|entry| str_field(entry, "id"))
        .take(12)
        .collect()
}

/// 按本机内存给出可实际跑起来的本地模型档位（Q4 量化经验值）。
pub fn recommend_local_models(total_memory_gb: f64) -> Vec<LocalModelRecommendation> {
    let table = [
        (4u32, "1.5B–3B（Q4）", "极低配可用，短问答与简单工具调用"),
        (8, "7B–8B（Q4）", "日常对话与轻量代码助手的甜点档"),
        (16, "14B（Q4）", "质量明显提升，适合复杂写作与分析"),
        (
            32,
            "32B（Q4）",
            "接近云端中小模型的本地体验，建议配合 GPU 加速",
        ),
    ];
    let fitting: Vec<&(u32, &str, &str)> = table
        .iter()
        .filter(|(min_memory_gb, _, _)| *min_memory_gb as f64 <= total_memory_gb)
        .collect();
    let chosen: Vec<&(u32, &str, &str)> = if fitting.is_empty() {
        vec![&table[0]]
    } else if fitting.len() > 2 {
        fitting[fitting.len() - 2..].to_vec()
    } else {
        fitting
    };
    chosen
        .into_iter()
        .map(|(min_memory_gb, label, note)| LocalModelRecommendation {
            min_memory_gb: *min_memory_gb,
            label: label.to_string(),
            note: note.to_string(),
        })
        .collect()
}

fn probe_endpoint(url: &str, parser: fn(&Value) -> Vec<String>) -> (bool, Vec<String>) {
    let config = ureq::Agent::config_builder()
        .timeout_global(Some(Duration::from_millis(800)))
        .http_status_as_error(false)
        .build();
    let agent: ureq::Agent = config.into();
    let Ok(mut response) = agent.get(url).call() else {
        return (false, Vec::new());
    };
    if !(200..300).contains(&response.status().as_u16()) {
        return (false, Vec::new());
    }
    let Ok(text) = response.body_mut().read_to_string() else {
        return (false, Vec::new());
    };
    let Ok(body) = serde_json::from_str::<Value>(&text) else {
        return (false, Vec::new());
    };
    (true, parser(&body))
}

fn detect_local_runtimes() -> Vec<DetectedLocalRuntime> {
    let (ollama, lmstudio) = std::thread::scope(|scope| {
        let ollama = scope
            .spawn(|| probe_endpoint(&format!("{OLLAMA_ENDPOINT}/api/tags"), parse_ollama_models));
        let lmstudio = scope.spawn(|| {
            probe_endpoint(
                &format!("{LMSTUDIO_ENDPOINT}/v1/models"),
                parse_lmstudio_models,
            )
        });
        (
            ollama.join().unwrap_or((false, Vec::new())),
            lmstudio.join().unwrap_or((false, Vec::new())),
        )
    });
    vec![
        DetectedLocalRuntime {
            id: "ollama".into(),
            label: "Ollama".into(),
            endpoint: OLLAMA_ENDPOINT.into(),
            available: ollama.0,
            models: ollama.1,
        },
        DetectedLocalRuntime {
            id: "lmstudio".into(),
            label: "LM Studio".into(),
            endpoint: LMSTUDIO_ENDPOINT.into(),
            available: lmstudio.0,
            models: lmstudio.1,
        },
    ]
}

/// Windows 下读取显卡名称（失败或超时返回空数组，绝不阻塞引导；结果进程内缓存）。
pub fn detect_gpu_names() -> Vec<String> {
    if !cfg!(target_os = "windows") {
        return Vec::new();
    }
    static CACHE: OnceLock<Vec<String>> = OnceLock::new();
    CACHE.get_or_init(detect_gpu_names_uncached).clone()
}

#[cfg(target_os = "windows")]
fn detect_gpu_names_uncached() -> Vec<String> {
    use std::process::{Command, Stdio};

    let mut child = match Command::new("powershell.exe")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "(Get-CimInstance Win32_VideoController).Name",
        ])
        .stdout(Stdio::piped())
        .stderr(Stdio::null())
        .stdin(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(_) => return Vec::new(),
    };

    let deadline = std::time::Instant::now() + Duration::from_millis(3_000);
    loop {
        match child.try_wait() {
            Ok(Some(_)) => break,
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Vec::new();
                }
                std::thread::sleep(Duration::from_millis(40));
            }
            Err(_) => return Vec::new(),
        }
    }
    let Ok(output) = child.wait_with_output() else {
        return Vec::new();
    };
    if !output.status.success() {
        return Vec::new();
    }
    String::from_utf8_lossy(&output.stdout)
        .lines()
        .map(|line| line.trim().to_string())
        .filter(|line| !line.is_empty())
        .take(4)
        .collect()
}

#[cfg(not(target_os = "windows"))]
fn detect_gpu_names_uncached() -> Vec<String> {
    Vec::new()
}

#[cfg(target_os = "windows")]
fn read_memory_bytes() -> (u64, u64) {
    use windows_sys::Win32::System::SystemInformation::{GlobalMemoryStatusEx, MEMORYSTATUSEX};
    unsafe {
        let mut status: MEMORYSTATUSEX = std::mem::zeroed();
        status.dwLength = std::mem::size_of::<MEMORYSTATUSEX>() as u32;
        if GlobalMemoryStatusEx(&mut status) != 0 {
            (status.ullTotalPhys, status.ullAvailPhys)
        } else {
            (0, 0)
        }
    }
}

#[cfg(target_os = "linux")]
fn read_memory_bytes() -> (u64, u64) {
    let Ok(text) = std::fs::read_to_string("/proc/meminfo") else {
        return (0, 0);
    };
    let field = |key: &str| -> u64 {
        text.lines()
            .find(|line| line.starts_with(key))
            .and_then(|line| line.split_whitespace().nth(1))
            .and_then(|value| value.parse::<u64>().ok())
            .map(|kb| kb * 1024)
            .unwrap_or(0)
    };
    (field("MemTotal:"), field("MemAvailable:"))
}

#[cfg(not(any(target_os = "windows", target_os = "linux")))]
fn read_memory_bytes() -> (u64, u64) {
    (0, 0)
}

fn detect_disk_free_bytes() -> Option<u64> {
    fs2::available_space(crate::paths::home_dir()).ok()
}

/// 完整环境探测（网络探针与 GPU 查询互不阻塞，整体最坏 ~0.8s）。
pub async fn detect_environment() -> EnvironmentDetection {
    let platform = crate::paths::platform_name().to_string();
    let ((local_runtimes, gpus), disk_free_bytes) = tauri::async_runtime::spawn_blocking(|| {
        std::thread::scope(|scope| {
            let runtimes = scope.spawn(detect_local_runtimes);
            let gpus = scope.spawn(detect_gpu_names);
            let disk = detect_disk_free_bytes();
            (
                (
                    runtimes.join().unwrap_or_default(),
                    gpus.join().unwrap_or_default(),
                ),
                disk,
            )
        })
    })
    .await
    .unwrap_or_else(|_| ((Vec::new(), Vec::new()), None));
    let (total_bytes, free_bytes) = read_memory_bytes();
    let total_memory_gb = round_gb(total_bytes);
    let free_memory_gb = round_gb(free_bytes);
    let cpu_count = std::thread::available_parallelism()
        .map(|count| count.get())
        .unwrap_or(0);
    EnvironmentDetection {
        platform,
        cpu_count,
        total_memory_gb,
        free_memory_gb,
        disk_free_gb: disk_free_bytes.map(round_gb),
        gpus,
        local_runtimes,
        recommendations: recommend_local_models(total_memory_gb),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn parses_ollama_and_lmstudio_models() {
        let ollama =
            json!({"models": [{"name": "qwen2.5:7b"}, {"model": "llama3:8b"}, {"name": ""}]});
        assert_eq!(
            parse_ollama_models(&ollama),
            vec!["qwen2.5:7b", "llama3:8b"]
        );
        assert!(parse_ollama_models(&json!({})).is_empty());
        let lmstudio = json!({"data": [{"id": "qwen/qwen2.5-7b"}, {"id": ""}, {"id": 3}]});
        assert_eq!(parse_lmstudio_models(&lmstudio), vec!["qwen/qwen2.5-7b"]);
        assert!(parse_lmstudio_models(&json!({"data": "nope"})).is_empty());
    }

    #[test]
    fn recommends_models_by_memory() {
        let low = recommend_local_models(2.0);
        assert_eq!(low.len(), 1);
        assert_eq!(low[0].min_memory_gb, 4);
        let mid = recommend_local_models(8.0);
        assert_eq!(mid.len(), 2);
        assert_eq!(mid[1].min_memory_gb, 8);
        let high = recommend_local_models(64.0);
        assert_eq!(high.len(), 2);
        assert_eq!(high[0].min_memory_gb, 16);
        assert_eq!(high[1].min_memory_gb, 32);
    }
}
