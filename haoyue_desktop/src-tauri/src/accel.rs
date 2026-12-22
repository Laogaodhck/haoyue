//! 本地模型 GPU 加速扩展（CUDA 12）管理。
//!
//! 精简安装包默认只携带 CPU 原生后端（`avx/avx2/avx512/noavx`），安装器体积从约 122 MiB
//! 降到约 40 MiB 量级；NVIDIA 用户可在「关于」里按需下载同一 Release 的
//! `Haoyue-Cuda12-Extension-<版本>-win-x64.zip`（经 `SHA256SUMS.txt` 校验），解压到
//! Runtime 目录的 `runtimes/win-x64/native/cuda12/`，重启应用后 LLamaSharp 自动加载
//! CUDA 后端（缺失该目录时自动退回 CPU，见 `haoyue_doc/runbooks/incidents.md`）。
//!
//! 安全约束：扩展包下载地址只信任本仓库 Releases（复用 `updates.rs` 的解析与校验）；
//! 解压前逐条校验 zip 条目，只允许 `runtimes/win-x64/native/cuda12/` 下的 `*.dll` 与目录本身，
//! 拒绝绝对路径、盘符与 `..` 穿越。

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};

use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};

use crate::models::AccelStatus;
use crate::paths;
use crate::state::AppState;
use crate::updates::{self, DownloadError};

/// CUDA12 原生库在 Runtime 目录下的相对路径。
pub const CUDA_DIR_RELATIVE: &str = "runtimes/win-x64/native/cuda12";
/// Runtime 需要的 CUDA 后端文件（全部存在才视为已安装）。
pub const CUDA_REQUIRED_FILES: [&str; 5] = [
    "ggml-base.dll",
    "ggml-cuda.dll",
    "ggml.dll",
    "llama.dll",
    "mtmd.dll",
];
const ACCEL_DOWNLOAD_DIR: &str = "accel";
const REQUIRED_MARKER: &str = "/ggml-cuda.dll";
/// 本地导入扩展包的安全上限（真实扩展包约 214 MiB，2 GiB 足以覆盖未来体积增长并拒绝异常大文件）。
const MAX_LOCAL_EXTENSION_BYTES: u64 = 2 * 1024 * 1024 * 1024;
const HASH_BUFFER_BYTES: usize = 64 * 1024;

#[derive(Default)]
pub struct AccelState {
    pub status: AccelStatus,
    pub downloading: bool,
    /// 下载代次：仅用于让过期的后台进度/结果安静丢弃（当前无取消入口，保留给后续扩展）。
    pub generation: u64,
}

fn accel_dir() -> PathBuf {
    paths::user_data_dir().join(ACCEL_DOWNLOAD_DIR)
}

/// 定位 Runtime 目录（`haoyue.exe` 所在目录）；仅 Windows 且能找到 Runtime 时支持。
pub fn runtime_dir() -> Option<PathBuf> {
    if !cfg!(target_os = "windows") {
        return None;
    }
    paths::resolve_runtime_executable().and_then(|exe| exe.parent().map(Path::to_path_buf))
}

pub fn cuda_dir(runtime_dir: &Path) -> PathBuf {
    runtime_dir.join(CUDA_DIR_RELATIVE.replace('/', std::path::MAIN_SEPARATOR_STR))
}

pub fn is_cuda_installed(runtime_dir: &Path) -> bool {
    let dir = cuda_dir(runtime_dir);
    CUDA_REQUIRED_FILES
        .iter()
        .all(|name| dir.join(name).is_file())
}

pub fn supported() -> bool {
    runtime_dir().is_some()
}

fn snapshot_status() -> AccelStatus {
    let supported = supported();
    let installed = runtime_dir()
        .map(|dir| is_cuda_installed(&dir))
        .unwrap_or(false);
    AccelStatus {
        supported,
        installed,
        phase: if !supported {
            "unsupported".into()
        } else if installed {
            "installed".into()
        } else {
            "idle".into()
        },
        message: if !supported {
            Some("当前平台或运行方式不支持 CUDA 加速扩展".into())
        } else if installed {
            Some("CUDA 12 加速扩展已安装，本地模型将使用 NVIDIA GPU 加速".into())
        } else {
            None
        },
        ..Default::default()
    }
}

pub fn initial_state() -> AccelState {
    AccelState {
        status: snapshot_status(),
        ..Default::default()
    }
}

/// 当前加速扩展状态（每次调用都会重新检查 Runtime 目录中的 CUDA 文件是否齐全）。
pub fn get_status(app: &AppHandle) -> AccelStatus {
    let state = app.state::<AppState>();
    let mut guard = state.accel.lock().unwrap();
    let supported = supported();
    let installed = runtime_dir()
        .map(|dir| is_cuda_installed(&dir))
        .unwrap_or(false);
    guard.status.supported = supported;
    guard.status.installed = installed;
    if !supported {
        guard.status.phase = "unsupported".into();
        guard.status.downloading_reset();
    } else if installed && !guard.downloading {
        guard.status.phase = "installed".into();
        guard.status.progress = None;
        guard.status.transferred = None;
        guard.status.total = None;
        if guard.status.message.is_none() {
            guard.status.message = Some("CUDA 12 加速扩展已安装".into());
        }
    } else if guard.status.phase.is_empty() || guard.status.phase == "unsupported" {
        guard.status.phase = "idle".into();
    }
    guard.status.clone()
}

impl AccelStatus {
    /// 状态回退为非下载中时清理进度字段（不进入序列化输出）。
    fn downloading_reset(&mut self) {
        self.progress = None;
        self.transferred = None;
        self.total = None;
    }
}

fn publish_if_current<F: FnOnce(&mut AccelState)>(
    app: &AppHandle,
    generation: u64,
    apply: F,
) -> Option<AccelStatus> {
    let state = app.state::<AppState>();
    let status = {
        let mut guard = state.accel.lock().unwrap();
        if !guard.downloading || guard.generation != generation {
            return None;
        }
        apply(&mut guard);
        guard.status.clone()
    };
    let _ = app.emit("accel:status-changed", &status);
    Some(status)
}

fn is_cancelled(app: &AppHandle, generation: u64) -> bool {
    let state = app.state::<AppState>();
    let guard = state.accel.lock().unwrap();
    !guard.downloading || guard.generation != generation
}

fn fail_install(app: &AppHandle, generation: u64, message: String) -> AccelStatus {
    publish_if_current(app, generation, |state| {
        state.downloading = false;
        state.status.phase = "error".into();
        state.status.progress = None;
        state.status.transferred = None;
        state.status.total = None;
        state.status.message = Some(message);
    });
    get_status(app)
}

fn emit_progress(app: &AppHandle, generation: u64, transferred: u64, total: Option<u64>) {
    let percent = total
        .filter(|value| *value > 0)
        .map(|value| (transferred.min(value).saturating_mul(100) / value).min(100) as u32);
    publish_if_current(app, generation, |state| {
        state.status.phase = "downloading".into();
        state.status.progress = percent;
        state.status.transferred = Some(transferred);
        state.status.total = total;
        state.status.message = Some(match percent {
            Some(value) => format!("正在下载 CUDA 12 加速扩展（{value}%）…"),
            None => "正在下载 CUDA 12 加速扩展…".into(),
        });
    });
}

/// 移除 Runtime 目录下的 CUDA12 后端文件（只删 `runtimes/win-x64/native/cuda12/`，不动其它后端与文件）。
pub fn remove_cuda_files(runtime_dir: &Path) -> Result<(), String> {
    let dir = cuda_dir(runtime_dir);
    if !dir.exists() {
        return Ok(());
    }
    fs::remove_dir_all(&dir).map_err(|error| format!("删除 CUDA 目录失败：{error}"))?;
    if dir.exists() {
        return Err("删除 CUDA 目录失败：目录仍存在".into());
    }
    Ok(())
}

/// 移除已安装的 CUDA12 加速扩展并广播状态（重启应用后恢复 CPU 推理）；下载进行中时忽略请求。
pub fn remove(app: &AppHandle) -> AccelStatus {
    let state = app.state::<AppState>();
    {
        let guard = state.accel.lock().unwrap();
        if guard.downloading {
            return guard.status.clone();
        }
    }
    let Some(runtime) = runtime_dir() else {
        return get_status(app);
    };
    let (phase, message) = match remove_cuda_files(&runtime) {
        Ok(()) => (
            "idle",
            "已移除 CUDA 12 加速扩展，重启应用后恢复 CPU 推理".to_string(),
        ),
        Err(error) => ("error", format!("移除加速扩展失败：{error}")),
    };
    let status = {
        let mut guard = state.accel.lock().unwrap();
        let installed = is_cuda_installed(&runtime);
        guard.status.supported = true;
        guard.status.installed = installed;
        guard.status.phase = if installed {
            "installed".into()
        } else {
            phase.into()
        };
        guard.status.progress = None;
        guard.status.transferred = None;
        guard.status.total = None;
        guard.status.message = Some(message);
        guard.status.clone()
    };
    let _ = app.emit("accel:status-changed", &status);
    status
}

/// 安装 CUDA12 加速扩展：查询最新 Release → 下载并校验扩展包 → 安全解压到 Runtime 目录。
pub async fn install(app: &AppHandle) -> AccelStatus {
    let Some(runtime) = runtime_dir() else {
        return get_status(app);
    };
    if is_cuda_installed(&runtime) {
        return get_status(app);
    }
    let generation = {
        let state = app.state::<AppState>();
        let mut guard = state.accel.lock().unwrap();
        if guard.downloading {
            return guard.status.clone();
        }
        guard.downloading = true;
        guard.generation = guard.generation.wrapping_add(1);
        guard.status.supported = true;
        guard.status.installed = false;
        guard.status.phase = "downloading".into();
        guard.status.latest_version = None;
        guard.status.progress = Some(0);
        guard.status.transferred = Some(0);
        guard.status.total = None;
        guard.status.message = Some("正在获取最新版本信息…".into());
        guard.generation
    };
    let _ = app.emit("accel:status-changed", get_status(app));

    let fetched =
        tauri::async_runtime::spawn_blocking(updates::fetch_latest_release_blocking).await;
    let release = match fetched {
        Ok(Ok(release)) => release,
        Ok(Err(error)) => {
            return fail_install(app, generation, format!("获取最新版本失败：{error}"));
        }
        Err(_) => return fail_install(app, generation, "获取最新版本任务失败".into()),
    };
    let version = release.version.clone();
    publish_if_current(app, generation, |state| {
        state.status.latest_version = Some(version.clone());
        state.status.total = release.cuda_extension_size;
    });
    let (Some(extension_url), Some(checksums_url)) = (
        release.cuda_extension_url.clone(),
        release.checksums_url.clone(),
    ) else {
        return fail_install(
            app,
            generation,
            format!("v{version} 未提供 CUDA 12 加速扩展包，请前往 Releases 手动下载"),
        );
    };
    let dir = accel_dir();
    let _ = fs::create_dir_all(&dir);
    // 清理旧版本残留，保留当前扩展包及其 `.part` 断点以便续传。
    updates::cleanup_download_dir(&dir, &updates::cuda_extension_name(&version));
    let anchors = updates::DigestAnchors {
        checksums_sha256: release.checksums_sha256.clone(),
        target_sha256: release.cuda_extension_sha256.clone(),
    };
    let mirrors = updates::download_mirror_prefixes();
    let progress_app = app.clone();
    let cancel_app = app.clone();
    let download_version = version.clone();
    let downloaded = tauri::async_runtime::spawn_blocking(move || {
        let mut last_percent: Option<u32> = None;
        let mut last_emitted: u64 = 0;
        let mut on_progress = |transferred: u64, total: Option<u64>| {
            let percent = total
                .filter(|value| *value > 0)
                .map(|value| (transferred.min(value).saturating_mul(100) / value) as u32);
            let should_emit = match (percent, last_percent) {
                (Some(current), Some(last)) => current != last,
                (Some(_), None) => true,
                (None, _) => {
                    transferred == 0 || transferred.saturating_sub(last_emitted) >= 1024 * 1024
                }
            };
            if !should_emit {
                return;
            }
            last_percent = percent;
            last_emitted = transferred;
            emit_progress(&progress_app, generation, transferred, total);
        };
        let extension_name = updates::cuda_extension_name(&download_version);
        download_extension_blocking(
            updates::DownloadOptions {
                installer_url: &extension_url,
                checksums_url: &checksums_url,
                anchors: &anchors,
                mirrors: &mirrors,
                dest_dir: &dir,
                filename: &extension_name,
            },
            &mut on_progress,
            &|| is_cancelled(&cancel_app, generation),
        )
    })
    .await;

    let outcome = match downloaded {
        Ok(result) => result,
        Err(_) => Err(DownloadError::Failed("下载任务线程异常退出".into())),
    };
    let zip_path = match outcome {
        Ok(path) => path,
        Err(DownloadError::Cancelled) => return get_status(app),
        Err(DownloadError::Failed(message)) => {
            return fail_install(app, generation, format!("下载加速扩展失败：{message}"));
        }
    };

    publish_if_current(app, generation, |state| {
        state.status.message = Some("正在校验并解压 CUDA 12 加速扩展…".into());
    });
    let extract_runtime = runtime.clone();
    let extract_zip = zip_path.clone();
    let extracted = tauri::async_runtime::spawn_blocking(move || {
        finish_extension_zip(&extract_zip, &extract_runtime)
    })
    .await;
    let result = match extracted {
        Ok(Ok(())) => Ok(()),
        Ok(Err(error)) => Err(error),
        Err(_) => Err("解压任务线程异常退出".into()),
    };
    match result {
        Ok(()) => {
            publish_if_current(app, generation, |state| {
                state.downloading = false;
                state.status.installed = true;
                state.status.phase = "installed".into();
                state.status.progress = Some(100);
                state.status.message = Some(format!(
                    "CUDA 12 加速扩展（v{version}）已安装，重启应用后本地模型将使用 GPU 加速"
                ));
            });
            get_status(app)
        }
        Err(message) => fail_install(app, generation, format!("解压加速扩展失败：{message}")),
    }
}

/// 下载并校验 CUDA12 扩展包，落盘到 `dest_dir`（`.part` 原子重命名，校验失败清理残留）。
/// 与 `updates::download_and_verify_blocking` 共用流式下载 + `SHA256SUMS.txt` 校验逻辑。
pub(crate) fn download_extension_blocking(
    options: updates::DownloadOptions<'_>,
    on_progress: &mut dyn FnMut(u64, Option<u64>),
    is_cancelled: &dyn Fn() -> bool,
) -> Result<PathBuf, DownloadError> {
    updates::download_and_verify_with_options_blocking(options, on_progress, is_cancelled)
}

/// 解压已校验的扩展包到 Runtime 目录，并无论成败都删除临时扩展包文件。
pub(crate) fn finish_extension_zip(zip_path: &Path, runtime_dir: &Path) -> Result<(), String> {
    let result = extract_extension(zip_path, runtime_dir);
    let _ = fs::remove_file(zip_path);
    result
}

/// 流式计算文件 SHA-256（返回 64 位小写十六进制）。
fn sha256_file(path: &Path) -> Result<String, String> {
    let file = fs::File::open(path).map_err(|error| format!("打开扩展包失败：{error}"))?;
    let mut reader = io::BufReader::new(file);
    let mut hasher = Sha256::new();
    let mut buffer = vec![0u8; HASH_BUFFER_BYTES];
    loop {
        let read = reader
            .read(&mut buffer)
            .map_err(|error| format!("读取扩展包失败：{error}"))?;
        if read == 0 {
            break;
        }
        hasher.update(&buffer[..read]);
    }
    Ok(hex::encode(hasher.finalize().as_slice()))
}

/// 校验并安装本地扩展包（离线导入）：
/// 先按最新 Release 的官方 `SHA256SUMS.txt` / GitHub API 资产摘要校验文件 SHA-256，
/// 通过后再解压到 Runtime 目录；不删除用户选择的原始 zip 文件。
pub(crate) fn verify_and_install_local_zip(
    zip_path: &Path,
    runtime_dir: &Path,
    release: &updates::ReleaseInfo,
    mirrors: &[String],
) -> Result<(), String> {
    let checksums_url = release
        .checksums_url
        .as_deref()
        .ok_or_else(|| "当前版本未提供官方校验清单，无法校验本地扩展包".to_string())?;
    let metadata =
        fs::metadata(zip_path).map_err(|error| format!("读取扩展包信息失败：{error}"))?;
    if !metadata.is_file() {
        return Err("所选路径不是扩展包文件".into());
    }
    if metadata.len() == 0 {
        return Err("所选扩展包为空文件".into());
    }
    if metadata.len() > MAX_LOCAL_EXTENSION_BYTES {
        return Err("所选文件超过 2 GiB，不是有效的 CUDA 12 扩展包".into());
    }
    let target_name = updates::cuda_extension_name(&release.version);
    let anchors = updates::DigestAnchors {
        checksums_sha256: release.checksums_sha256.clone(),
        target_sha256: release.cuda_extension_sha256.clone(),
    };
    let expected = updates::resolve_expected_sha256_blocking(
        checksums_url,
        &target_name,
        &anchors,
        mirrors,
        &|| false,
    )
    .map_err(|error| match error {
        DownloadError::Cancelled => "已取消".to_string(),
        DownloadError::Failed(message) => message,
    })?;
    let actual = sha256_file(zip_path)?;
    if actual != expected {
        return Err(format!(
            "扩展包 SHA-256 校验失败（期望 {expected}，实际 {actual}）；请确认选择的是 v{} 的 {target_name}",
            release.version
        ));
    }
    if let Err(error) = extract_extension(zip_path, runtime_dir) {
        let _ = remove_cuda_files(runtime_dir);
        return Err(error);
    }
    Ok(())
}

/// 导入用户本地已下载的 CUDA12 扩展包（适用于无法直连 GitHub 的网络）：
/// 查询最新 Release → 校验所选文件 SHA-256 → 解压到 Runtime 目录。
pub async fn import_local(app: &AppHandle, zip_path: PathBuf) -> AccelStatus {
    let Some(runtime) = runtime_dir() else {
        return get_status(app);
    };
    if is_cuda_installed(&runtime) {
        return get_status(app);
    }
    let generation = {
        let state = app.state::<AppState>();
        let mut guard = state.accel.lock().unwrap();
        if guard.downloading {
            return guard.status.clone();
        }
        guard.downloading = true;
        guard.generation = guard.generation.wrapping_add(1);
        guard.status.supported = true;
        guard.status.installed = false;
        guard.status.phase = "downloading".into();
        guard.status.latest_version = None;
        guard.status.progress = Some(0);
        guard.status.transferred = None;
        guard.status.total = None;
        guard.status.message = Some("正在校验本地扩展包…".into());
        guard.generation
    };
    let _ = app.emit("accel:status-changed", get_status(app));

    let fetched =
        tauri::async_runtime::spawn_blocking(updates::fetch_latest_release_blocking).await;
    let release = match fetched {
        Ok(Ok(release)) => release,
        Ok(Err(error)) => {
            return fail_install(app, generation, format!("获取最新版本信息失败：{error}"));
        }
        Err(_) => return fail_install(app, generation, "获取最新版本信息任务失败".into()),
    };
    let version = release.version.clone();
    publish_if_current(app, generation, |state| {
        state.status.latest_version = Some(version.clone());
        state.status.message = Some(format!("正在校验本地扩展包（v{version}）…"));
    });

    let mirrors = updates::download_mirror_prefixes();
    let extract_runtime = runtime.clone();
    let extract_zip = zip_path.clone();
    let verified = tauri::async_runtime::spawn_blocking(move || {
        verify_and_install_local_zip(&extract_zip, &extract_runtime, &release, &mirrors)
    })
    .await;
    match verified {
        Ok(Ok(())) => {
            publish_if_current(app, generation, |state| {
                state.downloading = false;
                state.status.installed = true;
                state.status.phase = "installed".into();
                state.status.progress = Some(100);
                state.status.message = Some(format!(
                    "CUDA 12 加速扩展（v{version}）已导入，重启应用后本地模型将使用 GPU 加速"
                ));
            });
            get_status(app)
        }
        Ok(Err(message)) => fail_install(app, generation, format!("导入本地扩展包失败：{message}")),
        Err(_) => fail_install(app, generation, "导入本地扩展包任务线程异常退出".into()),
    }
}

/// 校验扩展包内单个条目是否安全：只允许 `runtimes/win-x64/native/cuda12/` 本身（目录条目）
/// 或该目录下直接的 `*.dll` 文件；拒绝绝对路径、盘符、`..`、子目录与其它文件类型。
pub fn is_safe_extension_entry(name: &str) -> bool {
    let normalized = name.replace('\\', "/");
    let trimmed = normalized.trim_start_matches("./");
    if trimmed.is_empty() || trimmed.starts_with('/') || trimmed.contains(':') {
        return false;
    }
    let is_dir = trimmed.ends_with('/');
    let path = trimmed.trim_end_matches('/');
    let segments: Vec<&str> = path.split('/').collect();
    let prefix = ["runtimes", "win-x64", "native", "cuda12"];
    if segments.len() < prefix.len() || !segments.iter().zip(prefix.iter()).all(|(a, b)| a == b) {
        return false;
    }
    if segments.len() == prefix.len() {
        return is_dir;
    }
    if segments.len() != prefix.len() + 1 {
        return false;
    }
    let file = segments[prefix.len()];
    !is_dir && !file.is_empty() && file != "." && file != ".." && file.ends_with(".dll")
}

/// 把已校验的扩展包解压到 `runtime_dir/runtimes/win-x64/native/cuda12/`。
pub fn extract_extension(zip_path: &Path, runtime_dir: &Path) -> Result<(), String> {
    let file = fs::File::open(zip_path).map_err(|error| format!("打开扩展包失败：{error}"))?;
    let mut archive =
        zip::ZipArchive::new(file).map_err(|error| format!("扩展包不是有效的 zip：{error}"))?;
    let mut names = Vec::with_capacity(archive.len());
    for index in 0..archive.len() {
        let entry = archive
            .by_index(index)
            .map_err(|error| format!("读取扩展包条目失败：{error}"))?;
        let name = entry
            .name()
            .map_err(|error| format!("读取扩展包条目名失败：{error}"))?
            .to_string();
        if !is_safe_extension_entry(&name) {
            return Err(format!("扩展包包含非法条目：{name}"));
        }
        names.push(name.replace('\\', "/"));
    }
    if !names.iter().any(|name| name.ends_with(REQUIRED_MARKER)) {
        return Err("扩展包缺少 ggml-cuda.dll".into());
    }

    let target_root = cuda_dir(runtime_dir);
    fs::create_dir_all(&target_root).map_err(|error| format!("创建 CUDA 目录失败：{error}"))?;
    for index in 0..archive.len() {
        let mut entry = archive
            .by_index(index)
            .map_err(|error| format!("读取扩展包条目失败：{error}"))?;
        let normalized = entry
            .name()
            .map_err(|error| format!("读取扩展包条目名失败：{error}"))?
            .replace('\\', "/");
        let trimmed = normalized.trim_start_matches("./");
        let is_dir = trimmed.ends_with('/');
        let relative = trimmed.trim_end_matches('/');
        let safe_relative: PathBuf = relative
            .split('/')
            .filter(|segment| !segment.is_empty())
            .collect();
        let dest = runtime_dir.join(&safe_relative);
        if is_dir {
            fs::create_dir_all(&dest).map_err(|error| format!("创建目录失败：{error}"))?;
            continue;
        }
        if let Some(parent) = dest.parent() {
            fs::create_dir_all(parent).map_err(|error| format!("创建目录失败：{error}"))?;
        }
        let mut output = fs::File::create(&dest)
            .map_err(|error| format!("写入 {} 失败：{error}", dest.display()))?;
        io::copy(&mut entry, &mut output).map_err(|error| format!("解压文件失败：{error}"))?;
        output
            .flush()
            .map_err(|error| format!("写入文件失败：{error}"))?;
    }
    if !is_cuda_installed(runtime_dir) {
        return Err("解压后 CUDA 后端文件不完整".into());
    }
    Ok(())
}

/// 读取 zip 内某个条目（仅测试辅助）。
#[cfg(test)]
fn read_zip_entry(zip_path: &Path, name: &str) -> Option<Vec<u8>> {
    use std::io::Read;
    let file = fs::File::open(zip_path).ok()?;
    let mut archive = zip::ZipArchive::new(file).ok()?;
    let mut entry = archive.by_name(name).ok()?;
    let mut buffer = Vec::new();
    entry.read_to_end(&mut buffer).ok()?;
    Some(buffer)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::{BufRead, BufReader, Cursor};
    use std::net::TcpListener;
    use std::thread;

    use sha2::{Digest, Sha256};

    fn temp_dir(tag: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("haoyue-accel-{tag}-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn write_zip(path: &Path, entries: &[(String, Vec<u8>)]) {
        let bytes = zip_bytes(entries);
        fs::write(path, bytes).unwrap();
    }

    fn zip_bytes(entries: &[(String, Vec<u8>)]) -> Vec<u8> {
        let mut cursor = Cursor::new(Vec::new());
        {
            let mut writer = zip::ZipWriter::new(&mut cursor);
            let options = zip::write::SimpleFileOptions::default()
                .compression_method(zip::CompressionMethod::Deflated);
            for (name, data) in entries {
                writer.start_file(name.as_str(), options).unwrap();
                writer.write_all(data).unwrap();
            }
            writer.finish().unwrap();
        }
        cursor.into_inner()
    }

    fn extension_entries(payload: &[u8]) -> Vec<(String, Vec<u8>)> {
        let mut entries: Vec<(String, Vec<u8>)> =
            vec![("runtimes/win-x64/native/cuda12/".into(), Vec::new())];
        for name in CUDA_REQUIRED_FILES {
            entries.push((
                format!("runtimes/win-x64/native/cuda12/{name}"),
                payload.to_vec(),
            ));
        }
        entries
    }

    /// 极简本地 HTTP 服务：按路径返回预设内容，每个连接处理一次请求后关闭（与 updates 测试同构）。
    fn serve_once(routes: Vec<(String, Vec<u8>)>) -> (String, thread::JoinHandle<()>) {
        let listener = TcpListener::bind(("127.0.0.1", 0)).unwrap();
        let port = listener.local_addr().unwrap().port();
        let base = format!("http://127.0.0.1:{port}");
        let handle = thread::spawn(move || {
            for _ in 0..routes.len() {
                let Ok((stream, _)) = listener.accept() else {
                    break;
                };
                let mut reader = BufReader::new(stream.try_clone().unwrap());
                let mut request_line = String::new();
                if reader.read_line(&mut request_line).unwrap_or(0) == 0 {
                    continue;
                }
                loop {
                    let mut line = String::new();
                    if reader.read_line(&mut line).unwrap_or(0) == 0 || line.trim().is_empty() {
                        break;
                    }
                }
                let path = request_line
                    .split_whitespace()
                    .nth(1)
                    .unwrap_or("/")
                    .to_string();
                let mut writer = stream;
                match routes.iter().find(|(route, _)| *route == path) {
                    Some((_, body)) => {
                        let header = format!(
                            "HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                            body.len()
                        );
                        let _ = writer.write_all(header.as_bytes());
                        let _ = writer.write_all(body);
                    }
                    None => {
                        let _ = writer.write_all(
                            b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n",
                        );
                    }
                }
                let _ = writer.flush();
            }
        });
        (base, handle)
    }

    #[test]
    fn safe_entry_rules_match_exact_layout() {
        for ok in [
            "runtimes/win-x64/native/cuda12/",
            "runtimes/win-x64/native/cuda12/ggml-cuda.dll",
            "runtimes/win-x64/native/cuda12/llama.dll",
            "./runtimes/win-x64/native/cuda12/mtmd.dll",
            "runtimes\\win-x64\\native\\cuda12\\ggml-base.dll",
        ] {
            assert!(is_safe_extension_entry(ok), "应允许：{ok}");
        }
        for bad in [
            "",
            "/runtimes/win-x64/native/cuda12/ggml-cuda.dll",
            "C:/runtimes/win-x64/native/cuda12/ggml-cuda.dll",
            "runtimes/win-x64/native/cuda12/../../../../evil.dll",
            "runtimes/win-x64/native/cuda12/sub/ggml-cuda.dll",
            "runtimes/win-x64/native/cuda12/readme.txt",
            "runtimes/win-x64/native/cuda12/ggml-cuda.exe",
            "runtimes/win-x64/native/avx2/llama.dll",
            "runtimes/win-x64/native/cuda12",
            "runtimes/win-x64/native/cuda12//ggml-cuda.dll",
        ] {
            assert!(!is_safe_extension_entry(bad), "应拒绝：{bad}");
        }
    }

    #[test]
    fn cuda_dir_and_installed_detection() {
        let runtime = temp_dir("detect");
        let dir = cuda_dir(&runtime);
        assert_eq!(
            dir,
            runtime
                .join("runtimes")
                .join("win-x64")
                .join("native")
                .join("cuda12")
        );
        assert!(!is_cuda_installed(&runtime));
        fs::create_dir_all(&dir).unwrap();
        fs::write(dir.join("ggml-cuda.dll"), b"x").unwrap();
        assert!(!is_cuda_installed(&runtime), "缺任一 dll 都不算安装完成");
        for name in CUDA_REQUIRED_FILES {
            fs::write(dir.join(name), b"x").unwrap();
        }
        assert!(is_cuda_installed(&runtime));
        let _ = fs::remove_dir_all(&runtime);
    }

    #[test]
    fn extract_installs_cuda_backend_files() {
        let root = temp_dir("extract");
        let runtime = root.join("runtime");
        fs::create_dir_all(&runtime).unwrap();
        let zip = root.join("ext.zip");
        let mut entries: Vec<(String, Vec<u8>)> =
            vec![("runtimes/win-x64/native/cuda12/".into(), Vec::new())];
        for name in CUDA_REQUIRED_FILES {
            entries.push((
                format!("runtimes/win-x64/native/cuda12/{name}"),
                b"cuda-bytes".to_vec(),
            ));
        }
        write_zip(&zip, &entries);

        extract_extension(&zip, &runtime).expect("合法扩展包应解压成功");
        assert!(is_cuda_installed(&runtime));
        let cuda = cuda_dir(&runtime);
        assert_eq!(fs::read(cuda.join("ggml-cuda.dll")).unwrap(), b"cuda-bytes");
        assert_eq!(
            read_zip_entry(&zip, "runtimes/win-x64/native/cuda12/llama.dll").unwrap(),
            b"cuda-bytes"
        );
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn extract_rejects_traversal_and_incomplete_archives() {
        let root = temp_dir("reject");
        let runtime = root.join("runtime");
        fs::create_dir_all(&runtime).unwrap();

        // 穿越条目：解压前即被拒绝，且不写出任何文件。
        let evil = root.join("evil.zip");
        write_zip(
            &evil,
            &[
                (
                    "runtimes/win-x64/native/cuda12/ggml-cuda.dll".into(),
                    b"x".to_vec(),
                ),
                (
                    "runtimes/win-x64/native/cuda12/../../evil.dll".into(),
                    b"bad".to_vec(),
                ),
            ],
        );
        let error = extract_extension(&evil, &runtime).unwrap_err();
        assert!(error.contains("非法条目"), "实际错误：{error}");
        assert!(!root.join("evil.dll").exists());
        assert!(!cuda_dir(&runtime).join("ggml-cuda.dll").exists());

        // 缺少 ggml-cuda.dll 的包被拒绝。
        let incomplete = root.join("incomplete.zip");
        write_zip(
            &incomplete,
            &[(
                "runtimes/win-x64/native/cuda12/llama.dll".into(),
                b"x".to_vec(),
            )],
        );
        let error = extract_extension(&incomplete, &runtime).unwrap_err();
        assert!(error.contains("ggml-cuda.dll"), "实际错误：{error}");

        // 非 zip 文件给出可读错误。
        let not_zip = root.join("bad.zip");
        fs::write(&not_zip, b"not a zip").unwrap();
        let error = extract_extension(&not_zip, &runtime).unwrap_err();
        assert!(error.contains("zip"), "实际错误：{error}");

        let _ = fs::remove_dir_all(&root);
    }

    /// 本地假 Release 端到端：取 SHA256SUMS → 下载扩展 zip → 校验摘要 → 解压到 Runtime → 清理临时包。
    #[test]
    fn install_extension_end_to_end_against_local_release_server() {
        let version = "1.4.0";
        let filename = updates::cuda_extension_name(version);
        let zip_data = zip_bytes(&extension_entries(b"cuda-e2e-bytes"));
        let digest = hex::encode(Sha256::digest(&zip_data));
        let sums = format!("{digest}  {filename}\n").into_bytes();
        let (base, server) = serve_once(vec![
            ("/SHA256SUMS.txt".into(), sums),
            (format!("/{filename}"), zip_data.clone()),
        ]);

        let root = temp_dir("e2e");
        let runtime = root.join("runtime");
        let downloads = root.join("accel");
        fs::create_dir_all(&runtime).unwrap();
        assert!(!is_cuda_installed(&runtime));

        let mut progress: Vec<(u64, Option<u64>)> = Vec::new();
        let ext_url = format!("{base}/{filename}");
        let sums_url = format!("{base}/SHA256SUMS.txt");
        let anchors = updates::DigestAnchors::default();
        let zip_path = download_extension_blocking(
            updates::DownloadOptions {
                installer_url: &ext_url,
                checksums_url: &sums_url,
                anchors: &anchors,
                mirrors: &[],
                dest_dir: &downloads,
                filename: &filename,
            },
            &mut |transferred, total| progress.push((transferred, total)),
            &|| false,
        )
        .expect("校验通过应成功下载扩展包");
        assert_eq!(zip_path, downloads.join(&filename));
        assert_eq!(fs::read(&zip_path).unwrap(), zip_data);
        assert!(!downloads.join(format!("{filename}.part")).exists());
        assert!(
            progress.last() == Some(&(zip_data.len() as u64, Some(zip_data.len() as u64))),
            "进度应到达总长度：{:?}",
            progress.last()
        );

        finish_extension_zip(&zip_path, &runtime).expect("合法扩展包应安装成功");
        assert!(is_cuda_installed(&runtime));
        let cuda = cuda_dir(&runtime);
        for name in CUDA_REQUIRED_FILES {
            assert_eq!(fs::read(cuda.join(name)).unwrap(), b"cuda-e2e-bytes");
        }
        assert!(!zip_path.exists(), "安装完成后应删除临时扩展包");

        let _ = fs::remove_dir_all(&root);
        server.join().unwrap();
    }

    /// 摘要不匹配：拒绝落盘、不写入任何 CUDA 文件，且不残留 .part。
    #[test]
    fn install_extension_rejects_checksum_mismatch_and_keeps_runtime_clean() {
        let version = "1.4.0";
        let filename = updates::cuda_extension_name(version);
        let zip_data = zip_bytes(&extension_entries(b"tampered"));
        let wrong_digest = "0".repeat(64);
        let sums = format!("{wrong_digest}  {filename}\n").into_bytes();
        let (base, server) = serve_once(vec![
            ("/SHA256SUMS.txt".into(), sums),
            (format!("/{filename}"), zip_data),
        ]);

        let root = temp_dir("e2e-bad");
        let runtime = root.join("runtime");
        let downloads = root.join("accel");
        fs::create_dir_all(&runtime).unwrap();

        let ext_url = format!("{base}/{filename}");
        let sums_url = format!("{base}/SHA256SUMS.txt");
        let anchors = updates::DigestAnchors::default();
        let error = download_extension_blocking(
            updates::DownloadOptions {
                installer_url: &ext_url,
                checksums_url: &sums_url,
                anchors: &anchors,
                mirrors: &[],
                dest_dir: &downloads,
                filename: &filename,
            },
            &mut |_, _| {},
            &|| false,
        )
        .expect_err("摘要不匹配必须拒绝");
        assert!(matches!(error, DownloadError::Failed(_)), "实际：{error:?}");
        assert!(!downloads.join(&filename).exists());
        assert!(!downloads.join(format!("{filename}.part")).exists());
        assert!(!is_cuda_installed(&runtime));
        assert!(!cuda_dir(&runtime).exists());

        let _ = fs::remove_dir_all(&root);
        server.join().unwrap();
    }

    /// Release 解析只为受信任仓库地址的扩展包赋值；不可信地址视为未提供（仅 CPU）。
    #[test]
    fn release_info_picks_trusted_cuda_extension_asset_only() {
        let trusted = "https://github.com/Laogaodhck/haoyue/releases/download/v1.4.0/Haoyue-Cuda12-Extension-1.4.0-win-x64.zip";
        let release = serde_json::json!({
            "tag_name": "v1.4.0",
            "html_url": "https://github.com/Laogaodhck/haoyue/releases/tag/v1.4.0",
            "assets": [
                {
                    "name": "Haoyue-Cuda12-Extension-1.4.0-win-x64.zip",
                    "size": 223_888_000u64,
                    "browser_download_url": trusted
                },
                {
                    "name": "SHA256SUMS.txt",
                    "size": 512u64,
                    "browser_download_url": "https://github.com/Laogaodhck/haoyue/releases/download/v1.4.0/SHA256SUMS.txt"
                }
            ]
        });
        let info = updates::extract_release_info(&release).expect("合法 Release 应解析成功");
        assert_eq!(info.cuda_extension_url.as_deref(), Some(trusted));
        assert_eq!(info.cuda_extension_size, Some(223_888_000));
        assert!(info.checksums_url.is_some());

        let untrusted = serde_json::json!({
            "tag_name": "v1.4.0",
            "assets": [
                {
                    "name": "Haoyue-Cuda12-Extension-1.4.0-win-x64.zip",
                    "size": 1u64,
                    "browser_download_url": "https://evil.example.com/Haoyue-Cuda12-Extension-1.4.0-win-x64.zip"
                }
            ]
        });
        let info = updates::extract_release_info(&untrusted).expect("Release 本身仍可解析");
        assert!(info.cuda_extension_url.is_none(), "不可信下载地址必须忽略");
        assert!(info.cuda_extension_size.is_none());
    }

    /// 移除扩展只删除 `cuda12/` 目录，保留 CPU 后端文件；重复移除保持幂等。
    #[test]
    fn remove_cuda_files_only_deletes_cuda_dir() {
        let root = temp_dir("remove");
        let runtime = root.join("runtime");
        let cpu_native = runtime.join("runtimes/win-x64/native/avx2/llama.dll");
        fs::create_dir_all(cpu_native.parent().unwrap()).unwrap();
        fs::write(&cpu_native, b"cpu").unwrap();
        let zip = root.join("ext.zip");
        write_zip(&zip, &extension_entries(b"cuda"));
        extract_extension(&zip, &runtime).unwrap();
        assert!(is_cuda_installed(&runtime));

        remove_cuda_files(&runtime).expect("移除应成功");
        assert!(!is_cuda_installed(&runtime));
        assert!(!cuda_dir(&runtime).exists());
        assert_eq!(
            fs::read(&cpu_native).unwrap(),
            b"cpu",
            "CPU 后端文件不应受影响"
        );
        remove_cuda_files(&runtime).expect("重复移除应幂等");
        let _ = fs::remove_dir_all(&root);
    }

    fn local_import_release(
        version: &str,
        checksums_url: String,
        checksums_sha256: Option<String>,
        cuda_sha256: Option<String>,
    ) -> updates::ReleaseInfo {
        let filename = updates::cuda_extension_name(version);
        updates::ReleaseInfo {
            version: version.to_string(),
            release_url: format!("https://github.com/Laogaodhck/haoyue/releases/tag/v{version}"),
            release_notes: None,
            release_date: None,
            installer_name: updates::rust_installer_name(version),
            installer_url: None,
            installer_sha256: None,
            checksums_url: Some(checksums_url),
            checksums_sha256,
            cuda_extension_url: Some(format!(
                "https://github.com/Laogaodhck/haoyue/releases/download/v{version}/{filename}"
            )),
            cuda_extension_size: None,
            cuda_extension_sha256: cuda_sha256,
        }
    }

    /// 本地导入：官方 SHA-256 校验通过 → 解压安装 → 保留用户原始 zip 文件。
    #[test]
    fn local_import_verifies_checksum_and_keeps_source_zip() {
        let version = "1.4.0";
        let filename = updates::cuda_extension_name(version);
        let zip_data = zip_bytes(&extension_entries(b"local-import-bytes"));
        let digest = hex::encode(Sha256::digest(&zip_data));
        let sums = format!("{digest}  {filename}\n").into_bytes();
        let sums_digest = hex::encode(Sha256::digest(&sums));
        let (base, server) = serve_once(vec![("/SHA256SUMS.txt".into(), sums)]);

        let root = temp_dir("local-import");
        let runtime = root.join("runtime");
        let source = root.join("downloaded").join(&filename);
        fs::create_dir_all(source.parent().unwrap()).unwrap();
        fs::write(&source, &zip_data).unwrap();
        let release = local_import_release(
            version,
            format!("{base}/SHA256SUMS.txt"),
            Some(sums_digest),
            Some(digest),
        );
        verify_and_install_local_zip(&source, &runtime, &release, &[]).expect("本地导入应成功");
        assert!(is_cuda_installed(&runtime));
        let cuda = cuda_dir(&runtime);
        for name in CUDA_REQUIRED_FILES {
            assert_eq!(fs::read(cuda.join(name)).unwrap(), b"local-import-bytes");
        }
        assert_eq!(fs::read(&source).unwrap(), zip_data, "不得删除用户原始 zip");
        let _ = fs::remove_dir_all(&root);
        server.join().unwrap();
    }

    /// 本地导入：摘要不匹配必须拒绝，且不写入任何 CUDA 文件、保留原始 zip。
    #[test]
    fn local_import_rejects_checksum_mismatch() {
        let version = "1.4.0";
        let filename = updates::cuda_extension_name(version);
        let zip_data = zip_bytes(&extension_entries(b"local-import-bytes"));
        let wrong_digest = "0".repeat(64);
        let sums = format!("{wrong_digest}  {filename}\n").into_bytes();
        let sums_digest = hex::encode(Sha256::digest(&sums));
        let (base, server) = serve_once(vec![("/SHA256SUMS.txt".into(), sums)]);

        let root = temp_dir("local-import-bad");
        let runtime = root.join("runtime");
        let source = root.join(&filename);
        fs::write(&source, &zip_data).unwrap();
        let release = local_import_release(
            version,
            format!("{base}/SHA256SUMS.txt"),
            Some(sums_digest),
            None,
        );
        let error = verify_and_install_local_zip(&source, &runtime, &release, &[]).unwrap_err();
        assert!(error.contains("SHA-256 校验失败"), "实际错误：{error}");
        assert!(!is_cuda_installed(&runtime));
        assert!(!cuda_dir(&runtime).exists());
        assert!(source.exists(), "校验失败不应删除用户原始文件");
        let _ = fs::remove_dir_all(&root);
        server.join().unwrap();
    }

    /// 本地导入：即使文件摘要匹配，非 zip 内容也必须在解压阶段被拒绝并清理残留目录。
    #[test]
    fn local_import_rejects_corrupt_zip_after_checksum_pass() {
        let version = "1.4.0";
        let filename = updates::cuda_extension_name(version);
        let corrupt = b"this is not a zip archive".to_vec();
        let digest = hex::encode(Sha256::digest(&corrupt));
        let sums = format!("{digest}  {filename}\n").into_bytes();
        let sums_digest = hex::encode(Sha256::digest(&sums));
        let (base, server) = serve_once(vec![("/SHA256SUMS.txt".into(), sums)]);

        let root = temp_dir("local-import-corrupt");
        let runtime = root.join("runtime");
        let source = root.join(&filename);
        fs::write(&source, &corrupt).unwrap();
        let release = local_import_release(
            version,
            format!("{base}/SHA256SUMS.txt"),
            Some(sums_digest),
            Some(digest),
        );
        let error = verify_and_install_local_zip(&source, &runtime, &release, &[]).unwrap_err();
        assert!(error.contains("不是有效的 zip"), "实际错误：{error}");
        assert!(!is_cuda_installed(&runtime));
        assert!(
            !cuda_dir(&runtime).exists(),
            "解压失败后不应残留 cuda12 目录"
        );
        assert!(source.exists(), "原始文件应保留");
        let _ = fs::remove_dir_all(&root);
        server.join().unwrap();
    }
}
