<script setup lang="ts">
import { LoaderCircle, Play, Square, X } from '@lucide/vue'
import { memberName, statusLabel } from '../agent-teams-model'
import type { TeamDefinition, TeamRun } from '../types'

/// 运行面板：填任务 → 开始运行 → 边跑边看每个成员的状态。轮询与取消请求由父面板负责，
/// 这里只负责展示与把输入/动作抛出去。

const props = defineProps<{
  teamName: string
  team?: TeamDefinition
  task: string
  sessionId: string
  loading: boolean
  busy: string
  /** 正在跑的运行（用于显示取消按钮）。 */
  running: TeamRun | null
  /** 当前要展示的运行：本次触发的，或该团体最近一条。 */
  activeRun: TeamRun | null
}>()

const emit = defineEmits<{
  'update:task': [value: string]
  'update:sessionId': [value: string]
  start: []
  cancel: []
  close: []
}>()

function nameOf(memberId: string): string {
  return memberName(props.team?.members.find((member) => member.id === memberId))
}
</script>

<template>
  <section class="settings-group" aria-label="运行团体">
    <div class="settings-group-title">
      <strong>运行「{{ teamName }}」</strong>
      <small>整体结果会汇总成一条普通助手消息；运行中可取消</small>
      <button class="icon-button compact" title="收起运行面板" :disabled="loading" @click="emit('close')">
        <X :size="15" />
      </button>
    </div>

    <label class="field-label team-span">
      交给团体的任务
      <textarea
        class="text-input team-task"
        rows="4"
        :value="task"
        placeholder="描述目标、约束与验收标准"
        :disabled="loading"
        @input="emit('update:task', ($event.target as HTMLTextAreaElement).value)"
      />
    </label>
    <label class="field-label team-span">
      写回会话（可选）
      <input
        class="text-input"
        :value="sessionId"
        placeholder="填写会话 id 时，整体结果会追加为该会话的一条助手消息"
        :disabled="loading"
        @input="emit('update:sessionId', ($event.target as HTMLInputElement).value)"
      />
    </label>
    <div class="row-controls team-run-actions">
      <button class="secondary-button primary-action" :disabled="loading || !task.trim()" @click="emit('start')">
        <LoaderCircle v-if="loading" class="spin" :size="14" />
        <Play v-else :size="14" />
        {{ loading ? '运行中…' : '开始运行' }}
      </button>
      <button v-if="running" class="secondary-button danger-action" :disabled="busy !== ''" @click="emit('cancel')">
        <Square :size="13" /> 取消运行
      </button>
    </div>

    <div v-if="activeRun" class="team-run">
      <div class="team-run-head">
        <span class="inline-badge" :class="{ 'problem-badge': activeRun.status === 'failed' }">
          {{ statusLabel(activeRun.status) }}
        </span>
        <span class="inline-badge">{{ activeRun.rounds }} 轮</span>
        <span class="inline-badge">{{ activeRun.runId }}</span>
        <span class="team-run-time">{{ activeRun.startedAt.slice(0, 19).replace('T', ' ') }}</span>
      </div>
      <small v-if="activeRun.error" class="team-run-error">{{ activeRun.error }}</small>
      <div v-for="member in activeRun.members" :key="`${activeRun.runId}-${member.memberId}`" class="team-run-member">
        <span class="team-run-role">{{ nameOf(member.memberId) }}</span>
        <span class="inline-badge">{{ member.role || '成员' }}</span>
        <span :class="member.status === 'failed' ? 'team-run-fail' : 'team-run-ok'">
          {{ { pending: '待执行', running: '执行中', succeeded: '成功', failed: '失败' }[member.status] }}
        </span>
        <span class="team-run-ms">{{ Math.round(member.durationMs) }}ms</span>
        <span class="team-run-tools">{{ member.toolCalls }} 次工具调用</span>
        <span v-if="member.error" class="team-run-fail">{{ member.error }}</span>
      </div>
      <pre v-if="activeRun.result" class="team-run-result">{{ activeRun.result }}</pre>
    </div>
  </section>
</template>

<style scoped>
.team-span {
  grid-column: 1 / -1;
}

.team-task {
  resize: vertical;
  min-height: 84px;
  font-family: inherit;
}

.team-run-actions {
  margin-top: 10px;
  display: flex;
  gap: 10px;
}

.danger-action {
  color: var(--danger);
  border-color: color-mix(in srgb, var(--danger) 45%, var(--border));
}

.inline-badge.problem-badge {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  color: var(--danger);
}

.team-run {
  margin-top: 12px;
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
}

.team-run-head {
  display: flex;
  align-items: center;
  gap: 8px;
  flex-wrap: wrap;
  margin-bottom: 6px;
}

.team-run-time {
  color: var(--muted);
  font-size: 12px;
  margin-left: auto;
  font-variant-numeric: tabular-nums;
}

.team-run-member {
  display: flex;
  align-items: center;
  gap: 10px;
  flex-wrap: wrap;
  padding: 6px 2px;
  border-bottom: 1px dashed color-mix(in srgb, var(--border) 70%, transparent);
  font-size: 12px;
}

.team-run-role {
  font-weight: 600;
}

.team-run-ok {
  color: var(--success, #3fb950);
}
.team-run-fail {
  color: var(--danger);
}
.team-run-error {
  color: var(--danger);
  font-size: 12px;
}
.team-run-ms,
.team-run-tools {
  color: var(--muted);
}

.team-run-result {
  margin: 10px 0 0;
  padding: 10px;
  border-radius: 8px;
  background: color-mix(in srgb, var(--bg-elevated, #111) 60%, transparent);
  border: 1px solid var(--border);
  font-size: 12px;
  white-space: pre-wrap;
  word-break: break-word;
  max-height: 320px;
  overflow: auto;
}
</style>
