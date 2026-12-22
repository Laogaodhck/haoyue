// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import KnowledgeEntryList from './components/KnowledgeEntryList.vue'
import type { KnowledgeEntry } from './knowledge-types'

function entry(overrides: Partial<KnowledgeEntry> = {}): KnowledgeEntry {
  return {
    id: 1,
    title: '构建命令',
    content: 'pnpm build',
    tags: 'build, 偏好',
    createdAt: '2026-11-01T00:00:00Z',
    updatedAt: '2026-12-01T00:00:00Z',
    ...overrides
  }
}

function mountList(
  entries: KnowledgeEntry[],
  options: { loading?: boolean; hasQuery?: boolean; expanded?: number[] } = {}
) {
  return mount(KnowledgeEntryList, {
    props: {
      entries,
      loading: options.loading ?? false,
      hasQuery: options.hasQuery ?? false,
      expandedIds: new Set(options.expanded ?? []),
      activeNotebookId: null,
      highlight: (text: string) => text,
      formatTime: (iso: string) => iso.slice(0, 10),
      sourceIcon: () => 'span'
    }
  })
}

describe('KnowledgeEntryList', () => {
  it('首次加载显示加载态，空列表显示引导文案', () => {
    expect(mountList([], { loading: true }).text()).toContain('正在加载知识')
    expect(mountList([]).text()).toContain('暂无知识条目')
  })

  it('有检索词时空态换成「没有匹配的知识」', () => {
    expect(mountList([], { hasQuery: true }).text()).toContain('没有匹配的知识')
  })

  it('标签点击发出精确筛选事件，不触发展开', async () => {
    const wrapper = mountList([entry()])
    const tag = wrapper.findAll('button.knowledge-tag')[0]!
    await tag.trigger('click')
    expect(wrapper.emitted('filterTag')?.[0]).toEqual(['build'])
    expect(wrapper.emitted('toggle')).toBeUndefined()
  })

  it('展开态显示创建时间与字数，折叠态只显示更新时间', async () => {
    const collapsed = mountList([entry()])
    expect(collapsed.text()).toContain('更新于 2026-12-01')
    expect(collapsed.text()).not.toContain('创建于')
    expect(collapsed.find('p').classes()).toContain('clamped')

    const expanded = mountList([entry()], { expanded: [1] })
    expect(expanded.text()).toContain('创建于 2026-11-01')
    expect(expanded.text()).toContain('10 字')
    expect(expanded.find('p').classes()).not.toContain('clamped')
  })

  it('编辑与删除分别抛出对应条目，行点击只切展开', async () => {
    const wrapper = mountList([entry({ id: 5 })])
    const actions = wrapper.findAll('.knowledge-row-actions button')
    await actions[0]!.trigger('click')
    await actions[1]!.trigger('click')
    expect(wrapper.emitted('edit')?.[0]?.[0]).toMatchObject({ id: 5 })
    expect(wrapper.emitted('remove')?.[0]?.[0]).toMatchObject({ id: 5 })

    await wrapper.find('.knowledge-main').trigger('click')
    expect(wrapper.emitted('toggle')?.[0]).toEqual([5])
  })
})
