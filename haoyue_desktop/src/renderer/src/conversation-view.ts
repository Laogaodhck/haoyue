import { computeTurnTaskSteps, type TaskStep } from './task-planner'
import { ReasoningLevel, type ChatMessage, type ProjectItem, type ThreadItem } from './types'

export interface ConversationItem {
  message: ChatMessage
  showFooter: boolean
}

/** 过滤内部截断占位消息，并标注每条助手消息是否显示尾部操作栏（运行中的回合与后续仍有助手消息时不显示）。 */
export function buildConversationItems(messages: ChatMessage[], isThreadRunning: boolean): ConversationItem[] {
  const visible = messages.filter((message) => !message.content?.startsWith('>>> [output truncated]'))
  const lastUserIndex = visible.findLastIndex((m) => m.role === 'user')

  return visible.map((message, index) => {
    let showFooter = false
    if (message.role === 'assistant' && Boolean(message.content?.trim())) {
      const inActiveRunningTurn = isThreadRunning && (lastUserIndex < 0 || index >= lastUserIndex)
      if (!inActiveRunningTurn) {
        let hasLaterAssistant = false
        for (let j = index + 1; j < visible.length; j++) {
          const next = visible[j]
          if (!next || next.role === 'user') break
          if (next.role === 'assistant') {
            hasLaterAssistant = true
            break
          }
        }
        showFooter = !hasLaterAssistant
      }
    }
    return { message, showFooter }
  })
}

/** 分支标题：原任务标题尚未带「(分支)」时追加后缀，已有分支再分叉不重复叠加。 */
export function branchTitleOf(title: string): string {
  return title.includes('分支') ? title : `${title} (分支)`
}

/**
 * 解析后端会话分叉要保留的行数：消息 id 以 `:<行号>` 结尾时返回「行号 + 1」，
 * 否则返回 null（该消息尚未与后端会话同步，调用方应提示等待加载完成）。
 */
export function branchKeepCount(messageId: string): number | null {
  const match = /^.*:(\d+)$/.exec(messageId)
  if (!match?.[1]) return null
  const parsed = Number.parseInt(match[1], 10)
  return Number.isFinite(parsed) ? parsed + 1 : null
}

export interface BranchThreadArgs {
  currentThread: ThreadItem
  messageIndex: number
  project?: ProjectItem
  newSessionId?: string
  branchTitle: string
  nextId: () => string
}

/** 构建分叉出的新任务：克隆到指定消息为止的历史（深拷贝可变字段），重置统计并生成稳定 id。 */
export function buildBranchThread(args: BranchThreadArgs): ThreadItem {
  const { currentThread, messageIndex, project, newSessionId, branchTitle, nextId } = args
  const clonedMessages: ChatMessage[] = currentThread.messages.slice(0, messageIndex + 1).map((m, idx) => ({
    ...m,
    id: newSessionId ? `${newSessionId}:${idx}` : nextId(),
    tools: m.tools?.map((t) => ({ ...t })),
    images: m.images ? [...m.images] : undefined,
    files: m.files ? [...m.files] : undefined,
    viewedImages: m.viewedImages ? [...m.viewedImages] : undefined,
    warnings: m.warnings ? [...m.warnings] : undefined
  }))
  const newThreadId = newSessionId
    ? project
      ? `${project.id}:session:${newSessionId}`
      : `global:session:${newSessionId}`
    : nextId()
  return {
    id: newThreadId,
    title: branchTitle,
    projectId: project?.id,
    updatedAt: Date.now(),
    messages: clonedMessages,
    sessionId: newSessionId,
    sessionLoaded: true,
    reasoningLevel: currentThread.reasoningLevel ?? ReasoningLevel.High,
    networkEnabled: currentThread.networkEnabled ?? true,
    archived: false,
    stats: {
      llmRounds: 0,
      executionSteps: 0,
      inputTokens: 0,
      outputTokens: 0,
      totalInputTokens: 0,
      cachedInputTokens: 0,
      outputElapsedMs: 0
    }
  }
}

/** 输入框上方计划条：仅取当前回合（最后一条用户消息之后）的 update_plan 调用。 */
export function buildActiveThreadSteps(thread: ThreadItem | undefined): TaskStep[] {
  if (!thread) return []
  const messages = thread.messages ?? []
  const lastUserIndex = messages.findLastIndex((m) => m.role === 'user')
  const turnAssistants = (lastUserIndex >= 0 ? messages.slice(lastUserIndex + 1) : messages).filter(
    (m) => m.role === 'assistant'
  )
  return computeTurnTaskSteps({
    turnAssistants,
    isTurnRunning: thread.running === true,
    customPlan: thread.customPlan
  })
}
