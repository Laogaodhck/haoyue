<script setup lang="ts">
import { Download, ExternalLink, RefreshCw, RotateCcw, X } from '@lucide/vue'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { AccelStatus, AppInfo, UpdateChannel, UpdateStatus } from '../../../shared/ipc'
import logoUrl from '../../../../resources/logo.png?url'
import { useEscapeClose } from '../use-escape-close'
import { useFocusTrap } from '../use-focus-trap'

const props = defineProps<{
  open: boolean
  appInfo: AppInfo | null
  /** Runtime 侧协议版本（握手回报；7.7 让「桌面 ↔ daemon 版本匹配」在关于页可见）。 */
  protocolVersion?: string
}>()
const emit = defineEmits<{
  close: []
}>()

const aboutEl = ref<HTMLElement | null>(null)
useEscapeClose(
  () => props.open,
  () => emit('close')
)
useFocusTrap(
  () => props.open,
  () => aboutEl.value
)

const platformNames: Record<string, string> = {
  win32: 'Windows',
  darwin: 'macOS',
  linux: 'Linux'
}

function platformLabel(): string {
  const raw = props.appInfo?.platform
  return (raw && platformNames[raw]) || raw || '未知'
}

const status = ref<UpdateStatus | null>(null)
const busy = ref(false)
const actionError = ref('')
let unsubscribeStatus: (() => void) | null = null

// 本地模型 GPU 加速扩展（CUDA 12）：仅 Tauri 壳提供（Electron 版安装包已内置 CUDA 后端）。
const hasAccelApi = Boolean(window.haoyue?.accel)
const accelStatus = ref<AccelStatus | null>(null)
let unsubscribeAccel: (() => void) | null = null

function applyAccelStatus(next: AccelStatus): void {
  accelStatus.value = next
}

const accelPhase = computed(() => accelStatus.value?.phase ?? 'idle')
const accelPercent = computed(() => {
  if (typeof accelStatus.value?.progress === 'number') return accelStatus.value.progress
  const { transferred, total } = accelStatus.value ?? {}
  if (transferred && total) return Math.round((transferred / total) * 100)
  return 0
})

const phase = computed(() => status.value?.phase ?? 'idle')
const disabled = computed(() => phase.value === 'disabled')
const checking = computed(() => phase.value === 'checking' || busy.value)
const lastCheckedLabel = computed(() => {
  const raw = status.value?.lastCheckedAt
  if (!raw) return ''
  const date = new Date(raw)
  if (Number.isNaN(date.getTime())) return ''
  const pad = (value: number): string => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
})

function applyStatus(next: UpdateStatus): void {
  status.value = next
}

async function refreshStatus(): Promise<void> {
  try {
    applyStatus(await window.haoyue.updates.status())
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error)
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) {
      actionError.value = ''
      void refreshStatus()
      unsubscribeStatus?.()
      unsubscribeStatus = window.haoyue.updates.onStatus(applyStatus)
      if (hasAccelApi && window.haoyue.accel) {
        unsubscribeAccel?.()
        unsubscribeAccel = window.haoyue.accel.onStatus(applyAccelStatus)
        void window.haoyue.accel
          .status()
          .then(applyAccelStatus)
          .catch((error: unknown) => {
            actionError.value = error instanceof Error ? error.message : String(error)
          })
      }
    } else {
      unsubscribeStatus?.()
      unsubscribeStatus = null
      unsubscribeAccel?.()
      unsubscribeAccel = null
    }
  }
)

onBeforeUnmount(() => {
  unsubscribeStatus?.()
  unsubscribeAccel?.()
})

async function installAccel(): Promise<void> {
  const api = window.haoyue.accel
  if (!api || accelPhase.value === 'downloading') return
  actionError.value = ''
  try {
    applyAccelStatus(await api.install())
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error)
  }
}

async function importAccel(): Promise<void> {
  const api = window.haoyue.accel
  if (!api || accelPhase.value === 'downloading') return
  actionError.value = ''
  try {
    applyAccelStatus(await api.importLocal())
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error)
  }
}

async function removeAccel(): Promise<void> {
  const api = window.haoyue.accel
  if (!api || accelPhase.value === 'downloading') return
  actionError.value = ''
  try {
    applyAccelStatus(await api.remove())
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error)
  }
}

async function checkForUpdates(): Promise<void> {
  if (checking.value) return
  busy.value = true
  actionError.value = ''
  try {
    applyStatus(await window.haoyue.updates.checkForUpdates())
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error)
  } finally {
    busy.value = false
  }
}

async function changeChannel(channel: UpdateChannel): Promise<void> {
  if (checking.value || status.value?.channel === channel) return
  busy.value = true
  actionError.value = ''
  try {
    applyStatus(await window.haoyue.updates.setChannel(channel))
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error)
  } finally {
    busy.value = false
  }
}

async function skipCurrentVersion(): Promise<void> {
  const version = status.value?.latestVersion
  if (!version) return
  busy.value = true
  try {
    applyStatus(await window.haoyue.updates.skipVersion(version))
  } catch (error) {
    actionError.value = error instanceof Error ? error.message : String(error)
  } finally {
    busy.value = false
  }
}

async function installUpdate(): Promise<void> {
  busy.value = true
  try {
    await window.haoyue.updates.install()
  } catch (error) {
    busy.value = false
    actionError.value = error instanceof Error ? error.message : String(error)
  }
}

function openReleasesPage(): void {
  void window.haoyue.web.openExternal('https://github.com/Laogaodhck/haoyue/releases')
}

function formatBytes(bytes?: number): string {
  if (!bytes || bytes <= 0) return ''
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`
}

const percent = computed(() => {
  if (typeof status.value?.progress === 'number') return status.value.progress
  const { transferred, total } = status.value ?? {}
  if (transferred && total) return Math.round((transferred / total) * 100)
  return 0
})
</script>

<template>
  <Transition name="modal-fade">
    <div v-if="open" class="modal-backdrop about-backdrop" @mousedown.self="emit('close')">
      <section
        ref="aboutEl"
        class="about-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="about-title"
        tabindex="-1"
      >
        <header class="about-header">
          <div class="brand-lockup about-lockup">
            <img :src="logoUrl" alt="" />
            <div>
              <h2 id="about-title">Haoyue（浩玥）</h2>
              <p>AI Agent</p>
            </div>
          </div>
          <button class="icon-button" title="关闭" @click="emit('close')"><X :size="18" /></button>
        </header>

        <dl class="about-meta">
          <div class="about-row">
            <dt>版本</dt>
            <dd class="about-version">
              v{{ appInfo?.version ?? '—' }}
              <button
                class="about-update-button"
                type="button"
                :disabled="checking || disabled"
                @click="checkForUpdates"
              >
                <RefreshCw :size="12" :class="{ spin: checking }" />
                {{ phase === 'checking' || busy ? '检查中…' : '检查更新' }}
              </button>
            </dd>
          </div>
          <div class="about-row">
            <dt>更新通道</dt>
            <dd class="about-channel" role="group" aria-label="更新通道">
              <button
                type="button"
                class="about-channel-option"
                :class="{ active: (status?.channel ?? 'stable') === 'stable' }"
                :disabled="disabled || busy"
                @click="changeChannel('stable')"
              >
                稳定版
              </button>
              <button
                type="button"
                class="about-channel-option"
                :class="{ active: status?.channel === 'beta' }"
                :disabled="disabled || busy"
                title="接收预发布版本（需发布端同时提供 beta 通道清单）"
                @click="changeChannel('beta')"
              >
                测试版
              </button>
            </dd>
          </div>
          <div class="about-row">
            <dt>平台</dt>
            <dd>{{ platformLabel() }}</dd>
          </div>
          <div class="about-row">
            <dt>Runtime 协议</dt>
            <dd>v{{ protocolVersion ?? '未连接' }}</dd>
          </div>
          <div class="about-row">
            <dt>作者</dt>
            <dd>老高（QQ：846193）</dd>
          </div>
        </dl>

        <p class="about-description">基于 .NET 构建的现代化、高性能 AI Agent，为 AI 驱动的编码助手提供完整平台。</p>

        <div class="about-update-panel" aria-live="polite">
          <p v-if="disabled" class="about-update-status">
            {{ status?.message || '当前环境未启用自动更新' }}，可
            <button type="button" class="about-update-link" @click="openReleasesPage">前往 GitHub Releases</button>
            手动下载安装包。
          </p>
          <p v-else-if="phase === 'checking'" class="about-update-status">正在检查更新…</p>
          <p v-else-if="phase === 'not-available'" class="about-update-status">
            已是最新版本<span v-if="status?.currentVersion">（v{{ status.currentVersion }}）</span>。
          </p>
          <template v-else-if="phase === 'available' || phase === 'downloading'">
            <template v-if="status?.manualDownload">
              <p class="about-update-status about-update-available">
                发现新版本 v{{ status?.latestVersion }}，请下载对应 Linux 安装包（tar.gz / deb / rpm）覆盖安装。
              </p>
              <div class="about-update-actions">
                <button type="button" class="about-update-primary" @click="openReleasesPage">
                  <Download :size="13" /> 前往下载
                </button>
                <button type="button" class="about-update-link" @click="skipCurrentVersion">跳过此版本</button>
              </div>
            </template>
            <template v-else>
              <p class="about-update-status about-update-available">
                发现新版本 v{{ status?.latestVersion }}，正在后台下载
                <span v-if="percent > 0"
                  >（{{ percent }}%<template v-if="formatBytes(status?.transferred)">
                    · {{ formatBytes(status?.transferred) }} / {{ formatBytes(status?.total) }}</template
                  >）</span
                >
              </p>
              <div
                v-if="percent > 0"
                class="about-update-progress"
                role="progressbar"
                :aria-valuenow="percent"
                aria-valuemin="0"
                aria-valuemax="100"
              >
                <span :style="{ width: `${percent}%` }" />
              </div>
              <button type="button" class="about-update-link" @click="skipCurrentVersion">跳过此版本</button>
            </template>
          </template>
          <template v-else-if="phase === 'downloaded'">
            <p class="about-update-status about-update-available">
              新版本 v{{ status?.latestVersion }} 已下载完成，重启后自动安装。
            </p>
            <div class="about-update-actions">
              <button type="button" class="about-update-primary" :disabled="busy" @click="installUpdate">
                <RotateCcw :size="13" /> 重启并安装
              </button>
              <button type="button" class="about-update-link" @click="skipCurrentVersion">跳过此版本</button>
              <button type="button" class="about-update-link" @click="openReleasesPage">
                <Download :size="12" /> 手动下载
              </button>
            </div>
          </template>
          <template v-else-if="phase === 'error'">
            <p class="about-update-status about-update-error">
              检查或下载更新失败{{ status?.message ? `：${status.message}` : '' }}
              <button type="button" class="about-update-link" @click="checkForUpdates">重试</button>
            </p>
          </template>
          <p v-else-if="status?.message" class="about-update-status">{{ status.message }}</p>
          <p v-else class="about-update-status">点击「检查更新」获取最新版本，更新会在后台静默下载。</p>
          <p v-if="actionError" class="about-update-status about-update-error">{{ actionError }}</p>
          <p v-if="lastCheckedLabel" class="about-update-status about-update-meta">
            上次检查：{{ lastCheckedLabel
            }}<template v-if="status?.skippedVersion">
              · 已跳过版本 v{{ status.skippedVersion }}（手动检查可恢复）</template
            >
          </p>

          <details v-if="status?.releaseNotes" class="about-release-notes" open>
            <summary>更新说明（v{{ status.latestVersion }}）</summary>
            <pre>{{ status.releaseNotes }}</pre>
          </details>
        </div>

        <div v-if="hasAccelApi" class="about-accel-panel" aria-live="polite">
          <div class="about-accel-head">
            <span class="about-accel-title">本地模型 GPU 加速（CUDA 12）</span>
            <span v-if="accelStatus" class="about-accel-badge" :class="{ installed: accelStatus.installed }">{{
              accelStatus.installed ? '已安装' : accelPhase === 'unsupported' ? '不可用' : '未安装'
            }}</span>
          </div>
          <p v-if="accelStatus?.phase === 'unsupported'" class="about-update-status">
            {{ accelStatus.message || '当前环境不支持安装 CUDA 加速扩展。' }}
          </p>
          <template v-else-if="accelStatus?.installed">
            <p class="about-update-status about-update-available">
              {{ accelStatus.message || 'CUDA 12 加速扩展已安装，本地模型将使用 NVIDIA GPU 加速。' }}
            </p>
            <div class="about-update-actions">
              <button type="button" class="about-update-primary" @click="removeAccel">
                <RotateCcw :size="13" /> 移除加速扩展（恢复 CPU）
              </button>
            </div>
          </template>
          <template v-else-if="accelPhase === 'downloading'">
            <p class="about-update-status about-update-available">
              {{ accelStatus?.message || '正在下载 CUDA 12 加速扩展…' }}
              <span v-if="accelPercent > 0"
                >（{{ accelPercent }}%<template v-if="formatBytes(accelStatus?.transferred)">
                  · {{ formatBytes(accelStatus?.transferred) }} / {{ formatBytes(accelStatus?.total) }}</template
                >）</span
              >
            </p>
            <div
              v-if="accelPercent > 0"
              class="about-update-progress"
              role="progressbar"
              :aria-valuenow="accelPercent"
              aria-valuemin="0"
              aria-valuemax="100"
            >
              <span :style="{ width: `${accelPercent}%` }" />
            </div>
          </template>
          <template v-else>
            <p class="about-update-status" :class="{ 'about-update-error': accelPhase === 'error' }">
              {{
                accelPhase === 'error' && accelStatus?.message
                  ? accelStatus.message
                  : '精简安装包默认仅含 CPU 推理后端；NVIDIA 显卡可按需下载 CUDA 12 加速扩展，重启应用后生效。'
              }}
            </p>
            <div class="about-update-actions">
              <button type="button" class="about-update-primary" @click="installAccel">
                <Download :size="13" /> {{ accelPhase === 'error' ? '重试安装' : '下载并安装加速扩展' }}
              </button>
              <button type="button" class="about-update-link" @click="importAccel">导入本地扩展包（离线）</button>
            </div>
          </template>
        </div>

        <nav class="about-links" aria-label="Haoyue 相关链接">
          <a href="https://haoyue.hoilai.com" target="_blank" rel="noreferrer"> 官网 <ExternalLink :size="13" /> </a>
          <a href="https://haoyue.hoilai.com/doc/" target="_blank" rel="noreferrer">
            文档 <ExternalLink :size="13" />
          </a>
          <a href="https://github.com/Laogaodhck/haoyue" target="_blank" rel="noreferrer">
            GitHub <ExternalLink :size="13" />
          </a>
        </nav>

        <footer class="about-footer">MIT License · © 2026 Haoyue</footer>
      </section>
    </div>
  </Transition>
</template>

<style scoped>
.about-update-meta {
  font-size: 11.5px;
  opacity: 0.6;
}
.about-channel {
  display: inline-flex;
  gap: 6px;
}
.about-channel-option {
  border: 1px solid var(--border-subtle, rgba(128, 128, 128, 0.3));
  background: transparent;
  color: inherit;
  border-radius: 999px;
  padding: 2px 10px;
  font-size: 12px;
  cursor: pointer;
  opacity: 0.75;
}
.about-channel-option.active {
  opacity: 1;
  border-color: var(--accent-color, #5b7cfa);
  color: var(--accent-color, #5b7cfa);
  font-weight: 600;
}
.about-channel-option:disabled {
  cursor: default;
  opacity: 0.45;
}
.about-update-panel {
  display: grid;
  gap: 8px;
  margin: 6px 0 10px;
}
.about-update-progress {
  height: 5px;
  border-radius: 999px;
  background: rgba(128, 128, 128, 0.22);
  overflow: hidden;
}
.about-update-progress span {
  display: block;
  height: 100%;
  background: var(--accent-color, #5b7cfa);
  transition: width 0.2s ease;
}
.about-update-actions {
  display: flex;
  align-items: center;
  flex-wrap: wrap;
  gap: 10px;
}
.about-update-primary {
  display: inline-flex;
  align-items: center;
  gap: 5px;
  border: none;
  border-radius: 8px;
  padding: 6px 12px;
  font-size: 13px;
  font-weight: 600;
  color: #fff;
  background: var(--accent-color, #5b7cfa);
  cursor: pointer;
}
.about-update-primary:disabled {
  opacity: 0.6;
  cursor: default;
}
.about-update-status.about-update-error {
  color: #d9534f;
}
.about-release-notes {
  border: 1px solid rgba(128, 128, 128, 0.22);
  border-radius: 8px;
  padding: 8px 10px;
  max-height: 180px;
  overflow: auto;
}
.about-release-notes summary {
  cursor: pointer;
  font-size: 12.5px;
  font-weight: 600;
  margin-bottom: 6px;
}
.about-release-notes pre {
  margin: 0;
  white-space: pre-wrap;
  word-break: break-word;
  font-size: 12px;
  line-height: 1.55;
  font-family: inherit;
}
.about-accel-panel {
  display: grid;
  gap: 8px;
  margin: 0 0 10px;
  padding: 8px 10px;
  border: 1px solid rgba(128, 128, 128, 0.22);
  border-radius: 8px;
}
.about-accel-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 8px;
}
.about-accel-title {
  font-size: 12.5px;
  font-weight: 600;
}
.about-accel-badge {
  border-radius: 999px;
  padding: 1px 8px;
  font-size: 11px;
  border: 1px solid rgba(128, 128, 128, 0.35);
  opacity: 0.75;
}
.about-accel-badge.installed {
  border-color: var(--accent-color, #5b7cfa);
  color: var(--accent-color, #5b7cfa);
  opacity: 1;
}
</style>
