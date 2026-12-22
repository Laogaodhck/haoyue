import { describe, expect, it } from 'vitest'
import { collectMediaPaths, isAudioPath } from './conversation-media'
import { diffStats, formatDuration, splitTools, toolSummary } from './conversation-tools'
import type { ToolActivity } from './types'

function tool(over: Partial<ToolActivity> & { id: string; name: string }): ToolActivity {
  return { state: 'done', ...over } as ToolActivity
}

describe('conversation media (内联产物路径)', () => {
  it('extracts video and audio paths from the answer text', () => {
    const content = '已生成：E:\\GitHub\\haoyue\\.haoyue\\outputs\\demo.mp4 和 D:\\out\\voice.mp3。'
    const paths = collectMediaPaths(content)
    expect(paths).toEqual(['E:\\GitHub\\haoyue\\.haoyue\\outputs\\demo.mp4', 'D:\\out\\voice.mp3'])
    expect(isAudioPath(paths[1]!)).toBe(true)
    expect(isAudioPath(paths[0]!)).toBe(false)
  })

  it('deduplicates, caps at four and ignores truncated paths', () => {
    const content = [
      'C:\\a\\1.mp4',
      'C:\\a\\1.mp4',
      'C:\\a\\2.mp4',
      'C:\\a\\3.mp4',
      'C:\\a\\4.mp4',
      'C:\\a\\5.mp4'
    ].join(' ')
    expect(collectMediaPaths(content)).toHaveLength(4)
    expect(collectMediaPaths('>>> [output truncated]')).toEqual([])
    expect(collectMediaPaths(undefined)).toEqual([])
  })
})

describe('conversation tools (工具摘要)', () => {
  it('formats durations into ms / s / m s buckets', () => {
    expect(formatDuration(320)).toBe('320ms')
    expect(formatDuration(1500)).toBe('1.5s')
    expect(formatDuration(95_000)).toBe('1m35s')
  })

  it('prefers the result as the collapsed summary', () => {
    expect(toolSummary(tool({ id: '1', name: 'bash', detail: 'ok', args: 'ls' }))).toBe('ok')
    expect(toolSummary(tool({ id: '1', name: 'bash', args: 'ls' }))).toBe('ls')
    expect(toolSummary(tool({ id: '1', name: 'bash' }))).toBe('')
  })

  it('counts diff lines but skips file headers', () => {
    const diff = '--- a\n+++ b\n@@\n-old\n+new\n+more'
    expect(diffStats(diff)).toEqual({ added: 2, removed: 1 })
    expect(diffStats(undefined)).toEqual({ added: 0, removed: 0 })
  })

  it('separates editing tools from regular ones', () => {
    const tools = [
      tool({ id: '1', name: 'read_file' }),
      tool({ id: '2', name: 'apply_patch', filePath: 'src/a.ts', diff: '+a' }),
      tool({ id: '3', name: 'apply_patch', diff: '+b' }) // 无 filePath：不算可打开的修改
    ]
    const split = splitTools(tools)
    // 无 filePath 的 diff 工具两边都不收（沿用旧逻辑：打不开的 diff 不渲染入口）。
    expect(split.regular.map((item) => item.id)).toEqual(['1'])
    expect(split.edited.map((item) => item.id)).toEqual(['2'])
    expect(splitTools(undefined)).toEqual({ regular: [], edited: [] })
  })
})
