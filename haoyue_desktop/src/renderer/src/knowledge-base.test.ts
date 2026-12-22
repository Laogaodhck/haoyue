// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import KnowledgeBaseDialog from './components/KnowledgeBaseDialog.vue'
import { daemonRequest } from './daemon-rpc'

const entry = {
  id: 7,
  title: '打包命令',
  content: 'python build.py --platform windows',
  tags: 'build,发布',
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-02T10:00:00Z',
  notebookId: 1,
  notebookName: '项目'
}

const listPayload = {
  workspace: 'E:\\projects\\haoyue',
  isGlobal: false,
  count: 1,
  entries: [entry]
}

const payloads: Record<string, unknown> = {}

vi.mock('./confirmation', () => ({
  // 删除条目/笔记本走原生确认框；测试里直接放行，验证后续 RPC。
  confirmAction: vi.fn(async () => true)
}))

vi.mock('./daemon-rpc', () => ({
  daemonRequest: vi.fn(async (method: string) => ({
    data: JSON.stringify(payloads[method] ?? {})
  }))
}))

beforeEach(() => {
  vi.mocked(daemonRequest).mockClear()
  payloads['knowledge.list'] = listPayload
  payloads['knowledge.retrieve'] = listPayload
  payloads['knowledge.notebook.list'] = {
    workspace: 'E:\\projects\\haoyue',
    isGlobal: false,
    count: 1,
    notebooks: [
      {
        id: 1,
        name: '项目',
        description: '工程笔记',
        isDefault: true,
        entryCount: 1,
        sourceCount: 0,
        createdAt: '2026-12-01T09:00:00Z',
        updatedAt: '2026-12-02T09:00:00Z'
      }
    ]
  }
  payloads['knowledge.source.list'] = {
    workspace: 'E:\\projects\\haoyue',
    isGlobal: false,
    notebookId: 1,
    count: 0,
    sources: []
  }
  payloads['knowledge.tags'] = {
    workspace: 'E:\\projects\\haoyue',
    isGlobal: false,
    total: 2,
    tags: [
      { tag: 'build', count: 1 },
      { tag: '发布', count: 1 }
    ]
  }
  payloads['knowledge.semantic.status'] = { enabled: true, total: 1, embedded: 1, pending: 0, model: 'bge-m3' }
  payloads['knowledge.save'] = listPayload
  payloads['knowledge.delete'] = listPayload
  ;(window as unknown as { haoyue: unknown }).haoyue = {
    daemon: { onEvent: () => () => {}, onState: () => () => {} },
    selectFiles: async () => [],
    saveTextFile: async () => '',
    showItemInFolder: () => {}
  }
})

afterEach(() => {
  vi.useRealTimers()
})

async function mountDialog() {
  // open 的 watch 不带 immediate，必须先以关闭态挂载再打开，才会触发首轮加载。
  const wrapper = mount(KnowledgeBaseDialog, { props: { open: false } })
  await wrapper.setProps({ open: true })
  await flushPromises()
  return wrapper
}

describe('knowledge center', () => {
  it('loads notebooks, entries and the semantic status chip', async () => {
    const wrapper = await mountDialog()

    expect(wrapper.find('.knowledge-dialog').attributes('role')).toBe('region')
    expect(wrapper.findAll('.kb-notebook-item')).toHaveLength(2)
    expect(wrapper.text()).toContain('项目')
    expect(wrapper.find('.knowledge-items').text()).toContain('打包命令')
    // 语义通道已建完时给出覆盖率而不是待建数。
    expect(wrapper.find('.knowledge-semantic').text()).toContain('语义检索已启用 · 1 条已全部嵌入')
    expect(wrapper.find('.knowledge-semantic').text()).toContain('bge-m3')
  })

  it('saves a new entry through the inline form', async () => {
    const wrapper = await mountDialog()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }))
    await flushPromises()
    expect(wrapper.find('.knowledge-form').exists()).toBe(true)

    await wrapper.find('.knowledge-form input.form-input').setValue('部署顺序')
    await wrapper.find('.knowledge-form textarea.form-input').setValue('先跑测试再打包')
    await wrapper.find('.knowledge-form-row input.form-input').setValue('build,部署')
    await wrapper.find('.knowledge-form').trigger('submit')
    await flushPromises()

    expect(daemonRequest).toHaveBeenCalledWith('knowledge.save', {
      title: '部署顺序',
      content: '先跑测试再打包',
      tags: 'build,部署'
    })
    expect(wrapper.find('.knowledge-form').exists()).toBe(false)
  })

  it('searches after the debounce and keeps the query in the input', async () => {
    const wrapper = await mountDialog()
    vi.useFakeTimers()

    await wrapper.find('.knowledge-search input').setValue('打包')
    // 350ms 防抖未到不请求，避免每次按键都打一次服务端检索。
    expect(daemonRequest).not.toHaveBeenCalledWith('knowledge.retrieve', expect.anything())
    await vi.advanceTimersByTimeAsync(400)
    vi.useRealTimers()
    await flushPromises()

    expect(daemonRequest).toHaveBeenCalledWith('knowledge.retrieve', {
      query: '打包',
      limit: 50
    })
    // 命中片段在列表里高亮为 <mark>。
    expect(wrapper.html()).toContain('<mark>打包</mark>')
  })

  it('scopes entries and sources to the selected notebook', async () => {
    const wrapper = await mountDialog()

    await wrapper.findAll('.kb-notebook-item')[1]!.trigger('click')
    await flushPromises()

    expect(daemonRequest).toHaveBeenCalledWith('knowledge.list', { notebookId: 1, notebookIds: [1] })
    expect(daemonRequest).toHaveBeenCalledWith('knowledge.source.list', { notebookId: 1 })
    expect(wrapper.find('.kb-sources').exists()).toBe(true)
  })

  it('filters by tag with an exact match', async () => {
    const wrapper = await mountDialog()

    await wrapper.findAll('.knowledge-tag-chip')[0]!.trigger('click')
    await flushPromises()

    expect(daemonRequest).toHaveBeenCalledWith('knowledge.list', { tag: 'build' })
    expect(wrapper.findAll('.knowledge-tag-chip')[0]!.classes()).toContain('active')
  })

  it('closes the inline form on Escape before leaving the page', async () => {
    const wrapper = await mountDialog()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }))
    await flushPromises()
    expect(wrapper.find('.knowledge-form').exists()).toBe(true)

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(wrapper.find('.knowledge-form').exists()).toBe(false)
    expect(wrapper.emitted('close')).toBeUndefined()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})
