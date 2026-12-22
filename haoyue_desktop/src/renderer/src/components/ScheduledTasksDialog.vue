<script setup lang="ts">
import { ArrowLeft, CalendarClock, LoaderCircle, Pencil, Play, Plus, Save, Trash2, X } from '@lucide/vue'
import { onBeforeUnmount, onMounted, watch } from 'vue'
import { daemonRequest } from '../daemon-rpc'
import {
  CRON_PRESETS,
  formatTaskTime,
  outputPreview,
  taskStatusClass,
  taskStatusLabel,
  useScheduledTasks
} from '../use-scheduled-tasks'
import type { ProjectItem } from '../types'
import SelectMenu from './SelectMenu.vue'

/// 计划任务页：任务域（列表 / 草稿 / 保存 / 启停 / 运行 / 删除）在 `use-scheduled-tasks`，
/// 这里只保留骨架、编辑表单、Esc 与 daemon 事件订阅。

const props = defineProps<{
  open: boolean
  projects: ProjectItem[]
}>()

const emit = defineEmits<{
  close: []
  /** 打开上次运行所在的会话（已持久化 LastSessionId）。 */
  openSession: [payload: { sessionId: string; workspace?: string }]
}>()

async function requestJson<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await daemonRequest(method, params)
  return JSON.parse(response.data) as T
}

const {
  tasks,
  loading,
  error,
  notice,
  action,
  editingId,
  editorOpen,
  customCron,
  expandedResult,
  draft: form,
  workspaceOptions,
  selectedPreset,
  loadTasks,
  newTask,
  editTask,
  saveTask,
  toggleTask,
  runTask,
  removeTask,
  toggleResult,
  taskWorkspaceName,
  reset
} = useScheduledTasks({
  open: () => props.open,
  projects: () => props.projects,
  requestJson
})

const cronPresets = CRON_PRESETS
const formatTime = formatTaskTime
const statusLabel = taskStatusLabel
const statusClass = taskStatusClass

let unsubscribeDaemonEvent: (() => void) | undefined

function closeOnEscape(event: KeyboardEvent): void {
  if (props.open && event.key === 'Escape') emit('close')
}

watch(
  () => props.open,
  (open) => {
    if (!open) return
    reset()
    void loadTasks()
  }
)

onMounted(() => {
  document.addEventListener('keydown', closeOnEscape)
  unsubscribeDaemonEvent = window.haoyue.daemon.onEvent((message) => {
    if (message.event === 'schedule.updated') void loadTasks()
  })
})

onBeforeUnmount(() => {
  document.removeEventListener('keydown', closeOnEscape)
  unsubscribeDaemonEvent?.()
})
</script>

<template>
  <section v-if="open" class="scheduled-tasks-dialog embedded-page" role="region" aria-label="计划任务">
    <header class="scheduled-tasks-header">
      <div class="scheduled-tasks-heading">
        <button class="page-back-button" type="button" @click="emit('close')">
          <ArrowLeft :size="18" />
          <span>返回应用</span>
        </button>
        <div>
          <h2>计划任务</h2>
        </div>
      </div>
      <div class="scheduled-tasks-actions">
        <button class="secondary-button" :disabled="loading" @click="newTask"><Plus :size="15" /> 新建</button>
      </div>
    </header>

    <div class="scheduled-tasks-body">
      <div v-if="notice" class="scheduled-tasks-notice">{{ notice }}</div>
      <div v-if="error" class="scheduled-tasks-error">{{ error }}</div>

      <div v-if="loading" class="scheduled-tasks-loading"><LoaderCircle class="spin" :size="18" /> 正在加载</div>

      <template v-else-if="!editorOpen">
        <p class="scheduled-tasks-hint">
          运行结果通知：无桌面连接时只会写进任务记录；要外部通知请到「设置 → 专家 → 计划任务结果回调」配置 Webhook。
        </p>
        <div v-if="tasks.length === 0" class="scheduled-tasks-empty">
          <CalendarClock :size="28" />
          <p>还没有计划任务</p>
          <small>创建后由运行时Runtime在后台按时自动执行</small>
        </div>
        <div v-else class="scheduled-task-list">
          <div v-for="task in tasks" :key="task.id" class="scheduled-task-row">
            <div class="scheduled-task-main">
              <div class="scheduled-task-title">
                <strong>{{ task.name }}</strong>
                <span class="scheduled-task-cron">{{ task.cron }}</span>
              </div>
              <small class="scheduled-task-meta">
                {{ taskWorkspaceName(task) }} · 下次运行 {{ formatTime(task.nextRunAt) }} · {{ statusLabel(task) }}
              </small>
              <p v-if="task.prompt" class="scheduled-task-prompt" :title="task.prompt">{{ task.prompt }}</p>
            </div>
            <div class="scheduled-task-controls">
              <span class="scheduled-task-status" :class="statusClass(task)">{{ statusLabel(task) }}</span>
              <label class="scheduled-task-toggle" :title="task.enabled ? '暂停' : '启用'">
                <input
                  class="sr-only"
                  type="checkbox"
                  :checked="task.enabled"
                  :disabled="action === `schedule.toggle:${task.id}`"
                  @change="toggleTask(task)"
                />
                <span class="toggle-switch" aria-hidden="true"><span /></span>
              </label>
              <button
                class="icon-button compact"
                title="立即运行"
                :disabled="action === `schedule.run:${task.id}`"
                @click="runTask(task)"
              >
                <LoaderCircle v-if="action === `schedule.run:${task.id}`" class="spin" :size="14" />
                <Play v-else :size="14" />
              </button>
              <button class="icon-button compact" title="编辑" @click="editTask(task)">
                <Pencil :size="14" />
              </button>
              <button class="icon-button compact danger-icon" title="删除" @click="removeTask(task)">
                <Trash2 :size="14" />
              </button>
            </div>
            <!-- 上次运行结果（3.2）：后端一直存着 lastRunAt/lastStatus/lastError/lastOutput，
                 界面此前只显示「上次成功」，正文与失败原因全看不到，闭环是断的。 -->
            <div v-if="task.lastRunAt || task.lastOutput || task.lastError" class="scheduled-task-result">
              <div class="scheduled-task-result-head">
                <span class="scheduled-task-status" :class="statusClass(task)">{{ statusLabel(task) }}</span>
                <small>{{ formatTime(task.lastRunAt) }}</small>
                <button
                  v-if="task.lastSessionId"
                  type="button"
                  class="link-button"
                  @click="emit('openSession', { sessionId: task.lastSessionId!, workspace: task.workspace })"
                >
                  打开本次会话
                </button>
                <button v-if="task.lastOutput" type="button" class="link-button" @click="toggleResult(task.id)">
                  {{ expandedResult === task.id ? '收起输出' : '查看输出' }}
                </button>
              </div>
              <template v-if="task.lastOutput">
                <pre v-if="expandedResult === task.id" class="scheduled-task-output">{{ task.lastOutput }}</pre>
                <p v-else class="scheduled-task-output-preview">{{ outputPreview(task.lastOutput) }}</p>
              </template>
              <p v-if="task.lastError" class="scheduled-task-error-line">{{ task.lastError }}</p>
            </div>
          </div>
        </div>
      </template>

      <form v-else class="scheduled-task-editor" @submit.prevent="saveTask">
        <div class="scheduled-editor-heading">
          <strong>{{ editingId ? '编辑计划任务' : '新建计划任务' }}</strong>
          <button type="button" class="icon-button compact" @click="editorOpen = false">
            <X :size="15" />
          </button>
        </div>
        <div class="scheduled-form-grid">
          <label class="span-2">
            <span>任务名称</span>
            <input v-model="form.name" placeholder="例如：每日代码检查" autocomplete="off" />
          </label>
          <label class="span-2">
            <span>提示词</span>
            <textarea v-model="form.prompt" rows="4" placeholder="例如：检查当前项目是否有未提交的改动并生成日报" />
          </label>
          <label class="span-2">
            <span>执行位置</span>
            <SelectMenu v-model="form.workspace" :options="workspaceOptions" label="执行位置" :menu-min-width="300" />
          </label>
          <label class="span-2">
            <span>频率</span>
            <div class="scheduled-cron-row">
              <SelectMenu v-model="selectedPreset" :options="cronPresets" label="频率" :menu-min-width="260" />
              <input
                v-if="customCron"
                v-model="form.cron"
                class="scheduled-cron-input"
                placeholder="分 时 日 月 周，如 0 9 * * 1"
                spellcheck="false"
              />
            </div>
          </label>
          <label class="scheduled-enabled-row span-2">
            <span><strong>启用</strong><small>关闭后保留任务但不再自动执行</small></span>
            <input v-model="form.enabled" class="sr-only" type="checkbox" />
            <span class="toggle-switch" aria-hidden="true"><span /></span>
          </label>
        </div>
        <div class="scheduled-editor-actions">
          <span class="scheduled-editor-hint">5 段 Cron：分 时 日 月 周（本地时区）</span>
          <button type="button" class="secondary-button" @click="editorOpen = false">取消</button>
          <button type="submit" class="secondary-button primary-action" :disabled="action === 'schedule.save'">
            <LoaderCircle v-if="action === 'schedule.save'" class="spin" :size="15" />
            <Save v-else :size="15" /> 保存
          </button>
        </div>
      </form>
    </div>
  </section>
</template>

<style scoped src="./scheduled-tasks.css"></style>
