import { nextTick, type ComputedRef, type Ref } from 'vue'
import { daemonRequest } from './daemon-rpc'
import {
  createEmptyThread,
  hydrateMessages,
  makeId,
  normalizeReasoningLevel,
  samePath,
  sessionScope,
  sessionStats,
  type RuntimeSession,
  type RuntimeWorkspace
} from './app-helpers'
import { branchKeepCount, branchTitleOf, buildBranchThread } from './conversation-view'
import {
  loadEarlierMessages as loadEarlierMessagesFromStore,
  reloadThreadSession as reloadThreadSessionFromStore,
  SESSION_PAGE_SIZE
} from './session-sync'
import { openBackgroundTaskSession, openSessionHit, type SessionOpenerDeps } from './session-opener'
import type { ChatMessage, FileAttachment, ImageAttachment, ProjectItem, SessionSearchHit, ThreadItem } from './types'
import type { DaemonState } from '../../shared/ipc'

export type AppPage =
  'main' | 'settings' | 'extensions' | 'archived' | 'scheduled' | 'knowledge' | 'rules-memory' | 'assets'
import type { createViewHistory } from './view-history'

export interface ComposerHandle {
  focus(): void
  setValue(value: string): void
  populate(text: string, images?: ImageAttachment[], files?: FileAttachment[]): void
}

interface ComposerDraftLike {
  text: string
  images?: ImageAttachment[]
  files?: FileAttachment[]
}

export interface ThreadNavigationDeps {
  threads: Ref<ThreadItem[]>
  projects: Ref<ProjectItem[]>
  activeThread: ComputedRef<ThreadItem | undefined>
  activeThreadId: Ref<string>
  selectedProjectId: Ref<string>
  activePage: Ref<AppPage>
  runtimeWorkspacePath: Ref<string>
  mode: Ref<string>
  daemonState: Ref<DaemonState>
  conversationSelectionToken: { value: number }
  conversationLoading: Ref<boolean>
  conversationLoadError: Ref<string>
  composerDrafts: Map<string, ComposerDraftLike>
  composer: Ref<ComposerHandle | null>
  viewHistory: ReturnType<typeof createViewHistory>
  conversationScroll: { clearHeights(): void }
  conversationScrollTop: Ref<number>
  saveScrollPosition: (threadId: string, top: number) => void
  readScrollPosition: (threadId: string) => number
  autoFollowConversation: Ref<boolean>
  scrollArea: Ref<HTMLElement | null>
  scrollToBottom: (force?: boolean, immediate?: boolean) => Promise<void>
  sessionSyncContext: { daemonState: Ref<DaemonState>; threads: Ref<ThreadItem[]> }
  activeProject: ComputedRef<ProjectItem | undefined>
  saveComposerDraft: (threadId?: string) => void
  saveProject: (project: ProjectItem) => Promise<unknown>
  expertLabelFor: (id: string) => Promise<string>
  closePage: () => void
}

/** 会话切换、新建任务、分叉与懒加载分页：从 App.vue 抽出的导航逻辑。 */
export function createThreadNavigation(deps: ThreadNavigationDeps) {
  const {
    threads,
    projects,
    activeThread,
    activeThreadId,
    selectedProjectId,
    activePage,
    runtimeWorkspacePath,
    mode,
    daemonState,
    conversationSelectionToken,
    conversationLoading,
    conversationLoadError,
    composerDrafts,
    composer,
    viewHistory,
    conversationScroll,
    conversationScrollTop,
    saveScrollPosition,
    readScrollPosition,
    autoFollowConversation,
    scrollArea,
    scrollToBottom,
    sessionSyncContext,
    activeProject,
    saveComposerDraft,
    saveProject,
    expertLabelFor,
    closePage
  } = deps

  function newTask(projectId?: string): void {
    const project = projectId ? projects.value.find((item) => item.id === projectId) : undefined
    if (projectId && !project) return
    // 当前任务已是「未开始的新任务」且目标作用域一致时直接复用，避免连点堆积空线程。
    const current = activeThread.value
    if (
      current &&
      !current.sessionId &&
      !current.running &&
      current.messages.length === 0 &&
      (current.projectId ?? undefined) === (project?.id ?? undefined) &&
      current.id === activeThreadId.value
    ) {
      selectedProjectId.value = project?.id ?? ''
      void nextTick(() => composer.value?.focus())
      return
    }
    // 先把当前输入框内容归档为旧任务草稿，再清空输入框，避免文字归属到新任务。
    saveComposerDraft(current?.id)
    composer.value?.setValue('')
    const thread = createEmptyThread(project?.id)
    threads.value.unshift(thread)
    selectedProjectId.value = project?.id ?? ''
    activeThreadId.value = thread.id
    // Invalidate an in-flight session read for the previously selected task.
    conversationSelectionToken.value++
    conversationLoading.value = false
    conversationLoadError.value = ''
    void nextTick(() => composer.value?.focus())
  }

  async function branchFromMessage(message: ChatMessage): Promise<void> {
    const currentThread = activeThread.value
    if (!currentThread) return
    const messageIndex = currentThread.messages.findIndex((m) => m.id === message.id)
    if (messageIndex < 0) return

    const project = projects.value.find((item) => item.id === currentThread.projectId)
    const branchTitle = branchTitleOf(currentThread.title)
    let newSessionId: string | undefined
    if (currentThread.sessionId && daemonState.value.connected) {
      // 后端按会话原始行序分叉：只有携带持久化行号后缀的消息才能安全分叉。
      const keepCount = branchKeepCount(message.id)
      if (keepCount === null) {
        void window.haoyue?.notify?.('无法分叉', '该消息尚未与后端会话同步，请等待会话加载完成后重试。')
        return
      }
      try {
        const response = await daemonRequest('session.fork', {
          id: currentThread.sessionId,
          ...sessionScope(currentThread, project),
          keepCount,
          title: branchTitle
        })
        const data = JSON.parse(response.data) as { id: string }
        newSessionId = data.id
      } catch (err) {
        // 分叉失败时不得本地伪造分支（会出现前端有历史、后端无会话的幽灵任务）。
        void window.haoyue?.notify?.('分叉失败', err instanceof Error ? err.message : String(err))
        return
      }
    }

    const newThread = buildBranchThread({
      currentThread,
      messageIndex,
      project,
      newSessionId,
      branchTitle,
      nextId: makeId
    })
    threads.value.unshift(newThread)
    await selectThread(newThread.id)
    void nextTick(() => composer.value?.focus())
  }

  async function ensureRuntimeProject(project: ProjectItem): Promise<void> {
    if (samePath(runtimeWorkspacePath.value, project.path)) return
    const response = await daemonRequest('workspace.open', { path: project.path })
    const opened = JSON.parse(response.data) as RuntimeWorkspace
    project.path = opened.path
    project.name = opened.name || project.name
    await saveProject(project)
    runtimeWorkspacePath.value = opened.path
    mode.value = opened.mode
  }

  async function reloadThreadSession(thread: ThreadItem, project?: ProjectItem): Promise<void> {
    await reloadThreadSessionFromStore(sessionSyncContext, thread, project)
  }

  /** 向前翻页并把视口锚回原来那条消息：前插会让旧内容整体下移。 */
  async function loadEarlier(): Promise<void> {
    const thread = activeThread.value
    if (!thread) return
    const element = scrollArea.value
    const heightBefore = element?.scrollHeight ?? 0
    const topBefore = element?.scrollTop ?? 0
    await loadEarlierMessagesFromStore(sessionSyncContext, thread, activeProject.value)
    await nextTick()
    const delta = (element?.scrollHeight ?? 0) - heightBefore
    if (element && delta > 0) element.scrollTop = topBefore + delta
  }

  async function selectThread(id: string, fromHistory = false): Promise<void> {
    const thread = threads.value.find((item) => item.id === id)
    if (!thread) return
    // 记录浏览历史（后退/前进用）。历史内部跳转不再入栈，否则会截断前进分支。
    if (!fromHistory) viewHistory.record(id)
    if (activeThread.value) saveComposerDraft(activeThread.value.id)
    // 1.6 切走前记住阅读位；任务切换同时释放虚拟列表高度缓存（否则内存单调增长）。
    if (activeThread.value) saveScrollPosition(activeThread.value.id, conversationScrollTop.value)
    conversationScroll.clearHeights()
    const project = projects.value.find((item) => item.id === thread.projectId)
    if (thread.projectId && !project) return
    const selectionToken = ++conversationSelectionToken.value
    const needsLoad = Boolean(thread.sessionId && (!thread.sessionLoaded || !thread.running))
    activeThreadId.value = id
    activePage.value = 'main'
    selectedProjectId.value = project?.id ?? ''
    conversationLoadError.value = ''

    if (needsLoad && !daemonState.value.connected) {
      conversationLoading.value = false
      conversationLoadError.value = '未连接到 Haoyue Runtime，请检查运行时状态或点击重试。'
      return
    }

    conversationLoading.value = needsLoad
    try {
      if (project) await ensureRuntimeProject(project)
      const scope = sessionScope(thread, project)
      if (thread.sessionId && (!thread.sessionLoaded || !thread.running)) {
        const response = await daemonRequest('session.get', {
          id: thread.sessionId,
          limit: SESSION_PAGE_SIZE,
          ...scope
        })
        if (selectionToken !== conversationSelectionToken.value) return
        // 让出事件循环，确保骨架屏平滑渲染、侧栏点击与拖拽无卡顿
        await new Promise((resolve) => setTimeout(resolve, 0))
        if (selectionToken !== conversationSelectionToken.value) return

        const saved = JSON.parse(response.data) as RuntimeSession
        const offset = saved.firstIndex ?? 0
        thread.messages = hydrateMessages(saved, offset)
        thread.sessionLoaded = true
        thread.sessionTotal = saved.total ?? thread.messages.length
        thread.sessionFirstIndex = offset
        thread.sessionHasMore = Boolean(saved.hasMore)
        thread.title = saved.title || thread.title
        thread.archived = Boolean(saved.archived)
        thread.reasoningLevel = normalizeReasoningLevel(saved.reasoningLevel)
        thread.networkEnabled = saved.networkEnabled ?? true
        thread.expertId = saved.expertId || undefined
        if (saved.expertId)
          void expertLabelFor(saved.expertId).then((label) => {
            thread.expertLabel = label
          })
        else thread.expertLabel = undefined
        thread.stats = sessionStats(saved)
      }
    } catch (error) {
      thread.sessionLoaded = false
      if (selectionToken === conversationSelectionToken.value) {
        conversationLoadError.value =
          error instanceof Error ? error.message : '无法读取此会话，请检查 Runtime 连接后重试。'
      }
    } finally {
      if (selectionToken === conversationSelectionToken.value) {
        conversationLoading.value = false
      }
    }
    if (selectionToken !== conversationSelectionToken.value) return
    // 无条件按目标任务的草稿回填（无草稿则清空），附件与文字一起恢复，避免上一个任务
    // 的输入串扰到当前任务，也不再出现「切个任务附件就没了」的静默丢失（H5）。
    const draft = composerDrafts.get(thread.id)
    composer.value?.populate(draft?.text ?? '', draft?.images, draft?.files)
    // 1.6 阅读位恢复：有记忆时回到原位置（原值直存，偏差 <1px）而不是无条件回底。
    const restoreTop = readScrollPosition(thread.id)
    if (restoreTop > 0) {
      autoFollowConversation.value = false
      await nextTick()
      if (scrollArea.value) scrollArea.value.scrollTop = restoreTop
    } else {
      autoFollowConversation.value = true
      await scrollToBottom(false, true)
    }
  }

  async function goBack(): Promise<void> {
    const target = viewHistory.back()
    if (target) await selectThread(target, true)
  }

  async function goForward(): Promise<void> {
    const target = viewHistory.forward()
    if (target) await selectThread(target, true)
  }

  const sessionOpenerDeps = (): SessionOpenerDeps => ({
    threads: threads.value,
    projects: projects.value,
    select: (threadId) => selectThread(threadId),
    notify: (title, body) => {
      void window.haoyue?.notify?.(title, body)
    }
  })

  /** 后台任务面板「打开对应会话」。 */
  async function openTaskSession(payload: { sessionId: string; workspace?: string }): Promise<void> {
    await openBackgroundTaskSession(payload, sessionOpenerDeps())
  }

  /** 计划任务「打开本次会话」：先退回主视图，再按 sessionId 载入。 */
  async function openScheduledRunSession(payload: { sessionId: string; workspace?: string }): Promise<void> {
    closePage()
    await openTaskSession(payload)
  }

  // 跨会话检索命中：本地列表没有该会话（未加载项目或已归档）时重建懒加载条目（见 session-opener.ts）。
  async function openSearchSession(hit: SessionSearchHit): Promise<void> {
    await openSessionHit(hit, sessionOpenerDeps())
  }

  return {
    newTask,
    branchFromMessage,
    ensureRuntimeProject,
    reloadThreadSession,
    loadEarlier,
    selectThread,
    goBack,
    goForward,
    openTaskSession,
    openScheduledRunSession,
    openSearchSession
  }
}
