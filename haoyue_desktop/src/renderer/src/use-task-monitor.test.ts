// @vitest-environment jsdom
import { nextTick } from 'vue'
import { describe, expect, it, vi } from 'vitest'
import { shortIsoTime, shortMonitorTime, taskStatusLabel, useTaskMonitor } from './use-task-monitor'
import { defaultTaskMonitorConfig } from './types'

const thread = { id: 't1', title: '会话', messages: [] } as never

function setup(overrides: { open?: boolean; payloads?: Record<string, unknown> } = {}) {
  const payloads = overrides.payloads ?? {}
  const requestJson = vi.fn(async (method: string) => {
    if (!(method in payloads)) throw new Error(`unexpected ${method}`)
    return payloads[method] as never
  })
  const state = useTaskMonitor({
    open: () => overrides.open ?? true,
    thread: () => thread,
    threads: () => [thread],
    requestJson
  })
  return { state, requestJson, payloads }
}

describe('useTaskMonitor', () => {
  it('打开时读取配置与后台任务', async () => {
    const { state, requestJson } = setup({
      payloads: {
        'advanced.get': {
          taskMonitor: {
            ...defaultTaskMonitorConfig(),
            results: { ...defaultTaskMonitorConfig().results, sources: false }
          }
        },
        'task.list': [
          { id: 'a', prompt: '跑测试', status: 'running' },
          { id: 'b', prompt: '打包', status: 'completed', endedAt: new Date().toISOString() }
        ]
      }
    })
    await state.load()
    expect(requestJson).toHaveBeenCalledWith('advanced.get')
    expect(state.configLoaded.value).toBe(true)
    expect(state.config.value.results.sources).toBe(false)
    expect(state.sortedTasks.value).toHaveLength(2)
    expect(state.runningTasks.value).toBe(1)
    // 关掉「来源」后该组不再出现在摘要 chip 里：默认 13 组 → 12 组。
    expect(state.activeGroups.value).toHaveLength(12)
    expect(state.activeGroups.value.every((group) => group.on)).toBe(true)
  })

  it('未打开时不发请求', async () => {
    const { state, requestJson } = setup({ open: false })
    await state.load()
    expect(requestJson).not.toHaveBeenCalled()
    expect(state.configLoaded.value).toBe(false)
  })

  it('配置读取失败回落默认值但标记已加载', async () => {
    const { state } = setup({ payloads: { 'task.list': [] } })
    await state.load()
    expect(state.configLoaded.value).toBe(true)
    expect(state.config.value).toEqual(defaultTaskMonitorConfig())
  })

  it('任务列表失败时清空而不是保留旧快照', async () => {
    const { state, payloads } = setup({
      payloads: { 'advanced.get': {}, 'task.list': [{ id: 'a', prompt: 'x', status: 'running' }] }
    })
    await state.load()
    expect(state.sortedTasks.value).toHaveLength(1)
    delete payloads['task.list']
    await state.load()
    await nextTick()
    expect(state.sortedTasks.value).toEqual([])
  })

  it('记忆广播只留最近 12 条且最新在前', () => {
    const { state } = setup()
    for (let index = 0; index < 15; index += 1) {
      state.recordMemoryBroadcast({ factsAdded: index, memoryPromoted: 0, memoryNote: `第${index}条` })
    }
    expect(state.memoryBroadcasts.value).toHaveLength(12)
    expect(state.memoryBroadcasts.value[0]?.note).toBe('第14条')
    expect(state.memoryBroadcasts.value[11]?.factsAdded).toBe(3)
  })

  it('折叠态可切换并按会话重置', () => {
    const { state } = setup()
    expect(state.isOpen('plan')).toBe(false)
    state.toggle('plan')
    state.toggle('outputs')
    expect(state.isOpen('plan')).toBe(true)
    expect(state.expanded.value).toEqual(['plan', 'outputs'])
    state.toggle('plan')
    expect(state.expanded.value).toEqual(['outputs'])
    state.resetExpanded()
    expect(state.expanded.value).toEqual([])
  })

  it('时间与状态文案格式化', () => {
    expect(shortMonitorTime(new Date(2026, 11, 3, 9, 5).getTime())).toBe('12-03 09:05')
    expect(shortMonitorTime(Number.NaN)).toBe('—')
    expect(shortIsoTime(undefined)).toBe('—')
    expect(shortIsoTime('2026-12-03T09:05:00')).toMatch(/^12-03 /)
    expect(taskStatusLabel('running')).toBe('运行中')
    expect(taskStatusLabel('completed')).toBe('已完成')
    expect(taskStatusLabel('failed')).toBe('失败')
    expect(taskStatusLabel('cancelled')).toBe('已取消')
  })
})
