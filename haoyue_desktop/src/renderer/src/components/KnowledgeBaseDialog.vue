<script setup lang="ts">
import {
  ArrowLeft,
  BookMarked,
  BookOpen,
  ChevronDown,
  ChevronRight,
  Download,
  FileText,
  FileUp,
  FolderOpen,
  Link2,
  LoaderCircle,
  Pencil,
  Plus,
  RefreshCw,
  Search,
  SlidersHorizontal,
  Trash2,
  X
} from '@lucide/vue'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { confirmAction } from '../confirmation'
import { daemonRequest } from '../daemon-rpc'
import {
  CONTENT_LIMIT,
  SCOPE_OPTIONS,
  SORT_OPTIONS,
  errorText,
  type ExportPayload,
  type KnowledgeEntry,
  type KnowledgeLinks,
  type KnowledgePayload,
  type TagCount,
  type TagsPayload
} from '../knowledge-types'
import { useKnowledgeNotebooks } from '../use-knowledge-notebooks'
import { useKnowledgeSemantic } from '../use-knowledge-semantic'
import { useKnowledgeSources } from '../use-knowledge-sources'
import { useKnowledgeSynonyms } from '../use-knowledge-synonyms'
import SelectMenu from './SelectMenu.vue'

/// 知识中心页面：笔记本侧栏（组合式）、来源区（组合式）、语义索引（组合式）之外，
/// 这里保留条目本身的搜索、排序、增删改，以及同义词表与导出这两个工具栏动作。

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  close: []
}>()

// ---------------------------------------------------------------- entry state

const entries = ref<KnowledgeEntry[]>([])
const workspaceLabel = ref('')
const loading = ref(false)
const saving = ref(false)
const error = ref('')
const notice = ref('')
const scope = ref<'workspace' | 'global'>('workspace')
const query = ref('')
const sort = ref<'updated' | 'created' | 'title'>('updated')
const expandedIds = ref(new Set<number>())
/** null = 新增；数字 = 正在编辑的条目 id。 */
const editingId = ref<number | null>(null)
/** 表单显式开关：新增/编辑时为 true，避免「添加知识」清空表单后 v-if 失效。 */
const showForm = ref(false)
const form = reactive({ title: '', content: '', tags: '' })

// 标签面板：聚合当前范围的标签与计数，点击即精确筛选（不是子串搜索）。
const tagCounts = ref<TagCount[]>([])
const activeTag = ref('')
const exporting = ref(false)

// 同义词表编辑器：读取/保存 ~/.haoyue/knowledge/synonyms.txt，保存后检索立即生效。
const searchInput = ref<HTMLInputElement | null>(null)

const hasQuery = computed(() => query.value.trim().length > 0)
const contentLength = computed(() => form.content.length)
const formInvalid = computed(() => !form.title.trim() || !form.content.trim() || contentLength.value > CONTENT_LIMIT)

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

// ---------------------------------------------------------------- transport

async function requestJson<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await daemonRequest(method, params)
  return JSON.parse(response.data) as T
}

/** 需要放宽单次超时的调用（整批嵌入可能很慢）走这个入口，其余一律用 requestJson。 */
async function requestJsonWithTimeout<T>(
  method: string, params: Record<string, unknown>, timeoutMs: number
): Promise<T> {
  const response = await daemonRequest(method, params, { timeoutMs })
  return JSON.parse(response.data) as T
}

function scopeParams(): Record<string, unknown> {
  return scope.value === 'global' ? { global: true } : {}
}

// ---------------------------------------------------------------- shared links

/** 各区块共用的通道；加载函数在组合式创建之后回填（下方 Object.assign）。 */
const links: KnowledgeLinks = {
  scopeParams,
  requestJson,
  requestJsonWithTimeout,
  fail: (reason) => { error.value = reason === '' ? '' : errorText(reason) },
  say: (message) => { notice.value = message },
  loadEntries: async () => {},
  loadTags: async () => {},
  loadNotebooks: async () => {},
  loadSources: async () => {},
  loadSemantic: async () => {},
  reloadAfterWrite: async () => {}
}

const {
  notebooks,
  activeNotebookId,
  activeNotebook,
  totalEntries,
  showForm: showNotebookForm,
  saving: savingNotebook,
  form: notebookForm,
  loadNotebooks,
  startCreate: startCreateNotebook,
  startRename: startRenameNotebook,
  cancelForm: cancelNotebookForm,
  saveForm: saveNotebookForm,
  remove: removeNotebook,
  setActive: setActiveNotebook,
  reset: resetNotebooks
} = useKnowledgeNotebooks(links, { onActiveRemoved: reloadAfterNotebookRemoved })

const {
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
  collapseAll: collapseSources,
  reset: resetSources
} = useKnowledgeSources(links, activeNotebookId)

const {
  semantic,
  indexing,
  indexProgress,
  semanticEnabled,
  semanticLabel,
  semanticDetail,
  semanticBuildBlocked,
  semanticBuildTitle,
  loadSemantic,
  buildIndex,
  cancelBuild,
  reset: resetSemantic
} = useKnowledgeSemantic(links)

const {
  show: showSynonyms,
  path: synonymsPath,
  content: synonymsContent,
  saving: savingSynonyms,
  dirty: synonymsDirty,
  toggle: toggleSynonyms,
  close: closeSynonyms,
  save: saveSynonyms,
  openFolder: openSynonymsFolder,
  reset: resetSynonyms
} = useKnowledgeSynonyms(links)

Object.assign(links, { loadEntries, loadTags, loadNotebooks, loadSources, loadSemantic, reloadAfterWrite })

/** 当前检索/列取的笔记本限定参数：选中笔记本时只看它。 */
function notebookParams(): Record<string, unknown> {
  return activeNotebookId.value !== null
    ? { notebookId: activeNotebookId.value, notebookIds: [activeNotebookId.value] }
    : {}
}

// ---------------------------------------------------------------- loading

async function loadEntries(): Promise<void> {
  loading.value = true
  error.value = ''
  try {
    const tagParams = activeTag.value ? { tag: activeTag.value } : {}
    const payload = hasQuery.value
      ? await requestJson<KnowledgePayload>('knowledge.retrieve', {
          ...scopeParams(), query: query.value.trim(), limit: 50, ...tagParams, ...notebookParams()
        })
      : await requestJson<KnowledgePayload>('knowledge.list', { ...scopeParams(), ...tagParams, ...notebookParams() })
    entries.value = payload.entries
    workspaceLabel.value = payload.workspace
    // 检索响应自带的 semantic 节点比状态快照更准（含本次是否降级），有就覆盖。
    if (payload.semantic) semantic.value = payload.semantic
  } catch (reason) {
    links.fail(reason)
  } finally {
    loading.value = false
  }
}

/** 标签聚合是辅助视图：加载失败静默降级为空，不打断主列表。 */
async function loadTags(): Promise<void> {
  try {
    const payload = await requestJson<TagsPayload>('knowledge.tags', { ...scopeParams(), ...notebookParams() })
    tagCounts.value = payload.tags
  } catch {
    tagCounts.value = []
  }
}

async function refreshAll(): Promise<void> {
  await Promise.all([loadEntries(), loadTags(), loadNotebooks(), loadSources(), loadSemantic()])
}

/** 写入后刷新列表：有搜索词时清空（watcher 会重载），否则直接重载。 */
async function reloadAfterWrite(): Promise<void> {
  if (query.value.trim()) query.value = ''
  else await loadEntries()
}

/** 切换笔记本：条目与标签按笔记本过滤，搜索词保留继续在该笔记本内检索。 */
async function selectNotebook(id: number | null): Promise<void> {
  if (activeNotebookId.value === id) return
  setActiveNotebook(id)
  expandedIds.value = new Set()
  collapseSources()
  await Promise.all([loadEntries(), loadSources(), loadTags()])
}

/** 删掉的笔记本正好是选中项：浏览状态复位并重载三个视图。 */
async function reloadAfterNotebookRemoved(): Promise<void> {
  expandedIds.value = new Set()
  collapseSources()
  await Promise.all([loadEntries(), loadSources(), loadTags()])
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

// SelectMenu 的 v-model 直接更新 scope；这里只负责切换后刷新数据。
watch(scope, (next, previous) => {
  if (previous === next || !props.open) return
  const hadQuery = query.value.trim().length > 0
  query.value = ''
  activeTag.value = ''
  setActiveNotebook(null)
  collapseSources()
  expandedIds.value = new Set()
  // 清空搜索词会触发 query watcher 重载列表；只有原本没有搜索词时才需要显式刷新。
  if (hadQuery) void Promise.all([loadTags(), loadNotebooks(), loadSemantic()])
  else void refreshAll()
})

/** 输入即搜：350ms 防抖触发服务端语义检索；清空时立即恢复完整列表。 */
let searchTimer: ReturnType<typeof setTimeout> | null = null
watch(query, (next, previous) => {
  if (!props.open || next === previous) return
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

// ---------------------------------------------------------------- entry form

function startCreate(): void {
  editingId.value = null
  showForm.value = true
  form.title = ''
  form.content = ''
  form.tags = ''
}

function startEdit(entry: KnowledgeEntry): void {
  editingId.value = entry.id
  showForm.value = true
  form.title = entry.title
  form.content = entry.content
  form.tags = entry.tags ?? ''
  expandedIds.value = new Set([...expandedIds.value, entry.id])
}

function cancelEdit(): void {
  editingId.value = null
  showForm.value = false
}

async function saveForm(): Promise<void> {
  if (saving.value || formInvalid.value) return
  saving.value = true
  error.value = ''
  try {
    await requestJson<KnowledgePayload>('knowledge.save', {
      ...scopeParams(),
      // 编辑时带 id 原地更新（含改名），否则同标题编辑会分叉出新条目。
      ...(editingId.value !== null ? { id: editingId.value } : {}),
      // 新增到当前选中的笔记本；「全部知识」视图下交给服务端默认笔记本。
      ...(editingId.value === null && activeNotebookId.value !== null ? { notebookId: activeNotebookId.value } : {}),
      title: form.title.trim(),
      content: form.content.trim(),
      ...(form.tags.trim() ? { tags: form.tags.trim() } : {})
    })
    await reloadAfterWrite()
    editingId.value = null
    showForm.value = false
    await Promise.all([loadTags(), loadNotebooks(), loadSemantic()])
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
    await requestJson<KnowledgePayload>('knowledge.delete', { ...scopeParams(), id: entry.id })
    // 删除后统一重载：payload 是全量列表，不能覆盖当前可能的筛选视图。
    await reloadAfterWrite()
    await loadTags()
    // 被筛标签的最后一条被删时，清掉失效的筛选避免留下空列表。
    if (activeTag.value && !tagCounts.value.some((item) => item.tag === activeTag.value)) {
      activeTag.value = ''
      await loadEntries()
    }
    await Promise.all([loadNotebooks(), loadSemantic()])
  } catch (reason) {
    links.fail(reason)
  }
}

function formatTime(iso: string): string {
  const time = new Date(iso)
  return Number.isNaN(time.getTime()) ? iso : time.toLocaleString()
}

// ---------------------------------------------------------------- export & synonyms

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
    const payload = await requestJson<ExportPayload>('knowledge.export', scopeParams())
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

// ---------------------------------------------------------------- page lifecycle

watch(() => props.open, (open) => {
  if (!open) {
    // 关页面即停掉在跑的建索引循环；daemon 那一批仍会跑完，但不再续下一批。
    cancelBuild()
    return
  }
  scope.value = 'workspace'
  query.value = ''
  activeTag.value = ''
  tagCounts.value = []
  resetSemantic()
  expandedIds.value = new Set()
  notice.value = ''
  showForm.value = false
  resetSynonyms()
  resetNotebooks()
  resetSources()
  editingId.value = null
  form.title = ''
  form.content = ''
  form.tags = ''
  void refreshAll()
})

function onKeydown(event: KeyboardEvent): void {
  if (!props.open) return
  if (event.key === 'Escape') {
    // Esc 分层：先收起同义词面板（有改动先确认），再收起来源/笔记本/条目表单，最后关闭页面。
    if (showSynonyms.value) {
      void closeSynonyms()
      return
    }
    if (sourceMode.value !== '') {
      toggleSourceMode(sourceMode.value)
      return
    }
    if (showNotebookForm.value) {
      cancelNotebookForm()
      return
    }
    if (showForm.value) {
      cancelEdit()
      return
    }
    emit('close')
    return
  }
  if (!(event.ctrlKey || event.metaKey)) return
  const key = event.key.toLowerCase()
  if (key === 'n' && !showForm.value && !showSynonyms.value && !showNotebookForm.value && sourceMode.value === '') {
    event.preventDefault()
    startCreate()
  } else if (key === 'f') {
    event.preventDefault()
    searchInput.value?.focus()
  }
}

onMounted(() => document.addEventListener('keydown', onKeydown))
onBeforeUnmount(() => document.removeEventListener('keydown', onKeydown))
</script>


<template>
  <section v-if="open" class="knowledge-dialog embedded-page" role="region" aria-labelledby="knowledge-title">
    <header class="knowledge-header">
      <div class="knowledge-heading">
        <button class="page-back-button" type="button" @click="emit('close')">
          <ArrowLeft :size="18" />
          <span>返回应用</span>
        </button>
        <div class="knowledge-title-copy">
          <h2 id="knowledge-title">
            <BookOpen :size="17" /> 知识中心
          </h2>
          <div v-if="workspaceLabel" class="knowledge-stat-chips">
            <span class="stat-chip" :title="workspaceLabel">{{ scope === 'global' ? '全局范围' : workspaceLabel }}</span>
            <span class="stat-chip">{{ totalEntries }} 条知识</span>
            <span class="stat-chip">{{ notebooks.length }} 个笔记本</span>
          </div>
        </div>
      </div>
    </header>

    <div class="knowledge-body">
      <aside class="kb-sidebar">
        <div class="kb-sidebar-head">
          <strong>笔记本</strong>
          <button class="icon-button compact" title="新建笔记本" @click="startCreateNotebook">
            <Plus :size="14" />
          </button>
        </div>

        <form v-if="showNotebookForm" class="kb-notebook-form" @submit.prevent="saveNotebookForm">
          <input v-model="notebookForm.name" class="form-input" placeholder="笔记本名称" autocomplete="off" />
          <input v-model="notebookForm.description" class="form-input" placeholder="描述（可选）" autocomplete="off" />
          <div class="kb-notebook-form-actions">
            <button class="secondary-button" type="button" @click="cancelNotebookForm">取消</button>
            <button class="secondary-button primary-action" type="submit" :disabled="savingNotebook || !notebookForm.name.trim()">
              <LoaderCircle v-if="savingNotebook" class="spin" :size="13" /> 保存
            </button>
          </div>
        </form>

        <nav class="kb-notebook-list">
          <button type="button" class="kb-notebook-item" :class="{ active: activeNotebookId === null }"
            title="所有笔记本的知识与检索" @click="selectNotebook(null)">
            <BookOpen :size="14" />
            <span class="kb-notebook-name">全部知识</span>
            <span class="kb-notebook-count">{{ totalEntries }}</span>
          </button>
          <div v-for="notebook in notebooks" :key="notebook.id" class="kb-notebook-row"
            :class="{ active: activeNotebookId === notebook.id }">
            <button type="button" class="kb-notebook-item" :class="{ active: activeNotebookId === notebook.id }"
              :title="notebook.description || notebook.name" @click="selectNotebook(notebook.id)">
              <BookMarked :size="14" />
              <span class="kb-notebook-name">
                {{ notebook.name }}
                <em v-if="notebook.isDefault" class="kb-default-badge">默认</em>
              </span>
              <span class="kb-notebook-count">{{ notebook.entryCount }}</span>
            </button>
            <div v-if="activeNotebookId === notebook.id" class="kb-notebook-actions">
              <button class="icon-button compact" title="重命名或修改描述" @click="startRenameNotebook(notebook)">
                <Pencil :size="13" />
              </button>
              <button v-if="!notebook.isDefault" class="icon-button compact danger-icon" title="删除笔记本"
                @click="removeNotebook(notebook)">
                <Trash2 :size="13" />
              </button>
            </div>
          </div>
        </nav>

        <p class="kb-sidebar-hint">
          Agent 对话中沉淀的知识（knowledge_save）会进入默认笔记本；按主题新建笔记本，用来源和条目整理你的知识。
        </p>
      </aside>

      <div class="kb-main">
        <div class="knowledge-toolbar">
          <SelectMenu v-model="scope" :options="SCOPE_OPTIONS" label="知识库范围" class="knowledge-scope" />
          <label class="knowledge-search">
            <Search :size="16" />
            <input ref="searchInput" v-model="query"
              :placeholder="activeNotebookId !== null ? `在「${activeNotebook?.name ?? ''}」内检索（输入即搜）` : '跨笔记本检索（输入即搜）'"
              aria-label="检索知识" @keydown.enter="loadEntries" />
            <button v-if="hasQuery" class="knowledge-search-clear" title="清空检索" @click="clearSearch">
              <X :size="14" />
            </button>
          </label>
          <button class="icon-button" title="刷新" :disabled="loading" @click="loadEntries">
            <RefreshCw :size="16" :class="{ spinning: loading }" />
          </button>
          <button class="icon-button" title="导出为 Markdown 备份" :disabled="exporting" @click="exportKnowledge">
            <LoaderCircle v-if="exporting" class="spin" :size="16" />
            <Download v-else :size="16" />
          </button>
          <button class="icon-button" :class="{ toggled: showSynonyms }" title="搜索同义词表" @click="toggleSynonyms">
            <SlidersHorizontal :size="16" />
          </button>
          <button class="secondary-button knowledge-push" :disabled="saving || importing"
            @click="showForm ? cancelEdit() : startCreate()">
            <Plus v-if="!showForm" :size="15" /> {{ showForm ? '取消编辑' : '添加知识' }}
          </button>
          <SelectMenu v-model="sort" :options="SORT_OPTIONS" label="排序方式" class="knowledge-sort" />
        </div>

        <div v-if="semantic" class="knowledge-semantic" role="status" aria-live="polite">
          <span class="stat-chip" :class="{ warn: !semanticEnabled }">{{ semanticLabel }}</span>
          <span v-if="semanticEnabled && semantic.model" class="knowledge-semantic-meta" :title="`嵌入模型：${semantic.model}`">
            {{ semantic.model }}
          </span>
          <span v-if="indexProgress" class="knowledge-semantic-meta">{{ indexProgress }}</span>
          <span v-if="semantic.degraded && semantic.error" class="knowledge-semantic-reason">
            本次检索已退回纯词法排序：{{ semantic.error }}
          </span>
          <span v-else-if="semanticDetail" class="knowledge-semantic-reason">{{ semanticDetail }}</span>
          <button class="secondary-button knowledge-semantic-build" :disabled="semanticBuildBlocked"
            :title="semanticBuildTitle" @click="buildIndex">
            <LoaderCircle v-if="indexing" class="spin" :size="14" />
            {{ indexing ? '建立索引中' : '建立语义索引' }}
          </button>
        </div>

        <div v-if="tagCounts.length > 0" class="knowledge-tags" role="group" aria-label="按标签筛选">
          <button v-for="item in tagCounts" :key="item.tag" type="button" class="knowledge-tag-chip"
            :class="{ active: activeTag === item.tag }"
            :title="`精确筛选标签「${item.tag}」`" @click="toggleTag(item.tag)">
            {{ item.tag }}<span class="tag-count">{{ item.count }}</span>
          </button>
        </div>

        <form v-if="showForm" class="knowledge-form" @submit.prevent="saveForm">
          <strong>{{ editingId === null ? `新增知识${activeNotebookId !== null ? ` → ${activeNotebook?.name ?? ''}` : ''}` : `编辑知识 #${editingId}` }}</strong>
          <input v-model="form.title" class="form-input" placeholder="标题（保存后同名更新，作为稳定键）" autocomplete="off" />
          <textarea v-model="form.content" class="form-input" rows="5"
            placeholder="知识内容：事实、决策、命令、路径、踩坑与修复方式。保持自包含，让下次对话无需上下文即可理解。" />
          <div class="knowledge-form-row">
            <input v-model="form.tags" class="form-input" placeholder="标签（可选，逗号分隔，如 build,偏好）" autocomplete="off" />
            <span class="knowledge-counter" :class="{ over: contentLength > CONTENT_LIMIT }">{{ contentLength }} / {{ CONTENT_LIMIT }}</span>
          </div>
          <div class="knowledge-form-actions">
            <button class="secondary-button" type="button" @click="cancelEdit">取消</button>
            <button class="secondary-button primary-action" type="submit" :disabled="saving || formInvalid">
              <LoaderCircle v-if="saving" class="spin" :size="14" /> 保存
            </button>
          </div>
        </form>

        <section v-if="showSynonyms" class="knowledge-synonyms">
          <div class="synonyms-head">
            <strong>搜索同义词表</strong>
            <span class="synonyms-path" :title="synonymsPath">{{ synonymsPath }}</span>
            <button class="icon-button compact" title="打开所在文件夹" @click="openSynonymsFolder">
              <FolderOpen :size="14" />
            </button>
          </div>
          <textarea v-model="synonymsContent" class="synonyms-input" rows="7" spellcheck="false"
            placeholder="# 每行一个同义词组，# 开头是注释&#10;部署 = 发布, 上线&#10;密钥: key" />
          <div class="synonyms-actions">
            <span class="synonyms-hint">让检索识别同义说法：每行「关键词 = 同义词1, 同义词2」（也支持冒号分隔），保存后立即生效。</span>
            <button class="secondary-button" type="button" @click="closeSynonyms">关闭</button>
            <button class="secondary-button primary-action" type="button" :disabled="savingSynonyms || !synonymsDirty" @click="saveSynonyms">
              <LoaderCircle v-if="savingSynonyms" class="spin" :size="14" /> 保存
            </button>
          </div>
        </section>

        <p v-if="error" class="knowledge-error">{{ error }}</p>
        <p v-else-if="notice" class="knowledge-notice">{{ notice }}</p>

        <section v-if="activeNotebookId !== null" class="kb-sources">
          <div class="kb-sources-head">
            <strong>来源</strong>
            <span class="kb-sources-meta">{{ sources.length }} 个</span>
            <div class="kb-sources-actions">
              <button class="icon-button compact" title="导入文件（自动分块，重复导入即刷新）" :disabled="importing"
                @click="importFiles">
                <LoaderCircle v-if="importing" class="spin" :size="14" />
                <FileUp v-else :size="14" />
              </button>
              <button class="icon-button compact" title="抓取网页入库" :class="{ toggled: sourceMode === 'url' }"
                @click="toggleSourceMode('url')">
                <Link2 :size="14" />
              </button>
              <button class="icon-button compact" title="收录文本" :class="{ toggled: sourceMode === 'text' }"
                @click="toggleSourceMode('text')">
                <FileText :size="14" />
              </button>
            </div>
          </div>

          <form v-if="sourceMode === 'url'" class="kb-source-url" @submit.prevent="addUrlSource">
            <input v-model="sourceForm.url" class="form-input" placeholder="https://…（抓取网页正文入库）" autocomplete="off" />
            <button class="secondary-button" type="submit" :disabled="addingSource || !sourceForm.url.trim()">
              <LoaderCircle v-if="addingSource" class="spin" :size="13" /> 抓取
            </button>
          </form>
          <form v-else-if="sourceMode === 'text'" class="kb-source-text" @submit.prevent="addTextSource">
            <input v-model="sourceForm.title" class="form-input" placeholder="文本来源标题" autocomplete="off" />
            <textarea v-model="sourceForm.content" class="form-input" rows="3"
              placeholder="要收录的文本，长文会自动分块入库并可被检索" />
            <div class="kb-source-text-row">
              <input v-model="sourceForm.tags" class="form-input" placeholder="标签（可选，逗号分隔）" autocomplete="off" />
              <button class="secondary-button" type="submit"
                :disabled="addingSource || !sourceForm.title.trim() || !sourceForm.content.trim()">
                <LoaderCircle v-if="addingSource" class="spin" :size="13" /> 收录
              </button>
            </div>
          </form>

          <div v-if="sources.length > 0" class="kb-source-items">
            <div v-for="source in sources" :key="source.id" class="kb-source-row">
              <button class="knowledge-expand" type="button"
                :aria-label="expandedSourceIds.has(source.id) ? '收起' : '展开'" @click="toggleSource(source.id)">
                <ChevronDown v-if="expandedSourceIds.has(source.id)" :size="14" />
                <ChevronRight v-else :size="14" />
              </button>
              <span class="kb-source-kind" :title="sourceKindLabel(source.kind)">
                <component :is="sourceIcon(source.kind)" :size="14" />
              </span>
              <div class="kb-source-main" @click="toggleSource(source.id)">
                <strong>{{ source.title }}</strong>
                <small>
                  {{ sourceKindLabel(source.kind) }} · {{ source.chunkCount }} 段 · {{ source.charCount }} 字
                  <span v-if="source.locator" class="kb-source-locator" :title="source.locator">{{ source.locator }}</span>
                </small>
                <p v-if="expandedSourceIds.has(source.id)" class="kb-source-preview">
                  <template v-if="previewLoading.has(source.id)">正在读取…</template>
                  <template v-else>{{ sourcePreviews.get(source.id) || '（空）' }}</template>
                </p>
              </div>
              <div class="kb-source-actions">
                <button class="icon-button compact" title="重新抓取/读取并重建分块" @click="refreshSource(source)">
                  <RefreshCw :size="13" />
                </button>
                <button class="icon-button compact danger-icon" title="删除来源" @click="removeSource(source)">
                  <Trash2 :size="13" />
                </button>
              </div>
            </div>
          </div>
          <p v-else-if="sourceMode === ''" class="kb-sources-empty">
            还没有来源。导入文件、抓取网页或收录文本，长文会自动分块入库并可被检索。
          </p>
        </section>

        <div class="knowledge-list">
          <div v-if="loading && entries.length === 0" class="knowledge-empty">
            <RefreshCw :size="30" class="spinning" />
            <strong>正在加载知识…</strong>
          </div>
          <div v-else-if="entries.length === 0" class="knowledge-empty">
            <BookOpen :size="34" />
            <strong>{{ hasQuery ? '没有匹配的知识' : '暂无知识条目' }}</strong>
            <span>{{ hasQuery ? '换个关键词试试。' : 'Agent 会在对话中自动沉淀经验（knowledge_save），也可以点「添加知识」手动记录，或在笔记本中导入文件、抓取网页。' }}</span>
          </div>
          <div v-else class="knowledge-items">
            <div v-for="entry in sortedEntries" :key="entry.id" class="knowledge-row">
              <button class="knowledge-expand" type="button" :aria-label="expandedIds.has(entry.id) ? '收起' : '展开'"
                @click="toggleExpanded(entry.id)">
                <ChevronDown v-if="expandedIds.has(entry.id)" :size="15" />
                <ChevronRight v-else :size="15" />
              </button>
              <div class="knowledge-main" @click="toggleExpanded(entry.id)">
                <div class="knowledge-row-head">
                  <strong v-html="highlightHtml(entry.title)" />
                  <span v-if="activeNotebookId === null && entry.notebookName" class="inline-badge kb-attribution"
                    :title="`来自笔记本「${entry.notebookName}」`">
                    <BookMarked :size="11" /> {{ entry.notebookName }}
                  </span>
                  <span v-if="entry.sourceId && entry.sourceTitle && entry.sourceTitle !== entry.title"
                    class="inline-badge kb-attribution"
                    :title="entry.sourceLocator ? `来源：${entry.sourceLocator}` : '来自收录来源'">
                    <component :is="sourceIcon(entry.sourceKind)" :size="11" /> {{ entry.sourceTitle }}
                  </span>
                  <button v-for="tag in (entry.tags ?? '').split(/[,，;；]/).map((tag) => tag.trim()).filter(Boolean)"
                    :key="tag" class="inline-badge knowledge-tag" type="button"
                    :title="`精确筛选标签「${tag}」`" @click.stop="toggleTag(tag)">{{ tag }}</button>
                </div>
                <p v-if="!expandedIds.has(entry.id)" class="clamped" v-html="highlightHtml(entry.content)" />
                <p v-else v-html="highlightHtml(entry.content)" />
                <small>
                  更新于 {{ formatTime(entry.updatedAt) }}
                  <template v-if="expandedIds.has(entry.id)">
                    · 创建于 {{ formatTime(entry.createdAt) }} · {{ entry.content.length }} 字
                  </template>
                </small>
              </div>
              <div class="knowledge-row-actions">
                <button class="icon-button compact" title="编辑" @click="startEdit(entry)">
                  <Pencil :size="14" />
                </button>
                <button class="icon-button compact danger-icon" title="删除" @click="removeEntry(entry)">
                  <Trash2 :size="14" />
                </button>
              </div>
            </div>
          </div>
        </div>
      </div>
    </div>

    <footer class="knowledge-footer">
      知识中心：笔记本 → 来源（文件 / 网页 / 文本）→ 条目。Agent 对话中自动沉淀与检索（knowledge_save / knowledge_search），来源内容更新后点「重新抓取」即可重建分块
    </footer>
  </section>
</template>

<style scoped src="./knowledge-base-dialog.css"></style>
