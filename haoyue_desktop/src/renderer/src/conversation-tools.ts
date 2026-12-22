import type { ToolActivity } from './types'

/** 工具耗时的人类可读格式（P1-2.3）：<1s 用毫秒，<60s 用秒，更长用分秒。 */
export function formatDuration(durationMs: number): string {
  if (durationMs < 1000) return `${Math.round(durationMs)}ms`
  if (durationMs < 60_000) return `${(durationMs / 1000).toFixed(1)}s`
  const minutes = Math.floor(durationMs / 60_000)
  const seconds = Math.round((durationMs % 60_000) / 1000)
  return `${minutes}m${seconds}s`
}

/** 折叠行的一行摘要：优先结果，其次入参。 */
export function toolSummary(tool: ToolActivity): string {
  return tool.detail ?? tool.args ?? ''
}

/** 增删行统计：`+++` / `---` 是 diff 头，不算增删。 */
export function diffStats(diff?: string): { added: number; removed: number } {
  if (!diff) return { added: 0, removed: 0 }
  return diff.split(/\r?\n/).reduce(
    (stats, line) => {
      if (line.startsWith('+++') || line.startsWith('---')) return stats
      if (line.startsWith('+')) stats.added++
      else if (line.startsWith('-')) stats.removed++
      return stats
    },
    { added: 0, removed: 0 }
  )
}

/** 普通工具（无 diff）与文件编辑工具分开渲染：前者一行一条，后者汇总成修改卡。 */
export function splitTools(tools: ToolActivity[] | undefined): {
  regular: ToolActivity[]
  edited: ToolActivity[]
} {
  const list = tools ?? []
  return {
    regular: list.filter((tool) => !tool.diff),
    edited: list.filter((tool) => Boolean(tool.diff && tool.filePath))
  }
}
