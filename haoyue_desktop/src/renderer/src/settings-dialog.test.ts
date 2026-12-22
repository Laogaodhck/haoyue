// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SettingsDialog from './components/SettingsDialog.vue'
import { daemonRequest } from './daemon-rpc'

vi.mock('./confirmation', () => ({
  // 删除提供商走原生确认框；测试里直接放行，验证后续 RPC。
  confirmAction: vi.fn(async () => true)
}))

vi.mock('./daemon-rpc', () => ({
  // 常规页内嵌 ToolPolicyPanel，必须给一份完整的策略视图，否则渲染会在 undefined 上取属性。
  daemonRequest: vi.fn(async (method: string) => {
    const data: Record<string, unknown> = {
      'doctor.run': [{ name: '运行时', ok: true, detail: '可达', kind: 'runtime' }],
      'usage.get': [
        {
          provider: 'local',
          model: 'qwen',
          calls: 4,
          failures: 1,
          inputTokens: 1000,
          totalInputTokens: 1000,
          cachedInputTokens: 500,
          outputTokens: 200,
          avgLatencyMs: 100,
          successRate: 0.75
        }
      ],
      'usage.timeline': [],
      'provider.list': [
        {
          id: 'local-llama',
          name: '本地推理',
          kind: 'local',
          baseUrl: '',
          apiKeyConfigured: false,
          models: ['qwen'],
          enabled: true,
          priority: 0,
          timeoutSeconds: 120,
          promptCaching: true,
          active: true,
          defaultModelsDirectory: 'D:/models'
        },
        {
          id: 'remote',
          name: '远端',
          kind: 'openai',
          baseUrl: 'https://api.example.com/v1',
          apiKeyConfigured: true,
          models: ['gpt'],
          enabled: true,
          priority: 1,
          timeoutSeconds: 60,
          promptCaching: true,
          active: false
        }
      ],
      'model.catalog': [
        {
          ref: 'qwen',
          active: true,
          provider: 'local-llama',
          providerEnabled: true,
          id: 'qwen',
          contextWindow: 32768,
          maxOutput: 4096,
          tags: [],
          capabilities: { vision: true }
        },
        {
          ref: 'gpt',
          active: false,
          provider: 'remote',
          providerEnabled: true,
          id: 'gpt',
          contextWindow: 128000,
          maxOutput: 8192,
          tags: [],
          capabilities: { vision: true }
        }
      ]
    }
    return {
      data: JSON.stringify(
        data[method] ?? {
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
        }
      )
    }
  })
}))

beforeEach(() => {
  vi.mocked(daemonRequest).mockClear()
  // 设置页 onMounted 会订阅 daemon 事件；离线模式不再发任何请求。
  ;(window as unknown as { haoyue: unknown }).haoyue = {
    daemon: { onEvent: () => () => {}, onState: () => () => {} },
    getAppInfo: async () => ({ version: '1.3.37', platform: 'win32', logDir: 'C:\\logs', daemonLogFile: '' }),
    readDaemonLogTail: async () => ({ text: '', totalBytes: 0, skippedBytes: 0 }),
    showItemInFolder: () => {},
    saveTextFile: async () => null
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
      // 连接器商店 / 路由面板会按真实 payload 渲染，这里只验证模型页骨架与事件。
      stubs: {
        ConnectorsPanel: true,
        McpPanel: true,
        SettingsRoutingPanel: true,
        SettingsIntegrationsPanel: true
      }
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

  it('renders the provider catalog and switches the active provider', async () => {
    const wrapper = mountDialog({ daemonConnected: true })
    await navItems(wrapper)
      .find((node) => node.text().includes('模型与提供商'))!
      .trigger('click')
    await flushPromises()

    const cards = wrapper.findAll('.provider-switch-card')
    expect(cards).toHaveLength(2)
    // 活动模型说明用原始上下文，参数卡按 K 取整。
    expect(wrapper.text()).toContain('32,768 上下文')
    expect(wrapper.text()).toContain('33K')
    expect(cards[0]!.classes()).toContain('active')

    // 点未激活的提供商卡片 = 切换活动提供商。
    await cards[1]!.trigger('click')
    await flushPromises()
    expect(daemonRequest).toHaveBeenCalledWith('provider.use', { id: 'remote' })
  })

  it('deletes a provider only after the confirmation passes', async () => {
    const wrapper = mountDialog({ daemonConnected: true })
    await navItems(wrapper)
      .find((node) => node.text().includes('模型与提供商'))!
      .trigger('click')
    await flushPromises()

    const remove = wrapper.findAll('[title="删除提供商"]')
    expect(remove).toHaveLength(2)
    await remove[1]!.trigger('click')
    await flushPromises()

    expect(daemonRequest).toHaveBeenCalledWith('provider.remove', { id: 'remote' })
  })

  it('loads the diagnostics panel on demand and aggregates usage', async () => {
    const wrapper = mountDialog({ daemonConnected: true })
    const entry = navItems(wrapper).find((node) => node.text().includes('诊断与用量'))!
    await entry.trigger('click')
    await flushPromises()

    // KPI 四张卡：总调用量 / Tokens / 缓存效率 / 平均延迟。
    expect(wrapper.findAll('.kpi-card')).toHaveLength(4)
    const kpis = wrapper.find('.usage-kpi-grid').text()
    expect(kpis).toContain('4')
    expect(kpis).toContain('75% 成功')
    expect(wrapper.find('.check-status').text()).toContain('正常')
    // 日志尚未生成时显示占位而不是空白。
    expect(wrapper.find('.diagnostics-log-path').text()).toBe('尚未取得路径')
  })
})
