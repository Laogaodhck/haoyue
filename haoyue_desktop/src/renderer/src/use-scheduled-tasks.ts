import { computed, reactive, ref } from 'vue'
import { confirmAction } from './confirmation'
import type { ProjectItem, ScheduledTaskInfo } from './types'

/**
 * 计划任务页的域逻辑：列表加载、新建/编辑草稿、保存、启停、立即运行、删除，
 * 以及运行结果摘要与状态文案。
 *
 * 事件订阅与 Esc 关闭留在页面：它们属于「页面生命周期」，不属于任务域。
 */
export interface ScheduledTaskDraft {
  name: string
  workspace: string
  prompt: string
  cron: string
  enabled: boolean
}

export interface ScheduledTasksOptions {
  open: () => boolean
  projects: () => ProjectItem[]
  requestJson: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
}

export const CRON_PRESETS = [
  { value: '*/30 * * * *', label: '每 30 分钟', description: '每 30 分钟' },
  { value: '0 * * * *', label: '每小时', description: '每小时' },
  { value: '0 9 * * *', label: '每天 09:00', description: '每天 09:00' },
  { value: '0 18 * * *', label: '每天 18:00', description: '每天 18:00' },
  { value: '0 9 * * 1', label: '每周一 09:00', description: '每周一 09:00' },
  { value: '__custom__', label: '自定义 Cron', description: '自定义 5 段表达式' }
]

export function emptyDraft(): ScheduledTaskDraft {
  return { name: '', workspace: '', prompt: '', cron: '0 9 * * *', enabled: true }
}

export function useScheduledTasks(options: ScheduledTasksOptions) {
  const tasks = ref<ScheduledTaskInfo[]>([])
  const loading = ref(false)
  const error = ref('')
  const notice = ref('')
  const action = ref('')
  const editingId = ref<string | null>(null)
  const editorOpen = ref(false)
  const customCron = ref(false)
  /** 展开查看全文的任务 id（输出可能几千字，默认只给两行摘要）。 */
  const expandedResult = ref<string | null>(null)
  const draft = reactive<ScheduledTaskDraft>(emptyDraft())

  const workspaceOptions = computed(() => [
    { value: '', label: '不绑定项目', description: '无固定工作目录' },
    ...options.projects().map((project) => ({ value: project.path, label: project.name, description: project.path }))
  ])

  const selectedPreset = computed({
    get: () => (CRON_PRESETS.some((preset) => preset.value === draft.cron) ? draft.cron : '__custom__'),
    set: (value: string) => {
      customCron.value = value === '__custom__'
      if (value !== '__custom__') draft.cron = value
    }
  })

  function beginAction(name: string): void {
    action.value = name
    error.value = ''
    notice.value = ''
  }

  function endAction(): void {
    action.value = ''
  }

  function fail(reason: unknown): void {
    error.value = reason instanceof Error ? reason.message : String(reason)
  }

  async function loadTasks(): Promise<void> {
    if (!options.open()) return
    loading.value = true
    error.value = ''
    try {
      tasks.value = await options.requestJson<ScheduledTaskInfo[]>('schedule.list')
    } catch (reason) {
      fail(reason)
    } finally {
      loading.value = false
    }
  }

  function newTask(): void {
    error.value = ''
    editingId.value = null
    Object.assign(draft, emptyDraft())
    customCron.value = false
    editorOpen.value = true
  }

  function editTask(task: ScheduledTaskInfo): void {
    error.value = ''
    editingId.value = task.id
    Object.assign(draft, {
      name: task.name,
      workspace: task.workspace ?? '',
      prompt: task.prompt,
      cron: task.cron,
      enabled: task.enabled
    })
    customCron.value = !CRON_PRESETS.some((preset) => preset.value === task.cron)
    editorOpen.value = true
  }

  function closeEditor(): void {
    editorOpen.value = false
  }

  async function saveTask(): Promise<void> {
    if (!draft.name.trim() || !draft.prompt.trim()) {
      error.value = '请填写任务名称和提示词'
      return
    }
    beginAction('schedule.save')
    try {
      await options.requestJson<ScheduledTaskInfo>(editingId.value ? 'schedule.update' : 'schedule.create', {
        id: editingId.value ?? undefined,
        name: draft.name.trim(),
        workspace: draft.workspace || undefined,
        prompt: draft.prompt.trim(),
        cron: draft.cron.trim(),
        enabled: draft.enabled
      })
      editorOpen.value = false
      notice.value = '已保存计划任务'
      await loadTasks()
    } catch (reason) {
      fail(reason)
    } finally {
      endAction()
    }
  }

  async function toggleTask(task: ScheduledTaskInfo): Promise<void> {
    beginAction(`schedule.toggle:${task.id}`)
    try {
      await options.requestJson<ScheduledTaskInfo>('schedule.toggle', { id: task.id, enabled: !task.enabled })
      await loadTasks()
    } catch (reason) {
      fail(reason)
    } finally {
      endAction()
    }
  }

  async function runTask(task: ScheduledTaskInfo): Promise<void> {
    beginAction(`schedule.run:${task.id}`)
    try {
      await options.requestJson('schedule.run', { id: task.id })
      notice.value = `已触发「${task.name}」`
      await loadTasks()
    } catch (reason) {
      fail(reason)
    } finally {
      endAction()
    }
  }

  async function removeTask(task: ScheduledTaskInfo): Promise<void> {
    // Align with every other destructive action in the app: deleting a task drops its
    // cron configuration with no way to recover, so it requires an explicit confirm.
    const confirmed = await confirmAction({
      title: '删除计划任务',
      message: `确定删除「${task.name}」吗？该操作不可撤销，任务的定时配置将一并移除。`,
      confirmLabel: '删除',
      danger: true
    })
    if (!confirmed) return
    beginAction(`schedule.delete:${task.id}`)
    try {
      await options.requestJson('schedule.delete', { id: task.id })
      notice.value = `已删除「${task.name}」`
      await loadTasks()
    } catch (reason) {
      fail(reason)
    } finally {
      endAction()
    }
  }

  function toggleResult(taskId: string): void {
    expandedResult.value = expandedResult.value === taskId ? null : taskId
  }

  function taskWorkspaceName(task: ScheduledTaskInfo): string {
    if (!task.workspace) return '不绑定项目'
    const project = options.projects().find((item) => item.path === task.workspace)
    return project?.name ?? task.workspace
  }

  /** 打开页面时复位提示与编辑态（列表由调用方触发加载）。 */
  function reset(): void {
    error.value = ''
    notice.value = ''
    editorOpen.value = false
  }

  return {
    tasks,
    loading,
    error,
    notice,
    action,
    editingId,
    editorOpen,
    customCron,
    expandedResult,
    draft,
    workspaceOptions,
    selectedPreset,
    presets: CRON_PRESETS,
    loadTasks,
    newTask,
    editTask,
    closeEditor,
    saveTask,
    toggleTask,
    runTask,
    removeTask,
    toggleResult,
    taskWorkspaceName,
    reset
  }
}

export function formatTaskTime(value?: string): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function taskStatusLabel(task: ScheduledTaskInfo): string {
  switch (task.lastStatus) {
    case 'success':
      return '上次成功'
    case 'error':
      return '上次失败'
    case 'cancelled':
      return '已取消'
    case 'skipped':
      return '已跳过'
    default:
      return '尚未运行'
  }
}

export function taskStatusClass(task: ScheduledTaskInfo): string {
  return task.lastStatus === 'success' ? 'status-success' : task.lastStatus === 'error' ? 'status-error' : 'status-idle'
}

/** 输出摘要在列表里只占两行；全文点开看。 */
export function outputPreview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length > 160 ? `${flat.slice(0, 160)}…` : flat
}
