import { computed, nextTick, reactive, ref, watch } from 'vue'
import { daemonRequest } from './daemon-rpc'
import { providerProtocol, type ProviderKind } from './provider-presets'
import { parseProviderImport } from './provider-import'
import { formatTokenCount } from './app-helpers'
import type { LocalModelLoadSettings } from './model-load-settings'
import type { ModelDetailConfig } from './components/ModelConfigModal.vue'

/**
 * 模型提供商编辑器（新增/编辑）的表单域：回填、模型列表增删、cURL/Python 导入、
 * 本地 GGUF 扫描、高级选项默认值与保存载荷。
 *
 * 弹窗骨架、Esc / Ctrl+Enter、焦点与两个子弹窗（模型参数 / 加载配置）留在组件里。
 */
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

export interface ProviderEditorOptions {
  open: () => boolean
  editingId: () => string | null
  value: () => ProviderFormValue
  saving: () => boolean
  keyConfigured: () => boolean
  defaultModelsDirectory: () => string | undefined
  onSave: (value: ProviderFormValue) => void
}

function blankForm(): ProviderFormValue {
  return {
    id: '',
    name: '',
    kind: 'openai',
    baseUrl: '',
    modelListUrl: '',
    apiKey: '',
    clearApiKey: false,
    models: '',
    modelsDirectory: '',
    enabled: true,
    priority: 0,
    timeoutSeconds: 120,
    proxy: '',
    promptCaching: true,
    organization: '',
    threads: null,
    localPrefixReuse: true,
    headersText: '',
    reasoningEffortMapText: ''
  }
}

export function useProviderEditor(options: ProviderEditorOptions) {
  const form = reactive<ProviderFormValue>(blankForm())
  const modelList = ref<ModelDetailConfig[]>([])
  const newModelInput = ref('')
  const revealKey = ref(false)
  const showAdvanced = ref(false)
  /** 打开编辑时回填表单会改写 kind；此间不应用协议预设，避免覆盖已存 Base URL。 */
  const hydrating = ref(false)

  const importOpen = ref(false)
  const importText = ref('')
  const importError = ref('')
  const importNote = ref('')

  const scannedModels = ref<ScannedLocalModel[]>([])
  const scanningModels = ref(false)
  const scanError = ref('')
  const scanDirectory = ref('')
  const localSaveError = ref('')

  const apiKeyPlaceholder = computed((): string =>
    options.keyConfigured() ? '已保存 · 留空保持不变' : (providerProtocol(form.kind)?.keyHint ?? 'sk-…')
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

  /** 模型加载配置页需要提供商 id：已保存的优先，新建时用当前输入。 */
  const loadSettingsProviderId = computed((): string | null => options.editingId()?.trim() || form.id.trim() || null)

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
    const val = options.value()
    if (val.modelDetails && val.modelDetails.length > 0) {
      modelList.value = val.modelDetails.map((model) => ({ ...model }))
    } else if (val.models) {
      const ids = val.models
        .split(/[\n,]/)
        .map((item) => item.trim())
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
    const ids = raw
      .split(/[\n,]/)
      .map((item) => item.trim())
      .filter(Boolean)
    for (const id of ids) {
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
    newModelInput.value = ''
  }

  function removeModel(index: number): void {
    modelList.value.splice(index, 1)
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
    if (!options.editingId()) {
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
    return modelList.value.some((item) => item.id.toLowerCase() === model.id.toLowerCase())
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
    const invalid = modelList.value.find((model) => !model.id.trim().toLowerCase().endsWith('.gguf'))
    if (invalid) return `本地模型必须为 .gguf 文件：${invalid.id}`
    // mmproj 文件是视觉投影器，加载必然失败；主模型会自动识别同目录的投影器。
    const projector = modelList.value.find((model) => model.id.toLowerCase().includes('mmproj'))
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

  function formatContext(tokens: number | null | undefined): string {
    return formatTokenCount(tokens ?? undefined)
  }

  /** 加载配置保存成功后同步到本地模型列表，随提供商保存一起 round-trip。 */
  function applyLoadSettings(
    model: ModelDetailConfig | null,
    load: LocalModelLoadSettings | null
  ): ModelDetailConfig | null {
    if (!model) return null
    const index = modelList.value.findIndex((item) => item.id === model.id)
    if (index === -1) return null
    const entry = modelList.value[index]
    if (!entry) return null
    const updated: ModelDetailConfig = { ...entry, load }
    modelList.value[index] = updated
    return updated
  }

  /** 打开弹窗时回填一份干净的表单。 */
  async function hydrate(): Promise<void> {
    const val = options.value()
    hydrating.value = true
    Object.assign(form, blankForm(), val)
    syncModelsFromProps()
    newModelInput.value = ''
    showAdvanced.value = Boolean(options.editingId() && hasCustomAdvancedSettings(val))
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
    scanDirectory.value = isLocalKind() ? form.modelsDirectory.trim() || options.defaultModelsDirectory() || '' : ''
    if (isLocalKind()) void scanLocalModels()
    await nextTick()
    hydrating.value = false
  }

  function save(): void {
    if (!form.id.trim() || options.saving()) return
    if (isLocalKind()) {
      localSaveError.value = localModelValidationError()
      if (localSaveError.value) return
    } else {
      localSaveError.value = ''
    }
    if (!showAdvanced.value) {
      resetAdvancedToDefaults()
    }
    const currentModels = modelList.value.map((model) => model.id).filter(Boolean)
    options.onSave({
      ...form,
      id: form.id.trim(),
      name: form.name.trim(),
      baseUrl: form.baseUrl.trim(),
      // 「删除已存密钥」优先于本次输入，二者不会同时生效。
      apiKey: form.clearApiKey ? '' : form.apiKey.trim(),
      models: currentModels.join('\n'),
      modelsDirectory: form.modelsDirectory.trim(),
      modelDetails: modelList.value.map((model) => ({ ...model })),
      timeoutSeconds: showAdvanced.value
        ? Number.isFinite(form.timeoutSeconds) && form.timeoutSeconds >= 5
          ? form.timeoutSeconds
          : 120
        : 120,
      priority: showAdvanced.value ? (Number.isFinite(form.priority) ? form.priority : 0) : 0,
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

  watch(
    () => form.kind,
    (kind, previous) => {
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
      scanDirectory.value = form.modelsDirectory.trim() || options.defaultModelsDirectory() || ''
      void scanLocalModels()
    }
  )

  return {
    form,
    modelList,
    newModelInput,
    revealKey,
    showAdvanced,
    importOpen,
    importText,
    importError,
    importNote,
    scannedModels,
    scanningModels,
    scanError,
    scanDirectory,
    localSaveError,
    apiKeyPlaceholder,
    modelInputPlaceholder,
    loadSettingsProviderId,
    isLocalKind,
    isRegistered,
    formatSize,
    formatContext,
    onAdvancedToggle,
    addModel,
    removeModel,
    applyImport,
    scanLocalModels,
    browseModelsDirectory,
    registerScanned,
    registerAllScanned,
    applyLoadSettings,
    hydrate,
    save
  }
}
