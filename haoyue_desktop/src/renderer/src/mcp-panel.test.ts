// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import McpPanel from './components/McpPanel.vue'
import { daemonRequest } from './daemon-rpc'

const githubServer = {
  name: 'github',
  scope: 'global' as const,
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-github'],
  envKeys: ['GITHUB_PERSONAL_ACCESS_TOKEN'],
  enabled: true,
  connected: true,
  connecting: false,
  toolCount: 12
}

const memoryServer = {
  name: 'memory',
  scope: 'global' as const,
  transport: 'stdio',
  command: 'npx',
  args: ['-y', '@modelcontextprotocol/server-memory'],
  envKeys: [],
  enabled: false,
  connected: false,
  connecting: false,
  toolCount: 0
}

const payloads: Record<string, unknown> = {}

vi.mock('./confirmation', () => ({
  // 移除服务器走原生确认框；测试里直接放行，验证后续 RPC。
  confirmAction: vi.fn(async () => true)
}))

vi.mock('./daemon-rpc', () => ({
  daemonRequest: vi.fn(async (method: string) => ({
    data: JSON.stringify(payloads[method] ?? [])
  }))
}))

beforeEach(() => {
  vi.mocked(daemonRequest).mockClear()
  payloads['mcp.list'] = [githubServer, memoryServer]
  payloads['mcp.upsert'] = [githubServer, memoryServer]
  payloads['mcp.remove'] = [memoryServer]
  payloads['workspace.get'] = { trusted: true, hasWorkspaceConfig: false, hasWorkspaceMcp: false }
  ;(window as unknown as { haoyue: unknown }).haoyue = {
    daemon: { onEvent: () => () => {}, onState: () => () => {} }
  }
})

async function mountPanel() {
  const wrapper = mount(McpPanel, { props: { workspacePath: 'E:\\projects\\haoyue' } })
  await flushPromises()
  return wrapper
}

describe('mcp panel', () => {
  it('lists the configured servers with their live status', async () => {
    const wrapper = await mountPanel()

    // 标题旁的计数与两张卡片；状态行直接用 runtime 报回来的连接信息。
    expect(wrapper.find('.mcp-count-chip').text()).toBe('2')
    const cards = wrapper.findAll('.mcp-server-card')
    expect(cards).toHaveLength(2)
    expect(cards[0]!.text()).toContain('github')
    expect(cards[0]!.text()).toContain('已连接 · 12 个工具已就绪')
    expect(cards[1]!.text()).toContain('已停用')
    expect(daemonRequest).toHaveBeenCalledWith('mcp.list', {}, expect.anything())
  })

  it('toggles a server through mcp.upsert', async () => {
    const wrapper = await mountPanel()
    const toggle = wrapper.findAll('.mcp-server-card')[1]!.find('input[type="checkbox"]')

    await toggle.trigger('change')
    await flushPromises()

    expect(daemonRequest).toHaveBeenCalledWith(
      'mcp.upsert',
      {
        name: 'memory',
        scope: 'global',
        server: {
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-memory'],
          url: '',
          enabled: true
        }
      },
      expect.anything()
    )
  })

  it('opens a server for editing and saves it back', async () => {
    const wrapper = await mountPanel()

    await wrapper.findAll('.mcp-server-card')[0]!.trigger('click')
    await flushPromises()

    const nameInput = wrapper.find('.mcp-form-grid input.form-input')
    expect((nameInput.element as HTMLInputElement).value).toBe('github')
    // 名称创建后不可改，编辑态禁用；移除入口只在编辑已有服务器时出现。
    expect((nameInput.element as HTMLInputElement).disabled).toBe(true)
    expect(wrapper.find('.mcp-remove-button').exists()).toBe(true)

    const save = wrapper.findAll('button').find((node) => node.text().includes('保存并重载'))!
    await save.trigger('click')
    await flushPromises()

    expect(daemonRequest).toHaveBeenCalledWith(
      'mcp.upsert',
      expect.objectContaining({
        name: 'github',
        scope: 'global',
        server: expect.objectContaining({
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-github'],
          enabled: true
        })
      }),
      expect.anything()
    )
  })

  it('removes a server after confirmation', async () => {
    const wrapper = await mountPanel()

    await wrapper.findAll('.mcp-server-card')[0]!.trigger('click')
    await flushPromises()
    await wrapper.find('.mcp-remove-button').trigger('click')
    await flushPromises()

    expect(daemonRequest).toHaveBeenCalledWith(
      'mcp.remove',
      { name: 'github', scope: 'global' },
      expect.anything()
    )
    expect(wrapper.find('.mcp-detail-header').exists()).toBe(false)
  })

  it('adds a custom server and infers the name from the command', async () => {
    const wrapper = await mountPanel()

    await wrapper.findAll('button').find((node) => node.text().includes('添加自定义 MCP'))!.trigger('click')
    await flushPromises()

    const connection = wrapper.find('.mcp-form-grid input[placeholder*="server-github"]')
    await connection.setValue('npx -y @modelcontextprotocol/server-filesystem E:\\projects')
    await flushPromises()

    // 连接串变化会自动带出名称，用户无需再手填。
    const nameInput = wrapper.find('.mcp-form-grid input.form-input')
    expect((nameInput.element as HTMLInputElement).value).not.toBe('')

    const save = wrapper.findAll('button').find((node) => node.text().includes('保存并重载'))!
    await save.trigger('click')
    await flushPromises()

    expect(daemonRequest).toHaveBeenCalledWith(
      'mcp.upsert',
      expect.objectContaining({
        server: expect.objectContaining({
          transport: 'stdio',
          command: 'npx',
          args: ['-y', '@modelcontextprotocol/server-filesystem', 'E:\\projects']
        })
      }),
      expect.anything()
    )
  })
})
