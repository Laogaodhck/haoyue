<script setup lang="ts">
import {
  ArrowRight,
  CheckCircle2,
  Cloud,
  Cpu,
  Globe2,
  HardDrive,
  LoaderCircle,
  Rocket,
  Server,
  Sparkles,
  X
} from '@lucide/vue'
import { computed, onBeforeUnmount, ref, watch } from 'vue'
import type { EnvironmentDetection } from '../../../shared/ipc'
import logoUrl from '../../../../resources/logo.png?url'
import { useModelCatalog } from '../model-catalog'
import { useEscapeClose } from '../use-escape-close'
import { useFocusTrap } from '../use-focus-trap'

/**
 * 首次启动新手引导：无任何模型提供商时自动弹出一次（每台设备可永久跳过）。
 * 探测本机内存/GPU/Ollama/LM Studio，给出三条落地路径：本地模型 / 云端 API / 局域网 Runtime。
 */
const props = defineProps<{
  open: boolean
  /** Runtime 是否已连接；离线时仅做展示与入口跳转。 */
  connected?: boolean
}>()

const emit = defineEmits<{
  close: []
  /** 永久跳过（写入 localStorage，不再自动弹出）。 */
  skip: []
  choose: [option: 'local' | 'cloud' | 'lan']
}>()

const dialogEl = ref<HTMLElement | null>(null)
useEscapeClose(
  () => props.open,
  () => emit('close')
)
useFocusTrap(
  () => props.open,
  () => dialogEl.value
)

const { providers } = useModelCatalog()
const detecting = ref(false)
const detection = ref<EnvironmentDetection | null>(null)
const detectError = ref('')

const providerCount = computed(() => (Array.isArray(providers.value) ? providers.value.length : 0))
const configured = computed(() => providerCount.value > 0)

const availableRuntimes = computed(() => (detection.value?.localRuntimes ?? []).filter((runtime) => runtime.available))
const recommendedLocal = computed(() => detection.value?.recommendations ?? [])
const ollamaPullTag = computed(() => {
  const memory = detection.value?.totalMemoryGB ?? 8
  if (memory >= 32) return 'qwen2.5:32b'
  if (memory >= 16) return 'qwen2.5:14b'
  if (memory >= 8) return 'qwen2.5:7b'
  return 'qwen2.5:3b'
})
const pullCommand = computed(() => `ollama pull ${ollamaPullTag.value}`)
const copiedCommand = ref(false)

async function copyPullCommand(): Promise<void> {
  try {
    await navigator.clipboard.writeText(pullCommand.value)
    copiedCommand.value = true
    setTimeout(() => {
      copiedCommand.value = false
    }, 1800)
  } catch {
    detectError.value = `请手动执行：${pullCommand.value}`
  }
}
const gpuSummary = computed(() => {
  const gpus = detection.value?.gpus ?? []
  return gpus.length > 0 ? gpus.join(' / ') : '未检测到独立显卡（可使用 CPU 或云端 API）'
})

async function runDetection(): Promise<void> {
  if (detecting.value) return
  detecting.value = true
  detectError.value = ''
  try {
    detection.value = await window.haoyue.system.detectEnvironment()
  } catch (error) {
    detectError.value = error instanceof Error ? error.message : String(error)
  } finally {
    detecting.value = false
  }
}

watch(
  () => props.open,
  (open) => {
    if (open) void runDetection()
  }
)

onBeforeUnmount(() => {
  detection.value = null
})

function runtimeSummary(): string {
  if (!detection.value) return '正在检测…'
  if (availableRuntimes.value.length === 0) return '未检测到运行中的 Ollama / LM Studio'
  return availableRuntimes.value
    .map((runtime) => {
      const count = runtime.models.length
      return `${runtime.label} 运行中${count > 0 ? `（${count} 个模型）` : ''}`
    })
    .join(' · ')
}
</script>

<template>
  <Transition name="modal-fade">
    <div v-if="open" class="modal-backdrop onboarding-backdrop" @mousedown.self="emit('close')">
      <section
        ref="dialogEl"
        class="onboarding-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="onboarding-title"
        tabindex="-1"
      >
        <header class="onboarding-header">
          <div class="onboarding-brand">
            <img :src="logoUrl" alt="" />
            <div>
              <h2 id="onboarding-title">欢迎使用 Haoyue（浩玥）</h2>
              <p>三步内完成初次配置，马上开始第一次对话。</p>
            </div>
          </div>
          <button class="icon-button" type="button" title="关闭" @click="emit('close')"><X :size="18" /></button>
        </header>

        <div v-if="configured" class="onboarding-done">
          <CheckCircle2 :size="38" />
          <h3>模型已就绪</h3>
          <p>已配置 {{ providerCount }} 个模型提供商，可以在输入框里直接提问了。</p>
          <button type="button" class="onboarding-primary" @click="emit('close')">
            <Rocket :size="15" /> 开始使用
          </button>
        </div>

        <template v-else>
          <p v-if="props.connected === false" class="onboarding-offline-note">
            当前未连接到 Haoyue Runtime：可以先完成下面的配置入口，Runtime 恢复连接后立即生效。
          </p>

          <!-- 本机环境探测 -->
          <section class="onboarding-detect" aria-live="polite">
            <div class="onboarding-detect-title">
              <Cpu :size="15" />
              <strong>本机环境</strong>
              <LoaderCircle v-if="detecting" :size="14" class="spin" />
              <button v-if="!detecting" type="button" class="onboarding-refresh" @click="runDetection">重新检测</button>
            </div>
            <div v-if="detection" class="onboarding-detect-grid">
              <div class="onboarding-detect-item">
                <HardDrive :size="14" />
                <span
                  >内存 {{ detection.totalMemoryGB }} GB（可用 {{ detection.freeMemoryGB }} GB）·
                  {{ detection.cpuCount }} 核 CPU<template v-if="detection.diskFreeGB !== undefined">
                    · 磁盘可用 {{ detection.diskFreeGB }} GB</template
                  ></span
                >
              </div>
              <div class="onboarding-detect-item">
                <Sparkles :size="14" />
                <span>显卡：{{ gpuSummary }}</span>
              </div>
              <div class="onboarding-detect-item">
                <Server :size="14" />
                <span>本地模型服务：{{ runtimeSummary() }}</span>
              </div>
            </div>
            <p v-else-if="detectError" class="onboarding-offline-note">环境检测失败：{{ detectError }}</p>
            <p v-else class="onboarding-detect-item">正在检测本机硬件与本地模型服务…</p>
          </section>

          <!-- 三条路径 -->
          <div class="onboarding-options">
            <article class="onboarding-option onboarding-option-local">
              <div class="onboarding-option-head">
                <span class="onboarding-option-icon"><Server :size="18" /></span>
                <div>
                  <h3>本地模型</h3>
                  <p>数据不出本机，离线可用，不产生 API 费用。</p>
                </div>
                <span v-if="availableRuntimes.length > 0" class="onboarding-badge">已检测到可用服务</span>
              </div>
              <ul class="onboarding-option-list">
                <li v-if="availableRuntimes.length > 0">
                  可直接使用：
                  {{ availableRuntimes.map((runtime) => runtime.label).join(' / ') }}
                </li>
                <li v-for="entry in recommendedLocal" :key="entry.minMemoryGB">
                  <strong>{{ entry.label }}</strong
                  >：{{ entry.note }}
                </li>
                <li v-if="recommendedLocal.length === 0">推荐先配置 1.5B–3B 小模型，或改用云端 API。</li>
                <li v-if="(detection?.diskFreeGB ?? 0) < 8 && detection">
                  磁盘可用空间不足 8 GB，下载本地模型前请先清理磁盘。
                </li>
              </ul>
              <div class="onboarding-option-actions">
                <button type="button" class="onboarding-primary" @click="emit('choose', 'local')">
                  <Server :size="15" /> 配置本地模型 <ArrowRight :size="14" />
                </button>
                <button
                  type="button"
                  class="onboarding-secondary"
                  title="复制当前内存档位推荐的 Ollama 拉取命令"
                  @click="copyPullCommand"
                >
                  {{ copiedCommand ? '已复制' : `复制命令：${pullCommand}` }}
                </button>
              </div>
            </article>

            <article class="onboarding-option">
              <div class="onboarding-option-head">
                <span class="onboarding-option-icon"><Cloud :size="18" /></span>
                <div>
                  <h3>云端 API</h3>
                  <p>效果最强，填入 API Key 即可，支持 cURL / Python 片段导入。</p>
                </div>
              </div>
              <ul class="onboarding-option-list">
                <li>支持 OpenAI、Anthropic、DeepSeek、通义千问、Gemini 等主流协议</li>
                <li>保存时会自动验证连通性与可用模型</li>
                <li>API Key 只保存在本机配置中</li>
              </ul>
              <button type="button" class="onboarding-primary" @click="emit('choose', 'cloud')">
                <Cloud :size="15" /> 添加云端提供商 <ArrowRight :size="14" />
              </button>
            </article>

            <article class="onboarding-option">
              <div class="onboarding-option-head">
                <span class="onboarding-option-icon"><Globe2 :size="18" /></span>
                <div>
                  <h3>局域网 Runtime</h3>
                  <p>连接同一网段另一台电脑（或服务器）上的 Haoyue Runtime。</p>
                </div>
              </div>
              <ul class="onboarding-option-list">
                <li>适合把重模型/算力放在台式机或内网服务器</li>
                <li>通过挑战应答配对，连接信息可随时在设置里修改</li>
              </ul>
              <button type="button" class="onboarding-secondary" @click="emit('choose', 'lan')">
                <Globe2 :size="15" /> 配置局域网连接 <ArrowRight :size="14" />
              </button>
            </article>
          </div>
        </template>

        <footer class="onboarding-footer">
          <span>之后可在「帮助 → 首次使用引导」重新打开本向导。</span>
          <button type="button" class="onboarding-skip" @click="emit('skip')">跳过引导，直接使用</button>
        </footer>
      </section>
    </div>
  </Transition>
</template>

<style scoped>
.onboarding-backdrop {
  z-index: 1200;
}
.onboarding-dialog {
  width: min(880px, calc(100vw - 48px));
  max-height: calc(100vh - 64px);
  overflow: auto;
  border-radius: 16px;
  padding: 22px 24px 16px;
  background: var(--surface-color, #1e1f24);
  color: var(--text-primary, #f3f4f6);
  border: 1px solid var(--border-subtle, rgba(128, 128, 128, 0.25));
  box-shadow: 0 24px 64px rgba(0, 0, 0, 0.4);
  display: grid;
  gap: 14px;
}
.onboarding-header {
  display: flex;
  justify-content: space-between;
  align-items: flex-start;
  gap: 12px;
}
.onboarding-brand {
  display: flex;
  align-items: center;
  gap: 12px;
}
.onboarding-brand img {
  width: 40px;
  height: 40px;
  border-radius: 10px;
}
.onboarding-brand h2 {
  margin: 0;
  font-size: 18px;
}
.onboarding-brand p {
  margin: 2px 0 0;
  font-size: 12.5px;
  opacity: 0.7;
}
.onboarding-detect {
  border: 1px solid rgba(128, 128, 128, 0.2);
  border-radius: 12px;
  padding: 10px 12px;
  display: grid;
  gap: 6px;
  font-size: 12.5px;
}
.onboarding-detect-title {
  display: flex;
  align-items: center;
  gap: 6px;
}
.onboarding-refresh {
  margin-left: auto;
  border: none;
  background: transparent;
  color: var(--accent-color, #5b7cfa);
  cursor: pointer;
  font-size: 12px;
}
.onboarding-detect-grid {
  display: grid;
  gap: 5px;
}
.onboarding-detect-item {
  display: flex;
  align-items: center;
  gap: 6px;
  opacity: 0.85;
  margin: 0;
}
.onboarding-offline-note {
  margin: 0;
  padding: 8px 10px;
  border-radius: 8px;
  font-size: 12.5px;
  background: rgba(240, 173, 78, 0.14);
  color: #e0a84a;
}
.onboarding-options {
  display: grid;
  grid-template-columns: repeat(auto-fit, minmax(240px, 1fr));
  gap: 12px;
}
.onboarding-option {
  border: 1px solid rgba(128, 128, 128, 0.22);
  border-radius: 12px;
  padding: 12px;
  display: flex;
  flex-direction: column;
  gap: 8px;
}
.onboarding-option-local {
  border-color: rgba(91, 124, 250, 0.45);
}
.onboarding-option-head {
  display: flex;
  gap: 10px;
  align-items: flex-start;
  flex-wrap: wrap;
}
.onboarding-option-icon {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  width: 32px;
  height: 32px;
  border-radius: 9px;
  background: rgba(91, 124, 250, 0.16);
  color: var(--accent-color, #5b7cfa);
  flex: none;
}
.onboarding-option-head h3 {
  margin: 0;
  font-size: 14px;
}
.onboarding-option-head p {
  margin: 2px 0 0;
  font-size: 12px;
  opacity: 0.7;
  line-height: 1.45;
}
.onboarding-badge {
  font-size: 11px;
  padding: 1px 8px;
  border-radius: 999px;
  background: rgba(52, 199, 89, 0.16);
  color: #34c759;
}
.onboarding-option-list {
  margin: 0;
  padding-left: 18px;
  font-size: 12px;
  line-height: 1.6;
  opacity: 0.82;
  flex: 1;
}
.onboarding-option-actions {
  display: grid;
  gap: 6px;
}
.onboarding-option-actions .onboarding-secondary {
  font-size: 11.5px;
  overflow: hidden;
  text-overflow: ellipsis;
  white-space: nowrap;
}
.onboarding-primary,
.onboarding-secondary {
  display: inline-flex;
  align-items: center;
  justify-content: center;
  gap: 6px;
  border-radius: 9px;
  padding: 8px 12px;
  font-size: 13px;
  font-weight: 600;
  cursor: pointer;
  border: none;
}
.onboarding-primary {
  color: #fff;
  background: var(--accent-color, #5b7cfa);
}
.onboarding-secondary {
  color: inherit;
  background: transparent;
  border: 1px solid rgba(128, 128, 128, 0.35);
}
.onboarding-done {
  display: grid;
  justify-items: center;
  gap: 8px;
  padding: 26px 0;
  text-align: center;
  color: #34c759;
}
.onboarding-done h3,
.onboarding-done p {
  margin: 0;
  color: var(--text-primary, #f3f4f6);
}
.onboarding-done p {
  font-size: 13px;
  opacity: 0.75;
}
.onboarding-footer {
  display: flex;
  justify-content: space-between;
  align-items: center;
  gap: 12px;
  font-size: 12px;
  opacity: 0.9;
  border-top: 1px solid rgba(128, 128, 128, 0.18);
  padding-top: 10px;
}
.onboarding-footer span {
  opacity: 0.6;
}
.onboarding-skip {
  border: none;
  background: transparent;
  color: inherit;
  opacity: 0.75;
  cursor: pointer;
  font-size: 12.5px;
  text-decoration: underline;
}
</style>
