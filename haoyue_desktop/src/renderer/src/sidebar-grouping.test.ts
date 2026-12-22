// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import Sidebar from './components/Sidebar.vue'
import { daemonRequest } from './daemon-rpc'
import type { ProjectItem, ThreadItem } from './types'

// 侧栏挂载时会拉后台任务列表；测试只关心分组渲染，返回空列表即可。
vi.mock('./daemon-rpc', () => ({
  daemonRequest: vi.fn(async () => ({ data: '[]' }))
}))

const NOW = new Date('2026-12-01T20:00:00+08:00').getTime()

function thread(id: string, extra: Partial<ThreadItem> = {}): ThreadItem {
  return { id, title: id, updatedAt: NOW, messages: [], ...extra }
}

const projects: ProjectItem[] = [{ id: 'p1', name: 'zunhongapp', path: 'E:\\projects\\zunhongapp' }]
const threads: ThreadItem[] = [thread('project-task', { projectId: 'p1' }), thread('loose-task')]

function mountSidebar() {
  return mount(Sidebar, {
    props: { projects, threads, activeThreadId: 'loose-task', version: '1.3.35' },
    attachTo: document.body
  })
}

beforeEach(() => {
  localStorage.clear()
  // Sidebar 在 onMounted 里订阅 daemon 事件，jsdom 下没有 preload，补一个空壳。
  ;(window as unknown as { haoyue: unknown }).haoyue = {
    daemon: { onEvent: () => () => {}, onState: () => () => {} }
  }
})

describe('sidebar grouping', () => {
  it('keeps project tasks out of the time groups', () => {
    localStorage.setItem('haoyue-sidebar-view', 'time')
    const wrapper = mountSidebar()

    const timeText = wrapper
      .findAll('.session-time-group')
      .map((node) => node.text())
      .join('|')
    expect(timeText).toContain('loose-task')
    expect(timeText).not.toContain('project-task')

    wrapper.unmount()
  })

  it('lists project tasks only under their project folder', async () => {
    const wrapper = mountSidebar()

    expect(wrapper.find('.task-list').text()).toContain('loose-task')
    expect(wrapper.find('.task-list').text()).not.toContain('project-task')

    // 项目默认展开：任务只出现在项目文件夹节点下。
    expect(wrapper.find('.project-tasks').text()).toContain('project-task')

    // 折叠后任务跟着项目一起收起，不会回到顶部任务区。
    await wrapper.find('.project-row').trigger('click')
    expect(wrapper.find('.project-tasks').exists()).toBe(false)

    wrapper.unmount()
  })
})

describe('sidebar search', () => {
  it('explains an empty result and can clear the query from the hint', async () => {
    const wrapper = mountSidebar()

    await wrapper.find('.sidebar-brand-row .icon-button').trigger('click')
    const input = wrapper.find('.sidebar-search input')
    await input.setValue('nothing-matches')

    expect(wrapper.text()).toContain('没有匹配「nothing-matches」的任务')
    await wrapper.find('.project-empty .link-button').trigger('click')
    expect(wrapper.text()).not.toContain('没有匹配')
    expect((wrapper.find('.sidebar-search input').element as HTMLInputElement).value).toBe('')

    wrapper.unmount()
  })

  it('shows remote hits for sessions that are not loaded locally', async () => {
    vi.mocked(daemonRequest).mockImplementation((async (method: string) => {
      if (method === 'session.search') {
        return {
          data: JSON.stringify([
            { id: 'sess-remote', title: '上个月的发布说明', snippet: '12 附件核对', updatedAt: NOW },
            { id: 'sess-loaded', title: '已加载会话', snippet: '本地有', updatedAt: NOW }
          ])
        }
      }
      return { data: '[]' }
    }) as never)

    const wrapper = mount(Sidebar, {
      props: {
        projects: [],
        threads: [thread('local-loaded', { sessionId: 'sess-loaded' })],
        activeThreadId: 'local-loaded',
        version: '1.3.46'
      },
      attachTo: document.body
    })
    await wrapper.find('.sidebar-brand-row .icon-button').trigger('click')
    await wrapper.find('.sidebar-search input').setValue('发布')
    // 远端检索有 300ms 防抖，等结果渲染出来再断言。
    await vi.waitFor(
      () => {
        expect(wrapper.find('.search-results-section').text()).toContain('上个月的发布说明')
      },
      { timeout: 3000 }
    )

    const section = wrapper.find('.search-results-section')
    expect(section.text()).not.toContain('已加载会话')
    expect(daemonRequest).toHaveBeenCalledWith('session.search', expect.objectContaining({ query: '发布', all: true }))

    wrapper.unmount()
  })
})

describe('sidebar background tasks', () => {
  it('cancels the running background task instead of the bare thread', async () => {
    vi.mocked(daemonRequest).mockImplementation((async (method: string) => {
      if (method === 'task.list') {
        return {
          data: JSON.stringify([
            { id: 'task-9', status: 'running', sessionId: 'sess-live', createdAt: '2026-12-01T19:00:00+08:00' }
          ])
        }
      }
      return { data: '[]' }
    }) as never)

    const wrapper = mount(Sidebar, {
      props: {
        projects: [],
        threads: [thread('live', { sessionId: 'sess-live', running: true })],
        activeThreadId: 'live',
        version: '1.3.46'
      },
      attachTo: document.body
    })
    await new Promise((resolve) => setTimeout(resolve, 0))
    await wrapper.vm.$nextTick()

    await vi.waitFor(
      () => {
        expect(wrapper.find('.row-cancel-button').exists()).toBe(true)
      },
      { timeout: 3000 }
    )
    await wrapper.find('.row-cancel-button').trigger('click')
    expect(daemonRequest).toHaveBeenCalledWith('task.cancel', { id: 'task-9' })
    expect(wrapper.emitted('cancelTask')).toBeUndefined()

    wrapper.unmount()
  })
})

describe('sidebar project menu', () => {
  it('creates a task bound to the project', async () => {
    const wrapper = mountSidebar()

    await wrapper.find('.project-group .row-menu-button').trigger('click')
    const menuButtons = wrapper.findAll('.project-menu button')
    const createButton = menuButtons.find((button) => button.text().includes('在此项目中新建任务'))
    expect(createButton).toBeTruthy()

    await createButton!.trigger('click')
    expect(wrapper.emitted('newTask')).toEqual([['p1']])

    wrapper.unmount()
  })
})
