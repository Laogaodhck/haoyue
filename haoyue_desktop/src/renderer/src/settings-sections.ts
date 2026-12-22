import type { Component } from 'vue'
import {
  Activity,
  Blocks,
  Bot,
  Code2,
  Gauge,
  Monitor,
  Plug,
  ScrollText,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Telescope,
  Users,
  Webhook,
  Wifi,
  Wrench
} from '@lucide/vue'

/** 设置工作台的分区标识；扩展中心复用同一套 id。 */
export type SettingsSection =
  | 'general'
  | 'network'
  | 'models'
  | 'agent'
  | 'tool-permissions'
  | 'teams'
  | 'mcp'
  | 'skills'
  | 'experts'
  | 'rules-memory'
  | 'evolution'
  | 'diagnostics'
  | 'inference'
  | 'advanced'
  | 'monitor'
  | 'hooks'
  | 'coding'

export interface SettingsSectionEntry {
  id: SettingsSection
  label: string
  icon: Component
}

/** 设置页导航顺序：先常用（常规/连接/模型/智能体），再能力与运维。 */
export const SETTINGS_SECTIONS: SettingsSectionEntry[] = [
  { id: 'general', label: '常规', icon: Settings2 },
  { id: 'network', label: '局域网连接', icon: Wifi },
  { id: 'models', label: '模型与提供商', icon: Bot },
  { id: 'agent', label: '智能体', icon: Sparkles },
  { id: 'tool-permissions', label: '工具权限', icon: ShieldCheck },
  { id: 'teams', label: '智能体团体', icon: Users },
  { id: 'experts', label: '专家', icon: Users },
  { id: 'mcp', label: 'MCP', icon: Blocks },
  { id: 'skills', label: '技能', icon: Wrench },
  { id: 'rules-memory', label: '规则与记忆', icon: ScrollText },
  { id: 'evolution', label: '进化', icon: Telescope },
  { id: 'diagnostics', label: '诊断与用量', icon: Activity },
  { id: 'inference', label: '推理加速', icon: Gauge },
  { id: 'monitor', label: '任务监控', icon: Monitor },
  { id: 'hooks', label: '钩子', icon: Webhook },
  { id: 'coding', label: '编码', icon: Code2 },
  { id: 'advanced', label: '高级设置', icon: SlidersHorizontal }
]

/** 扩展中心（Qoder 式）：连接器 / 技能 / 专家三大类目。 */
export const EXTENSION_SECTIONS: SettingsSectionEntry[] = [
  { id: 'mcp', label: '连接器', icon: Plug },
  { id: 'skills', label: '技能', icon: Wrench },
  { id: 'experts', label: '专家', icon: Users }
]

/**
 * 设置项搜索（2.8）：左侧导航原本只能靠记忆逐项点。
 * 搜的是分区名 + 该分区覆盖的关键词，命中后直接跳分区，不另做一套结果页。
 */
export const SECTION_KEYWORDS: Record<SettingsSection, string> = {
  general: '外观 主题 语言 快捷键 发送 工具策略 权限 运行时 连接',
  network: '局域网 远程 连接 lan 主机 端口 令牌 配对 共享 runtime',
  models: '模型 提供商 provider api key base url 上下文 定价 路由链 活动模型',
  agent: '智能体 网页搜索 联网 委派 子智能体 自动验证 视觉',
  'tool-permissions': '工具权限 白名单 allowedTools 黑名单 disabledTools 降级 fallback 放权 mcp 服务器 工具',
  teams: '智能体团体 团体 团队 team 小组 协作 顺序 并行 主管 调度 评审 协调者 成员 编排 轨迹',
  mcp: 'mcp 连接器 服务器 connector 工具',
  skills: '技能 skill 导入 市场 官方',
  experts:
    '专家 expert 角色 子代理 参数 步数 思考预算 工具输出 bash 超时 自动修复 续写 委派 事实 会话保留 记忆固化 人格 系统提示词 可读目录 回调 json 原始配置 配置文档',
  'rules-memory': '规则 记忆 AGENTS.md MEMORY.md 注入',
  evolution: '进化 反思 缺陷 草稿 趋势',
  diagnostics: '诊断 用量 日志 token 费用 健康检查 导出',
  inference:
    '推理 加速 GPU 卸载 显存 KV 量化 flash attention 预热 卸载 驻留 基准 回合预算 token 费用 时长 上下文压缩 保留比例',
  monitor:
    '任务监控 监控 固定 浮动 悬浮 默认展示 进度 上下文 回顾 目标 计划 执行 活动 子智能体 后台 进程 侧边 聊天 技能 mcp 产出 网页 来源 知识 记忆 更新 演示 画面 开关',
  hooks: '钩子 hook webhook 命令 触发 事件 任务完成 定时 自动 执行 密钥 bearer 本地',
  coding: '编码 git 分支 前缀 强制推送 force push lease 工作区 worktree 索引 安全 扫描 修复 提交',
  advanced: '高级 网络 白名单 电脑操作 computer use 网络运维 故障转移 容灾 负载均衡 重试 出厂'
}

export function sectionsForPage(page: 'settings' | 'extensions' | undefined): SettingsSectionEntry[] {
  return page === 'extensions' ? EXTENSION_SECTIONS : SETTINGS_SECTIONS
}

/** 空关键词返回全部；否则按分区名或关键词命中。 */
export function filterSections(sections: SettingsSectionEntry[], keyword: string): SettingsSectionEntry[] {
  const needle = keyword.trim().toLowerCase()
  if (!needle) return sections
  return sections.filter(
    (item) => item.label.toLowerCase().includes(needle) || SECTION_KEYWORDS[item.id]?.toLowerCase().includes(needle)
  )
}

/**
 * 外部传入的分区归一化：扩展中心只允许三个类目，普通设置页缺省回「常规」。
 */
export function normalizeSection(
  page: 'settings' | 'extensions' | undefined,
  value?: SettingsSection
): SettingsSection {
  if (page === 'extensions') {
    return value === 'skills' || value === 'experts' ? value : 'mcp'
  }
  return value ?? 'general'
}
