<script setup lang="ts">
import { Archive, Blocks, BookOpen, CalendarClock } from '@lucide/vue'
import { ref } from 'vue'
import logoUrl from '../../../../resources/logo.png?url'
import type { ProjectItem, ThreadItem } from '../types'
import { dayGreeting } from '../greeting'
import WorkspaceOverview from './WorkspaceOverview.vue'

/// 豆包式欢迎页（新会话空态）：头像 + 「你好，我是浩玥」+ 时段问候 +
/// 未绑定项目时的「绑定工作目录」引导 + 工作区速览卡片 +
/// 快捷入口胶囊（扩展/知识库/计划任务/已归档，对应豆包首页那排功能入口）。
/// 从 App.vue 拆出，以守住巨类行数预算（ADR-20261015-giant-class-budget.md）。

defineProps<{
  project?: ProjectItem
  thread?: ThreadItem
  /** 当前是未绑定项目的全局任务：显示「绑定工作目录」主按钮。 */
  showBindAction: boolean
  daemonConnected: boolean
}>()

const emit = defineEmits<{
  openWorkspace: []
  openExtensions: []
  openKnowledge: []
  openScheduledTasks: []
  openArchived: []
}>()

// 时段问候在组件挂载时取一次即可；欢迎页常驻期通常不会跨时段。
const greeting = ref(dayGreeting(new Date().getHours()))

/// 快捷入口都指向真实面板；图标与侧栏一致，避免同一功能两种视觉符号。
const quickEntries = [
  { key: 'extensions', label: '扩展与插件', icon: Blocks },
  { key: 'knowledge', label: '知识库', icon: BookOpen },
  { key: 'scheduled', label: '计划任务', icon: CalendarClock },
  { key: 'archived', label: '已归档', icon: Archive }
] as const

function openQuickEntry(key: (typeof quickEntries)[number]['key']): void {
  if (key === 'extensions') emit('openExtensions')
  else if (key === 'knowledge') emit('openKnowledge')
  else if (key === 'scheduled') emit('openScheduledTasks')
  else emit('openArchived')
}
</script>

<template>
  <div class="welcome-hero">
    <img :src="logoUrl" alt="" />
    <h1>你好，我是浩玥</h1>
  </div>
  <p class="welcome-subtitle">{{ greeting }}，今天想让我帮你做点什么？</p>
  <p v-if="project" class="welcome-project-path" :title="project.path">{{ project.name }} · {{ project.path }}</p>
  <p v-else class="welcome-project-path">未绑定工作目录</p>
  <div v-if="showBindAction" class="welcome-workspace-actions">
    <button class="primary-button empty-state-action" @click="emit('openWorkspace')">选择文件夹，绑定工作目录</button>
  </div>
  <WorkspaceOverview
    v-if="project && daemonConnected && !thread?.archived"
    :key="project.id"
    :workspace-path="project.path"
  />
  <div class="welcome-chip-row" aria-label="快捷入口">
    <button
      v-for="entry in quickEntries"
      :key="entry.key"
      type="button"
      class="welcome-chip"
      @click="openQuickEntry(entry.key)"
    >
      <component :is="entry.icon" :size="14" aria-hidden="true" />
      <span>{{ entry.label }}</span>
    </button>
  </div>
</template>
