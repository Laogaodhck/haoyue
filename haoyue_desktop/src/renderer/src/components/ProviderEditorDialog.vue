<script setup lang="ts">
import { daemonRequest } from '../daemon-rpc'
import { ClipboardPaste, Eye, EyeOff, FolderOpen, Gauge, Plus, RefreshCw, Save, Settings2, Trash2, Wand2, X } from '@lucide/vue'
import { computed, nextTick, onBeforeUnmount, reactive, ref, watch } from 'vue'
import FieldLabel from './FieldLabel.vue'
import SelectMenu from './SelectMenu.vue'
import ModelConfigModal, { type ModelDetailConfig } from './ModelConfigModal.vue'
import type { LocalModelLoadSettings } from '../model-load-settings'
import ModelLoadSettingsDialog from './ModelLoadSettingsDialog.vue'
import { formatTokenCount } from '../app-helpers'
import { PROVIDER_PROTOCOLS, providerProtocol, type ProviderKind } from '../provider-presets'
import { parseProviderImport } from '../provider-import'

export interface ProviderFormValue {
  id: string
  name: string
  kind: ProviderKind
  baseUrl: string
  modelListUrl: string
  apiKey: string
  clearApiKey: boolean
  models: string
  modelsDirectory: string
  modelDetails?: ModelDetailConfig[]
  enabled: boolean
  priority: number
  timeoutSeconds: number
  proxy: string
  promptCaching: boolean
  organization: string
  /** 本地推理线程数；null = 交给 llama.cpp 自选。 */
  threads: number | null
  localPrefixReuse: boolean
  /** 自定义请求头，一行一条 `Name: Value`（密钥类头的值不回传，留空即保持原值）。 */
  headersText: string
  /** 思考档位映射，一行一条 `level=wire`。 */
  reasoningEffortMapText: string
}

export interface ScannedLocalModel {
  id: string
  path: string
  sizeBytes: number
  displayName: string
  architecture?: string | null
  trainedContext?: number | null
  contextWindow: number
  maxOutput: number
  /** 2.6 量化引导：低效档位（Q8/FP16 级）才有值。 */
  quantization?: { label: string; bitsPerWeight?: number | null; advice: string } | null
}

const props = defineProps<{
  open: boolean
  editingId: string | null
  value: ProviderFormValue
  saving?: boolean
  error?: string
  defaultModelsDirectory?: string
  keyConfigured?: boolean
}>()

const emit = defineEmits<{
  close: []
  save: [value: ProviderFormValue]
}>()

const form = reactive<ProviderFormValue>({
  id: '', name: '', kind: 'openai', baseUrl: '', modelListUrl: '', apiKey: '', clearApiKey: false, models: '', modelsDirectory: '',
  enabled: true, priority: 0, timeoutSeconds: 120, proxy: '', promptCaching: true,
  organization: '', threads: null, localPrefixReuse: true, headersText: '', reasoningEffortMapText: ''
})
const modelList = ref<ModelDetailConfig[]>([])
const newModelInput = ref('')
const modelConfigModalOpen = ref(false)
const selectedModelConfig = ref<ModelDetailConfig | null>(null)
const loadSettingsOpen = ref(false)
const loadSettingsModel = ref<ModelDetailConfig | null>(null)
const firstInput = ref<HTMLInputElement | null>(null)
const revealKey = ref(false)
const protocolOptions = PROVIDER_PROTOCOLS

const showAdvanced = ref(false)
/** 打开编辑时回填表单会改写 kind；此间不应用协议预设，避免覆盖已存 Base URL。 */
const hydrating = ref(false)

const importOpen = ref(false)
const importText = ref('')
const importError = ref('')
const importNote = ref('')

const apiKeyPlaceholder = computed((): string =>
  props.keyConfigured
    ? '已保存 · 留空保持不变'
    : (providerProtocol(form.kind)?.keyHint ?? 'sk-…')
)

const modelInputPlaceholder = computed((): string => {
  if (form.kind === 'local') {
    return '也可手动输入 GGUF 文件名，如 DeepSeek-R1-0528-Qwen3-8B-Q4_K_M.gguf'
  }
  const hint = providerProtocol(form.kind)?.modelHint
  return hint
    ? `输入模型 ID，如 ${hint}，支持逗号或换行粘贴批量输入`
    : '输入模型 ID，如 gpt-5，支持逗号或换行粘贴批量输入'
})

const scannedModels = ref<ScannedLocalModel[]>([])
const scanningModels = ref(false)
const scanError = ref('')
const scanDirectory = ref('')
const localSaveError = ref('')

function hasCustomAdvancedSettings(val: ProviderFormValue): boolean {
  return (
    (val.timeoutSeconds !== undefined && val.timeoutSeconds !== 120) ||
    (val.priority !== undefined && val.priority !== 0) ||
    Boolean(val.proxy && val.proxy.trim() !== '') ||
    val.enabled === false ||
    val.promptCaching === false ||
    (val.organization ?? '').trim() !== '' ||
    Boolean(val.threads) ||
    val.localPrefixReuse === false ||
    (val.headersText ?? '').trim() !== '' ||
    (val.reasoningEffortMapText ?? '').trim() !== ''
  )
}

function resetAdvancedToDefaults(): void {
  form.timeoutSeconds = 120
  form.priority = 0
  form.proxy = ''
  form.enabled = true
  form.promptCaching = true
  form.organization = ''
  form.threads = null
  form.localPrefixReuse = true
  form.headersText = ''
  form.reasoningEffortMapText = ''
}

function onAdvancedToggle(): void {
  if (!showAdvanced.value) {
    resetAdvancedToDefaults()
  }
}

function syncModelsFromProps(): void {
  if (props.value.modelDetails && props.value.modelDetails.length > 0) {
    modelList.value = props.value.modelDetails.map((m) => ({ ...m }))
  } else if (props.value.models) {
    const ids = props.value.models
      .split(/[\n,]/)
      .map((s) => s.trim())
      .filter(Boolean)
    modelList.value = ids.map((id) => ({
      id,
      alias: undefined,
      contextWindow: 1000000,
      maxOutput: 128000,
      vision: false
    }))
  } else {
    modelList.value = []
  }
}

function addModel(): void {
  const raw = newModelInput.value.trim()
  if (!raw) return
  const ids = raw.split(/[\n,]/).map((s) => s.trim()).filter(Boolean)
  for (const id of ids) {
    if (!modelList.value.some((m) => m.id.toLowerCase() === id.toLowerCase())) {
      modelList.value.push({
        id,
        alias: undefined,
        contextWindow: 1000000,
        maxOutput: 128000,
        vision: false
      })
    }
  }
  newModelInput.value = ''
}

/**
 * 解析 cURL / Python 片段并回填。只填入识别到的字段，未识别项保留现状；
 * 粘贴内容解析后立即清空，避免密钥文本长期停留在输入框里。
 */
function applyImport(): void {
  importError.value = ''
  importNote.value = ''
  const result = parseProviderImport(importText.value)
  if (!result.baseUrl && !result.apiKey && result.models.length === 0) {
    importError.value = '未能识别出 API 地址、密钥或模型；请确认粘贴的是 cURL / Python 调用代码。'
    return
  }

  if (result.baseUrl) {
    if (form.kind !== result.kind) form.kind = result.kind
    form.baseUrl = result.baseUrl
  }
  if (result.apiKey) {
    form.apiKey = result.apiKey
    form.clearApiKey = false
    revealKey.value = false
  }
  for (const id of result.models) {
    if (!modelList.value.some((model) => model.id.toLowerCase() === id.toLowerCase())) {
      modelList.value.push({
        id,
        alias: undefined,
        contextWindow: 1000000,
        maxOutput: 128000,
        vision: false
      })
    }
  }
  if (!props.editingId) {
    if (!form.id.trim() && result.suggestedId) form.id = result.suggestedId
    if (!form.name.trim() && result.suggestedName) form.name = result.suggestedName
  }

  const filled = [
    result.baseUrl ? `API 地址 ${result.baseUrl}` : '',
    result.apiKey ? 'API Key' : '',
    result.models.length > 0 ? `${result.models.length} 个模型` : ''
  ].filter(Boolean)
  importNote.value = filled.length > 0 ? `已回填：${filled.join('、')}。` : ''
  importError.value = result.warnings.join(' ')
  importText.value = ''
}

function isLocalKind(): boolean {
  return form.kind === 'local'
}

function isRegistered(model: ScannedLocalModel): boolean {
  return modelList.value.some((m) => m.id.toLowerCase() === model.id.toLowerCase())
}

async function scanLocalModels(): Promise<void> {
  scanningModels.value = true
  scanError.value = ''
  try {
    const params: Record<string, unknown> = {}
    const directory = scanDirectory.value.trim()
    if (directory) params.directory = directory
    const response = await daemonRequest('local.models', params)
    const result = JSON.parse(response.data) as {
      directory: string
      exists: boolean
      models: ScannedLocalModel[]
    }
    scannedModels.value = result.models
    scanDirectory.value = result.directory
    if (!result.exists) scanError.value = `模型目录不存在：${result.directory}`
  } catch (reason) {
    scanError.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    scanningModels.value = false
  }
}

async function browseModelsDirectory(): Promise<void> {
  const directory = await window.haoyue.selectModelDirectory()
  if (!directory) return
  form.modelsDirectory = directory
  scanDirectory.value = directory
  await scanLocalModels()
}

/** Local models must be GGUF files; anything else would fail at load time. */
function localModelValidationError(): string {
  if (!isLocalKind()) return ''
  const invalid = modelList.value.find((m) => !m.id.trim().toLowerCase().endsWith('.gguf'))
  if (invalid) return `本地模型必须为 .gguf 文件：${invalid.id}`
  // mmproj 文件是视觉投影器，加载必然失败；主模型会自动识别同目录的投影器。
  const projector = modelList.value.find((m) => m.id.toLowerCase().includes('mmproj'))
  if (projector) return `mmproj 文件是视觉投影器，不能注册为聊天模型（主模型会自动识别）：${projector.id}`
  return ''
}

function registerScanned(model: ScannedLocalModel): void {
  if (isRegistered(model)) return
  modelList.value.push({
    id: model.id,
    alias: model.displayName,
    contextWindow: model.contextWindow,
    maxOutput: model.maxOutput,
    vision: false,
    localPath: model.path
  })
}

function registerAllScanned(): void {
  for (const model of scannedModels.value) registerScanned(model)
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  return `${Math.round(bytes / 1024 ** 2)} MB`
}

function removeModel(index: number): void {
  modelList.value.splice(index, 1)
}

function openModelConfig(model: ModelDetailConfig): void {
  selectedModelConfig.value = model
  modelConfigModalOpen.value = true
}

function handleModelConfigSave(updated: ModelDetailConfig): void {
  const index = modelList.value.findIndex((m) => m.id === updated.id)
  if (index !== -1) {
    modelList.value[index] = { ...updated }
  }
  modelConfigModalOpen.value = false
  selectedModelConfig.value = null
}

/** 打开「模型加载配置」页（仅本地 GGUF 模型）。 */
function openLoadSettings(model: ModelDetailConfig): void {
  loadSettingsModel.value = model
  loadSettingsOpen.value = true
}

const loadSettingsProviderId = computed((): string | null =>
  props.editingId?.trim() || form.id.trim() || null
)

/** 加载配置保存成功后同步到本地模型列表，随提供商保存一起 round-trip。 */
function handleLoadSettingsSaved(load: LocalModelLoadSettings | null): void {
  const model = loadSettingsModel.value
  if (!model) return
  const index = modelList.value.findIndex((m) => m.id === model.id)
  if (index !== -1) {
    const entry = modelList.value[index]
    if (entry) {
      const updated: ModelDetailConfig = { ...entry, load }
      modelList.value[index] = updated
      loadSettingsModel.value = updated
    }
  }
}

function close(): void {
  if (!props.saving) emit('close')
}

function save(): void {
  if (!form.id.trim() || props.saving) return
  if (isLocalKind()) {
    localSaveError.value = localModelValidationError()
    if (localSaveError.value) return
  } else {
    localSaveError.value = ''
  }
  if (!showAdvanced.value) {
    resetAdvancedToDefaults()
  }
  const currentModels = modelList.value.map((m) => m.id).filter(Boolean)
  emit('save', {
    ...form,
    id: form.id.trim(),
    name: form.name.trim(),
    baseUrl: form.baseUrl.trim(),
    // 「删除已存密钥」优先于本次输入，二者不会同时生效。
    apiKey: form.clearApiKey ? '' : form.apiKey.trim(),
    models: currentModels.join('\n'),
    modelsDirectory: form.modelsDirectory.trim(),
    modelDetails: modelList.value.map((m) => ({ ...m })),
    timeoutSeconds: showAdvanced.value
      ? (Number.isFinite(form.timeoutSeconds) && form.timeoutSeconds >= 5 ? form.timeoutSeconds : 120)
      : 120,
    priority: showAdvanced.value
      ? (Number.isFinite(form.priority) ? form.priority : 0)
      : 0,
    proxy: showAdvanced.value ? form.proxy.trim() : '',
    enabled: showAdvanced.value ? form.enabled : true,
    promptCaching: showAdvanced.value ? form.promptCaching : true,
    organization: showAdvanced.value ? form.organization.trim() : '',
    threads: showAdvanced.value && form.threads && form.threads > 0 ? Math.floor(form.threads) : null,
    localPrefixReuse: showAdvanced.value ? form.localPrefixReuse : true,
    headersText: showAdvanced.value ? form.headersText.trim() : '',
    reasoningEffortMapText: showAdvanced.value ? form.reasoningEffortMapText.trim() : ''
  })
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') close()
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault()
    save()
  }
}

watch(() => props.open, (open) => {
  if (!open) return
  hydrating.value = true
  Object.assign(form, props.value)
  syncModelsFromProps()
  newModelInput.value = ''
  showAdvanced.value = Boolean(props.editingId && hasCustomAdvancedSettings(props.value))
  if (!showAdvanced.value) {
    resetAdvancedToDefaults()
  }
  revealKey.value = false
  importOpen.value = false
  importText.value = ''
  importError.value = ''
  importNote.value = ''
  scannedModels.value = []
  scanError.value = ''
  localSaveError.value = ''
  scanDirectory.value = isLocalKind()
    ? (form.modelsDirectory.trim() || props.defaultModelsDirectory || '')
    : ''
  if (isLocalKind()) void scanLocalModels()
  document.addEventListener('keydown', handleKeydown)
  void nextTick(() => {
    hydrating.value = false
    firstInput.value?.focus()
  })
}, { immediate: true })

watch(() => form.kind, (kind, previous) => {
  // 用户切换协议时按预设补 Base URL：只在当前地址为空、或仍是上一份预设地址时覆盖，
  // 手填过的地址（网关 / 代理）保持不变。打开编辑时的回填由 hydrating 挡住。
  if (!hydrating.value && previous && previous !== kind) {
    const current = form.baseUrl.trim()
    const previousBase = providerProtocol(previous)?.baseUrl ?? ''
    if (!current || current === previousBase) {
      form.baseUrl = providerProtocol(kind)?.baseUrl ?? ''
    }
  }
  if (kind !== 'local') return
  scannedModels.value = []
  scanError.value = ''
  scanDirectory.value = form.modelsDirectory.trim() || props.defaultModelsDirectory || ''
  void scanLocalModels()
})

watch(() => props.open, (open, previous) => {
  if (!open && previous) document.removeEventListener('keydown', handleKeydown)
})

onBeforeUnmount(() => document.removeEventListener('keydown', handleKeydown))
</script>

<template>
  <Teleport to="body">
    <Transition name="modal-fade">
      <div v-if="open" class="modal-backdrop provider-editor-backdrop" @mousedown.self="close">
        <form class="provider-editor-dialog" role="dialog" aria-modal="true" aria-labelledby="provider-editor-title"
          @submit.prevent="save">
          <header class="provider-editor-header">
            <div>
              <h2 id="provider-editor-title">{{ editingId ? '编辑模型提供商' : '新增模型提供商' }}</h2>
            </div>
            <button class="icon-button" type="button" title="关闭" :disabled="saving" @click="close">
              <X :size="18" />
            </button>
          </header>

          <div class="provider-editor-body">
            <div class="provider-import">
              <button type="button" class="provider-import-toggle" :aria-expanded="importOpen"
                @click="importOpen = !importOpen">
                <ClipboardPaste :size="15" />
                <span>从 cURL / Python 导入</span>
                <small>自动识别 API 地址、密钥与模型</small>
              </button>
              <div v-if="importOpen" class="provider-import-body">
                <textarea v-model="importText" rows="6" spellcheck="false"
                  placeholder="粘贴任意 OpenAI 兼容调用片段，例如：&#10;curl -X POST 'https://api.example.com/v1/chat/completions' \\&#10;  -H 'Authorization: Bearer sk-...' \\&#10;  -d '{&quot;model&quot;: &quot;deepseek/deepseek-flash&quot;, ...}'&#10;&#10;或 Python：&#10;client = OpenAI(api_key=&quot;sk-...&quot;, base_url=&quot;https://api.example.com/v1&quot;)&#10;client.chat.completions.create(model=&quot;deepseek/deepseek-flash&quot;, ...)" />
                <div class="provider-import-actions">
                  <small>仅在本地解析，不会上传；API Key 仍按加密引用保存。</small>
                  <button type="button" class="secondary-button compact-button" :disabled="!importText.trim()"
                    @click="applyImport">
                    <Wand2 :size="14" /> 解析并填入
                  </button>
                </div>
                <p v-if="importError" class="provider-import-error">{{ importError }}</p>
                <p v-else-if="importNote" class="provider-import-note">{{ importNote }}</p>
              </div>
            </div>

            <section class="provider-form-section">
              <div class="provider-section-heading">
                <strong>基本信息</strong>
              </div>
              <div class="provider-form-grid">
                <label>
                  <FieldLabel en="Provider ID" zh="提供商 ID" help="用于模型引用和配置文件的唯一标识，例如 openai。创建后不可修改。" required />
                  <input ref="firstInput" v-model="form.id" :disabled="!!editingId"
                    :placeholder="providerProtocol(form.kind)?.value ?? 'openai'"
                    autocomplete="off" />
                </label>
                <label>
                  <FieldLabel en="Display Name" zh="显示名称" help="仅用于界面展示；留空时会使用提供商 ID。" />
                  <input v-model="form.name" :placeholder="providerProtocol(form.kind)?.label ?? 'OpenAI'" autocomplete="off" />
                </label>
                <label>
                  <FieldLabel en="Protocol" zh="接口协议" help="选择服务端实际兼容的请求格式；协议与 API 地址必须匹配。" required />
                  <SelectMenu v-model="form.kind" label="接口协议" :options="protocolOptions" :menu-min-width="300" />
                </label>
                <label v-if="form.kind !== 'local'">
                  <FieldLabel en="Base URL" zh="API 地址" help="模型服务的 API 根地址。OpenAI 兼容服务通常以 /v1 结尾。" required />
                  <input v-model="form.baseUrl" placeholder="https://api.openai.com/v1" spellcheck="false" />
                </label>
                <label v-if="form.kind !== 'local'" class="span-2">
                  <FieldLabel en="Model List URL" zh="模型列表 URL" help="获取模型目录的地址；留空时自动使用 API 地址下的 /models 接口。" />
                  <input v-model="form.modelListUrl" placeholder="留空自动推断 /models" spellcheck="false" />
                </label>
                <label v-if="form.kind === 'local'" class="span-2">
                  <FieldLabel en="Models Directory" zh="模型目录" help="存放 GGUF 模型文件的目录；留空时使用运行时默认目录（仓库 models 目录或 ~/.haoyue/models）。" required />
                  <span class="directory-control">
                    <input v-model="form.modelsDirectory" placeholder="例如 E:\GitHub\haoyue\models" spellcheck="false" @keydown.enter.prevent="scanLocalModels" />
                    <button type="button" class="secondary-button compact-button" @click="browseModelsDirectory">
                      <FolderOpen :size="14" /> 浏览…
                    </button>
                    <button type="button" class="secondary-button compact-button" :disabled="scanningModels" @click="scanLocalModels">
                      <RefreshCw :size="14" :class="{ spin: scanningModels }" /> {{ scanningModels ? '扫描中…' : '扫描模型' }}
                    </button>
                  </span>
                  <small v-if="scanError" class="scan-error">{{ scanError }}</small>
                  <small v-else-if="scanDirectory" class="scan-hint">扫描目录：{{ scanDirectory }}</small>
                </label>
              </div>
            </section>

            <section class="provider-form-section">
              <div class="provider-section-heading">
                <strong>{{ form.kind === 'local' ? '模型' : '鉴权与模型' }}</strong>
              </div>
              <div class="provider-form-grid">
                <div v-if="form.kind !== 'local'" class="span-2 key-field-block">
                  <label>
                    <FieldLabel en="API Key" zh="API 密钥"
                      help="已保存的密钥加密落盘且界面永不回显。留空保存表示保持不变；只有勾选删除才会清除。" />
                    <span class="password-control">
                      <input v-model="form.apiKey" :type="revealKey ? 'text' : 'password'"
                        :placeholder="apiKeyPlaceholder" autocomplete="new-password" />
                      <button type="button" :title="revealKey ? '隐藏输入内容' : '显示输入内容'" @click="revealKey = !revealKey">
                        <EyeOff v-if="revealKey" :size="16" />
                        <Eye v-else :size="16" />
                      </button>
                    </span>
                  </label>
                  <div v-if="keyConfigured" class="key-state-row">
                    <small class="scan-hint">已保存 API Key（输入新值可覆盖）</small>
                    <label class="provider-advanced-check">
                      <input v-model="form.clearApiKey" type="checkbox" />
                      <span>删除已保存的 API Key</span>
                    </label>
                  </div>
                </div>
                <div class="span-2 provider-models-block">
                  <div class="provider-models-header">
                    <FieldLabel en="Models" zh="模型列表" help="此模型提供商可用的模型。可点击每行右侧设置按钮配置多模态/视觉支持与上下文参数。" required />
                    <small class="models-count-badge">{{ modelList.length }} 个模型</small>
                  </div>

                  <div class="model-add-bar">
                    <input v-model="newModelInput" class="model-add-input"
                      :placeholder="modelInputPlaceholder"
                      @keydown.enter.prevent="addModel" />
                    <button type="button" class="secondary-button compact-button add-model-btn"
                      :disabled="!newModelInput.trim()" @click="addModel">
                      <Plus :size="14" /> 添加模型
                    </button>
                  </div>

                  <div v-if="form.kind === 'local' && scannedModels.length > 0" class="local-scan-block">
                    <div class="local-scan-header">
                      <small>模型目录中的 GGUF 文件（{{ scannedModels.length }}）</small>
                      <button type="button" class="secondary-button compact-button" @click="registerAllScanned">
                        <Plus :size="13" /> 注册全部
                      </button>
                    </div>
                    <div class="local-scan-list">
                      <div v-for="model in scannedModels" :key="model.id" class="model-table-row">
                        <div class="model-row-left">
                          <span class="model-row-id" :title="model.path">{{ model.displayName }}</span>
                          <span v-if="model.architecture" class="model-badge" :title="`架构：${model.architecture}`">{{ model.architecture }}</span>
                          <span class="model-badge context-badge">{{ formatSize(model.sizeBytes) }}</span>
                          <span class="model-badge context-badge" :title="`训练上下文：${model.trainedContext ?? '未知'} Tokens`">
                            {{ formatTokenCount(model.contextWindow) }}
                          </span>
                          <span v-if="model.quantization?.advice" class="model-badge quant-hint-badge" :title="model.quantization.advice">
                            {{ model.quantization.label || '低效量化' }} · 建议换 Q4_K_M
                          </span>
                        </div>
                        <div class="model-row-actions">
                          <button type="button" class="secondary-button compact-button" :disabled="isRegistered(model)"
                            @click="registerScanned(model)">
                            {{ isRegistered(model) ? '已注册' : '注册' }}
                          </button>
                        </div>
                      </div>
                    </div>
                  </div>

                  <div v-if="modelList.length === 0" class="models-empty-tip">
                    {{ form.kind === 'local' ? '暂未注册模型；填写模型目录后点击「扫描模型」一键注册' : '暂未添加模型，请在上方输入框添加模型 ID' }}
                  </div>

                  <div v-else class="provider-models-table">
                    <div v-for="(model, idx) in modelList" :key="model.id" class="model-table-row">
                      <div class="model-row-left">
                        <span class="model-row-id">{{ model.id }}</span>
                        <span v-if="model.vision" class="model-badge vision-badge" title="支持多模态 / 视觉">
                          <Eye :size="11" /> 多模态
                        </span>
                        <span v-if="model.alias" class="model-badge alias-badge" :title="`别名: ${model.alias}`">
                          {{ model.alias }}
                        </span>
                        <span class="model-badge context-badge"
                          :title="`上下文窗口: ${(model.contextWindow || 1000000).toLocaleString()} Tokens`">
                          {{ formatTokenCount(model.contextWindow) }}
                        </span>
                      </div>
                      <div class="model-row-actions">
                        <button type="button" class="icon-button compact" title="配置模型参数与多模态"
                          @click="openModelConfig(model)">
                          <Settings2 :size="15" />
                        </button>
                        <button v-if="isLocalKind()" type="button" class="icon-button compact"
                          title="模型加载配置（上下文 / 性能 / 内存 / 采样）" @click="openLoadSettings(model)">
                          <Gauge :size="15" />
                        </button>
                        <button type="button" class="icon-button compact danger-icon" title="删除模型"
                          @click="removeModel(idx)">
                          <Trash2 :size="15" />
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              </div>
            </section>

            <div class="provider-advanced-section">
              <label class="provider-advanced-check" style="margin-top: 10px;">
                <input v-model="showAdvanced" type="checkbox" @change="onAdvancedToggle" />
                <span>高级选项</span>
              </label>

              <div v-if="showAdvanced" class="provider-advanced-content">
                <div class="provider-section-heading">
                  <strong>请求与路由</strong>
                </div>
                <div class="provider-form-grid three-columns">
                  <label>
                    <FieldLabel en="Timeout" zh="超时（秒）" help="单次模型请求允许等待的最长时间；网络较慢或推理模型可适当调高。" />
                    <input v-model.number="form.timeoutSeconds" type="number" min="5" step="1" />
                  </label>
                  <label>
                    <FieldLabel en="Priority" zh="优先级" help="自动路由时的模型提供商顺序。数值越小优先级越高；相同数值按配置顺序选择。" />
                    <input v-model.number="form.priority" type="number" step="1" />
                  </label>
                  <label>
                    <FieldLabel en="Proxy" zh="代理地址" help="仅此模型提供商使用的 HTTP/HTTPS 代理；留空表示遵循运行时默认网络设置。" />
                    <input v-model="form.proxy" placeholder="http://127.0.0.1:7890" spellcheck="false" />
                  </label>
                </div>
                <label class="provider-enabled-row">
                  <span>
                    <strong>启用</strong>
                    <small>允许该模型提供商参与模型选择和自动路由</small>
                  </span>
                  <input v-model="form.enabled" class="sr-only" type="checkbox" />
                  <span class="toggle-switch" aria-hidden="true"><span /></span>
                </label>
                <label class="provider-enabled-row">
                  <span>
                    <strong>提示词缓存</strong>
                    <small>保持稳定前缀；Anthropic 会发送原生 cache_control 检查点</small>
                  </span>
                  <input v-model="form.promptCaching" class="sr-only" type="checkbox" />
                  <span class="toggle-switch" aria-hidden="true"><span /></span>
                </label>

                <div class="provider-section-heading">
                  <strong>鉴权与兼容</strong>
                </div>
                <div class="provider-form-grid two-columns">
                  <label>
                    <FieldLabel en="Organization" zh="组织标识"
                      help="OpenAI 兼容服务用于计费归集的组织头（organization）。留空表示不发送。" />
                    <input v-model="form.organization" placeholder="org-xxxx（留空不发送）" spellcheck="false" />
                  </label>
                  <label v-if="isLocalKind()">
                    <FieldLabel en="Threads" zh="推理线程数"
                      help="本地模型 CPU 推理线程数；留空交给 llama.cpp 按逻辑核心自选。GPU 层卸载后会剩余部分 CPU 层，调对能提吞吐。" />
                    <input v-model.number="form.threads" type="number" min="1" step="1" placeholder="自动" />
                  </label>
                </div>
                <label v-if="isLocalKind()" class="provider-enabled-row">
                  <span>
                    <strong>KV 前缀复用</strong>
                    <small>新提示词以上次解码结果为前缀时复用 KV 缓存，多步回合省掉重复预填充；前缀不匹配时自动整体重算。</small>
                  </span>
                  <input v-model="form.localPrefixReuse" class="sr-only" type="checkbox" />
                  <span class="toggle-switch" aria-hidden="true"><span /></span>
                </label>
                <label class="provider-field-block">
                  <FieldLabel en="Headers" zh="自定义请求头"
                    help="一行一条 Name: Value。用于网关鉴权或灰度头。密钥类（Authorization / api-key / token）的值不会回传，显示为空串，留空即保持已存值。" />
                  <textarea v-model="form.headersText" rows="3" spellcheck="false"
                    placeholder="X-Gateway-Key: ******&#10;X-Tenant: haoyue" />
                </label>
                <label class="provider-field-block">
                  <FieldLabel en="Reasoning Effort Map" zh="思考档位映射"
                    help="一行一条 level=wire，把中性档位映射到该供应商认识的取值。例：medium=high。" />
                  <textarea v-model="form.reasoningEffortMapText" rows="2" spellcheck="false"
                    placeholder="medium=high&#10;xhigh=max" />
                </label>
              </div>
            </div>

            <div v-if="error || localSaveError" class="provider-editor-error">{{ error || localSaveError }}</div>
          </div>

          <footer class="provider-editor-footer">
            <span>按 Ctrl + Enter 保存</span>
            <div>
              <button class="secondary-button" type="button" :disabled="saving" @click="close">取消</button>
              <button class="secondary-button primary-action" type="submit" :disabled="saving || !form.id.trim()">
                <Save :size="15" /> {{ saving ? '正在保存…' : '保存模型提供商' }}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </Transition>
  </Teleport>

  <ModelConfigModal :open="modelConfigModalOpen" :model="selectedModelConfig" :is-local="isLocalKind()"
    @close="modelConfigModalOpen = false" @save="handleModelConfigSave" />

  <ModelLoadSettingsDialog
    :open="loadSettingsOpen"
    :provider-id="loadSettingsProviderId"
    :model-id="loadSettingsModel?.id ?? null"
    :initial-load="loadSettingsModel?.load ?? null"
    @close="loadSettingsOpen = false"
    @saved="handleLoadSettingsSaved"
  />
</template>
