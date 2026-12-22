//! 项目工具：Git 概览/历史/分支/推送/工作树、安全快扫、补丁回退、打开终端。
//!
//! 与 `src/main/project-tools.ts` 行为对齐（同样的 git 参数、解析格式与错误文案）。

use std::collections::HashSet;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};
use std::sync::OnceLock;

use regex::Regex;
use serde_json::json;

use crate::models::{
    GitBranchCreateResult, GitCommit, GitHistory, GitOverview, GitPushResult, GitWorktreeEntry,
    GitWorktreesResult, RevertDiffFailure, RevertDiffItem, RevertDiffsResult, SecurityFinding,
    SecurityScanResult,
};
use crate::util::extension_lower;

const GIT_MAX_BUFFER: usize = 8 * 1024 * 1024;
const SCAN_MAX_FILES: usize = 2000;
const SCAN_MAX_FILE_BYTES: u64 = 512 * 1024;
const SCAN_MAX_FINDINGS: usize = 500;

fn strip_verbatim(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let text = path.to_string_lossy().to_string();
        if let Some(rest) = text.strip_prefix(r"\\?\UNC\") {
            return PathBuf::from(format!(r"\\{rest}"));
        }
        if let Some(rest) = text.strip_prefix(r"\\?\") {
            return PathBuf::from(rest);
        }
    }
    path
}

/// 工作区目录校验：必须存在且是目录（规范化后返回，便于后续越界校验）。
pub fn workspace_directory(path: &str) -> Result<PathBuf, String> {
    let canonical = fs::canonicalize(path).map_err(|error| error.to_string())?;
    let directory = strip_verbatim(canonical);
    let info = fs::metadata(&directory).map_err(|error| error.to_string())?;
    if !info.is_dir() {
        return Err(format!(
            "Workspace is not a directory: {}",
            directory.display()
        ));
    }
    Ok(directory)
}

fn no_window(command: &mut Command) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;
        command.creation_flags(CREATE_NO_WINDOW);
    }
    let _ = command;
}

fn git(directory: &Path, args: &[&str]) -> Result<String, String> {
    // core.quotepath=off：Windows 默认把非 ASCII 文件名转成八进制转义，中文路径会乱码。
    let mut command = Command::new("git");
    command
        .arg("-c")
        .arg("core.quotepath=off")
        .args(args)
        .current_dir(directory)
        .stdin(Stdio::null());
    no_window(&mut command);
    let output = command.output().map_err(|error| error.to_string())?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if !stderr.is_empty() && stderr.len() <= GIT_MAX_BUFFER {
            return Err(stderr);
        }
        let stdout = String::from_utf8_lossy(&output.stdout).trim().to_string();
        if !stdout.is_empty() {
            return Err(stdout);
        }
        return Err(format!(
            "git {} 失败（退出码 {:?}）",
            args.join(" "),
            output.status.code()
        ));
    }
    let stdout = String::from_utf8_lossy(&output.stdout).to_string();
    Ok(stdout.trim_end().to_string())
}

fn friendly_git_error(message: &str) -> String {
    let lower = message.to_lowercase();
    if lower.contains("not a git repository") {
        "当前目录没有 Git 仓库信息".into()
    } else {
        message.to_string()
    }
}

// ---------------------------------------------------------------------------
// 日志 / 工作树解析（纯函数）
// ---------------------------------------------------------------------------

pub fn parse_git_log(output: &str) -> Vec<GitCommit> {
    output
        .split('\x1e')
        .map(str::trim)
        .filter(|entry| !entry.is_empty())
        .map(|entry| {
            let parts: Vec<&str> = entry.split('\x1f').collect();
            let hash = parts.first().copied().unwrap_or("").to_string();
            let short_hash = parts.get(1).copied().unwrap_or("").to_string();
            let author = parts.get(2).copied().unwrap_or("").to_string();
            let authored_at = parts.get(3).copied().unwrap_or("").to_string();
            let subject = parts
                .get(4..)
                .map(|rest| rest.join("\x1f"))
                .unwrap_or_default();
            GitCommit {
                hash,
                short_hash,
                author,
                authored_at,
                subject,
            }
        })
        .filter(|commit| !commit.hash.is_empty())
        .collect()
}

fn looks_absolute_like(path: &str) -> bool {
    path.starts_with('/') || {
        let bytes = path.as_bytes();
        bytes.len() >= 2
            && bytes[0].is_ascii_alphabetic()
            && (bytes[1] == b':' || bytes[1] == b'\\' || bytes[1] == b'/')
    }
}

pub fn parse_git_worktrees(output: &str, repository_root: &Path) -> Vec<GitWorktreeEntry> {
    let mut entries = Vec::new();
    for block in output.split("\n\n") {
        let lines: Vec<&str> = block
            .lines()
            .map(|line| line.trim_end_matches('\r'))
            .collect();
        let Some(worktree_line) = lines.iter().find(|line| line.starts_with("worktree ")) else {
            continue;
        };
        let mut path = worktree_line["worktree ".len()..].to_string();
        if !looks_absolute_like(&path) {
            // porcelain 模式相对路径以仓库根为基准
            path = repository_root.join(path).to_string_lossy().to_string();
        }
        let branch = lines
            .iter()
            .find(|line| line.starts_with("branch "))
            .map(|line| line["branch refs/heads/".len().min(line.len())..].to_string())
            .unwrap_or_default();
        let head = lines
            .iter()
            .find(|line| line.starts_with("HEAD "))
            .map(|line| line["HEAD ".len()..].chars().take(7).collect::<String>());
        entries.push(GitWorktreeEntry {
            path,
            branch,
            head,
            bare: lines.contains(&"bare"),
        });
    }
    entries
}

/// 把补丁路径规范化成 git 认识的 `a/…` `b/…` 形式，并统一换行。
pub fn normalize_diff_for_git(diff: &str) -> String {
    fn header_re() -> &'static Regex {
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new(r"(?m)^([+-]{3} [ab])[/\\](.*)$").unwrap())
    }
    let unified = diff.replace("\r\n", "\n");
    let normalized = header_re().replace_all(&unified, |caps: &regex::Captures| {
        let prefix = caps.get(1).map(|m| m.as_str()).unwrap_or("");
        let file_path = caps
            .get(2)
            .map(|m| m.as_str())
            .unwrap_or("")
            .replace('\\', "/");
        format!("{prefix}/{file_path}")
    });
    let mut result = normalized.to_string();
    if !result.ends_with('\n') {
        result.push('\n');
    }
    result
}

// ---------------------------------------------------------------------------
// Git 概览 / 历史 / 分支 / 推送 / 工作树
// ---------------------------------------------------------------------------

pub fn get_git_overview(path: &str) -> Result<GitOverview, String> {
    let directory = workspace_directory(path)?;
    let root = git(&directory, &["rev-parse", "--show-toplevel"]);
    match root {
        Ok(root) => {
            let branch = git(&directory, &["branch", "--show-current"]).unwrap_or_default();
            let status = git(&directory, &["status", "--short"]).unwrap_or_default();
            let unstaged = git(
                &directory,
                &["diff", "--no-ext-diff", "--no-color", "--unified=3"],
            )
            .unwrap_or_default();
            let staged = git(
                &directory,
                &[
                    "diff",
                    "--cached",
                    "--no-ext-diff",
                    "--no-color",
                    "--unified=3",
                ],
            )
            .unwrap_or_default();
            let status_lines: Vec<String> = if status.is_empty() {
                Vec::new()
            } else {
                status
                    .split('\n')
                    .map(|line| line.trim_end_matches('\r').to_string())
                    .collect()
            };
            let mut diffs: Vec<String> = Vec::new();
            if !staged.is_empty() {
                diffs.push(format!("# Staged changes\n{staged}"));
            }
            if !unstaged.is_empty() {
                diffs.push(format!("# Working tree changes\n{unstaged}"));
            }
            Ok(GitOverview {
                is_repository: true,
                root,
                branch: if branch.is_empty() {
                    "detached HEAD".into()
                } else {
                    branch
                },
                status: status_lines,
                diff: diffs.join("\n\n"),
                error: None,
            })
        }
        Err(error) => Ok(GitOverview {
            is_repository: false,
            root: directory.to_string_lossy().to_string(),
            branch: String::new(),
            status: Vec::new(),
            diff: String::new(),
            error: Some(friendly_git_error(&error)),
        }),
    }
}

pub fn get_git_history(path: &str) -> Result<GitHistory, String> {
    let directory = workspace_directory(path)?;
    match git(
        &directory,
        &[
            "log",
            "-n",
            "100",
            "--date=iso-strict",
            "--pretty=format:%H%x1f%h%x1f%an%x1f%aI%x1f%s%x1e",
        ],
    ) {
        Ok(output) => Ok(GitHistory {
            commits: parse_git_log(&output),
            error: None,
        }),
        Err(error) => Ok(GitHistory {
            commits: Vec::new(),
            error: Some(friendly_git_error(&error)),
        }),
    }
}

fn invalid_branch_re() -> &'static Regex {
    static RE: OnceLock<Regex> = OnceLock::new();
    RE.get_or_init(|| Regex::new(r"[\s~^:?*\[\]\\]").unwrap())
}

pub fn create_git_branch(path: &str, name: &str) -> Result<GitBranchCreateResult, String> {
    let directory = workspace_directory(path)?;
    let branch = name.trim();
    if branch.is_empty() {
        return Ok(GitBranchCreateResult {
            ok: false,
            branch: String::new(),
            error: Some("分支名不能为空".into()),
        });
    }
    if branch.contains("..") || invalid_branch_re().is_match(branch) || branch.starts_with('-') {
        return Ok(GitBranchCreateResult {
            ok: false,
            branch: String::new(),
            error: Some("分支名包含非法字符".into()),
        });
    }
    match git(&directory, &["checkout", "-b", branch]) {
        Ok(_) => Ok(GitBranchCreateResult {
            ok: true,
            branch: branch.to_string(),
            error: None,
        }),
        Err(error) => Ok(GitBranchCreateResult {
            ok: false,
            branch: branch.to_string(),
            error: Some(friendly_git_error(&error)),
        }),
    }
}

pub fn push_git_branch(path: &str, force_with_lease: bool) -> Result<GitPushResult, String> {
    let directory = workspace_directory(path)?;
    let current = match git(&directory, &["branch", "--show-current"]) {
        Ok(value) => value.trim().to_string(),
        Err(error) => {
            return Ok(GitPushResult {
                ok: false,
                error: Some(friendly_git_error(&error)),
            });
        }
    };
    if current.is_empty() {
        return Ok(GitPushResult {
            ok: false,
            error: Some("当前处于 detached HEAD，无法推送".into()),
        });
    }
    let mut args = vec!["push", "-u", "origin", current.as_str()];
    if force_with_lease {
        args.push("--force-with-lease");
    }
    match git(&directory, &args) {
        Ok(_) => Ok(GitPushResult {
            ok: true,
            error: None,
        }),
        Err(error) => Ok(GitPushResult {
            ok: false,
            error: Some(friendly_git_error(&error)),
        }),
    }
}

pub fn get_git_worktrees(path: &str) -> Result<GitWorktreesResult, String> {
    let directory = workspace_directory(path)?;
    match git(&directory, &["worktree", "list", "--porcelain"]) {
        Ok(output) => Ok(GitWorktreesResult {
            worktrees: parse_git_worktrees(&output, &directory),
            error: None,
        }),
        Err(error) => Ok(GitWorktreesResult {
            worktrees: Vec::new(),
            error: Some(friendly_git_error(&error)),
        }),
    }
}

// ---------------------------------------------------------------------------
// 安全快扫（三层渐进式扫描的第一层：密钥与敏感信息快扫）
// ---------------------------------------------------------------------------

const SCAN_SKIP_DIRS: &[&str] = &[
    ".git",
    "node_modules",
    "dist",
    "build",
    "out",
    ".venv",
    "venv",
    ".idea",
    ".vscode",
];
const SCAN_SKIP_EXT: &[&str] = &[
    ".png", ".jpg", ".jpeg", ".gif", ".ico", ".pdf", ".zip", ".exe", ".dll", ".bin", ".woff",
    ".woff2", ".ttf", ".icns",
];

struct SecretPattern {
    kind: &'static str,
    severity: &'static str,
    regex: Regex,
}

fn secret_patterns() -> &'static [SecretPattern] {
    static PATTERNS: OnceLock<Vec<SecretPattern>> = OnceLock::new();
    PATTERNS.get_or_init(|| {
        vec![
            SecretPattern {
                kind: "AWS 访问密钥",
                severity: "high",
                regex: Regex::new(r"\bAKIA[0-9A-Z]{16}\b").unwrap(),
            },
            SecretPattern {
                kind: "私钥内容",
                severity: "high",
                regex: Regex::new(r"-----BEGIN (?:RSA|EC|OPENSSH|DSA|PGP) PRIVATE KEY-----").unwrap(),
            },
            SecretPattern {
                kind: "口令赋值",
                severity: "medium",
                regex: Regex::new(r#"(?i)\b(?:password|passwd|pwd)\s*[=:]\s*[^\s"'`]+"#).unwrap(),
            },
            SecretPattern {
                kind: "API 密钥/令牌",
                severity: "medium",
                regex: Regex::new(
                    r#"(?i)\b(?:api[_-]?key|apikey|secret|token|access[_-]?token)\s*[=:]\s*['"][0-9A-Za-z_-]{16,}['"]"#,
                )
                .unwrap(),
            },
        ]
    })
}

fn collect_scan_files(directory: &Path, files: &mut Vec<PathBuf>) {
    if files.len() >= SCAN_MAX_FILES {
        return;
    }
    let Ok(entries) = fs::read_dir(directory) else {
        return;
    };
    for entry in entries.flatten() {
        if files.len() >= SCAN_MAX_FILES {
            return;
        }
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with('.') && name != ".env" {
            continue;
        }
        let Ok(file_type) = entry.file_type() else {
            continue;
        };
        if file_type.is_symlink() {
            continue;
        }
        let full = entry.path();
        if file_type.is_dir() {
            if SCAN_SKIP_DIRS.contains(&name.as_str()) {
                continue;
            }
            collect_scan_files(&full, files);
            continue;
        }
        if !file_type.is_file() {
            continue;
        }
        let extension = extension_lower(Path::new(&name));
        if SCAN_SKIP_EXT.contains(&extension.as_str()) {
            continue;
        }
        let Ok(metadata) = entry.metadata() else {
            continue;
        };
        if metadata.len() == 0 || metadata.len() > SCAN_MAX_FILE_BYTES {
            continue;
        }
        files.push(full);
    }
}

pub fn scan_for_secrets(path: &str) -> Result<SecurityScanResult, String> {
    let directory = workspace_directory(path)?;
    let mut files: Vec<PathBuf> = Vec::new();
    collect_scan_files(&directory, &mut files);
    let scanned_files = files.len();
    let mut findings: Vec<SecurityFinding> = Vec::new();
    'outer: for file in &files {
        let Ok(bytes) = fs::read(file) else {
            continue;
        };
        let text = String::from_utf8_lossy(&bytes);
        for pattern in secret_patterns() {
            for found in pattern.regex.find_iter(&text) {
                let line = text[..found.start()].matches('\n').count() + 1;
                findings.push(SecurityFinding {
                    file: file.to_string_lossy().to_string(),
                    line,
                    kind: pattern.kind.to_string(),
                    severity: pattern.severity.to_string(),
                });
                if findings.len() >= SCAN_MAX_FINDINGS {
                    break 'outer;
                }
            }
        }
    }
    Ok(SecurityScanResult {
        findings,
        scanned_files,
        error: None,
    })
}

// ---------------------------------------------------------------------------
// 在系统终端中打开项目目录
// ---------------------------------------------------------------------------

fn spawn_detached(command: &str, args: &[&str], cwd: &Path) -> Result<(), String> {
    let mut cmd = Command::new(command);
    cmd.args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        unsafe {
            cmd.pre_exec(|| {
                libc_setsid();
                Ok(())
            });
        }
    }
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // 与 Node detached:true 对齐：独立进程组 + 脱离控制台。
        const DETACHED_PROCESS: u32 = 0x0000_0008;
        const CREATE_NEW_PROCESS_GROUP: u32 = 0x0000_0200;
        cmd.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
    }
    let mut child = cmd.spawn().map_err(|error| error.to_string())?;
    // 不等待子进程：让它自己在终端窗口里跑（关闭句柄即可，不 kill）。
    let _ = &mut child;
    Ok(())
}

#[cfg(unix)]
fn libc_setsid() {
    // 不引入 libc 依赖：通过 extern "C" 直接调用 setsid（POSIX 标准符号）。
    extern "C" {
        fn setsid() -> i32;
    }
    unsafe {
        setsid();
    }
}

pub fn open_project_terminal(path: &str) -> Result<(), String> {
    let directory = workspace_directory(path)?;
    let directory_text = directory.to_string_lossy().to_string();
    if cfg!(target_os = "windows") {
        if spawn_detached("wt.exe", &["-d", &directory_text], &directory).is_ok() {
            return Ok(());
        }
        let escaped = directory_text.replace('\'', "''");
        return spawn_detached(
            "powershell.exe",
            &[
                "-NoExit",
                "-Command",
                &format!("Set-Location -LiteralPath '{escaped}'"),
            ],
            &directory,
        );
    }
    if cfg!(target_os = "macos") {
        return spawn_detached("open", &["-a", "Terminal", &directory_text], &directory);
    }
    let terminals: [(&str, Vec<&str>); 3] = [
        (
            "x-terminal-emulator",
            vec!["--working-directory", &directory_text],
        ),
        (
            "gnome-terminal",
            vec!["--working-directory", &directory_text],
        ),
        ("konsole", vec!["--workdir", &directory_text]),
    ];
    let mut last_error = String::new();
    for (command, args) in &terminals {
        match spawn_detached(command, args, &directory) {
            Ok(()) => return Ok(()),
            Err(error) => last_error = error,
        }
    }
    Err(if last_error.is_empty() {
        "No supported terminal found".to_string()
    } else {
        last_error
    })
}

// ---------------------------------------------------------------------------
// 补丁回退（file_diff 事件反向应用）
// ---------------------------------------------------------------------------

fn resolve_lexical(directory: &Path, file_path: &str) -> PathBuf {
    let raw = Path::new(file_path);
    let combined = if raw.is_absolute() {
        raw.to_path_buf()
    } else {
        directory.join(raw)
    };
    let mut normalized = PathBuf::new();
    for component in combined.components() {
        match component {
            Component::CurDir => {}
            Component::ParentDir => {
                normalized.pop();
            }
            other => normalized.push(other.as_os_str()),
        }
    }
    normalized
}

fn same_path(left: &str, right: &str) -> bool {
    if cfg!(windows) {
        left.to_lowercase() == right.to_lowercase()
    } else {
        left == right
    }
}

/// 补丁来自 agent 生成的内容（file_diff 事件），必须假定可能被注入越界路径：
/// 目标路径解析后必须落在工作区内。
fn resolve_patch_target(directory: &Path, file_path: &str) -> Result<PathBuf, String> {
    let target = resolve_lexical(directory, file_path);
    let workspace = directory.to_string_lossy().to_string();
    let target_text = target.to_string_lossy().to_string();
    let workspace_with_sep = if workspace.ends_with(std::path::MAIN_SEPARATOR) {
        workspace.clone()
    } else {
        format!("{workspace}{}", std::path::MAIN_SEPARATOR)
    };
    if same_path(&target_text, &workspace)
        || target_text
            .to_lowercase()
            .starts_with(&workspace_with_sep.to_lowercase())
    {
        Ok(target)
    } else {
        Err(format!("补丁路径越出工作区，已拒绝：{file_path}"))
    }
}

fn created_file_marker_matches(diff: &str) -> bool {
    fn marker_re() -> &'static Regex {
        static RE: OnceLock<Regex> = OnceLock::new();
        RE.get_or_init(|| Regex::new(r"@@ -[01],0 \+").unwrap())
    }
    marker_re().is_match(diff)
}

fn cleanup_new_file_if_empty(directory: &Path, patch: &RevertDiffItem) {
    if !created_file_marker_matches(&patch.diff) {
        return;
    }
    if let Ok(target) = resolve_patch_target(directory, &patch.file_path)
        && let Ok(metadata) = fs::metadata(&target)
        && metadata.is_file()
        && metadata.len() == 0
    {
        let _ = fs::remove_file(&target);
    }
}

fn apply_patch_reverse(directory: &Path, patch: &RevertDiffItem) -> Result<(), String> {
    let normalized_diff = normalize_diff_for_git(&patch.diff);
    // 预先校验补丁声明的目标路径；真正的越界防护仍由 git 自身边界检查兜底。
    resolve_patch_target(directory, &patch.file_path)?;
    let mut command = Command::new("git");
    command
        .args(["apply", "--reverse", "--whitespace=nowarn"])
        .current_dir(directory)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    no_window(&mut command);
    let mut child = command
        .spawn()
        .map_err(|error| format!("ENOENT: {error}"))?;
    if let Some(mut stdin) = child.stdin.take() {
        let _ = stdin.write_all(normalized_diff.as_bytes());
    }
    let output = child
        .wait_with_output()
        .map_err(|error| error.to_string())?;
    if output.status.success() {
        cleanup_new_file_if_empty(directory, patch);
        Ok(())
    } else {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        if !stderr.is_empty() {
            Err(stderr)
        } else {
            Err(format!(
                "git apply failed with exit code {:?}",
                output.status.code()
            ))
        }
    }
}

pub fn revert_file_diffs(workspace_path: &str, patches: &[RevertDiffItem]) -> RevertDiffsResult {
    let directory = match workspace_directory(workspace_path) {
        Ok(directory) => directory,
        Err(error) => {
            return RevertDiffsResult {
                reverted: Vec::new(),
                failed: vec![RevertDiffFailure {
                    file_path: workspace_path.to_string(),
                    reason: error,
                }],
            };
        }
    };

    // 逆时间顺序回退：最新的编辑先撤销。
    let mut reverted_order: Vec<String> = Vec::new();
    let mut reverted_set: HashSet<String> = HashSet::new();
    let mut failed_order: Vec<(String, String)> = Vec::new();

    for patch in patches.iter().rev() {
        if patch.diff.trim().is_empty() {
            continue;
        }
        match apply_patch_reverse(&directory, patch) {
            Ok(()) => {
                if reverted_set.insert(patch.file_path.clone()) {
                    reverted_order.push(patch.file_path.clone());
                }
            }
            Err(raw) => {
                let reason = if raw.to_lowercase().contains("enoent") {
                    "系统未安装或未配置 Git".to_string()
                } else {
                    raw
                };
                if let Some(existing) = failed_order
                    .iter_mut()
                    .find(|(file_path, _)| file_path == &patch.file_path)
                {
                    existing.1 = reason;
                } else {
                    failed_order.push((patch.file_path.clone(), reason));
                }
            }
        }
    }

    let reverted = reverted_order
        .into_iter()
        .filter(|file_path| !failed_order.iter().any(|(failed, _)| failed == file_path))
        .collect();
    let failed = failed_order
        .into_iter()
        .map(|(file_path, reason)| RevertDiffFailure { file_path, reason })
        .collect();
    RevertDiffsResult { reverted, failed }
}

/// 供命令层复用的 JSON 便捷路径：与 TS 相同，`forceWithLease` 映射补丁回退结果。
#[allow(dead_code)]
pub fn revert_result_to_json(result: &RevertDiffsResult) -> serde_json::Value {
    json!({ "reverted": result.reverted, "failed": result.failed })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn parses_git_log_records() {
        let output = "abc\u{1f}abc1234\u{1f}张三\u{1f}2026-01-01T00:00:00+08:00\u{1f}提交：含\u{1f}分隔符\u{1e}def\u{1f}def5678\u{1f}李四\u{1f}2026-01-02T00:00:00+08:00\u{1f}第二笔\u{1e}";
        let commits = parse_git_log(output);
        assert_eq!(commits.len(), 2);
        assert_eq!(commits[0].hash, "abc");
        assert_eq!(commits[0].subject, "提交：含\u{1f}分隔符");
        assert_eq!(commits[1].short_hash, "def5678");
    }

    #[test]
    fn parses_worktrees_with_relative_and_bare() {
        let output = "worktree /repo\nHEAD 1234567890abcdef\nbranch refs/heads/main\n\nworktree ../wt-feat\nHEAD abcdef1234567890\ndetached\n\nworktree /bare.git\nbare\n";
        let entries = parse_git_worktrees(output, Path::new("/repo"));
        assert_eq!(entries.len(), 3);
        assert_eq!(entries[0].path, "/repo");
        assert_eq!(entries[0].branch, "main");
        assert_eq!(entries[0].head.as_deref(), Some("1234567"));
        assert!(entries[1].path.ends_with("wt-feat"));
        assert!(entries[2].bare);
        assert_eq!(entries[2].branch, "");
    }

    #[test]
    fn normalizes_diff_headers_and_newlines() {
        let diff = "--- a\\src\\main.rs\r\n+++ b\\src\\main.rs\r\n@@ -1 +1 @@\r\n-old\r\n+new";
        let normalized = normalize_diff_for_git(diff);
        assert_eq!(
            normalized,
            "--- a/src/main.rs\n+++ b/src/main.rs\n@@ -1 +1 @@\n-old\n+new\n"
        );
    }

    #[test]
    fn patch_target_guard_rejects_escape() {
        let dir = std::env::temp_dir().join("haoyue-ws");
        assert!(resolve_patch_target(&dir, "src/a.rs").is_ok());
        assert!(resolve_patch_target(&dir, "src/../b.rs").is_ok());
        assert!(resolve_patch_target(&dir, "../outside.rs").is_err());
        assert!(resolve_patch_target(&dir, "/etc/passwd").is_err());
        assert!(resolve_patch_target(&dir, "src/../../outside.rs").is_err());
        #[cfg(windows)]
        assert!(resolve_patch_target(&dir, r"C:\Windows\system.ini").is_err());
    }

    #[test]
    fn created_file_marker_detection() {
        assert!(created_file_marker_matches("@@ -0,0 +1,3 @@\n+x"));
        assert!(created_file_marker_matches("@@ -1,0 +1,2 @@\n+x"));
        assert!(!created_file_marker_matches("@@ -1,2 +1,2 @@\n-x\n+y"));
    }

    #[test]
    fn scans_workspace_for_secrets() {
        let root = std::env::temp_dir().join(format!("haoyue-scan-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(root.join("src")).unwrap();
        fs::create_dir_all(root.join("node_modules")).unwrap();
        fs::write(
            root.join("src").join("config.ts"),
            "const apiKey = \"abcdefghijklmnop1234\"\nconst aws = \"AKIAABCDEFGHIJKLMNOP\"\nconst password: hunter2\n",
        )
        .unwrap();
        fs::write(
            root.join("node_modules").join("skip.js"),
            "AKIAABCDEFGHIJKLMNOP",
        )
        .unwrap();
        fs::write(root.join(".env"), "TOKEN=abcdefghijklmnopqrstuvwx\n").unwrap();

        let result = scan_for_secrets(&root.to_string_lossy()).unwrap();
        let kinds: Vec<&str> = result.findings.iter().map(|f| f.kind.as_str()).collect();
        assert!(kinds.contains(&"AWS 访问密钥"));
        assert!(kinds.contains(&"口令赋值"));
        assert!(kinds.contains(&"API 密钥/令牌"));
        assert!(
            result
                .findings
                .iter()
                .all(|f| !f.file.contains("node_modules"))
        );
        let aws = result
            .findings
            .iter()
            .find(|f| f.kind == "AWS 访问密钥")
            .unwrap();
        assert_eq!(aws.line, 2);
        assert_eq!(aws.severity, "high");
        assert!(result.scanned_files >= 2);
        let _ = fs::remove_dir_all(&root);
    }

    #[test]
    fn validate_branch_names() {
        let root = std::env::temp_dir().join(format!("haoyue-branch-test-{}", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        fs::create_dir_all(&root).unwrap();
        let path = root.to_string_lossy().to_string();
        let empty = create_git_branch(&path, "   ").unwrap();
        assert!(!empty.ok);
        assert_eq!(empty.error.as_deref(), Some("分支名不能为空"));
        let bad = create_git_branch(&path, "feat/bad name").unwrap();
        assert_eq!(bad.error.as_deref(), Some("分支名包含非法字符"));
        let dash = create_git_branch(&path, "-x").unwrap();
        assert_eq!(dash.error.as_deref(), Some("分支名包含非法字符"));
        let _ = fs::remove_dir_all(&root);
    }
}
