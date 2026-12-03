import { computed, nextTick, ref } from 'vue'

/**
 * 会话阅读位的全部运行时状态（1.6 / H9）：
 * 滚动跟随、视口高度、虚拟列表窗口、长会话高度缓存。
 *
 * 只依赖「条目列表 + 搜索词」两个外部输入，其余（DOM 元素、滚动位置、
 * 测高缓存）都收在这里，App.vue 不再持有这些与业务无关的测量状态。
 */

/** 会话短于这个条数时全部挂载：测量 + 窗口计算的开销换不来收益。 */
export const VIRTUAL_THRESHOLD = 60
/** 视口上下各多渲染的条数（按估算高度计），给惯性滚动留余量。 */
export const VIRTUAL_OVERSCAN = 12
/** 尚未测量过真实高度的消息按这个值估算窗口边界。 */
export const VIRTUAL_ESTIMATED_HEIGHT = 120
/** 距底部多少像素内仍算「跟随最新消息」。 */
export const BOTTOM_THRESHOLD = 48

export interface ScrollableItem {
  message: { id: string }
}

export interface VirtualWindow<T extends ScrollableItem> {
  active: boolean
  start: number
  end: number
  topPad: number
  bottomPad: number
  items: T[]
}

export interface VirtualWindowInput<T extends ScrollableItem> {
  items: readonly T[]
  /** 非空表示正在会话内检索：命中项要能滚到任意位置，此时不裁剪。 */
  query: string
  scrollTop: number
  viewportHeight: number
  heightOf: (index: number) => number
  overscan?: number
}

/**
 * 计算需要挂载的条目区间与上下占位高度。
 *
 * 纯函数：给定滚动位置、视口高度和测高回调即可算出结果，便于单测；
 * 上下占位用累计高度补齐，保证裁剪后滚动条长度与内容位置不跳。
 */
export function computeVirtualWindow<T extends ScrollableItem>(
  input: VirtualWindowInput<T>
): VirtualWindow<T> {
  const { items, query, scrollTop, viewportHeight, heightOf } = input
  const overscan = input.overscan ?? VIRTUAL_OVERSCAN
  const total = items.length
  if (total <= VIRTUAL_THRESHOLD || query.trim()) {
    return { active: false, start: 0, end: total, topPad: 0, bottomPad: 0, items: [...items] }
  }

  const targetTop = Math.max(0, scrollTop - overscan * VIRTUAL_ESTIMATED_HEIGHT)
  let topPad = 0
  let start = 0
  for (; start < total; start++) {
    const height = Math.max(0, heightOf(start))
    if (topPad + height >= targetTop) break
    topPad += height
  }

  const targetBottom = scrollTop + viewportHeight + overscan * VIRTUAL_ESTIMATED_HEIGHT
  let end = start
  let acc = topPad
  while (end < total && acc < targetBottom) {
    acc += Math.max(0, heightOf(end))
    end++
  }

  let bottomPad = 0
  for (let i = end; i < total; i++) bottomPad += Math.max(0, heightOf(i))

  return { active: true, start, end, topPad, bottomPad, items: items.slice(start, end) }
}

export interface ConversationScrollOptions<T extends ScrollableItem> {
  /** 合并视图后的条目（用户/助手行）。 */
  items: { readonly value: T[] }
  /** 会话内检索词；非空时禁用虚拟裁剪。 */
  query: { readonly value: string }
}

export function useConversationScroll<T extends ScrollableItem>(
  options: ConversationScrollOptions<T>
) {
  const scrollArea = ref<HTMLElement | null>(null)
  /** 是否跟随最新消息；用户向上翻看后置 false，停止自动滚底。 */
  const autoFollow = ref(true)
  const scrollTop = ref(0)
  const viewportHeight = ref(600)
  /** 已测得的消息真实高度，key 为消息 id。 */
  const heights = new Map<string, number>()
  /**
   * 清空缓存的代次。测高本身不触发重算（否则挂载 → 测量 → 换窗口会自激），
   * 但切换任务清空后必须让窗口用估算值重算一次。
   */
  const heightsEpoch = ref(0)

  function recordHeight(id: string, height: number): void {
    if (height > 0) heights.set(id, height)
  }

  function heightOf(index: number): number {
    const id = options.items.value[index]?.message.id
    return (id ? heights.get(id) : undefined) ?? VIRTUAL_ESTIMATED_HEIGHT
  }

  /** 切换任务时释放缓存，否则长会话会让内存单调增长。 */
  function clearHeights(): void {
    heights.clear()
    heightsEpoch.value++
  }

  function isNearBottom(element: HTMLElement, threshold = BOTTOM_THRESHOLD): boolean {
    return element.scrollHeight - element.scrollTop - element.clientHeight <= threshold
  }

  function measureViewport(): void {
    if (scrollArea.value) viewportHeight.value = scrollArea.value.clientHeight
  }

  function handleScroll(): void {
    const element = scrollArea.value
    if (!element) return
    scrollTop.value = element.scrollTop
    autoFollow.value = isNearBottom(element)
  }

  async function scrollToBottom(smooth = false, force = false): Promise<void> {
    await nextTick()
    const element = scrollArea.value
    if (!element || (!force && !autoFollow.value)) return
    element.scrollTo({ top: element.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
  }

  /** H9：流式输出时用户向上翻看，浮出「回到最新」按钮，点击后恢复跟随。 */
  async function jumpToLatest(): Promise<void> {
    autoFollow.value = true
    await scrollToBottom(true, true)
  }

  const virtualWindow = computed<VirtualWindow<T>>(() => {
    void heightsEpoch.value
    return computeVirtualWindow({
      items: options.items.value,
      query: options.query.value,
      scrollTop: scrollTop.value,
      viewportHeight: viewportHeight.value,
      heightOf
    })
  })

  return {
    scrollArea,
    autoFollow,
    scrollTop,
    viewportHeight,
    recordHeight,
    clearHeights,
    isNearBottom,
    measureViewport,
    handleScroll,
    scrollToBottom,
    jumpToLatest,
    virtualWindow
  }
}

export type ConversationScroll = ReturnType<typeof useConversationScroll>
