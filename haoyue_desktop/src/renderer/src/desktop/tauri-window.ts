/**
 * Tauri 无边框窗口的自绘窗口按钮辅助：`AppTitleBar.vue` 在 Tauri 运行时渲染
 * 最小化 / 最大化（还原）/ 关闭按钮，并通过 `window_minimize` 等 Tauri 命令
 * 驱动 Rust 主窗口（Electron 运行时不会调用这里的任何函数）。
 */

interface TauriWindowGlobal {
  __TAURI__?: {
    core?: { invoke?: (cmd: string, args?: Record<string, unknown>) => Promise<unknown> }
    window?: {
      getCurrentWindow?: () => { isMaximized?: () => Promise<boolean> }
    }
  }
}

function getTauri(): TauriWindowGlobal['__TAURI__'] | undefined {
  if (typeof window === 'undefined') return undefined
  return (window as unknown as TauriWindowGlobal).__TAURI__
}

function invokeQuiet(cmd: string, args?: Record<string, unknown>): Promise<unknown> {
  const tauri = getTauri()
  if (!tauri?.core?.invoke) return Promise.resolve(undefined)
  return tauri.core.invoke(cmd, args).catch((error: unknown) => {
    console.warn(`[haoyue] Tauri 窗口命令 ${cmd} 失败`, error)
    return undefined
  })
}

/** 当前是否运行在 Tauri 壳中（决定是否渲染自绘窗口按钮与拖拽区域）。 */
export function hasTauriWindowControls(): boolean {
  return Boolean(getTauri()?.core?.invoke)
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