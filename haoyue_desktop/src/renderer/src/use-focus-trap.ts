import { nextTick, onBeforeUnmount, watch } from 'vue'

const FOCUSABLE_SELECTOR = [
  'a[href]',
  'button:not([disabled])',
  'input:not([disabled]):not([type="hidden"])',
  'select:not([disabled])',
  'textarea:not([disabled])',
  '[tabindex]:not([tabindex="-1"])'
].join(',')

/**
 * 弹窗焦点圈定：打开时聚焦容器内第一个可交互元素，Tab / Shift+Tab 在容器内循环，
 * 关闭时把焦点还给打开前的元素。给模态弹窗提供可访问性基线。
 */
export function useFocusTrap(isOpen: () => boolean, container: () => HTMLElement | null | undefined): void {
  let previousFocus: HTMLElement | null = null

  function focusables(): HTMLElement[] {
    const root = container()
    if (!root) return []
    return Array.from(root.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)).filter(
      (element) => !element.hasAttribute('hidden') && element.getClientRects().length > 0
    )
  }

  function onKeydown(event: KeyboardEvent): void {
    if (event.key !== 'Tab') return
    const items = focusables()
    if (items.length === 0) return
    const first = items[0]
    const last = items[items.length - 1]
    if (!first || !last) return
    const active = document.activeElement as HTMLElement | null
    if (event.shiftKey) {
      if (!active || active === first || !container()?.contains(active)) {
        event.preventDefault()
        last.focus()
      }
    } else if (active === last) {
      event.preventDefault()
      first.focus()
    }
  }

  function release(): void {
    document.removeEventListener('keydown', onKeydown)
    if (previousFocus && document.contains(previousFocus)) {
      previousFocus.focus({ preventScroll: true })
    }
    previousFocus = null
  }

  watch(
    isOpen,
    (open) => {
      if (open) {
        previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null
        document.addEventListener('keydown', onKeydown)
        void nextTick(() => {
          const items = focusables()
          const root = container()
          ;(items[0] ?? root)?.focus?.({ preventScroll: true })
        })
      } else {
        release()
      }
    },
    { immediate: true }
  )

  onBeforeUnmount(release)
}
