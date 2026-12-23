import { describe, expect, it } from 'vitest'
import { thinkingPreview, thinkingProgressLabel } from './thinking-progress'

describe('thinking progress label (思考过程进度)', () => {
  it('shows elapsed time and char count while thinking', () => {
    expect(thinkingProgressLabel('abcd', true, 'thinking', 500)).toBe('正在思考 · 已 4 字')
    expect(thinkingProgressLabel('abcd', true, 'thinking', 12_300)).toBe('正在思考 · 12.3s · 已 4 字')
  })

  it('shows only char count after thinking has completed', () => {
    expect(thinkingProgressLabel('abcdef', false, 'streaming', 3000)).toBe('已完成思考 · 6 字')
    expect(thinkingProgressLabel('', false, undefined, 0)).toBe('已完成思考')
  })
})

describe('thinking preview (折叠态思路预览)', () => {
  it('returns empty string for blank thinking', () => {
    expect(thinkingPreview(undefined)).toBe('')
    expect(thinkingPreview('  \n  ')).toBe('')
  })

  it('takes the last non-empty line and strips markdown prefixes', () => {
    expect(thinkingPreview('先看计划\n\n- 现在检查 `Agent.Turn.cs` 的失败分支')).toBe(
      '现在检查 `Agent.Turn.cs` 的失败分支'
    )
  })

  it('keeps the latest tail when the last line is too long', () => {
    const preview = thinkingPreview('a'.repeat(100), 20)
    expect(preview.startsWith('…')).toBe(true)
    expect(preview.length).toBe(21)
    expect(preview.endsWith('a'.repeat(20))).toBe(true)
  })
})
