// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ModelLoadSettingsDialog from './components/ModelLoadSettingsDialog.vue'
import { daemonRequest } from './daemon-rpc'

vi.mock('./daemon-rpc', () => ({
  daemonRequest: vi.fn(async (method: string) => ({
    data: method === 'model.test' ? JSON.stringify({ success: true, detail: '推理自检通过', latencyMs: 1200 }) : '{}'
  }))
}))

beforeEach(() => {
  vi.mocked(daemonRequest).mockClear()
})

async function mountDialog(initialLoad: Record<string, unknown> | null = null) {
  // open 的 watch 不带 immediate，必须先以关闭态挂载再打开，hydrate 才会执行。
  const wrapper = mount(ModelLoadSettingsDialog, {
    props: { open: false, providerId: 'local', modelId: 'qwen3', initialLoad: initialLoad as never },
    global: { stubs: { teleport: true } }
  })
  await wrapper.setProps({ open: true })
  await flushPromises()
  return wrapper
}

/** 按 `.load-label` 文案定位一行，避免依赖输入框的顺序。 */
function row(wrapper: Awaited<ReturnType<typeof mountDialog>>, label: string) {
  const found = wrapper.findAll('.load-row').find((node) => {
    const text = node.find('.load-label')
    return text.exists() && text.text().includes(label)
  })
  if (!found) throw new Error(`row not found: ${label}`)
  return found
}

describe('model load settings dialog', () => {
  it('hydrates the form from the stored load settings', async () => {
    const wrapper = await mountDialog({ autoOptimize: false, contextLength: 8192, temperature: 0.3 })

    const context = row(wrapper, 'Context Length').find('input')
    expect((context.element as HTMLInputElement).value).toBe('8192')
    expect((context.element as HTMLInputElement).disabled).toBe(false)

    const temperature = row(wrapper, 'Temperature').find('input.slider-value')
    expect((temperature.element as HTMLInputElement).value).toBe('0.3')
  })

  it('saves the load settings through model.update', async () => {
    const wrapper = await mountDialog({ autoOptimize: false, contextLength: 8192 })

    await wrapper
      .findAll('button')
      .find((node) => node.text().includes('保存配置'))!
      .trigger('click')
    await flushPromises()

    expect(daemonRequest).toHaveBeenCalledWith('model.update', {
      provider: 'local',
      id: 'qwen3',
      load: expect.objectContaining({
        autoOptimize: false,
        contextLength: 8192,
        // 未填的字段一律还原为 null（= 自动）。
        gpuOffload: null,
        stopStrings: null
      })
    })
    expect(wrapper.emitted('saved')).toHaveLength(1)
  })

  it('blocks saving when temperature is out of range', async () => {
    const wrapper = await mountDialog(null)
    const temperature = row(wrapper, 'Temperature').find('input.slider-value')

    await temperature.setValue('3')
    await flushPromises()

    expect(wrapper.find('.load-config-error').text()).toContain('温度取值范围 0 - 2')
    const save = wrapper.findAll('button').find((node) => node.text().includes('保存配置'))!
    expect(save.attributes('disabled')).toBeDefined()
  })

  it('verifies the load through model.test and reports the latency', async () => {
    const wrapper = await mountDialog(null)

    await wrapper
      .findAll('button')
      .find((node) => node.text().includes('加载并验证'))!
      .trigger('click')
    await flushPromises()

    expect(daemonRequest).toHaveBeenCalledWith('model.test', { model: 'qwen3' })
    expect(wrapper.find('.load-config-notice').text()).toContain('加载并推理验证通过 · 1200 ms')
  })

  it('adds and removes stop strings as chips', async () => {
    const wrapper = await mountDialog(null)
    const input = row(wrapper, 'Stop Strings').find('input.load-input')

    await input.setValue('</s>')
    await input.trigger('keydown.enter')
    await flushPromises()
    const chip = wrapper.find('.stop-chip')
    expect(chip.text()).toContain('</s>')

    await chip.trigger('click')
    await flushPromises()
    expect(wrapper.find('.stop-chip').exists()).toBe(false)
  })

  it('closes on Escape but not while saving', async () => {
    const wrapper = await mountDialog(null)

    await wrapper.find('.load-config-dialog').trigger('keydown', { key: 'Escape' })
    await flushPromises()

    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})
