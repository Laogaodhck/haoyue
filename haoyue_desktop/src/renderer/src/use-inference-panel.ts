import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import { clampCompactionTailRatio } from './agent-form'
import { confirmAction } from './confirmation'
import { requestJson } from './daemon-json'
import {
  nextPresetName,
  persistInferencePresets,
  presetFromDefaults,
  readInferencePresets,
  type InferencePreset
} from './inference-presets'

/**
 * 设置 → 推理加速的全部状态与动作。
 *
 * 页面本身只负责排版；取数、写回、预热/卸载/基准、预设与显存治理都在这里。
 * 写入口约定不变：本页只写「提供商级默认」，模型级参数在「模型加载设置」。
 */
export interface LocalModel {
  ref: string
  provider: string
  id: string
  alias?: string
  contextWindow: number
}

export interface LoadSettings {
  autoOptimize?: boolean
  gpuOffload?: number | null
  threads?: number | null
  contextLength?: number | null
  flashAttention?: boolean | null
  kCacheQuantType?: string | null
  vCacheQuantType?: string | null
  offloadKvCacheToGpu?: boolean | null
}

export interface ModelConfigDetail {
  provider: string
  id: string
  alias?: string
  contextWindow: number
  load: LoadSettings | null
  providerDefaults: {
    gpuLayers?: number | null
    threads?: number | null
    flashAttention?: boolean
    kvCacheQuantization?: string | null
  }
  resolvedPath?: string
  fileExists?: boolean
  fileSizeBytes?: number
  autoMmprojPath?: string | null
  fallbackModelId?: string | null
  residentInMemory?: boolean
  residentCount?: number
  maxResidentModels?: number
  concurrency?: number
  supportsPrefixReuse?: boolean
  idleUnloadMinutes?: number
  estimatedLoadMs?: number
  slots?: Array<{
    path: string
    loadSignature?: string
    weightBytes?: number
    lastUsedUtc?: string
    report?: { effectiveGpuLayers?: string; degradedToCpu?: boolean; loadDurationMs?: number }
  }>
}

export interface BenchAggregate {
  steadyRuns?: number
  ttftMsMean?: number
  ttftMsP50?: number
  decodeTokensPerSecondMean?: number
  decodeTokensPerSecondP50?: number
  prefillTokensPerSecondMean?: number
  cacheHitRateMean?: number
}

export function formatBytes(bytes?: number): string {
  if (!bytes) return '—'
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(2)} GB`
  return `${Math.round(bytes / 1024 ** 2)} MB`
}

export function relativeTime(iso?: string): string {
  if (!iso) return '—'
  const time = new Date(iso).getTime()
  if (Number.isNaN(time)) return '—'
  const minutes = Math.max(0, Math.round((Date.now() - time) / 60000))
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes} 分钟前`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours} 小时前`
  return `${Math.round(hours / 24)} 天前`
}

export function useInferencePanel(isConnected: () => boolean) {
  const models = ref<LocalModel[]>([])
  const selected = ref('')
  const detail = ref<ModelConfigDetail | null>(null)
  const loading = ref(false)
  const busy = ref('')
  const note = ref('')
  const error = ref('')

  /** 显存治理（Agent.LocalModel*）：8GB 卡的刚需，此前只在 RPC 层。 */
  const governance = reactive({
    localModelPreload: true,
    localModelMaxResident: 2,
    localModelConcurrency: 1,
    localModelIdleUnloadMinutes: 20
  })

  /** 回合预算与压缩保留比例（Agent 的 Turn 与 Compaction 配置）：从「智能体」迁入。 */
  const budgets = reactive({
    turnTokenBudget: 0,
    turnCostBudget: 0,
    turnWallClockSeconds: 0,
    compactionTailRatio: 0.5
  })

  /** 提供商级默认（会写回 provider.*，被模型级覆盖）。 */
  const providerDefaults = reactive({
    gpuLayers: 0,
    contextLength: 8192,
    kvCacheQuantization: 'none',
    flashAttention: false
  })
  const providerLevelAvailable = ref(false)
  const providerLevelOpen = ref(false)
  const providerId = ref('')

  const kvOptions = [
    { value: 'none', label: 'f16（原生，不量化）', description: '最高精度，显存占用最大' },
    { value: 'q8_0', label: 'q8_0', description: '接近 f16 的精度，显存减半' },
    { value: 'q4_0', label: 'q4_0', description: '显存占用最小，精度损失明显' }
  ]

  const bench = reactive({ runs: 3, maxTokens: 256 })
  const benchResult = ref<BenchAggregate | null>(null)
  const benchModel = ref('')

  const modelOptions = computed(() =>
    models.value.map((model) => ({
      value: model.ref,
      label: model.alias ? `${model.alias}（${model.ref}）` : model.ref,
      description: `${model.contextWindow.toLocaleString()} 上下文 · ${model.provider}`
    }))
  )

  /** 模型级显式设置了上下文时，提供商级的「上下文长度」对它是无效的——必须点名提示。 */
  const overriddenByModel = computed(() => {
    const loaded = detail.value?.load
    if (!loaded) return [] as string[]
    const fields: string[] = []
    if (loaded.autoOptimize === false && loaded.gpuOffload !== null && loaded.gpuOffload !== undefined)
      fields.push('GPU 层卸载')
    if (loaded.flashAttention !== null && loaded.flashAttention !== undefined) fields.push('Flash Attention')
    if (loaded.kCacheQuantType) fields.push('KV 量化')
    return fields
  })

  /**
   * 生效参数的展示口径：模型级（load，且 autoOptimize 为 false）→ 提供商级 → 内置默认。
   * 开启自适应调优时运行时按显存探测选档，配置层看不到最终值，因此额外显示驻留槽的
   * 加载报告（report.effectiveGpuLayers）作为「实测」列。
   */
  const effective = computed(() => {
    const config = detail.value
    if (!config) return []
    const loaded = config.load
    const auto = loaded?.autoOptimize !== false
    const measured = config.slots?.[0]?.report?.effectiveGpuLayers
    return [
      {
        label: 'GPU 层卸载',
        value: auto
          ? (loaded?.gpuOffload ?? config.providerDefaults.gpuLayers ?? 0)
          : (loaded?.gpuOffload ?? config.providerDefaults.gpuLayers ?? 0),
        source: auto
          ? '自适应调优'
          : loaded?.gpuOffload !== null && loaded?.gpuOffload !== undefined
            ? '模型级'
            : '提供商级',
        measured
      },
      {
        label: '上下文长度',
        value: (loaded?.autoOptimize === false && loaded.contextLength
          ? loaded.contextLength
          : config.contextWindow
        ).toLocaleString(),
        source: loaded?.autoOptimize === false && loaded.contextLength ? '模型级' : '模型注册值',
        measured: ''
      },
      {
        label: 'Flash Attention',
        value: (loaded?.flashAttention ?? config.providerDefaults.flashAttention) === true ? '开启' : '关闭',
        source: loaded?.flashAttention !== null && loaded?.flashAttention !== undefined ? '模型级' : '提供商级',
        measured: ''
      },
      {
        label: 'KV 缓存量化',
        value: loaded?.kCacheQuantType ?? config.providerDefaults.kvCacheQuantization ?? 'none',
        source: loaded?.kCacheQuantType ? '模型级' : '提供商级',
        measured: ''
      },
      {
        label: '推理线程',
        value: String(loaded?.threads ?? config.providerDefaults.threads ?? '自动'),
        source: loaded?.threads !== undefined && loaded?.threads !== null ? '模型级' : '提供商级',
        measured: ''
      }
    ]
  })

  async function loadModels(): Promise<void> {
    if (!isConnected()) return
    try {
      const [catalog, providers] = await Promise.all([
        requestJson<
          Array<{
            ref: string
            provider: string
            id: string
            alias?: string
            contextWindow: number
            providerEnabled: boolean
          }>
        >('model.catalog'),
        requestJson<Array<{ id: string; kind: string }>>('provider.list')
      ])
      const localProviders = new Set(
        providers.filter((provider) => provider.kind === 'local').map((provider) => provider.id)
      )
      models.value = catalog
        .filter((model) => localProviders.has(model.provider) && model.providerEnabled)
        .map((model) => ({
          ref: model.ref,
          provider: model.provider,
          id: model.id,
          alias: model.alias,
          contextWindow: model.contextWindow
        }))
      if (!selected.value || !models.value.some((model) => model.ref === selected.value))
        selected.value = models.value[0]?.ref ?? ''
      await loadDetail()
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : String(reason)
    }
  }

  async function loadDetail(): Promise<void> {
    if (!selected.value) {
      detail.value = null
      return
    }
    const [provider, id] = selected.value.split('/')
    if (!provider || !id) return
    loading.value = true
    error.value = ''
    try {
      detail.value = await requestJson<ModelConfigDetail>('model.config.get', { provider, id })
      providerId.value = provider
      if (!providerLevelOpen.value) await loadProviderLevel()
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : String(reason)
      detail.value = null
    } finally {
      loading.value = false
    }
  }

  async function loadGovernance(): Promise<void> {
    if (!isConnected()) return
    try {
      const config = await requestJson<{
        localModelPreload?: boolean
        localModelMaxResident?: number
        localModelConcurrency?: number
        localModelIdleUnloadMinutes?: number
        turnTokenBudget?: number
        turnCostBudget?: number
        turnWallClockSeconds?: number
        compactionTailRatio?: number
      }>('agent.config.get')
      governance.localModelPreload = config.localModelPreload ?? true
      governance.localModelMaxResident = config.localModelMaxResident ?? 2
      governance.localModelConcurrency = config.localModelConcurrency ?? 1
      governance.localModelIdleUnloadMinutes = config.localModelIdleUnloadMinutes ?? 20
      budgets.turnTokenBudget = config.turnTokenBudget ?? 0
      budgets.turnCostBudget = config.turnCostBudget ?? 0
      budgets.turnWallClockSeconds = config.turnWallClockSeconds ?? 0
      budgets.compactionTailRatio = config.compactionTailRatio ?? 0.5
    } catch {
      // 老版本 daemon 未暴露这些字段时保留默认展示
    }
  }

  async function loadProviderLevel(): Promise<void> {
    try {
      const config = await requestJson<{
        localInference?: {
          providerId: string
          gpuLayers: number
          contextLength: number
          kvCacheQuantization: string
          flashAttention: boolean
        } | null
      }>('advanced.get')
      if (config.localInference) {
        providerDefaults.gpuLayers = config.localInference.gpuLayers
        providerDefaults.contextLength = config.localInference.contextLength
        providerDefaults.kvCacheQuantization = config.localInference.kvCacheQuantization
        providerDefaults.flashAttention = config.localInference.flashAttention
        providerId.value = config.localInference.providerId
        providerLevelAvailable.value = true
      } else {
        providerLevelAvailable.value = false
      }
    } catch {
      providerLevelAvailable.value = false
    }
  }

  async function saveGovernance(): Promise<void> {
    busy.value = 'governance'
    note.value = ''
    error.value = ''
    try {
      const config = await requestJson<typeof governance>('agent.config.set', {
        localModelPreload: governance.localModelPreload,
        localModelMaxResident: governance.localModelMaxResident,
        localModelConcurrency: governance.localModelConcurrency,
        localModelIdleUnloadMinutes: governance.localModelIdleUnloadMinutes
      })
      governance.localModelMaxResident = config.localModelMaxResident ?? governance.localModelMaxResident
      governance.localModelConcurrency = config.localModelConcurrency ?? governance.localModelConcurrency
      governance.localModelIdleUnloadMinutes =
        config.localModelIdleUnloadMinutes ?? governance.localModelIdleUnloadMinutes
      note.value = '驻留策略已保存；并发槽与空闲回收由运行时在数百毫秒内接管'
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      busy.value = ''
    }
  }

  async function saveTurnBudgets(): Promise<void> {
    busy.value = 'budget'
    note.value = ''
    error.value = ''
    try {
      const config = await requestJson<{
        turnTokenBudget: number
        turnCostBudget: number
        turnWallClockSeconds: number
      }>('agent.config.set', {
        turnTokenBudget: Math.max(0, Math.trunc(budgets.turnTokenBudget || 0)),
        turnCostBudget: Math.max(0, Math.round((budgets.turnCostBudget || 0) * 10000) / 10000),
        turnWallClockSeconds: Math.max(0, Math.trunc(budgets.turnWallClockSeconds || 0))
      })
      budgets.turnTokenBudget = config.turnTokenBudget
      budgets.turnCostBudget = config.turnCostBudget
      budgets.turnWallClockSeconds = config.turnWallClockSeconds
      note.value =
        '已保存回合预算（0 = 不限）。超限的回合会先用一步给出进展总结再结束，并标记为「预算耗尽」而非「任务完成」。'
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : String(reason)
      try {
        const config = await requestJson<{
          turnTokenBudget: number
          turnCostBudget: number
          turnWallClockSeconds: number
        }>('agent.config.get')
        budgets.turnTokenBudget = config.turnTokenBudget
        budgets.turnCostBudget = config.turnCostBudget
        budgets.turnWallClockSeconds = config.turnWallClockSeconds
      } catch {
        /* keep last known state */
      }
    } finally {
      busy.value = ''
    }
  }

  async function saveCompactionRatio(): Promise<void> {
    busy.value = 'compaction'
    note.value = ''
    error.value = ''
    try {
      const ratio = clampCompactionTailRatio(Number(budgets.compactionTailRatio))
      const config = await requestJson<{ compactionTailRatio: number }>('agent.config.set', {
        compactionTailRatio: ratio
      })
      budgets.compactionTailRatio = config.compactionTailRatio
      note.value = `已保存上下文压缩保留比例：最近对话保留窗口预算的 ${Math.round(config.compactionTailRatio * 100)}%，更早的对话由摘要代替。`
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : String(reason)
      try {
        const config = await requestJson<{ compactionTailRatio: number }>('agent.config.get')
        budgets.compactionTailRatio = config.compactionTailRatio ?? 0.5
      } catch {
        /* keep last known state */
      }
    } finally {
      busy.value = ''
    }
  }

  // ---------------------------------------------------------------- 参数预设
  const presets = ref<InferencePreset[]>(readInferencePresets())
  const presetName = ref('')

  function savePreset(): void {
    const name = nextPresetName(presetName.value, presets.value)
    if (presets.value.some((preset) => preset.name === name)) {
      error.value = `预设「${name}」已存在，请换个名称`
      return
    }
    presets.value = [...presets.value, presetFromDefaults(name, providerDefaults)]
    persistInferencePresets(presets.value)
    presetName.value = ''
    note.value = `已保存预设「${name}」`
  }

  function applyPreset(preset: InferencePreset): void {
    providerDefaults.gpuLayers = preset.gpuLayers
    providerDefaults.contextLength = preset.contextLength
    providerDefaults.kvCacheQuantization = preset.kvCacheQuantization
    providerDefaults.flashAttention = preset.flashAttention
    note.value = `已应用预设「${preset.name}」，点「保存提供商级默认」后生效`
  }

  async function removePreset(preset: InferencePreset): Promise<void> {
    // 删除不可撤销（名字能重建，调好的数值不能），与旧页一致走二次确认。
    if (
      !(await confirmAction({
        title: '删除推理预设',
        message: `删除预设「${preset.name}」？此操作无法撤销。`,
        confirmLabel: '删除',
        danger: true
      }))
    )
      return
    presets.value = presets.value.filter((entry) => entry !== preset)
    persistInferencePresets(presets.value)
  }

  async function saveProviderLevel(): Promise<void> {
    busy.value = 'provider'
    note.value = ''
    error.value = ''
    try {
      await requestJson('advanced.set', {
        localInference: {
          providerId: providerId.value,
          gpuLayers: Math.max(0, Math.floor(providerDefaults.gpuLayers) || 0),
          contextLength: Math.max(512, Math.floor(providerDefaults.contextLength) || 8192),
          kvCacheQuantization: providerDefaults.kvCacheQuantization,
          flashAttention: providerDefaults.flashAttention
        }
      })
      note.value = '提供商级默认已保存：只对没有模型级设置的模型生效'
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      busy.value = ''
    }
  }

  async function preload(): Promise<void> {
    if (!selected.value) return
    busy.value = 'preload'
    note.value = ''
    error.value = ''
    try {
      await requestJson('model.preload', { model: selected.value }, 300_000)
      note.value = '预热完成：权重已装入驻留槽，下一条消息无需等加载'
      await loadDetail()
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      busy.value = ''
    }
  }

  async function unload(): Promise<void> {
    busy.value = 'unload'
    note.value = ''
    error.value = ''
    try {
      await requestJson('model.unload')
      note.value = '已卸载全部常驻权重（活跃推理结束后释放）'
      await loadDetail()
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      busy.value = ''
    }
  }

  async function runBenchmark(): Promise<void> {
    if (!selected.value) return
    busy.value = 'bench'
    note.value = ''
    error.value = ''
    benchResult.value = null
    benchModel.value = selected.value
    try {
      const result = await requestJson<{ aggregate?: BenchAggregate }>(
        'model.benchmark',
        {
          model: selected.value,
          runs: bench.runs,
          maxTokens: bench.maxTokens
        },
        600_000
      )
      benchResult.value = result.aggregate ?? null
      note.value = `基准完成（${bench.runs} 轮，稳态样本 ${result.aggregate?.steadyRuns ?? 0} 轮）`
      await loadDetail()
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      busy.value = ''
    }
  }

  let unsubscribe: (() => void) | null = null

  onMounted(() => {
    void loadGovernance()
    void loadModels()
    unsubscribe = window.haoyue.daemon.onEvent((message) => {
      // 预热/加载结束后刷新驻留状态；进度事件本身由 App 的 preload 条负责展示。
      if (message.event === 'model.load.progress') void loadDetail()
    })
  })

  onBeforeUnmount(() => {
    unsubscribe?.()
    unsubscribe = null
  })

  watch(
    () => isConnected(),
    (connected) => {
      if (!connected) return
      void loadGovernance()
      void loadModels()
    }
  )
  watch(selected, () => {
    void loadDetail()
  })

  return {
    models,
    selected,
    detail,
    loading,
    busy,
    note,
    error,
    governance,
    budgets,
    providerDefaults,
    providerLevelAvailable,
    providerLevelOpen,
    providerId,
    kvOptions,
    bench,
    benchResult,
    benchModel,
    modelOptions,
    overriddenByModel,
    effective,
    presets,
    presetName,
    formatBytes,
    relativeTime,
    loadModels,
    loadDetail,
    saveGovernance,
    saveTurnBudgets,
    saveCompactionRatio,
    savePreset,
    applyPreset,
    removePreset,
    saveProviderLevel,
    preload,
    unload,
    runBenchmark
  }
}
