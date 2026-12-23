// 事件名、错误码与方法清单的唯一事实源是 contracts/daemon-contract.json
// （由 haoyue_runtime 的 DaemonContract 导出，scripts/generate-contract.mjs 生成下方引用）。
import type { DaemonErrorCode, DaemonEventName } from './daemon-contract.gen.js'
import { DAEMON_ERROR_CODES } from './daemon-contract.gen.js'
export type { DaemonEventName } from './daemon-contract.gen.js'
export type { DaemonMethod } from './daemon-contract.gen.js'
export {
  DAEMON_BROADCAST_EVENTS,
  DAEMON_ERROR_CODES,
  DAEMON_EVENT_NAMES,
  DAEMON_METHODS,
  DAEMON_STREAM_EVENTS,
  DAEMON_TERMINAL_EVENTS
} from './daemon-contract.gen.js'

export interface DaemonMessage {
  id: number
  event: DaemonEventName
  data: string
  /** Structured metadata for tool and file-diff events. */
  details?: Record<string, unknown>
  /** Session that owns a streamed agent event. Present for chat turn events. */
  sessionId?: string
  requestMethod?: string
}

/**
 * daemon error 事件的契约化异常：跨语言行为分支以 code 为准（见契约 errorCodes），
 * message 仅是人类可读展示文本，禁止对其做字符串匹配。
 */
export class DaemonError extends Error {
  readonly code: DaemonErrorCode
  /** 发起请求的方法名，便于上层按方法分类处理。 */
  readonly method?: string

  constructor(code: DaemonErrorCode, message: string, method?: string) {
    super(message)
    this.name = 'DaemonError'
    this.code = code
    this.method = method
  }
}

/** 从 error 事件信封提取契约错误码；旧版 daemon 未携带 details.code 时回退为 unknown。 */
export function errorCodeOf(message: DaemonMessage): DaemonErrorCode {
  const code = message.details?.['code']
  return typeof code === 'string' && (DAEMON_ERROR_CODES as readonly string[]).includes(code)
    ? (code as DaemonErrorCode)
    : 'unknown'
}

/** `daemon:request` 跨 IPC 的错误信封：Electron 会丢失 Error 上的自定义属性，故用纯对象传递。 */
export interface DaemonRpcError {
  code: DaemonErrorCode
  message: string
  method: string
}

/**
 * `daemon:request` 的跨 IPC 返回值。成功回显原 DaemonMessage，失败回结构化错误，
 * 而不是让 ipcMain.handle 直接 reject——reject 后 code/method 在渲染进程不可见。
 */
export type DaemonRpcResult = { ok: true; message: DaemonMessage } | { ok: false; error: DaemonRpcError }

/** 渲染进程侧的契约化异常：行为分支看 code，message 仅展示。 */
export class DaemonRequestError extends Error {
  readonly code: DaemonErrorCode
  readonly method: string

  constructor(code: DaemonErrorCode, message: string, method: string) {
    super(message)
    this.name = 'DaemonRequestError'
    this.code = code
    this.method = method
  }
}

/** 主进程侧：把客户端异常归一化为可跨 IPC 的错误信封。 */
export function toDaemonRpcError(error: unknown, method: string): DaemonRpcError {
  if (error instanceof DaemonError) {
    return { code: error.code, message: error.message, method: error.method ?? method }
  }
  return {
    code: 'unknown',
    message: error instanceof Error ? error.message : String(error),
    method
  }
}

/** 渲染进程侧：把结构化结果还原为消息或抛出带 code/method 的异常。 */
export function unwrapDaemonResult(result: DaemonRpcResult): DaemonMessage {
  if (result.ok) return result.message
  throw new DaemonRequestError(result.error.code, result.error.message, result.error.method)
}

export interface DaemonState {
  connected: boolean
  endpoint: string
  error?: string
  /** Daemon 侧协议版本（握手响应回报；断连后保留上次读数供关于页展示）。 */
  protocolVersion?: string
}

/** Optional per-request controls passed from the renderer to the daemon client. */
export interface DaemonRequestOptions {
  /** Rejects the request when no event or terminal response arrives within this window. */
  timeoutMs?: number
}

/** 桌面端连哪台 Runtime：本机（管道 / socket）或局域网（TCP + 挑战应答）。 */
export type ConnectionMode = 'local' | 'lan'

export interface ConnectionSettingsView {
  mode: ConnectionMode
  host: string
  port: number
  /** 令牌只回报是否已保存，原文需显式调用 revealToken()。 */
  hasToken: boolean
}

export interface ConnectionUpdate {
  mode: ConnectionMode
  host: string
  port: number
  /** 省略 = 保留已保存令牌；null = 清除；字符串 = 替换。 */
  token?: string | null
}

export interface ConnectionTestResult {
  ok: boolean
  /** 实际尝试的连接目标（命名管道或 host:port），便于用户核对。 */
  endpoint: string
  error?: string
  protocolVersion?: string
}

export interface AppInfo {
  version: string
  platform: 'aix' | 'darwin' | 'freebsd' | 'linux' | 'openbsd' | 'sunos' | 'win32' | 'android'
  supportsMica: boolean
  defaultWorkspace: string
  /** Used only to migrate the legacy project that Desktop implicitly created here. */
  documentsPath: string
  /** Home profile used to reject non-project paths (user profile / Haoyue state dir). */
  userProfilePath: string
  /** 后台（daemon）原生输出落盘目录；诊断页要能打开它，否则用户按提示「去看日志」却找不到文件。 */
  logDir: string
  daemonLogFile: string
  /** E2E 自动化冒烟模式（HAOYUE_E2E=1）：渲染进程跳过启动重连弹窗，避免离线测试被遮挡/误退出。 */
  e2e?: boolean
}

/** `daemon.log` 尾部若干行（已在主进程脱敏）。 */
export interface DaemonLogTailInfo {
  path: string
  text: string
  totalBytes: number
  skippedBytes: number
  error?: string
}

export type AppearanceTheme = 'system' | 'light' | 'dark'

export interface GitOverview {
  isRepository: boolean
  root: string
  branch: string
  status: string[]
  diff: string
  error?: string
}

export interface GitCommit {
  hash: string
  shortHash: string
  author: string
  authoredAt: string
  subject: string
}

export interface GitHistory {
  commits: GitCommit[]
  error?: string
}

/** 新建分支结果（分支名在成功/失败时都回传，便于 UI 提示）。 */
export interface GitBranchCreateResult {
  ok: boolean
  branch: string
  error?: string
}

/** 推送结果：ok=false 时 error 为可展示原因（如 --force-with-lease 拒绝覆盖远端）。 */
export interface GitPushResult {
  ok: boolean
  error?: string
}

/** 一条 git worktree 条目（git worktree list --porcelain 解析结果）。 */
export interface GitWorktreeEntry {
  /** 工作树绝对路径（相对路径已按仓库根解析）。 */
  path: string
  /** 当前分支名；detached HEAD 时为空串。 */
  branch: string
  /** HEAD 提交短哈希。 */
  head?: string
  /** 裸仓库标记。 */
  bare: boolean
}

/** 仓库全部工作树（含主工作树），供「编码 → Worktrees 工作区索引」展示与刷新。 */
export interface GitWorktreesResult {
  worktrees: GitWorktreeEntry[]
  error?: string
}

/** 安全快速扫描的一条发现。 */
export interface SecurityFinding {
  file: string
  line: number
  kind: string
  severity: 'high' | 'medium'
}

/** 安全快速扫描结果（「编码 → 安全」三层渐进式扫描的第一层：密钥与敏感信息）。 */
export interface SecurityScanResult {
  findings: SecurityFinding[]
  scannedFiles: number
  error?: string
}

export interface DesktopSkillFileSelection {
  paths: string[]
  warning?: string
}

export interface RevertDiffItem {
  filePath: string
  diff: string
}

export interface RevertDiffsResult {
  reverted: string[]
  failed: Array<{ filePath: string; reason: string }>
}

/** 可视化浏览器导航前的白名单校验结果（主进程 web:check-url）。 */
export interface WebNavigationCheck {
  ok: boolean
  /** ok 为 true 时回填的规范化地址（补全 scheme 后的完整 URL）。 */
  url?: string
  /** ok 为 false 时的拒绝原因，直接展示给用户。 */
  reason?: string
}

/** 被主进程拦下的导航（页面内链接 / window.open 命中白名单外站点）。 */
export interface WebBlockedNotice {
  url: string
  reason?: string
}

/** Tauri 壳原生子 WebView 的状态快照（由 Rust 侧 `browser:state` 事件推送）。 */
export interface NativeBrowserState {
  /** 当前顶层地址；尚未打开过页面时为空字符串。 */
  url: string
  loading: boolean
  canBack: boolean
  canForward: boolean
  /** 最近一次被拦截或打开失败的原因。 */
  error?: string
}

/**
 * Tauri 壳内置浏览器的原生子 WebView 控制接口。
 * 边界坐标均为物理像素（相对主窗口客户区），由渲染进程按占位元素测量后上报。
 */
export interface NativeBrowserApi {
  /** 打开白名单内地址；首次调用创建子 WebView，参数为未规范化地址时抛错。 */
  open(url: string): Promise<void>
  /** 上报占位元素边界；宽高不足 1px 视为隐藏。 */
  setBounds(x: number, y: number, width: number, height: number): Promise<void>
  /** 仅隐藏（页签切走 / 面板收起，保留页面状态）。 */
  hide(): Promise<void>
  /** 销毁子 WebView 并清空历史（组件卸载）。 */
  close(): Promise<void>
  reload(): Promise<void>
  stop(): Promise<void>
  back(): Promise<void>
  forward(): Promise<void>
  onState(listener: (state: NativeBrowserState) => void): () => void
}

/** 桌面端新版本检查结果：只读 GitHub Releases 最新正式版。 */
export interface UpdateCheckResult {
  status: 'update' | 'latest' | 'unavailable'
  /** 远端最新版本号（去掉前缀 v）。 */
  version?: string
  /** 发布页地址（仅 github.com）。 */
  url?: string
  /** 离线、限流或响应异常时的原因，仅用于展示，不阻塞启动。 */
  error?: string
}

/** 桌面端自动更新状态（electron-updater 驱动的完整闭环：检查 → 下载 → 重启安装）。 */
export type UpdateChannel = 'stable' | 'beta'
export type UpdatePhase =
  'disabled' | 'idle' | 'checking' | 'available' | 'downloading' | 'downloaded' | 'not-available' | 'error'

export interface UpdateStatus {
  phase: UpdatePhase
  currentVersion: string
  channel: UpdateChannel
  /** 远端最新版本号（已知时）。 */
  latestVersion?: string
  /** 发布说明（Markdown 文本，过长时由主进程截断）。 */
  releaseNotes?: string
  releaseDate?: string
  /** 下载进度 0-100。 */
  progress?: number
  transferred?: number
  total?: number
  /** 已下载完成，可调用 updates.install() 重启安装。 */
  canInstall: boolean
  /** Linux 等无应用内静默安装载体的平台：发现更新后引导用户前往 Releases 下载。 */
  manualDownload?: boolean
  /** 用户在该版本上选择「跳过此版本」时记录。 */
  skippedVersion?: string
  /** phase=disabled 的原因（如开发模式未打包）或错误信息。 */
  message?: string
  /** 最近一次完成检查（成功或失败）的时间（ISO 8601）。 */
  lastCheckedAt?: string
}

/** 本地模型 GPU 加速扩展（CUDA 12）状态：精简安装包默认只带 CPU 后端，按需下载补齐。 */
export type AccelPhase = 'unsupported' | 'idle' | 'downloading' | 'installed' | 'error'

export interface AccelStatus {
  /** 当前平台 / 运行方式是否支持加速扩展（仅 Windows 且能找到 Runtime 时为 true）。 */
  supported: boolean
  /** Runtime 目录下 CUDA 后端文件是否齐全。 */
  installed: boolean
  phase: AccelPhase
  /** 扩展包所属的 Release 版本号（开始安装后已知）。 */
  latestVersion?: string
  /** 下载进度 0-100。 */
  progress?: number
  transferred?: number
  total?: number
  message?: string
}

/** 仅 Tauri 壳提供：精简安装包配套的 CUDA12 加速扩展管理。 */
export interface AccelApi {
  status(): Promise<AccelStatus>
  /** 下载、校验并解压扩展包到 Runtime 目录；完成后返回最新状态，进度经 onStatus 推送。 */
  install(): Promise<AccelStatus>
  /** 选择本地已下载的扩展包，校验官方 SHA-256 后解压到 Runtime 目录（离线导入）。 */
  importLocal(): Promise<AccelStatus>
  /** 移除已安装的 CUDA12 后端文件（重启后恢复 CPU 推理）。 */
  remove(): Promise<AccelStatus>
  onStatus(listener: (status: AccelStatus) => void): () => void
}

/** 主进程 → 渲染进程的应用级动作（全局快捷键 / 托盘菜单 / 系统通知触发）。 */
export interface AppAction {
  type:
    | 'new-task'
    | 'open-session'
    | 'screenshot'
    | 'ask-selection'
    | 'export-diagnostics'
    | 'open-assets'
    | 'open-onboarding'
    | 'open-approval'
    | 'open-about'
  sessionId?: string
  /** 审批通知点击时定位的审批调用 id。 */
  callId?: string
  /** 截图提问时主进程落盘的 PNG 绝对路径。 */
  path?: string
  /** 划词提问时从前台应用取到的选中文字。 */
  text?: string
}

export interface StartupItemState {
  /** Linux 等平台不支持时 false。 */
  supported: boolean
  enabled: boolean
  /** 是否允许在设置页切换（便携版/开发模式可能不可用）。 */
  configurable: boolean
  message?: string
}

export interface ShortcutBindingState {
  id: 'toggle-window' | 'new-task' | 'screenshot' | 'open-assets' | 'ask-selection'
  label: string
  accelerator: string
  defaultAccelerator: string
  registered: boolean
  error?: string
}

export interface CrashDumpFile {
  name: string
  sizeBytes: number
  modifiedAt: string
}

export interface CrashDumpInfo {
  dir: string
  files: CrashDumpFile[]
}

/** 新手引导环境探测结果（本机硬件 + 已运行的本地模型服务）。 */
export interface DetectedLocalRuntime {
  id: 'ollama' | 'lmstudio'
  label: string
  available: boolean
  endpoint: string
  models: string[]
}

export interface LocalModelRecommendation {
  /** 建议的最低内存（GB）。 */
  minMemoryGB: number
  label: string
  note: string
}

export interface EnvironmentDetection {
  platform: string
  cpuCount: number
  totalMemoryGB: number
  freeMemoryGB: number
  /** 当前用户目录所在磁盘可用空间（GB）。 */
  diskFreeGB?: number
  gpus: string[]
  localRuntimes: DetectedLocalRuntime[]
  recommendations: LocalModelRecommendation[]
}

/** 产物类型：按扩展名归类的统一资产条目。 */
export type AssetKind = 'image' | 'video' | 'document' | 'sheet' | 'slides' | 'audio' | 'other'

export interface AssetItem {
  /** 文件绝对路径。 */
  path: string
  /** 所属工作区（项目）根目录绝对路径。 */
  workspace: string
  /** 工作区显示名（主进程按目录名填写）。 */
  workspaceName: string
  name: string
  kind: AssetKind
  extension: string
  sizeBytes: number
  modifiedAt: string
  /** 相对 `.haoyue/outputs` 的路径，便于分类展示。 */
  relativePath: string
}

export interface AssetTrashResult {
  trashed: string[]
  failed: Array<{ path: string; error: string }>
}

export interface DocumentPreviewResult {
  ok: boolean
  kind: 'html' | 'text'
  content: string
  error?: string
}

export interface DesktopApi {
  getAppInfo(): Promise<AppInfo>
  selectWorkspace(): Promise<string | null>
  selectFiles(): Promise<string[]>
  readFileBase64(path: string): Promise<{ data: string; mediaType: string; sizeBytes: number } | null>
  /** 读取语音/视频产物（仅放行媒体扩展名，体积受限），供朗读与视频预览播放。 */
  readMediaBase64(path: string): Promise<{ data: string; mediaType: string; sizeBytes: number } | null>
  getPathForFile(file: File): string
  selectSkillFiles(): Promise<DesktopSkillFileSelection>
  selectModelDirectory(): Promise<string | null>
  selectGgufFile(): Promise<string | null>
  showItemInFolder(path: string): Promise<void>
  saveTextFile(defaultName: string, content: string): Promise<string | null>
  readDaemonLogTail(lines: number): Promise<DaemonLogTailInfo>
  closeApp(): Promise<void>
  openDevTools(): Promise<void>
  setTheme(theme: AppearanceTheme): Promise<void>
  notify(title: string, body: string): Promise<void>
  updates: {
    /** 查询 GitHub Releases 最新正式版；离线/限流时返回 unavailable 而不是抛错。 */
    check(): Promise<UpdateCheckResult>
    /** 当前自动更新状态（应用内更新器）。 */
    status(): Promise<UpdateStatus>
    /** 主动检查并自动下载（静默下载由 electron-updater 完成）。 */
    checkForUpdates(): Promise<UpdateStatus>
    /** 跳过指定版本（后续检查不再提示）。 */
    skipVersion(version: string): Promise<UpdateStatus>
    /** 切换更新通道（stable / beta）。 */
    setChannel(channel: UpdateChannel): Promise<UpdateStatus>
    /** 退出并安装已下载的更新。 */
    install(): Promise<void>
    onStatus(listener: (status: UpdateStatus) => void): () => void
  }
  /** 仅 Tauri 壳提供：精简安装包按需补齐 CUDA12 加速扩展（Electron 版安装包已内置 CUDA 后端，无需该命名空间）。 */
  accel?: AccelApi
  app: {
    /** 主进程应用级动作（全局快捷键 / 托盘 / 通知）。 */
    onAction(listener: (action: AppAction) => void): () => void
    getStartupState(): Promise<StartupItemState>
    setStartupEnabled(enabled: boolean): Promise<StartupItemState>
    getShortcuts(): Promise<ShortcutBindingState[]>
    /** 传入 id → accelerator 映射；空字符串表示禁用该快捷键。 */
    setShortcuts(bindings: Record<string, string>): Promise<ShortcutBindingState[]>
    getCrashDumps(): Promise<CrashDumpInfo>
    /** 用系统默认程序打开绝对路径文件；返回空字符串表示成功，否则为错误信息。 */
    /** Readonly path open used by the asset hub "open with system app" action. */
    openPath(path: string): Promise<string>
  }
  system: {
    /** 新手引导环境探测：内存 / CPU / GPU / 本机 Ollama 与 LM Studio。 */
    detectEnvironment(): Promise<EnvironmentDetection>
  }
  assets: {
    /** 扫描各工作区（及用户目录）下的 `.haoyue/outputs` 产物。 */
    list(roots: string[]): Promise<AssetItem[]>
    /** 移入系统回收站（可恢复），不是永久删除。 */
    trash(paths: string[]): Promise<AssetTrashResult>
    /** 应用内预览：docx / xlsx / pptx 解析为 HTML，文本类返回原文。 */
    preview(path: string): Promise<DocumentPreviewResult>
    /** 主进程生成缩略图（data URL），避免把整张原图经 IPC 传到渲染进程。 */
    thumbnail(path: string): Promise<string | null>
    /** 监听工作区 `.haoyue/outputs` 变化（防抖后通知）。返回取消订阅函数。 */
    onChanged(listener: () => void): () => void
  }
  project: {
    openTerminal(path: string): Promise<void>
    gitOverview(path: string): Promise<GitOverview>
    gitHistory(path: string): Promise<GitHistory>
    revertFileDiffs(workspace: string, patches: RevertDiffItem[]): Promise<RevertDiffsResult>
    /** 新建分支（git checkout -b）；分支名由调用方按「编码 → Git → 分支前缀」预填。 */
    createGitBranch(path: string, name: string): Promise<GitBranchCreateResult>
    /** 推送当前分支到 origin；forceWithLease=true 时追加 --force-with-lease。 */
    pushGitBranch(path: string, forceWithLease: boolean): Promise<GitPushResult>
    /** 列出仓库全部工作树（git worktree list），供工作区索引展示。 */
    gitWorktrees(path: string): Promise<GitWorktreesResult>
    /** 安全快速扫描：扫描工作区密钥/口令/私钥等敏感信息（三层渐进式扫描的第一层）。 */
    securityScan(path: string): Promise<SecurityScanResult>
  }
  web: {
    /** 校验并规范化地址栏输入；拒绝原因直接可展示。 */
    checkUrl(url: string): Promise<WebNavigationCheck>
    /** 在系统默认浏览器中打开（webview 内的 target=_blank 一律不弹新窗口）。 */
    openExternal(url: string): Promise<void>
    onBlocked(listener: (notice: WebBlockedNotice) => void): () => void
    /**
     * 仅 Tauri 壳提供：原生子 WebView 浏览器（Electron 版直接使用 `<webview>` 标签，无需该命名空间）。
     * 所有导航在 Rust 侧 `on_navigation` 再按白名单兜底拦截，命中外部站点时通过 `onBlocked` 通知。
     */
    browser?: NativeBrowserApi
  }
  daemon: {
    connect(): Promise<DaemonState>
    request(method: string, params?: Record<string, unknown>, options?: DaemonRequestOptions): Promise<DaemonRpcResult>
    onEvent(listener: (message: DaemonMessage) => void): () => void
    onState(listener: (state: DaemonState) => void): () => void
  }
  connection: {
    get(): Promise<ConnectionSettingsView>
    /** 校验并持久化连接偏好；切换到本机模式时会确保本机 Runtime 已启动。 */
    set(update: ConnectionUpdate): Promise<{ ok: boolean; error?: string }>
    /** 用给定参数试连（不改动当前连接与已保存设置）。 */
    test(update: ConnectionUpdate): Promise<ConnectionTestResult>
    /** 已保存的局域网令牌原文（「显示/复制令牌」用）。 */
    revealToken(): Promise<string | null>
    /** 本机 daemon 的握手令牌：配对另一台桌面时粘贴到它的连接设置里。 */
    localToken(): Promise<string | null>
  }
}

/**
 * Normalizes a renderer payload into cloneable JSON before it crosses the
 * Electron IPC boundary. Vue `reactive()` values are Proxy objects, and the
 * structured clone algorithm rejects them with
 * "An object could not be cloned." — daemon requests are JSON on the wire, so
 * round-tripping through JSON both fixes that and drops `undefined` fields.
 */
export function toIpcPayload<T>(value: T): T {
  if (value === null || typeof value !== 'object') return value
  return JSON.parse(JSON.stringify(value)) as T
}
