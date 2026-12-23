<script setup lang="ts">
import {
  Check,
  ChevronDown,
  CircleAlert,
  Copy,
  FastForward,
  History,
  Layers,
  Pencil,
  RefreshCw,
  Split,
  Square,
  ThumbsDown,
  Trash2,
  Volume2
} from '@lucide/vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { ChatMessage } from '../types'
import {
  classifyModelError,
  extractModelError,
  finishReasonLabel,
  formatMessageTime,
  stripModelErrorBlock
} from '../app-helpers'
import ImagePreviewDialog from './ImagePreviewDialog.vue'
import SelectionToolbar from './SelectionToolbar.vue'
import MarkdownMessage from './MarkdownMessage.vue'
import ConversationAttachments from './ConversationAttachments.vue'
import ConversationToolActivity from './ConversationToolActivity.vue'
import { collectMediaPaths } from '../conversation-media'
import { useSpeechPlayback } from '../use-speech-playback'
import { normalizeSelection, type SelectionActionId } from '../selection-actions'
import { buildFollowUpSuggestions } from '../follow-up-suggestions'

/**
 * 单条消息气泡：左侧元信息、正文（Markdown/纯文本）、附件、媒体产物、
 * 错误卡与底部操作栏。工具调用与附件渲染已拆到 ConversationToolActivity /
 * ConversationAttachments，这里只留气泡与操作。
 */
const props = withDefaults(
  defineProps<{
    message: ChatMessage
    imageSources?: Record<string, string>
    /** Dimmed while the conversation search does not match this message. */
    dimmed?: boolean
    /** True while this bubble belongs to the actively running turn. Gates the "..." placeholder. */
    streaming?: boolean
    /** Only true at the final bubble tail of an assistant turn. */
    showFooter?: boolean
  }>(),
  { imageSources: () => ({}), showFooter: false }
)

const emit = defineEmits<{
  openDiff: [filePath: string, diff: string]
  branch: [message: ChatMessage]
  edit: [message: ChatMessage]
  /** Re-run the turn from its original user prompt (one-click retry after a failure). */
  regenerate: [message: ChatMessage]
  /** Ask the model to continue a cut-off answer. */
  continueTurn: []
  /** Mark this answer as unsatisfactory (evolution-engine feedback signal, P4). */
  thumbsDown: [message: ChatMessage]
  /** 1.2 单条删除（会话内视图移除，5 秒撤销窗口）。 */
  delete: [message: ChatMessage]
  /** 1.2 恢复此提示的历史回答（取版本链中最近一个 assistant 版本）。 */
  restoreVersion: [message: ChatMessage]
  /** 豆包式划词快捷操作：把选中的消息文本交给 App 填入输入框。 */
  quickAction: [payload: { action: SelectionActionId; text: string }]
  /** 豆包式回答后追问建议：把建议提示词交给 App 填入输入框。 */
  followUp: [prompt: string]
}>()

// 1.2 版本链里有可恢复的历史回答时，user 气泡给出「恢复历史回答」入口。
const hasAssistantVersions = computed(() =>
  Boolean(props.message.versions?.some((version) => version.role === 'assistant'))
)
// 模型没答完时给出明确文案（截断/拒答/空回答/超步数…）。error 卡片与「已手动停止」
// 已有各自文案，这里不重复标注。
const incompleteNote = computed(() =>
  props.message.state === 'error' || props.message.interrupted
    ? undefined
    : finishReasonLabel(props.message.finishReason)
)
const systemOpen = ref(false)
const errorOpen = ref(false)
const preview = ref<{ src: string; name: string } | null>(null)
const isCopied = ref(false)
const isDisliked = ref(false)

function markDisliked(): void {
  emit('thumbsDown', props.message)
  isDisliked.value = true
}
let copyTimer: ReturnType<typeof setTimeout> | undefined
// 朗读（豆包语音同源 TTS）：合成 → 播放，再次点击停止；状态与音频元素在组合式里。
const { speaking, speakError, toggle: speakContent } = useSpeechPlayback(() => props.message.content)

// 豆包式划词工具条：只捕获本消息内、非空且不少于 2 字的选区。
const articleRef = ref<HTMLElement | null>(null)
const selectionAnchor = ref<{ top: number; left: number } | null>(null)
let selectionText = ''
let selectionRaw = ''

function hideSelection(): void {
  selectionAnchor.value = null
  selectionText = ''
  selectionRaw = ''
}

function handleSelectionEnd(): void {
  if (typeof window === 'undefined' || props.streaming) return
  const selection = window.getSelection()
  if (!selection || selection.isCollapsed || selection.rangeCount === 0) {
    hideSelection()
    return
  }
  const range = selection.getRangeAt(0)
  const host = articleRef.value
  if (!host || !host.contains(range.commonAncestorContainer)) {
    hideSelection()
    return
  }
  const raw = selection.toString()
  const normalized = normalizeSelection(raw)
  if (normalized.length < 2) {
    hideSelection()
    return
  }
  const rect = range.getBoundingClientRect()
  if (rect.width === 0 && rect.height === 0) {
    hideSelection()
    return
  }
  selectionRaw = raw
  selectionText = normalized
  selectionAnchor.value = { top: rect.top, left: rect.left + rect.width / 2 }
}

function pickSelection(action: SelectionActionId): void {
  if (!selectionText) return
  emit('quickAction', { action, text: selectionRaw })
  hideSelection()
  window.getSelection()?.removeAllRanges()
}

function onDocumentMouseDown(event: MouseEvent): void {
  if (!selectionAnchor.value) return
  const target = event.target
  if (target instanceof Element && target.closest('.selection-toolbar')) return
  hideSelection()
}

function onDocumentKeyDown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && selectionAnchor.value) hideSelection()
}

onMounted(() => {
  document.addEventListener('mousedown', onDocumentMouseDown)
  document.addEventListener('keydown', onDocumentKeyDown)
  window.addEventListener('scroll', hideSelection, true)
  window.addEventListener('resize', hideSelection)
})

onBeforeUnmount(() => {
  if (copyTimer) clearTimeout(copyTimer)
  document.removeEventListener('mousedown', onDocumentMouseDown)
  document.removeEventListener('keydown', onDocumentKeyDown)
  window.removeEventListener('scroll', hideSelection, true)
  window.removeEventListener('resize', hideSelection)
})

async function copyContent(): Promise<void> {
  if (!props.message.content) return
  try {
    await navigator.clipboard.writeText(props.message.content)
    isCopied.value = true
    if (copyTimer) clearTimeout(copyTimer)
    copyTimer = setTimeout(() => {
      isCopied.value = false
    }, 1500) // H20: unified copy feedback duration (MarkdownMessage uses the same)
  } catch (err) {
    console.error('Failed to copy to clipboard', err)
  }
}

/** System-injected messages (compaction / verification) get dedicated cards. */
const systemKind = computed<'memory' | 'verify' | null>(() => {
  const content = props.message.content
  if (content.startsWith('>>> [Context compaction]')) return 'memory'
  if (content.startsWith('The automatic verification step failed')) return 'verify'
  return null
})

/** 只在最后一条已完成的助手回答下方展示追问建议；系统卡片与错误回答不展示。 */
const followUps = computed(() =>
  props.showFooter && !props.streaming && !systemKind.value && props.message.state !== 'error' && props.message.content
    ? buildFollowUpSuggestions(props.message.content)
    : []
)

const systemMeta = computed(() => {
  switch (systemKind.value) {
    case 'memory':
      return { title: '记忆压缩', subtitle: '较早的对话已被总结，以保持上下文可容纳' }
    case 'verify':
      return { title: '构建验证', subtitle: '修改后自动运行构建未通过，已自动继续修复' }
    default:
      return { title: '', subtitle: '' }
  }
})

const systemBody = computed(() => {
  const content = props.message.content
  const marker = content.indexOf('\n')
  return marker >= 0 ? content.slice(marker + 1).trim() : ''
})

/** Structured error card (H18): icon + summary + collapsible detail + one-click retry. */
const errorMeta = computed(() => {
  const detail = props.message.errorDetail || extractModelError(props.message.content)
  return { ...classifyModelError(detail), detail }
})

/** Failed turns keep the technical block in content for persistence; hide it here. */
const displayContent = computed(() =>
  props.message.state === 'error' ? stripModelErrorBlock(props.message.content) : props.message.content
)

/**
 * 工具产出的媒体（.haoyue/outputs 下的视频/音频）在消息文本中以绝对路径呈现，
 * 这里识别路径并加载为可播放的 data URI，渲染成内联播放器（同图片附件的展示思路）。
 */
interface MediaArtifact {
  kind: 'video' | 'audio'
  path: string
  src: string
}

const mediaArtifacts = ref<MediaArtifact[]>([])

watch(
  () => props.message.content,
  async (content) => {
    mediaArtifacts.value = []
    const paths = collectMediaPaths(content)
    if (paths.length === 0) return
    const artifacts: MediaArtifact[] = []
    for (const path of paths) {
      const media = await window.haoyue.readMediaBase64(path)
      if (media) {
        artifacts.push({
          kind: /\.(?:mp3|wav|ogg|opus|m4a|flac)$/i.test(path) ? 'audio' : 'video',
          path,
          src: `data:${media.mediaType};base64,${media.data}`
        })
      }
    }
    mediaArtifacts.value = artifacts
  },
  { immediate: true }
)

function previewImage(id: string, name: string): void {
  const src = props.imageSources[id]
  if (src) preview.value = { src, name }
}
</script>
<template>
  <article
    ref="articleRef"
    :data-message-id="message.id"
    v-if="!message.content?.startsWith('>>> [output truncated]')"
    class="message"
    :class="[`message-${message.role}`, { dimmed }]"
    @mouseup="handleSelectionEnd"
    @keyup="handleSelectionEnd"
  >
    <!-- user: either a real message or a system-injected card -->
    <template v-if="message.role === 'user'">
      <div v-if="systemKind" class="system-card" :class="`system-${systemKind}`">
        <button class="system-card-header" type="button" @click="systemOpen = !systemOpen">
          <span class="system-card-icon">
            <Layers v-if="systemKind === 'memory'" :size="15" />
            <CircleAlert v-else :size="15" />
          </span>
          <div class="system-card-title">
            <strong>{{ systemMeta.title }}</strong>
            <small>{{ systemMeta.subtitle }}</small>
          </div>
          <ChevronDown :size="15" :class="{ rotated: systemOpen }" />
        </button>
        <div v-if="systemOpen" class="system-card-body">
          <pre class="system-card-text">{{ systemBody }}</pre>
        </div>
      </div>
      <div v-else class="user-message-stack">
        <div class="message-meta user">
          <span class="role-dot" aria-hidden="true" />
          <span class="role-name">你</span>
        </div>
        <ConversationAttachments
          :files="message.files"
          :images="message.images"
          :image-sources="imageSources"
          @preview="previewImage"
        />
        <div v-if="message.content" class="user-bubble">{{ message.content }}</div>
        <footer v-if="!streaming" class="user-footer" :class="{ active: isCopied }">
          <span v-if="message.createdAt" class="message-time">
            {{ formatMessageTime(message.createdAt) }}
          </span>
          <div class="user-actions">
            <button
              v-if="message.content"
              type="button"
              class="action-btn"
              :class="{ success: isCopied }"
              :title="isCopied ? '已复制' : '复制'"
              aria-label="复制"
              @click="copyContent"
            >
              <Check v-if="isCopied" :size="13" class="action-icon success-icon" />
              <Copy v-else :size="13" class="action-icon" />
            </button>
            <button
              type="button"
              class="action-btn"
              title="编辑此消息"
              aria-label="编辑此消息"
              @click="emit('edit', message)"
            >
              <Pencil :size="13" class="action-icon" />
            </button>
            <button
              v-if="hasAssistantVersions"
              type="button"
              class="action-btn"
              title="恢复此提示的历史回答（regenerate/编辑前的版本，仅本会话可见）"
              aria-label="恢复历史回答"
              @click="emit('restoreVersion', message)"
            >
              <History :size="13" class="action-icon" />
            </button>
          </div>
        </footer>
      </div>
    </template>

    <div v-else class="assistant-message">
      <div class="message-meta agent">
        <span class="role-dot" aria-hidden="true" />
        <span class="role-name">Haoyue</span>
        <span v-if="message.modelRef" class="role-model" :title="message.modelRef">{{ message.modelRef }}</span>
      </div>
      <ConversationAttachments
        :viewed-images="message.viewedImages"
        :image-sources="imageSources"
        @preview="previewImage"
      />
      <ConversationToolActivity
        :thinking="message.thinking"
        :streaming="streaming"
        :state="message.state"
        :tools="message.tools"
        @open-diff="(path, diff) => emit('openDiff', path, diff)"
      />

      <MarkdownMessage
        v-if="displayContent"
        :content="displayContent"
        :streaming="streaming && message.state === 'streaming'"
      />
      <div v-if="mediaArtifacts.length" class="message-media">
        <video
          v-for="media in mediaArtifacts.filter((media) => media.kind === 'video')"
          :key="media.path"
          :src="media.src"
          controls
          preload="metadata"
          class="message-media-video"
        />
        <audio
          v-for="media in mediaArtifacts.filter((media) => media.kind === 'audio')"
          :key="media.path"
          :src="media.src"
          controls
          class="message-media-audio"
        />
      </div>
      <div v-if="message.state === 'error' && !streaming" class="error-card" role="alert">
        <div class="error-card-header">
          <span class="error-card-icon">
            <CircleAlert :size="15" />
          </span>
          <div class="error-card-text">
            <strong>{{ errorMeta.title }}</strong>
            <small>{{ errorMeta.suggestion }}</small>
          </div>
          <button
            class="error-retry"
            type="button"
            title="用原始提问重新执行这一轮"
            @click="emit('regenerate', message)"
          >
            <RefreshCw :size="13" />
            <span>重试</span>
          </button>
        </div>
        <button
          v-if="errorMeta.detail"
          class="error-detail-toggle"
          type="button"
          :aria-expanded="errorOpen"
          @click="errorOpen = !errorOpen"
        >
          <span>{{ errorOpen ? '收起技术详情' : '查看技术详情' }}</span>
          <ChevronDown :size="13" class="chevron" :class="{ rotated: errorOpen }" />
        </button>
        <pre v-if="errorOpen && errorMeta.detail" class="error-detail">{{ errorMeta.detail }}</pre>
      </div>
      <div v-if="message.interrupted" class="interrupted-note" role="status">
        <CircleAlert :size="13" />
        <span>已手动停止，回复可能不完整</span>
      </div>
      <ul v-if="message.warnings?.length" class="warning-notes" aria-label="运行时告警">
        <li v-for="(warning, index) in message.warnings" :key="index" class="warning-note">
          <CircleAlert :size="13" />
          <span>{{ warning }}</span>
        </li>
      </ul>
      <div v-if="incompleteNote" class="interrupted-note incomplete-note" role="status">
        <CircleAlert :size="13" />
        <span>{{ incompleteNote }}</span>
      </div>
      <div
        v-if="streaming && (message.state === 'thinking' || message.state === 'streaming')"
        class="response-placeholder"
        aria-label="AI 正在思考"
      >
        <span /><span /><span />
      </div>

      <!-- 流式回复对辅助技术可见（P1-2.3）：aria-live 让读屏用户能听到增量输出。 -->
      <div
        v-if="streaming && (message.state === 'thinking' || message.state === 'streaming')"
        class="sr-only"
        role="status"
        aria-live="polite"
      >
        AI 正在回复：{{ displayContent.slice(-200) }}
      </div>

      <footer
        v-if="showFooter && !streaming && message.content"
        class="assistant-footer"
        :class="{ active: isCopied, always: showFooter }"
      >
        <div class="assistant-actions">
          <button
            v-if="!systemKind"
            type="button"
            class="action-btn"
            :class="{ active: speaking }"
            :title="speaking ? '停止朗读' : speakError || '朗读此回答（需在设置中配置语音服务）'"
            aria-label="朗读回答"
            @click="speakContent"
          >
            <Square v-if="speaking" :size="11" fill="currentColor" />
            <Volume2 v-else :size="13" class="action-icon" />
          </button>
          <button
            type="button"
            class="action-btn"
            :class="{ success: isCopied }"
            :title="isCopied ? '已复制' : '复制回答'"
            aria-label="复制回答"
            @click="copyContent"
          >
            <Check v-if="isCopied" :size="13" class="action-icon success-icon" />
            <Copy v-else :size="13" class="action-icon" />
          </button>
          <button
            type="button"
            class="action-btn"
            :class="{ success: isDisliked }"
            :disabled="isDisliked"
            :title="isDisliked ? '已记录反馈，将进入进化引擎反思' : '回答不满意？标记反馈给进化引擎'"
            aria-label="标记不满意"
            @click="markDisliked"
          >
            <ThumbsDown :size="13" class="action-icon" />
          </button>
          <button
            type="button"
            class="action-btn"
            title="重新生成此回答"
            aria-label="重新生成此回答"
            @click="emit('regenerate', message)"
          >
            <RefreshCw :size="13" class="action-icon" />
          </button>
          <button
            type="button"
            class="action-btn"
            title="回答被截断时继续生成"
            aria-label="继续生成"
            @click="emit('continueTurn')"
          >
            <FastForward :size="13" class="action-icon" />
          </button>
          <button
            type="button"
            class="action-btn"
            title="在此分叉新任务"
            aria-label="在此分叉新任务"
            @click="emit('branch', message)"
          >
            <Split :size="13" class="action-icon" />
          </button>
          <button
            type="button"
            class="action-btn"
            title="从会话视图移除此回答（5 秒内可撤销，仅影响当前会话）"
            aria-label="删除此回答"
            @click="emit('delete', message)"
          >
            <Trash2 :size="13" class="action-icon" />
          </button>
        </div>
        <span v-if="message.createdAt" class="message-time">
          {{ formatMessageTime(message.createdAt) }}
        </span>
      </footer>
      <div v-if="followUps.length" class="follow-up-row" role="group" aria-label="追问建议">
        <span class="follow-up-label">接着问：</span>
        <button
          v-for="item in followUps"
          :key="item.id"
          type="button"
          class="follow-up-chip"
          :title="item.prompt"
          @click="emit('followUp', item.prompt)"
        >
          {{ item.label }}
        </button>
      </div>
    </div>
  </article>

  <SelectionToolbar v-if="!streaming" :anchor="selectionAnchor" @pick="pickSelection" @dismiss="hideSelection" />
  <ImagePreviewDialog :src="preview?.src" :name="preview?.name" @close="preview = null" />
</template>

<style scoped src="./conversation-message.css"></style>
