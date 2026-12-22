/**
 * Tauri 无边框窗口的自绘窗口按钮辅助：`AppTitleBar.vue` 在 Tauri 运行时渲染
 * 最小化 / 最大化（还原）/ 关闭按钮，并通过 `window_minimize` 等 Tauri 命令
 * 驱动 Rust 主窗口（Electron 运行时不会调用这里的任何函数）。
 *
 * 运行时判定统一使用 `@tauri-apps/api` 的 `isTauri()`，不依赖 `withGlobalTauri`。
 */
import { invoke, isTauri } from '@tauri-apps/api/core'

function invokeQuiet(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  if (!isTauri()) return Promise.resolve(undefined)
  return invoke(cmd, args).catch((error: unknown) => {
    console.warn(`[haoyue] Tauri 窗口命令 ${cmd} 失败`, error)
    return undefined
  })
}

/** 当前是否运行在 Tauri 壳中（决定是否渲染自绘窗口按钮与拖拽区域）。 */
export function hasTauriWindowControls(): boolean {
  return isTauri()
}

export function minimizeWindow(): Promise<void> {
  return invokeQuiet('window_minimize').then(() => undefined)
}

export function toggleMaximizeWindow(): Promise<boolean> {
  return invokeQuiet('window_toggle_maximize').then((value) => value === true)
}

export function closeMainWindow(): Promise<void> {
  // 与系统关闭按钮一致：Rust 侧 `window_close` 会触发 CloseRequested → 最小化到托盘/退出流程。
  return invokeQuiet('window_close').then(() => undefined)
}

export function queryWindowMaximized(): Promise<boolean> {
  return invokeQuiet('window_maximized').then((value) => value === true)
}
