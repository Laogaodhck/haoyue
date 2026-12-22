// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { ProjectItem, ScheduledTaskInfo } from './types'
import {
  CRON_PRESETS,
  formatTaskTime,
  outputPreview,
  taskStatusClass,
  taskStatusLabel,
  useScheduledTasks
} from './use-scheduled-tasks'

vi.mock('./confirmation', () => ({ confirmAction: vi.fn(async () => true) }))

const projects: ProjectItem[] = [{ id: 'p1', name: '浩玥', path: 'E:/GitHub/haoyue' } as ProjectItem]

function task(overrides: Partial<ScheduledTaskInfo> = {}): ScheduledTaskInfo {
  return {
    id: 't1',
    name: '每日检查',
    prompt: '检查未提交改动',
    workspace: 'E:/GitHub/haoyue',
    cron: '0 9 * * *',
    enabled: true,
    lastStatus: 'success',
    lastRunAt: '2026-12-02T01:00:00Z',
    lastOutput: 'ok',
    lastError: '',
    nextRunAt: '2026-12-03T01:00:00Z',
    ...overrides
  } as ScheduledTaskInfo
}

function setup(open = true) {
  const requestJson = vi.fn(async (method: string) => {
    if (method === 'schedule.list') return [task()]
    return task()
  })
  const api = useScheduledTasks({
    open: () => open,
    projects: () => projects,
    requestJson: requestJson as never
  })
  return { ...api, requestJson }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('useScheduledTasks', () => {
  it('页面未打开时不发列表请求', async () => {
    const api = setup(false)
    await api.loadTasks()
    expect(api.requestJson).not.toHaveBeenCalled()
    expect(api.tasks.value).toEqual([])
  })

  it('打开时加载列表，运行事件沿用同一入口', async () => {
    const api = setup()
    await api.loadTasks()
    expect(api.requestJson).toHaveBeenCalledWith('schedule.list')
    expect(api.tasks.value).toHaveLength(1)
  })

  it('新建清空草稿并打开编辑器，编辑回填并识别自定义 cron', () => {
    const api = setup()
    api.editTask(task({ cron: '15 3 * * *', enabled: false }))
    expect(api.editorOpen.value).toBe(true)
    expect(api.editingId.value).toBe('t1')
    expect(api.draft.cron).toBe('15 3 * * *')
    expect(api.draft.enabled).toBe(false)
    expect(api.customCron.value).toBe(true)

    api.newTask()
    expect(api.editingId.value).toBeNull()
    expect(api.draft).toMatchObject({ name: '', prompt: '', cron: '0 9 * * *', enabled: true })
    expect(api.customCron.value).toBe(false)
  })

  it('选择预设写入 cron，选择自定义只切开关', () => {
    const api = setup()
    api.selectedPreset.value = '0 18 * * *'
    expect(api.draft.cron).toBe('0 18 * * *')
    expect(api.customCron.value).toBe(false)

    api.selectedPreset.value = '__custom__'
    expect(api.customCron.value).toBe(true)
    expect(api.draft.cron).toBe('0 18 * * *')
    expect(CRON_PRESETS.some((preset) => preset.value === '__custom__')).toBe(true)
  })

  it('名称或提示词为空时拒绝保存', async () => {
    const api = setup()
    api.newTask()
    api.draft.name = '  '
    await api.saveTask()
    expect(api.error.value).toContain('请填写任务名称和提示词')
    expect(api.requestJson).not.toHaveBeenCalledWith('schedule.create', expect.anything())
  })

  it('新建走 create，编辑走 update 且带 id', async () => {
    const api = setup()
    api.newTask()
    Object.assign(api.draft, { name: ' 日报 ', prompt: ' 生成日报 ', workspace: '', cron: '0 9 * * *' })
    await api.saveTask()
    expect(api.requestJson).toHaveBeenCalledWith('schedule.create', {
      id: undefined,
      name: '日报',
      workspace: undefined,
      prompt: '生成日报',
      cron: '0 9 * * *',
      enabled: true
    })

    api.editTask(task())
    api.draft.name = '改名'
    await api.saveTask()
    expect(api.requestJson).toHaveBeenCalledWith('schedule.update', expect.objectContaining({ id: 't1', name: '改名' }))
    expect(api.notice.value).toBe('已保存计划任务')
    expect(api.editorOpen.value).toBe(false)
  })

  it('启停与立即运行带按任务区分中的 action 并在结束后清空', async () => {
    const api = setup()
    const pending = api.toggleTask(task())
    expect(api.action.value).toBe('schedule.toggle:t1')
    await pending
    expect(api.action.value).toBe('')
    expect(api.requestJson).toHaveBeenCalledWith('schedule.toggle', { id: 't1', enabled: false })

    await api.runTask(task())
    expect(api.requestJson).toHaveBeenCalledWith('schedule.run', { id: 't1' })
    expect(api.notice.value).toContain('已触发')
  })

  it('工作目录映射项目名，未知路径回落原文', () => {
    const api = setup()
    expect(api.workspaceOptions.value[0]).toMatchObject({ value: '', label: '不绑定项目' })
    expect(api.taskWorkspaceName(task())).toBe('浩玥')
    expect(api.taskWorkspaceName(task({ workspace: 'D:/other' }))).toBe('D:/other')
    expect(api.taskWorkspaceName(task({ workspace: undefined }))).toBe('不绑定项目')
  })
})

describe('计划任务格式化', () => {
  it('时间缺失或非法显示破折号，正常时间截到分钟', () => {
    expect(formatTaskTime(undefined)).toBe('—')
    expect(formatTaskTime('not-a-date')).toBe('—')
    expect(formatTaskTime('2026-12-03T09:05:00')).toBe('2026-12-03 09:05')
  })

  it('状态文案与配色类按最近结果切换', () => {
    expect(taskStatusLabel(task({ lastStatus: 'error' }))).toBe('上次失败')
    expect(taskStatusLabel(task({ lastStatus: undefined }))).toBe('尚未运行')
    expect(taskStatusClass(task({ lastStatus: 'success' }))).toBe('status-success')
    expect(taskStatusClass(task({ lastStatus: 'cancelled' }))).toBe('status-idle')
  })

  it('输出摘要折叠空白并截断到 160 字', () => {
    expect(outputPreview('  a\n\nb  ')).toBe('a b')
    expect(outputPreview('x'.repeat(200)).endsWith('…')).toBe(true)
    expect(outputPreview('x'.repeat(200)).length).toBe(161)
  })
})
