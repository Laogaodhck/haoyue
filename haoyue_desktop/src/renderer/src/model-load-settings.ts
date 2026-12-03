/// 模型加载配置的表单模型：与后端 LocalModelSettings 一一对应。
/// null 字段 = 「自动」：沿用提供商级配置或内置默认；表单里用 '' 表示自动。

export interface LocalModelLoadSettings {
  autoOptimize?: boolean
  contextLength?: number | null
  gpuOffload?: number | null
  threads?: number | null
  evaluationBatchSize?: number | null
  physicalBatchSize?: number | null
  maxConcurrentPredictions?: number | null
  flashAttention?: boolean | null
  temperature?: number | null
  limitResponseLength?: boolean
  contextOverflow?: string
  stopStrings?: string[] | null
  enableThinking?: boolean | null
  reasoningBudget?: number | null
  reasoningBudgetMessage?: string | null
  offloadKvCacheToGpu?: boolean
  unifiedKvCache?: boolean | null
  contextCheckpoints?: number | null
  kCacheQuantType?: string | null
  vCacheQuantType?: string | null
  keepModelInMemory?: boolean
  tryMmap?: boolean | null
  speculativeDecoding?: string | null
  topK?: number | null
  topP?: number | null
  minP?: number | null
  repeatPenalty?: number | null
  presencePenalty?: number | null
  chatTemplate?: string | null
  ropeFrequencyBase?: number | null
  ropeFrequencyScale?: number | null
  seed?: number | null
  llamaCppOverrideEnabled?: boolean
  llamaCppOverride?: string | null
}

/** 表单模型：数字字段一律用字符串承载（'' = 自动），布尔字段直接是开关。 */
export interface LoadForm {
  autoOptimize: boolean
  contextLength: string
  gpuOffload: string
  threads: string
  evaluationBatchSize: string
  physicalBatchSize: string
  maxConcurrentPredictions: string
  flashAttention: boolean
  temperature: string
  limitResponseLength: boolean
  contextOverflow: string
  stopStringInput: string
  stopStrings: string[]
  enableThinking: boolean
  reasoningBudgetEnabled: boolean
  reasoningBudget: string
  reasoningBudgetMessage: string
  offloadKvCacheToGpu: boolean
  unifiedKvCache: boolean
  contextCheckpoints: string
  kCacheQuantEnabled: boolean
  kCacheQuantType: string
  vCacheQuantEnabled: boolean
  vCacheQuantType: string
  keepModelInMemory: boolean
  tryMmap: boolean
  speculativeDecoding: string
  draftModelPath: string
  topK: string
  topPEnabled: boolean
  topP: string
  minPEnabled: boolean
  minP: string
  repeatPenaltyEnabled: boolean
  repeatPenalty: string
  presencePenaltyEnabled: boolean
  presencePenalty: string
  chatTemplate: string
  ropeBaseEnabled: boolean
  ropeFrequencyBase: string
  ropeScaleEnabled: boolean
  ropeFrequencyScale: string
  seedEnabled: boolean
  seed: string
  llamaCppOverrideEnabled: boolean
  llamaCppOverride: string
}

/** 一份完整默认表单（与旧组件里的初值一致）。 */
export function createLoadForm(): LoadForm {
  return {
    autoOptimize: true,
    contextLength: '',
    gpuOffload: '',
    threads: '',
    evaluationBatchSize: '2048',
    physicalBatchSize: '512',
    maxConcurrentPredictions: '',
    flashAttention: true,
    temperature: '0.6',
    limitResponseLength: false,
    contextOverflow: 'truncateMiddle',
    stopStringInput: '',
    stopStrings: [],
    enableThinking: false,
    reasoningBudgetEnabled: false,
    reasoningBudget: '8192',
    reasoningBudgetMessage: '',
    offloadKvCacheToGpu: true,
    unifiedKvCache: true,
    contextCheckpoints: '32',
    kCacheQuantEnabled: false,
    kCacheQuantType: 'none',
    vCacheQuantEnabled: false,
    vCacheQuantType: 'none',
    keepModelInMemory: true,
    tryMmap: true,
    speculativeDecoding: 'off',
    draftModelPath: '',
    topK: '40',
    topPEnabled: true,
    topP: '0.95',
    minPEnabled: true,
    minP: '0.05',
    repeatPenaltyEnabled: true,
    repeatPenalty: '1.1',
    presencePenaltyEnabled: false,
    presencePenalty: '0',
    chatTemplate: '',
    ropeBaseEnabled: false,
    ropeFrequencyBase: '',
    ropeScaleEnabled: false,
    ropeFrequencyScale: '',
    seedEnabled: false,
    seed: '',
    llamaCppOverrideEnabled: false,
    llamaCppOverride: ''
  }
}

export function num(value: string): number | null {
  const parsed = Number(value)
  return value !== '' && Number.isFinite(parsed) ? parsed : null
}

/** 表单 → 传输对象（'' 还原为 null = 自动）。 */
export function toLoad(form: LoadForm): LocalModelLoadSettings {
  return {
    autoOptimize: form.autoOptimize,
    contextLength: form.autoOptimize ? null : num(form.contextLength),
    gpuOffload: form.autoOptimize ? null : num(form.gpuOffload),
    threads: form.autoOptimize ? null : num(form.threads),
    evaluationBatchSize: num(form.evaluationBatchSize),
    physicalBatchSize: num(form.physicalBatchSize),
    maxConcurrentPredictions: num(form.maxConcurrentPredictions),
    flashAttention: form.flashAttention,
    temperature: num(form.temperature),
    limitResponseLength: form.limitResponseLength,
    contextOverflow: form.contextOverflow,
    stopStrings: form.stopStrings.length > 0 ? [...form.stopStrings] : null,
    enableThinking: form.enableThinking,
    reasoningBudget: form.reasoningBudgetEnabled ? num(form.reasoningBudget) : null,
    reasoningBudgetMessage: form.reasoningBudgetMessage.trim() || null,
    offloadKvCacheToGpu: form.offloadKvCacheToGpu,
    unifiedKvCache: form.unifiedKvCache,
    contextCheckpoints: num(form.contextCheckpoints),
    kCacheQuantType: form.kCacheQuantEnabled ? form.kCacheQuantType : null,
    vCacheQuantType: form.vCacheQuantEnabled ? form.vCacheQuantType : null,
    keepModelInMemory: form.keepModelInMemory,
    tryMmap: form.tryMmap,
    speculativeDecoding: form.speculativeDecoding === 'custom' ? form.draftModelPath.trim() || null : null,
    topK: num(form.topK),
    topP: form.topPEnabled ? num(form.topP) : null,
    minP: form.minPEnabled ? num(form.minP) : null,
    repeatPenalty: form.repeatPenaltyEnabled ? num(form.repeatPenalty) : null,
    presencePenalty: form.presencePenaltyEnabled ? num(form.presencePenalty) : null,
    chatTemplate: form.chatTemplate.trim() || null,
    ropeFrequencyBase: form.ropeBaseEnabled ? num(form.ropeFrequencyBase) : null,
    ropeFrequencyScale: form.ropeScaleEnabled ? num(form.ropeFrequencyScale) : null,
    seed: form.seedEnabled ? num(form.seed) : null,
    llamaCppOverrideEnabled: form.llamaCppOverrideEnabled,
    llamaCppOverride: form.llamaCppOverrideEnabled ? form.llamaCppOverride.trim() || null : null
  }
}

/** 传输对象 → 表单（原地填充，供每次打开时重置）。 */
export function applyLoad(form: LoadForm, load: LocalModelLoadSettings | null | undefined): void {
  form.autoOptimize = load?.autoOptimize !== false
  form.contextLength = load?.contextLength?.toString() ?? ''
  form.gpuOffload = load?.gpuOffload?.toString() ?? ''
  form.threads = load?.threads?.toString() ?? ''
  form.evaluationBatchSize = load?.evaluationBatchSize?.toString() ?? '2048'
  form.physicalBatchSize = load?.physicalBatchSize?.toString() ?? '512'
  form.maxConcurrentPredictions = load?.maxConcurrentPredictions?.toString() ?? ''
  form.flashAttention = load?.flashAttention !== false
  form.temperature = load?.temperature?.toString() ?? '0.6'
  form.limitResponseLength = load?.limitResponseLength === true
  form.contextOverflow = load?.contextOverflow ?? 'truncateMiddle'
  form.stopStrings = [...(load?.stopStrings ?? [])]
  form.stopStringInput = ''
  form.enableThinking = load?.enableThinking === true
  form.reasoningBudgetEnabled = load?.reasoningBudget != null
  form.reasoningBudget = load?.reasoningBudget?.toString() ?? '8192'
  form.reasoningBudgetMessage = load?.reasoningBudgetMessage ?? ''
  form.offloadKvCacheToGpu = load?.offloadKvCacheToGpu !== false
  form.unifiedKvCache = load?.unifiedKvCache !== false
  form.contextCheckpoints = load?.contextCheckpoints?.toString() ?? '32'
  form.kCacheQuantEnabled = load?.kCacheQuantType != null
  form.kCacheQuantType = load?.kCacheQuantType ?? 'none'
  form.vCacheQuantEnabled = load?.vCacheQuantType != null
  form.vCacheQuantType = load?.vCacheQuantType ?? 'none'
  form.keepModelInMemory = load?.keepModelInMemory !== false
  form.tryMmap = load?.tryMmap !== false
  form.speculativeDecoding = load?.speculativeDecoding ? 'custom' : 'off'
  form.draftModelPath = load?.speculativeDecoding ?? ''
  form.topK = load?.topK?.toString() ?? '40'
  form.topPEnabled = load?.topP != null
  form.topP = load?.topP?.toString() ?? '0.95'
  form.minPEnabled = load?.minP != null
  form.minP = load?.minP?.toString() ?? '0.05'
  form.repeatPenaltyEnabled = load?.repeatPenalty != null
  form.repeatPenalty = load?.repeatPenalty?.toString() ?? '1.1'
  form.presencePenaltyEnabled = load?.presencePenalty != null
  form.presencePenalty = load?.presencePenalty?.toString() ?? '0'
  form.chatTemplate = load?.chatTemplate ?? ''
  form.ropeBaseEnabled = load?.ropeFrequencyBase != null
  form.ropeFrequencyBase = load?.ropeFrequencyBase?.toString() ?? ''
  form.ropeScaleEnabled = load?.ropeFrequencyScale != null
  form.ropeFrequencyScale = load?.ropeFrequencyScale?.toString() ?? ''
  form.seedEnabled = load?.seed != null
  form.seed = load?.seed?.toString() ?? ''
  form.llamaCppOverrideEnabled = load?.llamaCppOverrideEnabled === true
  form.llamaCppOverride = load?.llamaCppOverride ?? ''
}

/** 保存前校验：返回首个错误文案，空串表示可提交。 */
export function validateLoad(form: LoadForm): string {
  if (!form.autoOptimize) {
    const context = num(form.contextLength)
    if (context !== null && context < 512) return '上下文长度不能小于 512（留空 = 自动）'
    const gpu = num(form.gpuOffload)
    if (gpu !== null && gpu < 0) return 'GPU 卸载层数不能为负数（留空 = 自动）'
  }
  const nBatch = num(form.evaluationBatchSize)
  if (nBatch !== null && (nBatch < 16 || nBatch > 8192)) return '评估批大小取值范围 16 - 8192'
  const uBatch = num(form.physicalBatchSize)
  if (uBatch !== null && (uBatch < 16 || uBatch > 8192)) return '物理批大小取值范围 16 - 8192'
  const temperature = num(form.temperature)
  if (temperature !== null && (temperature < 0 || temperature > 2)) return '温度取值范围 0 - 2'
  return ''
}

export function addStopString(form: LoadForm): void {
  const value = form.stopStringInput.trim()
  if (!value || form.stopStrings.includes(value)) {
    form.stopStringInput = ''
    return
  }
  form.stopStrings.push(value)
  form.stopStringInput = ''
}

export function removeStopString(form: LoadForm, index: number): void {
  form.stopStrings.splice(index, 1)
}
