// @vitest-environment jsdom
import { nextTick } from 'vue'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { daemonRequest } from './daemon-rpc'
import { COLLAPSED_PROJECTS_KEY, SIDEBAR_VIEW_KEY, useSidebarTasks } from './use-sidebar-tasks'
import type { ProjectItem, ThreadItem } from './types'

vi.mock('./daemon-rpc', () => ({ daemonRequest: vi.fn() }))

const projects = [
  { id: 'p1', name: '浩玥桌面端' },
  { id: 'p2', name: '文档站' }
] as unknown as ProjectItem[]

function thread(id: string, extra: Record<string, unknown> = {}): ThreadItem {
  return {
    id,
    title: id,
    projectId: undefined,
    archived: false,
    updatedAt: 1_800_000_000_000,
    messages: [],
    ...extra
  } as unknown as ThreadItem
}

let list: ThreadItem[] = []
let cancelled: ThreadItem | null = null

function setup(overrides: { query?: string } = {}) {
  return useSidebarTasks({
    projects: () => projects,
    threads: () => list,
    activeThreadId: () => 'a-1',
    activeProjectId: () => 'p1',
    query: () => overrides.query ?? '',
    onCancelTask: (item) => {
      cancelled = item
    }
  })
}

beforeEach(() => {
  localStorage.clear()
  vi.mocked(daemonRequest).mockReset()
  vi.mocked(daemonRequest).mockResolvedValue({ data: '[]' } as never)
  list = []
  cancelled = null
})

describe('useSidebarTasks', () => {
  it('项目折叠读取与写回 localStorage，默认展开', async () => {
    localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify(['p1']))
    const state = setup()
    expect([...state.collapsedProjects.value]).toEqual(['p1'])
    expect([...state.expandedProjects.value]).toEqual(['p2'])

    state.toggleProject(projects[0]!)
    await nextTick()
    expect(state.expandedProjects.value.has('p1')).toBe(true)
    expect(JSON.parse(localStorage.getItem(COLLAPSED_PROJECTS_KEY) ?? '[]')).toEqual([])

    state.toggleProject(projects[1]!)
    await nextTick()
    expect(state.expandedProjects.value.has('p2')).toBe(false)
    expect(JSON.parse(localStorage.getItem(COLLAPSED_PROJECTS_KEY) ?? '[]')).toEqual(['p2'])
    state.expandProject('p2')
    await nextTick()
    expect(state.expandedProjects.value.has('p2')).toBe(true)
  })

  it('视图模式持久化，切换时重置项目区展开', async () => {
    localStorage.setItem(SIDEBAR_VIEW_KEY, 'time')
    const state = setup()
    expect(state.viewMode.value).toBe('time')
    state.projectSectionExpanded.value = false
    state.viewMode.value = 'projects'
    await nextTick()
    expect(localStorage.getItem(SIDEBAR_VIEW_KEY)).toBe('projects')
    expect(state.projectSectionExpanded.value).toBe(true)
  })

  it('后台任务状态覆盖会话推导，行内取消走 task.cancel', async () => {
    // 时间格式「当天只显示 HH:mm」依赖运行日期：用本地当天 09:00 构造数据，避免隔天跑挂。
    const todayNine = new Date()
    todayNine.setHours(9, 0, 0, 0)
    list = [thread('a-1', { sessionId: 'sess-1', running: true, updatedAt: Date.parse('2026-12-03T08:00:00') })]
    vi.mocked(daemonRequest).mockResolvedValue({
      data: JSON.stringify([
        { id: 'task-1', status: 'running', sessionId: 'sess-1', createdAt: todayNine.toISOString() }
      ])
    } as never)
    const state = setup()
    await state.refreshBackgroundTasks()
    expect(state.threadStatus(list[0]!)).toBe('running')
    expect(state.canCancelThread(list[0]!)).toBe(true)
    expect(state.threadTime(list[0]!)).toBe('09:00')

    await state.cancelThreadTask(list[0]!)
    expect(daemonRequest).toHaveBeenCalledWith('task.cancel', { id: 'task-1' })
    expect(cancelled).toBeNull()
  })

  it('没有后台任务时取消交回父级', async () => {
    list = [thread('a-2', { running: true })]
    const state = setup()
    await state.cancelThreadTask(list[0]!)
    expect(daemonRequest).not.toHaveBeenCalledWith('task.cancel', expect.anything())
    expect(cancelled).toBe(list[0])
  })

  it('任务列表按项目/全局分组并剔除归档', () => {
    list = [
      thread('g1', { updatedAt: 3 }),
      thread('g2', { updatedAt: 2, archived: true }),
      thread('p1-a', { projectId: 'p1', updatedAt: 1 }),
      thread('p2-a', { projectId: 'p2', updatedAt: 4 })
    ]
    const state = setup()
    expect(state.globalTaskList.value.rows.map((item) => item.id)).toEqual(['g1'])
    expect(state.projectTaskLists.value.get('p1')?.rows.map((item) => item.id)).toEqual(['p1-a'])
    expect(state.visibleThreads('p2').map((item) => item.id)).toEqual(['p2-a'])
    expect(state.projectHasRunningTask('p1')).toBe(false)
  })

  it('关键词裁剪列表；时间视图只平铺不绑定项目的任务', () => {
    // 时间分组依赖“当天”：以本地当天 12:00 为基准构造 1/2 分钟前，避免在午夜后 2 分钟内运行时落到“昨天”分组。
    const noon = new Date()
    noon.setHours(12, 0, 0, 0)
    const base = noon.getTime()
    list = [
      thread('发布-1', { updatedAt: base - 60_000 }),
      thread('别的', { updatedAt: base - 120_000 }),
      thread('项目内', { projectId: 'p2', updatedAt: base - 60_000 })
    ]
    localStorage.setItem(SIDEBAR_VIEW_KEY, 'time')
    const state = setup({ query: '发布' })
    expect(state.globalTaskList.value.rows.map((item) => item.id)).toEqual(['发布-1'])
    expect(state.timeGroups.value).toHaveLength(1)
    expect(state.timeGroups.value[0]!.list.rows.map((item) => item.id)).toEqual(['发布-1'])

    state.expandTimeGroup(state.timeGroups.value[0]!.key)
    expect(state.openTaskLists.value.has(`time:${state.timeGroups.value[0]!.key}`)).toBe(true)
  })

  it('订阅 task.updated 与重连补拉，卸载时解绑', async () => {
    const handlers: Array<(message: { event: string }) => void> = []
    const states: Array<(state: { connected: boolean }) => void> = []
    const offEvent = vi.fn()
    const offState = vi.fn()
    ;(window as unknown as { haoyue: unknown }).haoyue = {
      daemon: {
        onEvent: (handler: (message: { event: string }) => void) => {
          handlers.push(handler)
          return offEvent
        },
        onState: (handler: (state: { connected: boolean }) => void) => {
          states.push(handler)
          return offState
        }
      }
    }
    const state = setup()
    state.startBackgroundSync()
    expect(daemonRequest).toHaveBeenCalledWith('task.list')
    handlers[0]!({ event: 'task.updated' })
    states[0]!({ connected: true })
    await nextTick()
    expect(vi.mocked(daemonRequest).mock.calls.filter(([method]) => method === 'task.list')).toHaveLength(3)

    state.stopBackgroundSync()
    expect(offEvent).toHaveBeenCalledTimes(1)
    expect(offState).toHaveBeenCalledTimes(1)
  })
})
