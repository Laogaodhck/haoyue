import type { Component } from 'vue'
import { reactive, ref, type Ref } from 'vue'
import { Link2, FileUp, FileText } from '@lucide/vue'
import { confirmAction } from './confirmation'
import {
  SOURCE_PREVIEW_CHARS,
  type ImportPayload,
  type KnowledgeLinks,
  type KnowledgeSource,
  type SourceActionPayload,
  type SourceReadPayload,
  type SourcesPayload,
  errorText
} from './knowledge-types'

/// 来源区：文本收录、网页抓取、文件导入与来源的预览/刷新/删除。
/// 来源只在选中笔记本时存在；条目与笔记本计数由页面在每次写入后统一重载。

export function useKnowledgeSources(links: KnowledgeLinks, activeNotebookId: Ref<number | null>) {
  const sources = ref<KnowledgeSource[]>([])
  const expandedSourceIds = ref(new Set<number>())
  const sourcePreviews = ref(new Map<number, string>())
  const previewLoading = ref(new Set<number>())
  const sourceMode = ref<'' | 'text' | 'url'>('')
  const addingSource = ref(false)
  const importing = ref(false)
  const sourceForm = reactive({ title: '', content: '', url: '', tags: '' })

  function sourceIcon(kind: string | null | undefined): Component {
    if (kind === 'url') return Link2
    if (kind === 'file') return FileUp
    return FileText
  }

  function sourceKindLabel(kind: string): string {
    if (kind === 'url') return '网页'
    if (kind === 'file') return '文件'
    return '文本'
  }

  async function loadSources(): Promise<void> {
    if (activeNotebookId.value === null) {
      sources.value = []
      return
    }
    try {
      const payload = await links.requestJson<SourcesPayload>('knowledge.source.list', {
        ...links.scopeParams(),
        notebookId: activeNotebookId.value
      })
      sources.value = payload.sources
    } catch (reason) {
      links.fail(errorText(reason))
    }
  }

  function toggleSourceMode(mode: 'text' | 'url'): void {
    sourceMode.value = sourceMode.value === mode ? '' : mode
    sourceForm.title = ''
    sourceForm.content = ''
    sourceForm.url = ''
    sourceForm.tags = ''
  }

  /** 展开来源时窗口化读取正文预览；收起仅折叠不重读。 */
  async function toggleSource(id: number): Promise<void> {
    const next = new Set(expandedSourceIds.value)
    if (next.has(id)) {
      next.delete(id)
      expandedSourceIds.value = next
      return
    }
    next.add(id)
    expandedSourceIds.value = next
    if (sourcePreviews.value.has(id)) return
    const loadingSet = new Set(previewLoading.value)
    loadingSet.add(id)
    previewLoading.value = loadingSet
    try {
      const payload = await links.requestJson<SourceReadPayload>('knowledge.source.read', {
        ...links.scopeParams(),
        id,
        maxChars: SOURCE_PREVIEW_CHARS
      })
      const previews = new Map(sourcePreviews.value)
      previews.set(id, payload.source.content ?? '')
      sourcePreviews.value = previews
    } catch (reason) {
      links.fail(errorText(reason))
    } finally {
      const settled = new Set(previewLoading.value)
      settled.delete(id)
      previewLoading.value = settled
    }
  }

  async function addTextSource(): Promise<void> {
    if (addingSource.value || activeNotebookId.value === null) return
    addingSource.value = true
    links.fail('')
    try {
      const payload = await links.requestJson<SourceActionPayload>('knowledge.source.add', {
        ...links.scopeParams(),
        kind: 'text',
        notebookId: activeNotebookId.value,
        title: sourceForm.title.trim(),
        content: sourceForm.content.trim(),
        ...(sourceForm.tags.trim() ? { tags: sourceForm.tags.trim() } : {})
      })
      links.say(`已收录「${payload.source?.title ?? sourceForm.title.trim()}」，分块 ${payload.entries} 条入库`)
      toggleSourceMode('text')
      await Promise.all([links.loadEntries(), loadSources(), links.loadNotebooks()])
    } catch (reason) {
      links.fail(errorText(reason))
    } finally {
      addingSource.value = false
    }
  }

  async function addUrlSource(): Promise<void> {
    if (addingSource.value || activeNotebookId.value === null) return
    addingSource.value = true
    links.fail('')
    try {
      const payload = await links.requestJson<SourceActionPayload>('knowledge.source.add', {
        ...links.scopeParams(),
        kind: 'url',
        notebookId: activeNotebookId.value,
        url: sourceForm.url.trim()
      })
      links.say(`已抓取「${payload.source?.title ?? sourceForm.url.trim()}」，分块 ${payload.entries} 条入库`)
      toggleSourceMode('url')
      await Promise.all([links.loadEntries(), loadSources(), links.loadNotebooks()])
    } catch (reason) {
      links.fail(errorText(reason))
    } finally {
      addingSource.value = false
    }
  }

  async function importFiles(): Promise<void> {
    if (importing.value) return
    const paths = await window.haoyue.selectFiles()
    if (paths.length === 0) return
    importing.value = true
    links.fail('')
    links.say('')
    try {
      if (activeNotebookId.value !== null) {
        const payload = await links.requestJson<SourceActionPayload>('knowledge.source.add', {
          ...links.scopeParams(),
          kind: 'file',
          notebookId: activeNotebookId.value,
          paths
        })
        links.say(`已导入 ${paths.length} 个文件，分块 ${payload.entries} 条入库`)
      } else {
        await links.requestJson<ImportPayload>('knowledge.import', { ...links.scopeParams(), paths })
        links.say(`已从 ${paths.length} 个文件导入知识，Agent 即可检索到它们`)
      }
      await links.reloadAfterWrite()
      await Promise.all([links.loadTags(), links.loadNotebooks(), loadSources(), links.loadSemantic()])
    } catch (reason) {
      links.fail(errorText(reason))
    } finally {
      importing.value = false
    }
  }

  async function refreshSource(source: KnowledgeSource): Promise<void> {
    links.fail('')
    try {
      const payload = await links.requestJson<SourceActionPayload>('knowledge.source.refresh', {
        ...links.scopeParams(),
        id: source.id
      })
      links.say(`已刷新「${payload.source?.title ?? source.title}」，重建 ${payload.entries} 条分块`)
      await Promise.all([links.loadEntries(), loadSources(), links.loadNotebooks()])
    } catch (reason) {
      links.fail(errorText(reason))
    }
  }

  async function removeSource(source: KnowledgeSource): Promise<void> {
    const confirmed = await confirmAction({
      title: '删除来源',
      message: `确定删除来源「${source.title}」？它派生的 ${source.chunkCount} 条分块知识将一并删除，手工添加的条目保留。`,
      confirmLabel: '删除',
      danger: true
    })
    if (!confirmed) return
    links.fail('')
    try {
      await links.requestJson<SourcesPayload>('knowledge.source.delete', { ...links.scopeParams(), id: source.id })
      const previews = new Map(sourcePreviews.value)
      previews.delete(source.id)
      sourcePreviews.value = previews
      links.say(`来源「${source.title}」已删除`)
      await Promise.all([links.loadEntries(), loadSources(), links.loadNotebooks()])
    } catch (reason) {
      links.fail(errorText(reason))
    }
  }

  /** 切换笔记本时清空展开状态与预览缓存，避免看到上一个笔记本的内容。 */
  function collapseAll(): void {
    expandedSourceIds.value = new Set()
    sourcePreviews.value = new Map()
    previewLoading.value = new Set()
  }

  function reset(): void {
    sources.value = []
    collapseAll()
    sourceMode.value = ''
    addingSource.value = false
    sourceForm.title = ''
    sourceForm.content = ''
    sourceForm.url = ''
    sourceForm.tags = ''
  }

  return {
    sources,
    expandedSourceIds,
    sourcePreviews,
    previewLoading,
    sourceMode,
    addingSource,
    importing,
    sourceForm,
    sourceIcon,
    sourceKindLabel,
    loadSources,
    toggleSourceMode,
    toggleSource,
    addTextSource,
    addUrlSource,
    importFiles,
    refreshSource,
    removeSource,
    collapseAll,
    reset
  }
}
