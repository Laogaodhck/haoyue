import { spawn, type ChildProcess } from 'node:child_process'
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  watch,
  writeFileSync,
  type FSWatcher
} from 'node:fs'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, resolve } from 'node:path'
import { release } from 'node:os'
import {
  app,
  BrowserWindow,
  crashReporter,
  desktopCapturer,
  dialog,
  globalShortcut,
  ipcMain,
  Menu,
  nativeImage,
  nativeTheme,
  Notification,
  screen,
  shell,
  Tray
} from 'electron'
import { electronApp, is, optimizer } from '@electron-toolkit/utils'
import iconPng from '../../resources/logo.png?asset'
import iconIco from '../../resources/favicon.ico?asset'
// Windows 任务栏/托盘必须用多分辨率 .ico（16-256 全套）：256px 单尺寸 PNG 在部分 DPI
// 缩放配置下会被系统解析失败，表现为任务栏图标空白或回退默认图标。
const appIcon = process.platform === 'win32' ? iconIco : iconPng
import type {
  AppAction,
  ConnectionSettingsView,
  ConnectionTestResult,
  ConnectionUpdate,
  CrashDumpInfo,
  DaemonMessage,
  DaemonRequestOptions,
  DaemonRpcResult,
  RevertDiffItem,
  ShortcutBindingState,
  StartupItemState,
  UpdateCheckResult,
  UpdateStatus
} from '../shared/ipc.js'
import { toDaemonRpcError } from '../shared/ipc.js'
import {
  DaemonClient,
  defaultLocalTarget,
  readDaemonToken,
  targetLabel,
  type DaemonAuth,
  type DaemonTarget
} from './daemon-client.js'
import {
  DEFAULT_CONNECTION_SETTINGS,
  connectionSettingsProblem,
  normalizeConnectionSettings,
  readConnectionSettings,
  writeConnectionSettings,
  type ConnectionSettings
} from './connection-settings.js'
import { captureSelectedText } from './selection-capture.js'
import { openDaemonLogSink, readDaemonLogTail } from './daemon-log.js'
import {
  createGitBranch,
  getGitHistory,
  getGitOverview,
  getGitWorktrees,
  openProjectTerminal,
  pushGitBranch,
  revertFileDiffs,
  scanForSecrets
} from './project-tools.js'
import { isTrustedIpcSender, requireAbsolutePath } from './ipc-guard.js'
import { checkForUpdate } from './update-check.js'
import { createUpdateManager, type UpdateManager } from './update-manager.js'
import { detectEnvironment } from './onboarding-detect.js'
import { listWorkspaceAssets, previewDocumentFile, trashAssets } from './assets.js'
import { attachWebviewGuard, checkBrowserUrl } from './web-guard.js'
import {
  destroyComputerOverlay,
  getComputerOverlaySessionId,
  hideComputerOverlay,
  isComputerOverlayActive,
  scheduleHideComputerOverlay,
  showComputerOverlay
} from './computer-overlay.js'

const daemon = new DaemonClient()
// 连接偏好（本机 / 局域网）持久化在 userData/connection.json，与 daemon 自身配置无关。
let connectionSettings: ConnectionSettings = { ...DEFAULT_CONNECTION_SETTINGS }

const connectionFile = (): string => join(app.getPath('userData'), 'connection.json')

function connectionTarget(settings: ConnectionSettings): { target: DaemonTarget; auth: DaemonAuth } {
  return settings.mode === 'lan'
    ? {
        target: { host: settings.host, port: settings.port },
        auth: { kind: 'proof', token: settings.token ?? '' }
      }
    : { target: defaultLocalTarget(), auth: { kind: 'local' } }
}

/** 应用连接偏好到唯一的 DaemonClient（有变化时由 configure 断开旧连接）。 */
function applyConnectionSettings(settings: ConnectionSettings): void {
  connectionSettings = settings
  const { target, auth } = connectionTarget(settings)
  daemon.configure(target, auth)
}

function mergedConnectionUpdate(update: ConnectionUpdate): ConnectionSettings {
  return normalizeConnectionSettings({
    ...connectionSettings,
    mode: update.mode,
    host: update.host,
    port: update.port,
    token: update.token === undefined ? connectionSettings.token : update.token
  })
}

// H26: one-time "minimize to tray or quit" explanation, remembered via a flag file.
const trayFlagPath = (): string => join(app.getPath('userData'), 'tray-close-explained')
let mainWindow: BrowserWindow | null = null
let floatingBallWindow: BrowserWindow | null = null
let tray: Tray | null = null
let trayRefreshTimer: NodeJS.Timeout | null = null
let isQuitting = false
let updateManager: UpdateManager | null = null

ipcMain.on('floating-ball:open-main', () => {
  showMainWindow()
})
// 产物目录监听：工作区 `.haoyue/outputs` 有新产物时防抖通知渲染进程刷新。
const assetWatchers = new Map<string, FSWatcher>()
let assetWatchTimer: NodeJS.Timeout | null = null
const THUMBNAIL_EXTENSIONS = new Set(['.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp'])
const MAX_THUMBNAIL_SOURCE_BYTES = 40 * 1024 * 1024

function scheduleAssetChange(): void {
  if (assetWatchTimer) return
  assetWatchTimer = setTimeout(() => {
    assetWatchTimer = null
    if (mainWindow && !mainWindow.isDestroyed()) mainWindow.webContents.send('assets:changed')
  }, 350)
  assetWatchTimer.unref?.()
}

function ensureAssetWatchers(roots: string[]): void {
  for (const root of roots) {
    const dir = join(root, '.haoyue', 'outputs')
    if (assetWatchers.has(dir) || !existsSync(dir)) continue
    try {
      // Windows / macOS 支持 recursive；Linux 上 Node 20+ 亦支持，失败时退化为不监听（仍可手动刷新）。
      const watcher = watch(dir, { recursive: true }, () => scheduleAssetChange())
      watcher.on('error', () => {
        watcher.close()
        assetWatchers.delete(dir)
      })
      assetWatchers.set(dir, watcher)
    } catch {
      /* 目录不可监听（权限/平台限制）：保留手动刷新 */
    }
  }
}

async function createAssetThumbnail(target: string): Promise<string | null> {
  if (!THUMBNAIL_EXTENSIONS.has(extname(target).toLowerCase())) return null
  try {
    const info = await stat(target)
    if (!info.isFile() || info.size > MAX_THUMBNAIL_SOURCE_BYTES) return null
    let image = await nativeImage
      .createThumbnailFromPath(target, { width: 320, height: 320 })
      .catch(() => nativeImage.createEmpty())
    if (image.isEmpty()) image = nativeImage.createFromPath(target)
    if (image.isEmpty()) return null
    const size = image.getSize()
    if (size.width > 320 || size.height > 320) {
      image = size.width >= size.height ? image.resize({ width: 320 }) : image.resize({ height: 320 })
    }
    return image.toDataURL()
  } catch {
    return null
  }
}

// 开机自启（setLoginItemSettings args=['--hidden']）时后台启动，不抢占前台窗口。
let startHidden = process.argv.includes('--hidden')

function disabledUpdateStatus(): UpdateStatus {
  return {
    phase: 'disabled',
    currentVersion: app.getVersion(),
    channel: 'stable',
    canInstall: false,
    message:
      process.platform === 'win32'
        ? '开发模式或未打包版本不启用自动更新'
        : '当前平台暂不支持应用内自动更新，请从发布页下载新版本'
  }
}
let managedDaemon: ChildProcess | null = null
let runtimeShutdownStarted = false
// Supervised restart state: a crash of the bundled runtime must not brick the app
// (previously the daemon was spawned exactly once and never re-spawned).
let daemonRestartTimer: NodeJS.Timeout | null = null
let daemonRestartAttempts = 0
let daemonStartedAt = 0
const maxDaemonRestartAttempts = 5
const activeNotifications = new Set<Notification>()
const supportsMica = process.platform === 'win32' && Number(release().split('.')[2] ?? 0) >= 22000
const maxTotalImageBytes = 40 * 1024 * 1024
const imageMediaTypes: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif'
}
// 语音/视频产物展示通道：只放行工具落盘的媒体扩展名，base64 传输受体积上限约束。
const maxAudioBytes = 30 * 1024 * 1024
const maxVideoBytes = 150 * 1024 * 1024
const audioMediaTypes: Record<string, string> = {
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.ogg': 'audio/ogg',
  '.opus': 'audio/ogg',
  '.m4a': 'audio/mp4',
  '.flac': 'audio/flac'
}
const videoMediaTypes: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.m4v': 'video/mp4'
}

const delay = (milliseconds: number): Promise<void> =>
  new Promise((resolveDelay) => setTimeout(resolveDelay, milliseconds))

// 新版本检查：同一进程内 10 分钟内复用结果，失败不缓存（手动重试应真正重试）。
let updateCache: { at: number; result: UpdateCheckResult } | null = null

async function queryLatestVersion(): Promise<UpdateCheckResult> {
  if (updateCache && Date.now() - updateCache.at < 10 * 60_000) return updateCache.result
  const result = await checkForUpdate({ currentVersion: app.getVersion() })
  if (result.status !== 'unavailable') updateCache = { at: Date.now(), result }
  return result
}

/** 打包版启动时静默检查一次：有新版本才弹原生对话框，其余情况不打扰。 */
async function promptForUpdates(): Promise<void> {
  if (!app.isPackaged) return
  const result = await queryLatestVersion()
  if (result.status !== 'update' || !result.url) return
  const options: Electron.MessageBoxOptions = {
    type: 'info',
    title: '发现新版本',
    message: `Haoyue v${result.version} 已发布`,
    detail: `当前版本 v${app.getVersion()}。可在发布页查看更新说明并下载安装包。`,
    buttons: ['前往下载', '稍后'],
    defaultId: 0,
    cancelId: 1,
    noLink: true
  }
  const { response } = mainWindow
    ? await dialog.showMessageBox(mainWindow, options)
    : await dialog.showMessageBox(options)
  if (response === 0) await shell.openExternal(result.url)
}

function resolveRuntimeExecutable(): string | null {
  const executable = process.platform === 'win32' ? 'haoyue.exe' : 'haoyue'
  const configured = process.env.HAOYUE_RUNTIME_EXECUTABLE?.trim()
  const platformRid = process.platform === 'win32' ? 'win-x64' : 'linux-x64'
  const candidates = [
    configured ? resolve(configured) : '',
    app.isPackaged ? join(process.resourcesPath, 'runtime', executable) : '',
    !app.isPackaged ? resolve(app.getAppPath(), 'runtime', platformRid, executable) : '',
    !app.isPackaged ? resolve(app.getAppPath(), 'runtime', 'win-x64', executable) : '',
    !app.isPackaged ? resolve(app.getAppPath(), '..', 'haoyue_cli', 'bin', 'Debug', 'net10.0', executable) : '',
    !app.isPackaged
      ? resolve(app.getAppPath(), '..', 'haoyue_cli', 'bin', 'Release', 'net10.0', platformRid, 'publish', executable)
      : '',
    !app.isPackaged
      ? resolve(app.getAppPath(), '..', 'haoyue_cli', 'bin', 'Release', 'net10.0', 'win-x64', 'publish', executable)
      : ''
  ].filter(Boolean)
  const found = candidates.find((candidate) => existsSync(candidate)) ?? null
  if (found && process.platform !== 'win32') {
    try {
      const stat = statSync(found)
      if ((stat.mode & 0o111) === 0) {
        chmodSync(found, 0o755)
      }
    } catch {
      /* read-only filesystems keep their mode */
    }
  }
  return found
}

/** Electron 主进程持有的后台日志目录；诊断页与日志落盘共用同一条路径。 */
function daemonLogDir(): string {
  return join(app.getPath('userData'), 'logs')
}

async function ensureDaemonRunning(): Promise<void> {
  const existing = await daemon.connect()
  if (existing.connected) return

  const executable = resolveRuntimeExecutable()
  if (!executable) {
    throw new Error('Bundled Haoyue Runtime was not found. Rebuild the Desktop release package.')
  }

  const child = spawn(executable, ['daemon'], {
    cwd: is.dev ? resolve(app.getAppPath(), '..') : app.getPath('userData'),
    env: {
      ...process.env,
      HAOYUE_MANAGED_BY_DESKTOP: '1',
      DOTNET_SYSTEM_GLOBALIZATION_INVARIANT: '1',
      DOTNET_BUNDLE_EXTRACT_BASE_DIR: join(app.getPath('userData'), 'dotnet_bundle')
    },
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true
  })
  managedDaemon = child
  const daemonLog = openDaemonLogSink(daemonLogDir())
  // stdout 是 pipe 且必须有消费者：以前只排水不落地，但原生层 abort 前的最后一句
  // 断言（显存不足等）往往就在这两条流上，丢掉它「发消息没回复」就只能靠猜。
  child.stdout?.on('data', (chunk) => daemonLog.append(chunk.toString()))

  let startupError: Error | null = null
  let childStderr = ''
  child.stderr?.on('data', (chunk) => {
    const text = chunk.toString()
    daemonLog.append(text)
    childStderr += text
    if (childStderr.length > 4000) childStderr = childStderr.slice(-4000)
  })
  child.once('error', (error) => {
    startupError = error
  })
  child.once('exit', (code, signal) => {
    daemonLog.writeMarker(`daemon exit code=${code ?? 'null'} signal=${signal ?? 'none'}`)
    daemonLog.close()
    if (managedDaemon === child) managedDaemon = null
    if (code !== 0 && code !== null) {
      console.error(`Haoyue Runtime exited with code ${code}. Stderr: ${childStderr}`)
    }
    if (runtimeShutdownStarted || isQuitting) return
    // 桌面已切到局域网模式：本机 Runtime 不再是被使用的一方，崩溃后不自动拉起。
    if (connectionSettings.mode !== 'local') return
    // Crash supervision: restart with capped exponential backoff. A run that lasted
    // over 30s counts as healthy and resets the attempt budget.
    if (Date.now() - daemonStartedAt > 30_000) daemonRestartAttempts = 0
    if (daemonRestartAttempts >= maxDaemonRestartAttempts) {
      const reason =
        childStderr
          .split('\n')
          .map((line) => line.trim())
          .filter(Boolean)
          .pop() ?? ''
      showNativeNotification(
        'Haoyue Runtime 已退出',
        `${reason || `退出码 ${code ?? '未知'}`}（自动重启多次失败，完整记录见 logs/daemon.log）`
      )
      return
    }
    daemonRestartAttempts++
    const backoff = Math.min(30_000, 1_000 * 2 ** (daemonRestartAttempts - 1))
    if (daemonRestartTimer) clearTimeout(daemonRestartTimer)
    daemonRestartTimer = setTimeout(() => {
      daemonRestartTimer = null
      ensureDaemonRunning().catch((error) => {
        console.error('Haoyue Runtime restart failed:', error)
        showNativeNotification('Haoyue Runtime 重启失败', error instanceof Error ? error.message : String(error))
      })
    }, backoff)
  })

  for (let attempt = 0; attempt < 28; attempt++) {
    await delay(attempt === 0 ? 150 : 250)
    if (startupError) throw startupError
    if (child.exitCode !== null) {
      throw new Error(`Haoyue Runtime exited with code ${child.exitCode}: ${childStderr.trim() || 'unknown error'}`)
    }
    const state = await daemon.connect()
    if (state.connected) {
      daemonStartedAt = Date.now()
      daemonRestartAttempts = 0
      return
    }
  }

  if (child.exitCode === null) child.kill()
  throw new Error(
    `Haoyue Runtime did not become ready in time. ${childStderr.trim() ? 'Stderr: ' + childStderr.trim() : ''}`
  )
}

async function stopManagedDaemon(): Promise<void> {
  const child = managedDaemon
  if (!child) {
    daemon.disconnect()
    return
  }

  await Promise.race([daemon.request('shutdown').catch(() => undefined), delay(1_000)])
  daemon.disconnect()

  if (child.exitCode === null) {
    await Promise.race([new Promise<void>((resolveExit) => child.once('exit', () => resolveExit())), delay(1_500)])
  }
  if (child.exitCode === null) child.kill()
  if (managedDaemon === child) managedDaemon = null
}

function nativeWindowColors(): { background: string; titlebar: string; symbols: string } {
  const dark = nativeTheme.shouldUseDarkColors
  return {
    background: dark ? '#181818' : '#f7f7f7',
    titlebar: dark ? '#202020' : '#f3f3f3',
    symbols: dark ? '#f2f2f2' : '#343434'
  }
}

function syncNativeWindowTheme(): void {
  if (!mainWindow) return
  const colors = nativeWindowColors()
  if (!supportsMica) mainWindow.setBackgroundColor(colors.background)
  if (process.platform !== 'darwin') {
    mainWindow.setTitleBarOverlay({
      color: supportsMica ? '#00000000' : colors.titlebar,
      symbolColor: colors.symbols,
      height: 42
    })
  }
}

function notificationText(message: DaemonMessage, key: string): string {
  const value = message.details?.[key]
  return typeof value === 'string' ? value : ''
}

function showMainWindow(): void {
  if (!mainWindow) {
    createWindow()
    return
  }
  if (mainWindow.isMinimized()) mainWindow.restore()
  if (!mainWindow.isVisible()) mainWindow.show()
  mainWindow.focus()
}

interface NativeNotificationOptions {
  /** 点击通知时的动作；缺省为唤起主窗口。 */
  onClick?: () => void
  /** 通知上的可操作按钮（Windows / macOS 支持情况不同，不支持时点击通知仍可回到应用）。 */
  actions?: Array<{ text: string; onClick: () => void }>
}

function showNativeNotification(title: string, body: string, options: NativeNotificationOptions = {}): void {
  if (!Notification.isSupported()) return
  const actionSpecs = (options.actions ?? []).map((action) => ({ type: 'button' as const, text: action.text }))
  let notification: Notification
  try {
    notification =
      actionSpecs.length > 0
        ? new Notification({ title, body, actions: actionSpecs })
        : new Notification({ title, body })
  } catch {
    notification = new Notification({ title, body })
  }
  activeNotifications.add(notification)
  notification.once('click', () => {
    if (options.onClick) options.onClick()
    else showMainWindow()
  })
  if (options.actions?.length) {
    notification.on('action', (_event, index) => {
      options.actions?.[index]?.onClick()
    })
  }
  notification.once('close', () => activeNotifications.delete(notification))
  notification.show()
}

/** 主进程 → 渲染进程的应用级动作：必先展示主窗口（隐藏/最小化时动作才能被用户看到）。 */
function sendAppAction(action: AppAction): void {
  showMainWindow()
  const send = (): void => {
    mainWindow?.webContents.send('app:action', action)
  }
  if (!mainWindow) return
  if (mainWindow.webContents.isLoading()) mainWindow.webContents.once('did-finish-load', send)
  else send()
}

function toggleMainWindow(): void {
  if (mainWindow?.isVisible() && mainWindow.isFocused()) mainWindow.hide()
  else showMainWindow()
}

const pausedSchedulesFile = (): string => join(app.getPath('userData'), 'paused-schedules.json')

function writePausedSchedules(ids: string[]): void {
  try {
    if (ids.length === 0) writeFileSync(pausedSchedulesFile(), '[]\n', 'utf8')
    else writeFileSync(pausedSchedulesFile(), `${JSON.stringify(ids, null, 2)}\n`, 'utf8')
  } catch {
    /* 记录失败不影响暂停动作本身 */
  }
}

function readPausedSchedules(): string[] {
  try {
    const parsed = JSON.parse(readFileSync(pausedSchedulesFile(), 'utf8')) as unknown
    return Array.isArray(parsed) ? parsed.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

interface ScheduleRow {
  id?: string
  name?: string
  enabled?: boolean
}

async function listSchedules(): Promise<ScheduleRow[]> {
  const response = await daemon.request('schedule.list', {})
  const parsed = JSON.parse(response.data) as unknown
  return Array.isArray(parsed) ? (parsed as ScheduleRow[]) : []
}

async function pauseAllSchedules(): Promise<void> {
  try {
    const rows = await listSchedules()
    const enabledIds = rows
      .filter((row) => typeof row.id === 'string' && row.enabled !== false)
      .map((row) => row.id as string)
    if (enabledIds.length === 0) {
      showNativeNotification('计划任务', '当前没有处于启用状态的计划任务')
      return
    }
    const paused: string[] = []
    for (const id of enabledIds) {
      try {
        await daemon.request('schedule.toggle', { id })
        paused.push(id)
      } catch {
        /* 单个失败继续处理其余 */
      }
    }
    const previous = readPausedSchedules()
    writePausedSchedules([...new Set([...previous, ...paused])])
    showNativeNotification('计划任务已暂停', `已暂停 ${paused.length} 个计划任务，可从托盘菜单恢复`)
  } catch (error) {
    showNativeNotification('暂停计划任务失败', error instanceof Error ? error.message : String(error))
  }
}

async function resumePausedSchedules(): Promise<void> {
  const paused = readPausedSchedules()
  if (paused.length === 0) {
    showNativeNotification('计划任务', '没有由托盘暂停的计划任务需要恢复')
    return
  }
  let resumed = 0
  for (const id of paused) {
    try {
      await daemon.request('schedule.toggle', { id })
      resumed++
    } catch {
      /* 任务可能已被删除 */
    }
  }
  writePausedSchedules([])
  showNativeNotification('计划任务已恢复', `已恢复 ${resumed} 个计划任务`)
}

interface TraySessionRow {
  id?: string
  title?: string
  updatedAt?: string
}

async function recentTraySessions(): Promise<TraySessionRow[]> {
  const collected: TraySessionRow[] = []
  const pushRows = (data: string): void => {
    try {
      const parsed = JSON.parse(data) as unknown
      if (Array.isArray(parsed)) collected.push(...(parsed as TraySessionRow[]))
    } catch {
      /* 单次响应异常忽略 */
    }
  }
  try {
    const globalResponse = await daemon.request('session.list', { global: true, includeArchived: false })
    pushRows(globalResponse.data)
  } catch {
    /* 未连接：省略全局会话 */
  }
  try {
    const projectResponse = await daemon.request('project.list', {})
    const projects = JSON.parse(projectResponse.data) as Array<{ path?: string }>
    for (const project of projects.slice(0, 8)) {
      if (!project.path) continue
      try {
        const response = await daemon.request('session.list', {
          workspace: project.path,
          includeArchived: false
        })
        pushRows(response.data)
      } catch {
        /* 单个项目读取失败忽略 */
      }
    }
  } catch {
    /* 无项目列表 */
  }
  const seen = new Set<string>()
  return collected
    .filter((row) => {
      if (typeof row.id !== 'string' || seen.has(row.id)) return false
      seen.add(row.id)
      return true
    })
    .sort((left, right) => String(right.updatedAt ?? '').localeCompare(String(left.updatedAt ?? '')))
    .slice(0, 5)
}

function trayExitItem(): Electron.MenuItemConstructorOptions {
  return {
    label: '退出',
    click: () => {
      isQuitting = true
      app.quit()
    }
  }
}

async function buildTrayMenu(): Promise<Menu> {
  const template: Electron.MenuItemConstructorOptions[] = [
    { label: '显示主窗口', click: () => showMainWindow() },
    { label: '新建任务', click: () => sendAppAction({ type: 'new-task' }) },
    { label: '产物中心', click: () => sendAppAction({ type: 'open-assets' }) },
    { type: 'separator' }
  ]
  const sessions = await recentTraySessions()
  if (sessions.length > 0) {
    template.push({ label: '最近会话', enabled: false })
    for (const session of sessions) {
      if (typeof session.id !== 'string') continue
      const title = (session.title || '未命名任务').replace(/\s+/g, ' ').slice(0, 36)
      template.push({
        label: title,
        click: () => sendAppAction({ type: 'open-session', sessionId: session.id })
      })
    }
    template.push({ type: 'separator' })
  }
  template.push(
    { label: '暂停全部计划任务', click: () => void pauseAllSchedules() },
    { label: '恢复已暂停的计划任务', click: () => void resumePausedSchedules() },
    { type: 'separator' },
    trayExitItem()
  )
  return Menu.buildFromTemplate(template)
}

function createTray(): void {
  if (tray) return
  try {
    tray = new Tray(appIcon)
    tray.setToolTip('Haoyue（浩玥）')
    if (process.platform === 'win32') {
      // Windows：右键按需重建菜单，才能带出实时的最近会话与计划任务状态。
      tray.on('right-click', () => {
        void buildTrayMenu()
          .then((menu) => tray?.popUpContextMenu(menu))
          .catch(() => undefined)
      })
    } else {
      const refreshContextMenu = (): void => {
        void buildTrayMenu()
          .then((menu) => tray?.setContextMenu(menu))
          .catch(() => undefined)
      }
      refreshContextMenu()
      // 非 Windows 平台菜单需显式 setContextMenu；定时刷新让最近会话与计划任务保持最新。
      const refreshTimer = setInterval(refreshContextMenu, 60_000)
      refreshTimer.unref?.()
      trayRefreshTimer = refreshTimer
    }
    tray.on('click', () => {
      showMainWindow()
    })
    tray.on('double-click', () => {
      showMainWindow()
    })
  } catch (error) {
    console.warn('System tray initialization skipped (not supported or failed):', error)
    tray = null
  }
}

/** 「允许 / 拒绝」审批通知：离开窗口时也能在通知上直接响应挂起的工具审批。 */
function showApprovalNotification(message: DaemonMessage): void {
  const callId = typeof message.details?.callId === 'string' ? message.details.callId : ''
  if (!callId) return
  const tool = notificationText(message, 'tool') || '工具调用'
  const reason = notificationText(message, 'reason')
  const summary = message.data?.trim()
  const body = [summary || tool, reason].filter(Boolean).join(' · ').slice(0, 180) || '需要你的审批'
  const respond = (approve: boolean): void => {
    void daemon.request('agent.respondApproval', { callId, approve }).catch(() => undefined)
  }
  showNativeNotification('需要你的审批', body, {
    onClick: () => {
      showMainWindow()
      sendAppAction({ type: 'open-approval', callId })
    },
    actions: [
      { text: '允许', onClick: () => respond(true) },
      { text: '拒绝', onClick: () => respond(false) }
    ]
  })
}

/** 全局快捷键：截图提问（主屏幕截图落盘后交给渲染进程放进输入框）。 */
async function captureScreenshotForAsk(): Promise<void> {
  try {
    const primary = screen.getPrimaryDisplay()
    const sources = await desktopCapturer.getSources({
      types: ['screen'],
      thumbnailSize: { width: 1920, height: 1080 }
    })
    const source = sources.find((item) => item.display_id === String(primary.id)) ?? sources[0]
    if (!source) {
      showNativeNotification('截图提问', '没有捕获到屏幕内容')
      return
    }
    const dir = join(app.getPath('temp'), 'haoyue-screenshots')
    mkdirSync(dir, { recursive: true })
    // 临时截图最多保留 24 小时，避免长期使用后堆积占满临时目录。
    try {
      const cutoff = Date.now() - 24 * 60 * 60 * 1000
      for (const name of readdirSync(dir)) {
        if (!name.startsWith('screenshot-') || !name.endsWith('.png')) continue
        const full = join(dir, name)
        try {
          if (statSync(full).mtimeMs < cutoff) unlinkSync(full)
        } catch {
          /* 清理失败忽略 */
        }
      }
    } catch {
      /* 目录清理失败不影响本次截图 */
    }
    const file = join(dir, `screenshot-${Date.now()}.png`)
    writeFileSync(file, source.thumbnail.toPNG())
    sendAppAction({ type: 'screenshot', path: file })
  } catch (error) {
    showNativeNotification('截图提问失败', error instanceof Error ? error.message : String(error))
  }
}

/** 全局快捷键：划词提问（读取前台应用选中文字，填入输入框引用块）。 */
async function captureSelectionForAsk(): Promise<void> {
  try {
    const text = await captureSelectedText()
    if (!text) {
      showNativeNotification('划词提问', '未检测到选中文字，请先在目标应用中选中文字再按快捷键')
      return
    }
    sendAppAction({ type: 'ask-selection', text })
  } catch (error) {
    showNativeNotification('划词提问失败', error instanceof Error ? error.message : String(error))
  }
}

interface ShortcutDef {
  id: ShortcutBindingState['id']
  label: string
  defaultAccelerator: string
  run: () => void
}

const SHORTCUT_DEFS: ShortcutDef[] = [
  {
    id: 'toggle-window',
    label: '显示 / 隐藏窗口',
    defaultAccelerator: 'Control+Alt+Space',
    run: () => toggleMainWindow()
  },
  {
    id: 'new-task',
    label: '新建任务',
    defaultAccelerator: 'Control+Alt+N',
    run: () => sendAppAction({ type: 'new-task' })
  },
  {
    id: 'screenshot',
    label: '截图提问',
    defaultAccelerator: 'Control+Alt+Shift+S',
    run: () => void captureScreenshotForAsk()
  },
  {
    id: 'open-assets',
    label: '产物中心',
    defaultAccelerator: 'Control+Alt+A',
    run: () => sendAppAction({ type: 'open-assets' })
  },
  {
    id: 'ask-selection',
    label: '划词提问',
    defaultAccelerator: 'Control+Alt+Q',
    run: () => void captureSelectionForAsk()
  }
]
let shortcutStates: ShortcutBindingState[] = SHORTCUT_DEFS.map((def) => ({
  id: def.id,
  label: def.label,
  accelerator: def.defaultAccelerator,
  defaultAccelerator: def.defaultAccelerator,
  registered: false
}))

const shortcutPrefsFile = (): string => join(app.getPath('userData'), 'shortcuts.json')

function readShortcutPrefs(): Record<string, string> {
  try {
    const raw = JSON.parse(readFileSync(shortcutPrefsFile(), 'utf8')) as Record<string, unknown>
    const result: Record<string, string> = {}
    for (const def of SHORTCUT_DEFS) {
      if (typeof raw[def.id] === 'string') result[def.id] = (raw[def.id] as string).trim()
    }
    return result
  } catch {
    return {}
  }
}

function registerGlobalShortcuts(): ShortcutBindingState[] {
  const prefs = readShortcutPrefs()
  try {
    globalShortcut.unregisterAll()
  } catch {
    /* 首次注册 */
  }
  shortcutStates = SHORTCUT_DEFS.map((def) => {
    const accelerator = prefs[def.id] ?? def.defaultAccelerator
    const state: ShortcutBindingState = {
      id: def.id,
      label: def.label,
      accelerator,
      defaultAccelerator: def.defaultAccelerator,
      registered: false
    }
    if (process.env.HAOYUE_E2E === '1') {
      state.registered = true
      return state
    }
    if (!accelerator) return state
    try {
      const ok = globalShortcut.register(accelerator, def.run)
      state.registered = ok
      if (!ok) state.error = '快捷键已被其它应用占用'
    } catch (error) {
      state.error = error instanceof Error ? error.message : String(error)
    }
    return state
  })
  for (const state of shortcutStates) {
    if (!state.registered && !state.error && state.accelerator)
      console.warn(`全局快捷键被占用，已跳过：${state.accelerator}`)
    if (state.error) console.warn(`全局快捷键注册失败：${state.accelerator || '(已禁用)'} — ${state.error}`)
  }
  return shortcutStates
}

function saveGlobalShortcuts(bindings: Record<string, string>): ShortcutBindingState[] {
  const next: Record<string, string> = {}
  for (const def of SHORTCUT_DEFS) {
    const value = bindings[def.id]
    if (typeof value === 'string') next[def.id] = value.trim()
  }
  try {
    mkdirSync(app.getPath('userData'), { recursive: true })
    writeFileSync(shortcutPrefsFile(), `${JSON.stringify(next, null, 2)}\n`, 'utf8')
  } catch (error) {
    console.warn('保存全局快捷键失败:', error)
  }
  return registerGlobalShortcuts()
}

function startupState(): StartupItemState {
  const supported = process.platform === 'win32' || process.platform === 'darwin'
  if (!supported) {
    return { supported: false, enabled: false, configurable: false, message: '当前平台不支持开机自启设置' }
  }
  try {
    if (!app.isPackaged) {
      return {
        supported: true,
        enabled: app.getLoginItemSettings().openAtLogin,
        configurable: false,
        message: '开发模式或未打包版本不支持切换开机自启，安装版可用'
      }
    }
    return { supported: true, enabled: app.getLoginItemSettings().openAtLogin, configurable: true }
  } catch (error) {
    return {
      supported: false,
      enabled: false,
      configurable: false,
      message: error instanceof Error ? error.message : String(error)
    }
  }
}

function applyStartup(enabled: boolean): StartupItemState {
  const current = startupState()
  if (!current.supported || !current.configurable) return current
  try {
    app.setLoginItemSettings({
      openAtLogin: enabled,
      path: process.execPath,
      args: ['--hidden']
    })
  } catch (error) {
    return { ...current, message: error instanceof Error ? error.message : String(error) }
  }
  return startupState()
}

function listCrashDumps(): CrashDumpInfo {
  const dir = join(app.getPath('userData'), 'crash-dumps')
  const files: CrashDumpInfo['files'] = []
  try {
    for (const name of readdirSync(dir)) {
      try {
        const info = statSync(join(dir, name))
        if (!info.isFile()) continue
        files.push({ name, sizeBytes: info.size, modifiedAt: info.mtime.toISOString() })
      } catch {
        /* 读取期间文件变化忽略 */
      }
    }
  } catch {
    /* 目录不存在 = 没有崩溃记录 */
  }
  files.sort((left, right) => right.modifiedAt.localeCompare(left.modifiedAt))
  return { dir, files }
}

function startCrashReporting(): void {
  try {
    const crashDir = join(app.getPath('userData'), 'crash-dumps')
    mkdirSync(crashDir, { recursive: true })
    // 只保留最近 10 个转储（.dmp / .meta），避免长期使用无限增长。
    try {
      const dumps = readdirSync(crashDir)
        .map((name) => ({ name, full: join(crashDir, name), mtime: statSync(join(crashDir, name)).mtimeMs }))
        .filter((item) => item.name.endsWith('.dmp') || item.name.endsWith('.meta'))
        .sort((left, right) => right.mtime - left.mtime)
      for (const stale of dumps.slice(10)) unlinkSync(stale.full)
    } catch {
      /* 清理失败不影响崩溃上报初始化 */
    }
    app.setPath('crashDumps', crashDir)
    crashReporter.start({
      submitURL: '',
      uploadToServer: false,
      compress: true,
      productName: 'Haoyue'
    })
  } catch (error) {
    console.warn('Crash reporter initialization skipped:', error)
  }
}

function showScheduleNativeNotification(message: DaemonMessage): void {
  if (message.event === 'schedule.upcoming') {
    const name = notificationText(message, 'name') || '计划任务'
    showNativeNotification('计划任务提醒', `一分钟后「${name}」将自动执行`)
    return
  }

  if (message.event !== 'schedule.updated') return
  const name = notificationText(message, 'name') || notificationText(message, 'taskId') || '计划任务'
  const status = notificationText(message, 'status')
  const error = notificationText(message, 'error')

  if (status === 'cancelled') {
    showNativeNotification('计划任务已取消', `「${name}」已取消`)
    return
  }
  if (status === 'error') {
    const suffix = error ? `：${error}` : ''
    showNativeNotification('计划任务执行失败', `「${name}」执行失败${suffix}`)
    return
  }
  showNativeNotification('计划任务完成', `「${name}」已完成`)
}

/** 豆包式桌面悬浮球：64×64 透明置顶小窗，常驻主屏右下角。 */
function createFloatingBallWindow(): void {
  if (floatingBallWindow || process.env.HAOYUE_E2E === '1') return
  const size = 64
  const { workArea } = screen.getPrimaryDisplay()
  floatingBallWindow = new BrowserWindow({
    width: size,
    height: size,
    x: workArea.x + workArea.width - size - 24,
    y: workArea.y + workArea.height - size - 88,
    frame: false,
    transparent: true,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: join(__dirname, '../preload/ball.cjs'),
      sandbox: false,
      contextIsolation: true,
      nodeIntegration: false
    }
  })
  floatingBallWindow.setAlwaysOnTop(true, 'floating')
  floatingBallWindow.once('ready-to-show', () => floatingBallWindow?.showInactive())
  floatingBallWindow.on('closed', () => {
    floatingBallWindow = null
  })
  const rendererUrl = process.env['ELECTRON_RENDERER_URL']
  if (rendererUrl) void floatingBallWindow.loadURL(`${rendererUrl}/ball.html`)
  else void floatingBallWindow.loadFile(join(__dirname, '../renderer/ball.html'))
}

function createWindow(): void {
  const colors = nativeWindowColors()
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 820,
    minWidth: 760,
    minHeight: 620,
    show: false,
    backgroundColor: supportsMica ? '#00000000' : colors.background,
    ...(supportsMica ? { backgroundMaterial: 'mica' as const } : {}),
    title: 'Haoyue（浩玥）',
    icon: appIcon,
    titleBarStyle: 'hidden',
    titleBarOverlay:
      process.platform === 'darwin'
        ? false
        : {
            color: supportsMica ? '#00000000' : colors.titlebar,
            symbolColor: colors.symbols,
            height: 42
          },
    webPreferences: {
      preload: join(__dirname, '../preload/index.cjs'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      // 右侧工作区「浏览」页签用 <webview> 承载页面；附件的安全约束与白名单
      // 边界由 attachWebviewGuard 的 will-attach-webview / will-navigate 收口。
      webviewTag: true
    }
  })

  mainWindow.on('ready-to-show', () => {
    if (startHidden) {
      startHidden = false
      return
    }
    mainWindow?.show()
  })
  mainWindow.on('close', (event) => {
    if (!isQuitting) {
      event.preventDefault()
      // H26: first close asks explicitly whether to keep the app in the tray — without
      // it users see the window vanish and assume the app "ghost"ed (kept running).
      if (!existsSync(trayFlagPath())) {
        const choice = dialog.showMessageBoxSync(mainWindow!, {
          type: 'question',
          buttons: ['最小化到托盘', '退出应用'],
          defaultId: 0,
          cancelId: 0,
          message: '关闭窗口后要继续运行吗？',
          detail: '最小化到托盘会保留 Haoyue Runtime 与正在运行的任务，可从系统托盘重新打开窗口。'
        })
        if (choice === 1) {
          isQuitting = true
          app.quit()
          return
        }
        try {
          writeFileSync(trayFlagPath(), '1')
        } catch {
          /* non-fatal */
        }
      }
      mainWindow?.hide()
    }
  })
  mainWindow.on('closed', () => {
    mainWindow = null
  })
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('https://') || url.startsWith('http://')) void shell.openExternal(url)
    return { action: 'deny' }
  })
  // 渲染层是单页应用，任何整页跳转都意味着一次链接误点把应用导航走（返回键都回不来，
  // 且跳转后的页面不再是本应用）。这里拦下并交给系统浏览器，只放行开发服务器的
  // HMR 整页刷新（同一 origin）。
  mainWindow.webContents.on('will-navigate', (event, url) => {
    const current = mainWindow?.webContents.getURL() ?? ''
    const sameOrigin = (() => {
      try {
        return new URL(url).origin === new URL(current).origin
      } catch {
        return false
      }
    })()
    if (sameOrigin && (url.startsWith('http://localhost') || url.startsWith('http://127.0.0.1'))) return
    event.preventDefault()
    if (url.startsWith('https://') || url.startsWith('http://')) void shell.openExternal(url)
  })
  attachWebviewGuard(mainWindow, daemon)

  if (is.dev && process.env.ELECTRON_RENDERER_URL) void mainWindow.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
}

/**
 * 只接受主窗口顶层 frame 的 IPC。内嵌 <webview> 承载的是任意白名单站点：即使
 * 某次配置失误把 preload 挂到了 guest 上，也不该让它借通道读写本机文件。
 */
function registerIpc(): void {
  const logDir = daemonLogDir()
  const handle = <TArgs extends unknown[], TResult>(
    channel: string,
    handler: (event: Electron.IpcMainInvokeEvent, ...args: TArgs) => TResult
  ): void => {
    ipcMain.handle(channel, (event: Electron.IpcMainInvokeEvent, ...args: TArgs) => {
      if (!isTrustedIpcSender(event, mainWindow)) throw new Error(`拒绝来自不可信发送方的 IPC 调用：${channel}`)
      return handler(event, ...args)
    })
  }
  handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    supportsMica,
    defaultWorkspace: is.dev ? resolve(app.getAppPath(), '..') : app.getPath('userData'),
    documentsPath: app.getPath('documents'),
    userProfilePath: app.getPath('home'),
    logDir,
    daemonLogFile: join(logDir, 'daemon.log'),
    e2e: process.env.HAOYUE_E2E === '1'
  }))

  handle('app:daemon-log-tail', (_event, lines: number) => readDaemonLogTail(logDir, Number(lines)))

  handle('app:select-workspace', async () => {
    const options: Electron.OpenDialogOptions = {
      title: '选择项目文件夹',
      properties: ['openDirectory', 'createDirectory']
    }
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('app:select-skill-files', async () => {
    const options: Electron.OpenDialogOptions = {
      title: '导入全局技能',
      filters: [{ name: 'Skill 文件', extensions: ['md', 'zip'] }],
      properties: ['openFile', 'multiSelections']
    }
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
    if (result.canceled) return { paths: [] }
    return { paths: result.filePaths }
  })

  handle('app:select-model-directory', async () => {
    const options: Electron.OpenDialogOptions = {
      title: '选择模型目录',
      properties: ['openDirectory', 'createDirectory']
    }
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('app:select-gguf-file', async () => {
    const options: Electron.OpenDialogOptions = {
      title: '选择 GGUF 模型文件',
      filters: [{ name: 'GGUF 模型', extensions: ['gguf'] }],
      properties: ['openFile']
    }
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
    return result.canceled ? null : (result.filePaths[0] ?? null)
  })

  handle('app:select-files', async () => {
    const options: Electron.OpenDialogOptions = {
      title: '选择文件',
      properties: ['openFile', 'multiSelections']
    }
    const result = mainWindow ? await dialog.showOpenDialog(mainWindow, options) : await dialog.showOpenDialog(options)
    if (result.canceled) return []
    return result.filePaths
  })

  handle('app:read-file-base64', async (_event, path: string) => {
    try {
      // 安全边界：该通道面向图片附件，拒绝任意扩展名与超大文件，
      // 防止渲染层被攻破后获得任意文件读取原语。
      const filePath = requireAbsolutePath(path)
      const ext = extname(filePath).toLocaleLowerCase()
      if (!imageMediaTypes[ext]) return null
      const info = await stat(filePath)
      if (!info.isFile() || info.size > maxTotalImageBytes) return null
      const data = await readFile(filePath)
      return {
        data: data.toString('base64'),
        mediaType: imageMediaTypes[ext] || 'image/png',
        sizeBytes: data.byteLength
      }
    } catch {
      return null
    }
  })

  handle('app:read-media-base64', async (_event, path: string) => {
    try {
      // 安全边界：仅放行语音/视频产物扩展名，限制体积，防止渲染层获得任意文件读取原语。
      const filePath = requireAbsolutePath(path)
      const ext = extname(filePath).toLocaleLowerCase()
      const mediaType = audioMediaTypes[ext] || videoMediaTypes[ext]
      if (!mediaType) return null
      const info = await stat(filePath)
      if (!info.isFile()) return null
      const cap = audioMediaTypes[ext] ? maxAudioBytes : maxVideoBytes
      if (info.size > cap) return null
      const data = await readFile(filePath)
      return {
        data: data.toString('base64'),
        mediaType,
        sizeBytes: data.byteLength
      }
    } catch {
      return null
    }
  })

  handle('app:show-item', async (_event, path: string) => {
    shell.showItemInFolder(requireAbsolutePath(path))
  })

  handle('app:save-text-file', async (_event, defaultName: string, content: string) => {
    const options: Electron.SaveDialogOptions = {
      title: '保存文件',
      defaultPath: String(defaultName || 'export.txt')
    }
    const result = mainWindow ? await dialog.showSaveDialog(mainWindow, options) : await dialog.showSaveDialog(options)
    if (result.canceled || !result.filePath) return null
    writeFileSync(result.filePath, String(content), 'utf-8')
    return result.filePath
  })

  handle('app:close', () => mainWindow?.close())

  handle('app:open-devtools', () => {
    mainWindow?.webContents.openDevTools({ mode: 'detach' })
  })

  handle('app:notify', (_event, title: string, body: string) => {
    if (typeof title === 'string' && typeof body === 'string') showNativeNotification(title, body)
  })

  handle('app:set-theme', (_event, theme: 'system' | 'light' | 'dark') => {
    if (theme === 'system' || theme === 'light' || theme === 'dark') {
      nativeTheme.themeSource = theme
      syncNativeWindowTheme()
    }
  })

  handle('app:check-update', () => queryLatestVersion())

  handle('updates:status', (): UpdateStatus => updateManager?.getStatus() ?? disabledUpdateStatus())
  handle('updates:check', async (): Promise<UpdateStatus> => {
    if (!updateManager) return disabledUpdateStatus()
    return updateManager.check({ manual: true })
  })
  handle('updates:skip', async (_event, version: string): Promise<UpdateStatus> => {
    if (!updateManager) return disabledUpdateStatus()
    return updateManager.skipVersion(typeof version === 'string' ? version : undefined)
  })
  handle('updates:set-channel', async (_event, channel: string): Promise<UpdateStatus> => {
    if (!updateManager) return disabledUpdateStatus()
    return updateManager.setChannel(channel === 'beta' ? 'beta' : 'stable')
  })
  handle('updates:install', () => {
    updateManager?.install()
  })

  handle('app:startup-get', () => startupState())
  handle('app:startup-set', (_event, enabled: boolean) => applyStartup(Boolean(enabled)))
  handle('app:shortcuts-get', () => shortcutStates)
  handle('app:shortcuts-set', (_event, bindings: unknown) => {
    const record =
      bindings && typeof bindings === 'object' && !Array.isArray(bindings) ? (bindings as Record<string, string>) : {}
    return saveGlobalShortcuts(record)
  })
  handle('app:crash-dumps', () => listCrashDumps())
  handle('app:open-path', async (_event, path: string) => {
    const target = requireAbsolutePath(path)
    try {
      return await shell.openPath(target)
    } catch (error) {
      return error instanceof Error ? error.message : String(error)
    }
  })
  handle('system:detect', () => detectEnvironment())

  handle('assets:list', async (_event, roots: unknown) => {
    const list = Array.isArray(roots)
      ? roots
          .filter((root): root is string => typeof root === 'string')
          .slice(0, 64)
          .map((root) => requireAbsolutePath(root))
      : []
    ensureAssetWatchers(list)
    return listWorkspaceAssets(list)
  })
  handle('assets:thumbnail', async (_event, path: string) => createAssetThumbnail(requireAbsolutePath(path)))
  handle('assets:trash', async (_event, paths: unknown) => {
    const list = Array.isArray(paths)
      ? paths
          .filter((path): path is string => typeof path === 'string')
          .slice(0, 500)
          .map((path) => requireAbsolutePath(path))
      : []
    return trashAssets(list, { trashItem: (path) => shell.trashItem(path) })
  })
  handle('assets:preview', async (_event, path: string) => previewDocumentFile(requireAbsolutePath(path)))

  handle('project:open-terminal', (_event, path: string) => openProjectTerminal(requireAbsolutePath(path)))
  handle('project:git-overview', (_event, path: string) => getGitOverview(requireAbsolutePath(path)))
  handle('project:git-history', (_event, path: string) => getGitHistory(requireAbsolutePath(path)))
  handle('project:revert-file-diffs', (_event, workspace: string, patches: RevertDiffItem[]) =>
    revertFileDiffs(requireAbsolutePath(workspace), patches)
  )
  handle('project:git-create-branch', (_event, path: string, name: string) =>
    createGitBranch(requireAbsolutePath(path), name)
  )
  handle('project:git-push', (_event, path: string, forceWithLease: boolean) =>
    pushGitBranch(requireAbsolutePath(path), forceWithLease)
  )
  handle('project:git-worktrees', (_event, path: string) => getGitWorktrees(requireAbsolutePath(path)))
  handle('project:security-scan', (_event, path: string) => scanForSecrets(requireAbsolutePath(path)))

  // 可视化浏览器：导航前校验白名单（与无头 browser 工具同一份 config.web.allowedSites）。
  handle('web:check-url', (_event, url: string) => checkBrowserUrl(daemon, url))
  handle('web:open-external', (_event, url: string) => {
    if (!url.startsWith('https://') && !url.startsWith('http://')) return undefined
    return shell.openExternal(url)
  })

  handle('daemon:connect', () => daemon.connect())

  handle('connection:get', (): ConnectionSettingsView => ({
    mode: connectionSettings.mode,
    host: connectionSettings.host,
    port: connectionSettings.port,
    hasToken: Boolean(connectionSettings.token)
  }))

  handle('connection:set', async (_event, update: ConnectionUpdate): Promise<{ ok: boolean; error?: string }> => {
    const candidate = mergedConnectionUpdate(update)
    const problem = connectionSettingsProblem(candidate)
    if (problem) return { ok: false, error: problem }
    if (candidate.mode === 'lan' && !candidate.token) return { ok: false, error: '请填写局域网 Runtime 的握手令牌' }

    writeConnectionSettings(connectionFile(), candidate)
    applyConnectionSettings(candidate)
    if (candidate.mode === 'lan') {
      void daemon.connect().catch(() => undefined)
      return { ok: true }
    }
    try {
      await ensureDaemonRunning()
      return { ok: true }
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : String(error) }
    }
  })

  // 试连使用独立的客户端实例：不能打断当前连接，也不改变已保存的设置。
  handle('connection:test', async (_event, update: ConnectionUpdate): Promise<ConnectionTestResult> => {
    const candidate = mergedConnectionUpdate(update)
    const problem = connectionSettingsProblem(candidate)
    if (problem) return { ok: false, endpoint: '', error: problem }
    if (candidate.mode === 'lan' && !candidate.token) {
      return { ok: false, endpoint: '', error: '请填写局域网 Runtime 的握手令牌' }
    }
    const { target, auth } = connectionTarget(candidate)
    const endpoint = targetLabel(target)
    const probe = new DaemonClient({ target, auth })
    try {
      const state = await probe.connect()
      return state.connected
        ? { ok: true, endpoint, protocolVersion: state.protocolVersion }
        : { ok: false, endpoint, error: state.error ?? '无法连接' }
    } catch (error) {
      return { ok: false, endpoint, error: error instanceof Error ? error.message : String(error) }
    } finally {
      probe.disconnect()
    }
  })

  handle('connection:reveal-token', () => connectionSettings.token)
  handle('connection:local-token', () => readDaemonToken())
  // 结构化回包：ipcMain.handle 的 reject 会把 Error 压成字符串，code/method 到不了渲染进程。
  handle(
    'daemon:request',
    async (
      _event,
      method: string,
      params?: Record<string, unknown>,
      options?: DaemonRequestOptions
    ): Promise<DaemonRpcResult> => {
      try {
        return { ok: true, message: await daemon.request(method, params, options) }
      } catch (error) {
        return { ok: false, error: toDaemonRpcError(error, method) }
      }
    }
  )

  daemon.on('event', (message) => {
    // 审批请求：窗口不在前台时用可操作通知提醒，允许/拒绝可直接在通知上完成。
    if (message.event === 'approval_request' && !mainWindow?.isFocused()) {
      showApprovalNotification(message)
    }
    // 浮层绑定发起电脑操作的会话：别的会话跑完工具时不能把它收走。
    const overlaySessionId = getComputerOverlaySessionId()
    const fromOverlaySession = overlaySessionId === undefined || message.sessionId === overlaySessionId
    if (message.event === 'tool_start' && (message.data === 'computer' || message.data === 'computer_inspect')) {
      // 必须带上 sessionId：daemon 的 agent.cancel 在 params 为空时会取消「本连接上
      // 所有活跃回合」（见 DaemonServer 该分支的兜底语义），浮层「停止」会顺手杀掉
      // 另一个会话正在跑的任务。
      const overlaySession = message.sessionId
      showComputerOverlay(() => {
        void daemon
          .request('agent.cancel', overlaySession ? { sessionId: overlaySession } : undefined)
          .catch(() => undefined)
      }, overlaySession)
    } else if (
      message.event === 'tool_done' &&
      fromOverlaySession &&
      (message.data?.includes('computer') || isComputerOverlayActive())
    ) {
      scheduleHideComputerOverlay(900)
    } else if (
      (message.event === 'done' || message.event === 'cancelled' || message.event === 'error') &&
      fromOverlaySession
    ) {
      hideComputerOverlay(true)
    }

    showScheduleNativeNotification(message)
    mainWindow?.webContents.send('daemon:event', message)
  })
  daemon.on('state', (state) => mainWindow?.webContents.send('daemon:state', state))
}

startCrashReporting()

const hasSingleInstanceLock = app.requestSingleInstanceLock()
if (!hasSingleInstanceLock) {
  app.quit()
} else {
  app.on('second-instance', () => {
    showMainWindow()
  })

  app.whenReady().then(async () => {
    registerIpc()
    // AUMID 必须与已注册的快捷方式一致，否则 Windows 任务栏图标会解析为空白：
    // - 安装版（NSIS 装到 %LOCALAPPDATA%\Programs\Haoyue）：快捷方式由 electron-builder 注册为 appId
    // - 便携版/开发版：AUMID 从未注册，回退到 exe 路径（Electron 默认可解析出 exe 内嵌图标）
    const installedExe = join(process.env.LOCALAPPDATA ?? '', 'Programs', 'Haoyue', 'Haoyue.exe')
    const isInstalledCopy =
      process.platform === 'win32' &&
      existsSync(installedExe) &&
      installedExe.toLowerCase() === process.execPath.toLowerCase()
    electronApp.setAppUserModelId(isInstalledCopy ? 'com.hoilai.haoyue' : process.execPath)
    app.on('browser-window-created', (_, window) => optimizer.watchWindowShortcuts(window))
    createTray()
    // 连接偏好必须在任何 daemon 访问之前应用：它决定 DaemonClient 连本机还是局域网。
    applyConnectionSettings(readConnectionSettings(connectionFile()))
    if (connectionSettings.mode === 'lan') {
      // 远程模式：不拉起本机 Runtime，也不弹启动失败框；连不上由设置页与重连提示引导。
      if (connectionSettings.host) void daemon.connect().catch(() => undefined)
    } else {
      await ensureDaemonRunning().catch((error) => {
        console.error('Unable to start Haoyue Runtime:', error)
        // 启动失败必须让用户看到，而不是永远停留在笼统的「连接失败」。
        // E2E 冒烟（CI 无 Runtime 环境）跳过阻塞式模态框：showErrorBox 会卡住事件循环，
        // 主窗口永远建不出来，只能验证离线首屏。
        if (process.env.HAOYUE_E2E === '1') return
        dialog.showErrorBox('Haoyue Runtime 启动失败', error instanceof Error ? error.message : String(error))
      })
    }
    createWindow()
    createFloatingBallWindow()
    registerGlobalShortcuts()
    const updaterEnabled =
      app.isPackaged && (process.platform === 'win32' || process.platform === 'linux') && process.env.HAOYUE_E2E !== '1'
    updateManager = createUpdateManager({
      enabled: updaterEnabled,
      disabledReason:
        process.platform === 'win32' || process.platform === 'linux'
          ? '开发模式或未打包版本不启用自动更新'
          : '当前平台暂不支持应用内自动更新，请从发布页下载新版本',
      currentVersion: app.getVersion(),
      prefsFile: join(app.getPath('userData'), 'update-prefs.json'),
      onStatus: (status) => mainWindow?.webContents.send('updates:status-changed', status),
      onDownloaded: (status) => {
        showNativeNotification('更新已下载', `v${status.latestVersion ?? ''} 已准备好安装，点击前往重启更新`, {
          onClick: () => sendAppAction({ type: 'open-about' })
        })
      }
    })
    nativeTheme.on('updated', syncNativeWindowTheme)
    // Windows 安装版由 electron-updater 静默下载安装；Linux 打包版自动检查并引导前往 Releases 下载；其它平台保留提示。
    if (!updaterEnabled && process.platform !== 'win32' && process.platform !== 'linux') {
      void promptForUpdates().catch(() => undefined)
    }

    app.on('activate', () => {
      showMainWindow()
    })
  })
}

app.on('before-quit', (event) => {
  isQuitting = true
  try {
    globalShortcut.unregisterAll()
  } catch {
    /* 退出阶段忽略 */
  }
  updateManager?.dispose()
  for (const watcher of assetWatchers.values()) watcher.close()
  assetWatchers.clear()
  if (assetWatchTimer) {
    clearTimeout(assetWatchTimer)
    assetWatchTimer = null
  }
  if (daemonRestartTimer) {
    clearTimeout(daemonRestartTimer)
    daemonRestartTimer = null
  }
  destroyComputerOverlay()
  if (trayRefreshTimer) {
    clearInterval(trayRefreshTimer)
    trayRefreshTimer = null
  }
  if (tray) {
    tray.destroy()
    tray = null
  }
  if (!managedDaemon || runtimeShutdownStarted) {
    daemon.disconnect()
    return
  }
  event.preventDefault()
  runtimeShutdownStarted = true
  void stopManagedDaemon().finally(() => app.quit())
})

app.on('window-all-closed', () => {
  if (isQuitting) app.quit()
})
