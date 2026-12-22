import type { Directive } from 'vue'

type MeasuredElement = HTMLElement & { __heightObserver?: ResizeObserver }

/**
 * 虚拟列表高度测量指令：挂载时上报一次高度，随后用 ResizeObserver 跟踪内容变化。
 * 从 App.vue 抽出，避免主组件继续膨胀。
 */
export function createMeasureDirective(
  recordHeight: (id: string, height: number) => void
): Directive<MeasuredElement, string> {
  return {
    mounted(el, binding) {
      const report = (): void => {
        recordHeight(binding.value, el.getBoundingClientRect().height)
      }
      report()
      const observer = new ResizeObserver(report)
      el.__heightObserver = observer
      observer.observe(el)
    },
    unmounted(el) {
      el.__heightObserver?.disconnect()
    }
  }
}
