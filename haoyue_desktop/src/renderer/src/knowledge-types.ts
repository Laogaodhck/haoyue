/// 知识中心的数据形状与共享选项：daemon 的 knowledge.* 接口返回结构集中在这里，
/// 组合式与页面共用同一套类型，避免各自声明后漂移。

/** 知识条目（含笔记本/来源归属），由 daemon 的 knowledge.* 接口返回。 */
export interface KnowledgeEntry {
  id: number
  title: string
  content: string
  tags?: string | null
  createdAt: string
  updatedAt: string
  notebookId?: number
  notebookName?: string | null
  sourceId?: number | null
  sourceTitle?: string | null
  sourceKind?: string | null
  sourceLocator?: string | null
  chunkOrdinal?: number | null
}

export interface KnowledgePayload {
  workspace: string
  isGlobal: boolean
  count: number
  entries: KnowledgeEntry[]
  /** 仅 knowledge.retrieve 返回：本轮排序是否真的用上了语义通道。 */
  semantic?: SemanticState
}

export interface KnowledgeNotebook {
  id: number
  name: string
  description?: string | null
  isDefault: boolean
  entryCount: number
  sourceCount: number
  createdAt: string
  updatedAt: string
}

export interface NotebooksPayload {
  workspace: string
  isGlobal: boolean
  count: number
  notebooks: KnowledgeNotebook[]
}

export type SourceKind = 'text' | 'url' | 'file'

export interface KnowledgeSource {
  id: number
  notebookId: number
  kind: SourceKind
  title: string
  locator?: string | null
  chunkCount: number
  charCount: number
  createdAt: string
  updatedAt: string
  content?: string
}

export interface SourcesPayload {
  workspace: string
  isGlobal: boolean
  notebookId: number
  count: number
  sources: KnowledgeSource[]
}

export interface SourceReadPayload {
  workspace: string
  isGlobal: boolean
  source: KnowledgeSource
}

export interface SourceActionPayload {
  workspace: string
  isGlobal: boolean
  notebookId: number
  source?: KnowledgeSource
  entries: number
}

export interface ImportPayload extends KnowledgePayload {
  importedFiles: number
  importedEntries: number
}

export interface TagCount {
  tag: string
  count: number
}

export interface TagsPayload {
  workspace: string
  isGlobal: boolean
  total: number
  tags: TagCount[]
}

export interface ExportPayload {
  workspace: string
  isGlobal: boolean
  count: number
  markdown: string
}

export interface SynonymsPayload {
  path: string
  exists: boolean
  content: string
}

/**
 * 语义索引状态。`knowledge.semantic.status` 与检索响应里的 `semantic` 节点共用这套字段，
 * 后者额外带 embeddedNow/degraded/error（本次检索的实际降级原因）。
 */
export interface SemanticState {
  enabled: boolean
  model?: string | null
  total: number
  embedded: number
  pending: number
  embeddedNow?: number
  degraded?: boolean
  reason?: string | null
  error?: string | null
}

export interface SemanticBuildPayload {
  embedded: number
  failed: number
  total: number
  pending: number
  model?: string | null
  error?: string | null
}

export const SCOPE_OPTIONS = [
  { value: 'workspace', label: '当前工作区', description: '仅此工作区可用' },
  { value: 'global', label: '全局', description: '跨工作区共享' }
]

export const SORT_OPTIONS = [
  { value: 'updated', label: '按更新时间' },
  { value: 'created', label: '按创建时间' },
  { value: 'title', label: '按标题' }
]

export const CONTENT_LIMIT = 8000
/** 来源预览最多取回的字符数；完整正文靠后续窗口化读取按需扩量。 */
export const SOURCE_PREVIEW_CHARS = 4000

/**
 * 组合式之间共享的运行通道：范围参数、RPC、消息通道，以及各区块的加载函数。
 * 页面在 setup 里组装一次；加载函数是后绑定的（`Object.assign`），
 * 这样 notebooks/sources/semantic 之间可以互相触发刷新而不形成循环导入。
 */
export interface KnowledgeLinks {
  scopeParams: () => Record<string, unknown>
  requestJson: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
  requestJsonWithTimeout: <T>(method: string, params: Record<string, unknown>, timeoutMs: number) => Promise<T>
  fail: (reason: unknown) => void
  say: (message: string) => void
  loadEntries: () => Promise<void>
  loadTags: () => Promise<void>
  loadNotebooks: () => Promise<void>
  loadSources: () => Promise<void>
  loadSemantic: () => Promise<void>
  /** 写入后刷新列表：有搜索词时清空（会触发重载），否则直接重载。 */
  reloadAfterWrite: () => Promise<void>
}

/** 把异常统一成展示文案。 */
export function errorText(reason: unknown): string {
  return reason instanceof Error ? reason.message : String(reason)
}
