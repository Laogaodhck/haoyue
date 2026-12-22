import { nextTick, type Ref } from 'vue'

export interface GlobalShortcutDeps {
  hasPendingApproval: () => boolean
  isRunning: () => boolean
  respondApproval: (approve: boolean) => Promise<void> | void
  stopTurn: () => Promise<void> | void
  sidebarOpen: Ref<boolean>
  sidebarPanel: Ref<{ focusSearch(): void } | null>
  conversationSearchInput: Ref<HTMLInputElement | null>
}

/** 全局键盘流：Ctrl+K 任务搜索、Ctrl+F 会话内搜索、Ctrl+. / Esc 停止回合、Esc 拒绝审批。 */
export function useGlobalShortcuts(deps: GlobalShortcutDeps): {
  handleGlobalShortcuts: (event: KeyboardEvent) => void
} {
  function handleGlobalShortcuts(event: KeyboardEvent): void {
    if (event.key === 'Escape' && deps.hasPendingApproval()) {
      event.preventDefault()
      void deps.respondApproval(false)
      return
    }
    // 模态弹窗打开时按键归弹窗所有，避免设置里的 Esc 顺手停掉后台回合。
    if (document.querySelector('[aria-modal="true"]')) return
    if (event.key === 'Escape' && deps.isRunning()) {
      event.preventDefault()
      void deps.stopTurn()
      return
    }
    if (!(event.ctrlKey || event.metaKey) || event.altKey) return
    const key = event.key.toLowerCase()
    if (key === 'k') {
      event.preventDefault()
      deps.sidebarOpen.value = true
      void nextTick(() => deps.sidebarPanel.value?.focusSearch())
    } else if (key === 'f') {
      event.preventDefault()
      void nextTick(() => deps.conversationSearchInput.value?.focus())
    } else if (key === '.') {
      if (deps.isRunning()) {
        event.preventDefault()
        void deps.stopTurn()
      }
    }
  }
  return { handleGlobalShortcuts }
}
