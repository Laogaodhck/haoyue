// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import ConversationMessage from './components/ConversationMessage.vue'
import type { ChatMessage } from './types'

const NOW = new Date('2026-12-02T08:00:00+08:00').getTime()

function message(extra: Partial<ChatMessage>): ChatMessage {
  return { id: 'm1', role: 'assistant', content: '', createdAt: NOW, ...extra }
}

describe('conversation message', () => {
  it('renders a user bubble with copy and edit affordances', async () => {
    const wrapper = mount(ConversationMessage, {
      props: { message: message({ role: 'user', content: '帮我看下这个报错' }) }
    })

    const root = wrapper.find('.message')
    expect(root.classes()).toContain('message-user')
    expect(wrapper.find('.user-bubble').text()).toBe('帮我看下这个报错')
    expect(wrapper.find('button[aria-label="复制"]').exists()).toBe(true)

    await wrapper.find('button[aria-label="编辑此消息"]').trigger('click')
    expect(wrapper.emitted('edit')?.[0]?.[0]).toMatchObject({ id: 'm1' })
  })

  it('labels the assistant bubble with its model and can be marked unsatisfied', async () => {
    const wrapper = mount(ConversationMessage, {
      props: {
        message: message({ content: '已经修好了', modelRef: 'ark/doubao-pro', state: 'done' }),
        showFooter: true
      }
    })

    expect(wrapper.find('.role-model').text()).toBe('ark/doubao-pro')
    expect(wrapper.text()).toContain('已经修好了')

    await wrapper.find('button[aria-label="标记不满意"]').trigger('click')
    expect(wrapper.emitted('thumbsDown')?.[0]?.[0]).toMatchObject({ id: 'm1' })
  })

  it('shows the thinking placeholder only while streaming', async () => {
    const streaming = mount(ConversationMessage, {
      props: { message: message({ state: 'streaming' }), streaming: true }
    })
    expect(streaming.find('.response-placeholder').exists()).toBe(true)

    const settled = mount(ConversationMessage, {
      props: { message: message({ content: '好了', state: 'done' }) }
    })
    expect(settled.find('.response-placeholder').exists()).toBe(false)
  })

  it('dims only the bubble filtered out by conversation search', () => {
    const dimmed = mount(ConversationMessage, {
      props: { message: message({ content: '命中' }), dimmed: true }
    })
    expect(dimmed.find('.message').classes()).toContain('dimmed')

    const normal = mount(ConversationMessage, {
      props: { message: message({ content: '命中' }) }
    })
    expect(normal.find('.message').classes()).not.toContain('dimmed')
  })
})
