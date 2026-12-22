// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SettingsAgentTeamsPanel from './components/SettingsAgentTeamsPanel.vue'
import { requestJson } from './daemon-json'

const team = {
  id: 'team-release',
  name: '发布检查小队',
  description: '打包前跑一遍检查',
  mode: 'sequential' as const,
  coordinatorId: null,
  enabled: true,
  maxRounds: 3,
  timeoutSeconds: 300,
  maxRetries: 1,
  failureStrategy: 'stop' as const,
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-02T10:00:00Z',
  members: [
    {
      id: 'm1',
      name: '架构师',
      role: '架构师',
      responsibility: '评审方案',
      model: null,
      expertId: null,
      tools: ['read_file'],
      enabled: true
    },
    {
      id: 'm2',
      name: '实现者',
      role: '实现者',
      responsibility: '写代码',
      model: null,
      expertId: null,
      tools: [],
      enabled: false
    }
  ]
}

const payloads: Record<string, unknown> = {}

vi.mock('./confirmation', () => ({
  // 删除团体走原生确认框；测试里直接放行，验证后续 RPC。
  confirmAction: vi.fn(async () => true)
}))

vi.mock('./daemon-json', () => ({
  requestJson: vi.fn(async (method: string) => payloads[method] ?? {})
}))

beforeEach(() => {
  vi.mocked(requestJson).mockClear()
  payloads['team.list'] = { workspace: 'E:\\projects\\haoyue', teams: [team] }
  payloads['team.runs'] = { workspace: 'E:\\projects\\haoyue', runs: [] }
  payloads['agent.subagents.list'] = { agents: [{ name: '架构专家', description: '负责架构评审' }] }
  payloads['model.catalog'] = [{ ref: 'qwen', providerEnabled: true }]
  payloads['team.save'] = { workspace: 'E:\\projects\\haoyue', teams: [team] }
  payloads['team.delete'] = { workspace: 'E:\\projects\\haoyue', teams: [] }
  payloads['team.run'] = {
    runId: 'run-1',
    teamId: 'team-release',
    sessionId: '',
    status: 'succeeded',
    startedAt: '2026-12-02T10:00:00Z',
    endedAt: '2026-12-02T10:00:10Z',
    rounds: 1,
    result: '检查通过',
    error: null,
    workspace: 'E:\\projects\\haoyue',
    members: []
  }
})

async function mountPanel() {
  const wrapper = mount(SettingsAgentTeamsPanel, {
    props: { connected: true, workspacePath: 'E:\\projects\\haoyue' }
  })
  await flushPromises()
  return wrapper
}

describe('agent teams panel', () => {
  it('lists the configured teams with their summary badges', async () => {
    const wrapper = await mountPanel()

    const card = wrapper.find('.team-card')
    expect(card.exists()).toBe(true)
    expect(card.text()).toContain('发布检查小队')
    expect(card.text()).toContain('顺序执行')
    // 只在启用成员计数里出现，停用的实现者不计入。
    expect(card.text()).toContain('1 名成员')
    expect(card.find('.team-members-line').text()).toContain('架构师（架构师）')
  })

  it('creates a team from the editor and sends the trimmed payload', async () => {
    const wrapper = await mountPanel()

    await wrapper.find('.teams-add').trigger('click')
    const editor = wrapper.find('.team-editor')
    expect(editor.exists()).toBe(true)
    // 新建草稿默认带两个空成员行，空成员在保存时会被滤掉。
    expect(editor.findAll('.team-member-card')).toHaveLength(2)

    await editor.findAll('input.text-input')[0]!.setValue('  夜间巡检  ')
    await editor.find('input.member-name').setValue('巡检员')
    await wrapper
      .findAll('button')
      .find((node) => node.text() === '创建')!
      .trigger('click')
    await flushPromises()

    expect(requestJson).toHaveBeenCalledWith(
      'team.save',
      expect.objectContaining({
        workspace: 'E:\\projects\\haoyue',
        name: '夜间巡检',
        mode: 'sequential',
        members: [expect.objectContaining({ name: '巡检员' })]
      })
    )
    expect(wrapper.emitted('notice')?.[0]).toEqual(['团体「夜间巡检」已创建'])
    expect(wrapper.find('.team-editor').exists()).toBe(false)
  })

  it('rejects an empty team name and an editor without members', async () => {
    const wrapper = await mountPanel()

    await wrapper.find('.teams-add').trigger('click')
    await wrapper
      .findAll('button')
      .find((node) => node.text() === '创建')!
      .trigger('click')
    await flushPromises()
    expect(wrapper.emitted('error')?.[0]).toEqual(['团体名称不能为空'])

    await wrapper.find('.team-editor input.text-input').setValue('空队')
    for (const _ of [0, 1]) {
      await wrapper.find('.team-member-card button.icon-button').trigger('click')
    }
    await wrapper
      .findAll('button')
      .find((node) => node.text() === '创建')!
      .trigger('click')
    await flushPromises()
    expect(wrapper.emitted('error')?.[1]).toEqual(['至少需要一个成员'])
  })

  it('adds and removes member rows in the editor', async () => {
    const wrapper = await mountPanel()

    await wrapper.find('.teams-add').trigger('click')
    const addMember = wrapper.findAll('button').find((node) => node.text().includes('添加成员'))!
    await addMember.trigger('click')
    expect(wrapper.findAll('.team-member-card')).toHaveLength(3)

    await wrapper.find('.team-member-card button.icon-button').trigger('click')
    expect(wrapper.findAll('.team-member-card')).toHaveLength(2)
  })

  it('opens the run panel and sends the task to team.run', async () => {
    const wrapper = await mountPanel()

    await wrapper
      .findAll('button')
      .find((node) => node.text().includes('运行'))!
      .trigger('click')
    expect(wrapper.find('.team-task').exists()).toBe(true)

    await wrapper.find('.team-task').setValue('跑一遍打包检查')
    await wrapper
      .findAll('button')
      .find((node) => node.text().includes('开始运行'))!
      .trigger('click')
    await flushPromises()

    expect(requestJson).toHaveBeenCalledWith(
      'team.run',
      {
        workspace: 'E:\\projects\\haoyue',
        id: 'team-release',
        task: '跑一遍打包检查',
        sessionId: undefined
      },
      1_800_000
    )
    expect(wrapper.emitted('notice')?.[0]).toEqual(['团体「发布检查小队」已完成'])
    wrapper.unmount()
  })

  it('deletes a team after confirmation', async () => {
    const wrapper = await mountPanel()

    await wrapper.find('.team-card button[title="删除团体"]').trigger('click')
    await flushPromises()

    expect(requestJson).toHaveBeenCalledWith('team.delete', {
      workspace: 'E:\\projects\\haoyue',
      id: 'team-release'
    })
    expect(wrapper.emitted('notice')?.[0]).toEqual(['团体「发布检查小队」已删除'])
  })
})
