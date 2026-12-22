import { computed, reactive, ref } from 'vue'
import { daemonRequest } from './daemon-rpc'
import { requestJson } from './daemon-json'
import { confirmAction } from './confirmation'
import type { ModelDetailConfig } from './components/ModelConfigModal.vue'
import type { ProviderKind } from './provider-presets'

/**
 * 模型目录的共享状态。
 *
 * 「模型与提供商」页负责 provider 增删改与探测，「智能体」页的根模型 / 视觉模型下拉也读同一份
 * 目录；两边各拉一次会让活动模型与列表不同步，所以统一收在这里，由页面按需触发刷新。
 */
export interface ProviderInfo {
  id: string
  name: string
  kind: ProviderKind
  baseUrl: string
  modelListUrl?: string
  modelsDirectory?: string
  defaultModelsDirectory?: string
  apiKeyConfigured: boolean
  models: string[]
  modelDetails?: ModelDetailConfig[]
  enabled: boolean
  priority: number
  timeoutSeconds: number
  proxy?: string
  promptCaching: boolean
  organization?: string | null
  threads?: number | null
  localPrefixReuse?: boolean
  headers?: Record<string, string> | null
  reasoningEffortMap?: Record<string, string> | null
  active: boolean
}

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
  organization: string
  threads: number | null
  localPrefixReuse: boolean
  /** 一行一条 `Name: Value`；保存时解析成 headers 对象。 */
  headersText: string
  /** 一行一条 `level=wire`；保存时解析成 reasoningEffortMap 对象。 */
  reasoningEffortMapText: string
  enabled: boolean
  priority: number
  timeoutSeconds: number
  proxy: string
  promptCaching: boolean
}

export interface ModelInfo {
  ref: string
  active: boolean
  provider: string
  providerEnabled: boolean
  id: string
  alias?: string
  contextWindow: number
  maxOutput: number
  tags: string[]
  capabilities: Record<string, boolean | string>
}

interface ModelTestState {
  status: 'running' | 'ok' | 'fail'
  detail: string
  latencyMs?: number
}

/** 页面注入的反馈通道：动作提示 / 错误提示 / 运行时配置已变（App 需要重载模型列表）。 */
export interface ModelCatalogReporter {
  notice: (message: string) => void
  error: (message: string) => void
  runtimeChanged: () => void
}

let reporter: ModelCatalogReporter | null = null

export function bindModelCatalog(next: ModelCatalogReporter | null): void {
  reporter = next
}

const providers = ref<ProviderInfo[]>([])
const models = ref<ModelInfo[]>([])
const selectedModel = ref('')
const action = ref('')
const editorError = ref('')
const providerEditorOpen = ref(false)
const editingProviderId = ref<string | null>(null)
const modelTestState = ref<ModelTestState | null>(null)

const providerForm = reactive<ProviderFormValue>({
  id: '',
  name: '',
  kind: 'openai',
  baseUrl: '',
  apiKey: '',
  clearApiKey: false,
  models: '',
  modelsDirectory: '',
  modelDetails: [],
  enabled: true,
  priority: 0,
  modelListUrl: '',
  timeoutSeconds: 120,
  proxy: '',
  promptCaching: true,
  organization: '',
  threads: null,
  localPrefixReuse: true,
  headersText: '',
  reasoningEffortMapText: ''
})

const activeModel = computed(() => models.value.find((model) => model.active))

const modelOptions = computed(() =>
  models.value.map((model) => ({
    value: model.ref,
    label: model.ref,
    description: `${model.contextWindow.toLocaleString()} 上下文 · ${model.provider}`,
    disabled: !model.providerEnabled
  }))
)

const visionModelOptions = computed(() => [
  { value: '', label: '自动', description: '使用路由链中第一个支持视觉的模型处理图像回合' },
  ...models.value
    .filter((model) => model.capabilities?.vision === true)
    .map((model) => ({
      value: model.ref,
      label: model.ref,
      description: `${model.contextWindow.toLocaleString()} 上下文 · ${model.provider}`,
      disabled: !model.providerEnabled
    }))
])

const CAPABILITY_LABELS: Record<string, string> = {
  streaming: '流式',
  tools: '工具调用',
  thinking: '思考',
  vision: '视觉',
  reasoning: '推理',
  mcp: 'MCP'
}

export function capabilityChips(model: ModelInfo): string[] {
  return Object.entries(CAPABILITY_LABELS)
    .filter(([key]) => model.capabilities?.[key] === true)
    .map(([, label]) => label)
}

export function formatTokens(value: number): string {
  if (value >= 1_000_000) return `${Number((value / 1_000_000).toFixed(1))}M`
  if (value >= 1_000) return `${Math.round(value / 1_000)}K`
  return String(value)
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`
  return `${Math.round(bytes / 1024 ** 2)} MB`
}

/** `Name: Value` / `level=wire` 的一行式编辑 ↔ 对象。空文本返回 null（= 清空）。 */
function parsePairs(text: string): Record<string, string> | null {
  const map: Record<string, string> = {}
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith('#')) continue
    const cut = line.search(/[:=]/)
    if (cut <= 0) continue
    const name = line.slice(0, cut).trim()
    const value = line.slice(cut + 1).trim()
    if (name) map[name] = value
  }
  return Object.keys(map).length > 0 ? map : null
}

function formatPairs(map?: Record<string, string> | null): string {
  if (!map) return ''
  return Object.entries(map)
    .map(([name, value]) => `${name}: ${value}`)
    .join('\n')
}

export async function loadModelCatalog(): Promise<void> {
  const [providerData, modelData] = await Promise.all([
    requestJson<ProviderInfo[]>('provider.list'),
    requestJson<ModelInfo[]>('model.catalog')
  ])
  providers.value = providerData
  models.value = modelData
  selectedModel.value = modelData.find((model) => model.active)?.ref ?? modelData[0]?.ref ?? ''
}

export function newProvider(): void {
  reporter?.error('')
  editingProviderId.value = null
  Object.assign(providerForm, {
    id: '',
    name: '',
    kind: 'openai',
    baseUrl: '',
    apiKey: '',
    clearApiKey: false,
    models: '',
    modelsDirectory: '',
    modelDetails: [],
    enabled: true,
    priority: 0,
    modelListUrl: '',
    timeoutSeconds: 120,
    proxy: '',
    promptCaching: true,
    organization: '',
    threads: null,
    localPrefixReuse: true,
    headersText: '',
    reasoningEffortMapText: ''
  })
  providerEditorOpen.value = true
}

export function editProvider(provider: ProviderInfo): void {
  reporter?.error('')
  editingProviderId.value = provider.id
  Object.assign(providerForm, {
    id: provider.id,
    name: provider.name === provider.id ? '' : provider.name,
    kind: provider.kind,
    baseUrl: provider.baseUrl,
    modelListUrl: provider.modelListUrl ?? '',
    apiKey: '',
    clearApiKey: false,
    models: provider.models.join('\n'),
    modelsDirectory: provider.modelsDirectory ?? '',
    modelDetails: provider.modelDetails ? provider.modelDetails.map((m) => ({ ...m })) : [],
    enabled: provider.enabled,
    priority: provider.priority,
    timeoutSeconds: provider.timeoutSeconds,
    proxy: provider.proxy ?? '',
    promptCaching: provider.promptCaching ?? true,
    organization: provider.organization ?? '',
    threads: provider.threads ?? null,
    localPrefixReuse: provider.localPrefixReuse ?? true,
    headersText: formatPairs(provider.headers),
    reasoningEffortMapText: formatPairs(provider.reasoningEffortMap)
  })
  providerEditorOpen.value = true
}

function start(name: string): void {
  action.value = name
  editorError.value = ''
  reporter?.error('')
  reporter?.notice('')
}

function stop(): void {
  action.value = ''
}

function fail(reason: unknown): void {
  const message = reason instanceof Error ? reason.message : String(reason)
  editorError.value = message
  reporter?.error(message)
}

export async function saveProvider(value: ProviderFormValue): Promise<void> {
  start('provider.save')
  try {
    const { apiKey, clearApiKey, headersText, reasoningEffortMapText, ...provider } = value
    const parameters: Record<string, unknown> = {
      ...provider,
      models: value.models
        .split(/\r?\n|,/)
        .map((model) => model.trim())
        .filter(Boolean),
      modelDetails: value.modelDetails ?? [],
      // 头表整表提交：密钥类值读侧被置空，提交空串表示保持已存值；全删即清空自定义头。
      headers: parsePairs(headersText),
      reasoningEffortMap: parsePairs(reasoningEffortMapText)
    }
    // 明文不再回传，表单留空即「保持已存密钥不变」；删除需要显式勾选。
    if (clearApiKey) parameters.clearApiKey = true
    else if (apiKey.trim()) parameters.apiKey = apiKey.trim()
    await daemonRequest('provider.upsert', parameters)
    providerEditorOpen.value = false
    await loadModelCatalog()
    reporter?.runtimeChanged()
  } catch (reason) {
    fail(reason)
  } finally {
    stop()
  }
}

export async function fetchProviderModels(provider: ProviderInfo): Promise<void> {
  start(`provider.models.fetch:${provider.id}`)
  try {
    const ids = await requestJson<string[]>('provider.models.fetch', { id: provider.id })
    reporter?.notice(`${provider.id} 已获取 ${ids.length} 个模型`)
    await loadModelCatalog()
  } catch (reason) {
    fail(reason)
  } finally {
    stop()
  }
}

export async function useProvider(provider: ProviderInfo): Promise<void> {
  start(`provider.use:${provider.id}`)
  try {
    await daemonRequest('provider.use', { id: provider.id })
    await loadModelCatalog()
    reporter?.runtimeChanged()
  } catch (reason) {
    fail(reason)
  } finally {
    stop()
  }
}

export async function testProvider(provider: ProviderInfo): Promise<void> {
  start(`provider.test:${provider.id}`)
  try {
    const [result] = await requestJson<Array<{ online: boolean; latencyMs: number; detail: string }>>('provider.test', {
      id: provider.id
    })
    const message = result
      ? `${provider.id}: ${result.online ? '在线' : '离线'} · ${Math.round(result.latencyMs)} ms · ${result.detail}`
      : '模型提供商测试没有返回结果'
    if (result?.online) reporter?.notice(message)
    else reporter?.error(message)
  } catch (reason) {
    fail(reason)
  } finally {
    stop()
  }
}

export async function removeProvider(provider: ProviderInfo): Promise<void> {
  if (
    !(await confirmAction({
      title: '删除模型提供商',
      message: `删除模型提供商 “${provider.id}”？`,
      confirmLabel: '删除',
      danger: true
    }))
  )
    return
  start('provider.remove')
  try {
    await daemonRequest('provider.remove', { id: provider.id })
    await loadModelCatalog()
    reporter?.runtimeChanged()
  } catch (reason) {
    fail(reason)
  } finally {
    stop()
  }
}

export async function switchModel(): Promise<void> {
  if (!selectedModel.value) return
  start('model.switch')
  try {
    await daemonRequest('model.switch', { model: selectedModel.value })
    await loadModelCatalog()
    reporter?.runtimeChanged()
  } catch (reason) {
    fail(reason)
  } finally {
    stop()
  }
}

/**
 * Load-verify flow: a cheap model.status pre-flight (file exists? correct size?)
 * fails fast with a clear reason, then model.test performs a real generation.
 * Both steps run inside the daemon, so the dialog never blocks.
 */
export async function verifyModel(): Promise<void> {
  if (!selectedModel.value || action.value) return
  modelTestState.value = { status: 'running', detail: '正在校验模型文件…' }
  start('model.verify')
  try {
    const status = await requestJson<{
      exists: boolean
      path?: string
      reason?: string
      sizeBytes?: number
      kind: string
    }>('model.status', { model: selectedModel.value })
    if (!status.exists) {
      modelTestState.value = { status: 'fail', detail: status.reason ?? '模型文件不存在' }
      return
    }
    const sizeHint = status.sizeBytes ? `（${formatBytes(status.sizeBytes)}）` : ''
    modelTestState.value = { status: 'running', detail: `文件校验通过${sizeHint}，正在加载模型并试运行…` }
    const result = await requestJson<{ success: boolean; detail: string; latencyMs: number }>(
      'model.test',
      { model: selectedModel.value },
      300_000
    )
    modelTestState.value = result.success
      ? {
          status: 'ok',
          detail: `加载成功，试运行 ${Math.round(result.latencyMs)} ms · ${result.detail}`,
          latencyMs: result.latencyMs
        }
      : { status: 'fail', detail: `加载失败：${result.detail}` }
  } catch (reason) {
    modelTestState.value = { status: 'fail', detail: reason instanceof Error ? reason.message : String(reason) }
  } finally {
    stop()
  }
}

export function useModelCatalog() {
  return {
    providers,
    models,
    selectedModel,
    activeModel,
    modelOptions,
    visionModelOptions,
    action,
    editorError,
    providerEditorOpen,
    editingProviderId,
    providerForm,
    modelTestState
  }
}
