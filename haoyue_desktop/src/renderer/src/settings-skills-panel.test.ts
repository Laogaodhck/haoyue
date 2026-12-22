// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import SettingsSkillsPanel from './components/SettingsSkillsPanel.vue'
import { requestJson } from './daemon-json'

interface SkillRow {
  name: string
  description?: string
  version?: string
  enabled: boolean
  directory: string
  scope: 'workspace' | 'global'
}

const state = vi.hoisted(() => ({
  list: [] as SkillRow[],
  imported: [] as string[]
}))

vi.mock('./daemon-json', () => ({
  requestJson: vi.fn(async (method: string, params: Record<string, unknown> = {}) => {
    if (method === 'skill.list') return state.list
    if (method === 'skill.toggle') {
      state.list = state.list.map((skill) =>
        skill.name === params.name ? { ...skill, enabled: !skill.enabled } : skill
      )
      return state.list
    }
    if (method === 'skill.delete') {
      state.list = state.list.filter((skill) => skill.name !== params.name)
      return state.list
    }
    if (method === 'skill.import') {
      state.imported.push(String(params.path))
      return state.list
    }
    return []
  })
}))

function installHaoyue(paths: string[] = []) {
  ;(window as unknown as { haoyue: unknown }).haoyue = {
    selectSkillFiles: vi.fn(async () => ({ paths })),
    showItemInFolder: vi.fn()
  }
}

async function mountPanel(page: 'settings' | 'extensions' = 'settings') {
  const wrapper = mount(SettingsSkillsPanel, {
    props: { page, connected: true },
    global: { stubs: { OfficialSkillsPanel: true } }
  })
  await flushPromises()
  return wrapper
}

beforeEach(() => {
  vi.mocked(requestJson).mockClear()
  state.imported = []
  state.list = [
    {
      name: 'alpha',
      description: '甲技能',
      version: '1.2.0',
      enabled: true,
      directory: 'C:/skills/alpha',
      scope: 'global'
    },
    { name: 'beta', enabled: false, directory: 'C:/proj/skills/beta', scope: 'workspace' }
  ]
  installHaoyue()
})

describe('settings skills panel', () => {
  it('lists installed skills with the enabled count', async () => {
    const wrapper = await mountPanel()
    expect(requestJson).toHaveBeenCalledWith('skill.list')
    expect(wrapper.findAll('.settings-list-row')).toHaveLength(2)
    expect(wrapper.find('.settings-section-heading p').text()).toContain('1 已启用')
    expect(wrapper.text()).toContain('v1.2.0')
  })

  it('toggles a skill through skill.toggle with the inverted flag', async () => {
    const wrapper = await mountPanel()
    await wrapper.findAll('.switch-control')[0]!.trigger('click')
    await flushPromises()
    expect(requestJson).toHaveBeenCalledWith('skill.toggle', { name: 'alpha', enabled: false })
    expect(wrapper.find('.settings-section-heading p').text()).toContain('0 已启用')
  })

  it('hides delete for workspace skills and requires a second click for global ones', async () => {
    const wrapper = await mountPanel()
    const rows = wrapper.findAll('.settings-list-row')
    expect(rows[0]!.find('.danger-icon').exists()).toBe(true)
    expect(rows[1]!.find('.danger-icon').exists()).toBe(false)

    const remove = rows[0]!.find('.danger-icon')
    await remove.trigger('click')
    expect(remove.text()).toContain('确认')
    expect(requestJson).not.toHaveBeenCalledWith('skill.delete', expect.anything())

    await rows[0]!.find('.danger-icon').trigger('click')
    await flushPromises()
    expect(requestJson).toHaveBeenCalledWith('skill.delete', { name: 'alpha' })
    expect(wrapper.emitted('notice')?.[0]?.[0]).toContain('已删除技能')
    expect(wrapper.findAll('.settings-list-row')).toHaveLength(1)
  })

  it('imports each selected path and reports the count', async () => {
    installHaoyue(['C:/a.md', 'C:/b.zip'])
    const wrapper = await mountPanel()
    await wrapper
      .findAll('button')
      .find((node) => node.text().includes('导入技能'))!
      .trigger('click')
    await flushPromises()

    expect(state.imported).toEqual(['C:/a.md', 'C:/b.zip'])
    expect(wrapper.emitted('notice')?.[0]?.[0]).toContain('已导入 2 个')
  })

  it('shows the offline copy instead of "no skills" when disconnected', async () => {
    const wrapper = mount(SettingsSkillsPanel, {
      props: { page: 'settings', connected: false },
      global: { stubs: { OfficialSkillsPanel: true } }
    })
    await flushPromises()
    expect(wrapper.find('.empty-settings').text()).toContain('离线')
    expect(requestJson).not.toHaveBeenCalled()
  })
})
