import { describe, expect, it } from 'vitest'
import {
  detectEnvironment,
  detectLocalRuntimes,
  parseLmStudioModels,
  parseOllamaModels,
  recommendLocalModels
} from './onboarding-detect.js'

function fakeFetch(routes: Record<string, unknown> | (() => never)): typeof fetch {
  return (async (input: string | URL | Request) => {
    if (typeof routes === 'function') throw new Error('offline')
    const url = String(input)
    const match = Object.keys(routes).find((key) => url.startsWith(key))
    if (!match) throw new Error(`unexpected url ${url}`)
    return {
      ok: true,
      json: async () => routes[match]
    } as Response
  }) as typeof fetch
}

describe('onboarding-detect', () => {
  it('解析 Ollama / LM Studio 模型列表并容错', () => {
    expect(parseOllamaModels({ models: [{ name: 'qwen2.5:7b' }, { model: 'llama3' }, {}] })).toEqual([
      'qwen2.5:7b',
      'llama3'
    ])
    expect(parseOllamaModels({})).toEqual([])
    expect(parseLmStudioModels({ data: [{ id: 'qwen-7b' }, { id: 3 }] })).toEqual(['qwen-7b'])
    expect(parseLmStudioModels(null)).toEqual([])
  })

  it('按内存给出可跑的本地模型档位', () => {
    expect(recommendLocalModels(4)).toHaveLength(1)
    expect(recommendLocalModels(16).map((entry) => entry.label)).toEqual(['7B–8B（Q4）', '14B（Q4）'])
    expect(recommendLocalModels(64).map((entry) => entry.label)).toEqual(['14B（Q4）', '32B（Q4）'])
    expect(recommendLocalModels(1)[0]?.minMemoryGB).toBe(4)
  })

  it('探测 Ollama 与 LM Studio 的可用状态', async () => {
    const runtimes = await detectLocalRuntimes(
      fakeFetch({
        'http://127.0.0.1:11434/api/tags': { models: [{ name: 'qwen2.5:7b' }] },
        'http://127.0.0.1:1234/v1/models': { data: [{ id: 'lm-7b' }] }
      })
    )
    expect(runtimes[0]).toMatchObject({ id: 'ollama', available: true, models: ['qwen2.5:7b'] })
    expect(runtimes[1]).toMatchObject({ id: 'lmstudio', available: true, models: ['lm-7b'] })
  })

  it('两个服务都不可达时不抛错', async () => {
    const runtimes = await detectLocalRuntimes(
      fakeFetch(() => {
        throw new Error('connect ECONNREFUSED')
      })
    )
    expect(runtimes.every((runtime) => !runtime.available)).toBe(true)
  })

  it('detectEnvironment 汇总内存 / GPU / 本地服务', async () => {
    const env = await detectEnvironment({
      fetchImpl: fakeFetch({ 'http://127.0.0.1:11434/api/tags': { models: [] } }),
      gpuNames: ['RTX 3070 Ti'],
      platform: 'win32',
      cpuCount: 16,
      totalMemoryBytes: 32 * 1024 ** 3,
      freeMemoryBytes: 12 * 1024 ** 3,
      diskFreeBytes: 200 * 1024 ** 3
    })
    expect(env.totalMemoryGB).toBe(32)
    expect(env.freeMemoryGB).toBe(12)
    expect(env.diskFreeGB).toBe(200)
    expect(env.gpus).toEqual(['RTX 3070 Ti'])
    expect(env.cpuCount).toBe(16)
    expect(env.recommendations.map((entry) => entry.label)).toEqual(['14B（Q4）', '32B（Q4）'])
    expect(env.localRuntimes[0]?.available).toBe(true)
    expect(env.localRuntimes[1]?.available).toBe(false)
  })
})
