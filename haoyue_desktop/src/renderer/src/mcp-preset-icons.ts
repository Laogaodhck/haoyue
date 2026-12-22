import {
  BookOpen,
  Brain,
  BrainCircuit,
  Clock,
  Database,
  FolderOpen,
  GitBranch,
  Globe,
  MessageSquare,
  MonitorPlay,
  Plug,
  Search
} from '@lucide/vue'
import { defineComponent, h, markRaw } from 'vue'
import { MCP_PRESETS, type McpPreset, type McpServerSummary } from './mcp-form'

/// MCP 预设图标：lucide 已不再提供品牌图标，GitHub 用内联路径自绘；
/// 其余按预设 id 映射到通用图标，未知预设回落到插头。

/** GitHub brand mark; lucide no longer ships brand icons. */
const GithubMark = defineComponent({
  props: { size: { type: Number, default: 15 } },
  setup: (iconProps) => () =>
    h(
      'svg',
      {
        viewBox: '0 0 16 16',
        width: iconProps.size,
        height: iconProps.size,
        fill: 'currentColor',
        'aria-hidden': 'true'
      },
      [
        h('path', {
          d: 'M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27s1.36.09 2 .27c1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z'
        })
      ]
    )
})

// 图标组件会被塞进 <component :is>，markRaw 避免被 Vue 代理后反复告警。
const presetIcons: Record<string, unknown> = {
  github: markRaw(GithubMark),
  filesystem: markRaw(FolderOpen),
  fetch: markRaw(Globe),
  memory: markRaw(Brain),
  'sequential-thinking': markRaw(BrainCircuit),
  git: markRaw(GitBranch),
  playwright: markRaw(MonitorPlay),
  'brave-search': markRaw(Search),
  context7: markRaw(BookOpen),
  postgres: markRaw(Database),
  slack: markRaw(MessageSquare),
  time: markRaw(Clock)
}

/** 自建服务器（不来自预设）使用的通用图标。 */
export const fallbackMcpIcon = markRaw(Plug)

export function presetIcon(preset: McpPreset): unknown {
  return presetIcons[preset.id] ?? fallbackMcpIcon
}

/** 已有服务器反查预设：预设生成的默认名称与服务器名一致即视为同一预设。 */
export function findPresetForServer(server: McpServerSummary, workspacePath?: string): McpPreset | undefined {
  return MCP_PRESETS.find((entry) => entry.createForm({ workspacePath }).name === server.name)
}

export function presetIconForServer(server: McpServerSummary, workspacePath?: string): unknown {
  const preset = findPresetForServer(server, workspacePath)
  return preset ? presetIcon(preset) : markRaw(Plug)
}
