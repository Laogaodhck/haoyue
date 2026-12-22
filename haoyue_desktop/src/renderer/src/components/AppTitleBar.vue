<script setup lang="ts">
import { ArrowLeft, ArrowRight, Copy, Minus, PanelLeft, Square, X } from '@lucide/vue'
import { onBeforeUnmount, onMounted, ref } from 'vue'
import {
  closeMainWindow,
  hasTauriWindowControls,
  minimizeWindow,
  queryWindowMaximized,
  toggleMaximizeWindow
} from '../desktop/tauri-window'

type MenuName = 'file' | 'edit' | 'view' | 'help'
type MenuAction =
  | 'newTask'
  | 'openWorkspace'
  | 'showProject'
  | 'openSettings'
  | 'focusComposer'
  | 'toggleSidebar'
  | 'openTerminal'
  | 'openGitChanges'
  | 'openGitHistory'
  | 'openDiagnostics'
  | 'openDevTools'
  | 'exportSession'
  | 'openAbout'
  | 'exportDiagnostics'
  | 'openFeedback'
  | 'openOnboarding'

interface MenuItem {
  label?: string
  shortcut?: string
  action?: MenuAction
  href?: string
  separator?: boolean
  requiresProject?: boolean
}

const props = defineProps<{
  sidebarOpen: boolean
  projectPath?: string
  /** 会话浏览历史是否可后退 / 前进（由 App 的 view-history 提供）。 */
  canGoBack?: boolean
  canGoForward?: boolean
}>()
const emit = defineEmits<{
  toggleSidebar: []
  back: []
  forward: []
  exportSession: []
  newTask: []
  openWorkspace: []
  showProject: []
  openSettings: []
  focusComposer: []
  openTerminal: []
  openGitChanges: []
  openGitHistory: []
  openDiagnostics: []
  openDevTools: []
  openAbout: []
  exportDiagnostics: []
  openFeedback: []
  openOnboarding: []
}>()

const menuRoot = ref<HTMLElement | null>(null)
const activeMenu = ref<MenuName | null>(null)

// Tauri 壳为无边框窗口（decorations(false)）：由标题栏自绘最小化 / 最大化 / 关闭按钮，
// 并用 data-tauri-drag-region 启用原生拖动与双击最大化。Electron 版保持系统标题栏覆盖层。
const tauriControls = hasTauriWindowControls()
const maximized = ref(false)

async function handleMinimize(): Promise<void> {
  await minimizeWindow()
}

async function handleToggleMaximize(): Promise<void> {
  maximized.value = await toggleMaximizeWindow()
}

async function handleClose(): Promise<void> {
  await closeMainWindow()
}

async function syncMaximized(): Promise<void> {
  if (!tauriControls) return
  maximized.value = await queryWindowMaximized()
}

function handleWindowResize(): void {
  void syncMaximized()
}
const menus: Array<{ id: MenuName; label: string; items: MenuItem[] }> = [
  {
    id: 'file',
    label: '文件',
    items: [
      { label: '新建任务', shortcut: 'Ctrl+N', action: 'newTask' },
      { label: '打开文件夹…', shortcut: 'Ctrl+O', action: 'openWorkspace' },
      { separator: true },
      { label: '在资源管理器中显示', action: 'showProject', requiresProject: true },
      { label: '导出会话为 Markdown…', action: 'exportSession' },
      { separator: true },
      { label: '设置', shortcut: 'Ctrl+,', action: 'openSettings' }
    ]
  },
  {
    id: 'edit',
    label: '编辑',
    items: [{ label: '聚焦输入框', shortcut: 'Ctrl+L', action: 'focusComposer' }]
  },
  {
    id: 'view',
    label: '视图',
    items: [
      { label: '切换侧栏', shortcut: 'Ctrl+B', action: 'toggleSidebar' },
      { label: '打开终端', shortcut: 'Ctrl+`', action: 'openTerminal', requiresProject: true },
      { separator: true },
      { label: 'Git 变更', action: 'openGitChanges', requiresProject: true },
      { label: 'Git 历史', action: 'openGitHistory', requiresProject: true }
    ]
  },
  {
    id: 'help',
    label: '帮助',
    items: [
      { label: '文档', href: 'https://haoyue.hoilai.com/doc/' },
      { label: '故障排查', action: 'openDiagnostics' },
      { label: '导出诊断包', action: 'exportDiagnostics' },
      { label: '反馈问题…', action: 'openFeedback' },
      { label: '首次使用引导', action: 'openOnboarding' },
      { label: '开发者工具', shortcut: 'F12', action: 'openDevTools' },
      { separator: true },
      { label: '关于 Haoyue', action: 'openAbout' }
    ]
  }
]

function toggleMenu(menu: MenuName): void {
  activeMenu.value = activeMenu.value === menu ? null : menu
}

function switchOpenMenu(menu: MenuName): void {
  if (activeMenu.value) activeMenu.value = menu
}

function runAction(action?: MenuAction): void {
  activeMenu.value = null
  switch (action) {
    case 'newTask':
      emit('newTask')
      break
    case 'openWorkspace':
      emit('openWorkspace')
      break
    case 'showProject':
      emit('showProject')
      break
    case 'openSettings':
      emit('openSettings')
      break
    case 'focusComposer':
      emit('focusComposer')
      break
    case 'toggleSidebar':
      emit('toggleSidebar')
      break
    case 'openTerminal':
      emit('openTerminal')
      break
    case 'openGitChanges':
      emit('openGitChanges')
      break
    case 'openGitHistory':
      emit('openGitHistory')
      break
    case 'openDiagnostics':
      emit('openDiagnostics')
      break
    case 'openDevTools':
      emit('openDevTools')
      break
    case 'exportSession':
      emit('exportSession')
      break
    case 'openAbout':
      emit('openAbout')
      break
    case 'exportDiagnostics':
      emit('exportDiagnostics')
      break
    case 'openFeedback':
      emit('openFeedback')
      break
    case 'openOnboarding':
      emit('openOnboarding')
      break
  }
}

function activateItem(item: MenuItem): void {
  if (item.requiresProject && !props.projectPath) return
  activeMenu.value = null
  if (item.href) {
    window.open(item.href, '_blank', 'noopener,noreferrer')
    return
  }
  runAction(item.action)
}

function handlePointerDown(event: PointerEvent): void {
  if (activeMenu.value && !menuRoot.value?.contains(event.target as Node)) activeMenu.value = null
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') {
    activeMenu.value = null
    return
  }
  if (document.querySelector('[aria-modal="true"]')) return
  if (event.key === 'F12') {
    event.preventDefault()
    runAction('openDevTools')
    return
  }
  if (!(event.ctrlKey || event.metaKey) || event.altKey) return

  const shortcuts: Record<string, MenuAction> = {
    n: 'newTask',
    o: 'openWorkspace',
    ',': 'openSettings',
    l: 'focusComposer',
    b: 'toggleSidebar',
    '`': 'openTerminal'
  }
  const action = shortcuts[event.key.toLocaleLowerCase()]
  if (!action || (action === 'openTerminal' && !props.projectPath)) return
  event.preventDefault()
  runAction(action)
}

onMounted(() => {
  document.addEventListener('pointerdown', handlePointerDown)
  document.addEventListener('keydown', handleKeydown)
  if (tauriControls) {
    window.addEventListener('resize', handleWindowResize)
    void syncMaximized()
  }
})

onBeforeUnmount(() => {
  document.removeEventListener('pointerdown', handlePointerDown)
  document.removeEventListener('keydown', handleKeydown)
  if (tauriControls) window.removeEventListener('resize', handleWindowResize)
})
</script>

<template>
  <header class="titlebar" :data-tauri-drag-region="tauriControls ? 'deep' : undefined">
    <div class="titlebar-actions no-drag" data-tauri-drag-region="false">
      <button class="icon-button" title="切换侧栏" @click="emit('toggleSidebar')">
        <PanelLeft :size="18" />
      </button>
      <button
        class="icon-button"
        :class="{ 'is-muted': !canGoBack }"
        title="后退到上一个查看过的会话"
        :disabled="!canGoBack"
        @click="emit('back')"
      >
        <ArrowLeft :size="18" />
      </button>
      <button
        class="icon-button"
        :class="{ 'is-muted': !canGoForward }"
        title="前进到下一个会话"
        :disabled="!canGoForward"
        @click="emit('forward')"
      >
        <ArrowRight :size="18" />
      </button>
    </div>
    <nav ref="menuRoot" class="app-menu no-drag" data-tauri-drag-region="false" aria-label="应用菜单">
      <div v-for="menu in menus" :key="menu.id" class="app-menu-group" @mouseenter="switchOpenMenu(menu.id)">
        <button
          class="app-menu-trigger"
          :class="{ active: activeMenu === menu.id }"
          :aria-expanded="activeMenu === menu.id"
          aria-haspopup="menu"
          @click="toggleMenu(menu.id)"
        >
          {{ menu.label }}
        </button>
        <Transition name="app-menu-popover">
          <div v-if="activeMenu === menu.id" class="app-menu-popup" role="menu">
            <template v-for="(item, index) in menu.items" :key="`${menu.id}-${index}`">
              <div v-if="item.separator" class="app-menu-separator" />
              <button
                v-else
                class="app-menu-item"
                role="menuitem"
                :disabled="item.requiresProject && !projectPath"
                @click="activateItem(item)"
              >
                <span>{{ item.label }}</span>
                <kbd v-if="item.shortcut">{{ item.shortcut }}</kbd>
              </button>
            </template>
          </div>
        </Transition>
      </div>
    </nav>
    <div class="drag-fill" />
    <span v-if="projectPath" class="titlebar-name" :title="projectPath">{{ projectPath }}</span>
    <div v-if="tauriControls" class="window-controls no-drag" data-tauri-drag-region="false">
      <button class="window-control-button" type="button" title="最小化" aria-label="最小化" @click="handleMinimize">
        <Minus :size="16" />
      </button>
      <button
        class="window-control-button"
        type="button"
        :title="maximized ? '向下还原' : '最大化'"
        :aria-label="maximized ? '向下还原' : '最大化'"
        @click="handleToggleMaximize"
      >
        <Copy v-if="maximized" :size="13" />
        <Square v-else :size="13" />
      </button>
      <button class="window-control-button is-close" type="button" title="关闭" aria-label="关闭" @click="handleClose">
        <X :size="16" />
      </button>
    </div>
    <div v-else class="window-controls-space" />
  </header>
</template>
