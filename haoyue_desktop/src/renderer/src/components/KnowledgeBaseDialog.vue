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
import { onBeforeUnmount, onMounted, ref, watch } from 'vue'
import { daemonRequest } from '../daemon-rpc'
import { SCOPE_OPTIONS, SORT_OPTIONS, errorText, type KnowledgeLinks } from '../knowledge-types'
import { useKnowledgeEntries } from '../use-knowledge-entries'
import { useKnowledgeNotebooks } from '../use-knowledge-notebooks'
import { useKnowledgeSemantic } from '../use-knowledge-semantic'
import { useKnowledgeSources } from '../use-knowledge-sources'
import { useKnowledgeSynonyms } from '../use-knowledge-synonyms'
import KnowledgeEntryForm from './KnowledgeEntryForm.vue'
import KnowledgeEntryList from './KnowledgeEntryList.vue'
import SelectMenu from './SelectMenu.vue'

/// 知识中心页面：笔记本侧栏、来源区、语义索引、条目列表与编辑（各自组合式 / 子组件）之外，
/// 这里只保留页面骨架、工具栏、Esc 分层与打开/关闭时的整体复位。

const props = defineProps<{
  open: boolean
}>()

const emit = defineEmits<{
  close: []
}>()

const scope = ref<'workspace' | 'global'>('workspace')
const searchInput = ref<HTMLInputElement | null>(null)

// ---------------------------------------------------------------- transport

async function requestJson<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await daemonRequest(method, params)
  return JSON.parse(response.data) as T
}

/** 需要放宽单次超时的调用（整批嵌入可能很慢）走这个入口，其余一律用 requestJson。 */
async function requestJsonWithTimeout<T>(
  method: string,
  params: Record<string, unknown>,
  timeoutMs: number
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
  fail: (reason) => {
    error.value = reason === '' ? '' : errorText(reason)
  },
  say: (message) => {
    notice.value = message
  },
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

const {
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
  reset: resetEntries
} = useKnowledgeEntries(links, {
  open: () => props.open,
  scope,
  activeNotebookId,
  onSemantic: (next) => {
    semantic.value = next
  }
})

Object.assign(links, { loadEntries, loadTags, loadNotebooks, loadSources, loadSemantic, reloadAfterWrite })

async function refreshAll(): Promise<void> {
  await Promise.all([loadEntries(), loadTags(), loadNotebooks(), loadSources(), loadSemantic()])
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

// SelectMenu 的 v-model 直接更新 scope；这里只负责切换后刷新数据。
watch(scope, (next, previous) => {
  if (previous === next || !props.open) return
  const hadQuery = query.value.trim().length > 0
  query.value = ''
  activeTag.value = ''
  expandedIds.value = new Set()
  setActiveNotebook(null)
  collapseSources()
  // 清空搜索词会触发 query watcher 重载列表；只有原本没有搜索词时才需要显式刷新。
  if (hadQuery) void Promise.all([loadTags(), loadNotebooks(), loadSemantic()])
  else void refreshAll()
})

// ---------------------------------------------------------------- page lifecycle

watch(
  () => props.open,
  (open) => {
    if (!open) {
      // 关页面即停掉在跑的建索引循环；daemon 那一批仍会跑完，但不再续下一批。
      cancelBuild()
      return
    }
    scope.value = 'workspace'
    resetSemantic()
    resetSynonyms()
    resetNotebooks()
    resetSources()
    resetEntries()
    void refreshAll()
  }
)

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
          <h2 id="knowledge-title"><BookOpen :size="17" /> 知识中心</h2>
          <div v-if="workspaceLabel" class="knowledge-stat-chips">
            <span class="stat-chip" :title="workspaceLabel">{{
              scope === 'global' ? '全局范围' : workspaceLabel
            }}</span>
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
            <button
              class="secondary-button primary-action"
              type="submit"
              :disabled="savingNotebook || !notebookForm.name.trim()"
            >
              <LoaderCircle v-if="savingNotebook" class="spin" :size="13" /> 保存
            </button>
          </div>
        </form>

        <nav class="kb-notebook-list">
          <button
            type="button"
            class="kb-notebook-item"
            :class="{ active: activeNotebookId === null }"
            title="所有笔记本的知识与检索"
            @click="selectNotebook(null)"
          >
            <BookOpen :size="14" />
            <span class="kb-notebook-name">全部知识</span>
            <span class="kb-notebook-count">{{ totalEntries }}</span>
          </button>
          <div
            v-for="notebook in notebooks"
            :key="notebook.id"
            class="kb-notebook-row"
            :class="{ active: activeNotebookId === notebook.id }"
          >
            <button
              type="button"
              class="kb-notebook-item"
              :class="{ active: activeNotebookId === notebook.id }"
              :title="notebook.description || notebook.name"
              @click="selectNotebook(notebook.id)"
            >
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
              <button
                v-if="!notebook.isDefault"
                class="icon-button compact danger-icon"
                title="删除笔记本"
                @click="removeNotebook(notebook)"
              >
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
            <input
              ref="searchInput"
              v-model="query"
              :placeholder="
                activeNotebookId !== null
                  ? `在「${activeNotebook?.name ?? ''}」内检索（输入即搜）`
                  : '跨笔记本检索（输入即搜）'
              "
              aria-label="检索知识"
              @keydown.enter="loadEntries"
            />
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
          <button
            class="secondary-button knowledge-push"
            :disabled="saving || importing"
            @click="showForm ? cancelEdit() : startCreate()"
          >
            <Plus v-if="!showForm" :size="15" /> {{ showForm ? '取消编辑' : '添加知识' }}
          </button>
          <SelectMenu v-model="sort" :options="SORT_OPTIONS" label="排序方式" class="knowledge-sort" />
        </div>

        <div v-if="semantic" class="knowledge-semantic" role="status" aria-live="polite">
          <span class="stat-chip" :class="{ warn: !semanticEnabled }">{{ semanticLabel }}</span>
          <span
            v-if="semanticEnabled && semantic.model"
            class="knowledge-semantic-meta"
            :title="`嵌入模型：${semantic.model}`"
          >
            {{ semantic.model }}
          </span>
          <span v-if="indexProgress" class="knowledge-semantic-meta">{{ indexProgress }}</span>
          <span v-if="semantic.degraded && semantic.error" class="knowledge-semantic-reason">
            本次检索已退回纯词法排序：{{ semantic.error }}
          </span>
          <span v-else-if="semanticDetail" class="knowledge-semantic-reason">{{ semanticDetail }}</span>
          <button
            class="secondary-button knowledge-semantic-build"
            :disabled="semanticBuildBlocked"
            :title="semanticBuildTitle"
            @click="buildIndex"
          >
            <LoaderCircle v-if="indexing" class="spin" :size="14" />
            {{ indexing ? '建立索引中' : '建立语义索引' }}
          </button>
        </div>

        <div v-if="tagCounts.length > 0" class="knowledge-tags" role="group" aria-label="按标签筛选">
          <button
            v-for="item in tagCounts"
            :key="item.tag"
            type="button"
            class="knowledge-tag-chip"
            :class="{ active: activeTag === item.tag }"
            :title="`精确筛选标签「${item.tag}」`"
            @click="toggleTag(item.tag)"
          >
            {{ item.tag }}<span class="tag-count">{{ item.count }}</span>
          </button>
        </div>

        <KnowledgeEntryForm
          v-if="showForm"
          :draft="draft"
          :editing-id="editingId"
          :notebook-name="activeNotebookId !== null ? (activeNotebook?.name ?? '') : ''"
          :saving="saving"
          @save="saveForm"
          @cancel="cancelEdit"
        />

        <section v-if="showSynonyms" class="knowledge-synonyms">
          <div class="synonyms-head">
            <strong>搜索同义词表</strong>
            <span class="synonyms-path" :title="synonymsPath">{{ synonymsPath }}</span>
            <button class="icon-button compact" title="打开所在文件夹" @click="openSynonymsFolder">
              <FolderOpen :size="14" />
            </button>
          </div>
          <textarea
            v-model="synonymsContent"
            class="synonyms-input"
            rows="7"
            spellcheck="false"
            placeholder="# 每行一个同义词组，# 开头是注释&#10;部署 = 发布, 上线&#10;密钥: key"
          />
          <div class="synonyms-actions">
            <span class="synonyms-hint"
              >让检索识别同义说法：每行「关键词 = 同义词1, 同义词2」（也支持冒号分隔），保存后立即生效。</span
            >
            <button class="secondary-button" type="button" @click="closeSynonyms">关闭</button>
            <button
              class="secondary-button primary-action"
              type="button"
              :disabled="savingSynonyms || !synonymsDirty"
              @click="saveSynonyms"
            >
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
              <button
                class="icon-button compact"
                title="导入文件（自动分块，重复导入即刷新）"
                :disabled="importing"
                @click="importFiles"
              >
                <LoaderCircle v-if="importing" class="spin" :size="14" />
                <FileUp v-else :size="14" />
              </button>
              <button
                class="icon-button compact"
                title="抓取网页入库"
                :class="{ toggled: sourceMode === 'url' }"
                @click="toggleSourceMode('url')"
              >
                <Link2 :size="14" />
              </button>
              <button
                class="icon-button compact"
                title="收录文本"
                :class="{ toggled: sourceMode === 'text' }"
                @click="toggleSourceMode('text')"
              >
                <FileText :size="14" />
              </button>
            </div>
          </div>

          <form v-if="sourceMode === 'url'" class="kb-source-url" @submit.prevent="addUrlSource">
            <input
              v-model="sourceForm.url"
              class="form-input"
              placeholder="https://…（抓取网页正文入库）"
              autocomplete="off"
            />
            <button class="secondary-button" type="submit" :disabled="addingSource || !sourceForm.url.trim()">
              <LoaderCircle v-if="addingSource" class="spin" :size="13" /> 抓取
            </button>
          </form>
          <form v-else-if="sourceMode === 'text'" class="kb-source-text" @submit.prevent="addTextSource">
            <input v-model="sourceForm.title" class="form-input" placeholder="文本来源标题" autocomplete="off" />
            <textarea
              v-model="sourceForm.content"
              class="form-input"
              rows="3"
              placeholder="要收录的文本，长文会自动分块入库并可被检索"
            />
            <div class="kb-source-text-row">
              <input
                v-model="sourceForm.tags"
                class="form-input"
                placeholder="标签（可选，逗号分隔）"
                autocomplete="off"
              />
              <button
                class="secondary-button"
                type="submit"
                :disabled="addingSource || !sourceForm.title.trim() || !sourceForm.content.trim()"
              >
                <LoaderCircle v-if="addingSource" class="spin" :size="13" /> 收录
              </button>
            </div>
          </form>

          <div v-if="sources.length > 0" class="kb-source-items">
            <div v-for="source in sources" :key="source.id" class="kb-source-row">
              <button
                class="knowledge-expand"
                type="button"
                :aria-label="expandedSourceIds.has(source.id) ? '收起' : '展开'"
                @click="toggleSource(source.id)"
              >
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
                  <span v-if="source.locator" class="kb-source-locator" :title="source.locator">{{
                    source.locator
                  }}</span>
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

        <KnowledgeEntryList
          :entries="sortedEntries"
          :loading="loading"
          :has-query="hasQuery"
          :expanded-ids="expandedIds"
          :active-notebook-id="activeNotebookId"
          :highlight="highlightHtml"
          :format-time="formatTime"
          :source-icon="sourceIcon"
          @toggle="toggleExpanded"
          @filter-tag="toggleTag"
          @edit="startEdit"
          @remove="removeEntry"
        />
      </div>
    </div>

    <footer class="knowledge-footer">
      知识中心：笔记本 → 来源（文件 / 网页 / 文本）→ 条目。Agent 对话中自动沉淀与检索（knowledge_save /
      knowledge_search），来源内容更新后点「重新抓取」即可重建分块
    </footer>
  </section>
</template>

<style scoped src="./knowledge-base-dialog.css"></style>
