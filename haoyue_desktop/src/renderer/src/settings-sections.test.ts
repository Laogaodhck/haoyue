import { describe, expect, it } from 'vitest'
import {
  EXTENSION_SECTIONS,
  SECTION_KEYWORDS,
  SETTINGS_SECTIONS,
  filterSections,
  normalizeSection,
  sectionsForPage
} from './settings-sections'

describe('settings sections (设置页导航)', () => {
  it('keeps one entry per section id and covers every keyword key', () => {
    const ids = SETTINGS_SECTIONS.map((item) => item.id)
    expect(new Set(ids).size).toBe(ids.length)
    for (const id of ids) expect(SECTION_KEYWORDS[id]).toBeTruthy()
    // 扩展中心的三个类目都必须能在完整清单里找到同 id 项。
    for (const item of EXTENSION_SECTIONS) expect(ids).toContain(item.id)
  })

  it('returns the extension catalogue only for the extensions page', () => {
    expect(sectionsForPage('extensions')).toBe(EXTENSION_SECTIONS)
    expect(sectionsForPage('settings')).toBe(SETTINGS_SECTIONS)
    expect(sectionsForPage(undefined)).toBe(SETTINGS_SECTIONS)
  })

  it('matches by label, ignoring case and surrounding spaces', () => {
    expect(filterSections(SETTINGS_SECTIONS, '  推理 ').map((item) => item.id)).toEqual(['inference'])
    // MCP 也会命中关键词里提到 mcp 的分区（工具权限、任务监控），这里只要求包含连接器本身。
    expect(filterSections(SETTINGS_SECTIONS, 'MCP').map((item) => item.id)).toContain('mcp')
  })

  it('matches by the keyword list, not just the visible label', () => {
    // 「flash attention」只出现在推理加速的关键词里，标签是「推理加速」。
    expect(filterSections(SETTINGS_SECTIONS, 'flash attention').map((item) => item.id)).toEqual(['inference'])
    expect(filterSections(SETTINGS_SECTIONS, 'AGENTS.md').map((item) => item.id)).toEqual(['rules-memory'])
  })

  it('returns an empty list when nothing matches and everything when blank', () => {
    expect(filterSections(SETTINGS_SECTIONS, '不存在的设置项')).toEqual([])
    expect(filterSections(SETTINGS_SECTIONS, '')).toHaveLength(SETTINGS_SECTIONS.length)
  })

  it('normalizes incoming sections per page', () => {
    expect(normalizeSection('extensions', 'experts')).toBe('experts')
    expect(normalizeSection('extensions', 'skills')).toBe('skills')
    // 扩展中心不允许出现「常规」，回落到连接器。
    expect(normalizeSection('extensions', 'general')).toBe('mcp')
    expect(normalizeSection('extensions', undefined)).toBe('mcp')
    expect(normalizeSection('settings', 'inference')).toBe('inference')
    expect(normalizeSection('settings', undefined)).toBe('general')
  })
})
