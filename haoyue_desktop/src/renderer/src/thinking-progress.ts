import { formatDuration } from './conversation-tools'

/**
 * 思考折叠行的状态文案：
 * - 流式思考中：耗时 + 已输出字数，让长时间思考有可见进度；
 * - 已完成：保留总字数，不显示耗时（历史消息没有可靠的思考耗时字段）。
 */
export function thinkingProgressLabel(
  thinking: string | undefined,
  streaming: boolean,
  state: string | undefined,
  elapsedMs: number
): string {
  const chars = thinking?.length ?? 0
  if (streaming && state === 'thinking') {
    const parts = ['正在思考']
    if (elapsedMs >= 1000) parts.push(formatDuration(elapsedMs))
    if (chars > 0) parts.push(`已 ${chars.toLocaleString()} 字`)
    return parts.join(' · ')
  }
  return chars > 0 ? `已完成思考 · ${chars.toLocaleString()} 字` : '已完成思考'
}

/**
 * 折叠态实时预览：取思考文本最后一条非空行，去掉 Markdown 前缀并截取末尾，
 * 既能看到最新思路，又不会把整段思考塞回消息气泡。
 */
export function thinkingPreview(thinking: string | undefined, maxChars = 64): string {
  if (!thinking) return ''
  const lines = thinking
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean)
  if (lines.length === 0) return ''
  const last = lines[lines.length - 1]!
  const cleaned = last.replace(/^[#>*\-\d.\s]+/, '').trim() || last
  if (cleaned.length <= maxChars) return cleaned
  return `…${cleaned.slice(-maxChars)}`
}
