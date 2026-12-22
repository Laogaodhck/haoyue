// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import TaskMonitorPanel from './components/TaskMonitorPanel.vue'
import { requestJson } from './daemon-json'
import type { ThreadItem } from './types'

vi.mock('./daemon-json', () => ({ requestJson: vi.fn() }))

const payloads: Record<string, unknown> = {}
let eventHandler: ((message: { event: string; details?: unknown }) => void) | null = null
const unsubscribe = vi.fn()

const thread = {
  id: 'thread-1',
  title: '整理发布说明',
  messages: [
    { role: 'user', content: '整理 1.3.47 的发布说明', at: 1_800_000_000_000 },
    { role: 'assistant', content: '好的，先看提交记录。', at: 1_800_000_060_000 }
  ],
  stats: { steps: 2, llmRounds: 1 }
} as unknown as ThreadItem

beforeEach(() => {
  vi.mocked(requestJson).mockReset()
  vi.mocked(requestJson).mockImplementation(async (method: string) => {
    if (!(method in payloads)) throw new Error(`unexpected ${method}`)
    return payloads[method] as never
  })
  payloads['advanced.get'] = {}
  payloads['task.list'] = [
    { id: 't-a', prompt: '跑一遍打包', status: 'running', sessionId: 'sess-a', createdAt: '2026-12-03T09:00:00' },
    { id: 't-b', prompt: '清理临时目录', status: 'completed', createdAt: '2026-12-03T08:00:00' }
  ]
  eventHandler = null
  unsubscribe.mockClear()
  ;(window as unknown as { haoyue: unknown }).haoyue = {
    daemon: {
      onEvent: (handler: typeof eventHandler) => {
        eventHandler = handler
        return unsubscribe
      },
      onState: () => () => {}
    }
  }
})

async function mountPanel(props: Record<string, unknown> = {}) {
  const wrapper = mount(TaskMonitorPanel, { props: { open: true, thread, ...props } })
  await flushPromises()
  return wrapper
}

describe('task monitor panel', () => {
  it('读取配置与后台任务并按组渲染', async () => {
    const wrapper = await mountPanel()
    expect(requestJson).toHaveBeenCalledWith('advanced.get')
    expect(requestJson).toHaveBeenCalledWith('task.list')
    expect(wrapper.find('.task-monitor-head').text()).toContain('整理发布说明')
    // 默认 13 组全部开启。
    expect(wrapper.findAll('.tm-group-chip')).toHaveLength(13)
    expect(wrapper.findAll('.tm-section')).toHaveLength(13)
    const rows = wrapper.findAll('.tm-task-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.text()).toContain('运行中')
    expect(wrapper.text()).toContain('1 个后台任务')
  })

  it('关闭时不发请求也不渲染配置面板', async () => {
    const wrapper = mount(TaskMonitorPanel, { props: { open: false, thread } })
    await flushPromises()
    expect(requestJson).not.toHaveBeenCalled()
    expect(wrapper.find('.task-monitor-head').exists()).toBe(false)
  })

  it('后台任务变化时重新拉取列表', async () => {
    const wrapper = await mountPanel()
    vi.mocked(requestJson).mockClear()
    payloads['task.list'] = []
    eventHandler?.({ event: 'task.updated' })
    await flushPromises()
    expect(requestJson).toHaveBeenCalledWith('task.list')
    expect(wrapper.findAll('.tm-task-row')).toHaveLength(0)
    expect(wrapper.text()).toContain('没有后台任务')
  })

  it('记忆广播写入记忆区块并只保留最近 6 条', async () => {
    const wrapper = await mountPanel()
    for (let index = 0; index < 14; index += 1) {
      eventHandler?.({
        event: 'memory.consolidated',
        details: { factsAdded: index, memoryPromoted: 0, memoryNote: `第${index}条` }
      })
    }
    await flushPromises()
    const items = wrapper.findAll('.tm-memory-list li')
    expect(items).toHaveLength(6)
    expect(items[0]!.text()).toContain('第13条')
    expect(items[0]!.text()).toContain('新增 13 条事实')
  })

  it('点击带会话的任务行抛出 openSession，无会话的行只是文本', async () => {
    const wrapper = await mountPanel()
    await wrapper.find('.tm-task-open').trigger('click')
    expect(wrapper.emitted('openSession')?.[0]).toEqual([{ sessionId: 'sess-a' }])
    expect(wrapper.findAll('.tm-task-prompt')).toHaveLength(1)
  })

  it('卸载时退订事件', async () => {
    const wrapper = await mountPanel()
    wrapper.unmount()
    expect(unsubscribe).toHaveBeenCalledTimes(1)
  })
})
