// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import ArchivedTasksDialog from './components/ArchivedTasksDialog.vue'
import type { ProjectItem, ThreadItem } from './types'

const NOW = new Date('2026-12-01T20:00:00+08:00').getTime()

function thread(id: string, extra: Partial<ThreadItem> = {}): ThreadItem {
  return { id, title: id, updatedAt: NOW, messages: [], archived: true, ...extra }
}

const projects: ProjectItem[] = [{ id: 'p1', name: 'zunhongapp', path: 'E:\\projects\\zunhongapp' }]

function mountDialog(threads: ThreadItem[]) {
  return mount(ArchivedTasksDialog, {
    props: { open: true, projects, threads }
  })
}

describe('archived tasks', () => {
  it('groups project tasks under their project and the rest under a shared bucket', () => {
    const wrapper = mountDialog([
      thread('project-task', { projectId: 'p1', updatedAt: NOW }),
      thread('loose-task', { updatedAt: NOW - 1000 })
    ])

    const groupNames = wrapper.findAll('.archive-group-header').map((node) => node.text())
    expect(groupNames.some((text) => text.includes('zunhongapp'))).toBe(true)
    // 未绑定项目的任务与筛选器「不绑定项目」同名，不再叫「任务」。
    expect(groupNames.some((text) => text.includes('不绑定项目'))).toBe(true)
  })

  it('never lists live tasks and restores the archived one it was asked to', async () => {
    const wrapper = mountDialog([
      thread('archived-task'),
      thread('live-task', { archived: false })
    ])

    expect(wrapper.text()).toContain('archived-task')
    expect(wrapper.text()).not.toContain('live-task')

    const restore = wrapper.findAll('.archive-task-row button').find((button) => button.text().includes('恢复任务'))
    await restore!.trigger('click')
    expect(wrapper.emitted('restoreTask')?.[0]?.[0]).toMatchObject({ id: 'archived-task' })
  })

  it('reports an empty archive instead of an empty list', () => {
    const wrapper = mountDialog([])
    expect(wrapper.text()).toContain('还没有已归档任务')
  })

  it('offers a batch restore next to the batch delete', async () => {
    const wrapper = mountDialog([thread('a'), thread('b')])

    const restoreAll = wrapper.find('.archive-restore-all')
    expect(restoreAll.text()).toContain('全部恢复')
    await restoreAll.trigger('click')
    expect(wrapper.emitted('restoreAll')).toHaveLength(1)
    // 批量为 0 时两个按钮都禁用，避免空操作。
    expect(wrapper.find('.archive-delete-all').attributes('disabled')).toBeUndefined()
  })
})
