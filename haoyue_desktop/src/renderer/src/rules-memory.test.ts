// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import RulesMemoryDialog from './components/RulesMemoryDialog.vue'
import { daemonRequest } from './daemon-rpc'

const payloads: Record<string, unknown> = {
  'rules.list': {
    files: [{ path: 'AGENTS.md', isRoot: true, content: '# 工作区指令' }],
    workspace: 'E:\\projects\\haoyue',
    managed: [],
    conflicts: [],
    effective: [],
    hits: [],
    resolutions: []
  },
  'memory.get': { path: 'MEMORY.md', content: '偏好：中文回复' },
  'facts.list': { facts: [], conflicts: [] },
  'facts.add': { facts: [], conflicts: [] }
}

vi.mock('./daemon-rpc', () => ({
  daemonRequest: vi.fn(async (method: string) => ({
    data: JSON.stringify(payloads[method] ?? {})
  }))
}))

beforeEach(() => {
  vi.mocked(daemonRequest).mockClear()
  payloads['rules.list'] = {
    files: [{ path: 'AGENTS.md', isRoot: true, content: '# 工作区指令' }],
    workspace: 'E:\\projects\\haoyue',
    managed: [],
    conflicts: [],
    effective: [],
    hits: [],
    resolutions: []
  }
  payloads['memory.get'] = { path: 'MEMORY.md', content: '偏好：中文回复' }
  payloads['facts.list'] = { facts: [], conflicts: [] }
})

async function mountDialog() {
  // open 的 watch 不带 immediate，必须先以关闭态挂载再打开，才会触发 rules.list。
  const wrapper = mount(RulesMemoryDialog, { props: { open: false } })
  await wrapper.setProps({ open: true })
  await flushPromises()
  return wrapper
}

describe('rules & memory page', () => {
  it('is a full page region that loads the root rule file', async () => {
    const wrapper = await mountDialog()

    expect(wrapper.find('.rules-memory-dialog').attributes('role')).toBe('region')
    expect(wrapper.text()).toContain('规则与记忆')
    expect(wrapper.find('.rules-memory-picker').exists()).toBe(true)
    // 展示的是规则文件的绝对路径，方便确认改的是哪一份（工作区根照 daemon 原样给出）。
    expect(wrapper.find('.rules-memory-title-copy p').text()).toBe('E:\\projects\\haoyue/AGENTS.md')
  })

  it('switches to the memory tab and loads MEMORY.md', async () => {
    const wrapper = await mountDialog()
    const tabs = wrapper.findAll('.rules-memory-tabs [role="tab"]')

    expect(tabs[0]!.attributes('aria-selected')).toBe('true')
    await tabs[1]!.trigger('click')
    await flushPromises()

    expect(tabs[1]!.attributes('aria-selected')).toBe('true')
    expect(wrapper.find('.rules-memory-title-copy p').text()).toBe('MEMORY.md')
    expect(wrapper.text()).toContain('记忆文件（MEMORY.md）')
  })

  it('opens the inline new-rule form on Ctrl+N', async () => {
    const wrapper = await mountDialog()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true }))
    await flushPromises()

    expect(wrapper.find('.rules-memory-create').exists()).toBe(true)
    expect(wrapper.find('.rules-memory-input').attributes('placeholder')).toContain('新规则路径')
  })

  it('saves the rule file on Ctrl+S only after it becomes dirty', async () => {
    const wrapper = await mountDialog()
    const save = (): void => {
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 's', ctrlKey: true }))
    }

    // 未改动时不发请求，避免无意义的写入。
    save()
    await flushPromises()
    expect(daemonRequest).not.toHaveBeenCalledWith('rules.save', expect.anything())

    await wrapper.find('.rules-memory-textarea').setValue('# 工作区指令\n- 先跑 typecheck')
    save()
    await flushPromises()
    expect(daemonRequest).toHaveBeenCalledWith('rules.save', {
      path: 'AGENTS.md',
      content: '# 工作区指令\n- 先跑 typecheck'
    })
  })

  it('adds a fact from the memory tab', async () => {
    const wrapper = await mountDialog()
    await wrapper.findAll('.rules-memory-tabs [role="tab"]')[1]!.trigger('click')
    await flushPromises()

    const add = wrapper.findAll('button').find((node) => node.text().includes('新增事实'))!
    await add.trigger('click')
    await wrapper.find('.rm-textarea').setValue('部署前必须跑全量测试')
    const submit = wrapper.findAll('button').find((node) => node.text().includes('保存事实'))!
    await submit.trigger('click')
    await flushPromises()

    const call = vi.mocked(daemonRequest).mock.calls.find(([method]) => method === 'facts.add')
    expect(call?.[1]).toEqual({
      content: '部署前必须跑全量测试',
      topic: undefined,
      confidence: 0.9
    })
  })

  it('closes on Escape when nothing is dirty', async () => {
    const wrapper = await mountDialog()

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    await flushPromises()

    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})
