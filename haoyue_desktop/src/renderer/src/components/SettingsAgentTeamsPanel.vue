<script setup lang="ts">
import { Copy, LoaderCircle, Pencil, Play, Plus, Trash2, Users } from '@lucide/vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import {
  MODE_OPTIONS,
  blankDraft,
  draftFromTeam,
  draftPayload,
  memberName,
  statusLabel,
  teamPayload,
  validateDraft,
  type TeamDraft
} from '../agent-teams-model'
import { confirmAction } from '../confirmation'
import { requestJson } from '../daemon-json'
import type { TeamDefinition, TeamRun, TeamRunsResult, TeamsListResult } from '../types'
import AgentTeamEditor from './AgentTeamEditor.vue'
import AgentTeamRunPanel from './AgentTeamRunPanel.vue'
import AgentTeamRunsList from './AgentTeamRunsList.vue'

/**
 * 设置 → 智能体团体。
 *
 * 把多个角色编成一个小组，按顺序 / 并行 / 主管调度 / 评审制协作。
 * 配置按 workspace 落盘（team.*），改动下一回合热生效；运行轨迹可回看每个成员的
 * 分工、工具调用、耗时与失败原因，运行中可取消。
 * 编辑表单与运行/轨迹分别由 AgentTeamEditor / AgentTeamRunPanel / AgentTeamRunsList 渲染。
 */
const props = defineProps<{ connected: boolean; workspacePath?: string }>()

const emit = defineEmits<{
  notice: [message: string]
  error: [message: string]
}>()

const teams = ref<TeamDefinition[]>([])
const runs = ref<TeamRun[]>([])
const agents = ref<Array<{ name: string; description: string }>>([])
const modelOptions = ref<Array<{ value: string; label: string; description?: string }>>([
  { value: '', label: '继承当前会话模型', description: '不额外指定模型' }
])

const loading = ref(false)
const loaded = ref(false)
const busy = ref('')
const editing = ref<TeamDraft | null>(null)
const editingId = ref('')
const expandedRunId = ref('')

const runTeamId = ref('')
const runTask = ref('')
const runSessionId = ref('')
const runLoading = ref(false)
const activeRun = ref<TeamRun | null>(null)
let pollTimer: ReturnType<typeof setInterval> | undefined

const canUse = computed(() => props.connected && Boolean(props.workspacePath))

const expertOptions = computed(() => [
  { value: '', label: '自定义（不绑定专家）', description: '直接按角色定位与职责执行' },
  ...agents.value.map((agent) => ({
    value: agent.name,
    label: agent.name,
    description: agent.description
  }))
])

const activeRunVisible = computed<TeamRun | null>(
  () => activeRun.value ?? runs.value.find((run) => run.teamId === runTeamId.value) ?? null
)

const runningRun = computed(() => (activeRun.value?.status === 'running' ? activeRun.value : null))

function workspaceParams(): Record<string, unknown> {
  return props.workspacePath ? { workspace: props.workspacePath } : {}
}

function applyTeams(result: TeamsListResult): void {
  teams.value = result.teams
}

async function load(): Promise<void> {
  if (!canUse.value) return
  loading.value = true
  try {
    applyTeams(await requestJson<TeamsListResult>('team.list', workspaceParams()))
    await refreshRuns()
    loaded.value = true
  } catch (reason) {
    emit('error', reason instanceof Error ? reason.message : String(reason))
  } finally {
    loading.value = false
  }
}

async function refreshRuns(): Promise<void> {
  if (!canUse.value) return
  try {
    const result = await requestJson<TeamRunsResult>('team.runs', { ...workspaceParams(), limit: 20 })
    runs.value = result.runs ?? []
    if (activeRun.value && activeRun.value.status === 'running') {
      const latest = runs.value.find((run) => run.runId === activeRun.value?.runId)
      if (latest) activeRun.value = latest
    }
  } catch {
    // 轨迹读取失败不覆盖配置列表；下次轮询会重试。
  }
}

async function loadOptions(): Promise<void> {
  try {
    const result = await requestJson<{ agents: Array<{ name: string; description: string }> }>(
      'agent.subagents.list',
      workspaceParams()
    )
    agents.value = (result.agents ?? []).map((agent) => ({
      name: agent.name,
      description: agent.description ?? ''
    }))
  } catch {
    agents.value = []
  }
  try {
    const catalog = await requestJson<Array<{ ref: string; providerEnabled: boolean }>>('model.catalog')
    modelOptions.value = [
      { value: '', label: '继承当前会话模型', description: '不额外指定模型' },
      ...catalog.filter((model) => model.providerEnabled).map((model) => ({ value: model.ref, label: model.ref }))
    ]
  } catch {
    // 模型目录不可用时保留继承选项。
  }
}

function openCreate(): void {
  editing.value = blankDraft()
  editingId.value = ''
}

function openEdit(team: TeamDefinition): void {
  editing.value = draftFromTeam(team)
  editingId.value = team.id
}

function closeEditor(): void {
  editing.value = null
  editingId.value = ''
}

function teamOf(teamId: string): TeamDefinition | undefined {
  return teams.value.find((team) => team.id === teamId)
}

async function saveDraft(draft: TeamDraft): Promise<void> {
  const invalid = validateDraft(draft)
  if (invalid) return emit('error', invalid)

  busy.value = 'team.save'
  try {
    applyTeams(
      await requestJson<TeamsListResult>(
        'team.save',
        draftPayload(draft, props.workspacePath, editingId.value || undefined)
      )
    )
    emit('notice', editingId.value ? `团体「${draft.name.trim()}」已更新` : `团体「${draft.name.trim()}」已创建`)
    closeEditor()
  } catch (reason) {
    emit('error', reason instanceof Error ? reason.message : String(reason))
  } finally {
    busy.value = ''
  }
}

async function toggleEnabled(team: TeamDefinition, checked: boolean): Promise<void> {
  const previous = team.enabled
  team.enabled = checked
  busy.value = `toggle.${team.id}`
  try {
    applyTeams(await requestJson<TeamsListResult>('team.save', teamPayload(team, props.workspacePath, checked)))
    emit('notice', `团体「${team.name}」已${checked ? '启用' : '停用'}`)
  } catch (reason) {
    team.enabled = previous
    emit('error', reason instanceof Error ? reason.message : String(reason))
  } finally {
    busy.value = ''
  }
}

async function copyTeam(team: TeamDefinition): Promise<void> {
  busy.value = `copy.${team.id}`
  try {
    const result = await requestJson<{ teams: TeamDefinition[] }>('team.copy', {
      ...workspaceParams(),
      id: team.id
    })
    teams.value = result.teams
    emit('notice', `已复制团体「${team.name}」`)
  } catch (reason) {
    emit('error', reason instanceof Error ? reason.message : String(reason))
  } finally {
    busy.value = ''
  }
}

async function deleteTeam(team: TeamDefinition): Promise<void> {
  if (
    !(await confirmAction({
      title: '删除智能体团体',
      message: `确定删除「${team.name}」？该操作不影响其他工作区。`,
      confirmLabel: '删除',
      danger: true
    }))
  )
    return
  busy.value = `delete.${team.id}`
  try {
    applyTeams(
      await requestJson<TeamsListResult>('team.delete', {
        ...workspaceParams(),
        id: team.id
      })
    )
    emit('notice', `团体「${team.name}」已删除`)
  } catch (reason) {
    emit('error', reason instanceof Error ? reason.message : String(reason))
  } finally {
    busy.value = ''
  }
}

function openRun(team: TeamDefinition): void {
  runTeamId.value = team.id
  runTask.value = ''
  runSessionId.value = ''
  activeRun.value = null
}

async function startRun(): Promise<void> {
  const team = teamOf(runTeamId.value)
  if (!team) return
  if (!runTask.value.trim()) return emit('error', '请先填写要交给团体的任务')
  runLoading.value = true
  busy.value = `run.${team.id}`
  activeRun.value = null
  startPolling()
  try {
    const run = await requestJson<TeamRun>(
      'team.run',
      {
        ...workspaceParams(),
        id: team.id,
        task: runTask.value.trim(),
        sessionId: runSessionId.value.trim() || undefined
      },
      1_800_000
    )
    activeRun.value = run
    emit(
      'notice',
      run.status === 'succeeded'
        ? `团体「${team.name}」已完成`
        : `团体「${team.name}」${statusLabel(run.status)}${run.error ? `：${run.error}` : ''}`
    )
    await refreshRuns()
  } catch (reason) {
    emit('error', reason instanceof Error ? reason.message : String(reason))
  } finally {
    stopPolling()
    runLoading.value = false
    busy.value = ''
  }
}

function startPolling(): void {
  stopPolling()
  pollTimer = setInterval(() => {
    void refreshRuns().then(() => {
      if (!activeRun.value) {
        activeRun.value = runs.value.find((run) => run.teamId === runTeamId.value && run.status === 'running') ?? null
      }
    })
  }, 1200)
}

function stopPolling(): void {
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = undefined
}

async function cancelRun(): Promise<void> {
  const run = runningRun.value
  if (!run) return
  busy.value = 'team.cancel'
  try {
    const result = await requestJson<{ cancelled: boolean }>('team.cancel', { runId: run.runId })
    emit('notice', result.cancelled ? '已请求取消，运行状态将收敛为已取消' : '运行已结束，无需取消')
    await refreshRuns()
  } catch (reason) {
    emit('error', reason instanceof Error ? reason.message : String(reason))
  } finally {
    busy.value = ''
  }
}

function toggleRunDetails(runId: string): void {
  expandedRunId.value = expandedRunId.value === runId ? '' : runId
}

onMounted(() => {
  void load()
  void loadOptions()
})
watch(
  () => props.workspacePath,
  () => {
    loaded.value = false
    closeEditor()
    activeRun.value = null
    void load()
  }
)
watch(
  () => props.connected,
  (connected) => {
    if (connected) void load()
  }
)
onBeforeUnmount(stopPolling)
</script>

<template>
  <div v-if="loading && !loaded" class="settings-loading">
    <LoaderCircle class="spin" :size="18" /> 正在读取智能体团体…
  </div>

  <template v-else>
    <div class="settings-section-heading">
      <div>
        <h3>智能体团体</h3>
        <p>把多个角色编成一个小组：顺序、并行、主管调度或评审制协作，结果汇总成一条普通回复</p>
      </div>
    </div>

    <div v-if="!workspacePath" class="teams-hint">
      <Users :size="16" />
      <span>智能体团体按项目工作区隔离，请先打开一个项目再配置。</span>
    </div>

    <section class="settings-group" aria-label="团体配置">
      <div class="settings-group-title">
        <strong>已配置的团体</strong>
        <small>配置改动保存后下一回合生效，无需重启；其他项目不可见</small>
        <button
          class="secondary-button teams-add"
          :disabled="busy !== '' || editing !== null || !canUse"
          @click="openCreate"
        >
          <Plus :size="14" /> 新建团体
        </button>
      </div>

      <AgentTeamEditor
        v-if="editing"
        :key="editingId || 'new'"
        :draft="editing"
        :editing-id="editingId"
        :busy="busy"
        :expert-options="expertOptions"
        :model-options="modelOptions"
        @save="saveDraft"
        @cancel="closeEditor"
      />

      <div v-if="teams.length === 0 && editing === null" class="empty-settings">
        {{ canUse ? '尚未创建智能体团体：点击「新建团体」组建第一个小组' : '打开项目后可创建智能体团体' }}
      </div>

      <div v-for="team in teams" :key="team.id" class="team-card">
        <div class="settings-list-row">
          <Users :size="17" />
          <div class="list-main">
            <div>
              <strong :title="team.name">{{ team.name }}</strong>
              <span class="inline-badge">{{
                MODE_OPTIONS.find((mode) => mode.value === team.mode)?.label ?? team.mode
              }}</span>
              <span class="inline-badge">{{ team.members.filter((member) => member.enabled).length }} 名成员</span>
              <span class="inline-badge">{{ team.maxRounds }} 轮上限</span>
              <span class="inline-badge">{{ team.timeoutSeconds }}s</span>
              <span class="inline-badge">重试 {{ team.maxRetries }}</span>
              <span v-if="team.coordinatorId" class="inline-badge">
                协调者 {{ memberName(team.members.find((member) => member.id === team.coordinatorId)) }}
              </span>
              <span v-if="!team.enabled" class="inline-badge problem-badge">已停用</span>
            </div>
            <small>{{ team.description || '暂无描述' }}</small>
            <small class="team-members-line">
              {{ team.members.map((member) => `${member.name}${member.role ? `（${member.role}）` : ''}`).join('、') }}
            </small>
          </div>
          <div class="row-controls">
            <button
              class="secondary-button"
              :disabled="busy !== '' || !team.enabled"
              title="运行一次团体任务"
              @click="openRun(team)"
            >
              <Play :size="13" /> 运行
            </button>
            <button class="icon-button compact" title="复制团体" :disabled="busy !== ''" @click="copyTeam(team)">
              <Copy :size="15" />
            </button>
            <button
              class="icon-button compact"
              title="编辑团体"
              :disabled="busy !== '' || editing !== null"
              @click="openEdit(team)"
            >
              <Pencil :size="15" />
            </button>
            <button class="icon-button compact" title="删除团体" :disabled="busy !== ''" @click="deleteTeam(team)">
              <Trash2 :size="15" />
            </button>
          </div>
        </div>
        <label class="provider-enabled-row team-enable-row">
          <span>
            <strong>启用</strong>
            <small>停用后不参与运行</small>
          </span>
          <input
            :checked="team.enabled"
            class="sr-only"
            type="checkbox"
            :disabled="busy !== '' || editing !== null"
            @change="toggleEnabled(team, Boolean(($event.target as HTMLInputElement).checked))"
          />
          <span class="toggle-switch" aria-hidden="true"><span /></span>
        </label>
      </div>
    </section>

    <AgentTeamRunPanel
      v-if="runTeamId"
      :team-name="teamOf(runTeamId)?.name ?? runTeamId"
      :team="teamOf(runTeamId)"
      :task="runTask"
      :session-id="runSessionId"
      :loading="runLoading"
      :busy="busy"
      :running="runningRun"
      :active-run="activeRunVisible"
      @update:task="runTask = $event"
      @update:session-id="runSessionId = $event"
      @start="startRun"
      @cancel="cancelRun"
      @close="runTeamId = ''"
    />

    <AgentTeamRunsList :runs="runs" :teams="teams" :expanded-id="expandedRunId" @toggle="toggleRunDetails" />
  </template>
</template>

<style scoped>
.teams-hint {
  display: flex;
  align-items: center;
  gap: 8px;
  padding: 10px 12px;
  border: 1px solid color-mix(in srgb, var(--warning, #d29922) 45%, var(--border));
  border-radius: 8px;
  background: color-mix(in srgb, var(--warning, #d29922) 10%, transparent);
  color: color-mix(in srgb, var(--warning, #d29922) 75%, var(--text));
  font-size: 13px;
  margin: 4px 0 16px;
}

.settings-group-title {
  align-items: flex-start;
}

.teams-add {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.team-card {
  border: 1px solid var(--border);
  border-radius: 10px;
  padding: 10px 12px;
  margin: 10px 0;
}

.team-enable-row {
  margin: 8px 0 0;
  padding: 0;
}

.team-members-line {
  color: var(--muted);
}

.inline-badge.problem-badge {
  background: color-mix(in srgb, var(--danger) 14%, transparent);
  color: var(--danger);
}
</style>
