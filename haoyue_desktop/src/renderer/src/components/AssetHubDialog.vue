<script setup lang="ts">
import {
  Eye,
  FileSpreadsheet,
  FileText,
  Film,
  FolderOpen,
  Image as ImageIcon,
  LoaderCircle,
  Music,
  Package,
  Presentation,
  RefreshCw,
  Search,
  Trash2,
  Upload,
  X
} from '@lucide/vue'
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue'
import type { AssetItem, AssetKind } from '../../../shared/ipc'
import { confirmAction } from '../confirmation'
import { useEscapeClose } from '../use-escape-close'
import { useFocusTrap } from '../use-focus-trap'
import DocumentPreviewDialog from './DocumentPreviewDialog.vue'

/**
 * 产物中心：汇总各项目与用户目录 `.haoyue/outputs` 下的图片/视频/Office/文本产物，
 * 支持类型与工作区筛选、预览、一键「引用到输入框」、资源管理器定位与批量移入回收站。
 */
const props = defineProps<{
  open: boolean
  projects: Array<{ id: string; name: string; path: string }>
  /** 用户目录根（用于扫描全局 outputs，如 `~/.haoyue/outputs`）。 */
  userRoot?: string
}>()

const emit = defineEmits<{
  close: []
  reference: [asset: AssetItem]
}>()

const hubEl = ref<HTMLElement | null>(null)
useEscapeClose(
  () => props.open,
  () => emit('close')
)
useFocusTrap(
  () => props.open,
  () => hubEl.value
)

const KIND_FILTERS: Array<{ value: 'all' | AssetKind; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'image', label: '图片' },
  { value: 'video', label: '视频' },
  { value: 'document', label: '文档' },
  { value: 'sheet', label: '表格' },
  { value: 'slides', label: '演示' },
  { value: 'audio', label: '音频' },
  { value: 'other', label: '其他' }
]

const PREVIEWABLE_EXT = new Set([
  'docx',
  'xlsx',
  'pptx',
  'txt',
  'md',
  'markdown',
  'json',
  'jsonl',
  'csv',
  'tsv',
  'log',
  'xml',
  'yaml',
  'yml',
  'ini',
  'toml',
  'html',
  'htm',
  'py',
  'cs',
  'ts',
  'js',
  'sql',
  'css'
])
const THUMBNAIL_LIMIT = 120
const PAGE_SIZE = 120

const assets = ref<AssetItem[]>([])
const loading = ref(false)
const error = ref('')
const kindFilter = ref<'all' | AssetKind>('all')
const workspaceFilter = ref('all')
const query = ref('')
const selected = ref<Set<string>>(new Set())
const previewAsset = ref<AssetItem | null>(null)
const trashing = ref(false)
const thumbnails = ref<Record<string, string>>({})
const visibleCount = ref(PAGE_SIZE)
let loadToken = 0
let unmounted = false
let unsubscribeAssets: (() => void) | null = null

const workspaceOptions = computed(() => {
  const map = new Map<string, string>()
  for (const project of props.projects) map.set(project.path, project.name || project.path)
  if (props.userRoot && !map.has(props.userRoot)) map.set(props.userRoot, '全局（用户目录）')
  return Array.from(map.entries()).map(([path, name]) => ({ path, name }))
})

const filtered = computed(() => {
  const keyword = query.value.trim().toLowerCase()
  return assets.value.filter((asset) => {
    if (kindFilter.value !== 'all' && asset.kind !== kindFilter.value) return false
    if (workspaceFilter.value !== 'all' && asset.workspace !== workspaceFilter.value) return false
    if (keyword && !`${asset.name} ${asset.relativePath}`.toLowerCase().includes(keyword)) return false
    return true
  })
})

const visibleFiltered = computed(() => filtered.value.slice(0, visibleCount.value))
const totalBytes = computed(() => filtered.value.reduce((sum, asset) => sum + asset.sizeBytes, 0))

watch([kindFilter, workspaceFilter, query], () => {
  visibleCount.value = PAGE_SIZE
})

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  if (bytes < 1024 ** 3) return `${(bytes / 1024 / 1024).toFixed(1)} MB`
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`
}

function formatTime(iso: string): string {
  const date = new Date(iso)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

function extOf(asset: AssetItem): string {
  return asset.extension.replace(/^\./, '').toLowerCase()
}

function isPreviewable(asset: AssetItem): boolean {
  return asset.kind === 'image' || PREVIEWABLE_EXT.has(extOf(asset))
}

function kindIcon(asset: AssetItem): typeof FileText {
  switch (asset.kind) {
    case 'image':
      return ImageIcon
    case 'video':
      return Film
    case 'sheet':
      return FileSpreadsheet
    case 'slides':
      return Presentation
    case 'audio':
      return Music
    case 'document':
      return FileText
    default:
      return Package
  }
}

function roots(): string[] {
  const list = props.projects.map((project) => project.path)
  if (props.userRoot) list.push(props.userRoot)
  return Array.from(new Set(list.filter(Boolean)))
}

async function loadThumbnails(items: AssetItem[], token: number): Promise<void> {
  const images = items.filter((asset) => asset.kind === 'image').slice(0, THUMBNAIL_LIMIT)
  const next: Record<string, string> = {}
  const queue = [...images]
  const worker = async (): Promise<void> => {
    while (queue.length > 0 && !unmounted && token === loadToken) {
      const asset = queue.shift()
      if (!asset) return
      try {
        // 优先让主进程生成 320px 缩略图，避免把整张原图经 IPC 搬进渲染进程；旧版/失败时回退原文读取。
        let data: string | null = null
        if (typeof window.haoyue.assets.thumbnail === 'function') {
          data = await window.haoyue.assets.thumbnail(asset.path).catch(() => null)
        }
        if (!data) {
          const media = await window.haoyue.readFileBase64(asset.path)
          data = media?.data ?? null
        }
        if (data) next[asset.path] = data
      } catch {
        /* 单张缩略图失败不影响列表 */
      }
    }
  }
  await Promise.all([worker(), worker(), worker()])
  if (!unmounted && token === loadToken) thumbnails.value = next
}

async function refresh(): Promise<void> {
  if (loading.value) return
  const token = ++loadToken
  loading.value = true
  error.value = ''
  try {
    const list = await window.haoyue.assets.list(roots())
    if (token !== loadToken) return
    assets.value = list
    const validPaths = new Set(list.map((asset) => asset.path))
    selected.value = new Set(Array.from(selected.value).filter((path) => validPaths.has(path)))
    void loadThumbnails(list, token)
  } catch (reason) {
    if (token === loadToken) error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    if (token === loadToken) loading.value = false
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      selected.value = new Set()
      previewAsset.value = null
      visibleCount.value = PAGE_SIZE
      void refresh()
    }
  }
)

onMounted(() => {
  if (typeof window.haoyue.assets.onChanged === 'function') {
    unsubscribeAssets = window.haoyue.assets.onChanged(() => {
      if (props.open && !loading.value) void refresh()
    })
  }
})

watch(
  () => props.open,
  (open) => {
    if (!open) {
      loadToken++
      thumbnails.value = {}
    }
  }
)

onBeforeUnmount(() => {
  unmounted = true
  loadToken++
  unsubscribeAssets?.()
  unsubscribeAssets = null
})

function toggleSelect(path: string): void {
  const next = new Set(selected.value)
  if (next.has(path)) next.delete(path)
  else next.add(path)
  selected.value = next
}

function toggleSelectAll(): void {
  const allVisible = filtered.value.length > 0 && filtered.value.every((asset) => selected.value.has(asset.path))
  selected.value = allVisible ? new Set() : new Set(filtered.value.map((asset) => asset.path))
}

async function removeSelected(): Promise<void> {
  const paths = Array.from(selected.value)
  if (paths.length === 0 || trashing.value) return
  const accepted = await confirmAction({
    title: `移入回收站（${paths.length} 个产物）`,
    message: '选中的产物会移到系统回收站，可随时从回收站还原。',
    confirmLabel: '移入回收站',
    danger: true
  })
  if (!accepted) return
  trashing.value = true
  try {
    const result = await window.haoyue.assets.trash(paths)
    if (result.failed.length > 0) {
      error.value = `有 ${result.failed.length} 个文件未能移入回收站：${result.failed[0]?.error ?? ''}`
    }
    selected.value = new Set()
    await refresh()
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    trashing.value = false
  }
}

function preview(asset: AssetItem): void {
  previewAsset.value = asset
}

function reference(asset: AssetItem): void {
  emit('reference', asset)
}

function reveal(asset: AssetItem): void {
  void window.haoyue.showItemInFolder(asset.path)
}
</script>

<template>
  <section
    v-if="open"
    ref="hubEl"
    class="asset-hub"
    aria-label="产物中心"
    role="dialog"
    aria-modal="true"
    tabindex="-1"
  >
    <header class="asset-hub-header">
      <div>
        <h2>产物中心</h2>
        <p>图片、视频、Office 文档与文本产物统一归档，可预览、引用到输入框或移入回收站</p>
      </div>
      <div class="asset-hub-header-actions">
        <button type="button" class="secondary-button" :disabled="loading" @click="refresh">
          <RefreshCw :size="15" :class="{ spin: loading }" /> 刷新
        </button>
        <button
          type="button"
          class="secondary-button"
          :disabled="selected.size === 0 || trashing"
          @click="removeSelected"
        >
          <LoaderCircle v-if="trashing" :size="15" class="spin" />
          <Trash2 v-else :size="15" /> 移入回收站{{ selected.size > 0 ? `（${selected.size}）` : '' }}
        </button>
        <button type="button" class="icon-button" title="关闭" @click="emit('close')"><X :size="18" /></button>
      </div>
    </header>

    <div class="asset-hub-toolbar">
      <div class="asset-hub-search">
        <Search :size="14" />
        <input v-model="query" type="search" placeholder="按文件名 / 相对路径搜索…" aria-label="搜索产物" />
      </div>
      <div class="asset-hub-kinds" role="group" aria-label="按类型筛选">
        <button
          v-for="filter in KIND_FILTERS"
          :key="filter.value"
          type="button"
          class="filter-chip"
          :class="{ active: kindFilter === filter.value }"
          @click="kindFilter = filter.value"
        >
          {{ filter.label }}
        </button>
      </div>
      <select v-model="workspaceFilter" class="asset-hub-workspace" aria-label="按工作区筛选">
        <option value="all">全部工作区</option>
        <option v-for="option in workspaceOptions" :key="option.path" :value="option.path">{{ option.name }}</option>
      </select>
      <button v-if="filtered.length > 0" type="button" class="asset-hub-select-all" @click="toggleSelectAll">
        {{ filtered.every((asset) => selected.has(asset.path)) ? '取消全选' : '全选当前' }}
      </button>
    </div>

    <p v-if="error" class="asset-hub-error">{{ error }}</p>

    <div v-if="loading && assets.length === 0" class="asset-hub-empty">
      <LoaderCircle :size="20" class="spin" /> 正在扫描产物…
    </div>

    <div v-else-if="filtered.length === 0" class="asset-hub-empty">
      <Package :size="28" />
      <p>
        {{
          assets.length === 0
            ? '还没有产物：在对话中生成图片、文档或表格后会自动出现在这里。'
            : '没有符合当前筛选条件的产物。'
        }}
      </p>
      <span>产物保存在项目或用户目录的 .haoyue/outputs 下。</span>
    </div>

    <div v-else class="asset-hub-grid">
      <article
        v-for="asset in visibleFiltered"
        :key="asset.path"
        class="asset-card"
        :class="{ selected: selected.has(asset.path) }"
      >
        <label class="asset-card-check" :title="selected.has(asset.path) ? '取消选择' : '选择用于清理'">
          <input type="checkbox" :checked="selected.has(asset.path)" @change="toggleSelect(asset.path)" />
        </label>
        <div class="asset-card-preview" @click="isPreviewable(asset) && preview(asset)">
          <img
            v-if="asset.kind === 'image' && thumbnails[asset.path]"
            :src="thumbnails[asset.path]"
            :alt="asset.name"
            loading="lazy"
          />
          <div v-else class="asset-card-placeholder">
            <component :is="kindIcon(asset)" :size="26" />
            <span>{{ extOf(asset).toUpperCase() || 'FILE' }}</span>
          </div>
        </div>
        <div class="asset-card-meta">
          <strong :title="asset.name">{{ asset.name }}</strong>
          <span :title="asset.path"
            >{{ asset.workspaceName }} · {{ formatBytes(asset.sizeBytes) }} · {{ formatTime(asset.modifiedAt) }}</span
          >
        </div>
        <div class="asset-card-actions">
          <button v-if="isPreviewable(asset)" type="button" title="应用内预览" @click="preview(asset)">
            <Eye :size="13" /> 预览
          </button>
          <button type="button" title="引用到输入框（图片作为附件，文档作为文件）" @click="reference(asset)">
            <Upload :size="13" /> 引用
          </button>
          <button type="button" title="在资源管理器中显示" @click="reveal(asset)">
            <FolderOpen :size="13" /> 定位
          </button>
        </div>
      </article>
      <button
        v-if="visibleFiltered.length < filtered.length"
        type="button"
        class="asset-hub-more"
        @click="visibleCount += PAGE_SIZE"
      >
        显示更多（还有 {{ filtered.length - visibleFiltered.length }} 个）
      </button>
    </div>

    <footer class="asset-hub-footer">
      <span
        >共 {{ filtered.length }} 个产物 · {{ formatBytes(totalBytes)
        }}<template v-if="visibleFiltered.length < filtered.length">
          · 已显示 {{ visibleFiltered.length }}</template
        ></span
      >
      <span v-if="filtered.some((asset) => asset.kind === 'image')"
        >缩略图按需加载前 {{ THUMBNAIL_LIMIT }} 张图片（主进程生成，最长边 320px）</span
      >
    </footer>

    <DocumentPreviewDialog :asset="previewAsset" @close="previewAsset = null" />
  </section>
</template>

<style scoped>
.asset-hub {
  position: absolute;
  inset: 0;
  z-index: 30;
  display: flex;
  flex-direction: column;
  gap: 12px;
  padding: 20px 24px 14px;
  overflow: hidden;
  background: var(--bg-primary, #17181c);
  color: var(--text-primary, #f3f4f6);
}
.asset-hub-header {
  display: flex;
  align-items: flex-start;
  justify-content: space-between;
  gap: 16px;
  flex: none;
}
.asset-hub-header h2 {
  margin: 0;
  font-size: 18px;
}
.asset-hub-header p {
  margin: 3px 0 0;
  font-size: 12.5px;
  opacity: 0.65;
}
.asset-hub-header-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.asset-hub-toolbar {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 8px;
  flex: none;
}
.asset-hub-search {
  display: flex;
  align-items: center;
  gap: 6px;
  border: 1px solid rgba(128, 128, 128, 0.28);
  border-radius: 9px;
  padding: 5px 10px;
  min-width: 220px;
  flex: 1;
  max-width: 340px;
}
.asset-hub-search input {
  border: none;
  outline: none;
  background: transparent;
  color: inherit;
  font-size: 13px;
  width: 100%;
}
.asset-hub-kinds {
  display: flex;
  flex-wrap: wrap;
  gap: 5px;
}
.asset-hub-workspace {
  border: 1px solid rgba(128, 128, 128, 0.28);
  border-radius: 9px;
  padding: 5px 8px;
  font-size: 12.5px;
  background: transparent;
  color: inherit;
}
.asset-hub-select-all {
  border: none;
  background: transparent;
  color: var(--accent-color, #5b7cfa);
  font-size: 12.5px;
  cursor: pointer;
}
.asset-hub-error {
  margin: 0;
  color: #d9534f;
  font-size: 12.5px;
}
.asset-hub-empty {
  flex: 1;
  display: grid;
  place-content: center;
  justify-items: center;
  gap: 8px;
  text-align: center;
  opacity: 0.7;
  font-size: 13px;
}
.asset-hub-empty p {
  margin: 0;
  max-width: 420px;
}
.asset-hub-empty span {
  font-size: 12px;
  opacity: 0.75;
}
.asset-hub-grid {
  flex: 1;
  overflow: auto;
  display: grid;
  grid-template-columns: repeat(auto-fill, minmax(190px, 1fr));
  gap: 12px;
  padding: 2px 2px 8px;
  align-content: start;
}
.asset-card {
  position: relative;
  display: flex;
  flex-direction: column;
  border: 1px solid rgba(128, 128, 128, 0.22);
  border-radius: 12px;
  overflow: hidden;
  background: rgba(128, 128, 128, 0.06);
}
.asset-hub-more {
  grid-column: 1 / -1;
  justify-self: center;
  border: 1px solid rgba(128, 128, 128, 0.28);
  background: transparent;
  color: inherit;
  border-radius: 999px;
  padding: 7px 18px;
  font-size: 12.5px;
  cursor: pointer;
}
.asset-hub-more:hover {
  border-color: var(--accent-color, #5b7cfa);
  color: var(--accent-color, #5b7cfa);
}
.asset-card.selected {
  border-color: var(--accent-color, #5b7cfa);
  box-shadow: 0 0 0 1px rgba(91, 124, 250, 0.4);
}
.asset-card-check {
  position: absolute;
  top: 6px;
  left: 6px;
  z-index: 2;
  display: inline-flex;
  padding: 3px;
  border-radius: 6px;
  background: rgba(0, 0, 0, 0.35);
}
.asset-card-preview {
  height: 118px;
  display: grid;
  place-items: center;
  background: rgba(0, 0, 0, 0.18);
  overflow: hidden;
  cursor: zoom-in;
}
.asset-card-preview img {
  width: 100%;
  height: 100%;
  object-fit: cover;
}
.asset-card-placeholder {
  display: grid;
  justify-items: center;
  gap: 6px;
  opacity: 0.7;
  font-size: 11px;
  letter-spacing: 0.06em;
}
.asset-card-meta {
  display: grid;
  gap: 2px;
  padding: 8px 10px 4px;
  min-width: 0;
}
.asset-card-meta strong {
  font-size: 12.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.asset-card-meta span {
  font-size: 11px;
  opacity: 0.6;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.asset-card-actions {
  display: flex;
  gap: 4px;
  padding: 6px 8px 8px;
  flex-wrap: wrap;
}
.asset-card-actions button {
  display: inline-flex;
  align-items: center;
  gap: 3px;
  border: 1px solid rgba(128, 128, 128, 0.26);
  background: transparent;
  color: inherit;
  border-radius: 7px;
  padding: 3px 7px;
  font-size: 11.5px;
  cursor: pointer;
}
.asset-card-actions button:hover {
  border-color: var(--accent-color, #5b7cfa);
  color: var(--accent-color, #5b7cfa);
}
.asset-hub-footer {
  flex: none;
  display: flex;
  justify-content: space-between;
  gap: 12px;
  font-size: 11.5px;
  opacity: 0.55;
  border-top: 1px solid rgba(128, 128, 128, 0.16);
  padding-top: 8px;
}
</style>
