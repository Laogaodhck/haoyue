<script setup lang="ts">
import { computed } from 'vue'
import { SELECTION_ACTIONS, type SelectionActionId } from '../selection-actions'

/**
 * 豆包式划词工具条：出现在选中的消息文字上方，提供解释 / 翻译 / 总结 / 润色 / 引用。
 * 只负责展示与定位，选区文本由父组件 ConversationMessage 捕获后通过 pick 事件带回。
 */
const props = defineProps<{
  anchor: { top: number; left: number } | null
}>()

const emit = defineEmits<{
  pick: [action: SelectionActionId]
  dismiss: []
}>()

const TOOLBAR_WIDTH = 268

const toolbarStyle = computed(() => {
  if (!props.anchor) return {}
  const viewportWidth = typeof window === 'undefined' ? 1280 : window.innerWidth
  const left = Math.min(
    Math.max(8, props.anchor.left - TOOLBAR_WIDTH / 2),
    Math.max(8, viewportWidth - TOOLBAR_WIDTH - 8)
  )
  const top = Math.max(8, props.anchor.top - 46)
  return { left: `${left}px`, top: `${top}px` }
})
</script>

<template>
  <div
    v-if="anchor"
    class="selection-toolbar"
    role="toolbar"
    aria-label="划词快捷操作"
    :style="toolbarStyle"
    @mousedown.prevent
    @keydown.esc.stop="emit('dismiss')"
  >
    <button
      v-for="action in SELECTION_ACTIONS"
      :key="action.id"
      type="button"
      class="selection-toolbar-btn"
      :title="action.hint"
      @click="emit('pick', action.id)"
    >
      {{ action.label }}
    </button>
  </div>
</template>

<style scoped>
.selection-toolbar {
  position: fixed;
  z-index: 1200;
  display: flex;
  align-items: center;
  gap: 2px;
  width: 268px;
  padding: 4px;
  border: 1px solid var(--border);
  border-radius: 12px;
  background: var(--surface-raised);
  box-shadow: var(--shadow);
}

.selection-toolbar-btn {
  flex: 1;
  padding: 6px 4px;
  border: 0;
  border-radius: 8px;
  background: transparent;
  color: var(--text);
  font-size: 12px;
  line-height: 1.2;
  cursor: pointer;
  white-space: nowrap;
}

.selection-toolbar-btn:hover,
.selection-toolbar-btn:focus-visible {
  background: var(--accent-soft);
  color: var(--accent);
  outline: none;
}
</style>
