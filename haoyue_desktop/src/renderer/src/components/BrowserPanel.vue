<script setup lang="ts">
import { ArrowLeft, ArrowRight, ExternalLink, Globe2, RotateCw, X } from '@lucide/vue'
import { nextTick, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { NativeBrowserApi, NativeBrowserState } from '../../../shared/ipc'
import { toPhysicalBounds } from '../desktop/native-browser-bounds'

/**
 * 右侧工作区「浏览」页签：内嵌网页浏览。
 *
 * 访问边界与无头 browser 工具共用同一份白名单（config.web.allowedSites）：
 * 地址栏提交前经主进程 web:check-url 校验；页面内的链接点击与 target=_blank
 * 由主进程 will-navigate / webContents.setWindowOpenHandler 兜底，命中白名单外
 * 站点时通过 web:blocked 事件回到这里展示原因。
 *
 * - Electron 版：使用 `<webview>` 标签（partition=`persist:haoyue-browser`）。
 * - Tauri 版：使用 Rust 侧的原生子 WebView（`window.haoyue.web.browser`）：
 *   占位元素 `.browser-view` 只负责测量物理像素边界并上报，子 WebView 浮在其上；
 *   所有顶层导航在 Rust `on_navigation` 中再次按白名单拦截，命中时同样 emit `web:blocked`。
 */
interface WebviewElement extends HTMLElement {
  loadURL(url: string): Promise<void>
  reload(): void
  goBack(): void
  goForward(): void
  canGoBack(): boolean
  canGoForward(): boolean
  getURL(): string
  stop(): void
}

const props = withDefaults(defineProps<{ open?: boolean }>(), { open: false })

// WorkDock 关闭会连同本组件一起卸载，重开时用模块级变量恢复上次地址，避免「关掉就忘」。
let lastUrl = ''

/** Tauri 壳（tauri-bridge.ts 在启动时写入 data-runtime）改用原生子 WebView。 */
const isTauri = document.documentElement.dataset.runtime === 'tauri'
/** 原生子 WebView 控制器；仅老版本 Tauri 壳可能缺失。 */
const nativeBrowser: NativeBrowserApi | null = isTauri ? (window.haoyue.web.browser ?? null) : null

const view = ref<WebviewElement | null>(null)
/** Tauri：测量边界的占位元素（原生子 WebView 会覆盖在其上）。 */
const stage = ref<HTMLElement | null>(null)
const address = ref('')
const currentUrl = ref('')
const loading = ref(false)
const error = ref('')
const canBack = ref(false)
const canForward = ref(false)

async function navigate(raw: string): Promise<void> {
  const target = raw.trim()
  if (!target) return
  const check = await window.haoyue.web.checkUrl(target)
  if (!check.ok || !check.url) {
    error.value = check.reason ?? '无法访问该地址'
    return
  }
  error.value = ''
  address.value = check.url
  currentUrl.value = check.url
  lastUrl = check.url
  const native = nativeBrowser
  if (native) {
    try {
      await native.open(check.url)
      // 首次创建后按最新布局同步边界，确保子 WebView 立刻出现在占位区域。
      scheduleNativeBounds()
    } catch (failure) {
      error.value = failure instanceof Error ? failure.message : String(failure)
    }
    return
  }
  if (isTauri) {
    error.value = '当前 Tauri 壳版本不支持内嵌浏览器，请使用「在系统浏览器中打开」。'
    return
  }
  const element = view.value
  if (!element) return
  void element.loadURL(check.url).catch(() => undefined)
}

function reload(): void {
  const native = nativeBrowser
  if (native) {
    if (loading.value) {
      void native.stop().catch(() => undefined)
      return
    }
    if (!currentUrl.value) return
    loading.value = true
    void native.reload().catch(() => undefined)
    return
  }
  if (isTauri) return
  const element = view.value
  if (!element) return
  if (loading.value) {
    element.stop()
    return
  }
  element.reload()
}

function goBack(): void {
  if (!canBack.value) return
  if (nativeBrowser) {
    void nativeBrowser.back().catch(() => undefined)
    return
  }
  view.value?.goBack()
}

function goForward(): void {
  if (!canForward.value) return
  if (nativeBrowser) {
    void nativeBrowser.forward().catch(() => undefined)
    return
  }
  view.value?.goForward()
}

function openExternal(): void {
  const url = currentUrl.value
  if (url.startsWith('http://') || url.startsWith('https://')) void window.haoyue.web.openExternal(url)
}

// --- Electron <webview> 事件 -------------------------------------------------

function syncNavState(): void {
  const element = view.value
  if (!element) return
  try {
    canBack.value = element.canGoBack()
    canForward.value = element.canGoForward()
  } catch {
    // guest 尚未 attach 时这些方法会抛，忽略：attach 完成后 did-navigate 会再同步一次。
  }
}

function handleStartLoading(): void {
  loading.value = true
}

function handleStopLoading(): void {
  loading.value = false
  syncNavState()
}

/** did-navigate / did-navigate-in-page 的载荷里带 url，比 getURL() 更及时。 */
function handleNavigate(event: Event): void {
  const url = (event as Event & { url?: string }).url ?? view.value?.getURL() ?? ''
  if (!url) return
  error.value = ''
  currentUrl.value = url
  address.value = url
  lastUrl = url
  syncNavState()
}

function handleFailLoad(event: Event): void {
  const detail = event as Event & { errorCode?: number; errorDescription?: string; validatedURL?: string }
  // -3 = ERR_ABORTED：被新的导航取代，不是失败（刷新、连点地址栏都会出现）。
  if (detail.errorCode === -3) return
  loading.value = false
  error.value = `无法加载 ${detail.validatedURL ?? ''}：${detail.errorDescription ?? '未知错误'}`
}

const listeners: Array<[string, EventListener]> = [
  ['did-start-loading', handleStartLoading],
  ['did-stop-loading', handleStopLoading],
  ['did-navigate', handleNavigate],
  ['did-navigate-in-page', handleNavigate],
  ['did-fail-load', handleFailLoad]
]

// --- Tauri 原生子 WebView 状态与边界上报 --------------------------------------

function applyNativeState(state: NativeBrowserState): void {
  if (state.url) {
    currentUrl.value = state.url
    address.value = state.url
    lastUrl = state.url
  }
  loading.value = state.loading
  canBack.value = state.canBack
  canForward.value = state.canForward
  error.value = state.error ?? ''
}

let boundsFrame = 0

function reportNativeBounds(): void {
  const api = nativeBrowser
  const element = stage.value
  if (!api || !element) return
  const bounds = toPhysicalBounds(element.getBoundingClientRect(), window.devicePixelRatio || 1, props.open)
  void api.setBounds(bounds.x, bounds.y, bounds.width, bounds.height).catch(() => undefined)
}

/** 合并同一帧内的多次布局变化（resize / 错误提示出现 / 页签切换）。 */
function scheduleNativeBounds(): void {
  if (!nativeBrowser || boundsFrame) return
  boundsFrame = requestAnimationFrame(() => {
    boundsFrame = 0
    reportNativeBounds()
  })
}

function handleBlocked(notice: { url: string; reason?: string }): void {
  error.value = notice.reason ?? `已拦截跳转到白名单外站点：${notice.url}`
}

let disposeBlocked: (() => void) | null = null
let disposeNativeState: (() => void) | null = null
let resizeObserver: ResizeObserver | null = null

onMounted(() => {
  disposeBlocked = window.haoyue.web.onBlocked(handleBlocked)
  const native = nativeBrowser
  if (native) {
    disposeNativeState = native.onState(applyNativeState)
    if (stage.value && typeof ResizeObserver !== 'undefined') {
      resizeObserver = new ResizeObserver(() => scheduleNativeBounds())
      resizeObserver.observe(stage.value)
    }
    window.addEventListener('resize', scheduleNativeBounds)
    if (props.open) {
      void nextTick(() => {
        reportNativeBounds()
        if (lastUrl && !currentUrl.value) void navigate(lastUrl)
      })
    }
    return
  }
  const element = view.value
  for (const [name, listener] of listeners) element?.addEventListener(name, listener)
  if (props.open && lastUrl) void navigate(lastUrl)
})

onBeforeUnmount(() => {
  disposeBlocked?.()
  disposeBlocked = null
  disposeNativeState?.()
  disposeNativeState = null
  if (boundsFrame) {
    cancelAnimationFrame(boundsFrame)
    boundsFrame = 0
  }
  resizeObserver?.disconnect()
  resizeObserver = null
  if (nativeBrowser) {
    window.removeEventListener('resize', scheduleNativeBounds)
    // 组件随 WorkDock 卸载：销毁子 WebView（历史在下次打开时由 lastUrl 恢复）。
    void nativeBrowser.close().catch(() => undefined)
    return
  }
  const element = view.value
  for (const [name, listener] of listeners) element?.removeEventListener(name, listener)
})

watch(
  () => props.open,
  (open) => {
    const native = nativeBrowser
    if (native) {
      if (!open) {
        void native.hide().catch(() => undefined)
        return
      }
      void nextTick(() => {
        reportNativeBounds()
        if (lastUrl && !currentUrl.value) void navigate(lastUrl)
      })
      return
    }
    if (open && lastUrl && !currentUrl.value) void navigate(lastUrl)
  }
)
</script>

<template>
  <div class="browser-panel">
    <div class="browser-toolbar">
      <button class="icon-button" title="后退" aria-label="后退" :disabled="!canBack" @click="goBack">
        <ArrowLeft :size="16" />
      </button>
      <button class="icon-button" title="前进" aria-label="前进" :disabled="!canForward" @click="goForward">
        <ArrowRight :size="16" />
      </button>
      <button
        class="icon-button"
        :title="loading ? '停止加载' : '重新加载'"
        :aria-label="loading ? '停止加载' : '重新加载'"
        @click="reload"
      >
        <X v-if="loading" :size="16" />
        <RotateCw v-else :size="16" />
      </button>
      <form class="browser-address-form" @submit.prevent="navigate(address)">
        <Globe2 :size="14" class="browser-address-icon" aria-hidden="true" />
        <input
          v-model="address"
          class="browser-address"
          type="text"
          spellcheck="false"
          placeholder="输入网址，如 localhost:5173 或 https://example.com"
          aria-label="网址"
        />
      </form>
      <button
        class="icon-button"
        title="在系统浏览器中打开"
        aria-label="在系统浏览器中打开"
        :disabled="!currentUrl"
        @click="openExternal"
      >
        <ExternalLink :size="16" />
      </button>
    </div>

    <p v-if="error" class="browser-error" role="alert">{{ error }}</p>
    <p v-if="isTauri && !nativeBrowser" class="browser-error" role="note">
      当前 Tauri 壳版本不支持内嵌浏览器，请使用「在系统浏览器中打开」。
    </p>

    <!-- Tauri：原生子 WebView 覆盖在占位元素上方，这里只负责测量物理像素边界。 -->
    <div v-if="nativeBrowser" ref="stage" class="browser-view browser-view-native" aria-hidden="true"></div>

    <!-- allowpopups 仅为不丢弃 target=_blank：主进程 setWindowOpenHandler 一律 deny，
         放行的目标改在同一视图内加载（见 web-guard.ts）。 -->
    <webview v-else-if="!isTauri" ref="view" class="browser-view" partition="persist:haoyue-browser" allowpopups />
  </div>
</template>
