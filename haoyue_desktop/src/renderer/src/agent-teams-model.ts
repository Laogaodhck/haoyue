import type { TeamDefinition, TeamMember, TeamRun } from './types'

/// 智能体团体的编辑模型与共享常量：草稿结构、下拉选项、草稿 ↔ 提交载荷、
/// 保存前校验，以及成员/状态文案。面板与各子组件共用这一份，避免选项与校验漂移。

export interface DraftMember {
  id: string
  name: string
  role: string
  responsibility: string
  model: string
  expertId: string
  tools: string[]
  enabled: boolean
}

export interface TeamDraft {
  name: string
  description: string
  mode: TeamDefinition['mode']
  coordinatorId: string
  enabled: boolean
  maxRounds: number
  timeoutSeconds: number
  maxRetries: number
  failureStrategy: TeamDefinition['failureStrategy']
  members: DraftMember[]
}

export const MODE_OPTIONS = [
  { value: 'sequential', label: '顺序执行', description: '按成员顺序执行，上游结论作为下游上下文' },
  { value: 'parallel', label: '并行执行', description: '所有成员同时执行，结果汇总' },
  { value: 'supervisor', label: '主管调度', description: '协调者分派 → 成员执行 → 协调者汇总，按轮次推进' },
  { value: 'review', label: '评审制', description: '执行者产出 → 审核者评审，未通过带反馈重做' }
]

export const FAILURE_OPTIONS = [
  { value: 'stop', label: '立即停止', description: '任一成员失败即终止整次运行' },
  { value: 'continue', label: '跳过继续', description: '失败成员跳过，其余成员继续' },
  { value: 'fallback', label: '降级汇总', description: '继续执行，并在结论中标注降级运行' }
]

export const TOOL_OPTIONS = [
  { name: 'read_file', label: '读取文件' },
  { name: 'write_file', label: '写入文件' },
  { name: 'edit_file', label: '编辑文件' },
  { name: 'list_dir', label: '列目录' },
  { name: 'glob', label: '文件匹配' },
  { name: 'grep', label: '内容搜索' },
  { name: 'bash', label: 'Bash' },
  { name: 'terminal', label: '终端' },
  { name: 'web_search', label: '网页搜索' },
  { name: 'web_fetch', label: '网页抓取' },
  { name: 'knowledge_search', label: '知识检索' },
  { name: 'fact_search', label: '事实检索' },
  { name: 'update_plan', label: '更新计划' },
  { name: 'browser', label: '浏览器' }
]

export function nextMemberId(): string {
  return `member-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`
}

export function blankMember(): DraftMember {
  return {
    id: nextMemberId(),
    name: '',
    role: '',
    responsibility: '',
    model: '',
    expertId: '',
    tools: [],
    enabled: true
  }
}

export function blankDraft(): TeamDraft {
  return {
    name: '',
    description: '',
    mode: 'sequential',
    coordinatorId: '',
    enabled: true,
    maxRounds: 3,
    timeoutSeconds: 300,
    maxRetries: 1,
    failureStrategy: 'stop',
    members: [blankMember(), blankMember()]
  }
}

export function draftFromTeam(team: TeamDefinition): TeamDraft {
  return {
    name: team.name,
    description: team.description,
    mode: team.mode,
    coordinatorId: team.coordinatorId ?? '',
    enabled: team.enabled,
    maxRounds: team.maxRounds,
    timeoutSeconds: team.timeoutSeconds,
    maxRetries: team.maxRetries,
    failureStrategy: team.failureStrategy,
    members: team.members.map((member) => ({
      id: member.id,
      name: member.name,
      role: member.role,
      responsibility: member.responsibility,
      model: member.model ?? '',
      expertId: member.expertId ?? '',
      tools: [...member.tools],
      enabled: member.enabled
    }))
  }
}

/** 只有填了名称或角色的成员才算数，空行在保存时直接丢弃。 */
export function draftMembers(draft: TeamDraft): DraftMember[] {
  return draft.members.filter((member) => member.name.trim() || member.role.trim())
}

/** 保存前校验：返回首个错误文案，null 表示可以提交。 */
export function validateDraft(draft: TeamDraft): string | null {
  const members = draftMembers(draft)
  if (!draft.name.trim()) return '团体名称不能为空'
  if (members.length === 0) return '至少需要一个成员'
  const enabledMembers = members.filter((member) => member.enabled)
  if (enabledMembers.length === 0) return '至少需要一个启用成员'
  if (
    (draft.mode === 'supervisor' || draft.mode === 'review') &&
    !enabledMembers.some((member) => member.id === draft.coordinatorId)
  ) {
    return `${draft.mode === 'supervisor' ? '主管调度' : '评审制'}需要指定一位启用成员作为协调者`
  }
  if (draft.mode === 'review' && enabledMembers.length < 2) {
    return '评审制至少需要执行者与审核者两个启用成员'
  }
  return null
}

/** 编辑器提交的 `team.save` 载荷；id 存在即原地更新。 */
export function draftPayload(
  draft: TeamDraft,
  workspacePath: string | undefined,
  id?: string
): Record<string, unknown> {
  const payload: Record<string, unknown> = {
    ...(workspacePath ? { workspace: workspacePath } : {}),
    name: draft.name.trim(),
    description: draft.description.trim(),
    mode: draft.mode,
    coordinatorId: draft.coordinatorId || undefined,
    enabled: draft.enabled,
    maxRounds: Math.min(10, Math.max(1, Number(draft.maxRounds) || 3)),
    timeoutSeconds: Math.min(1800, Math.max(30, Number(draft.timeoutSeconds) || 300)),
    maxRetries: Math.min(3, Math.max(0, Number(draft.maxRetries) || 0)),
    failureStrategy: draft.failureStrategy,
    members: draftMembers(draft).map((member) => ({
      id: member.id || undefined,
      name: member.name.trim() || member.role.trim(),
      role: member.role.trim(),
      responsibility: member.responsibility.trim(),
      model: member.model || undefined,
      expertId: member.expertId || undefined,
      tools: member.tools,
      enabled: member.enabled
    }))
  }
  if (id) payload.id = id
  return payload
}

/** 列表上的启用开关沿用同一份载荷形状。 */
export function teamPayload(
  team: TeamDefinition,
  workspacePath: string | undefined,
  enabled: boolean
): Record<string, unknown> {
  return {
    ...(workspacePath ? { workspace: workspacePath } : {}),
    id: team.id,
    name: team.name,
    description: team.description,
    mode: team.mode,
    coordinatorId: team.coordinatorId ?? undefined,
    enabled,
    maxRounds: team.maxRounds,
    timeoutSeconds: team.timeoutSeconds,
    maxRetries: team.maxRetries,
    failureStrategy: team.failureStrategy,
    members: team.members.map((member) => ({
      id: member.id,
      name: member.name,
      role: member.role,
      responsibility: member.responsibility,
      model: member.model || undefined,
      expertId: member.expertId || undefined,
      tools: member.tools,
      enabled: member.enabled
    }))
  }
}

export function memberName(member: TeamMember | undefined): string {
  return member ? member.name || member.role || member.id : '未知成员'
}

export function statusLabel(status: TeamRun['status']): string {
  return {
    running: '运行中',
    succeeded: '已完成',
    partial: '部分完成',
    failed: '失败',
    cancelled: '已取消'
  }[status]
}
