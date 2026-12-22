<script setup lang="ts">
import { memberName, statusLabel } from '../agent-teams-model'
import type { TeamDefinition, TeamRun } from '../types'

/// 运行轨迹：最近若干次运行的摘要，点开后看每个成员的状态与结果。

const props = defineProps<{
  runs: TeamRun[]
  teams: TeamDefinition[]
  expandedId: string
}>()

const emit = defineEmits<{
  toggle: [runId: string]
}>()

function teamName(teamId: string): string {
  return props.teams.find((team) => team.id === teamId)?.name ?? teamId
}

function nameOf(run: TeamRun, memberId: string): string {
  return memberName(props.teams.find((team) => team.id === run.teamId)?.members.find((item) => item.id === memberId))
}
</script>

<template>
  <section v-if="runs.length > 0" class="settings-group" aria-label="运行轨迹">
    <div class="settings-group-title">
      <strong>运行轨迹</strong>
      <small>最近 {{ runs.length }} 次运行（每个成员的分工、工具调用、耗时与失败原因）</small>
    </div>
    <div v-for="run in runs" :key="run.runId" class="team-run-card">
      <button class="team-run-summary" type="button" @click="emit('toggle', run.runId)">
        <span class="inline-badge" :class="{ 'problem-badge': run.status === 'failed' }">
          {{ statusLabel(run.status) }}
        </span>
        <strong>{{ teamName(run.teamId) }}</strong>
        <span class="team-run-time">{{ run.startedAt.slice(0, 19).replace('T', ' ') }}</span>
        <span class="inline-badge">{{ run.rounds }} 轮</span>
        <span v-if="run.error" class="team-run-error">{{ run.error }}</span>
      </button>
      <div v-if="expandedId === run.runId" class="team-run-details">
        <div v-for="member in run.members" :key="`${run.runId}-${member.memberId}`" class="team-run-member">
          <span class="team-run-role">{{ nameOf(run, member.memberId) }}</span>
          <span class="inline-badge">{{ member.role || '成员' }}</span>
          <span :class="member.status === 'failed' ? 'team-run-fail' : 'team-run-ok'">
            {{ { pending: '待执行', running: '执行中', succeeded: '成功', failed: '失败' }[member.status] }}
          </span>
          <span class="team-run-ms">{{ Math.round(member.durationMs) }}ms</span>
          <span class="team-run-tools">{{ member.toolCalls }} 次工具调用</span>
          <span v-if="member.error" class="team-run-fail">{{ member.error }}</span>
        </div>
        <pre v-if="run.result" class="team-run-result">{{ run.result }}</pre>
      </div>
    </div>
  </section>
</template>

<style scoped>
.inline-badge.problem-badge {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  color: var(--danger);
}

.team-run-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  margin: 8px 0;
  padding: 6px 10px;
}

.team-run-summary {
  display: flex;
  align-items: center;
  gap: 8px;
  width: 100%;
  border: none;
  background: transparent;
  color: var(--text);
  font-size: 13px;
  padding: 4px 0;
  cursor: pointer;
  text-align: left;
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

.team-run-details {
  padding: 4px 0 6px;
}
</style>
