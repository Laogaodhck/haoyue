// @vitest-environment jsdom
import { describe, expect, it, vi } from 'vitest'
import { computed, ref } from 'vue'
import { computeVirtualWindow, useConversationScroll } from './use-conversation-scroll'

interface Item {
  message: { id: string }
}

function itemsOf(count: number): Item[] {
  return Array.from({ length: count }, (_, index) => ({ message: { id: `m${index}` } }))
}

function fakeScroller(scrollHeight: number, clientHeight = 400, scrollTop = 0) {
  const element = {
    scrollHeight,
    clientHeight,
    scrollTop,
    scrollTo: vi.fn((options: ScrollToOptions) => {
      // 浏览器会把 scrollTop 落到目标位置；这里照做，方便断言「跟随到底」。
      if (typeof options.top === 'number') element.scrollTop = options.top
    })
  }
  return element
}

describe('computeVirtualWindow (1.6 长会话裁剪)', () => {
  it('mounts every row while the conversation is short', () => {
    const window = computeVirtualWindow({
      items: itemsOf(60),
      query: '',
      scrollTop: 0,
      viewportHeight: 400,
      heightOf: () => 100
    })
    expect(window.active).toBe(false)
    expect(window.items).toHaveLength(60)
    expect(window.topPad).toBe(0)
    expect(window.bottomPad).toBe(0)
  })

  it('windows around the viewport without losing scroll height', () => {
    const items = itemsOf(200)
    const window = computeVirtualWindow({
      items,
      query: '',
      scrollTop: 5000,
      viewportHeight: 600,
      heightOf: () => 100
    })
    expect(window.active).toBe(true)
    expect(window.start).toBeGreaterThan(0)
    expect(window.end).toBeLessThan(200)
    expect(window.items).toHaveLength(window.end - window.start)
    // 上占位 + 已挂载行高 + 下占位 = 全文高度，滚动条不会缩短。
    const mounted = (window.end - window.start) * 100
    expect(window.topPad + mounted + window.bottomPad).toBe(20000)
    expect(window.topPad).toBe(window.start * 100)
  })

  it('disables windowing while searching so any hit can be scrolled to', () => {
    const window = computeVirtualWindow({
      items: itemsOf(200),
      query: '错误',
      scrollTop: 5000,
      viewportHeight: 600,
      heightOf: () => 100
    })
    expect(window.active).toBe(false)
    expect(window.items).toHaveLength(200)
  })

  it('falls back to the estimate for unmeasured rows and ignores negative heights', () => {
    const window = computeVirtualWindow({
      items: itemsOf(100),
      query: '',
      scrollTop: 0,
      viewportHeight: 400,
      heightOf: (index) => (index < 5 ? -999 : 120)
    })
    expect(window.start).toBe(0)
    expect(window.topPad).toBe(0)
    expect(window.items.length).toBeGreaterThan(0)
    expect(Number.isFinite(window.bottomPad)).toBe(true)
  })
})

describe('useConversationScroll (H9 跟随与阅读位)', () => {
  it('records measured heights and clears them on task switch', () => {
    const items = ref(itemsOf(80))
    const scroll = useConversationScroll({ items, query: ref('') })
    scroll.scrollTop.value = 0
    for (let index = 0; index < 80; index++) scroll.recordHeight(`m${index}`, 200)
    expect(scroll.virtualWindow.value.bottomPad).toBe(80 * 200 - scroll.virtualWindow.value.items.length * 200)
    scroll.clearHeights()
    // 清空后回到估算高度 120。
    const estimated = scroll.virtualWindow.value
    const mounted = estimated.items.length * 120
    expect(estimated.topPad + mounted + estimated.bottomPad).toBe(80 * 120)
  })

  it('drops follow mode when scrolled up and restores it at the bottom', () => {
    const scroll = useConversationScroll({ items: ref(itemsOf(3)), query: ref('') })
    scroll.scrollArea.value = fakeScroller(4000, 400, 0) as unknown as HTMLElement

    scroll.handleScroll()
    expect(scroll.scrollTop.value).toBe(0)
    expect(scroll.autoFollow.value).toBe(false)

    scroll.scrollArea.value = fakeScroller(4000, 400, 3600) as unknown as HTMLElement
    scroll.handleScroll()
    expect(scroll.autoFollow.value).toBe(true) // 距底 0px
  })

  it('only auto-scrolls when following, unless forced', async () => {
    const scroll = useConversationScroll({ items: ref(itemsOf(3)), query: ref('') })
    const scroller = fakeScroller(4000, 400, 0)
    scroll.scrollArea.value = scroller as unknown as HTMLElement
    scroll.autoFollow.value = false

    await scroll.scrollToBottom()
    expect(scroller.scrollTo).not.toHaveBeenCalled()

    await scroll.scrollToBottom(false, true)
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 4000, behavior: 'auto' })
  })

  it('jumpToLatest re-enables follow and scrolls smoothly', async () => {
    const scroll = useConversationScroll({ items: ref(itemsOf(3)), query: ref('') })
    const scroller = fakeScroller(4200, 400, 100)
    scroll.scrollArea.value = scroller as unknown as HTMLElement
    scroll.autoFollow.value = false

    await scroll.jumpToLatest()
    expect(scroll.autoFollow.value).toBe(true)
    expect(scroller.scrollTo).toHaveBeenCalledWith({ top: 4200, behavior: 'smooth' })
  })

  it('measures the viewport and tolerates a missing scroll element', () => {
    const scroll = useConversationScroll({ items: ref(itemsOf(3)), query: ref('') })
    scroll.measureViewport() // 未挂载时不应抛错
    expect(scroll.viewportHeight.value).toBe(600)

    scroll.scrollArea.value = fakeScroller(1200, 480) as unknown as HTMLElement
    scroll.measureViewport()
    expect(scroll.viewportHeight.value).toBe(480)
  })

  it('reacts to item growth through the computed window', () => {
    const items = ref(itemsOf(10))
    const scroll = useConversationScroll({ items, query: ref('') })
    expect(scroll.virtualWindow.value.active).toBe(false)
    items.value = itemsOf(70)
    scroll.scrollTop.value = 0
    expect(scroll.virtualWindow.value.active).toBe(true)
    expect(computed(() => scroll.virtualWindow.value.items.length).value).toBeGreaterThan(0)
  })
})
