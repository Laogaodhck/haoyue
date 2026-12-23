<script setup lang="ts">
import { Braces, Check, ChevronDown, CircleAlert, LoaderCircle, Wrench } from '@lucide/vue'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { ChatMessage, ToolActivity } from '../types'
import { diffStats, formatDuration, splitTools, toolSummary } from '../conversation-tools'
import { thinkingPreview, thinkingProgressLabel } from '../thinking-progress'

/**
 * 助手气泡里的「活动区」：思考折叠、工具调用行（可展开入参/结果/耗时）、
 * 以及文件编辑汇总卡（点一行打开 Diff）。
 *
 * 旧版这些全塞在 ConversationMessage 里，气泡本体与工具明细互相干扰；
 * 这里只负责工具展示，Diff 打开仍由消息组件上抛给 App。
 */
const props = withDefaults(
  defineProps<{
    thinking?: string
    streaming?: boolean
    state?: ChatMessage['state']
    tools?: ToolActivity[]
  }>(),
  { tools: () => [] }
)

const emit = defineEmits<{
  openDiff: [filePath: string, diff: string]
}>()

const thinkingOpen = ref(false)
const thinkingContentRef = ref<HTMLElement | null>(null)
const thinkingElapsedMs = ref(0)
const openToolIds = ref<string[]>([])
let thinkingTimer: ReturnType<typeof setInterval> | null = null
let thinkingStartedAt = 0

function isThinkingNow(): boolean {
  return Boolean(props.streaming && props.state === 'thinking')
}

function stopThinkingTimer(): void {
  if (thinkingTimer) clearInterval(thinkingTimer)
  thinkingTimer = null
}

watch(
  () => [props.streaming, props.state] as const,
  ([streaming, state]) => {
    if (streaming && state === 'thinking') {
      thinkingStartedAt = Date.now()
      thinkingElapsedMs.value = 0
      stopThinkingTimer()
      thinkingTimer = setInterval(() => {
        thinkingElapsedMs.value = Date.now() - thinkingStartedAt
      }, 500)
    } else {
      stopThinkingTimer()
    }
  },
  { immediate: true }
)

watch(
  () => props.thinking,
  () => {
    if (!isThinkingNow() || !thinkingOpen.value) return
    void nextTick(() => {
      if (thinkingContentRef.value) thinkingContentRef.value.scrollTop = thinkingContentRef.value.scrollHeight
    })
  }
)

onBeforeUnmount(stopThinkingTimer)

const split = computed(() => splitTools(props.tools))
const regularTools = computed(() => split.value.regular)
const editedTools = computed(() => split.value.edited)

const editStats = computed(() =>
  editedTools.value.reduce(
    (stats, tool) => {
      const current = diffStats(tool.diff)
      stats.added += current.added
      stats.removed += current.removed
      return stats
    },
    { added: 0, removed: 0 }
  )
)

const thinkingLabel = computed(() =>
  thinkingProgressLabel(props.thinking, Boolean(props.streaming), props.state, thinkingElapsedMs.value)
)
const thinkingSnippet = computed(() => (isThinkingNow() && !thinkingOpen.value ? thinkingPreview(props.thinking) : ''))

function isToolOpen(id: string): boolean {
  return openToolIds.value.includes(id)
}

function toggleTool(tool: ToolActivity): void {
  if (!tool.detail && !tool.args) return
  openToolIds.value = isToolOpen(tool.id)
    ? openToolIds.value.filter((id) => id !== tool.id)
    : [...openToolIds.value, tool.id]
}
</script>

<template>
  <div v-if="thinking || regularTools.length || editedTools.length" class="assistant-activity">
    <button
      v-if="thinking"
      class="thinking-toggle"
      :class="{ active: streaming && state === 'thinking' }"
      @click="thinkingOpen = !thinkingOpen"
    >
      <LoaderCircle v-if="streaming && state === 'thinking'" :size="15" class="spin" />
      <Check v-else :size="15" />
      <span class="thinking-label">{{ thinkingLabel }}</span>
      <small v-if="thinkingSnippet" class="thinking-preview">{{ thinkingSnippet }}</small>
      <ChevronDown :size="14" :class="{ rotated: thinkingOpen }" />
    </button>
    <div v-if="thinkingOpen && thinking" ref="thinkingContentRef" class="thinking-content">{{ thinking }}</div>

    <div v-if="regularTools.length" class="tool-list">
      <div v-for="tool in regularTools" :key="tool.id" class="tool-item">
        <button
          type="button"
          class="tool-row"
          :disabled="!tool.detail && !tool.args"
          :aria-expanded="isToolOpen(tool.id)"
          :title="toolSummary(tool) || tool.name"
          @click="toggleTool(tool)"
        >
          <LoaderCircle v-if="tool.state === 'running'" :size="14" class="spin" />
          <CircleAlert v-else-if="tool.state === 'error'" :size="14" class="tool-error" />
          <Wrench v-else :size="14" class="tool-done" />
          <span>{{ tool.name }}</span>
          <small v-if="toolSummary(tool) && !isToolOpen(tool.id)">{{ toolSummary(tool) }}</small>
          <small v-if="tool.durationMs" class="tool-duration">{{ formatDuration(tool.durationMs) }}</small>
          <ChevronDown
            v-if="tool.detail || tool.args"
            :size="13"
            class="tool-chevron"
            :class="{ rotated: isToolOpen(tool.id) }"
          />
        </button>
        <dl v-if="isToolOpen(tool.id)" class="tool-detail">
          <template v-if="tool.args">
            <dt>入参</dt>
            <dd>{{ tool.args }}</dd>
          </template>
          <template v-if="tool.detail">
            <dt>{{ tool.state === 'error' ? '错误' : '结果' }}</dt>
            <dd>{{ tool.detail }}</dd>
          </template>
          <template v-if="tool.durationMs">
            <dt>耗时</dt>
            <dd>{{ formatDuration(tool.durationMs) }}</dd>
          </template>
        </dl>
      </div>
    </div>

    <section v-if="editedTools.length" class="change-card" aria-label="代码修改">
      <header class="change-card-header">
        <Braces :size="14" />
        <strong>已编辑 {{ editedTools.length }} 个文件</strong>
        <span class="change-file-stats">
          <b class="change-added">+{{ editStats.added }}</b>
          <b class="change-removed">-{{ editStats.removed }}</b>
        </span>
        <span class="change-card-state">已完成</span>
      </header>
      <button
        v-for="tool in editedTools"
        :key="tool.id"
        type="button"
        class="change-file-row"
        :title="`查看 ${tool.filePath} 的 Diff`"
        @click="emit('openDiff', tool.filePath!, tool.diff!)"
      >
        <span class="change-file-path">{{ tool.filePath }}</span>
        <span class="change-file-stats">
          <b class="change-added">+{{ diffStats(tool.diff).added }}</b>
          <b class="change-removed">-{{ diffStats(tool.diff).removed }}</b>
        </span>
      </button>
    </section>
  </div>
</template>
