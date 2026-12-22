import { computed, ref, watch, type Ref } from 'vue'
import { confirmAction } from './confirmation'
import {
  CONTENT_LIMIT,
  type ExportPayload,
  type KnowledgeEntry,
  type KnowledgeLinks,
  type KnowledgePayload,
  type TagCount,
  type TagsPayload
} from './knowledge-types'

/**
 * 知识中心的条目域：列表 / 检索 / 标签筛选 / 排序 / 增删改 / 导出。
 *
 * 与笔记本、来源、语义索引共用 `KnowledgeLinks` 通道；本组合式只负责「条目本身」，
 * 写入后的联动刷新（标签、笔记本计数、语义状态）通过 links 里的加载函数完成，
 * 避免把四个域再耦合在一起。
 */
export interface KnowledgeEntryOptions {
  /** 页面是否可见：不可见时不发检索请求，也不弹防抖。 */
  open: () => boolean
  scope: Ref<'workspace' | 'global'>
  activeNotebookId: Ref<number | null>
  /** 检索响应里的语义状态快照比状态接口更新，交给页面覆盖显示。 */
  onSemantic?: (semantic: NonNullable<KnowledgePayload['semantic']>) => void
}

export interface KnowledgeDraft {
  title: string
  content: string
  tags: string
}

export function useKnowledgeEntries(links: KnowledgeLinks, options: KnowledgeEntryOptions) {
  const entries = ref<KnowledgeEntry[]>([])
  const workspaceLabel = ref('')
  const loading = ref(false)
  const saving = ref(false)
  const error = ref('')
  const notice = ref('')
  const query = ref('')
  const sort = ref<'updated' | 'created' | 'title'>('updated')
  const expandedIds = ref(new Set<number>())
  /** null = 新增；数字 = 正在编辑的条目 id。 */
  const editingId = ref<number | null>(null)
  /** 表单显式开关：新增/编辑时为 true，避免清空表单后 v-if 失效。 */
  const showForm = ref(false)
  /** 表单草稿种子：每次 startCreate/startEdit 都换成新对象，表单组件据此重置本地副本。 */
  const draft = ref<KnowledgeDraft>({ title: '', content: '', tags: '' })

  // 标签面板：聚合当前范围的标签与计数，点击即精确筛选（不是子串搜索）。
  const tagCounts = ref<TagCount[]>([])
  const activeTag = ref('')
  const exporting = ref(false)

  const hasQuery = computed(() => query.value.trim().length > 0)

  /** 搜索词列表（空格分词），用于结果高亮与本地兜底过滤。 */
  const searchTerms = computed(() => query.value.trim().toLowerCase().split(/\s+/).filter(Boolean))

  /** 列表排序：默认按更新时间（与服务端顺序一致），也可按创建时间或标题。 */
  const sortedEntries = computed(() => {
    const list = [...entries.value]
    if (sort.value === 'title') {
      list.sort((a, b) => a.title.localeCompare(b.title, 'zh-Hans-CN'))
    } else {
      const key = sort.value === 'created' ? 'createdAt' : 'updatedAt'
      list.sort((a, b) => (b[key] ?? '').localeCompare(a[key] ?? ''))
    }
    return list
  })

  /** 当前检索/列取的笔记本限定参数：选中笔记本时只看它。 */
  function notebookParams(): Record<string, unknown> {
    return options.activeNotebookId.value !== null
      ? { notebookId: options.activeNotebookId.value, notebookIds: [options.activeNotebookId.value] }
      : {}
  }

  async function loadEntries(): Promise<void> {
    loading.value = true
    error.value = ''
    try {
      const tagParams = activeTag.value ? { tag: activeTag.value } : {}
      const payload = hasQuery.value
        ? await links.requestJson<KnowledgePayload>('knowledge.retrieve', {
            ...links.scopeParams(),
            query: query.value.trim(),
            limit: 50,
            ...tagParams,
            ...notebookParams()
          })
        : await links.requestJson<KnowledgePayload>('knowledge.list', {
            ...links.scopeParams(),
            ...tagParams,
            ...notebookParams()
          })
      entries.value = payload.entries
      workspaceLabel.value = payload.workspace
      // 检索响应自带的 semantic 节点比状态快照更准（含本次是否降级），有就覆盖。
      if (payload.semantic) options.onSemantic?.(payload.semantic)
    } catch (reason) {
      links.fail(reason)
    } finally {
      loading.value = false
    }
  }

  /** 标签聚合是辅助视图：加载失败静默降级为空，不打断主列表。 */
  async function loadTags(): Promise<void> {
    try {
      const payload = await links.requestJson<TagsPayload>('knowledge.tags', {
        ...links.scopeParams(),
        ...notebookParams()
      })
      tagCounts.value = payload.tags
    } catch {
      tagCounts.value = []
    }
  }

  /** 写入后刷新列表：有搜索词时清空（watcher 会重载），否则直接重载。 */
  async function reloadAfterWrite(): Promise<void> {
    if (query.value.trim()) query.value = ''
    else await loadEntries()
  }

  /** 点击标签：精确筛选该标签（再次点击取消），与服务端标签匹配语义一致。 */
  async function toggleTag(tag: string): Promise<void> {
    activeTag.value = activeTag.value === tag ? '' : tag
    expandedIds.value = new Set()
    await loadEntries()
  }

  function toggleExpanded(id: number): void {
    const next = new Set(expandedIds.value)
    if (next.has(id)) next.delete(id)
    else next.add(id)
    expandedIds.value = next
  }

  /** 输入即搜：350ms 防抖触发服务端语义检索；清空时立即恢复完整列表。 */
  let searchTimer: ReturnType<typeof setTimeout> | null = null
  watch(query, (next, previous) => {
    if (!options.open() || next === previous) return
    if (searchTimer) clearTimeout(searchTimer)
    if (!next.trim()) {
      void loadEntries()
      return
    }
    searchTimer = setTimeout(() => void loadEntries(), 350)
  })

  function clearSearch(): void {
    query.value = ''
  }

  // ---------------------------------------------------------------- highlighting

  function escapeHtml(text: string): string {
    return text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
  }

  /**
   * 高亮文本中的检索命中片段：先转义再包 mark，避免注入。
   * 命中判定与内容一样走小写包含（与服务端归一化近似的本地兜底）。
   */
  function highlightHtml(text: string): string {
    const escaped = escapeHtml(text)
    if (searchTerms.value.length === 0) return escaped
    let result = escaped
    for (const term of searchTerms.value) {
      if (!term) continue
      const safeTerm = escapeHtml(term).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      result = result.replace(new RegExp(safeTerm, 'gi'), (match) => `<mark>${match}</mark>`)
    }
    return result
  }

  function formatTime(iso: string): string {
    const time = new Date(iso)
    return Number.isNaN(time.getTime()) ? iso : time.toLocaleString()
  }

  // ---------------------------------------------------------------- entry form

  function startCreate(): void {
    editingId.value = null
    showForm.value = true
    draft.value = { title: '', content: '', tags: '' }
  }

  function startEdit(entry: KnowledgeEntry): void {
    editingId.value = entry.id
    showForm.value = true
    draft.value = { title: entry.title, content: entry.content, tags: entry.tags ?? '' }
    expandedIds.value = new Set([...expandedIds.value, entry.id])
  }

  function cancelEdit(): void {
    editingId.value = null
    showForm.value = false
  }

  async function saveForm(next: KnowledgeDraft): Promise<void> {
    if (saving.value) return
    if (!next.title.trim() || !next.content.trim() || next.content.length > CONTENT_LIMIT) return
    saving.value = true
    error.value = ''
    try {
      await links.requestJson<KnowledgePayload>('knowledge.save', {
        ...links.scopeParams(),
        // 编辑时带 id 原地更新（含改名），否则同标题编辑会分叉出新条目。
        ...(editingId.value !== null ? { id: editingId.value } : {}),
        // 新增到当前选中的笔记本；「全部知识」视图下交给服务端默认笔记本。
        ...(editingId.value === null && options.activeNotebookId.value !== null
          ? { notebookId: options.activeNotebookId.value }
          : {}),
        title: next.title.trim(),
        content: next.content.trim(),
        ...(next.tags.trim() ? { tags: next.tags.trim() } : {})
      })
      await links.reloadAfterWrite()
      editingId.value = null
      showForm.value = false
      await Promise.all([links.loadTags(), links.loadNotebooks(), links.loadSemantic()])
    } catch (reason) {
      links.fail(reason)
    } finally {
      saving.value = false
    }
  }

  async function removeEntry(entry: KnowledgeEntry): Promise<void> {
    const confirmed = await confirmAction({
      title: '删除知识条目',
      message: `确定删除「${entry.title}」？Agent 之后将无法再检索到这条知识。`,
      confirmLabel: '删除',
      danger: true
    })
    if (!confirmed) return
    error.value = ''
    try {
      await links.requestJson<KnowledgePayload>('knowledge.delete', { ...links.scopeParams(), id: entry.id })
      // 删除后统一重载：payload 是全量列表，不能覆盖当前可能的筛选视图。
      await links.reloadAfterWrite()
      await links.loadTags()
      // 被筛标签的最后一条被删时，清掉失效的筛选避免留下空列表。
      if (activeTag.value && !tagCounts.value.some((item) => item.tag === activeTag.value)) {
        activeTag.value = ''
        await loadEntries()
      }
      await Promise.all([links.loadNotebooks(), links.loadSemantic()])
    } catch (reason) {
      links.fail(reason)
    }
  }

  // ---------------------------------------------------------------- export

  function exportFileName(): string {
    const now = new Date()
    const pad = (value: number): string => String(value).padStart(2, '0')
    return `haoyue-knowledge-${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}-${pad(now.getHours())}${pad(now.getMinutes())}.md`
  }

  /** 导出当前范围为 Markdown：daemon 只渲染文本，落盘走桌面端保存对话框。 */
  async function exportKnowledge(): Promise<void> {
    if (exporting.value) return
    exporting.value = true
    error.value = ''
    try {
      const payload = await links.requestJson<ExportPayload>('knowledge.export', links.scopeParams())
      if (payload.count === 0) {
        notice.value = '当前范围还没有知识条目可导出'
        return
      }
      const path = await window.haoyue.saveTextFile(exportFileName(), payload.markdown)
      if (path) notice.value = `已导出 ${payload.count} 条知识到 ${path}`
    } catch (reason) {
      links.fail(reason)
    } finally {
      exporting.value = false
    }
  }

  /** 页面重新打开：清检索、筛选、展开态与表单，避免带上一次的中间状态。 */
  function reset(): void {
    query.value = ''
    activeTag.value = ''
    tagCounts.value = []
    expandedIds.value = new Set()
    notice.value = ''
    showForm.value = false
    editingId.value = null
    draft.value = { title: '', content: '', tags: '' }
  }

  return {
    entries,
    workspaceLabel,
    loading,
    saving,
    error,
    notice,
    query,
    sort,
    expandedIds,
    editingId,
    showForm,
    draft,
    tagCounts,
    activeTag,
    exporting,
    hasQuery,
    searchTerms,
    sortedEntries,
    loadEntries,
    loadTags,
    reloadAfterWrite,
    toggleTag,
    toggleExpanded,
    clearSearch,
    highlightHtml,
    formatTime,
    startCreate,
    startEdit,
    cancelEdit,
    saveForm,
    removeEntry,
    exportKnowledge,
    reset
  }
}

/** 标签串 → 去重后的标签列表（支持中英文逗号、分号分隔）。 */
export function splitEntryTags(tags: string | null | undefined): string[] {
  return (tags ?? '')
    .split(/[,，;；]/)
    .map((tag) => tag.trim())
    .filter(Boolean)
}
