<script setup lang="ts">
import { Eye, Image as ImageIcon } from '@lucide/vue'
import type { ChatMessage } from '../types'
import { fileBadgeText, fileExtClass } from '../app-helpers'

/**
 * 气泡上的附件区：用户消息的文件切片、用户图片宫格，以及助手「已查看」的图片行。
 * 三种区块按有无数据各自渲染，用户消息与助手消息共用（样式在全局 styles.css 里）。
 */
withDefaults(
  defineProps<{
    files?: ChatMessage['files']
    images?: ChatMessage['images']
    viewedImages?: ChatMessage['viewedImages']
    /** 图片 id → data URI；未解析出来的显示占位图标。 */
    imageSources?: Record<string, string>
  }>(),
  { imageSources: () => ({}) }
)

const emit = defineEmits<{
  preview: [id: string, name: string]
}>()

function openFileLocation(path?: string): void {
  if (path) window.haoyue?.showItemInFolder?.(path)
}
</script>

<template>
  <div v-if="files?.length" class="user-files-grid">
    <button
      v-for="file in files"
      :key="file.id"
      type="button"
      class="user-file-chip"
      :title="`在文件夹中显示: ${file.path}`"
      @click="openFileLocation(file.path)"
    >
      <span class="file-ext-badge" :class="fileExtClass(file.extension)">
        {{ fileBadgeText(file.extension) }}
      </span>
      <span class="file-chip-name">{{ file.name }}</span>
    </button>
  </div>

  <div v-if="images?.length" class="user-image-grid" :class="{ single: images.length === 1 }">
    <button
      v-for="image in images"
      :key="image.id"
      type="button"
      class="user-image-button"
      :title="imageSources[image.id] ? `预览 ${image.name}` : image.name"
      @click="emit('preview', image.id, image.name)"
    >
      <img v-if="imageSources[image.id]" :src="imageSources[image.id]" :alt="image.name" />
      <span v-else class="user-image-placeholder"><ImageIcon :size="18" /></span>
      <span>{{ image.name }}</span>
    </button>
  </div>

  <div v-if="viewedImages?.length" class="image-view-list" aria-label="AI 已查看的图片">
    <button
      v-for="image in viewedImages"
      :key="image.id"
      type="button"
      class="image-view-row"
      :class="{ previewable: Boolean(imageSources[image.id]) }"
      :disabled="!imageSources[image.id]"
      :title="imageSources[image.id] ? `预览 ${image.name}` : image.name"
      @click="emit('preview', image.id, image.name)"
    >
      <span class="image-view-thumbnail">
        <img v-if="imageSources[image.id]" :src="imageSources[image.id]" :alt="image.name" />
        <ImageIcon v-else :size="16" />
      </span>
      <Eye :size="15" />
      <span>已查看</span>
      <small>{{ image.name }}</small>
    </button>
  </div>
</template>
