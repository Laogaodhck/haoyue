import { nextTick, ref, type Ref } from 'vue'
import { applyMention, mentionToken, type MentionToken } from './composer-mentions'
import {
  applySlashCommand,
  filterSlashCommands,
  slashToken,
  type SlashCommand,
  type SlashToken
} from './composer-slash'

/**
 * 输入框里的两个本地面板：`@` 文件引用与 `/` 命令。
 *
 * 互斥关系：slash 命中即收起 mention；两者都在 Esc 时先关面板。
 * `@` 查询走 150ms 防抖 + 请求序号，只接受最后一次结果，避免慢响应覆盖新输入。
 */
export interface ComposerCompletionOptions {
  textarea: Ref<HTMLTextAreaElement | null>
  value: Ref<string>
  disabled: () => boolean
  /** 工作区文件建议；未绑项目时为空，面板不出现。 */
  suggestFiles: () => ((query: string) => Promise<string[]>) | undefined
  /** 插入内容后重算高度。 */
  onInserted: () => void
}

export function useComposerCompletion(options: ComposerCompletionOptions) {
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
    const suggest = options.suggestFiles()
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
    const el = options.textarea.value
    const token =
      el && !options.disabled() && options.suggestFiles()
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
    const el = options.textarea.value
    const token = mention.value
    const file = path ?? mentionFiles.value[mentionIndex.value]
    if (!el || !token || !file) return
    const next = applyMention(el.value, el.selectionStart ?? el.value.length, token.start, file)
    options.value.value = next.text
    closeMention()
    // 光标要等 DOM 更新才能落位；这之前忽略 keyup 刷新，否则会拿旧 caret 在新文本里
    // 重新解析出半个路径，选择器选完自己又弹回来。
    mentionSuppress = true
    void nextTick(() => {
      el.focus()
      el.setSelectionRange(next.caret, next.caret)
      options.onInserted()
      mentionSuppress = false
    })
  }

  function moveMention(delta: number): void {
    const count = mentionFiles.value.length
    if (count === 0) return
    mentionIndex.value = (mentionIndex.value + delta + count) % count
    void nextTick(() => {
      mentionMenu.value
        ?.querySelector<HTMLElement>(`[data-index="${mentionIndex.value}"]`)
        ?.scrollIntoView({ block: 'nearest' })
    })
  }

  // ---------------------------------------------------------------- slash 命令（1.5）

  function closeSlash(): void {
    slash.value = null
    slashCommands.value = []
    slashIndex.value = 0
  }

  function refreshSlash(): void {
    const el = options.textarea.value
    const token = el && !options.disabled() ? slashToken(el.value, el.selectionStart ?? el.value.length) : null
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
      slashMenu.value
        ?.querySelector<HTMLElement>(`[data-index="${slashIndex.value}"]`)
        ?.scrollIntoView({ block: 'nearest' })
    })
  }

  function pickSlash(command?: SlashCommand): void {
    const el = options.textarea.value
    const token = slash.value
    const target = command ?? slashCommands.value[slashIndex.value]
    if (!el || !token || !target) return
    const next = applySlashCommand(el.value, el.selectionStart ?? el.value.length, token.start, target)
    options.value.value = next.text
    closeSlash()
    void nextTick(() => {
      el.focus()
      el.setSelectionRange(next.caret, next.caret)
      options.onInserted()
    })
  }

  function dispose(): void {
    if (mentionTimer !== undefined) {
      window.clearTimeout(mentionTimer)
      mentionTimer = undefined
    }
  }

  return {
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
    dispose
  }
}
