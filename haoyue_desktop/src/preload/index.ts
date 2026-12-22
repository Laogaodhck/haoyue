import { contextBridge, ipcRenderer, webUtils } from 'electron'
import { toIpcPayload } from '../shared/ipc.js'
import type {
  AppAction,
  ConnectionTestResult,
  ConnectionUpdate,
  DaemonMessage,
  DaemonRpcResult,
  DaemonState,
  DesktopApi,
  UpdateStatus,
  WebBlockedNotice
} from '../shared/ipc.js'

const api: DesktopApi = {
  getAppInfo: () => ipcRenderer.invoke('app:info'),
  selectWorkspace: () => ipcRenderer.invoke('app:select-workspace'),
  selectFiles: () => ipcRenderer.invoke('app:select-files'),
  readFileBase64: (path: string) => ipcRenderer.invoke('app:read-file-base64', path),
  readMediaBase64: (path: string) => ipcRenderer.invoke('app:read-media-base64', path),
  getPathForFile: (file: File) => {
    try {
      return webUtils.getPathForFile(file)
    } catch {
      return (file as unknown as { path?: string }).path || ''
    }
  },
  selectSkillFiles: () => ipcRenderer.invoke('app:select-skill-files'),
  selectModelDirectory: () => ipcRenderer.invoke('app:select-model-directory'),
  selectGgufFile: () => ipcRenderer.invoke('app:select-gguf-file'),
  showItemInFolder: (path) => ipcRenderer.invoke('app:show-item', path),
  saveTextFile: (defaultName, content) => ipcRenderer.invoke('app:save-text-file', defaultName, content),
  readDaemonLogTail: (lines) => ipcRenderer.invoke('app:daemon-log-tail', lines),
  closeApp: () => ipcRenderer.invoke('app:close'),
  openDevTools: () => ipcRenderer.invoke('app:open-devtools'),
  setTheme: (theme) => ipcRenderer.invoke('app:set-theme', theme),
  notify: (title, body) => ipcRenderer.invoke('app:notify', title, body),
  updates: {
    check: () => ipcRenderer.invoke('app:check-update'),
    status: () => ipcRenderer.invoke('updates:status'),
    checkForUpdates: () => ipcRenderer.invoke('updates:check'),
    skipVersion: (version: string) => ipcRenderer.invoke('updates:skip', version),
    setChannel: (channel) => ipcRenderer.invoke('updates:set-channel', channel),
    install: () => ipcRenderer.invoke('updates:install'),
    onStatus: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, status: UpdateStatus): void => listener(status)
      ipcRenderer.on('updates:status-changed', handler)
      return () => ipcRenderer.removeListener('updates:status-changed', handler)
    }
  },
  app: {
    onAction: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, action: AppAction): void => listener(action)
      ipcRenderer.on('app:action', handler)
      return () => ipcRenderer.removeListener('app:action', handler)
    },
    getStartupState: () => ipcRenderer.invoke('app:startup-get'),
    setStartupEnabled: (enabled: boolean) => ipcRenderer.invoke('app:startup-set', enabled),
    getShortcuts: () => ipcRenderer.invoke('app:shortcuts-get'),
    setShortcuts: (bindings: Record<string, string>) => ipcRenderer.invoke('app:shortcuts-set', bindings),
    getCrashDumps: () => ipcRenderer.invoke('app:crash-dumps'),
    openPath: (path: string) => ipcRenderer.invoke('app:open-path', path)
  },
  system: {
    detectEnvironment: () => ipcRenderer.invoke('system:detect')
  },
  assets: {
    list: (roots: string[]) => ipcRenderer.invoke('assets:list', roots),
    trash: (paths: string[]) => ipcRenderer.invoke('assets:trash', paths),
    preview: (path: string) => ipcRenderer.invoke('assets:preview', path),
    thumbnail: (path: string) => ipcRenderer.invoke('assets:thumbnail', path),
    onChanged: (listener: () => void) => {
      const wrapped = (): void => listener()
      ipcRenderer.on('assets:changed', wrapped)
      return () => {
        ipcRenderer.removeListener('assets:changed', wrapped)
      }
    }
  },
  project: {
    openTerminal: (path) => ipcRenderer.invoke('project:open-terminal', path),
    gitOverview: (path) => ipcRenderer.invoke('project:git-overview', path),
    gitHistory: (path) => ipcRenderer.invoke('project:git-history', path),
    revertFileDiffs: (workspace, patches) => ipcRenderer.invoke('project:revert-file-diffs', workspace, patches),
    createGitBranch: (path, name) => ipcRenderer.invoke('project:git-create-branch', path, name),
    pushGitBranch: (path, forceWithLease) => ipcRenderer.invoke('project:git-push', path, forceWithLease),
    gitWorktrees: (path) => ipcRenderer.invoke('project:git-worktrees', path),
    securityScan: (path) => ipcRenderer.invoke('project:security-scan', path)
  },
  web: {
    checkUrl: (url) => ipcRenderer.invoke('web:check-url', url),
    openExternal: (url) => ipcRenderer.invoke('web:open-external', url),
    onBlocked: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, notice: WebBlockedNotice): void => listener(notice)
      ipcRenderer.on('web:blocked', handler)
      return () => ipcRenderer.removeListener('web:blocked', handler)
    }
  },
  daemon: {
    connect: () => ipcRenderer.invoke('daemon:connect'),
    request: (method, params, options): Promise<DaemonRpcResult> =>
      ipcRenderer.invoke(
        'daemon:request',
        method,
        params === undefined ? undefined : toIpcPayload(params),
        options === undefined ? undefined : toIpcPayload(options)
      ),
    onEvent: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, message: DaemonMessage): void => listener(message)
      ipcRenderer.on('daemon:event', handler)
      return () => ipcRenderer.removeListener('daemon:event', handler)
    },
    onState: (listener) => {
      const handler = (_event: Electron.IpcRendererEvent, state: DaemonState): void => listener(state)
      ipcRenderer.on('daemon:state', handler)
      return () => ipcRenderer.removeListener('daemon:state', handler)
    }
  },
  connection: {
    get: () => ipcRenderer.invoke('connection:get'),
    set: (update: ConnectionUpdate) => ipcRenderer.invoke('connection:set', toIpcPayload(update)),
    test: (update: ConnectionUpdate): Promise<ConnectionTestResult> =>
      ipcRenderer.invoke('connection:test', toIpcPayload(update)),
    revealToken: () => ipcRenderer.invoke('connection:reveal-token'),
    localToken: () => ipcRenderer.invoke('connection:local-token')
  }
}

contextBridge.exposeInMainWorld('haoyue', api)
