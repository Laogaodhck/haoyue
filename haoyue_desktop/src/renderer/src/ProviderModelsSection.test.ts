// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import ProviderModelsSection from './components/ProviderModelsSection.vue'
import type { ModelDetailConfig } from './components/ModelConfigModal.vue'
import type { ScannedLocalModel } from './use-provider-editor'

function model(overrides: Partial<ModelDetailConfig> = {}): ModelDetailConfig {
  return { id: 'gpt-5', contextWindow: 200000, maxOutput: 8000, vision: false, ...overrides }
}

function scanned(overrides: Partial<ScannedLocalModel> = {}): ScannedLocalModel {
  return {
    id: 'qwen2.5-7b-q4.gguf',
    path: 'E:/models/qwen2.5-7b-q4.gguf',
    sizeBytes: 4 * 1024 ** 3,
    displayName: 'Qwen2.5 7B Q4',
    contextWindow: 32768,
    maxOutput: 4096,
    ...overrides
  }
}

function mountSection(overrides: Record<string, unknown> = {}) {
  return mount(ProviderModelsSection, {
    props: {
      kind: 'openai',
      models: [model()],
      scanned: [],
      newInput: '',
      inputPlaceholder: '输入模型 ID',
      formatSize: (bytes: number) => `${Math.round(bytes / 1024 ** 3)} GB`,
      ...overrides
    }
  })
}

describe('ProviderModelsSection', () => {
  it('列出模型与数量，空列表给出新增提示', () => {
    const wrapper = mountSection()
    expect(wrapper.text()).toContain('1 个模型')
    expect(wrapper.text()).toContain('gpt-5')

    const empty = mountSection({ models: [] })
    expect(empty.text()).toContain('暂未添加模型')
  })

  it('输入与添加按钮都抛给父级，输入为空时按钮禁用', async () => {
    const wrapper = mountSection()
    await wrapper.find('.model-add-input').setValue('gpt-5.1')
    expect(wrapper.emitted('update:newInput')?.[0]).toEqual(['gpt-5.1'])
    expect(wrapper.find('.add-model-btn').attributes('disabled')).toBeDefined()

    await wrapper.setProps({ newInput: 'gpt-5.1' })
    await wrapper.find('.add-model-btn').trigger('click')
    expect(wrapper.emitted('add')).toHaveLength(1)
  })

  it('模型行的配置 / 删除分别带模型与下标，本地提供商多出加载配置', async () => {
    const wrapper = mountSection()
    const buttons = wrapper.findAll('.model-row-actions button')
    await buttons[0]!.trigger('click')
    await buttons[1]!.trigger('click')
    expect(wrapper.emitted('configure')?.[0]?.[0]).toMatchObject({ id: 'gpt-5' })
    expect(wrapper.emitted('remove')?.[0]).toEqual([0])

    const local = mountSection({ kind: 'local', models: [model({ id: 'x.gguf' })] })
    const titles = local.findAll('.model-row-actions button').map((button) => button.attributes('title'))
    expect(titles.some((title) => title?.includes('模型加载配置'))).toBe(true)
  })

  it('本地扫描结果标记已注册并支持一次注册全部', async () => {
    const wrapper = mountSection({
      kind: 'local',
      models: [model({ id: 'qwen2.5-7b-q4.gguf' })],
      scanned: [scanned(), scanned({ id: 'llama3-8b-q4.gguf', displayName: 'Llama3 8B' })]
    })
    const rows = wrapper.findAll('.local-scan-block .model-table-row')
    expect(rows).toHaveLength(2)
    expect(rows[0]!.text()).toContain('已注册')
    expect(rows[0]!.text()).toContain('4 GB')

    await rows[1]!.find('button').trigger('click')
    expect(wrapper.emitted('register')?.[0]?.[0]).toMatchObject({ id: 'llama3-8b-q4.gguf' })

    await wrapper.find('.local-scan-header button').trigger('click')
    expect(wrapper.emitted('registerAll')).toHaveLength(1)
  })
})

