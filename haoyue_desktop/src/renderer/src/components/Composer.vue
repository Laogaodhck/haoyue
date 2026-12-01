<script setup lang="ts">
import { ArrowUp, Globe, GlobeOff, LoaderCircle, Mic, Paperclip, Sparkles, Square, X } from '@lucide/vue'
import { computed, nextTick, onBeforeUnmount, ref, watch } from 'vue'
import { isSpeechUnavailableError, startRecording, transcribeAudio, type RecordingSession } from '../speech-client'
import type { FileAttachment, ImageAttachment, ReasoningLevel } from '../types'
import { confirmAction } from '../confirmation'
import { fileBadgeText, fileExtClass, getFileExtension, readSendKeyPreference } from '../app-helpers'
import { applyMention, mentionToken } from '../composer-mentions'
import type { MentionToken } from '../composer-mentions'
import {
  applySlashCommand,
  filterSlashCommands,
  looksLikeUnknownCommand,
  parseSlashCommand,
  slashToken,
  SLASH_COMMANDS,
} from '../composer-slash'
import type { SlashCommand, SlashToken } from '../composer-slash'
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

const maxImageCount = 10
const maxImageBytes = 10 * 1024 * 1024
const maxTotalImageBytes = 40 * 1024 * 1024
const supportedImageTypes = new Set(['image/png', 'image/jpeg', 'image/webp', 'image/gif'])
const value = ref('')
const images = ref<ImageAttachment[]>([])
const attachedFiles = ref<FileAttachment[]>([])
const isDragOver = ref(false)
const selectingFiles = ref(false)
const imageNotice = ref('')
const optimizing = ref(false)
const previewImage = ref<ImageAttachment | null>(null)
const recording = ref(false)
const recordingBusy = ref(false)
const recordingSeconds = ref(0)
let recordingSession: RecordingSession | null = null
let recordingTimer: number | undefined
const textarea = ref<HTMLTextAreaElement | null>(null)
const mention = ref<MentionToken | null>(null)
const mentionFiles = ref<string[]>([])
const mentionIndex = ref(0)
const mentionLoading = ref(false)
const mentionMenu = ref<HTMLElement | null>(null)
// 1.5 slash 命令面板：纯本地过滤（无 RPC/防抖/序号守卫），与 @ 引用互斥。
const slash = ref<SlashToken | null>(null)
const slashCommands = ref<SlashCommand[]>([])
const slashIndex = ref(0)
const slashMenu = ref<HTMLElement | null>(null)
// 请求序号：只接受最后一次查询的结果，避免慢响应把旧候选盖回新输入。
let mentionTimer: number | undefined
let mentionSeq = 0
let mentionQuery = ''
let mentionSuppress = false
const modeOptions = [
  { value: 'edit', label: '编辑', description: '可读取并修改文件' },
  { value: 'plan', label: '计划', description: '先分析并制定计划' },
  { value: 'readonly', label: '只读', description: '仅分析，不修改文件' },
  { value: 'auto', label: '自动', description: '根据任务自动选择' }
]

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

function imageUrl(image: ImageAttachment): string {
  return `data:${image.mediaType};base64,${image.data}`
}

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
    void nextTick(() => { resize(); focus() })
  } catch (reason) {
    imageNotice.value = reason instanceof Error ? reason.message : '优化提示词失败，请重试。'
  } finally {
    optimizing.value = false
  }
}

function isImageFile(name: string, mediaType?: string): boolean {
  if (mediaType && mediaType.startsWith('image/')) return true
  const ext = getFileExtension(name).toLowerCase()
  return ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'svg'].includes(ext)
}

function addImages(candidates: Array<Omit<ImageAttachment, 'id'>>): string {
  const warnings: string[] = []
  let totalBytes = images.value.reduce((total, image) => total + image.sizeBytes, 0)
  for (const candidate of candidates) {
    // 联动互斥：如果在 attachedFiles 里存在，立即移除，绝不重复展示
    if (candidate.path) {
      attachedFiles.value = attachedFiles.value.filter(
        (f) => f.path.toLowerCase() !== candidate.path!.toLowerCase()
      )
    } else {
      attachedFiles.value = attachedFiles.value.filter(
        (f) => f.name.toLowerCase() !== candidate.name.toLowerCase()
      )
    }

    const isDup = images.value.some((img) =>
      (candidate.path && img.path && img.path.toLowerCase() === candidate.path.toLowerCase()) ||
      img.name === candidate.name
    )
    if (isDup) continue

    if (images.value.length >= maxImageCount) {
      warnings.push(`每条消息最多添加 ${maxImageCount} 张图片。`)
      break
    }
    if (!supportedImageTypes.has(candidate.mediaType)) {
      warnings.push(`${candidate.name} 的格式暂不支持。`)
      continue
    }
    if (candidate.sizeBytes > maxImageBytes) {
      warnings.push(`${candidate.name} 超过 10 MB，未添加。`)
      continue
    }
    if (totalBytes + candidate.sizeBytes > maxTotalImageBytes) {
      warnings.push(`图片合计不能超过 40 MB，${candidate.name} 未添加。`)
      continue
    }
    images.value.push({ id: crypto.randomUUID(), ...candidate })
    totalBytes += candidate.sizeBytes
  }
  return [...new Set(warnings)].join(' ')
}

function readClipboardFile(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader()
    reader.onerror = () => reject(reader.error ?? new Error('无法读取剪贴板图片。'))
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : ''
      const comma = result.indexOf(',')
      if (comma < 0) reject(new Error('剪贴板图片格式无效。'))
      else resolve(result.slice(comma + 1))
    }
    reader.readAsDataURL(file)
  })
}

function clipboardImageName(mediaType: string, index: number): string {
  const extension = mediaType === 'image/jpeg' ? 'jpg' : mediaType.split('/')[1] || 'png'
  return `截图-${new Date().toLocaleString('sv-SE').replace(/[\s:]/g, '-')}-${index + 1}.${extension}`
}

function addFileByPath(filePath: string, sizeBytes = 0): boolean {
  const path = filePath.trim()
  if (!path) return false
  const name = path.split(/[/\\]/).pop() || 'file'

  // 联动互斥：如果已在图片预览列表中，绝不重复作为文件展示
  if (images.value.some((img) => img.path?.toLowerCase() === path.toLowerCase() || img.name.toLowerCase() === name.toLowerCase())) {
    return false
  }

  if (attachedFiles.value.some((f) => f.path.toLowerCase() === path.toLowerCase())) return false
  const extension = getFileExtension(name)
  attachedFiles.value.push({
    id: crypto.randomUUID(),
    name,
    path,
    sizeBytes,
    extension
  })
  return true
}

function removeAttachedFile(id: string): void {
  attachedFiles.value = attachedFiles.value.filter((file) => file.id !== id)
}

/** 语音输入：点击开始录音，再点停止并转写为文本填入输入框（豆包语音同源 ASR）。 */
async function toggleRecording(): Promise<void> {
  if (props.disabled || props.busy || recordingBusy.value) return
  if (recording.value) {
    await stopRecordingAndTranscribe()
    return
  }
  imageNotice.value = ''
  try {
    recordingSession = startRecording()
  } catch (error) {
    imageNotice.value = error instanceof Error ? error.message : '无法启动录音'
    return
  }
  recording.value = true
  recordingSeconds.value = 0
  recordingTimer = window.setInterval(() => {
    recordingSeconds.value = recordingSession?.seconds() ?? 0
  }, 500)
}

async function stopRecordingAndTranscribe(): Promise<void> {
  const session = recordingSession
  if (!session) return
  recordingSession = null
  recording.value = false
  if (recordingTimer !== undefined) window.clearInterval(recordingTimer)
  recordingBusy.value = true
  imageNotice.value = '正在转写语音…'
  try {
    const wavBase64 = await session.stop()
    const text = await transcribeAudio(wavBase64)
    value.value = (value.value.trim() ? value.value.trim() + ' ' : '') + text
    imageNotice.value = '语音已转写为文本。'
    window.setTimeout(() => {
      if (imageNotice.value === '语音已转写为文本。') imageNotice.value = ''
    }, 3000)
  } catch (error) {
    imageNotice.value = isSpeechUnavailableError(error)
      ? '尚未配置语音服务（speech.apiKey）。请到「设置 → 语音服务」填写火山方舟语音 Key。'
      : (error instanceof Error ? error.message : '语音转写失败')
  } finally {
    recordingBusy.value = false
  }
}

async function selectFiles(): Promise<void> {
  if (props.disabled || selectingFiles.value) return
  selectingFiles.value = true
  try {
    const paths = await window.haoyue.selectFiles()
    for (const path of paths) {
      const name = path.split(/[/\\]/).pop() || 'file'
      const isImg = isImageFile(name)
      if (isImg && props.supportsImages) {
        const fileData = await window.haoyue.readFileBase64?.(path)
        if (fileData) {
          addImages([{
            name,
            mediaType: fileData.mediaType,
            data: fileData.data,
            sizeBytes: fileData.sizeBytes,
            path
          }])
          continue
        }
      }
      addFileByPath(path)
    }
  } finally {
    selectingFiles.value = false
  }
}

async function handlePaste(event: ClipboardEvent): Promise<void> {
  const clipboardFiles = Array.from(event.clipboardData?.files ?? [])
  const clipboardItems = Array.from(event.clipboardData?.items ?? [])

  // 1. 优先提取剪贴板图片（截图或复制的图片对象）
  const imageItemFiles = clipboardItems
    .filter((item) => item.kind === 'file' && item.type.startsWith('image/'))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null)

  let handledImage = false

  if (imageItemFiles.length > 0 && props.supportsImages) {
    try {
      const candidates = await Promise.all(imageItemFiles.map(async (file, index) => {
        const nativePath = window.haoyue?.getPathForFile?.(file) || (file as unknown as { path?: string }).path || ''
        return {
          name: file.name && file.name !== 'image.png' ? file.name : clipboardImageName(file.type, index),
          mediaType: file.type,
          data: await readClipboardFile(file),
          sizeBytes: file.size,
          path: nativePath || undefined
        }
      }))
      imageNotice.value = addImages(candidates)
      handledImage = true
    } catch (error) {
      imageNotice.value = error instanceof Error ? error.message : '无法读取剪贴板图片。'
    }
  }

  // 2. 提取剪贴板中的文件列表（如在文件管理器中复制的文件）
  let handledFile = false
  for (const file of clipboardFiles) {
    const isImg = isImageFile(file.name, file.type)

    // 如果此图片在步骤 1 中已经作为图片处理过，绝不重复作为文件添加
    if (isImg && props.supportsImages && handledImage) {
      continue
    }

    const nativePath = window.haoyue?.getPathForFile?.(file) || (file as unknown as { path?: string }).path || ''
    if (nativePath) {
      if (isImg && props.supportsImages) {
        try {
          const data = await readClipboardFile(file)
          addImages([{
            name: file.name,
            mediaType: file.type || 'image/png',
            data,
            sizeBytes: file.size,
            path: nativePath
          }])
          handledImage = true
        } catch {
          if (addFileByPath(nativePath, file.size)) handledFile = true
        }
      } else {
        if (addFileByPath(nativePath, file.size)) handledFile = true
      }
    }
  }

  if (handledImage || handledFile) {
    event.preventDefault()
  }
}

const dropNotice = ref('')

function handleDragEnter(): void {
  if (props.disabled) return
  isDragOver.value = true
}

function handleDragOver(event: DragEvent): void {
  if (props.disabled) return
  event.preventDefault()
  isDragOver.value = true
}

function handleDragLeave(event: DragEvent): void {
  const related = event.relatedTarget as Node | null
  if (!related || !(event.currentTarget as Node)?.contains(related)) {
    isDragOver.value = false
  }
}

async function handleDrop(event: DragEvent): Promise<void> {
  event.preventDefault()
  isDragOver.value = false
  if (props.disabled) return
  const droppedFiles = Array.from(event.dataTransfer?.files ?? [])
  if (droppedFiles.length === 0) return

  let addedFileCount = 0
  let addedImageCount = 0

  for (const file of droppedFiles) {
    const nativePath = window.haoyue?.getPathForFile?.(file) || (file as unknown as { path?: string }).path || ''
    const isImg = isImageFile(file.name, file.type)

    if (isImg && props.supportsImages) {
      // 图片格式且当前模型支持视觉：只作为图片卡片添加，绝不添加到文件附件列表
      try {
        const data = await readClipboardFile(file)
        const mediaType = file.type || (file.name.toLowerCase().endsWith('.jpg') || file.name.toLowerCase().endsWith('.jpeg') ? 'image/jpeg' : 'image/png')
        const warning = addImages([{
          name: file.name,
          mediaType,
          data,
          sizeBytes: file.size,
          path: nativePath || undefined
        }])
        if (warning) imageNotice.value = warning
        else addedImageCount++
      } catch {
        // 读取图片内容失败时回退为普通文件
        if (nativePath && addFileByPath(nativePath, file.size)) addedFileCount++
      }
    } else {
      // 非图片文件，或模型不支持图片理解时作为普通文件附件
      if (nativePath) {
        if (addFileByPath(nativePath, file.size)) addedFileCount++
      }
    }
  }

  const notices: string[] = []
  if (addedImageCount > 0) notices.push(`已添加 ${addedImageCount} 张图片`)
  if (addedFileCount > 0) notices.push(`已附加 ${addedFileCount} 个文件`)
  if (notices.length > 0) {
    dropNotice.value = notices.join('，')
    window.setTimeout(() => { dropNotice.value = '' }, 3000)
  }
}

function removeImage(id: string): void {
  images.value = images.value.filter((image) => image.id !== id)
  imageNotice.value = ''
}

function closeMention(): void {
  if (mentionTimer !== undefined) {
    window.clearTimeout(mentionTimer)
    mentionTimer = undefined
  }
  mentionSeq += 1
  mentionQuery = ''
  mention.value = null
  mentionFiles.value = []
  mentionIndex.value = 0
  mentionLoading.value = false
}

async function loadMentionFiles(query: string): Promise<void> {
  const suggest = props.suggestFiles
  if (!suggest || mention.value?.query !== query) return
  const seq = ++mentionSeq
  mentionLoading.value = true
  try {
    const files = await suggest(query)
    if (seq !== mentionSeq) return
    mentionFiles.value = files
    mentionIndex.value = 0
  } catch {
    if (seq === mentionSeq) mentionFiles.value = []
  } finally {
    if (seq === mentionSeq) mentionLoading.value = false
  }
}

/** caret 移动或输入后重算引用态；query 变了才重新查（150ms 防抖，避免逐字符打 RPC）。 */
function refreshMention(event?: Event): void {
  if (mentionSuppress || (event instanceof KeyboardEvent && event.isComposing)) return
  const el = textarea.value
  const token = el && !props.disabled && props.suggestFiles
    ? mentionToken(el.value, el.selectionStart ?? el.value.length)
    : null
  if (!token) {
    closeMention()
    return
  }
  mention.value = token
  mentionIndex.value = 0
  if (token.query === mentionQuery) return
  mentionQuery = token.query
  mentionFiles.value = []
  if (mentionTimer !== undefined) window.clearTimeout(mentionTimer)
  mentionTimer = window.setTimeout(() => {
    mentionTimer = undefined
    void loadMentionFiles(token.query)
  }, 150)
}

function pickMention(path?: string): void {
  const el = textarea.value
  const token = mention.value
  const file = path ?? mentionFiles.value[mentionIndex.value]
  if (!el || !token || !file) return
  const next = applyMention(el.value, el.selectionStart ?? el.value.length, token.start, file)
  value.value = next.text
  closeMention()
  // 光标要等 DOM 更新才能落位；这之前忽略 keyup 刷新，否则会拿旧 caret 在新文本里
  // 重新解析出半个路径，选择器选完自己又弹回来。
  mentionSuppress = true
  void nextTick(() => {
    el.focus()
    el.setSelectionRange(next.caret, next.caret)
    resize()
    mentionSuppress = false
  })
}

// ---------------------------------------------------------------- slash 命令（1.5）

function closeSlash(): void {
  slash.value = null
  slashCommands.value = []
  slashIndex.value = 0
}

function refreshSlash(): void {
  const el = textarea.value
  const token = el && !props.disabled
    ? slashToken(el.value, el.selectionStart ?? el.value.length)
    : null
  if (!token) {
    closeSlash()
    return
  }
  closeMention() // 与 @ 引用互斥：命令面板出现即收起文件面板
  slash.value = token
  slashCommands.value = filterSlashCommands(token.query)
  slashIndex.value = 0
}

/** 输入/点击后同时刷新两个面板（slash 优先检测，命中即收起 mention）。 */
function refreshPanels(event?: Event): void {
  refreshSlash()
  if (!slash.value) refreshMention(event)
}

function moveSlash(delta: number): void {
  const count = slashCommands.value.length
  if (count === 0) return
  slashIndex.value = (slashIndex.value + delta + count) % count
  void nextTick(() => {
    slashMenu.value?.querySelector<HTMLElement>(`[data-index="${slashIndex.value}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  })
}

function pickSlash(command?: SlashCommand): void {
  const el = textarea.value
  const token = slash.value
  const target = command ?? slashCommands.value[slashIndex.value]
  if (!el || !token || !target) return
  const next = applySlashCommand(el.value, el.selectionStart ?? el.value.length, token.start, target)
  value.value = next.text
  closeSlash()
  void nextTick(() => {
    el.focus()
    el.setSelectionRange(next.caret, next.caret)
    resize()
  })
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
  images.value = []
  attachedFiles.value = []
  imageNotice.value = ''
  void nextTick(resize)
}

function moveMention(delta: number): void {
  const count = mentionFiles.value.length
  if (count === 0) return
  mentionIndex.value = (mentionIndex.value + delta + count) % count
  void nextTick(() => {
    mentionMenu.value?.querySelector<HTMLElement>(`[data-index="${mentionIndex.value}"]`)
      ?.scrollIntoView({ block: 'nearest' })
  })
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
  if (mentionTimer !== undefined) window.clearTimeout(mentionTimer)
  if (recordingTimer !== undefined) window.clearInterval(recordingTimer)
  if (recordingSession) {
    recordingSession.stop().catch(() => undefined)
    recordingSession = null
  }
})
watch(() => props.taskId, () => {
  closeMention()
  images.value = []
  attachedFiles.value = []
  imageNotice.value = ''
  previewImage.value = null
})
watch(() => props.supportsImages, async (supported) => {
  if (!supported) {
    // 切换为不支持图片的模型：将已附带本地路径的图片自动平滑转换为文件附件
    if (images.value.length > 0) {
      const remainingImages: ImageAttachment[] = []
      for (const img of images.value) {
        if (img.path) {
          addFileByPath(img.path, img.sizeBytes)
        } else {
          remainingImages.push(img)
        }
      }
      images.value = remainingImages
      if (remainingImages.length > 0) {
        imageNotice.value = '当前模型不支持图片理解，请切换支持视觉的模型或移除纯截图。'
      } else {
        imageNotice.value = '当前模型不支持视觉理解，已自动将图片转为文件附件供模型调用处理。'
        window.setTimeout(() => { if (imageNotice.value.startsWith('当前模型不支持视觉理解')) imageNotice.value = '' }, 3500)
      }
    }
  } else {
    // 切换为支持视觉的模型：检查文件附件中是否有图片，如有则自动升格为图片卡片
    if (attachedFiles.value.length > 0) {
      const remainingFiles: FileAttachment[] = []
      for (const file of attachedFiles.value) {
        if (isImageFile(file.name)) {
          const fileData = await window.haoyue?.readFileBase64?.(file.path)
          if (fileData) {
            addImages([{
              name: file.name,
              mediaType: fileData.mediaType,
              data: fileData.data,
              sizeBytes: fileData.sizeBytes,
              path: file.path
            }])
            continue
          }
        }
        remainingFiles.push(file)
      }
      attachedFiles.value = remainingFiles
    }
    if (imageNotice.value.startsWith('当前模型不支持图片理解')) {
      imageNotice.value = ''
    }
  }
})
</script>

<template>
  <div class="composer-shell" :class="{ 'drag-over': isDragOver }" @dragenter="handleDragEnter"
    @dragover="handleDragOver" @dragleave="handleDragLeave" @drop="handleDrop">
    <!--  <p v-if="dropNotice" class="composer-image-notice">{{ dropNotice }}</p>-->
    <div v-if="attachedFiles.length" class="composer-files-strip" aria-label="待发送文件附件">
      <div v-for="file in attachedFiles" :key="file.id" class="composer-file-chip" :title="file.path">
        <span class="file-ext-badge" :class="fileExtClass(file.extension)">
          {{ fileBadgeText(file.extension) }}
        </span>
        <span class="file-chip-name">{{ file.name }}</span>
        <button type="button" class="file-chip-remove" :title="`移除 ${file.name}`" @click="removeAttachedFile(file.id)">
          <X :size="12" />
        </button>
      </div>
    </div>
    <div v-if="images.length" class="composer-image-strip" aria-label="待发送图片">
      <div v-for="image in images" :key="image.id" class="composer-image-card">
        <button type="button" class="composer-image-preview" :title="`预览 ${image.name}`" @click="previewImage = image">
          <img :src="imageUrl(image)" :alt="image.name">
        </button>
        <button type="button" class="composer-image-remove" :title="`移除 ${image.name}`" @click="removeImage(image.id)">
          <X :size="12" />
        </button>
      </div>
    </div>
    <p v-if="imageNotice" class="composer-image-notice">{{ imageNotice }}</p>
    <div v-if="mention" ref="mentionMenu" class="composer-mention-menu" role="listbox" aria-label="工作区文件">
      <button v-for="(file, idx) in mentionFiles" :key="file" type="button" class="composer-mention-row"
        :class="{ highlighted: idx === mentionIndex }" :data-index="idx" role="option"
        :aria-selected="idx === mentionIndex" :title="file" @mousedown.prevent="pickMention(file)"
        @mouseenter="mentionIndex = idx">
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
    <div v-if="slash" ref="slashMenu" class="composer-mention-menu composer-slash-menu" role="listbox" aria-label="slash 命令">
      <button v-for="(command, idx) in slashCommands" :key="command.id" type="button" class="composer-mention-row"
        :class="{ highlighted: idx === slashIndex }" :data-index="idx" role="option"
        :aria-selected="idx === slashIndex" :title="command.usage"
        @mousedown.prevent="pickSlash(command)" @mouseenter="slashIndex = idx">
        <span class="mention-name">{{ command.label }}</span>
        <span class="mention-dir">{{ command.description }}</span>
      </button>
      <p v-if="slashCommands.length === 0" class="composer-mention-empty">没有匹配的命令</p>
      <p v-else class="composer-mention-hint">↑↓ 选择 · Enter/Tab 填入 · Esc 关闭</p>
    </div>
    <textarea ref="textarea" v-model="value" :disabled="disabled" rows="1"
      :placeholder="disabled ? '正在加载会话…' : '交给 Haoyue（@ 引用工作区文件 · / 查看命令）'" aria-label="消息" @keydown="handleKeydown"
      @keyup="refreshPanels" @click="refreshPanels" @paste="handlePaste" @blur="closeMention(); closeSlash()" />
    <div class="composer-toolbar">
      <!-- 豆包输入卡的左端是一个「+」：先加素材，再谈语音。 -->
      <button class="icon-button composer-icon" type="button" title="添加文件附件（可直接拖拽任意文件或文件夹）"
        :disabled="disabled || selectingFiles" @click="selectFiles">
        <Paperclip :size="17" />
      </button>
      <button class="icon-button composer-icon" type="button"
        :class="{ 'is-recording': recording }"
        :title="recording ? `停止录音并转写（${recordingSeconds}s）` : '语音输入：录音转文字（需在设置中配置语音服务）'"
        :disabled="disabled || busy || recordingBusy" @click="toggleRecording">
        <Square v-if="recording" :size="13" fill="currentColor" />
        <Mic v-else :size="17" />
      </button>
      <button class="icon-button composer-icon" type="button" :title="optimizing ? '正在优化提示词' : '优化提示词'"
        :disabled="disabled || busy || optimizing || !value.trim()" @click="optimizeCurrentPrompt">
        <LoaderCircle v-if="optimizing" class="spin" :size="16" />
        <Sparkles v-else :size="16" />
      </button>
      <!-- 2.5 作用域显性化：模式是全局设置（还会写进当前项目的 .haoyue/config.json），
           与旁边按任务保存的推理深度/联网不是一个层级，必须标出来。 -->
      <span class="composer-scope"
        title="Agent 模式是全局设置：对所有任务生效，并会写入当前项目的 .haoyue/config.json。旁边的推理深度与联网才是按任务保存。">
        <SelectMenu class="composer-select mode-control" :model-value="mode" :options="modeOptions" label="Agent 模式"
          :disabled="busy || disabled" :menu-min-width="220" @update:model-value="emit('changeMode', $event)" />
        <em class="composer-scope-tag">全局</em>
      </span>
      <SelectMenu class="composer-select model-control" :model-value="model"
        :options="modelOptions" label="模型" :disabled="busy || disabled || models.length === 0"
        :menu-min-width="300" searchable @update:model-value="emit('changeModel', $event)" />
      <span class="toolbar-spacer" />
      <ReasoningDepthMenu :model-value="reasoningLevel" :disabled="busy || disabled"
        @update:model-value="emit('changeReasoningLevel', $event)" />
      <button v-if="networkEnabled !== undefined" class="icon-button composer-icon composer-chip" type="button"
        :class="{ 'is-on': networkOn, 'is-suppressed': networkBlockedByGlobal }" :title="networkTitle" :aria-pressed="networkOn"
        :disabled="busy || disabled" @click="emit('changeNetwork', !networkEnabled)">
        <GlobeOff v-if="!networkOn" :size="15" />
        <Globe v-else :size="15" />
        <span class="composer-chip-label">联网</span>
      </button>
      <!-- Stop is always reachable while a turn runs: typing text must not hide the
           only emergency exit. The send button turns into "queue" next to it. -->
      <button v-if="busy" class="send-button" title="停止当前回合（Esc）" @click="emit('stop')">
        <Square :size="14" fill="currentColor" />
      </button>
      <button v-if="!busy || value.trim() || images.length > 0 || attachedFiles.length > 0" class="send-button"
        :title="busy ? '排队发送（本轮结束后自动发送）' : '发送'"
        :disabled="disabled || (!value.trim() && images.length === 0 && attachedFiles.length === 0) || (images.length > 0 && !supportsImages)"
        @click="submit">
        <ArrowUp :size="19" />
      </button>
    </div>
  </div>

  <ImagePreviewDialog :src="previewImage ? imageUrl(previewImage) : undefined" :name="previewImage?.name"
    @close="previewImage = null" />
</template>
