<script setup lang="ts">
import { ScrollText } from '@lucide/vue'
import { onMounted, ref } from 'vue'
import { requestJson } from '../daemon-json'
import SelectMenu from './SelectMenu.vue'

/**
 * 设置 → 规则与记忆：工作区规则（AGENTS.md）注入开关与 MEMORY.md 的管理方式。
 * 内容编辑在独立的「规则与记忆」整页里，这里只放两个策略开关。
 */
const props = defineProps<{ connected: boolean }>()

const emit = defineEmits<{
  notice: [message: string]
  error: [message: string]
  openRulesMemory: []
}>()

const rulesEnabled = ref(true)
const memoryMode = ref<'auto' | 'manual'>('auto')
const action = ref('')

const MEMORY_MODE_OPTIONS = [
  { value: 'auto', label: '自动', description: 'Agent 可在会话中把长期事实沉淀到 MEMORY.md' },
  { value: 'manual', label: '手动', description: 'Agent 把记忆视为只读上下文，仅你能在编辑器中维护' }
]

function normalizeMemoryMode(value?: string): 'auto' | 'manual' {
  return value === 'manual' ? 'manual' : 'auto'
}

function fail(reason: unknown): void {
  emit('error', reason instanceof Error ? reason.message : String(reason))
}

async function load(): Promise<void> {
  if (!props.connected) return
  try {
    const config = await requestJson<{ rulesEnabled?: boolean; memoryMode?: string }>('advanced.get')
    rulesEnabled.value = config.rulesEnabled ?? true
    memoryMode.value = normalizeMemoryMode(config.memoryMode)
  } catch (reason) {
    fail(reason)
  }
}

async function save(payload: { rulesEnabled?: boolean; memoryMode?: 'auto' | 'manual' }): Promise<void> {
  const previousRules = rulesEnabled.value
  const previousMode = memoryMode.value
  if (payload.rulesEnabled !== undefined) rulesEnabled.value = payload.rulesEnabled
  if (payload.memoryMode !== undefined) memoryMode.value = payload.memoryMode
  action.value = 'rulesMemory.set'
  emit('error', '')
  try {
    const config = await requestJson<{ rulesEnabled: boolean; memoryMode: string }>('advanced.set', {
      rulesEnabled: rulesEnabled.value,
      memoryMode: memoryMode.value
    })
    rulesEnabled.value = config.rulesEnabled
    memoryMode.value = normalizeMemoryMode(config.memoryMode)
    if (!rulesEnabled.value) emit('notice', '规则注入已停用：Agent 不再读取 AGENTS.md，仅对话中的显式指令生效')
    else if (memoryMode.value === 'manual')
      emit('notice', '记忆已切换为手动管理：Agent 把 MEMORY.md 视为只读，仅你能在编辑器中维护')
    else emit('notice', '记忆已切换为自动管理：Agent 可在会话中沉淀长期事实到 MEMORY.md')
  } catch (reason) {
    rulesEnabled.value = previousRules
    memoryMode.value = previousMode
    fail(reason)
  } finally {
    action.value = ''
  }
}

function changeMemoryMode(value: string): void {
  void save({ memoryMode: value as 'auto' | 'manual' })
}

onMounted(() => {
  void load()
})
</script>

<template>
  <div class="settings-section-heading">
    <div>
      <h3>规则与记忆</h3>
      <p>管理注入每次会话的工作区规则（AGENTS.md）与长期记忆（MEMORY.md）</p>
    </div>
    <div class="row-actions">
      <button class="secondary-button" @click="emit('openRulesMemory')"><ScrollText :size="15" /> 打开编辑器</button>
    </div>
  </div>

  <section class="settings-group">
    <label class="provider-enabled-row">
      <span>
        <strong>工作区规则注入</strong>
        <small
          >启用后，Agent
          在每次会话开始时读取层级规则文件（AGENTS.md），子目录规则在涉及该目录的文件时优先；停用后仅对话中的显式指令生效，已保存的规则内容不受影响，重新开启即恢复。</small
        >
      </span>
      <input
        v-model="rulesEnabled"
        class="sr-only"
        type="checkbox"
        :disabled="action === 'rulesMemory.set'"
        @change="save({ rulesEnabled })"
      />
      <span class="toggle-switch" aria-hidden="true"><span /></span>
    </label>
  </section>

  <section class="settings-group">
    <div class="settings-row">
      <div>
        <strong>记忆管理方式</strong>
        <small
          >自动：Agent 可在会话中把长期事实沉淀到 MEMORY.md；手动：Agent
          把记忆视为只读上下文，仅你能在编辑器中维护</small
        >
      </div>
      <SelectMenu
        :model-value="memoryMode"
        class="settings-select select-compact"
        :options="MEMORY_MODE_OPTIONS"
        label="记忆管理方式"
        :disabled="action === 'rulesMemory.set'"
        @update:model-value="changeMemoryMode"
      />
    </div>
  </section>
</template>
