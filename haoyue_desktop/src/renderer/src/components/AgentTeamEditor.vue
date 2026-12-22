<script setup lang="ts">
import { LoaderCircle, Plus, Trash2, X } from '@lucide/vue'
import { computed, reactive } from 'vue'
import {
  FAILURE_OPTIONS,
  MODE_OPTIONS,
  TOOL_OPTIONS,
  blankMember,
  type DraftMember,
  type TeamDraft
} from '../agent-teams-model'
import type { TeamDefinition } from '../types'
import SelectMenu from './SelectMenu.vue'

/// 团体编辑器：基本信息、协调者与成员卡片。成员增删与工具勾选都在组件内部完成，
/// 保存/取消交给父面板（校验与提交载荷在 agent-teams-model 里）。

const props = defineProps<{
  draft: TeamDraft
  editingId: string
  busy: string
  expertOptions: Array<{ value: string; label: string; description?: string }>
  modelOptions: Array<{ value: string; label: string; description?: string }>
}>()

const emit = defineEmits<{
  save: [draft: TeamDraft]
  cancel: []
}>()

// 编辑的是一份本地副本：v-model 只改副本，保存时整份交给父面板，避免直接改 prop。
// 草稿是纯数据，用 JSON 往返复制（structuredClone 不接受 Vue 的响应式代理）。
const draft = reactive<TeamDraft>(JSON.parse(JSON.stringify(props.draft)) as TeamDraft)

const coordinatorOptions = computed(() => [
  { value: '', label: '未指定', description: '主管调度 / 评审制必须指定协调者' },
  ...draft.members
    .filter((member) => member.enabled && member.name.trim())
    .map((member) => ({
      value: member.id,
      label: member.name.trim(),
      description: member.role || undefined
    }))
])

function addMember(): void {
  draft.members.push(blankMember())
}

function removeMember(index: number): void {
  const [removed] = draft.members.splice(index, 1)
  // 删掉的正好是协调者时清空，避免保存时引用一个不存在的成员。
  if (removed && draft.coordinatorId === removed.id) draft.coordinatorId = ''
}

function toggleTool(member: DraftMember, tool: string): void {
  member.tools = member.tools.includes(tool) ? member.tools.filter((item) => item !== tool) : [...member.tools, tool]
}
</script>

<template>
  <div class="team-editor">
    <div class="team-editor-title">
      <strong>{{ editingId ? '编辑团体' : '新建团体' }}</strong>
      <button class="icon-button compact" title="取消编辑" :disabled="busy !== ''" @click="emit('cancel')">
        <X :size="15" />
      </button>
    </div>

    <div class="team-form-grid">
      <label class="field-label team-span">
        名称
        <input v-model="draft.name" class="text-input" placeholder="例如：发布检查小队" :disabled="busy !== ''" />
      </label>
      <label class="field-label team-span">
        描述
        <input v-model="draft.description" class="text-input" placeholder="这个团体负责什么" :disabled="busy !== ''" />
      </label>
      <label class="field-label">
        协作模式
        <SelectMenu
          :model-value="draft.mode"
          class="settings-select select-compact"
          :options="MODE_OPTIONS"
          label="协作模式"
          :disabled="busy !== ''"
          @update:model-value="draft.mode = $event as TeamDefinition['mode']"
        />
      </label>
      <label class="field-label">
        协调者
        <SelectMenu
          :model-value="draft.coordinatorId"
          class="settings-select select-compact"
          :options="coordinatorOptions"
          label="协调者"
          :disabled="busy !== ''"
          @update:model-value="draft.coordinatorId = $event as string"
        />
      </label>
      <label class="field-label">
        轮次上限
        <input
          v-model.number="draft.maxRounds"
          class="text-input"
          type="number"
          min="1"
          max="10"
          :disabled="busy !== ''"
        />
      </label>
      <label class="field-label">
        整体超时（秒）
        <input
          v-model.number="draft.timeoutSeconds"
          class="text-input"
          type="number"
          min="30"
          max="1800"
          :disabled="busy !== ''"
        />
      </label>
      <label class="field-label">
        单成员重试
        <input
          v-model.number="draft.maxRetries"
          class="text-input"
          type="number"
          min="0"
          max="3"
          :disabled="busy !== ''"
        />
      </label>
      <label class="field-label">
        失败策略
        <SelectMenu
          :model-value="draft.failureStrategy"
          class="settings-select select-compact"
          :options="FAILURE_OPTIONS"
          label="失败策略"
          :disabled="busy !== ''"
          @update:model-value="draft.failureStrategy = $event as TeamDefinition['failureStrategy']"
        />
      </label>
    </div>

    <div class="team-members-head">
      <strong>成员</strong>
      <small>角色定位、职责、模型与工具权限范围；协调者需从启用成员中选择</small>
      <button class="secondary-button" :disabled="busy !== ''" @click="addMember"><Plus :size="13" /> 添加成员</button>
    </div>

    <div v-for="(member, index) in draft.members" :key="member.id" class="team-member-card">
      <div class="team-member-head">
        <span class="inline-badge">{{ index + 1 }}</span>
        <input v-model="member.name" class="text-input member-name" placeholder="成员名称" :disabled="busy !== ''" />
        <button class="icon-button compact" title="移除成员" :disabled="busy !== ''" @click="removeMember(index)">
          <Trash2 :size="14" />
        </button>
      </div>
      <div class="team-form-grid">
        <label class="field-label">
          角色定位
          <input
            v-model="member.role"
            class="text-input"
            placeholder="架构师 / 实现者 / 审核者"
            :disabled="busy !== ''"
          />
        </label>
        <label class="field-label">
          可用模型
          <SelectMenu
            :model-value="member.model"
            class="settings-select select-compact"
            :options="modelOptions"
            label="可用模型"
            :disabled="busy !== ''"
            :menu-min-width="300"
            @update:model-value="member.model = $event as string"
          />
        </label>
        <label class="field-label team-span">
          职责说明
          <input
            v-model="member.responsibility"
            class="text-input"
            placeholder="这个成员负责什么，会拼进提示词"
            :disabled="busy !== ''"
          />
        </label>
        <label class="field-label team-span">
          关联专家
          <SelectMenu
            :model-value="member.expertId"
            class="settings-select select-compact"
            :options="expertOptions"
            label="关联专家"
            :disabled="busy !== ''"
            :menu-min-width="300"
            @update:model-value="member.expertId = $event as string"
          />
        </label>
      </div>
      <div class="team-tools">
        <span class="team-tools-label">工具权限</span>
        <button
          v-for="tool in TOOL_OPTIONS"
          :key="tool.name"
          type="button"
          class="tool-chip"
          :class="{ active: member.tools.includes(tool.name) }"
          :disabled="busy !== ''"
          @click="toggleTool(member, tool.name)"
        >
          {{ tool.label }}
        </button>
      </div>
      <label class="provider-enabled-row team-member-enabled">
        <span>
          <strong>参与运行</strong>
          <small>关闭后该成员不参与编排</small>
        </span>
        <input
          :checked="member.enabled"
          class="sr-only"
          type="checkbox"
          :disabled="busy !== ''"
          @change="member.enabled = Boolean(($event.target as HTMLInputElement).checked)"
        />
        <span class="toggle-switch" aria-hidden="true"><span /></span>
      </label>
    </div>

    <div class="team-editor-actions">
      <label class="provider-enabled-row team-member-enabled">
        <span>
          <strong>启用团体</strong>
          <small>停用后不参与运行</small>
        </span>
        <input
          :checked="draft.enabled"
          class="sr-only"
          type="checkbox"
          :disabled="busy !== ''"
          @change="draft.enabled = Boolean(($event.target as HTMLInputElement).checked)"
        />
        <span class="toggle-switch" aria-hidden="true"><span /></span>
      </label>
      <div class="row-controls">
        <button class="secondary-button" :disabled="busy !== ''" @click="emit('cancel')">取消</button>
        <button class="secondary-button primary-action" :disabled="busy !== ''" @click="emit('save', draft)">
          <LoaderCircle v-if="busy === 'team.save'" class="spin" :size="14" />
          {{ editingId ? '保存更改' : '创建' }}
        </button>
      </div>
    </div>
  </div>
</template>

<style scoped>
.team-editor {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 12px 14px;
  margin: 10px 0 14px;
  background: var(--accent-soft);
}

.team-editor-title {
  display: flex;
  align-items: center;
  justify-content: space-between;
  margin-bottom: 10px;
}

.team-form-grid {
  display: grid;
  grid-template-columns: 1fr 1fr;
  gap: 10px 12px;
}

.team-span {
  grid-column: 1 / -1;
}

.team-members-head {
  display: flex;
  align-items: center;
  gap: 10px;
  margin: 16px 0 8px;
}

.team-members-head small {
  color: var(--muted);
}

.team-members-head .secondary-button {
  margin-left: auto;
  display: inline-flex;
  align-items: center;
  gap: 4px;
}

.team-member-card {
  border: 1px solid var(--border);
  border-radius: 8px;
  padding: 10px 12px;
  margin: 8px 0;
}

.team-member-head {
  display: flex;
  align-items: center;
  gap: 8px;
  margin-bottom: 8px;
}

.member-name {
  flex: 1;
}

.team-tools {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  margin-top: 8px;
}

.team-tools-label {
  font-size: 12px;
  color: var(--muted);
  margin-right: 2px;
}

.tool-chip {
  border: 1px solid var(--border);
  border-radius: 999px;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  padding: 2px 10px;
  cursor: pointer;
}

.tool-chip.active {
  border-color: var(--accent);
  background: color-mix(in srgb, var(--accent) 14%, transparent);
  color: var(--accent);
}

.team-member-enabled {
  margin: 8px 0 0;
  padding: 0;
}

.team-editor-actions {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  margin-top: 14px;
}

@media (max-width: 720px) {
  .team-form-grid {
    grid-template-columns: 1fr;
  }
  .team-editor-actions {
    flex-direction: column;
    align-items: stretch;
  }
}
</style>
