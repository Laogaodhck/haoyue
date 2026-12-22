import type { Ref } from 'vue'
import { daemonRequest } from './daemon-rpc'
import {
  formatPromptWithFiles,
  formatTurnFailure,
  makeId,
  plainImages,
  sessionScope,
  updateThreadTitle
} from './app-helpers'
import { finalizeAssistantBubbles, preserveTruncatedVersions } from './conversation-state'
import { ReasoningLevel } from './types'
import type { ChatMessage, FileAttachment, ImageAttachment, ProjectItem, ThreadItem } from './types'

export interface RunMessageTurnDeps {
  projects: Ref<ProjectItem[]>
  activeThreadId: Ref<string>
  autoFollowConversation: Ref<boolean>
  scrollToBottom: (force?: boolean, immediate?: boolean) => Promise<void>
  ensureRuntimeProject: (project: ProjectItem) => Promise<void>
  rememberFinishedRequest: (thread: ThreadItem, requestId: number) => void
  reloadThreadSession: (thread: ThreadItem, project?: ProjectItem) => Promise<void>
  scheduleQueuedDrain: (thread: ThreadItem) => void
  chatFirstEventTimeoutMs: number
}

/** 单个 QA 回合的执行器：建会话、发 chat、收尾与错误呈现（依赖注入便于单测）。 */
export function createRunMessageTurn(deps: RunMessageTurnDeps) {
  const {
    projects,
    activeThreadId,
    autoFollowConversation,
    scrollToBottom,
    ensureRuntimeProject,
    rememberFinishedRequest,
    reloadThreadSession,
    scheduleQueuedDrain,
    chatFirstEventTimeoutMs
  } = deps

  return async function runMessageTurn(
    thread: ThreadItem,
    content: string,
    images: ImageAttachment[],
    files?: FileAttachment[]
  ): Promise<void> {
    const project = projects.value.find((item) => item.id === thread.projectId)
    if ((thread.projectId && !project) || thread.archived || thread.running) return
    const reasoningLevel = thread.reasoningLevel ?? ReasoningLevel.High
    const turnToken = makeId()

    const userMessage: ChatMessage = {
      id: makeId(),
      role: 'user',
      content,
      images,
      files,
      createdAt: Date.now()
    }
    const assistant: ChatMessage = {
      id: makeId(),
      role: 'assistant',
      content: '',
      thinking: '',
      tools: [],
      state: 'thinking',
      createdAt: Date.now()
    }
    thread.messages.push(userMessage, assistant)
    thread.updatedAt = Date.now()
    const titlePrompt =
      content.trim() ||
      (files?.length ? `处理文件：${files.map((f) => f.name).join('、')}` : '') ||
      `查看图片：${images.map((image) => image.name).join('、')}`
    const titleChanged = updateThreadTitle(thread, titlePrompt)
    thread.running = true
    thread.activeTurnToken = turnToken
    thread.assistantId = assistant.id
    thread.requestId = undefined
    let terminalAssistant = assistant
    autoFollowConversation.value = true
    await scrollToBottom(true, true)

    try {
      if (project) await ensureRuntimeProject(project)
      const scope = sessionScope(thread, project)
      let sessionCreated = false
      if (!thread.sessionId) {
        const sessionResponse = await daemonRequest('session.new', {
          ...scope,
          reasoningLevel,
          networkEnabled: thread.networkEnabled ?? true,
          ...(thread.expertId ? { expertId: thread.expertId } : {})
        })
        thread.sessionId = sessionResponse.data
        thread.sessionLoaded = true
        sessionCreated = true
      }
      if (sessionCreated || titleChanged) {
        await daemonRequest('session.update', {
          id: thread.sessionId,
          ...scope,
          title: thread.title
        })
      }
      const daemonPrompt = formatPromptWithFiles(content, files)
      const response = await daemonRequest(
        'chat',
        {
          message: daemonPrompt,
          images: plainImages(images),
          sessionId: thread.sessionId,
          reasoningLevel,
          ...(thread.expertId ? { expertId: thread.expertId } : {}),
          ...scope
        },
        { timeoutMs: chatFirstEventTimeoutMs }
      )
      rememberFinishedRequest(thread, response.id)
      const finalAssistant = thread.messages.findLast((item) => item.role === 'assistant') ?? assistant
      terminalAssistant = finalAssistant
      if (finalAssistant.state !== 'error') {
        finalAssistant.state = 'done'
        // Streamed delta events can lose the IPC race to the request's terminal
        // response, leaving the bubble empty even though the daemon finished.
        // Fall back to the latest assistant bubble: a mid-turn model step or steer
        // may have superseded the original placeholder captured above.
        if (!finalAssistant.content && response.data) finalAssistant.content = response.data
      }
    } catch (error) {
      const failedAssistant = thread.messages.findLast((item) => item.role === 'assistant') ?? assistant
      terminalAssistant = failedAssistant
      failedAssistant.state = 'error'
      // 一条文案不能说清三种事：后台没起来、后台起了但迟迟不回第一个字、请求被拒。
      // 以前全写成「无法连接 Haoyue Daemon」，用户照着提示去重启后台反而弄坏正在加载的回合。
      const failure = formatTurnFailure(error)
      failedAssistant.errorDetail = failure.detail
      if (!failedAssistant.content) {
        // 详情同时进 content：重开会话后只剩纯文本，「查看技术详情」靠它复原。
        failedAssistant.content = failure.content
      }
    } finally {
      // A terminal event may already have started the next queued turn. Do not let
      // this older request clear that newer turn's state.
      if (thread.activeTurnToken === turnToken) {
        // Belt-and-braces: finalize every leftover "..." placeholder when this turn
        // settles. The captured assistant can be a stale bubble (a mid-turn steer
        // created a fresh one) and the terminal event itself may have been dropped
        // by the finished-request guard, so walk all messages instead of one.
        finalizeAssistantBubbles(thread.messages, terminalAssistant.state === 'error' ? 'error' : 'done')
        thread.activeTurnToken = undefined
        thread.running = false
        thread.requestId = undefined
        thread.assistantId = undefined
        if (thread.sessionId && terminalAssistant.state !== 'error') {
          await reloadThreadSession(thread, project).catch(() => undefined)
        }
        if (thread.id === activeThreadId.value) await scrollToBottom(true)
        scheduleQueuedDrain(thread)
      }
    }
  }
}
export interface RegenerateMessageDeps {
  activeThread: { value: ThreadItem | undefined }
  projects: Ref<ProjectItem[]>
  resumeThreadIfArchived: (thread: ThreadItem) => Promise<boolean>
  sendMessage: (content: string, images: ImageAttachment[], files?: FileAttachment[]) => Promise<void>
}

/** 从指定消息所属用户提示重新生成：先截断后端会话并保留被替换回复为历史版本。 */
export async function regenerateMessage(message: ChatMessage, deps: RegenerateMessageDeps): Promise<void> {
  const { activeThread, projects, resumeThreadIfArchived, sendMessage } = deps
  const thread = activeThread.value
  if (!thread || thread.running || !thread.sessionId) return
  if (!(await resumeThreadIfArchived(thread))) return
  const index = thread.messages.findIndex((item) => item.id === message.id)
  if (index < 0) return
  // Re-run the turn from its user prompt: keep history through that prompt, then resend it.
  let promptIndex = -1
  for (let i = index; i >= 0; i--) {
    if (thread.messages[i]?.role === 'user') {
      promptIndex = i
      break
    }
  }
  if (promptIndex < 0) return
  const promptMessage = thread.messages[promptIndex]
  const prompt = promptMessage?.content ?? ''
  const project = projects.value.find((item) => item.id === thread.projectId)
  // 后端 session.truncate 按会话原始行序截断；本地合并视图（tool 行并入 assistant 气泡）
  // 的索引与原始行号存在偏移，只有持久化消息 id 的后缀才携带权威行号。无法解析时中止，
  // 绝不用本地猜测值截断，否则会造成会话历史错乱。
  const match = promptMessage ? /^.*:(\d+)$/.exec(promptMessage.id) : null
  if (!match?.[1]) {
    void window.haoyue?.notify?.('无法重新生成', '该消息尚未与后端会话同步，请等待会话加载完成后重试。')
    return
  }
  const keepCount = parseInt(match[1], 10) + 1
  try {
    await daemonRequest('session.truncate', {
      id: thread.sessionId,
      ...sessionScope(thread, project),
      keepCount
    })
  } catch (err) {
    void window.haoyue?.notify?.('无法重新生成', `会话截断失败：${err instanceof Error ? err.message : String(err)}`)
    return
  }
  // 1.2 截断视图前保留被替换回复为会话内历史版本（可从 user 气泡「恢复历史回答」取回）。
  preserveTruncatedVersions(thread, promptIndex + 1, 'regenerate')
  thread.messages = thread.messages.slice(0, promptIndex + 1)
  thread.phase = undefined
  await sendMessage(prompt, [])
}
