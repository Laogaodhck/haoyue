<script setup lang="ts">
import { ExternalLink, FileText, LoaderCircle, X } from '@lucide/vue'
import { computed, ref, watch } from 'vue'
import type { AssetItem, DocumentPreviewResult } from '../../../shared/ipc'
import { useEscapeClose } from '../use-escape-close'

/** 应用内产物预览：docx/xlsx/pptx 解析为 HTML，文本类展示原文，图片加载数据 URL。 */
const props = defineProps<{
  asset: AssetItem | null
}>()

const emit = defineEmits<{
  close: []
}>()

const loading = ref(false)
const result = ref<DocumentPreviewResult | null>(null)
const imageUrl = ref('')
let requestToken = 0

const ext = computed(() => (props.asset?.extension ?? '').replace(/^\./, '').toLowerCase())
const isImage = computed(() => props.asset?.kind === 'image')
const isVideo = computed(() => props.asset?.kind === 'video')
const title = computed(() => props.asset?.name ?? '产物预览')

function close(): void {
  emit('close')
}

useEscapeClose(() => Boolean(props.asset), close)

async function openWithSystem(): Promise<void> {
  if (!props.asset) return
  const error = await window.haoyue.app.openPath(props.asset.path).catch((reason: unknown) => String(reason))
  if (error) result.value = { ok: false, kind: 'text', content: '', error: `系统打开失败：${error}` }
}

async function loadPreview(asset: AssetItem | null): Promise<void> {
  requestToken++
  const token = requestToken
  result.value = null
  imageUrl.value = ''
  if (!asset) return
  if (asset.kind === 'image') {
    loading.value = true
    try {
      const media = await window.haoyue.readFileBase64(asset.path)
      if (token === requestToken) {
        if (media) imageUrl.value = media.data
        else result.value = { ok: false, kind: 'text', content: '', error: '读取图片内容失败' }
      }
    } catch (error) {
      if (token === requestToken) {
        result.value = { ok: false, kind: 'text', content: '', error: error instanceof Error ? error.message : String(error) }
      }
    } finally {
      if (token === requestToken) loading.value = false
    }
    return
  }
  loading.value = true
  try {
    const preview = await window.haoyue.assets.preview(asset.path)
    if (token === requestToken) result.value = preview
  } catch (error) {
    if (token === requestToken) {
      result.value = { ok: false, kind: 'text', content: '', error: error instanceof Error ? error.message : String(error) }
    }
  } finally {
    if (token === requestToken) loading.value = false
  }
}

watch(() => props.asset, (asset) => { void loadPreview(asset) }, { immediate: true })
</script>

<template>
  <Transition name="modal-fade">
    <div v-if="asset" class="modal-backdrop asset-preview-backdrop" @mousedown.self="close">
      <section class="asset-preview-dialog" role="dialog" aria-modal="true" aria-label="产物预览">
        <header class="asset-preview-header">
          <div class="asset-preview-title">
            <FileText :size="16" />
            <strong :title="asset.path">{{ title }}</strong>
            <span class="asset-preview-ext">{{ ext.toUpperCase() || 'FILE' }}</span>
          </div>
          <div class="asset-preview-actions">
            <button type="button" class="asset-preview-button" @click="openWithSystem">
              <ExternalLink :size="13" /> 系统打开
            </button>
            <button type="button" class="icon-button" title="关闭" @click="close"><X :size="18" /></button>
          </div>
        </header>

        <div class="asset-preview-body">
          <div v-if="loading" class="asset-preview-state"><LoaderCircle :size="18" class="spin" /> 正在解析预览…</div>
          <template v-else-if="isImage">
            <img v-if="imageUrl" class="asset-preview-image" :src="imageUrl" :alt="title" />
            <p v-else class="asset-preview-state">{{ result?.error || '图片加载失败' }}</p>
          </template>
          <p v-else-if="isVideo" class="asset-preview-state">
            视频产物请使用「系统打开」播放（Chrome 内核不支持在此处预览常见视频封装）。
          </p>
          <div v-else-if="result?.ok && result.kind === 'html'" class="asset-preview-html" v-html="result.content" />
          <pre v-else-if="result?.ok" class="asset-preview-text">{{ result.content }}</pre>
          <p v-else class="asset-preview-state asset-preview-error">
            {{ result?.error || '暂不支持预览该文件' }}
          </p>
        </div>
      </section>
    </div>
  </Transition>
</template>

<style scoped>
.asset-preview-backdrop {
  z-index: 1150;
}
.asset-preview-dialog {
  width: min(900px, calc(100vw - 64px));
  max-height: calc(100vh - 88px);
  display: flex;
  flex-direction: column;
  border-radius: 14px;
  overflow: hidden;
  background: var(--surface-color, #1e1f24);
  color: var(--text-primary, #f3f4f6);
  border: 1px solid rgba(128, 128, 128, 0.25);
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.4);
}
.asset-preview-header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 12px;
  padding: 10px 14px;
  border-bottom: 1px solid rgba(128, 128, 128, 0.18);
}
.asset-preview-title {
  display: flex;
  align-items: center;
  gap: 8px;
  min-width: 0;
}
.asset-preview-title strong {
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
  font-size: 13.5px;
}
.asset-preview-ext {
  font-size: 10.5px;
  padding: 1px 6px;
  border-radius: 5px;
  background: rgba(91, 124, 250, 0.18);
  color: var(--accent-color, #5b7cfa);
  flex: none;
}
.asset-preview-actions {
  display: flex;
  align-items: center;
  gap: 8px;
  flex: none;
}
.asset-preview-button {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: 1px solid rgba(128, 128, 128, 0.3);
  background: transparent;
  color: inherit;
  border-radius: 8px;
  padding: 5px 10px;
  font-size: 12.5px;
  cursor: pointer;
}
.asset-preview-body {
  padding: 14px 16px;
  overflow: auto;
  flex: 1;
  min-height: 120px;
}
.asset-preview-state {
  display: flex;
  align-items: center;
  gap: 8px;
  margin: 0;
  font-size: 13px;
  opacity: 0.8;
}
.asset-preview-error {
  color: #d9534f;
  opacity: 1;
}
.asset-preview-image {
  display: block;
  max-width: 100%;
  max-height: calc(100vh - 200px);
  margin: 0 auto;
  border-radius: 8px;
}
.asset-preview-text {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12.5px;
  line-height: 1.6;
  font-family: ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;
}
.asset-preview-html {
  font-size: 13px;
  line-height: 1.65;
  word-break: break-word;
}
.asset-preview-html :deep(h1),
.asset-preview-html :deep(h2),
.asset-preview-html :deep(h3),
.asset-preview-html :deep(h4),
.asset-preview-html :deep(h5) {
  margin: 12px 0 6px;
  line-height: 1.35;
}
.asset-preview-html :deep(p) {
  margin: 0 0 8px;
}
.asset-preview-html :deep(table) {
  border-collapse: collapse;
  width: 100%;
  font-size: 12px;
}
.asset-preview-html :deep(td) {
  border: 1px solid rgba(128, 128, 128, 0.28);
  padding: 4px 8px;
  vertical-align: top;
  min-width: 48px;
}
.asset-preview-html :deep(tr:first-child td) {
  background: rgba(128, 128, 128, 0.12);
  font-weight: 600;
}
.asset-preview-html :deep(.ooxml-table-wrap) {
  overflow: auto;
  max-width: 100%;
}
.asset-preview-html :deep(.ooxml-slide) {
  border: 1px solid rgba(128, 128, 128, 0.22);
  border-radius: 10px;
  padding: 10px 12px;
  margin-bottom: 10px;
}
.asset-preview-html :deep(.ooxml-slide-index) {
  font-size: 11px;
  opacity: 0.55;
  margin-bottom: 4px;
}
.asset-preview-html :deep(.ooxml-empty),
.asset-preview-html :deep(.ooxml-truncated) {
  opacity: 0.6;
  font-style: italic;
}
</style>