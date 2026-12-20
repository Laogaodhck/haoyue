import { execFile } from 'node:child_process'
import { statfs } from 'node:fs/promises'
import { totalmem, freemem, cpus, homedir } from 'node:os'
import type {
  DetectedLocalRuntime,
  EnvironmentDetection,
  LocalModelRecommendation
} from '../shared/ipc.js'

/** 新手引导环境探测：硬件概况 + 已在本机运行的 Ollama / LM Studio。 */

export const OLLAMA_ENDPOINT = 'http://127.0.0.1:11434'
export const LMSTUDIO_ENDPOINT = 'http://127.0.0.1:1234'

export function parseOllamaModels(body: unknown): string[] {
  const models = (body as { models?: unknown } | null)?.models
  if (!Array.isArray(models)) return []
  return models
    .map((entry) => {
      if (!entry || typeof entry !== 'object') return ''
      const record = entry as { name?: unknown; model?: unknown }
      return typeof record.name === 'string' ? record.name : typeof record.model === 'string' ? record.model : ''
    })
    .filter(Boolean)
    .slice(0, 12)
}

export function parseLmStudioModels(body: unknown): string[] {
  const data = (body as { data?: unknown } | null)?.data
  if (!Array.isArray(data)) return []
  return data
    .map((entry) => (entry && typeof entry === 'object' ? (entry as { id?: unknown }).id : ''))
    .filter((id): id is string => typeof id === 'string' && id.length > 0)
    .slice(0, 12)
}

/** 按本机内存给出可实际跑起来的本地模型档位（Q4 量化经验值）。 */
export function recommendLocalModels(totalMemoryGB: number): LocalModelRecommendation[] {
  const table: LocalModelRecommendation[] = [
    { minMemoryGB: 4, label: '1.5B–3B（Q4）', note: '极低配可用，短问答与简单工具调用' },
    { minMemoryGB: 8, label: '7B–8B（Q4）', note: '日常对话与轻量代码助手的甜点档' },
    { minMemoryGB: 16, label: '14B（Q4）', note: '质量明显提升，适合复杂写作与分析' },
    { minMemoryGB: 32, label: '32B（Q4）', note: '接近云端中小模型的本地体验，建议配合 GPU 加速' }
  ]
  const fitting = table.filter((entry) => entry.minMemoryGB <= totalMemoryGB)
  return fitting.length > 0 ? fitting.slice(-2) : [table[0]!]
}

interface ProbeResult {
  available: boolean
  models: string[]
}

async function probeEndpoint(
  url: string,
  parser: (body: unknown) => string[],
  fetchImpl: typeof fetch,
  timeoutMs: number
): Promise<ProbeResult> {
  try {
    const response = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) })
    if (!response.ok) return { available: false, models: [] }
    const body = (await response.json()) as unknown
    return { available: true, models: parser(body) }
  } catch {
    return { available: false, models: [] }
  }
}

export async function detectLocalRuntimes(
  fetchImpl: typeof fetch = fetch,
  timeoutMs = 800
): Promise<DetectedLocalRuntime[]> {
  const [ollama, lmstudio] = await Promise.all([
    probeEndpoint(`${OLLAMA_ENDPOINT}/api/tags`, parseOllamaModels, fetchImpl, timeoutMs),
    probeEndpoint(`${LMSTUDIO_ENDPOINT}/v1/models`, parseLmStudioModels, fetchImpl, timeoutMs)
  ])
  return [
    { id: 'ollama', label: 'Ollama', endpoint: OLLAMA_ENDPOINT, ...ollama },
    { id: 'lmstudio', label: 'LM Studio', endpoint: LMSTUDIO_ENDPOINT, ...lmstudio }
  ]
}

/** Windows 下读取显卡名称（失败或超时返回空数组，绝不阻塞引导）。 */
let gpuNamesCache: Promise<string[]> | null = null

export function detectGpuNames(platform: string = process.platform): Promise<string[]> {
  if (platform !== 'win32') return Promise.resolve([])
  if (!gpuNamesCache) gpuNamesCache = detectGpuNamesUncached()
  return gpuNamesCache
}

/** 测试/环境变化时清空显卡探测缓存。 */
export function resetGpuNamesCache(): void {
  gpuNamesCache = null
}

async function detectDiskFreeBytes(target: string = homedir()): Promise<number | undefined> {
  try {
    const info = await statfs(target)
    return Number(info.bavail) * Number(info.bsize)
  } catch {
    return undefined
  }
}

function detectGpuNamesUncached(): Promise<string[]> {
  return new Promise((resolve) => {
    try {
      const child = execFile(
        'powershell.exe',
        ['-NoProfile', '-NonInteractive', '-Command', '(Get-CimInstance Win32_VideoController).Name'],
        { timeout: 3_000, windowsHide: true },
        (error, stdout) => {
          if (error) {
            resolve([])
            return
          }
          resolve(
            stdout
              .split(/\r?\n/)
              .map((line) => line.trim())
              .filter(Boolean)
              .slice(0, 4)
          )
        }
      )
      child.on('error', () => resolve([]))
    } catch {
      resolve([])
    }
  })
}

export interface DetectEnvironmentOptions {
  fetchImpl?: typeof fetch
  gpuNames?: string[]
  platform?: string
  cpuCount?: number
  totalMemoryBytes?: number
  freeMemoryBytes?: number
  diskFreeBytes?: number
  timeoutMs?: number
}

export async function detectEnvironment(options: DetectEnvironmentOptions = {}): Promise<EnvironmentDetection> {
  const platform = options.platform ?? process.platform
  const [localRuntimes, gpus, diskFreeBytes] = await Promise.all([
    detectLocalRuntimes(options.fetchImpl ?? fetch, options.timeoutMs ?? 800),
    options.gpuNames ? Promise.resolve(options.gpuNames) : detectGpuNames(platform),
    options.diskFreeBytes !== undefined ? Promise.resolve(options.diskFreeBytes) : detectDiskFreeBytes()
  ])
  const totalMemoryGB = roundGb(options.totalMemoryBytes ?? totalmem())
  const freeMemoryGB = roundGb(options.freeMemoryBytes ?? freemem())
  return {
    platform,
    cpuCount: options.cpuCount ?? cpus().length,
    totalMemoryGB,
    freeMemoryGB,
    diskFreeGB: diskFreeBytes === undefined ? undefined : roundGb(diskFreeBytes),
    gpus,
    localRuntimes,
    recommendations: recommendLocalModels(totalMemoryGB)
  }
}

function roundGb(bytes: number): number {
  return Math.round((bytes / 1024 ** 3) * 10) / 10
}