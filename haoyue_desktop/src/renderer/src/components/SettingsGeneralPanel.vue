<script setup lang="ts">
import { RefreshCw } from '@lucide/vue'
import { ref } from 'vue'
import { readSendKeyPreference } from '../app-helpers'
import SelectMenu from './SelectMenu.vue'
import ToolPolicyPanel from './ToolPolicyPanel.vue'

/**
 * 设置 → 常规：外观、回复语言、发送快捷键、运行时连接与工具执行策略。
 * 纯展示 + 事件上抛；语言与主题的落盘在设置外壳里，发送键偏好只影响本机，直接读写 localStorage。
 */
const props = defineProps<{
  theme: 'system' | 'light' | 'dark'
  replyLanguage: 'auto' | 'zh' | 'en'
  /** 正在执行的动作（如 language.set），用于禁用对应下拉。 */
  action: string
  daemonEndpoint: string
}>()

const emit = defineEmits<{
  changeTheme: [theme: 'system' | 'light' | 'dark']
  changeReplyLanguage: [language: 'auto' | 'zh' | 'en']
  reconnect: []
}>()

const THEME_OPTIONS = [
  { value: 'system', label: '跟随系统' },
  { value: 'light', label: '浅色' },
  { value: 'dark', label: '深色' }
]
const REPLY_LANGUAGE_OPTIONS = [
  { value: 'auto', label: '自动（跟随系统）', triggerLabel: '自动', description: '中文系统默认中文，其它系统默认英文' },
  { value: 'zh', label: '简体中文', triggerLabel: '中文' },
  { value: 'en', label: 'English' }
]
const SEND_KEY_OPTIONS = [
  { value: 'enter', label: 'Enter 发送', description: 'Shift+Enter 换行' },
  { value: 'ctrl-enter', label: 'Ctrl+Enter 发送', description: '裸 Enter 换行，适合多行输入' }
]

// 1.5 发送键偏好：localStorage 持久化，Composer 每次按键直读（改完立即生效）。
const sendKey = ref<'enter' | 'ctrl-enter'>(readSendKeyPreference())

function changeSendKey(value: string): void {
  sendKey.value = value as 'enter' | 'ctrl-enter'
  try { localStorage.setItem('haoyue.sendKey', sendKey.value) } catch { /* 隐私模式：仅本次会话生效 */ }
}
</script>

<template>
  <div class="settings-section-heading">
    <div>
      <h3>常规</h3>
    </div>
  </div>

  <section class="settings-group">
    <div class="settings-row">
      <div><strong>外观</strong><small>界面主题</small></div>
      <SelectMenu :model-value="props.theme" class="settings-select select-compact" :options="THEME_OPTIONS"
        label="外观" @update:model-value="emit('changeTheme', $event as 'system' | 'light' | 'dark')" />
    </div>
    <div class="settings-row">
      <div>
        <strong>回复语言</strong>
        <small>模型先识别输入语言，再以目标语言回复；跟随系统 = 中文系统默认中文</small>
      </div>
      <SelectMenu :model-value="props.replyLanguage" class="settings-select select-compact"
        :options="REPLY_LANGUAGE_OPTIONS" label="回复语言" :disabled="props.action === 'language.set'"
        @update:model-value="emit('changeReplyLanguage', $event as 'auto' | 'zh' | 'en')" />
    </div>
    <div class="settings-row">
      <div>
        <strong>发送快捷键</strong>
        <small>Enter 直接发送（Shift+Enter 换行）；Ctrl+Enter 发送时裸 Enter 换行，适合多行输入</small>
      </div>
      <SelectMenu :model-value="sendKey" class="settings-select select-compact" :options="SEND_KEY_OPTIONS"
        label="发送快捷键" @update:model-value="changeSendKey" />
    </div>
    <div class="settings-row">
      <div><strong>运行时Runtime</strong><small>{{ props.daemonEndpoint }}</small></div>
      <button class="secondary-button" @click="emit('reconnect')">
        <RefreshCw :size="15" /> 重新连接
      </button>
    </div>
  </section>

  <section class="settings-group">
    <div class="settings-section-heading">
      <div>
        <h3>工具执行策略</h3>
      </div>
    </div>
    <ToolPolicyPanel />
  </section>
</template>
