/**
 * 「推理加速」页的参数预设：把一组提供商级默认命名保存，一键回填。
 *
 * 只落在 localStorage（与旧页一致）：预设是个人习惯，不需要跨端同步；
 * 隐私模式下写入失败就只在本次运行有效。
 */
export interface InferencePreset {
  name: string
  gpuLayers: number
  contextLength: number
  kvCacheQuantization: string
  flashAttention: boolean
}

export const PRESETS_KEY = 'haoyue.inference-presets'

export interface PresetDefaults {
  gpuLayers: number
  contextLength: number
  kvCacheQuantization: string
  flashAttention: boolean
}

/** 读取时逐条过滤：手改过的 localStorage 不能把整页打崩。 */
export function readInferencePresets(storage: Storage = localStorage): InferencePreset[] {
  try {
    const raw = JSON.parse(storage.getItem(PRESETS_KEY) ?? '[]') as InferencePreset[]
    return Array.isArray(raw) ? raw.filter((preset) => preset && typeof preset.name === 'string') : []
  } catch {
    return []
  }
}

export function persistInferencePresets(
  presets: InferencePreset[],
  storage: Storage = localStorage
): void {
  try {
    storage.setItem(PRESETS_KEY, JSON.stringify(presets))
  } catch { /* 隐私模式：仅本次运行有效 */ }
}

/** 预设名留空时按序号补一个，避免出现空名字的芯片。 */
export function nextPresetName(raw: string, existing: InferencePreset[]): string {
  return raw.trim() || `预设 ${existing.length + 1}`
}

export function presetFromDefaults(name: string, defaults: PresetDefaults): InferencePreset {
  return {
    name,
    gpuLayers: defaults.gpuLayers,
    contextLength: defaults.contextLength,
    kvCacheQuantization: defaults.kvCacheQuantization,
    flashAttention: defaults.flashAttention
  }
}
