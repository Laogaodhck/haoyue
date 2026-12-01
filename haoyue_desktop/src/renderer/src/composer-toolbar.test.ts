// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import Composer from './components/Composer.vue'
import { ReasoningLevel } from './types'

function mountComposer(overrides: Record<string, unknown> = {}) {
  return mount(Composer, {
    props: {
      busy: false,
      model: 'gpt-test',
      models: ['gpt-test'],
      mode: 'agent',
      reasoningLevel: ReasoningLevel.None,
      supportsImages: true,
      ...overrides
    }
  })
}

describe('composer toolbar', () => {
  it('keeps attachment first and voice second', () => {
    const wrapper = mountComposer()
    const iconButtons = wrapper.findAll('.composer-toolbar > .icon-button')

    expect(iconButtons[0]!.attributes('title')).toContain('添加文件附件')
    expect(iconButtons[1]!.attributes('title')).toContain('语音输入')
  })

  it('disables send until there is something to send', async () => {
    const wrapper = mountComposer()
    const send = (): ReturnType<typeof wrapper.find> => wrapper.find('.composer-toolbar .send-button')

    expect(send().attributes('disabled')).toBeDefined()

    await wrapper.find('textarea').setValue('你好')
    expect(send().attributes('disabled')).toBeUndefined()

    await send().trigger('click')
    expect(wrapper.emitted('send')?.[0]?.[0]).toBe('你好')
  })

  it('offers stop and keeps send reachable while a turn runs', async () => {
    const wrapper = mountComposer({ busy: true })

    const stop = wrapper.find('.composer-toolbar .send-button[title^="停止当前回合"]')
    expect(stop.exists()).toBe(true)

    // 运行中输入文字不能把停止按钮挤掉，只会多出一个排队发送按钮。
    await wrapper.find('textarea').setValue('排队这句')
    expect(wrapper.find('.composer-toolbar .send-button[title^="停止当前回合"]').exists()).toBe(true)
    expect(wrapper.findAll('.composer-toolbar .send-button')).toHaveLength(2)

    await stop.trigger('click')
    expect(wrapper.emitted('stop')).toHaveLength(1)
  })

  it('shows the network chip as suppressed when the global gate blocks it', () => {
    const on = mountComposer({ networkEnabled: true, globalNetworkEnabled: true })
    expect(on.find('.composer-chip').text()).toContain('联网')
    expect(on.find('.composer-chip').classes()).toContain('is-on')
    expect(on.find('.composer-chip').classes()).not.toContain('is-suppressed')

    const blocked = mountComposer({ networkEnabled: true, globalNetworkEnabled: false })
    expect(blocked.find('.composer-chip').classes()).toContain('is-suppressed')
    expect(blocked.find('.composer-chip').classes()).not.toContain('is-on')
  })
})
