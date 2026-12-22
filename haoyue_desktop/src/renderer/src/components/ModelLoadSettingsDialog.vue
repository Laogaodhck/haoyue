<script setup lang="ts">
import { AlertCircle, Brain, CircleHelp, Gauge, Layers, Save, SlidersHorizontal, X, Zap } from '@lucide/vue'
import { useFocusTrap } from '../use-focus-trap'
import { computed, reactive, ref, watch } from 'vue'
import { daemonRequest } from '../daemon-rpc'
import {
  addStopString as appendStopString,
  applyLoad,
  createLoadForm,
  removeStopString as dropStopString,
  toLoad,
  validateLoad,
  type LocalModelLoadSettings
} from '../model-load-settings'

/**
 * 模型加载配置对话框：表单模型、默认值、表单 ↔ 传输对象的转换与校验都在
 * `model-load-settings.ts` 里，这里只负责弹窗状态、保存与「加载并验证」。
 */

const props = defineProps<{
  open: boolean
  providerId: string | null
  modelId: string | null
  initialLoad?: LocalModelLoadSettings | null
}>()
const dialogEl = ref<HTMLElement | null>(null)
useFocusTrap(
  () => props.open,
  () => dialogEl.value
)

const emit = defineEmits<{
  close: []
  saved: [load: LocalModelLoadSettings | null]
}>()

const saving = ref(false)
const verifying = ref(false)
const error = ref('')
const notice = ref('')
const loadReport = ref<Record<string, unknown> | null>(null)

const form = reactive(createLoadForm())

watch(
  () => props.open,
  (open) => {
    if (!open) return
    error.value = ''
    notice.value = ''
    loadReport.value = null
    applyLoad(form, props.initialLoad)
  }
)

function addStopString(): void {
  appendStopString(form)
}

function removeStopString(index: number): void {
  dropStopString(form, index)
}

const validationError = computed(() => validateLoad(form))

async function handleSave(): Promise<void> {
  if (validationError.value || saving.value || !props.providerId || !props.modelId) return
  saving.value = true
  error.value = ''
  notice.value = ''
  try {
    const load = toLoad(form)
    await daemonRequest('model.update', {
      provider: props.providerId,
      id: props.modelId,
      load
    })
    notice.value = '加载配置已保存，下一次对话或加载验证即按新配置生效'
    emit('saved', load)
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    saving.value = false
  }
}

/**
 * 加载并验证：走真实加载流程（含后端重试 / CPU 降级 / 加载后推理自检），
 * 结果直接反映新配置是否可用。
 */
async function handleVerify(): Promise<void> {
  if (verifying.value || !props.modelId) return
  verifying.value = true
  error.value = ''
  notice.value = '正在按当前配置加载模型并试运行…'
  loadReport.value = null
  try {
    const result = JSON.parse((await daemonRequest('model.test', { model: props.modelId })).data) as {
      success: boolean
      detail: string
      latencyMs: number
    }
    if (result.success) {
      notice.value = `加载并推理验证通过 · ${Math.round(result.latencyMs)} ms · ${result.detail}`
    } else {
      error.value = `加载验证失败：${result.detail}`
    }
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    verifying.value = false
  }
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape' && !saving.value) emit('close')
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault()
    void handleSave()
  }
}

function onSectionKeydown(event: KeyboardEvent): void {
  handleKeydown(event)
}
</script>

<template>
  <Teleport to="body">
    <Transition name="modal-fade">
      <div v-if="open" class="modal-backdrop load-config-backdrop" @mousedown.self="!saving && emit('close')">
        <div
          ref="dialogEl"
          class="load-config-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="load-config-title"
          tabindex="-1"
          @keydown="onSectionKeydown"
        >
          <header class="load-config-header">
            <div class="load-config-title-block">
              <h2 id="load-config-title">模型加载配置</h2>
              <p class="load-config-subtitle">{{ modelId }} · 留空的字段保持「自动」</p>
            </div>
            <button class="icon-button" type="button" title="关闭" @click="!saving && emit('close')">
              <X :size="18" />
            </button>
          </header>

          <p class="load-experimental-note">
            标注「仅保存」的实验性字段当前版本不参与模型加载或推理，仅做配置持久化，便于后续版本启用。
          </p>

          <div class="load-config-body">
            <!-- 上下文与性能 -->
            <section class="load-section">
              <h3 class="load-section-heading"><Gauge :size="15" /> 上下文与性能</h3>

              <div class="load-row">
                <span class="load-label">
                  Automatic Optimize Based on Hardware
                  <CircleHelp :size="13" class="help-icon" />
                  <span class="badge recommended">RECOMMENDED</span>
                </span>
                <label class="load-switch">
                  <input v-model="form.autoOptimize" class="sr-only" type="checkbox" />
                  <span class="switch-track" aria-hidden="true"><span /></span>
                </label>
              </div>

              <div class="load-row indented">
                <span class="load-label muted">Context Length <CircleHelp :size="13" class="help-icon" /></span>
                <input
                  v-model="form.contextLength"
                  class="load-input auto-input"
                  :class="{ 'is-auto': form.autoOptimize }"
                  :disabled="form.autoOptimize"
                  :placeholder="form.autoOptimize ? 'AUTO' : '例如 8192'"
                  type="number"
                  min="512"
                />
              </div>

              <div class="load-row indented">
                <span class="load-label muted">GPU Offload <CircleHelp :size="13" class="help-icon" /></span>
                <input
                  v-model="form.gpuOffload"
                  class="load-input auto-input"
                  :class="{ 'is-auto': form.autoOptimize }"
                  :disabled="form.autoOptimize"
                  :placeholder="form.autoOptimize ? 'AUTO' : '卸载层数，例如 24'"
                  type="number"
                  min="0"
                />
              </div>

              <div class="load-row">
                <span class="load-label">CPU Thread Pool Size <CircleHelp :size="13" class="help-icon" /></span>
                <input
                  v-model="form.threads"
                  class="load-input auto-input"
                  :class="{ 'is-auto': form.autoOptimize }"
                  :disabled="form.autoOptimize"
                  :placeholder="form.autoOptimize ? 'AUTO' : '例如 6'"
                  type="number"
                  min="1"
                />
              </div>

              <div class="load-row">
                <span class="load-label">Evaluation Batch Size <CircleHelp :size="13" class="help-icon" /></span>
                <input v-model="form.evaluationBatchSize" class="load-input" type="number" min="16" max="8192" />
              </div>
              <div class="load-row">
                <span class="load-label">Physical Batch Size <CircleHelp :size="13" class="help-icon" /></span>
                <input v-model="form.physicalBatchSize" class="load-input" type="number" min="16" max="8192" />
              </div>

              <div class="load-row">
                <span class="load-label">
                  Max Concurrent Predictions <CircleHelp :size="13" class="help-icon" />
                  <span class="badge experimental">Experimental</span>
                </span>
                <input
                  v-model="form.maxConcurrentPredictions"
                  class="load-input"
                  type="number"
                  min="1"
                  max="64"
                  placeholder="AUTO"
                />
              </div>

              <div class="load-row">
                <span class="load-label">Flash Attention <CircleHelp :size="13" class="help-icon" /></span>
                <label class="load-switch">
                  <input v-model="form.flashAttention" class="sr-only" type="checkbox" />
                  <span class="switch-track" aria-hidden="true"><span /></span>
                </label>
              </div>
            </section>

            <!-- 生成 -->
            <section class="load-section">
              <h3 class="load-section-heading"><SlidersHorizontal :size="15" /> 生成</h3>

              <div class="load-row vertical">
                <span class="load-label">Temperature <CircleHelp :size="13" class="help-icon" /></span>
                <div class="slider-row">
                  <input v-model.number="form.temperature" class="slider" type="range" min="0" max="2" step="0.05" />
                  <input
                    v-model="form.temperature"
                    class="load-input slider-value"
                    type="number"
                    min="0"
                    max="2"
                    step="0.05"
                  />
                </div>
              </div>

              <div class="load-row">
                <span class="load-label">Limit Response Length <CircleHelp :size="13" class="help-icon" /></span>
                <input v-model="form.limitResponseLength" class="load-checkbox" type="checkbox" />
              </div>

              <div class="load-row">
                <span class="load-label">Context Overflow <CircleHelp :size="13" class="help-icon" /></span>
                <select v-model="form.contextOverflow" class="load-input select-input">
                  <option value="truncateMiddle">Truncate Middle</option>
                </select>
              </div>

              <div class="load-row vertical">
                <span class="load-label">Stop Strings <CircleHelp :size="13" class="help-icon" /></span>
                <input
                  v-model="form.stopStringInput"
                  class="load-input"
                  placeholder="输入后按回车添加"
                  @keydown.enter.prevent="addStopString"
                />
                <div v-if="form.stopStrings.length" class="stop-chips">
                  <button
                    v-for="(stop, idx) in form.stopStrings"
                    :key="stop + idx"
                    type="button"
                    class="stop-chip"
                    :title="'点击移除'"
                    @click="removeStopString(idx)"
                  >
                    {{ stop }} ×
                  </button>
                </div>
              </div>
            </section>

            <!-- 思考 -->
            <section class="load-section">
              <h3 class="load-section-heading"><Brain :size="15" /> 思考</h3>

              <div class="load-row">
                <span class="load-label">Enable Thinking</span>
                <label class="load-switch">
                  <input v-model="form.enableThinking" class="sr-only" type="checkbox" />
                  <span class="switch-track" aria-hidden="true"><span /></span>
                </label>
              </div>
              <p class="load-hint">Controls thinking for chat templates that support enable_thinking.</p>

              <div class="load-row">
                <span class="load-label">
                  Reasoning Budget <CircleHelp :size="13" class="help-icon" />
                  <input v-model="form.reasoningBudgetEnabled" class="load-checkbox inline-check" type="checkbox" />
                </span>
                <input
                  v-model="form.reasoningBudget"
                  class="load-input"
                  :disabled="!form.reasoningBudgetEnabled"
                  type="number"
                  min="256"
                />
              </div>

              <div class="load-row vertical">
                <span class="load-label">Reasoning Budget Message <CircleHelp :size="13" class="help-icon" /></span>
                <input v-model="form.reasoningBudgetMessage" class="load-input" placeholder="I have to answer now." />
              </div>
            </section>

            <!-- 内存 -->
            <section class="load-section">
              <h3 class="load-section-heading"><Layers :size="15" /> 内存</h3>

              <div class="load-row">
                <span class="load-label"
                  >Offload KV Cache to GPU Memory <CircleHelp :size="13" class="help-icon"
                /></span>
                <label class="load-switch">
                  <input v-model="form.offloadKvCacheToGpu" class="sr-only" type="checkbox" />
                  <span class="switch-track" aria-hidden="true"><span /></span>
                </label>
              </div>
              <div class="load-row">
                <span class="load-label">
                  Unified KV Cache <CircleHelp :size="13" class="help-icon" />
                  <span class="badge experimental">Experimental</span>
                </span>
                <label class="load-switch">
                  <input v-model="form.unifiedKvCache" class="sr-only" type="checkbox" />
                  <span class="switch-track" aria-hidden="true"><span /></span>
                </label>
              </div>
              <div class="load-row">
                <span class="load-label"
                  >Context Checkpoints <CircleHelp :size="13" class="help-icon" /><span class="experimental-badge"
                    >仅保存</span
                  ></span
                >
                <input v-model="form.contextCheckpoints" class="load-input" type="number" min="1" placeholder="AUTO" />
              </div>
              <div class="load-row">
                <span class="load-label">
                  K Cache Quantization Type <CircleHelp :size="13" class="help-icon" />
                  <input v-model="form.kCacheQuantEnabled" class="load-checkbox inline-check" type="checkbox" />
                  <span class="badge experimental">Experimental</span>
                </span>
                <select
                  v-model="form.kCacheQuantType"
                  class="load-input select-input"
                  :disabled="!form.kCacheQuantEnabled"
                >
                  <option value="none">f16（不量化）</option>
                  <option value="q8_0">q8_0</option>
                  <option value="q4_0">q4_0</option>
                </select>
              </div>
              <div class="load-row">
                <span class="load-label">
                  V Cache Quantization Type <CircleHelp :size="13" class="help-icon" />
                  <input v-model="form.vCacheQuantEnabled" class="load-checkbox inline-check" type="checkbox" />
                  <span class="badge experimental">Experimental</span>
                </span>
                <select
                  v-model="form.vCacheQuantType"
                  class="load-input select-input"
                  :disabled="!form.vCacheQuantEnabled"
                >
                  <option value="none">f16（不量化）</option>
                  <option value="q8_0">q8_0</option>
                  <option value="q4_0">q4_0</option>
                </select>
              </div>
              <div class="load-row">
                <span class="load-label">Keep Model in Memory <CircleHelp :size="13" class="help-icon" /></span>
                <label class="load-switch">
                  <input v-model="form.keepModelInMemory" class="sr-only" type="checkbox" />
                  <span class="switch-track" aria-hidden="true"><span /></span>
                </label>
              </div>
              <div class="load-row">
                <span class="load-label">Try mmap() <CircleHelp :size="13" class="help-icon" /></span>
                <label class="load-switch">
                  <input v-model="form.tryMmap" class="sr-only" type="checkbox" />
                  <span class="switch-track" aria-hidden="true"><span /></span>
                </label>
              </div>
            </section>

            <!-- 推测解码 -->
            <section class="load-section">
              <h3 class="load-section-heading"><Zap :size="15" /> 推测解码</h3>
              <div class="load-row">
                <span class="load-label"
                  >Speculative Decoding <CircleHelp :size="13" class="help-icon" /><span class="experimental-badge"
                    >仅保存</span
                  ></span
                >
                <select v-model="form.speculativeDecoding" class="load-input select-input">
                  <option value="off">Off</option>
                  <option value="custom">草稿模型路径…</option>
                </select>
              </div>
              <div v-if="form.speculativeDecoding === 'custom'" class="load-row vertical">
                <input
                  v-model="form.draftModelPath"
                  class="load-input"
                  placeholder="草稿 GGUF 模型文件路径（实验性，当前版本仅保存）"
                />
              </div>
            </section>

            <!-- 高级 -->
            <section class="load-section">
              <h3 class="load-section-heading"><AlertCircle :size="15" /> 高级</h3>

              <div class="load-row">
                <span class="load-label">Top K Sampling <CircleHelp :size="13" class="help-icon" /></span>
                <input v-model="form.topK" class="load-input" type="number" min="1" max="512" />
              </div>

              <div class="load-row">
                <span class="load-label">
                  Top P Sampling <CircleHelp :size="13" class="help-icon" />
                  <input v-model="form.topPEnabled" class="load-checkbox inline-check" type="checkbox" />
                </span>
                <input
                  v-model="form.topP"
                  class="load-input"
                  :disabled="!form.topPEnabled"
                  type="number"
                  min="0.01"
                  max="1"
                  step="0.01"
                />
              </div>
              <div v-if="form.topPEnabled" class="load-row vertical">
                <input v-model.number="form.topP" class="slider" type="range" min="0.01" max="1" step="0.01" />
              </div>

              <div class="load-row">
                <span class="load-label">
                  Min P Sampling <CircleHelp :size="13" class="help-icon" />
                  <input v-model="form.minPEnabled" class="load-checkbox inline-check" type="checkbox" />
                </span>
                <input
                  v-model="form.minP"
                  class="load-input"
                  :disabled="!form.minPEnabled"
                  type="number"
                  min="0"
                  max="1"
                  step="0.01"
                />
              </div>
              <div v-if="form.minPEnabled" class="load-row vertical">
                <input v-model.number="form.minP" class="slider" type="range" min="0" max="1" step="0.01" />
              </div>

              <div class="load-row">
                <span class="load-label">
                  Repeat Penalty <CircleHelp :size="13" class="help-icon" />
                  <input v-model="form.repeatPenaltyEnabled" class="load-checkbox inline-check" type="checkbox" />
                </span>
                <input
                  v-model="form.repeatPenalty"
                  class="load-input"
                  :disabled="!form.repeatPenaltyEnabled"
                  type="number"
                  min="0.5"
                  max="2"
                  step="0.05"
                />
              </div>

              <div class="load-row">
                <span class="load-label">
                  Presence Penalty
                  <input v-model="form.presencePenaltyEnabled" class="load-checkbox inline-check" type="checkbox" />
                </span>
                <input
                  v-model="form.presencePenalty"
                  class="load-input"
                  :disabled="!form.presencePenaltyEnabled"
                  type="number"
                  min="-2"
                  max="2"
                  step="0.1"
                />
              </div>

              <div class="load-row">
                <span class="load-label"
                  >Chat Template <CircleHelp :size="13" class="help-icon" /><span class="experimental-badge"
                    >仅保存</span
                  ></span
                >
                <span class="load-label muted">跟随 GGUF 内嵌模板</span>
              </div>
              <div v-if="form.chatTemplate" class="load-row vertical">
                <input v-model="form.chatTemplate" class="load-input" placeholder="模板覆盖（当前版本仅保存）" />
              </div>

              <div class="load-row">
                <span class="load-label">
                  RoPE Frequency Base <CircleHelp :size="13" class="help-icon" />
                  <input v-model="form.ropeBaseEnabled" class="load-checkbox inline-check" type="checkbox" />
                </span>
                <input
                  v-model="form.ropeFrequencyBase"
                  class="load-input auto-input"
                  :class="{ 'is-auto': !form.ropeBaseEnabled }"
                  :disabled="!form.ropeBaseEnabled"
                  placeholder="Auto"
                  type="number"
                  min="1"
                />
              </div>
              <div class="load-row">
                <span class="load-label">
                  RoPE Frequency Scale <CircleHelp :size="13" class="help-icon" />
                  <input v-model="form.ropeScaleEnabled" class="load-checkbox inline-check" type="checkbox" />
                </span>
                <input
                  v-model="form.ropeFrequencyScale"
                  class="load-input auto-input"
                  :class="{ 'is-auto': !form.ropeScaleEnabled }"
                  :disabled="!form.ropeScaleEnabled"
                  placeholder="Auto"
                  type="number"
                  min="0.1"
                  step="0.05"
                />
              </div>

              <div class="load-row">
                <span class="load-label">
                  Seed <CircleHelp :size="13" class="help-icon" />
                  <input v-model="form.seedEnabled" class="load-checkbox inline-check" type="checkbox" />
                </span>
                <input
                  v-model="form.seed"
                  class="load-input auto-input"
                  :class="{ 'is-auto': !form.seedEnabled }"
                  :disabled="!form.seedEnabled"
                  placeholder="Random Seed"
                  type="number"
                />
              </div>

              <div class="load-row">
                <span class="load-label">llama.cpp 参数覆盖<span class="experimental-badge">仅保存</span></span>
                <label class="load-switch">
                  <input v-model="form.llamaCppOverrideEnabled" class="sr-only" type="checkbox" />
                  <span class="switch-track" aria-hidden="true"><span /></span>
                </label>
              </div>
              <div v-if="form.llamaCppOverrideEnabled" class="load-row vertical">
                <textarea
                  v-model="form.llamaCppOverride"
                  class="load-input override-text"
                  rows="3"
                  placeholder="原始 llama.cpp 参数串（实验性，当前版本仅保存）"
                  spellcheck="false"
                />
              </div>
            </section>
          </div>

          <div v-if="validationError || error" class="load-config-error" role="alert">
            {{ validationError || error }}
          </div>
          <div v-else-if="notice" class="load-config-notice" role="status">{{ notice }}</div>

          <footer class="load-config-footer">
            <span>按 Ctrl + Enter 保存 · 保存后自动使常驻权重失效并按新配置重载</span>
            <div class="footer-buttons">
              <button class="secondary-button" type="button" :disabled="verifying" @click="handleVerify">
                <Zap :size="15" /> {{ verifying ? '加载验证中…' : '加载并验证' }}
              </button>
              <button class="secondary-button" type="button" :disabled="saving" @click="emit('close')">取消</button>
              <button
                class="secondary-button primary-action"
                type="button"
                :disabled="saving || Boolean(validationError)"
                @click="handleSave"
              >
                <Save :size="15" /> {{ saving ? '保存中…' : '保存配置' }}
              </button>
            </div>
          </footer>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>

<style scoped src="./model-load-settings.css"></style>
