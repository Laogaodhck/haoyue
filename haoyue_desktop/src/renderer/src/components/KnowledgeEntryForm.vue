<script setup lang="ts">
import { LoaderCircle } from '@lucide/vue'
import { computed, reactive, watch } from 'vue'
import { CONTENT_LIMIT } from '../knowledge-types'
import type { KnowledgeDraft } from '../use-knowledge-entries'

/**
 * 条目编辑表单：只维护自己的草稿副本，提交时整份交回页面。
 * 每次 `draft` 变引用（新增 / 编辑切换）都重置本地副本，不在子组件里改父级状态。
 */
const props = defineProps<{
  draft: KnowledgeDraft
  editingId: number | null
  notebookName?: string
  saving: boolean
}>()

const emit = defineEmits<{
  save: [draft: KnowledgeDraft]
  cancel: []
}>()

const form = reactive<KnowledgeDraft>({ ...props.draft })
const contentLength = computed(() => form.content.length)
const invalid = computed(() => !form.title.trim() || !form.content.trim() || contentLength.value > CONTENT_LIMIT)

watch(
  () => props.draft,
  (next) => {
    form.title = next.title
    form.content = next.content
    form.tags = next.tags
  }
)

function submit(): void {
  if (props.saving || invalid.value) return
  emit('save', { title: form.title, content: form.content, tags: form.tags })
}
</script>

<template>
  <form class="knowledge-form" @submit.prevent="submit">
    <strong>{{
      editingId === null ? `新增知识${notebookName ? ` → ${notebookName}` : ''}` : `编辑知识 #${editingId}`
    }}</strong>
    <input
      v-model="form.title"
      class="form-input"
      placeholder="标题（保存后同名更新，作为稳定键）"
      autocomplete="off"
    />
    <textarea
      v-model="form.content"
      class="form-input"
      rows="5"
      placeholder="知识内容：事实、决策、命令、路径、踩坑与修复方式。保持自包含，让下次对话无需上下文即可理解。"
    />
    <div class="knowledge-form-row">
      <input
        v-model="form.tags"
        class="form-input"
        placeholder="标签（可选，逗号分隔，如 build,偏好）"
        autocomplete="off"
      />
      <span class="knowledge-counter" :class="{ over: contentLength > CONTENT_LIMIT }"
        >{{ contentLength }} / {{ CONTENT_LIMIT }}</span
      >
    </div>
    <div class="knowledge-form-actions">
      <button class="secondary-button" type="button" @click="emit('cancel')">取消</button>
      <button class="secondary-button primary-action" type="submit" :disabled="saving || invalid">
        <LoaderCircle v-if="saving" class="spin" :size="14" /> 保存
      </button>
    </div>
  </form>
</template>
