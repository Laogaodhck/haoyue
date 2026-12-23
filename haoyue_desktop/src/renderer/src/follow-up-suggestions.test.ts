import { describe, expect, it } from 'vitest'
import { FOLLOW_UP_LONG_ANSWER_CHARS, buildFollowUpSuggestions } from './follow-up-suggestions'

describe('follow-up suggestions (回答后的追问建议)', () => {
  it('returns nothing for empty content', () => {
    expect(buildFollowUpSuggestions('')).toEqual([])
    expect(buildFollowUpSuggestions('   \n  ')).toEqual([])
  })

  it('offers code-focused follow-ups when the answer contains a fenced code block', () => {
    const items = buildFollowUpSuggestions('示例：\n```ts\nconst a = 1\n```')
    expect(items.map((item) => item.id)).toEqual(['explain-code', 'review-code', 'run-example'])
    expect(items.map((item) => item.label)).toEqual(['解释这段代码', '检查潜在问题', '给个可运行示例'])
  })

  it('offers step-focused follow-ups for numbered answers', () => {
    const items = buildFollowUpSuggestions('操作步骤：\n1. 安装依赖\n2. 启动服务')
    expect(items.map((item) => item.id)).toEqual(['expand-step', 'example', 'risks'])
    expect(items[0]!.prompt).toContain('第 1 步')
  })

  it('prefers condensing for long plain-text answers', () => {
    const items = buildFollowUpSuggestions('这是一段很长的说明。'.repeat(FOLLOW_UP_LONG_ANSWER_CHARS / 8))
    expect(items.map((item) => item.id)).toEqual(['condense', 'detail', 'example'])
  })

  it('falls back to general next-step follow-ups for short answers', () => {
    const items = buildFollowUpSuggestions('可以这样做。')
    expect(items.map((item) => item.id)).toEqual(['detail', 'example', 'next'])
    expect(items.every((item) => item.label.length > 0 && item.prompt.length > 10)).toBe(true)
  })
})
