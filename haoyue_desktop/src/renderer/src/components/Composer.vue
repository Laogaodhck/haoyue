<script setup lang="ts">
import { ArrowUp, Globe, GlobeOff, LoaderCircle, Mic, Paperclip, Sparkles, Square, X } from '@lucide/vue'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import type { FileAttachment, ImageAttachment, ReasoningLevel } from '../types'
import { confirmAction } from '../confirmation'
import { fileBadgeText, fileExtClass, readSendKeyPreference } from '../app-helpers'
import { looksLikeUnknownCommand, parseSlashCommand, SLASH_COMMANDS } from '../composer-slash'
import { useComposerAttachments } from '../use-composer-attachments'
import { useComposerCompletion } from '../use-composer-completion'
import { useComposerRecording } from '../use-composer-recording'
import ImagePreviewDialog from './ImagePreviewDialog.vue'
import ReasoningDepthMenu from './ReasoningDepthMenu.vue'
import SelectMenu from './SelectMenu.vue'

const props = defineProps<{
  busy: boolean
  disabled?: boolean
  taskId?: string
  model: string
  models: string[]
  mode: string
  reasoningLevel: ReasoningLevel
  supportsImages: boolean
  networkEnabled?: boolean
  /**
   * 运行时全局网络闸门（`Agent.NetworkEnabled`）。真正生效的能力是「本任务 && 全局」，
   * 只给任务级开关不传全局值时，全局关闭会让界面显示"已联网"而工具实际被剥离。
   */
  globalNetworkEnabled?: boolean
  optimizePrompt?: (text: string) => Promise<string>
  suggestFiles?: (query: string) => Promise<string[]>
}>()

const emit = defineEmits<{
  send: [message: string, images: ImageAttachment[], files?: FileAttachment[]]
  stop: []
  changeModel: [model: string]
  changeMode: [mode: string]
  changeReasoningLevel: [level: ReasoningLevel]
  changeNetwork: [enabled: boolean]
  /** 1.5 slash 命令：id 见 composer-slash.ts 的 SLASH_COMMANDS。 */
  slashCommand: [id: string, arg: string]
}>()

const value = ref('')
const imageNotice = ref('')
const optimizing = ref(false)
const previewImage = ref<ImageAttachment | null>(null)
const textarea = ref<HTMLTextAreaElement | null>(null)

const modeOptions = [
  { value: 'edit', label: '编辑', description: '可读取并修改文件' },
  { value: 'plan', label: '计划', description: '先分析并制定计划' },
  { value: 'readonly', label: '只读', description: '仅分析，不修改文件' },
  { value: 'auto', label: '自动', description: '根据任务自动选择' }
]

const {
  images,
  files: attachedFiles,
  isDragOver,
  selectingFiles,
  imageUrl,
  removeImage,
  removeFile: removeAttachedFile,
  clear: clearAttachments,
  selectFiles,
  handlePaste,
  handleDragEnter,
  handleDragOver,
  handleDragLeave,
  handleDrop,
  onSupportsImagesChanged
} = useComposerAttachments({
  supportsImages: () => props.supportsImages,
  disabled: () => props.disabled === true,
  notice: imageNotice
})

const {
  mention,
  mentionFiles,
  mentionIndex,
  mentionLoading,
  mentionMenu,
  slash,
  slashCommands,
  slashIndex,
  slashMenu,
  closeMention,
  closeSlash,
  refreshPanels,
  moveMention,
  moveSlash,
  pickMention,
  pickSlash,
  dispose: disposeCompletion
} = useComposerCompletion({
  textarea,
  value,
  disabled: () => props.disabled === true,
  suggestFiles: () => props.suggestFiles,
  onInserted: resize
})

const {
  recording,
  recordingBusy,
  recordingSeconds,
  toggle: toggleRecording,
  dispose: disposeRecording
} = useComposerRecording({
  value,
  notice: imageNotice,
  disabled: () => props.disabled === true,
  busy: () => props.busy,
  onTranscribed: resize
})

/** 触发器只显示模型名：去掉 provider 前缀、.gguf 与末尾的量化档位，完整 id 留给菜单与悬浮提示。 */
const QUANT_TOKEN = /^(?:q\d.*|iq\d.*|f\d+|bf\d+|fp\d+|int\d+|awq|gptq|gguf)$/i

function compactModelLabel(id: string): string {
  const parts = (id.split('/').pop() ?? id).replace(/\.gguf$/i, '').split('-')
  let end = parts.length
  while (end > 1 && QUANT_TOKEN.test(parts[end - 1] ?? '')) end -= 1
  return parts.slice(0, end).join('-')
}

const modelOptions = computed(() =>
  props.models.length > 0
    ? props.models.map((item) => ({ value: item, label: item, triggerLabel: compactModelLabel(item) }))
    : [{ value: '', label: '未配置模型', triggerLabel: '未配置模型' }]
)

/** 全局网络被关时，任务级开关点亮也没有实际能力，图标必须显式置灰。 */
const networkBlockedByGlobal = computed(
  () => props.globalNetworkEnabled === false && props.networkEnabled !== undefined
)
const networkOn = computed(() => props.networkEnabled === true && !networkBlockedByGlobal.value)
const networkTitle = computed(() => {
  if (networkBlockedByGlobal.value) {
    return props.networkEnabled
      ? '全局网络访问已关闭，本任务联网不会生效。请到「设置 → 智能体 → 网页搜索」开启'
      : '全局网络访问已关闭，请先在「设置 → 智能体 → 网页搜索」开启'
  }
  return props.networkEnabled ? '本任务联网已开启，点击关闭' : '本任务联网已关闭，点击开启'
})

/** 候选行的次级文案：只留目录部分，文件名已经单独展示了。 */
function mentionDir(path: string): string {
  const slash = path.lastIndexOf('/')
  return slash < 0 ? '' : path.slice(0, slash)
}

function resize(): void {
  if (!textarea.value) return
  textarea.value.style.height = '0'
  textarea.value.style.height = `${Math.min(176, Math.max(30, textarea.value.scrollHeight))}px`
}

async function optimizeCurrentPrompt(): Promise<void> {
  const text = value.value.trim()
  if (props.disabled || props.busy || optimizing.value || !text || !props.optimizePrompt) return
  if (!props.model) {
    imageNotice.value = '尚未配置模型，请先在设置中新建 Provider 和模型。'
    return
  }
  optimizing.value = true
  imageNotice.value = '正在使用当前模型优化提示词…'
  try {
    const optimized = (await props.optimizePrompt(text)).trim()
    if (!optimized) {
      imageNotice.value = '模型没有返回优化结果，请重试。'
      return
    }

    const confirmed = await confirmAction({
      title: '确认替换提示词',
      message: `优化后的提示词：\n\n${optimized}\n\n是否替换当前输入框内容？`,
      confirmLabel: '替换'
    })
    if (!confirmed) {
      imageNotice.value = '已取消替换，输入框内容未改变。'
      return
    }

    value.value = optimized
    imageNotice.value = '提示词已优化。'
    void nextTick(() => {
      resize()
      focus()
    })
  } catch (reason) {
    imageNotice.value = reason instanceof Error ? reason.message : '优化提示词失败，请重试。'
  } finally {
    optimizing.value = false
  }
}

function submit(): void {
  const message = value.value.trim()
  if ((!message && images.value.length === 0 && attachedFiles.value.length === 0) || props.disabled) return

  // 1.5 slash 命令：整条是命令时执行而不是发消息——「误发送可归零」。
  const parsed = parseSlashCommand(message)
  if (parsed) {
    emit('slashCommand', parsed.command.id, parsed.arg)
    value.value = ''
    closeSlash()
    imageNotice.value = ''
    void nextTick(resize)
    return
  }
  if (looksLikeUnknownCommand(message)) {
    imageNotice.value = `未知命令。可用命令：${SLASH_COMMANDS.map((command) => command.label).join(' ')}`
    return
  }

  if (images.value.length > 0 && !props.supportsImages) {
    imageNotice.value = '当前模型不支持图片理解，请切换支持视觉的模型。'
    return
  }
  const outgoingImages = images.value.map((image) => ({
    id: image.id,
    name: image.name,
    mediaType: image.mediaType,
    data: image.data,
    sizeBytes: image.sizeBytes,
    path: image.path
  }))
  const outgoingFiles = attachedFiles.value.map((file) => ({ ...file }))
  emit('send', message, outgoingImages, outgoingFiles)
  value.value = ''
  closeMention()
  clearAttachments()
  imageNotice.value = ''
  void nextTick(resize)
}

function handleKeydown(event: KeyboardEvent): void {
  if (slash.value && slashCommands.value.length > 0) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveSlash(1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveSlash(-1)
      return
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.isComposing) {
      event.preventDefault()
      pickSlash()
      return
    }
  }
  if (mention.value && mentionFiles.value.length > 0) {
    if (event.key === 'ArrowDown') {
      event.preventDefault()
      moveMention(1)
      return
    }
    if (event.key === 'ArrowUp') {
      event.preventDefault()
      moveMention(-1)
      return
    }
    if ((event.key === 'Enter' || event.key === 'Tab') && !event.isComposing) {
      event.preventDefault()
      pickMention()
      return
    }
  }
  if (event.key === 'Escape') {
    if (slash.value) {
      event.preventDefault()
      closeSlash()
      return
    }
    if (!mention.value) return
    // 引用面板打开时 Esc 只用于关面板：不拦下这次按键，App.vue 会把它当成「停止回合」。
    event.preventDefault()
    event.stopPropagation()
    closeMention()
    return
  }
  if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return
  // 1.5 发送键偏好直读（设置改完立即生效）：ctrl-enter 模式下裸 Enter 换行。
  if (readSendKeyPreference() === 'ctrl-enter' && !(event.ctrlKey || event.metaKey)) return
  event.preventDefault()
  submit()
}

function focus(): void {
  textarea.value?.focus()
}

function setValue(nextValue: string): void {
  value.value = nextValue
  closeMention()
  void nextTick(() => {
    resize()
    focus()
  })
}

function getValue(): string {
  return value.value
}

/** Full composer snapshot (text + attachments) for per-task draft persistence (H5). */
function getState(): { value: string; images: ImageAttachment[]; files: FileAttachment[] } {
  return { value: value.value, images: [...images.value], files: [...attachedFiles.value] }
}

function populate(nextValue: string, nextImages?: ImageAttachment[], nextFiles?: FileAttachment[]): void {
  value.value = nextValue
  closeMention()
  images.value = nextImages ? [...nextImages] : []
  attachedFiles.value = nextFiles ? [...nextFiles] : []
  void nextTick(() => {
    resize()
    focus()
  })
}

defineExpose({ focus, setValue, getValue, getState, populate })
watch(value, resize)
onBeforeUnmount(() => {
  disposeCompletion()
  disposeRecording()
})
watch(
  () => props.taskId,
  () => {
    closeMention()
    clearAttachments()
    imageNotice.value = ''
    previewImage.value = null
  }
)
watch(
  () => props.supportsImages,
  (supported) => {
    void onSupportsImagesChanged(supported)
  }
)

function closeComposerPanels(): void {
  closeMention()
  closeSlash()
}
</script>

<template>
  <div
    class="composer-shell"
    :class="{ 'drag-over': isDragOver }"
    @dragenter="handleDragEnter"
    @dragover="handleDragOver"
    @dragleave="handleDragLeave"
    @drop="handleDrop"
  >
    <!--  <p v-if="dropNotice" class="composer-image-notice">{{ dropNotice }}</p>-->
    <div v-if="attachedFiles.length" class="composer-files-strip" aria-label="待发送文件附件">
      <div v-for="file in attachedFiles" :key="file.id" class="composer-file-chip" :title="file.path">
        <span class="file-ext-badge" :class="fileExtClass(file.extension)">
          {{ fileBadgeText(file.extension) }}
        </span>
        <span class="file-chip-name">{{ file.name }}</span>
        <button
          type="button"
          class="file-chip-remove"
          :title="`移除 ${file.name}`"
          @click="removeAttachedFile(file.id)"
        >
          <X :size="12" />
        </button>
      </div>
    </div>
    <div v-if="images.length" class="composer-image-strip" aria-label="待发送图片">
      <div v-for="image in images" :key="image.id" class="composer-image-card">
        <button
          type="button"
          class="composer-image-preview"
          :title="`预览 ${image.name}`"
          @click="previewImage = image"
        >
          <img :src="imageUrl(image)" :alt="image.name" />
        </button>
        <button
          type="button"
          class="composer-image-remove"
          :title="`移除 ${image.name}`"
          @click="removeImage(image.id)"
        >
          <X :size="12" />
        </button>
      </div>
    </div>
    <p v-if="imageNotice" class="composer-image-notice">{{ imageNotice }}</p>
    <div v-if="mention" ref="mentionMenu" class="composer-mention-menu" role="listbox" aria-label="工作区文件">
      <button
        v-for="(file, idx) in mentionFiles"
        :key="file"
        type="button"
        class="composer-mention-row"
        :class="{ highlighted: idx === mentionIndex }"
        :data-index="idx"
        role="option"
        :aria-selected="idx === mentionIndex"
        :title="file"
        @mousedown.prevent="pickMention(file)"
        @mouseenter="mentionIndex = idx"
      >
        <span class="mention-name">{{ file.split('/').pop() }}</span>
        <span class="mention-dir">{{ mentionDir(file) }}</span>
      </button>
      <p v-if="mentionLoading" class="composer-mention-empty">
        <LoaderCircle class="spin" :size="13" aria-hidden="true" /> 正在查找工作区文件…
      </p>
      <p v-else-if="mentionFiles.length === 0" class="composer-mention-empty">
        没有匹配的工作区文件；未绑定项目的任务无法引用文件。
      </p>
      <p v-else class="composer-mention-hint">↑↓ 选择 · Enter/Tab 插入 · Esc 关闭</p>
    </div>
    <div
      v-if="slash"
      ref="slashMenu"
      class="composer-mention-menu composer-slash-menu"
      role="listbox"
      aria-label="slash 命令"
    >
      <button
        v-for="(command, idx) in slashCommands"
        :key="command.id"
        type="button"
        class="composer-mention-row"
        :class="{ highlighted: idx === slashIndex }"
        :data-index="idx"
        role="option"
        :aria-selected="idx === slashIndex"
        :title="command.usage"
        @mousedown.prevent="pickSlash(command)"
        @mouseenter="slashIndex = idx"
      >
        <span class="mention-name">{{ command.label }}</span>
        <span class="mention-dir">{{ command.description }}</span>
      </button>
      <p v-if="slashCommands.length === 0" class="composer-mention-empty">没有匹配的命令</p>
      <p v-else class="composer-mention-hint">↑↓ 选择 · Enter/Tab 填入 · Esc 关闭</p>
    </div>
    <textarea
      ref="textarea"
      v-model="value"
      :disabled="disabled"
      rows="1"
      :placeholder="disabled ? '正在加载会话…' : '交给 Haoyue（@ 引用工作区文件 · / 查看命令）'"
      aria-label="消息"
      @keydown="handleKeydown"
      @keyup="refreshPanels"
      @click="refreshPanels"
      @paste="handlePaste"
      @blur="closeComposerPanels"
    />
    <div class="composer-toolbar">
      <!-- 豆包输入卡的左端是一个「+」：先加素材，再谈语音。 -->
      <button
        class="icon-button composer-icon"
        type="button"
        title="添加文件附件（可直接拖拽任意文件或文件夹）"
        :disabled="disabled || selectingFiles"
        @click="selectFiles"
      >
        <Paperclip :size="17" />
      </button>
      <button
        class="icon-button composer-icon"
        type="button"
        :class="{ 'is-recording': recording }"
        :title="recording ? `停止录音并转写（${recordingSeconds}s）` : '语音输入：录音转文字（需在设置中配置语音服务）'"
        :disabled="disabled || busy || recordingBusy"
        @click="toggleRecording"
      >
        <Square v-if="recording" :size="13" fill="currentColor" />
        <Mic v-else :size="17" />
      </button>
      <button
        class="icon-button composer-icon"
        type="button"
        :title="optimizing ? '正在优化提示词' : '优化提示词'"
        :disabled="disabled || busy || optimizing || !value.trim()"
        @click="optimizeCurrentPrompt"
      >
        <LoaderCircle v-if="optimizing" class="spin" :size="16" />
        <Sparkles v-else :size="16" />
      </button>
      <!-- 2.5 作用域显性化：模式是全局设置（还会写进当前项目的 .haoyue/config.json），
           与旁边按任务保存的推理深度/联网不是一个层级，必须标出来。 -->
      <span
        class="composer-scope"
        title="Agent 模式是全局设置：对所有任务生效，并会写入当前项目的 .haoyue/config.json。旁边的推理深度与联网才是按任务保存。"
      >
        <SelectMenu
          class="composer-select mode-control"
          :model-value="mode"
          :options="modeOptions"
          label="Agent 模式"
          :disabled="busy || disabled"
          :menu-min-width="220"
          @update:model-value="emit('changeMode', $event)"
        />
        <em class="composer-scope-tag">全局</em>
      </span>
      <SelectMenu
        class="composer-select model-control"
        :model-value="model"
        :options="modelOptions"
        label="模型"
        :disabled="busy || disabled || models.length === 0"
        :menu-min-width="300"
        searchable
        @update:model-value="emit('changeModel', $event)"
      />
      <span class="toolbar-spacer" />
      <ReasoningDepthMenu
        :model-value="reasoningLevel"
        :disabled="busy || disabled"
        @update:model-value="emit('changeReasoningLevel', $event)"
      />
      <button
        v-if="networkEnabled !== undefined"
        class="icon-button composer-icon composer-chip"
        type="button"
        :class="{ 'is-on': networkOn, 'is-suppressed': networkBlockedByGlobal }"
        :title="networkTitle"
        :aria-pressed="networkOn"
        :disabled="busy || disabled"
        @click="emit('changeNetwork', !networkEnabled)"
      >
        <GlobeOff v-if="!networkOn" :size="15" />
        <Globe v-else :size="15" />
        <span class="composer-chip-label">联网</span>
      </button>
      <!-- Stop is always reachable while a turn runs: typing text must not hide the
           only emergency exit. The send button turns into "queue" next to it. -->
      <button v-if="busy" class="send-button" title="停止当前回合（Esc）" @click="emit('stop')">
        <Square :size="14" fill="currentColor" />
      </button>
      <button
        v-if="!busy || value.trim() || images.length > 0 || attachedFiles.length > 0"
        class="send-button"
        :title="busy ? '排队发送（本轮结束后自动发送）' : '发送'"
        :disabled="
          disabled ||
          (!value.trim() && images.length === 0 && attachedFiles.length === 0) ||
          (images.length > 0 && !supportsImages)
        "
        @click="submit"
      >
        <ArrowUp :size="19" />
      </button>
    </div>
  </div>

  <ImagePreviewDialog
    :src="previewImage ? imageUrl(previewImage) : undefined"
    :name="previewImage?.name"
    @close="previewImage = null"
  />
</template>
