// @vitest-environment jsdom
import { mount } from '@vue/test-utils'
import { describe, expect, it } from 'vitest'
import KnowledgeEntryForm from './components/KnowledgeEntryForm.vue'

function mountForm(draft = { title: '', content: '', tags: '' }, editingId: number | null = null) {
  return mount(KnowledgeEntryForm, {
    props: { draft, editingId, notebookName: '部署笔记', saving: false }
  })
}

describe('KnowledgeEntryForm', () => {
  it('新增时标题带笔记本去向，编辑时显示条目 id', async () => {
    expect(mountForm().text()).toContain('新增知识 → 部署笔记')

    const editing = mountForm({ title: '标题', content: '正文', tags: '' }, 12)
    expect(editing.text()).toContain('编辑知识 #12')

    await editing.setProps({ draft: { title: '标题', content: '正文', tags: '' } })
  })

  it('标题或正文为空时保存按钮禁用', async () => {
    const wrapper = mountForm()
    const save = wrapper.findAll('button').find((button) => button.text().includes('保存'))!
    expect(save.attributes('disabled')).toBeDefined()

    await wrapper.find('input').setValue('标题')
    const content = wrapper.find('textarea')
    await content.setValue('正文')
    const saveAfter = wrapper.findAll('button').find((button) => button.text().includes('保存'))!
    expect(saveAfter.attributes('disabled')).toBeUndefined()
  })

  it('提交时把本地草稿整份交回页面，不在子组件里调请求', async () => {
    const wrapper = mountForm()
    await wrapper.find('input').setValue(' 部署命令 ')
    await wrapper.find('textarea').setValue('pnpm build')
    await wrapper.findAll('input')[1]!.setValue('build, 部署')
    await wrapper.find('form').trigger('submit')

    expect(wrapper.emitted('save')?.[0]?.[0]).toEqual({
      title: ' 部署命令 ',
      content: 'pnpm build',
      tags: 'build, 部署'
    })
  })

  it('draft 换引用时重置本地副本（新增与编辑互不串味）', async () => {
    const wrapper = mountForm({ title: '旧标题', content: '旧正文', tags: 'a' }, 3)
    expect((wrapper.find('input').element as HTMLInputElement).value).toBe('旧标题')

    await wrapper.setProps({ draft: { title: '新标题', content: '新正文', tags: 'b' }, editingId: null })
    expect((wrapper.find('input').element as HTMLInputElement).value).toBe('新标题')
    expect((wrapper.find('textarea').element as HTMLTextAreaElement).value).toBe('新正文')
  })

  it('取消按钮只发 cancel，不提交', async () => {
    const wrapper = mountForm()
    const cancel = wrapper.findAll('button').find((button) => button.text() === '取消')!
    await cancel.trigger('click')
    expect(wrapper.emitted('cancel')).toHaveLength(1)
    expect(wrapper.emitted('save')).toBeUndefined()
  })

  it('字数超限时计数器标红且不可保存', async () => {
    const wrapper = mountForm({ title: '标题', content: 'x'.repeat(8001), tags: '' })
    expect(wrapper.find('.knowledge-counter').classes()).toContain('over')
    const save = wrapper.findAll('button').find((button) => button.text().includes('保存'))!
    expect(save.attributes('disabled')).toBeDefined()
  })
})
