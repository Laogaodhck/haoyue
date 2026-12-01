// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import WelcomeEmpty from './components/WelcomeEmpty.vue'
import type { ProjectItem } from './types'

const project: ProjectItem = { id: 'p1', name: 'zunhongapp', path: 'E:\\projects\\zunhongapp' }

function mountWelcome(overrides: { daemonConnected?: boolean } = {}) {
  return mount(WelcomeEmpty, {
    props: {
      project,
      showBindAction: false,
      daemonConnected: overrides.daemonConnected ?? false
    }
  })
}

describe('welcome page', () => {
  it('shows the assistant identity, the project path and no starter cards', () => {
    const wrapper = mountWelcome()
    const text = wrapper.text()

    expect(text).toContain('你好，我是浩玥')
    expect(text).toContain('zunhongapp')
    // 2026-12-01 起欢迎页不再放「探索代码 / 构建新功能 / 审查代码 / 修复问题」四张推荐卡。
    for (const removed of ['探索并理解代码', '构建新功能', '审查代码并提出修改建议', '修复问题和失败']) {
      expect(text).not.toContain(removed)
    }
  })

  it('routes every quick entry to its own panel', async () => {
    const wrapper = mountWelcome()
    const chips = wrapper.findAll('.welcome-chip')
    expect(chips.map((chip) => chip.text())).toEqual(['扩展与插件', '知识库', '计划任务', '已归档'])

    const events = ['openExtensions', 'openKnowledge', 'openScheduledTasks', 'openArchived']
    for (const [index, event] of events.entries()) {
      await chips[index]!.trigger('click')
      expect(wrapper.emitted(event)).toHaveLength(1)
    }
  })

  it('offers the bind-workspace action for unbound tasks', async () => {
    const wrapper = mount(WelcomeEmpty, {
      props: { showBindAction: true, daemonConnected: false }
    })

    expect(wrapper.text()).toContain('未绑定工作目录')
    await wrapper.find('.empty-state-action').trigger('click')
    expect(wrapper.emitted('openWorkspace')).toHaveLength(1)
  })
})
