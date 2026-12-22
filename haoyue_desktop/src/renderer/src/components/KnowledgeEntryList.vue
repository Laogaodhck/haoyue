<script setup lang="ts">
import { BookMarked, BookOpen, ChevronDown, ChevronRight, Pencil, RefreshCw, Trash2 } from '@lucide/vue'
import type { KnowledgeEntry } from '../knowledge-types'
import { splitEntryTags } from '../use-knowledge-entries'

/**
 * 条目列表：折叠/展开、检索高亮、标签精确筛选、编辑与删除入口。
 * 数据与动作都由页面传入，本组件不持有任何请求状态。
 */
defineProps<{
  entries: KnowledgeEntry[]
  loading: boolean
  hasQuery: boolean
  expandedIds: Set<number>
  activeNotebookId: number | null
  highlight: (text: string) => string
  formatTime: (iso: string) => string
  sourceIcon: (kind: string) => unknown
}>()

const emit = defineEmits<{
  toggle: [id: number]
  filterTag: [tag: string]
  edit: [entry: KnowledgeEntry]
  remove: [entry: KnowledgeEntry]
}>()

function tagsOf(entry: KnowledgeEntry): string[] {
  return splitEntryTags(entry.tags)
}
</script>

<template>
  <div class="knowledge-list">
    <div v-if="loading && entries.length === 0" class="knowledge-empty">
      <RefreshCw :size="30" class="spinning" />
      <strong>正在加载知识…</strong>
    </div>
    <div v-else-if="entries.length === 0" class="knowledge-empty">
      <BookOpen :size="34" />
      <strong>{{ hasQuery ? '没有匹配的知识' : '暂无知识条目' }}</strong>
      <span>{{
        hasQuery
          ? '换个关键词试试。'
          : 'Agent 会在对话中自动沉淀经验（knowledge_save），也可以点「添加知识」手动记录，或在笔记本中导入文件、抓取网页。'
      }}</span>
    </div>
    <div v-else class="knowledge-items">
      <div v-for="entry in entries" :key="entry.id" class="knowledge-row">
        <button
          class="knowledge-expand"
          type="button"
          :aria-label="expandedIds.has(entry.id) ? '收起' : '展开'"
          @click="emit('toggle', entry.id)"
        >
          <ChevronDown v-if="expandedIds.has(entry.id)" :size="15" />
          <ChevronRight v-else :size="15" />
        </button>
        <div class="knowledge-main" @click="emit('toggle', entry.id)">
          <div class="knowledge-row-head">
            <strong v-html="highlight(entry.title)" />
            <span
              v-if="activeNotebookId === null && entry.notebookName"
              class="inline-badge kb-attribution"
              :title="`来自笔记本「${entry.notebookName}」`"
            >
              <BookMarked :size="11" /> {{ entry.notebookName }}
            </span>
            <span
              v-if="entry.sourceId && entry.sourceTitle && entry.sourceTitle !== entry.title"
              class="inline-badge kb-attribution"
              :title="entry.sourceLocator ? `来源：${entry.sourceLocator}` : '来自收录来源'"
            >
              <component :is="sourceIcon(entry.sourceKind ?? '')" :size="11" /> {{ entry.sourceTitle }}
            </span>
            <button
              v-for="tag in tagsOf(entry)"
              :key="tag"
              class="inline-badge knowledge-tag"
              type="button"
              :title="`精确筛选标签「${tag}」`"
              @click.stop="emit('filterTag', tag)"
            >
              {{ tag }}
            </button>
          </div>
          <p v-if="!expandedIds.has(entry.id)" class="clamped" v-html="highlight(entry.content)" />
          <p v-else v-html="highlight(entry.content)" />
          <small>
            更新于 {{ formatTime(entry.updatedAt) }}
            <template v-if="expandedIds.has(entry.id)">
              · 创建于 {{ formatTime(entry.createdAt) }} · {{ entry.content.length }} 字
            </template>
          </small>
        </div>
        <div class="knowledge-row-actions">
          <button class="icon-button compact" title="编辑" @click="emit('edit', entry)">
            <Pencil :size="14" />
          </button>
          <button class="icon-button compact danger-icon" title="删除" @click="emit('remove', entry)">
            <Trash2 :size="14" />
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
