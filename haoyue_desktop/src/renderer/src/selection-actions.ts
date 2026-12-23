/**
 * 豆包式划词快捷操作：把消息中选中的文本包装成可直接发送的提问。
 * 纯函数，便于单测；真正的选区捕获与定位在 ConversationMessage / SelectionToolbar。
 */
export type SelectionActionId = 'explain' | 'translate' | 'summarize' | 'polish' | 'quote'

export interface SelectionAction {
  id: SelectionActionId
  /** 工具条按钮上的短标签。 */
  label: string
  /** 悬浮说明，告诉用户点击后会发生什么。 */
  hint: string
}

/** 工具条按钮顺序与豆包桌面端一致：先理解/转换，最后是纯引用。 */
export const SELECTION_ACTIONS: readonly SelectionAction[] = Object.freeze([
  { id: 'explain', label: '解释', hint: '解释选中内容的含义与关键点' },
  { id: 'translate', label: '翻译', hint: '中文译英文，其他语言译简体中文' },
  { id: 'summarize', label: '总结', hint: '用要点总结选中内容' },
  { id: 'polish', label: '润色', hint: '修正语病与冗余，保持原意' },
  { id: 'quote', label: '引用', hint: '以引用块填入输入框，自己补充问题' }
])

/** 选区超过上限会挤占上下文，截断并标明省略。 */
export const SELECTION_MAX_CHARS = 4000

/** 规整选区文本：统一换行、去掉首尾空白、折叠四行以上空行、超长截断。 */
export function normalizeSelection(raw: string): string {
  const cleaned = (raw ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\n{4,}/g, '\n\n\n')
    .trim()
  if (cleaned.length <= SELECTION_MAX_CHARS) return cleaned
  return `${cleaned.slice(0, SELECTION_MAX_CHARS)}…`
}

/** 每行都加 `> `，多行引用才不会退化成普通段落。 */
export function quoteMarkdown(raw: string): string {
  const text = normalizeSelection(raw)
  if (!text) return ''
  return text
    .split('\n')
    .map((line) => (line.trim().length === 0 ? '>' : `> ${line}`))
    .join('\n')
}

/** 根据划词动作生成填入输入框的提示词（不直接发送，用户可继续编辑）。 */
export function buildSelectionPrompt(action: SelectionActionId, raw: string): string {
  const quote = quoteMarkdown(raw)
  if (!quote) return ''
  switch (action) {
    case 'explain':
      return `请解释下面这段内容的含义与关键点，先给一句话结论，再分点说明：\n\n${quote}`
    case 'translate':
      return `请翻译下面这段内容（中文译为英文，其他语言译为简体中文），保留原有格式与专有名词：\n\n${quote}`
    case 'summarize':
      return `请用不超过 5 条要点总结下面这段内容：\n\n${quote}`
    case 'polish':
      return `请润色下面这段内容，修正语病与冗余、保持原意，直接输出润色后的文本：\n\n${quote}`
    case 'quote':
      return `${quote}\n\n`
    default:
      return ''
  }
}

/** 全局划词提问：把前台应用选中的文字作为引用填入输入框，等待用户补充问题。 */
export function buildAskSelectionPrompt(raw: string): string {
  const quote = quoteMarkdown(raw)
  if (!quote) return ''
  return `请针对下面选中的内容回答问题：\n\n${quote}\n\n问题：`
}
