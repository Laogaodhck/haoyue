/**
 * Tauri 运行时兼容桥：在 Rust/Tauri 2 壳中注入与 Electron preload 完全一致的
 * `window.haoyue`（DesktopApi 契约见 `src/shared/ipc.ts`）。
 *
 * - Electron 版：`window.__TAURI__` 不存在，本模块直接返回，不做任何事；
 * - Tauri 版：`withGlobalTauri: true` 暴露 `window.__TAURI__`，这里把每个方法
 *   映射到 `src-tauri/src/commands.rs` 中同语义的 Tauri 命令与事件。
 *
 * 额外扩展（仅 Tauri）：`window.haoyue.onDropFiles(cb)` —— WebView2 不提供拖入文件的
 * 本地路径（Electron 用 `webUtils.getPathForFile`），改由 Tauri 的原生拖放事件提供路径。
 */
import { toIpcPayload } from '../../../shared/ipc'
import type {
  AccelStatus,
  AppAction,
  AppearanceTheme,
  DaemonMessage,
  DaemonRequestOptions,
  DaemonRpcResult,
  DaemonState,
  DesktopApi,
  DesktopSkillFileSelection,
  NativeBrowserState,
  UpdateCheckResult,
  UpdateChannel,
  UpdateStatus,
  WebBlockedNotice
} from '../../../shared/ipc'

interface TauriDragDropPayload {
  type: 'enter' | 'over' | 'drop' | 'leave'
  paths?: string[]
  position?: { x: number; y: number }
}

interface TauriGlobal {
  core: {
    invoke<T = unknown>(cmd: string, args?: Record<string, unknown>): Promise<T>
  }
  event: {
    listen<T = unknown>(event: string, handler: (event: { payload: T }) => void): Promise<() => void>
  }
  webview?: {
    getCurrentWebview(): {
      onDragDropEvent(handler: (event: { payload: TauriDragDropPayload }) => void): Promise<() => void>
    }
  }
  window?: {
    getCurrentWindow(): {
      isMaximized(): Promise<boolean>
      onResized(handler: () => void): Promise<() => void>
    }
  }
}

export type TauriRuntimeWindow = Window & {
  __TAURI__?: TauriGlobal
  haoyue: DesktopApi & {
    /** 仅 Tauri：订阅系统级文件拖放（返回取消订阅函数）。 */
    onDropFiles?: (listener: (paths: string[]) => void) => Promise<() => void>
  }
}

const tauri = (window as TauriRuntimeWindow).__TAURI__

function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return tauri!.core.invoke<T>(cmd, args)
}

/** 订阅 Tauri 事件并返回同步可用的取消订阅函数（未就绪前的取消会在注册完成后补执行）。 */
function subscribe<T>(eventName: string, listener: (payload: T) => void): () => void {
  let disposed = false
  let unlisten: (() => void) | null = null
  void tauri!.event
    .listen<T>(eventName, (event) => {
      if (!disposed) listener(event.payload)
    })
    .then((fn) => {
      if (disposed) fn()
      else unlisten = fn
    })
    .catch((error: unknown) => {
      console.warn(`[haoyue] 订阅事件 ${eventName} 失败`, error)
    })
  return () => {
    disposed = true
    unlisten?.()
    unlisten = null
  }
}

function onDropFiles(listener: (paths: string[]) => void): Promise<() => void> {
  const webview = tauri!.webview?.getCurrentWebview()
  if (!webview) return Promise.resolve(() => undefined)
  return webview.onDragDropEvent((event) => {
    if (event.payload.type === 'drop' && event.payload.paths && event.payload.paths.length > 0) {
      listener(event.payload.paths)
    }
  })
}

/**
 * 标记运行时：Tauri 窗口为无边框 + 自绘窗口按钮（AppTitleBar 读取该标记决定是否渲染
 * 最小化 / 最大化 / 关闭按钮，并启用 `data-tauri-drag-region` 拖动）。
 */
function applyRuntimeStyles(): void {
  document.documentElement.dataset.runtime = 'tauri'
}

if (tauri) {
  applyRuntimeStyles()

  const api: DesktopApi = {
    getAppInfo: () => invoke('app_info'),
    selectWorkspace: () => invoke<string | null>('select_workspace'),
    selectFiles: () => invoke<string[]>('select_files'),
    readFileBase64: (path) =>
      invoke<{ data: string; mediaType: string; sizeBytes: number } | null>('read_file_base64', { path }),
    readMediaBase64: (path) =>
      invoke<{ data: string; mediaType: string; sizeBytes: number } | null>('read_media_base64', { path }),
    // WebView2 无法取得拖入 File 的真实路径；拖放改走 onDropFiles（见 use-composer-attachments.ts）。
    getPathForFile: () => '',
    selectSkillFiles: () => invoke<DesktopSkillFileSelection>('select_skill_files'),
    selectModelDirectory: () => invoke<string | null>('select_model_directory'),
    selectGgufFile: () => invoke<string | null>('select_gguf_file'),
    showItemInFolder: (path) => invoke<void>('show_item', { path }),
    saveTextFile: (defaultName, content) => invoke<string | null>('save_text_file', { defaultName, content }),
    readDaemonLogTail: (lines) => invoke('daemon_log_tail', { lines }),
    closeApp: () => invoke<void>('close_app'),
    openDevTools: () => invoke<void>('open_devtools'),
    setTheme: (theme: AppearanceTheme) => invoke<void>('set_theme', { theme }),
    notify: (title, body) => invoke<void>('notify', { title, body }),
    updates: {
      check: () => invoke<UpdateCheckResult>('check_update', { force: false }),
      status: () => invoke<UpdateStatus>('updates_status'),
      checkForUpdates: () => invoke<UpdateStatus>('updates_check'),
      skipVersion: (version: string) => invoke<UpdateStatus>('updates_skip', { version }),
      setChannel: (channel: UpdateChannel) => invoke<UpdateStatus>('updates_set_channel', { channel }),
      install: () => invoke<void>('updates_install'),
      onStatus: (listener) => subscribe<UpdateStatus>('updates:status-changed', listener)
    },
    // 精简安装包默认仅 CPU 后端；NVIDIA 用户按需下载 CUDA12 扩展包到 Runtime 目录。
    accel: {
      status: () => invoke<AccelStatus>('accel_status'),
      install: () => invoke<AccelStatus>('accel_install'),
      importLocal: () => invoke<AccelStatus>('accel_import'),
      remove: () => invoke<AccelStatus>('accel_remove'),
      onStatus: (listener) => subscribe<AccelStatus>('accel:status-changed', listener)
    },
    app: {
      onAction: (listener) => subscribe<AppAction>('app:action', listener),
      getStartupState: () => invoke('startup_get'),
      setStartupEnabled: (enabled: boolean) => invoke('startup_set', { enabled }),
      getShortcuts: () => invoke('shortcuts_get'),
      setShortcuts: (bindings: Record<string, string>) => invoke('shortcuts_set', { bindings }),
      getCrashDumps: () => invoke('crash_dumps'),
      openPath: (path: string) => invoke<string>('open_path', { path })
    },
    system: {
      detectEnvironment: () => invoke('system_detect')
    },
    assets: {
      list: (roots: string[]) => invoke('assets_list', { roots }),
      trash: (paths: string[]) => invoke('assets_trash', { paths }),
      preview: (path: string) => invoke('assets_preview', { path }),
      thumbnail: (path: string) => invoke<string | null>('assets_thumbnail', { path }),
      onChanged: (listener) => subscribe('assets:changed', () => listener())
    },
    project: {
      openTerminal: (path) => invoke<void>('project_open_terminal', { path }),
      gitOverview: (path) => invoke('project_git_overview', { path }),
      gitHistory: (path) => invoke('project_git_history', { path }),
      revertFileDiffs: (workspace, patches) =>
        invoke('project_revert_file_diffs', { workspace, patches: toIpcPayload(patches) }),
      createGitBranch: (path, name) => invoke('project_git_create_branch', { path, name }),
      pushGitBranch: (path, forceWithLease) => invoke('project_git_push', { path, forceWithLease }),
      gitWorktrees: (path) => invoke('project_git_worktrees', { path }),
      securityScan: (path) => invoke('project_security_scan', { path })
    },
    web: {
      checkUrl: (url) => invoke('web_check_url', { url }),
      openExternal: (url) => invoke<void>('web_open_external', { url }),
      onBlocked: (listener) => subscribe<WebBlockedNotice>('web:blocked', listener),
      // 原生子 WebView 浏览器：替代 Electron <webview> / iframe 降级，导航白名单由 Rust 侧兜底拦截。
      browser: {
        open: (url) => invoke<void>('browser_open', { url }),
        setBounds: (x, y, width, height) =>
          invoke<void>('browser_set_bounds', { x, y, width, height }),
        hide: () => invoke<void>('browser_hide'),
        close: () => invoke<void>('browser_close'),
        reload: () => invoke<void>('browser_reload'),
        stop: () => invoke<void>('browser_stop'),
        back: () => invoke<void>('browser_back'),
        forward: () => invoke<void>('browser_forward'),
        onState: (listener) => subscribe<NativeBrowserState>('browser:state', listener)
      }
    },
    daemon: {
      connect: () => invoke<DaemonState>('daemon_connect'),
      request: (
        method: string,
        params?: Record<string, unknown>,
        options?: DaemonRequestOptions
      ): Promise<DaemonRpcResult> =>
        invoke<DaemonRpcResult>('daemon_request', {
          method,
          params: params === undefined ? null : toIpcPayload(params),
          options: options === undefined ? null : toIpcPayload(options)
        }),
      onEvent: (listener) => subscribe<DaemonMessage>('daemon:event', listener),
      onState: (listener) => subscribe<DaemonState>('daemon:state', listener)
    },
    connection: {
      get: () => invoke('connection_get'),
      set: (update) => invoke('connection_set', { update: toIpcPayload(update) }),
      test: (update) => invoke('connection_test', { update: toIpcPayload(update) }),
      revealToken: () => invoke<string | null>('connection_reveal_token'),
      localToken: () => invoke<string | null>('connection_local_token')
    }
  }

  const runtimeWindow = window as TauriRuntimeWindow
  runtimeWindow.haoyue = Object.assign(api, { onDropFiles }) as TauriRuntimeWindow['haoyue']
}

export {}