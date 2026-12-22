import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname } from 'node:path'
import { createRequire } from 'node:module'
import type { UpdateChannel, UpdateStatus } from '../shared/ipc.js'
import { checkForUpdate, type UpdateCheckResult } from './update-check.js'

/**
 * 桌面端自动更新：封装 electron-updater（NSIS 增量更新）。
 *
 * - 发布侧：electron-builder 生成 `latest.yml` 与 `.blockmap`（GitHub provider），随 Release 资产上传；
 * - 应用侧：静默检查 → 自动后台下载 → 下载完成后由用户选择「重启并安装」；支持跳过版本与稳定/测试通道；
 * - 开发 / 未打包环境不启用更新器（避免读取不存在的 app-update.yml），仅返回 disabled 状态。
 */

export interface UpdatePrefs {
  channel: UpdateChannel
  skippedVersion: string
}

export const DEFAULT_UPDATE_PREFS: UpdatePrefs = { channel: 'stable', skippedVersion: '' }

export function normalizeUpdateChannel(value: unknown): UpdateChannel {
  return value === 'beta' ? 'beta' : 'stable'
}

export function readUpdatePrefs(file: string): UpdatePrefs {
  try {
    const raw = JSON.parse(readFileSync(file, 'utf8')) as Record<string, unknown>
    return {
      channel: normalizeUpdateChannel(raw.channel),
      skippedVersion: typeof raw.skippedVersion === 'string' ? raw.skippedVersion.trim() : ''
    }
  } catch {
    return { ...DEFAULT_UPDATE_PREFS }
  }
}

export function writeUpdatePrefs(file: string, prefs: UpdatePrefs): void {
  try {
    mkdirSync(dirname(file), { recursive: true })
    writeFileSync(file, `${JSON.stringify(prefs, null, 2)}\n`, 'utf8')
  } catch {
    /* 偏好写盘失败不影响本次会话内的更新状态 */
  }
}

/** electron-updater 的 releaseNotes 可能是字符串或版本数组，统一截断成可展示文本。 */
export function normalizeReleaseNotes(raw: unknown, limit = 2400): string {
  let text = ''
  if (typeof raw === 'string') {
    text = raw
  } else if (Array.isArray(raw)) {
    text = raw
      .map((entry) => {
        if (typeof entry === 'string') return entry
        if (entry && typeof entry === 'object') {
          const note = (entry as { note?: unknown; version?: unknown }).note
          return typeof note === 'string' ? note : ''
        }
        return ''
      })
      .filter(Boolean)
      .join('\n\n')
  }
  const trimmed = text.trim()
  return trimmed.length > limit ? `${trimmed.slice(0, limit)}\n…` : trimmed
}

function errorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error)
  return raw.length > 400 ? `${raw.slice(0, 400)}…` : raw
}

interface ElectronUpdaterInfo {
  version?: string
  releaseNotes?: unknown
  releaseDate?: string
}

interface ElectronUpdaterLike {
  autoDownload: boolean
  autoInstallOnAppQuit: boolean
  allowPrerelease: boolean
  channel: string | null
  logger: unknown
  on(event: string, listener: (...args: unknown[]) => void): unknown
  checkForUpdates(): Promise<unknown>
  downloadUpdate(): Promise<unknown>
  quitAndInstall(isSilent?: boolean, isForceRunAfter?: boolean): void
}

export interface UpdateManagerOptions {
  /** 打包版才启用；开发 / E2E 环境传 false。 */
  enabled: boolean
  /** 未启用时的原因文案（展示在关于页）。 */
  disabledReason?: string
  currentVersion: string
  prefsFile: string
  onStatus: (status: UpdateStatus) => void
  onDownloaded?: (status: UpdateStatus) => void
  /** 仅测试注入：替换 electron-updater 的加载逻辑。 */
  loadAutoUpdater?: () => ElectronUpdaterLike | null
  /** 仅测试注入：覆盖当前平台判定（Linux 走「检查 + 引导下载」模式）。 */
  platform?: NodeJS.Platform
  /** 仅测试注入：Linux 模式的远端版本检查实现。 */
  checkReleaseUpdate?: () => Promise<UpdateCheckResult>
  /** 启动后静默检查的延迟（毫秒），0 表示不自动检查。 */
  autoCheckDelayMs?: number
  logger?: (message: string) => void
}

export interface UpdateManager {
  getStatus(): UpdateStatus
  check(options?: { manual?: boolean }): Promise<UpdateStatus>
  skipVersion(version?: string): Promise<UpdateStatus>
  setChannel(channel: UpdateChannel): Promise<UpdateStatus>
  install(): void
  dispose(): void
}

export function createUpdateManager(options: UpdateManagerOptions): UpdateManager {
  const prefs = readUpdatePrefs(options.prefsFile)
  const log = options.logger ?? ((message: string) => console.warn(`[updater] ${message}`))
  // Linux 的官方产物是 tar.gz / deb / rpm（无 AppImage 自更新载体），
  // 因此采用「自动检查 + 发现新版本后引导前往 Releases 下载」模式，而不是静默下载安装。
  const linuxCheckOnly = (options.platform ?? process.platform) === 'linux'
  let status: UpdateStatus = {
    phase: options.enabled ? 'idle' : 'disabled',
    currentVersion: options.currentVersion,
    channel: prefs.channel,
    canInstall: false,
    manualDownload: linuxCheckOnly || undefined,
    skippedVersion: prefs.skippedVersion || undefined,
    message: options.enabled ? undefined : (options.disabledReason ?? '当前环境未启用自动更新')
  }
  let updater: ElectronUpdaterLike | null = null
  let checking = false
  let manualCheck = false
  let autoCheckTimer: NodeJS.Timeout | null = null
  let pendingInfo: ElectronUpdaterInfo | null = null

  const publish = (next: Partial<UpdateStatus>): UpdateStatus => {
    status = { ...status, ...next }
    try {
      options.onStatus(status)
    } catch {
      /* 渲染进程可能已销毁：状态推送失败不应影响主进程 */
    }
    return status
  }

  const applyChannel = (): void => {
    if (!updater) return
    updater.allowPrerelease = prefs.channel === 'beta'
    updater.channel = prefs.channel === 'beta' ? 'beta' : 'latest'
  }

  const ensureUpdater = (): ElectronUpdaterLike | null => {
    if (!options.enabled) return null
    if (updater) return updater
    try {
      if (options.loadAutoUpdater) {
        const injected = options.loadAutoUpdater()
        if (!injected) throw new Error('electron-updater 未导出 autoUpdater')
        updater = injected
      } else {
        const require = createRequire(import.meta.url)
        const loaded = require('electron-updater') as { autoUpdater?: ElectronUpdaterLike } | null
        if (!loaded?.autoUpdater) throw new Error('electron-updater 未导出 autoUpdater')
        updater = loaded.autoUpdater
      }
    } catch (error) {
      publish({ phase: 'disabled', message: `自动更新组件不可用：${errorMessage(error)}` })
      return null
    }
    updater.autoDownload = false
    updater.autoInstallOnAppQuit = true
    updater.logger = null
    applyChannel()

    updater.on('checking-for-update', () => {
      publish({ phase: 'checking', message: undefined })
    })
    updater.on('update-available', (raw?: unknown) => {
      const info = (raw ?? {}) as ElectronUpdaterInfo
      const version = typeof info.version === 'string' ? info.version : ''
      pendingInfo = info
      const skipped = !manualCheck && version !== '' && prefs.skippedVersion === version
      if (skipped) {
        checking = false
        publish({
          phase: 'idle',
          latestVersion: version,
          releaseNotes: normalizeReleaseNotes(info.releaseNotes),
          releaseDate: info.releaseDate,
          canInstall: false,
          progress: undefined,
          lastCheckedAt: new Date().toISOString(),
          message: `已跳过版本 v${version}`
        })
        return
      }
      if (version) prefs.skippedVersion = prefs.skippedVersion === version ? '' : prefs.skippedVersion
      writeUpdatePrefs(options.prefsFile, prefs)
      publish({
        phase: 'available',
        latestVersion: version,
        releaseNotes: normalizeReleaseNotes(info.releaseNotes),
        releaseDate: info.releaseDate,
        canInstall: false,
        progress: 0,
        lastCheckedAt: new Date().toISOString(),
        message: '正在后台下载更新…'
      })
      void updater?.downloadUpdate().catch((error: unknown) => {
        checking = false
        publish({ phase: 'error', message: `下载更新失败：${errorMessage(error)}` })
      })
    })
    updater.on('update-not-available', (raw?: unknown) => {
      const info = (raw ?? {}) as ElectronUpdaterInfo
      checking = false
      publish({
        phase: 'not-available',
        latestVersion: typeof info.version === 'string' ? info.version : undefined,
        canInstall: false,
        progress: undefined,
        lastCheckedAt: new Date().toISOString(),
        message: undefined
      })
    })
    updater.on('download-progress', (raw?: unknown) => {
      const progress = (raw ?? {}) as { percent?: number; transferred?: number; total?: number }
      publish({
        phase: 'downloading',
        progress:
          typeof progress.percent === 'number'
            ? Math.max(0, Math.min(100, Math.round(progress.percent)))
            : status.progress,
        transferred: typeof progress.transferred === 'number' ? progress.transferred : undefined,
        total: typeof progress.total === 'number' ? progress.total : undefined
      })
    })
    updater.on('update-downloaded', (raw?: unknown) => {
      const info = (raw ?? {}) as ElectronUpdaterInfo
      checking = false
      const next = publish({
        phase: 'downloaded',
        latestVersion: typeof info.version === 'string' ? info.version : status.latestVersion,
        releaseNotes: normalizeReleaseNotes(info.releaseNotes) || status.releaseNotes,
        releaseDate: info.releaseDate || status.releaseDate,
        progress: 100,
        canInstall: true,
        message: '更新已下载，重启后安装'
      })
      try {
        options.onDownloaded?.(next)
      } catch {
        /* 通知失败忽略 */
      }
    })
    updater.on('error', (raw?: unknown) => {
      checking = false
      const message = errorMessage(raw)
      log(message)
      publish({ phase: 'error', message, lastCheckedAt: new Date().toISOString() })
    })
    return updater
  }

  const checkLinuxRelease = async (manual: boolean): Promise<UpdateStatus> => {
    checking = true
    publish({ phase: 'checking', message: undefined, progress: undefined, canInstall: false })
    try {
      const result = await (options.checkReleaseUpdate
        ? options.checkReleaseUpdate()
        : checkForUpdate({ currentVersion: options.currentVersion }))
      const now = new Date().toISOString()
      if (result.status === 'update' && result.version) {
        if (!manual && prefs.skippedVersion === result.version) {
          return publish({
            phase: 'idle',
            latestVersion: result.version,
            canInstall: false,
            manualDownload: true,
            progress: undefined,
            lastCheckedAt: now,
            message: `已跳过版本 v${result.version}`
          })
        }
        if (prefs.skippedVersion === result.version) {
          prefs.skippedVersion = ''
          writeUpdatePrefs(options.prefsFile, prefs)
        }
        return publish({
          phase: 'available',
          latestVersion: result.version,
          skippedVersion: prefs.skippedVersion || undefined,
          canInstall: false,
          manualDownload: true,
          progress: undefined,
          lastCheckedAt: now,
          message: `发现新版本 v${result.version}，Linux 版请前往 Releases 下载安装包（tar.gz / deb / rpm）`
        })
      }
      if (result.status === 'latest') {
        return publish({
          phase: 'not-available',
          latestVersion: result.version,
          canInstall: false,
          progress: undefined,
          lastCheckedAt: now,
          message: undefined
        })
      }
      return publish({ phase: 'error', message: result.error ?? '检查更新失败', lastCheckedAt: now })
    } catch (error) {
      return publish({ phase: 'error', message: errorMessage(error), lastCheckedAt: new Date().toISOString() })
    } finally {
      checking = false
    }
  }

  const check = async (checkOptions: { manual?: boolean } = {}): Promise<UpdateStatus> => {
    if (!options.enabled) return status
    if (checking) return status
    if (linuxCheckOnly) return checkLinuxRelease(Boolean(checkOptions.manual))
    const active = ensureUpdater()
    if (!active) return status
    if (checkOptions.manual) {
      // 用户手动检查：把此前跳过的版本重新纳入候选。
      if (prefs.skippedVersion) {
        prefs.skippedVersion = ''
        writeUpdatePrefs(options.prefsFile, prefs)
      }
      publish({ skippedVersion: undefined, message: undefined })
    }
    manualCheck = Boolean(checkOptions.manual)
    checking = true
    publish({ phase: 'checking', message: undefined, progress: undefined, canInstall: false })
    try {
      await active.checkForUpdates()
    } catch (error) {
      checking = false
      publish({ phase: 'error', message: errorMessage(error), lastCheckedAt: new Date().toISOString() })
    } finally {
      // checkForUpdates 的 Promise 在下载开始前就 resolve；检查态由事件推进。
      setTimeout(() => {
        if (checking && status.phase === 'checking') checking = false
      }, 60_000)
    }
    return status
  }

  if (options.enabled) {
    const delay = options.autoCheckDelayMs ?? 4_000
    if (delay > 0) {
      autoCheckTimer = setTimeout(() => {
        autoCheckTimer = null
        void check()
      }, delay)
      autoCheckTimer.unref?.()
    }
  }

  return {
    getStatus: () => status,
    check,
    skipVersion: async (version?: string): Promise<UpdateStatus> => {
      const target = (version ?? status.latestVersion ?? pendingInfo?.version ?? '').trim()
      if (!target) return status
      prefs.skippedVersion = target
      writeUpdatePrefs(options.prefsFile, prefs)
      checking = false
      return publish({
        phase: status.phase === 'downloaded' || status.phase === 'downloading' ? 'idle' : status.phase,
        skippedVersion: target,
        canInstall: false,
        message: `已跳过版本 v${target}`
      })
    },
    setChannel: async (channel: UpdateChannel): Promise<UpdateStatus> => {
      prefs.channel = normalizeUpdateChannel(channel)
      writeUpdatePrefs(options.prefsFile, prefs)
      applyChannel()
      publish({
        channel: prefs.channel,
        phase: options.enabled ? 'idle' : 'disabled',
        message: undefined,
        canInstall: false,
        progress: undefined
      })
      if (options.enabled) void check()
      return status
    },
    install: () => {
      if (!updater || status.phase !== 'downloaded') return
      // 让当前 IPC 调用先返回，再触发退出安装。
      setImmediate(() => {
        try {
          updater?.quitAndInstall(false, true)
        } catch (error) {
          log(errorMessage(error))
        }
      })
    },
    dispose: () => {
      if (autoCheckTimer) {
        clearTimeout(autoCheckTimer)
        autoCheckTimer = null
      }
    }
  }
}

/** 检查更新偏好文件是否损坏（供单测/诊断展示）。 */
export function updatePrefsFileExists(file: string): boolean {
  return existsSync(file)
}
