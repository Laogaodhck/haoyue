// 由 commands.rs 按领域拆分，保留原有 Tauri 命令与行为。

use super::*;

// ---------------------------------------------------------------------------
// 项目工具
// ---------------------------------------------------------------------------

#[tauri::command]
pub async fn project_open_terminal(path: String) -> CommandResult<()> {
    let directory = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || project::open_project_terminal(&directory))
        .await
        .map_err(|error| error.to_string())?
        .map_err(Into::into)
}

#[tauri::command]
pub async fn project_git_overview(path: String) -> CommandResult<GitOverview> {
    let directory = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || project::get_git_overview(&directory))
        .await
        .map_err(|error| error.to_string())?
        .map_err(Into::into)
}

#[tauri::command]
pub async fn project_git_history(path: String) -> CommandResult<GitHistory> {
    let directory = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || project::get_git_history(&directory))
        .await
        .map_err(|error| error.to_string())?
        .map_err(Into::into)
}

#[tauri::command]
pub async fn project_revert_file_diffs(
    workspace: String,
    patches: Vec<RevertDiffItem>,
) -> CommandResult<RevertDiffsResult> {
    let directory = require_absolute_path(&workspace)?;
    tauri::async_runtime::spawn_blocking(move || project::revert_file_diffs(&directory, &patches))
        .await
        .map_err(|error| error.to_string().into())
}

#[tauri::command]
pub async fn project_git_create_branch(
    path: String,
    name: String,
) -> CommandResult<GitBranchCreateResult> {
    let directory = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || project::create_git_branch(&directory, &name))
        .await
        .map_err(|error| error.to_string())?
        .map_err(Into::into)
}

#[tauri::command]
pub async fn project_git_push(
    path: String,
    force_with_lease: Option<bool>,
) -> CommandResult<GitPushResult> {
    let directory = require_absolute_path(&path)?;
    let force = force_with_lease.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || project::push_git_branch(&directory, force))
        .await
        .map_err(|error| error.to_string())?
        .map_err(Into::into)
}

#[tauri::command]
pub async fn project_git_worktrees(path: String) -> CommandResult<GitWorktreesResult> {
    let directory = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || project::get_git_worktrees(&directory))
        .await
        .map_err(|error| error.to_string())?
        .map_err(Into::into)
}

#[tauri::command]
pub async fn project_security_scan(path: String) -> CommandResult<SecurityScanResult> {
    let directory = require_absolute_path(&path)?;
    tauri::async_runtime::spawn_blocking(move || project::scan_for_secrets(&directory))
        .await
        .map_err(|error| error.to_string())?
        .map_err(Into::into)
}
