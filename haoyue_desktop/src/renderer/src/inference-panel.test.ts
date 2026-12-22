// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SettingsInferencePanel from './components/SettingsInferencePanel.vue'
import { requestJson } from './daemon-json'

const detail = {
  provider: 'local',
  id: 'qwen3',
  contextWindow: 32768,
  load: {
    autoOptimize: false,
    gpuOffload: 28,
    contextLength: 4096,
    flashAttention: true,
    kCacheQuantType: 'q8_0',
    threads: 8
  },
  providerDefaults: { gpuLayers: 20, threads: 4, flashAttention: false, kvCacheQuantization: 'none' },
  residentInMemory: true,
  residentCount: 1,
  maxResidentModels: 2,
  estimatedLoadMs: 4200,
  slots: [
    {
      path: 'C:/models/qwen3-4b.gguf',
      weightBytes: 4 * 1024 ** 3,
      lastUsedUtc: new Date().toISOString(),
      report: { effectiveGpuLayers: '28/32' }
    }
  ]
}

const payloads: Record<string, unknown> = {
  'model.catalog': [
    { ref: 'local/qwen3', provider: 'local', id: 'qwen3', alias: 'Qwen3', contextWindow: 32768, providerEnabled: true },
    { ref: 'local/disabled', provider: 'local', id: 'disabled', contextWindow: 8192, providerEnabled: false },
    { ref: 'cloud/gpt', provider: 'cloud', id: 'gpt', contextWindow: 128000, providerEnabled: true }
  ],
  'provider.list': [
    { id: 'local', kind: 'local' },
    { id: 'cloud', kind: 'remote' }
  ],
  'model.config.get': detail,
  'agent.config.get': {
    localModelPreload: false,
    localModelMaxResident: 4,
    localModelConcurrency: 2,
    localModelIdleUnloadMinutes: 30,
    turnTokenBudget: 200000,
    turnCostBudget: 1.5,
    turnWallClockSeconds: 600,
    compactionTailRatio: 0.6
  },
  'advanced.get': {
    localInference: {
      providerId: 'local',
      gpuLayers: 20,
      contextLength: 8192,
      kvCacheQuantization: 'none',
      flashAttention: false
    }
  },
  'agent.config.set': {},
  'advanced.set': {}
}

vi.mock('./daemon-json', () => ({
  requestJson: vi.fn(async (method: string) => payloads[method] ?? {})
}))

vi.mock('./confirmation', () => ({
  confirmAction: vi.fn(async () => true)
}))

function installHaoyue() {
  ;(window as unknown as { haoyue: unknown }).haoyue = {
    daemon: { onEvent: vi.fn(() => () => undefined) }
  }
}

async function mountPanel() {
  const wrapper = mount(SettingsInferencePanel, {
    props: { connected: true },
    global: { stubs: { SelectMenu: true } }
  })
  await flushPromises()
  await flushPromises()
  return wrapper
}

/** 按 FieldLabel 的中文标签定位输入框，避免依赖 DOM 顺序。 */
function fieldInput(wrapper: Awaited<ReturnType<typeof mountPanel>>, label: string) {
  const row = wrapper.findAll('label').find((node) => node.text().includes(label))
  if (!row) throw new Error(`field not found: ${label}`)
  const input = row.find('input')
  if (!input.exists()) throw new Error(`input not found: ${label}`)
  return input
}

beforeEach(() => {
  vi.mocked(requestJson).mockClear()
  localStorage.clear()
  installHaoyue()
})

describe('inference panel (推理加速)', () => {
  it('only reads details for local models of local providers', async () => {
    await mountPanel()
    expect(requestJson).toHaveBeenCalledWith('model.config.get', { provider: 'local', id: 'qwen3' })
    // 禁用模型与云端模型都不进入本地看板。
    expect(
      vi
        .mocked(requestJson)
        .mock.calls.some(
          ([method, params]) => method === 'model.config.get' && (params as { id: string }).id !== 'qwen3'
        )
    ).toBe(false)
  })

  it('shows effective params with their source layer and measured value', async () => {
    const wrapper = await mountPanel()
    const rows = wrapper.findAll('.inference-param').map((node) => node.text())
    expect(rows.find((text) => text.includes('GPU 层卸载'))).toContain('模型级')
    expect(rows.find((text) => text.includes('GPU 层卸载'))).toContain('实测 28/32')
    expect(rows.find((text) => text.includes('上下文长度'))).toContain('4,096')
    expect(rows.find((text) => text.includes('Flash Attention'))).toContain('开启')
  })

  it('warns that provider defaults are shadowed by model-level settings', async () => {
    const wrapper = await mountPanel()
    const warning = wrapper.find('.inference-warning')
    expect(warning.exists()).toBe(true)
    expect(warning.text()).toContain('GPU 层卸载')
    expect(warning.text()).toContain('不生效')
  })

  it('saves residency governance through agent.config.set', async () => {
    const wrapper = await mountPanel()
    await fieldInput(wrapper, '同时驻留上限').setValue('3')
    await wrapper
      .findAll('button')
      .find((node) => node.text().includes('保存驻留策略'))!
      .trigger('click')
    await flushPromises()

    expect(requestJson).toHaveBeenCalledWith('agent.config.set', {
      localModelPreload: false,
      localModelMaxResident: 3,
      localModelConcurrency: 2,
      localModelIdleUnloadMinutes: 30
    })
  })

  it('clamps turn budgets before saving', async () => {
    const wrapper = await mountPanel()
    await fieldInput(wrapper, '单回合 token 上限').setValue('-5')
    await fieldInput(wrapper, '单回合费用上限').setValue('1.23456')
    await wrapper
      .findAll('button')
      .find((node) => node.text().includes('保存回合预算'))!
      .trigger('click')
    await flushPromises()

    expect(requestJson).toHaveBeenCalledWith('agent.config.set', {
      turnTokenBudget: 0,
      turnCostBudget: 1.2346,
      turnWallClockSeconds: 600
    })
  })

  it('persists provider presets to localStorage and rejects duplicates', async () => {
    const wrapper = await mountPanel()
    await wrapper.find('.inference-disclosure').trigger('click')
    const nameInput = wrapper.find('.inference-preset-save input')
    await nameInput.setValue('GPU 全量')
    await wrapper.find('.inference-preset-save button').trigger('click')

    const stored = JSON.parse(localStorage.getItem('haoyue.inference-presets') ?? '[]')
    expect(stored).toHaveLength(1)
    expect(stored[0]).toMatchObject({ name: 'GPU 全量', gpuLayers: 20, contextLength: 8192 })

    await nameInput.setValue('GPU 全量')
    await wrapper.find('.inference-preset-save button').trigger('click')
    await flushPromises()
    expect(wrapper.find('.inference-note.is-error').text()).toContain('已存在')
    expect(JSON.parse(localStorage.getItem('haoyue.inference-presets') ?? '[]')).toHaveLength(1)
  })

  it('removes a preset only after confirmation', async () => {
    localStorage.setItem(
      'haoyue.inference-presets',
      JSON.stringify([
        { name: '旧预设', gpuLayers: 10, contextLength: 4096, kvCacheQuantization: 'q8_0', flashAttention: true }
      ])
    )
    const wrapper = await mountPanel()
    await wrapper.find('.inference-disclosure').trigger('click')
    await wrapper.find('.preset-remove').trigger('click')
    await flushPromises()

    const { confirmAction } = await import('./confirmation')
    expect(confirmAction).toHaveBeenCalled()
    expect(JSON.parse(localStorage.getItem('haoyue.inference-presets') ?? '[]')).toHaveLength(0)
  })
})
