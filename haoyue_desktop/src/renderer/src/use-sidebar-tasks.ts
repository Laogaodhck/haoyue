import { computed, getCurrentInstance, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { daemonRequest } from './daemon-rpc'
import { capTaskList } from './sidebar-search'
import { groupThreadsByTime, type SessionGroup } from './session-groups'
import {
  backgroundTaskFor,
  projectThreads,
  sidebarTaskStatus,
  sidebarTaskStatusLabel,
  taskRecentTime,
  unboundThreads,
  type SidebarBackgroundTask,
  type SidebarTaskStatus
} from './sidebar-project-tasks'
import type { ProjectItem, ThreadItem } from './types'

export const COLLAPSED_PROJECTS_KEY = 'haoyue-sidebar-collapsed-projects'
export const SIDEBAR_VIEW_KEY = 'haoyue-sidebar-view'

export interface TaskList {
  rows: ThreadItem[]
  hidden: number
}

export interface SidebarTasksOptions {
  projects: () => ProjectItem[]
  threads: () => ThreadItem[]
  activeThreadId: () => string
  activeProjectId?: () => string | undefined
  /** 关键词（已小写化并 trim），供任务列表裁剪过滤。 */
  query: () => string
  /** 行内取消普通回合：交给父级走 agent.cancel。 */
  onCancelTask: (thread: ThreadItem) => void
}

function loadCollapsedProjects(): Set<string> {
  try {
    const raw = localStorage.getItem(COLLAPSED_PROJECTS_KEY)
    if (!raw) return new Set()
    const parsed = JSON.parse(raw) as unknown
    if (!Array.isArray(parsed)) return new Set()
    return new Set(parsed.filter((item): item is string => typeof item === 'string'))
  } catch {
    return new Set()
  }
}

/**
 * 侧栏的会话组织与后台任务状态：项目折叠（持久化）、按时间/按项目视图、
 * task.list 快照与行内取消、以及「展示哪些行、还剩几行」的裁剪结果。
 */
export function useSidebarTasks(options: SidebarTasksOptions) {
  const taskSectionExpanded = ref(true)

  // 只记录用户手动收起的项目；未记录 = 默认展开，新项目也默认展开。
  const collapsedProjects = ref(loadCollapsedProjects())

  watch(
    collapsedProjects,
    (value) => {
      try {
        localStorage.setItem(COLLAPSED_PROJECTS_KEY, JSON.stringify([...value]))
      } catch {
        /* 配额满不影响使用 */
      }
    },
    { deep: true }
  )

  const expandedProjects = computed(
    () =>
      new Set(
        options
          .projects()
          .filter((project) => !collapsedProjects.value.has(project.id))
          .map((project) => project.id)
      )
  )

  const backgroundTasks = ref<SidebarBackgroundTask[]>([])

  async function refreshBackgroundTasks(): Promise<void> {
    try {
      const response = await daemonRequest('task.list')
      const parsed = JSON.parse(response.data) as SidebarBackgroundTask[]
      backgroundTasks.value = Array.isArray(parsed) ? parsed : []
    } catch {
      /* daemon 未就绪或旧版本：状态回退到会话自身推导 */
    }
  }

  /** 行内取消：后台任务用 task.cancel；普通回合交给父级。 */
  async function cancelThreadTask(thread: ThreadItem): Promise<void> {
    const task = backgroundTaskFor(thread, backgroundTasks.value)
    if (task && task.status === 'running') {
      try {
        await daemonRequest('task.cancel', { id: task.id })
      } catch {
        /* 终态由事件兜底 */
      }
      void refreshBackgroundTasks()
      return
    }
    options.onCancelTask(thread)
  }

  function threadStatus(thread: ThreadItem): SidebarTaskStatus {
    return sidebarTaskStatus(thread, backgroundTaskFor(thread, backgroundTasks.value))
  }

  function threadTime(thread: ThreadItem): string {
    return taskRecentTime(thread, backgroundTaskFor(thread, backgroundTasks.value))
  }

  function canCancelThread(thread: ThreadItem): boolean {
    return threadStatus(thread) === 'running'
  }

  /** 项目区在时间视图下默认折叠，但保留标题与加项目入口。 */
  const projectSectionExpanded = ref(true)
  const primaryTaskScopeHint = computed(() => {
    const projectId = options.activeProjectId?.()
    return projectId ? `在项目「${projectDisplayName(projectId) || projectId}」中新建任务` : '新建任务（不绑定项目）'
  })

  // 两种组织轴：按项目（默认）与按时间（今天/昨天/近 7 天/近 30 天/更早）。选择持久化。
  const viewMode = ref<'projects' | 'time'>(localStorage.getItem(SIDEBAR_VIEW_KEY) === 'time' ? 'time' : 'projects')

  watch(
    viewMode,
    (value) => {
      try {
        localStorage.setItem(SIDEBAR_VIEW_KEY, value)
      } catch {
        /* 配额满不影响使用 */
      }
      // 两种视图都保留项目区展开：时间视图里项目任务只存在于项目文件夹内，
      // 收起后这些任务会看起来「消失」。
      projectSectionExpanded.value = true
    },
    { immediate: true }
  )

  function projectDisplayName(projectId?: string): string {
    if (!projectId) return ''
    return options.projects().find((project) => project.id === projectId)?.name ?? ''
  }

  /** 豆包式对话摘要：首条用户消息正文（压缩空白、单行截断 46 字）。 */
  function threadSummary(thread: ThreadItem): string {
    const first = thread.messages.find((msg) => msg.role === 'user' && msg.content.trim())
    if (!first) return ''
    const text = first.content.replace(/\s+/g, ' ').trim()
    return text.length > 46 ? `${text.slice(0, 46)}…` : text
  }

  const openTaskLists = ref<Set<string>>(new Set())

  function buildTaskList(key: string, source: ThreadItem[]): TaskList {
    return capTaskList(source, {
      query: options.query(),
      expanded: openTaskLists.value.has(key),
      activeThreadId: options.activeThreadId()
    })
  }

  function expandTaskList(key: string): void {
    const next = new Set(openTaskLists.value)
    next.add(key)
    openTaskLists.value = next
  }

  const globalTaskList = computed(() =>
    buildTaskList(
      'global',
      options.threads().filter((thread) => !thread.projectId)
    )
  )
  const projectTaskLists = computed(() => {
    const lists = new Map<string, TaskList>()
    for (const project of options.projects()) {
      lists.set(project.id, buildTaskList(`project:${project.id}`, projectThreads(options.threads(), project.id)))
    }
    return lists
  })

  function visibleThreads(projectId: string): ThreadItem[] {
    return projectTaskLists.value.get(projectId)?.rows ?? []
  }

  function projectHasRunningTask(projectId: string): boolean {
    return options
      .threads()
      .some((thread) => thread.projectId === projectId && !thread.archived && threadStatus(thread) === 'running')
  }

  // 时间视图只平铺「不绑定项目」的任务：绑定项目的任务统一收在项目文件夹里。
  const timeGroups = computed<Array<SessionGroup & { list: TaskList }>>(() => {
    if (viewMode.value !== 'time') return []
    const unbound = unboundThreads(options.threads())
    return groupThreadsByTime(unbound).map((group) => ({
      ...group,
      list: buildTaskList(`time:${group.key}`, group.rows)
    }))
  })

  function expandTimeGroup(key: string): void {
    expandTaskList(`time:${key}`)
  }

  function expandProject(projectId: string): void {
    const next = new Set(collapsedProjects.value)
    next.delete(projectId)
    collapsedProjects.value = next
  }

  function toggleProject(project: ProjectItem): void {
    const next = new Set(collapsedProjects.value)
    if (next.has(project.id)) next.delete(project.id)
    else next.add(project.id)
    collapsedProjects.value = next
  }

  let unsubscribeTaskEvents: (() => void) | undefined
  let unsubscribeDaemonState: (() => void) | undefined

  /** 订阅 task.updated / 重连补拉；返回解绑函数（onMounted 内调用）。 */
  function startBackgroundSync(): void {
    void refreshBackgroundTasks()
    unsubscribeTaskEvents = window.haoyue.daemon.onEvent((message) => {
      if (message.event === 'task.updated') void refreshBackgroundTasks()
    })
    // 断连期间错过的终态事件不会重放：重连后补拉一次权威快照。
    unsubscribeDaemonState = window.haoyue.daemon.onState((state) => {
      if (state.connected) void refreshBackgroundTasks()
    })
  }

  function stopBackgroundSync(): void {
    unsubscribeTaskEvents?.()
    unsubscribeDaemonState?.()
    unsubscribeTaskEvents = undefined
    unsubscribeDaemonState = undefined
  }

  if (getCurrentInstance()) {
    onMounted(startBackgroundSync)
    onBeforeUnmount(stopBackgroundSync)
  }

  return {
    taskSectionExpanded,
    collapsedProjects,
    expandedProjects,
    backgroundTasks,
    refreshBackgroundTasks,
    cancelThreadTask,
    threadStatus,
    threadTime,
    canCancelThread,
    projectSectionExpanded,
    primaryTaskScopeHint,
    viewMode,
    projectDisplayName,
    threadSummary,
    timeGroups,
    expandTimeGroup,
    openTaskLists,
    expandTaskList,
    globalTaskList,
    projectTaskLists,
    visibleThreads,
    projectHasRunningTask,
    expandProject,
    toggleProject,
    startBackgroundSync,
    stopBackgroundSync,
    // 状态标签文案原样透出，模板里不必再 import 工具模块。
    taskStatusLabel: sidebarTaskStatusLabel
  }
}
