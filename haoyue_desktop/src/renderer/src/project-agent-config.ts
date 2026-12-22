/**
 * 项目属性 → 智能体页的表单模型与配置转换。
 *
 * 工作区级 `<workspace>/.haoyue/config.json` 覆盖项：留空 = 继承全局。
 * 表单 → 快照统一把缺失写成 null，便于与读回的配置做 diff、只提交变更叶子。
 */

export interface SelectOption {
  value: string
  label: string
  description: string
}

export interface ModelOption extends SelectOption {
  value: string
}

export type AutoVerifyChoice = 'inherit' | 'on' | 'off'

export interface AgentConfigForm {
  provider: string
  model: string
  temperature: string
  mode: string
  language: string
  personality: string
  autoVerify: AutoVerifyChoice
  verifyCommand: string
  verifyCommands: string
  systemPrompt: string
}

export const MODE_OPTIONS: SelectOption[] = [
  { value: '', label: '继承全局', description: '跟随设置的 Agent 模式' },
  { value: 'edit', label: '编辑', description: '可读取并修改文件' },
  { value: 'plan', label: '计划', description: '先分析并制定计划' },
  { value: 'readonly', label: '只读', description: '仅分析，不修改文件' },
  { value: 'auto', label: '自动', description: '根据任务自动选择' }
]

export const LANGUAGE_OPTIONS: SelectOption[] = [
  { value: '', label: '继承全局', description: '跟随设置的回复语言' },
  { value: 'auto', label: '自动', description: '按输入语言判断' },
  { value: 'zh', label: '中文', description: '始终简体中文' },
  { value: 'en', label: 'English', description: '始终英文' }
]

export const PERSONALITY_OPTIONS: SelectOption[] = [
  { value: '', label: '继承全局', description: '跟随设置的智能体人格' },
  { value: 'pragmatic', label: '务实', description: '直接给结论与执行' },
  { value: 'friendly', label: '亲和', description: '多解释与铺垫' }
]

export const AUTO_VERIFY_OPTIONS: SelectOption[] = [
  { value: 'inherit', label: '继承全局', description: '跟随设置的自动验证开关' },
  { value: 'on', label: '开启', description: '本项目改文件后自动验证' },
  { value: 'off', label: '关闭', description: '本项目不自动验证' }
]

/** 模型下拉的第一项永远是「继承全局」（value 为空串）。 */
export const INHERIT_MODEL_OPTION: ModelOption = {
  value: '',
  label: '继承全局',
  description: '使用全局活动模型'
}

export function blankAgentForm(): AgentConfigForm {
  return {
    provider: '',
    model: '',
    temperature: '',
    mode: '',
    language: '',
    personality: '',
    autoVerify: 'inherit',
    verifyCommand: '',
    verifyCommands: '',
    systemPrompt: ''
  }
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value : ''
}

/** 表单 → 规范化快照（缺失一律 null，便于与读回的配置做 diff）。 */
export function snapshotAgentForm(form: AgentConfigForm): Record<string, unknown> {
  const blank = (value: string): string | null => (value.trim() === '' ? null : value.trim())
  const steps = form.verifyCommands
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
  const temperature = form.temperature.trim() === '' ? null : Number(form.temperature)
  return {
    provider: blank(form.provider),
    model: blank(form.model),
    temperature: temperature !== null && Number.isFinite(temperature) ? temperature : null,
    mode: blank(form.mode),
    language: blank(form.language),
    personality: blank(form.personality),
    autoVerify: form.autoVerify === 'inherit' ? null : form.autoVerify === 'on',
    verifyCommand: blank(form.verifyCommand),
    verifyCommands: steps.length > 0 ? steps : null,
    systemPrompt: blank(form.systemPrompt)
  }
}

/** 读回的配置 → 表单（缺失项回落到「继承全局」）。 */
export function applyAgentConfig(form: AgentConfigForm, config: Record<string, unknown>): void {
  form.provider = text(config.provider)
  form.model = text(config.model)
  form.temperature = typeof config.temperature === 'number' ? String(config.temperature) : ''
  form.mode = text(config.mode)
  form.language = text(config.language)
  form.personality = text(config.personality)
  form.autoVerify = config.autoVerify === true ? 'on' : config.autoVerify === false ? 'off' : 'inherit'
  form.verifyCommand = text(config.verifyCommand)
  form.verifyCommands = Array.isArray(config.verifyCommands)
    ? (config.verifyCommands as unknown[])
        .map((step) => text(step))
        .filter(Boolean)
        .join('\n')
    : ''
  form.systemPrompt = text(config.systemPrompt)
}

export interface CatalogModel {
  ref: string
  provider: string
  contextWindow: number
}

/** 目录 → 下拉项；上下文窗口按本地化千分位展示。 */
export function modelOptionsFromCatalog(catalog: CatalogModel[]): ModelOption[] {
  return [
    INHERIT_MODEL_OPTION,
    ...catalog.map((model) => ({
      value: model.ref,
      label: model.ref,
      description: `${model.contextWindow.toLocaleString()} 上下文 · ${model.provider}`
    }))
  ]
}
