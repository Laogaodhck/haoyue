// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SettingsDialog from './components/SettingsDialog.vue'

vi.mock('./daemon-rpc', () => ({
  // 常规页内嵌 ToolPolicyPanel，必须给一份完整的策略视图，否则渲染会在 undefined 上取属性。
  daemonRequest: vi.fn(async () => ({
    data: JSON.stringify({
      toolPolicy: {
        enabled: true,
        builtinBashGuard: true,
        riskGating: true,
        consentRiskTiers: [],
        requireConsentFor: [],
        allow: [],
        deny: []
      },
      bashSandbox: { enabled: true, memoryLimitMb: 2048, maxProcesses: 32, uiRestrictions: true }
    })
  }))
}))

beforeEach(() => {
  // 设置页 onMounted 会订阅 daemon 事件；离线模式不再发任何请求。
  ;(window as unknown as { haoyue: unknown }).haoyue = {
    daemon: { onEvent: () => () => {}, onState: () => () => {} }
  }
})

function mountDialog(overrides: Record<string, unknown> = {}) {
  return mount(SettingsDialog, {
    props: {
      open: true,
      theme: 'system',
      daemonConnected: false,
      daemonEndpoint: 'http://127.0.0.1:8765',
      ...overrides
    },
    global: {
      // 连接器商店会按真实 payload 渲染，离线空响应下报错；导航测试只关心外壳。
      stubs: { ConnectorsPanel: true, McpPanel: true }
    }
  })
}

function navItems(wrapper: ReturnType<typeof mountDialog>) {
  return wrapper.findAll('.settings-nav-item')
}

describe('settings dialog', () => {
  it('lists every settings section and marks 常规 active by default', () => {
    const wrapper = mountDialog()

    const items = navItems(wrapper)
    expect(items).toHaveLength(17)
    expect(items[0]!.text()).toContain('常规')
    expect(items[0]!.classes()).toContain('active')
    // 整页设置用 region 而不是 modal，Esc 归属由 esc 栈管理。
    expect(wrapper.find('.settings-dialog').attributes('role')).toBe('region')
  })

  it('narrows the extension page to three categories', () => {
    const wrapper = mountDialog({ page: 'extensions', initialSection: 'mcp' })

    const labels = navItems(wrapper).map((node) => node.text())
    expect(labels).toEqual(['连接器', '技能', '专家'])
    expect(wrapper.find('.settings-nav-group-title').text()).toBe('扩展')
  })

  it('filters by section keyword and reports no match instead of an empty list', async () => {
    const wrapper = mountDialog()
    const search = wrapper.find('.settings-nav-search input')

    await search.setValue('推理')
    expect(navItems(wrapper)).toHaveLength(1)
    expect(navItems(wrapper)[0]!.text()).toContain('推理加速')

    await search.setValue('zzz')
    expect(navItems(wrapper)).toHaveLength(0)
    expect(wrapper.find('.settings-nav-empty').text()).toContain('没有匹配的设置项')

    await wrapper.find('.settings-nav-search-clear').trigger('click')
    expect(navItems(wrapper)).toHaveLength(17)
  })

  it('shows the offline banner and closes on Escape', async () => {
    const wrapper = mountDialog()

    expect(wrapper.find('.settings-offline-banner').text()).toContain('运行时离线')
    // 离线时内容区只读，但局域网连接页仍可编辑。
    expect(wrapper.find('.settings-content').classes()).toContain('is-offline')

    document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }))
    expect(wrapper.emitted('close')).toHaveLength(1)
  })
})
