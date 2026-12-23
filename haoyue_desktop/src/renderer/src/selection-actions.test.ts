import { describe, expect, it } from 'vitest'
import {
  buildAskSelectionPrompt,
  buildSelectionPrompt,
  normalizeSelection,
  quoteMarkdown,
  SELECTION_ACTIONS,
  SELECTION_MAX_CHARS
} from './selection-actions'

describe('selection actions (豆包式划词快捷操作)', () => {
  it('offers explain / translate / summarize / polish / quote in order', () => {
    expect(SELECTION_ACTIONS.map((action) => action.id)).toEqual([
      'explain',
      'translate',
      'summarize',
      'polish',
      'quote'
    ])
  })

  it('normalizes CRLF, trims edges and collapses excessive blank lines', () => {
    expect(normalizeSelection('  \r\n第一行\r\n\r\n\r\n\r\n第二行  \r\n')).toBe('第一行\n\n\n第二行')
    expect(normalizeSelection('   ')).toBe('')
  })

  it('quotes every line so multi-line selections stay one blockquote', () => {
    expect(quoteMarkdown('第一行\n\n第二行')).toBe('> 第一行\n>\n> 第二行')
  })

  it('builds action-specific prompts around the quoted selection', () => {
    const text = '数据库连接字符串在 appsettings.json 中配置'
    expect(buildSelectionPrompt('explain', text)).toContain('解释下面这段内容')
    expect(buildSelectionPrompt('explain', text)).toContain(`> ${text}`)
    expect(buildSelectionPrompt('translate', text)).toContain('中文译为英文')
    expect(buildSelectionPrompt('summarize', text)).toContain('不超过 5 条要点')
    expect(buildSelectionPrompt('polish', text)).toContain('润色下面这段内容')
    expect(buildSelectionPrompt('quote', text)).toBe(`> ${text}\n\n`)
  })

  it('builds ask-selection prompt with quoted text and question placeholder', () => {
    expect(buildAskSelectionPrompt('  ')).toBe('')
    const prompt = buildAskSelectionPrompt('第一行\n第二行')
    expect(prompt).toContain('请针对下面选中的内容回答问题：')
    expect(prompt).toContain('> 第一行\n> 第二行')
    expect(prompt.endsWith('问题：')).toBe(true)
  })

  it('returns empty prompt for empty selection and caps over-long selections', () => {
    expect(buildSelectionPrompt('explain', '   ')).toBe('')
    const long = '字'.repeat(SELECTION_MAX_CHARS + 50)
    const normalized = normalizeSelection(long)
    expect(normalized.length).toBe(SELECTION_MAX_CHARS + 1)
    expect(normalized.endsWith('…')).toBe(true)
  })
})
