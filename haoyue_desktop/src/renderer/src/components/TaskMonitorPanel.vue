<script setup lang="ts">
import {
  Blocks,
  Brain,
  Check,
  CircleAlert,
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
  Target,
  Users
} from '@lucide/vue'
import { onBeforeUnmount, onMounted, watch } from 'vue'
import { requestJson } from '../daemon-json'
import { formatDuration, toolLabel } from '../tools-activity'
import {
  shortIsoTime,
  shortMonitorTime,
  taskStatusLabel,
  useTaskMonitor,
  type BackgroundTask
} from '../use-task-monitor'
import type { ThreadItem } from '../types'

/**
 * 右栏 → 任务监控。
 *
 * 数据聚合（四组开关配置、后台任务、记忆广播、各区块计数）在 `use-task-monitor`；
 * 这里只保留排版、折叠交互、事件订阅与「打开会话 / 切换任务」的对外事件。
 */
const props = withDefaults(
  defineProps<{
    open: boolean
    thread?: ThreadItem
    /** 全部会话（侧边聊天区块展示其它运行中的会话）。 */
    threads?: ThreadItem[]
    embedded?: boolean
  }>(),
  {
    embedded: false
  }
)

const emit = defineEmits<{
  openSession: [payload: { sessionId: string; workspace?: string }]
  selectThread: [threadId: string]
}>()

const {
  config,
  configLoaded,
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
} = useTaskMonitor({
  open: () => props.open,
  thread: () => props.thread,
  threads: () => props.threads ?? [],
  requestJson
})

const shortTime = shortMonitorTime
const shortIso = shortIsoTime

function openTaskSession(task: BackgroundTask): void {
  if (task.sessionId) emit('openSession', { sessionId: task.sessionId })
}

function fileKindIcon(path: string): typeof FileText {
  const ext = path.split('.').pop()?.toLowerCase() ?? ''
  if (ext === 'png' || ext === 'jpg' || ext === 'jpeg' || ext === 'gif' || ext === 'webp' || ext === 'svg')
    return MonitorPlay
  return FileText
}

let unsubscribe: (() => void) | null = null

onMounted(() => {
  unsubscribe = window.haoyue.daemon.onEvent((message) => {
    if (message.event === 'task.updated') void load()
    if (message.event === 'memory.consolidated') {
      recordMemoryBroadcast((message.details ?? {}) as Record<string, unknown>)
    }
  })
})

onBeforeUnmount(() => {
  unsubscribe?.()
  unsubscribe = null
})

watch(
  () => props.open,
  (open) => {
    if (open) void load()
  },
  { immediate: true }
)
watch(
  () => props.thread?.id,
  () => resetExpanded()
)
</script>

<template>
  <div class="task-monitor">
    <template v-if="!configLoaded">
      <div class="task-monitor-state"><LoaderCircle class="spin" :size="16" /> 正在读取任务监控…</div>
    </template>

    <template v-else>
      <header class="task-monitor-head">
        <div>
          <strong>{{ thread ? thread.title : '未选择任务' }}</strong>
          <small>
            <template v-if="thread?.running">
              <span class="tm-running-dot" /> {{ thread.phase ?? '运行中' }}
              <template v-if="runningTools > 0"> · {{ runningTools }} 个工具执行中</template>
            </template>
            <template v-else>空闲</template>
            <template v-if="thread?.stats?.llmRounds"> · {{ thread.stats.llmRounds }} 轮模型</template>
            <template v-if="runningTasks > 0"> · {{ runningTasks }} 个后台任务</template>
          </small>
        </div>
        <div class="task-monitor-groups" :title="activeGroups.map((g) => `${g.label} ${g.count}`).join('；')">
          <span v-for="group in activeGroups" :key="group.label" class="tm-group-chip">
            <component :is="group.icon" :size="12" /> {{ group.label }} {{ group.count }}
          </span>
        </div>
      </header>

      <!-- 进度与上下文 -->
      <section v-if="config.progress.review" class="tm-section">
        <div class="tm-section-title"><Eye :size="14" />任务回顾</div>
        <div v-if="!review" class="tm-empty">选择任务后展示回合节奏与最近消息时间线</div>
        <template v-else>
          <div class="tm-stats">
            <span
              >执行步数 <strong>{{ review.steps }}</strong></span
            >
            <span
              >模型轮次 <strong>{{ review.llmRounds }}</strong></span
            >
            <span v-if="review.inputTokens != null"
              >输入 <strong>{{ review.inputTokens.toLocaleString() }}</strong></span
            >
            <span v-if="review.outputTokens != null"
              >输出 <strong>{{ review.outputTokens.toLocaleString() }}</strong></span
            >
          </div>
          <ol class="tm-timeline">
            <li v-for="(item, index) in review.timeline" :key="index" :class="`tm-role-${item.role}`">
              <span class="tm-timeline-time">{{ shortTime(item.at) }}</span>
              <span class="tm-timeline-role">{{ item.role === 'user' ? '用户' : '助手' }}</span>
              <span class="tm-timeline-text">{{ item.snippet || '…' }}</span>
            </li>
          </ol>
        </template>
      </section>

      <section v-if="config.progress.goal" class="tm-section">
        <div class="tm-section-title"><Target :size="14" />任务目标</div>
        <div v-if="!goal" class="tm-empty">选择任务后展示会话标题与原始请求</div>
        <div v-else class="tm-goal">
          <strong>{{ goal.title }}</strong>
          <p v-if="goal.request">{{ goal.request }}</p>
        </div>
      </section>

      <section v-if="config.progress.plan" class="tm-section">
        <div class="tm-section-title"><ListChecks :size="14" />计划</div>
        <div v-if="!plan || plan.length === 0" class="tm-empty">模型尚未拆分步骤（update_plan 推来后显示）</div>
        <ol v-else class="tm-plan">
          <li v-for="step in plan" :key="step.id" :data-state="step.state">
            <span class="tm-plan-state">
              <LoaderCircle v-if="step.state === 'running'" :size="12" class="spin" />
              <Check v-else-if="step.state === 'done'" :size="12" />
              <CircleAlert v-else-if="step.state === 'error'" :size="12" />
              <span v-else class="tm-plan-pending" />
            </span>
            <span class="tm-plan-title">{{ step.title }}</span>
          </li>
        </ol>
      </section>

      <!-- 执行活动 -->
      <section v-if="config.activity.subAgents" class="tm-section">
        <div class="tm-section-title"><Network :size="14" />子智能体</div>
        <div v-if="subAgents.length === 0" class="tm-empty">本轮没有委派子任务</div>
        <ol v-else class="tm-tool-list">
          <li v-for="entry in subAgents" :key="entry.id" class="tm-tool-row">
            <Users :size="14" />
            <span class="tm-tool-name">{{ entry.name === 'delegate_task' ? '委派任务' : '并行委派' }}</span>
            <span class="tm-tool-args">{{ entry.detail || entry.args || '' }}</span>
            <span class="tm-tool-state" :data-state="entry.state">
              {{ entry.state === 'running' ? '执行中' : entry.state === 'error' ? '失败' : '完成' }}
            </span>
          </li>
        </ol>
      </section>

      <section v-if="config.activity.backgroundProcesses" class="tm-section">
        <div class="tm-section-title"><LoaderCircle :size="14" />后台进程</div>
        <div v-if="sortedTasks.length === 0" class="tm-empty">没有后台任务（task.start 派发的独立回合）</div>
        <ol v-else class="tm-task-list">
          <li v-for="task in sortedTasks" :key="task.id" class="tm-task-row">
            <span class="tm-task-status" :data-status="task.status">{{ taskStatusLabel(task.status) }}</span>
            <button v-if="task.sessionId" type="button" class="tm-task-open" @click="openTaskSession(task)">
              {{ task.prompt.length > 40 ? `${task.prompt.slice(0, 40)}…` : task.prompt }}
            </button>
            <span v-else class="tm-task-prompt">{{
              task.prompt.length > 40 ? `${task.prompt.slice(0, 40)}…` : task.prompt
            }}</span>
            <span class="tm-task-time">{{ shortIso(task.createdAt) }}</span>
          </li>
        </ol>
      </section>

      <section v-if="config.activity.sideChat" class="tm-section">
        <div class="tm-section-title"><MessagesSquare :size="14" />侧边聊天</div>
        <div v-if="sideChat.length === 0" class="tm-empty">没有其它正在进行的会话</div>
        <ol v-else class="tm-chat-list">
          <li v-for="chat in sideChat" :key="chat.id">
            <button type="button" class="tm-chat-row" @click="emit('selectThread', chat.id)">
              <span class="tm-chat-title">{{ chat.title || '未命名任务' }}</span>
              <span class="tm-chat-meta">{{ chat.messages.length }} 条消息{{ chat.running ? ' · 运行中' : '' }}</span>
            </button>
          </li>
        </ol>
      </section>

      <section v-if="config.activity.skillMcp" class="tm-section">
        <div class="tm-section-title"><Blocks :size="14" />Skill 与 MCP</div>
        <div v-if="skillMcp.length === 0" class="tm-empty">未调用技能或连接器工具</div>
        <ol v-else class="tm-tool-list">
          <li v-for="entry in skillMcp" :key="entry.id" class="tm-tool-row">
            <Blocks :size="14" />
            <span class="tm-tool-name">{{ toolLabel(entry.name) }}</span>
            <span class="tm-tool-args">{{ entry.args || entry.detail || '' }}</span>
            <span class="tm-tool-state" :data-state="entry.state">
              {{ entry.state === 'running' ? '执行中' : entry.state === 'error' ? '失败' : '完成' }}
            </span>
          </li>
        </ol>
      </section>

      <!-- 结果与来源 -->
      <section v-if="config.results.outputs" class="tm-section">
        <div class="tm-section-title"><FileText :size="14" />产出</div>
        <div v-if="outputs.length === 0" class="tm-empty">本轮没有改写文件</div>
        <ol v-else class="tm-file-list">
          <li v-for="output in outputs" :key="output.path">
            <button type="button" class="tm-file-row" @click="toggle(output.path)">
              <component :is="fileKindIcon(output.path)" :size="14" />
              <span class="tm-file-path">{{ output.path }}</span>
              <span v-if="output.addedLines || output.removedLines" class="tm-file-diff">
                +{{ output.addedLines ?? 0 }} -{{ output.removedLines ?? 0 }}
              </span>
            </button>
            <div v-if="isOpen(output.path) && output.detail" class="tm-file-detail">{{ output.detail }}</div>
          </li>
        </ol>
      </section>

      <section v-if="config.results.webVisits" class="tm-section">
        <div class="tm-section-title"><Globe2 :size="14" />网页查阅</div>
        <div v-if="webVisits.length === 0" class="tm-empty">本轮未联网查阅</div>
        <ol v-else class="tm-tool-list">
          <li v-for="entry in webVisits" :key="entry.id" class="tm-tool-row">
            <Globe2 :size="14" />
            <span class="tm-tool-name">{{ toolLabel(entry.name) }}</span>
            <span class="tm-tool-args">{{ entry.args || entry.detail || '' }}</span>
            <span class="tm-tool-state" :data-state="entry.state">
              {{
                entry.state === 'running'
                  ? '执行中'
                  : entry.state === 'error'
                    ? '失败'
                    : formatDuration(entry.durationMs) || '完成'
              }}
            </span>
          </li>
        </ol>
      </section>

      <section v-if="config.results.sources" class="tm-section">
        <div class="tm-section-title"><Link2 :size="14" />来源</div>
        <div v-if="sources.length === 0" class="tm-empty">网页查阅未提取到链接</div>
        <ol v-else class="tm-source-list">
          <li v-for="url in sources" :key="url">
            <a :href="url" target="_blank" rel="noreferrer" class="tm-source-url">{{ url }}</a>
          </li>
        </ol>
      </section>

      <section v-if="config.results.knowledge" class="tm-section">
        <div class="tm-section-title"><Brain :size="14" />知识</div>
        <div v-if="knowledge.length === 0" class="tm-empty">未调用知识库或事实记忆工具</div>
        <ol v-else class="tm-tool-list">
          <li v-for="entry in knowledge" :key="entry.id" class="tm-tool-row">
            <Brain :size="14" />
            <span class="tm-tool-name">{{ toolLabel(entry.name) }}</span>
            <span class="tm-tool-args">{{ entry.args || entry.detail || '' }}</span>
            <span class="tm-tool-state" :data-state="entry.state">完成</span>
          </li>
        </ol>
      </section>

      <!-- 辅助入口 -->
      <section v-if="config.access.memoryUpdate" class="tm-section">
        <div class="tm-section-title"><Database :size="14" />记忆更新</div>
        <div v-if="memoryUpdates.length === 0" class="tm-empty">暂无记忆固化记录（memory.consolidated 广播）</div>
        <ol v-else class="tm-memory-list">
          <li v-for="(update, index) in memoryUpdates" :key="index">
            <span class="tm-memory-time">{{ shortTime(update.at) }}</span>
            <span v-if="update.error" class="tm-memory-error">固化失败：{{ update.error }}</span>
            <template v-else>
              <span class="tm-memory-text">新增 {{ update.factsAdded }} 条事实</span>
              <template v-if="update.memoryPromoted > 0"> · 提升 {{ update.memoryPromoted }} 条长期记忆</template>
              <span v-if="update.note" class="tm-memory-note">{{ update.note }}</span>
            </template>
          </li>
        </ol>
      </section>

      <section v-if="config.access.demoScreen" class="tm-section">
        <div class="tm-section-title"><MonitorPlay :size="14" />演示画面</div>
        <div v-if="!demo" class="tm-empty">会话中还没有图片或可视化产物</div>
        <template v-else>
          <div v-if="demo.images.length > 0" class="tm-demo-images">
            <span v-for="image in demo.images" :key="image.name" class="tm-demo-item" :title="image.name">
              <MonitorPlay :size="16" /> {{ image.name }}
            </span>
          </div>
          <div v-if="demo.files.length > 0" class="tm-demo-files">
            <span v-for="file in demo.files" :key="file.path" class="tm-demo-item" :title="file.path">
              <FileText :size="16" /> {{ file.name }}
            </span>
          </div>
        </template>
      </section>
    </template>
  </div>
</template>

<style scoped src="./task-monitor.css"></style>
