import { computed, ref } from 'vue'
import {
  Blocks,
  Brain,
  Database,
  Eye,
  FileText,
  Globe2,
  Link2,
  ListChecks,
  LoaderCircle,
  MessagesSquare,
  MonitorPlay,
  Network,
  Target
} from '@lucide/vue'
import { collectActivities } from './tools-activity'
import {
  collectDemo,
  collectGoal,
  collectKnowledge,
  collectMemoryUpdates,
  collectOutputs,
  collectPlan,
  collectReview,
  collectSideChat,
  collectSources,
  collectSubAgents,
  collectWebVisits,
  collectSkillMcp,
  sortBackgroundTasks,
  type MemoryUpdate
} from './task-monitor'
import { defaultTaskMonitorConfig, type TaskMonitorConfig, type ThreadItem } from './types'

/**
 * 任务监控栏的数据域：四组开关的配置、后台任务快照、记忆广播，以及每个区块的
 * 聚合结果与「当前有几组非空」的摘要 chip。
 *
 * 组件只负责排版、折叠交互与事件订阅的生命周期；这里不碰 DOM，也不 emit。
 */
export interface BackgroundTask {
  id: string
  prompt: string
  status: 'running' | 'completed' | 'failed' | 'cancelled'
  sessionId?: string
  createdAt?: string
  endedAt?: string
  error?: string
}

export interface TaskMonitorOptions {
  open: () => boolean
  thread: () => ThreadItem | undefined
  threads: () => ThreadItem[]
  requestJson: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
}

export function useTaskMonitor(options: TaskMonitorOptions) {
  const config = ref<TaskMonitorConfig>(defaultTaskMonitorConfig())
  const configLoaded = ref(false)
  const tasks = ref<BackgroundTask[]>([])
  const memoryBroadcasts = ref<MemoryUpdate[]>([])
  const expanded = ref<string[]>([])

  const activities = computed(() => collectActivities(options.thread()?.messages ?? []))
  const review = computed(() => collectReview(options.thread()))
  const goal = computed(() => collectGoal(options.thread()))
  const plan = computed(() => collectPlan(options.thread()))
  const subAgents = computed(() => collectSubAgents(activities.value))
  const sideChat = computed(() => collectSideChat(options.threads(), options.thread()?.id))
  const skillMcp = computed(() => collectSkillMcp(activities.value))
  const outputs = computed(() => collectOutputs(options.thread(), activities.value))
  const webVisits = computed(() => collectWebVisits(activities.value))
  const sources = computed(() => collectSources(activities.value))
  const knowledge = computed(() => collectKnowledge(activities.value))
  const memoryUpdates = computed(() => collectMemoryUpdates(memoryBroadcasts.value, activities.value))
  const demo = computed(() => collectDemo(options.thread()))
  const sortedTasks = computed(() => sortBackgroundTasks(tasks.value))
  const runningTasks = computed(() => tasks.value.filter((task) => task.status === 'running').length)
  const runningTools = computed(() => activities.value.filter((entry) => entry.state === 'running').length)

  const activeGroups = computed(() => {
    const count: Array<{ icon: typeof Eye; label: string; count: number; on: boolean }> = []
    if (config.value.progress.review)
      count.push({ icon: Eye, label: '任务回顾', count: review.value ? 1 : 0, on: true })
    if (config.value.progress.goal) count.push({ icon: Target, label: '任务目标', count: goal.value ? 1 : 0, on: true })
    if (config.value.progress.plan)
      count.push({ icon: ListChecks, label: '计划', count: plan.value?.length ?? 0, on: true })
    if (config.value.activity.subAgents)
      count.push({ icon: Network, label: '子智能体', count: subAgents.value.length, on: true })
    if (config.value.activity.backgroundProcesses)
      count.push({ icon: LoaderCircle, label: '后台进程', count: tasks.value.length, on: true })
    if (config.value.activity.sideChat)
      count.push({ icon: MessagesSquare, label: '侧边聊天', count: sideChat.value.length, on: true })
    if (config.value.activity.skillMcp)
      count.push({ icon: Blocks, label: 'Skill 与 MCP', count: skillMcp.value.length, on: true })
    if (config.value.results.outputs)
      count.push({ icon: FileText, label: '产出', count: outputs.value.length, on: true })
    if (config.value.results.webVisits)
      count.push({ icon: Globe2, label: '网页查阅', count: webVisits.value.length, on: true })
    if (config.value.results.sources) count.push({ icon: Link2, label: '来源', count: sources.value.length, on: true })
    if (config.value.results.knowledge)
      count.push({ icon: Brain, label: '知识', count: knowledge.value.length, on: true })
    if (config.value.access.memoryUpdate)
      count.push({ icon: Database, label: '记忆更新', count: memoryUpdates.value.length, on: true })
    if (config.value.access.demoScreen)
      count.push({
        icon: MonitorPlay,
        label: '演示画面',
        count: demo.value ? demo.value.images.length + demo.value.files.length : 0,
        on: true
      })
    return count
  })

  async function load(): Promise<void> {
    if (!options.open()) return
    try {
      const advanced = await options.requestJson<{ taskMonitor?: TaskMonitorConfig }>('advanced.get')
      config.value = { ...defaultTaskMonitorConfig(), ...advanced.taskMonitor }
      configLoaded.value = true
    } catch {
      config.value = defaultTaskMonitorConfig()
      configLoaded.value = true
    }
    try {
      tasks.value = await options.requestJson<BackgroundTask[]>('task.list')
    } catch {
      tasks.value = []
    }
  }

  function isOpen(id: string): boolean {
    return expanded.value.includes(id)
  }

  function toggle(id: string): void {
    expanded.value = isOpen(id) ? expanded.value.filter((item) => item !== id) : [...expanded.value, id]
  }

  /** 收到 memory.consolidated 广播：只留最近 12 条，按到达时间倒序。 */
  function recordMemoryBroadcast(details: Record<string, unknown>): void {
    const factsAdded = Number(details.factsAdded) || 0
    const memoryPromoted = Number(details.memoryPromoted) || 0
    const note = typeof details.memoryNote === 'string' ? details.memoryNote : undefined
    const error = typeof details.error === 'string' ? details.error : undefined
    memoryBroadcasts.value = [
      { at: Date.now(), factsAdded, memoryPromoted, note, error },
      ...memoryBroadcasts.value
    ].slice(0, 12)
  }

  function resetExpanded(): void {
    expanded.value = []
  }

  return {
    config,
    configLoaded,
    tasks,
    memoryBroadcasts,
    expanded,
    activities,
    review,
    goal,
    plan,
    subAgents,
    sideChat,
    skillMcp,
    outputs,
    webVisits,
    sources,
    knowledge,
    memoryUpdates,
    demo,
    sortedTasks,
    runningTasks,
    runningTools,
    activeGroups,
    load,
    isOpen,
    toggle,
    recordMemoryBroadcast,
    resetExpanded
  }
}

export function shortMonitorTime(ms: number): string {
  const date = new Date(ms)
  if (Number.isNaN(date.getTime())) return '—'
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

export function shortIsoTime(iso?: string): string {
  if (!iso) return '—'
  return shortMonitorTime(new Date(iso).getTime())
}

export function taskStatusLabel(status: BackgroundTask['status']): string {
  return { running: '运行中', completed: '已完成', failed: '失败', cancelled: '已取消' }[status]
}
