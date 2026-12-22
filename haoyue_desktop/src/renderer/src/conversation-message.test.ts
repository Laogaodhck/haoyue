// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import ConversationMessage from './components/ConversationMessage.vue'
import type { ChatMessage } from './types'

const speech = vi.hoisted(() => ({
  synthesizeSpeech: vi.fn(async () => ({ file: 'speech.wav' })),
  loadPlayableAudio: vi.fn(async () => ({
    play: vi.fn(async () => undefined),
    pause: vi.fn(),
    onended: null as (() => void) | null,
    onerror: null as (() => void) | null
  })),
  isSpeechUnavailableError: vi.fn(() => false)
}))

vi.mock('./speech-client', () => speech)

function message(over: Partial<ChatMessage> = {}): ChatMessage {
  return {
    id: 'm1',
    role: 'assistant',
    content: '这是一段回答',
    createdAt: 1_700_000_000_000,
    ...over
  } as ChatMessage
}

function mountMessage(over: Partial<ChatMessage> = {}, props: Record<string, unknown> = {}) {
  return mount(ConversationMessage, {
    props: { message: message(over), ...props },
    global: { stubs: { ImagePreviewDialog: true } }
  })
}

beforeEach(() => {
  vi.clearAllMocks()
  ;(window as unknown as { haoyue: unknown }).haoyue = {
    showItemInFolder: vi.fn(),
    readMediaBase64: vi.fn(async () => null)
  }
  Object.assign(navigator, {
    clipboard: { writeText: vi.fn(async () => undefined) }
  })
})

describe('conversation message', () => {
  it('renders user files and images, and opens the preview through the parent dialog', async () => {
    const wrapper = mountMessage(
      {
        role: 'user',
        content: '看这两个',
        files: [{ id: 'f1', name: 'spec.md', path: 'E:/a/spec.md', extension: 'md' }],
        images: [{ id: 'i1', name: 'shot.png' }]
      } as Partial<ChatMessage>,
      { imageSources: { i1: 'data:image/png;base64,AAA' } }
    )

    expect(wrapper.find('.user-file-chip').text()).toContain('spec.md')
    await wrapper.find('.user-file-chip').trigger('click')
    expect(
      (window as unknown as { haoyue: { showItemInFolder: ReturnType<typeof vi.fn> } }).haoyue.showItemInFolder
    ).toHaveBeenCalledWith('E:/a/spec.md')

    const image = wrapper.find('.user-image-button img')
    expect(image.attributes('src')).toBe('data:image/png;base64,AAA')
  })

  it('lists tool calls with duration and expands the detail on click', async () => {
    const wrapper = mountMessage({
      tools: [
        {
          id: 't1',
          name: 'read_file',
          state: 'done',
          args: '{"path":"src/a.ts"}',
          detail: 'export const a = 1',
          durationMs: 1500
        }
      ]
    } as Partial<ChatMessage>)

    const row = wrapper.find('.tool-row')
    expect(row.text()).toContain('read_file')
    expect(row.text()).toContain('1.5s')
    expect(wrapper.find('.tool-detail').exists()).toBe(false)

    await row.trigger('click')
    const detail = wrapper.find('.tool-detail')
    expect(detail.text()).toContain('入参')
    expect(detail.text()).toContain('export const a = 1')
  })

  it('summarizes edited files and emits openDiff with path and diff', async () => {
    const diff = ['--- a.ts', '+++ a.ts', '@@', '-old line', '+new line', '+another'].join('\n')
    const wrapper = mountMessage({
      tools: [{ id: 't1', name: 'apply_patch', state: 'done', filePath: 'src/a.ts', diff }]
    } as Partial<ChatMessage>)

    const card = wrapper.find('.change-card')
    expect(card.text()).toContain('已编辑 1 个文件')
    expect(card.find('.change-added').text()).toBe('+2')
    expect(card.find('.change-removed').text()).toBe('-1')

    await wrapper.find('.change-file-row').trigger('click')
    expect(wrapper.emitted('openDiff')?.[0]).toEqual(['src/a.ts', diff])
  })

  it('shows the error card and retries through the regenerate event', async () => {
    const wrapper = mountMessage({
      state: 'error',
      errorDetail: 'rate limit exceeded',
      content: '抱歉'
    } as Partial<ChatMessage>)

    expect(wrapper.find('.error-card').exists()).toBe(true)
    await wrapper.find('.error-retry').trigger('click')
    expect(wrapper.emitted('regenerate')?.[0]?.[0]).toMatchObject({ id: 'm1' })
  })

  it('copies the answer from the footer and shows the success state', async () => {
    vi.useFakeTimers()
    const wrapper = mountMessage({}, { showFooter: true, streaming: false })

    const copy = wrapper.findAll('.assistant-actions .action-btn')[1]!
    await copy.trigger('click')
    await flushPromises()
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('这是一段回答')
    expect(copy.classes()).toContain('success')

    vi.advanceTimersByTime(1500)
    await flushPromises()
    expect(copy.classes()).not.toContain('success')
    vi.useRealTimers()
  })

  it('synthesizes and plays speech on demand, stopping on the second click', async () => {
    const wrapper = mountMessage({}, { showFooter: true, streaming: false })

    const speak = wrapper.findAll('.assistant-actions .action-btn')[0]!
    await speak.trigger('click')
    await flushPromises()
    expect(speech.synthesizeSpeech).toHaveBeenCalledWith('这是一段回答')
    expect(speech.loadPlayableAudio).toHaveBeenCalledWith('speech.wav')

    await speak.trigger('click')
    await flushPromises()
    expect(speech.loadPlayableAudio).toHaveBeenCalledTimes(1)
  })

  it('renders system-injected compaction as its own card', () => {
    const wrapper = mountMessage({
      role: 'user',
      content: '>>> [Context compaction]\n较早的对话已总结'
    } as Partial<ChatMessage>)

    expect(wrapper.find('.system-card').exists()).toBe(true)
    expect(wrapper.find('.system-card-title').text()).toContain('记忆压缩')
  })
})
