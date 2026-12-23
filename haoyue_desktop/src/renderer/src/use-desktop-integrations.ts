import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AppAction, AppInfo, AssetItem, DaemonState } from '../../shared/ipc'
import { requestJson } from './daemon-json'
import { exportDiagnosticsToFile } from './diagnostics-export'
import { loadModelCatalog, newProvider } from './model-catalog'
import type { FileAttachment, ImageAttachment } from './types'
import { buildAskSelectionPrompt } from './selection-actions'

/**
 * 桌面端 P0 集成的渲染侧胶水：
 * - 主进程动作（全局快捷键 / 托盘 / 审批通知）→ 应用内行为；
 * - 首次启动新手引导（无任何模型提供商时自动弹出一次）；
 * - 帮助菜单的「导出诊断包」与「反馈问题」；
 * - 产物中心「引用到输入框」。
 *
 * 放进组合式而不是 App.vue，是为了守住 App.vue 的 2000 行组件预算。
 */

export interface ComposerBridge {
  getState(): { value: string; images: ImageAttachment[]; files: FileAttachment[] }
  setValue(nextValue: string): void
  populate(nextValue: string, nextImages?: ImageAttachment[], nextFiles?: FileAttachment[]): void
  focus(): void
}

export interface DesktopIntegrationDeps {
  appInfo: () => AppInfo
  daemonState: () => DaemonState
  composer: () => ComposerBridge | null
  newTask: () => void
  openSettings: (section: 'models' | 'network') => void
  openAssets: () => void
  openAbout: () => void
  /** 审批通知点击：切到持有该 callId 待审批请求的会话。 */
  openApproval: (callId: string) => void
  openTaskSession: (payload: { sessionId: string }) => Promise<void> | void
  closePage: () => void
  notify: (title: string, message: string) => void
}

const ONBOARDING_DISMISSED_KEY = 'haoyue-onboarding-dismissed'

function makeId(): string {
  return `asset-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`
}

function mediaTypeFromExtension(extension: string): string {
  const ext = extension.replace(/^\./, '').toLowerCase()
  if (ext === 'jpg' || ext === 'jpeg') return 'image/jpeg'
  if (ext === 'webp') return 'image/webp'
  if (ext === 'gif') return 'image/gif'
  if (ext === 'bmp') return 'image/bmp'
  return 'image/png'
}

export function useDesktopIntegrations(deps: DesktopIntegrationDeps) {
  const onboardingOpen = ref(false)
  let autoPrompted = false
  let onboardingTimer: ReturnType<typeof setTimeout> | null = null
  let unsubscribeAction: (() => void) | null = null

  const isOnboardingDismissed = (): boolean => {
    try {
      return localStorage.getItem(ONBOARDING_DISMISSED_KEY) === '1'
    } catch {
      return false
    }
  }

  const dismissOnboarding = (permanent = false): void => {
    onboardingOpen.value = false
    if (permanent) {
      try {
        localStorage.setItem(ONBOARDING_DISMISSED_KEY, '1')
      } catch {
        /* 隐私模式下忽略 */
      }
    }
  }

  const openOnboardingManually = (): void => {
    onboardingOpen.value = true
  }

  const chooseOnboardingOption = (option: 'local' | 'cloud' | 'lan'): void => {
    onboardingOpen.value = false
    if (option === 'lan') {
      deps.openSettings('network')
      return
    }
    if (option === 'cloud') newProvider()
    void loadModelCatalog().catch(() => undefined)
    deps.openSettings('models')
  }

  const appendImageToComposer = (image: ImageAttachment): boolean => {
    const composer = deps.composer()
    if (!composer) return false
    const state = composer.getState()
    composer.populate(state.value, [...state.images, image], state.files)
    composer.focus()
    return true
  }

  const exportDiagnostics = async (): Promise<void> => {
    try {
      const saved = await exportDiagnosticsToFile({
        appInfo: deps.appInfo(),
        connected: deps.daemonState().connected,
        endpoint: deps.daemonState().endpoint
      })
      if (saved) deps.notify('诊断包已导出', `${saved}（已脱敏，可手动发送给开发者）`)
    } catch (error) {
      deps.notify('导出诊断包失败', error instanceof Error ? error.message : String(error))
    }
  }

  const openFeedbackIssue = async (): Promise<void> => {
    const info = deps.appInfo()
    const body = [
      '### 问题描述',
      '',
      '（请先删除此行并描述你遇到的问题、复现步骤与期望结果）',
      '',
      '### 环境信息',
      `- 应用版本：v${info.version}`,
      `- 平台：${info.platform}`,
      `- 运行时连接：${deps.daemonState().connected ? '已连接' : '未连接'}`,
      '',
      '> 提示：可通过「帮助 → 导出诊断包」生成脱敏诊断包，检查后附到本 Issue。'
    ].join('\n')
    const url = `https://github.com/Laogaodhck/haoyue/issues/new?title=${encodeURIComponent('[反馈] ')}&body=${encodeURIComponent(body)}`
    await window.haoyue.web.openExternal(url).catch(() => undefined)
  }

  const referenceAsset = async (asset: AssetItem): Promise<void> => {
    const composer = deps.composer()
    if (!composer) return
    deps.closePage()
    if (asset.kind === 'image') {
      try {
        const media = await window.haoyue.readFileBase64(asset.path)
        if (!media) throw new Error('读取图片内容失败')
        const added = appendImageToComposer({
          id: makeId(),
          name: asset.name,
          mediaType: media.mediaType || mediaTypeFromExtension(asset.extension),
          sizeBytes: media.sizeBytes,
          data: media.data
        })
        if (!added) deps.notify('引用失败', '输入框尚未就绪')
      } catch (error) {
        deps.notify('引用图片失败', error instanceof Error ? error.message : String(error))
      }
      return
    }
    const state = composer.getState()
    const exists = state.files.some((file) => file.path === asset.path)
    if (!exists) {
      const file: FileAttachment = {
        id: makeId(),
        name: asset.name,
        path: asset.path,
        sizeBytes: asset.sizeBytes,
        extension: asset.extension.replace(/^\./, '')
      }
      composer.populate(state.value, state.images, [...state.files, file])
    }
    composer.focus()
  }

  const handleAppAction = async (action: AppAction): Promise<void> => {
    switch (action.type) {
      case 'new-task':
        deps.closePage()
        deps.newTask()
        break
      case 'open-session':
        if (action.sessionId) {
          deps.closePage()
          try {
            await deps.openTaskSession({ sessionId: action.sessionId })
          } catch (error) {
            deps.notify('打开会话失败', error instanceof Error ? error.message : String(error))
          }
        }
        break
      case 'screenshot':
        if (action.path) {
          try {
            const media = await window.haoyue.readFileBase64(action.path)
            if (!media) throw new Error('读取截图内容失败')
            const ok = appendImageToComposer({
              id: makeId(),
              name: '屏幕截图.png',
              mediaType: media.mediaType || 'image/png',
              sizeBytes: media.sizeBytes,
              data: media.data
            })
            if (ok) deps.notify('截图已放入输入框', '输入你的问题后发送')
          } catch (error) {
            deps.notify('截图提问失败', error instanceof Error ? error.message : String(error))
          }
        }
        break
      case 'ask-selection': {
        const prompt = buildAskSelectionPrompt(action.text ?? '')
        if (!prompt) {
          deps.notify('划词提问', '未检测到选中文字，请先在目标应用中选中文字')
          break
        }
        const composer = deps.composer()
        if (!composer) break
        composer.setValue(prompt)
        composer.focus()
        deps.notify('已引用选中文字', '补充你的问题后发送')
        break
      }
      case 'export-diagnostics':
        await exportDiagnostics()
        break
      case 'open-assets':
        deps.openAssets()
        break
      case 'open-onboarding':
        openOnboardingManually()
        break
      case 'open-about':
        deps.openAbout()
        break
      case 'open-approval':
        // 主进程原生通知点击：切到挂起该审批请求的会话，让审批弹窗直接可见。
        deps.closePage()
        deps.openApproval(action.callId ?? '')
        break
    }
  }

  watch(
    () => deps.daemonState().connected,
    (connected) => {
      if (!connected || autoPrompted || isOnboardingDismissed()) return
      autoPrompted = true
      onboardingTimer = setTimeout(() => {
        onboardingTimer = null
        void (async () => {
          try {
            const providers = await requestJson<unknown[]>('provider.list')
            if (Array.isArray(providers) && providers.length === 0) onboardingOpen.value = true
          } catch {
            /* 老版本或离线：不打扰 */
          }
        })()
      }, 900)
    },
    { immediate: true }
  )

  onMounted(() => {
    unsubscribeAction = window.haoyue.app.onAction((action) => {
      void handleAppAction(action)
    })
  })

  onBeforeUnmount(() => {
    unsubscribeAction?.()
    unsubscribeAction = null
    if (onboardingTimer) clearTimeout(onboardingTimer)
  })

  return {
    onboardingOpen,
    dismissOnboarding,
    chooseOnboardingOption,
    openOnboardingManually,
    exportDiagnostics,
    openFeedbackIssue,
    referenceAsset,
    handleAppAction
  }
}
