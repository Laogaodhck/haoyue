// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { ref } from 'vue'
import type { KnowledgeEntry, KnowledgeLinks } from './knowledge-types'
import { splitEntryTags, useKnowledgeEntries } from './use-knowledge-entries'

vi.mock('./confirmation', () => ({ confirmAction: vi.fn(async () => true) }))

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

function setup(initial: KnowledgeEntry[] = [], open = true) {
  const payloads: Record<string, unknown> = {
    'knowledge.list': { workspace: 'haoyue', isGlobal: false, count: initial.length, entries: initial },
    'knowledge.retrieve': { workspace: 'haoyue', isGlobal: false, count: initial.length, entries: initial },
    'knowledge.tags': { tags: [{ tag: 'build', count: 1 }] },
    'knowledge.save': { workspace: 'haoyue', isGlobal: false, count: 1, entries: [] },
    'knowledge.delete': { workspace: 'haoyue', isGlobal: false, count: 0, entries: [] }
  }
  const links: KnowledgeLinks = {
    scopeParams: () => ({}),
    requestJson: vi.fn(async (method: string) => (payloads[method] ?? {}) as never),
    requestJsonWithTimeout: vi.fn(async () => ({}) as never),
    fail: vi.fn(),
    say: vi.fn(),
    loadEntries: vi.fn(async () => undefined),
    loadTags: vi.fn(async () => undefined),
    loadNotebooks: vi.fn(async () => undefined),
    loadSources: vi.fn(async () => undefined),
    loadSemantic: vi.fn(async () => undefined),
    reloadAfterWrite: vi.fn(async () => undefined)
  }
  const activeNotebookId = ref<number | null>(null)
  const scope = ref<'workspace' | 'global'>('workspace')
  const api = useKnowledgeEntries(links, {
    open: () => open,
    scope,
    activeNotebookId,
    onSemantic: vi.fn()
  })
  return { ...api, links, activeNotebookId, payloads }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('useKnowledgeEntries', () => {
  it('无检索词走 knowledge.list，有检索词走 knowledge.retrieve 并限 50 条', async () => {
    const api = setup([entry()], false)
    await api.loadEntries()
    expect(api.links.requestJson).toHaveBeenLastCalledWith('knowledge.list', {})

    api.query.value = '构建'
    await api.loadEntries()
    expect(api.links.requestJson).toHaveBeenLastCalledWith('knowledge.retrieve', {
      query: '构建',
      limit: 50
    })
  })

  it('标签筛选是精确参数，再点一次取消筛选', async () => {
    const api = setup([entry()])
    await api.toggleTag('build')
    expect(api.activeTag.value).toBe('build')
    expect(api.links.requestJson).toHaveBeenLastCalledWith('knowledge.list', { tag: 'build' })

    await api.toggleTag('build')
    expect(api.activeTag.value).toBe('')
    expect(api.links.requestJson).toHaveBeenLastCalledWith('knowledge.list', {})
  })

  it('排序支持标题与创建时间，默认保持服务端更新时间顺序', () => {
    const api = setup()
    api.entries.value = [
      entry({ id: 1, title: 'B', createdAt: '2026-01-01', updatedAt: '2026-03-01' }),
      entry({ id: 2, title: 'A', createdAt: '2026-02-01', updatedAt: '2026-01-01' })
    ]
    expect(api.sortedEntries.value.map((item) => item.id)).toEqual([1, 2])

    api.sort.value = 'title'
    expect(api.sortedEntries.value.map((item) => item.id)).toEqual([2, 1])

    api.sort.value = 'created'
    expect(api.sortedEntries.value.map((item) => item.id)).toEqual([2, 1])
  })

  it('startEdit 填入草稿并展开该条，startCreate 清空草稿', () => {
    const api = setup([entry()])
    api.startEdit(entry({ id: 7, title: '标题', content: '正文', tags: 'a,b' }))
    expect(api.editingId.value).toBe(7)
    expect(api.draft.value).toEqual({ title: '标题', content: '正文', tags: 'a,b' })
    expect(api.expandedIds.value.has(7)).toBe(true)

    api.cancelEdit()
    api.startCreate()
    expect(api.editingId.value).toBeNull()
    expect(api.draft.value).toEqual({ title: '', content: '', tags: '' })
  })

  it('新增时带 notebookId，编辑时带 id 且不带 notebookId', async () => {
    const api = setup()
    api.activeNotebookId.value = 3

    api.startCreate()
    await api.saveForm({ title: ' 新条目 ', content: ' 内容 ', tags: ' x ' })
    expect(api.links.requestJson).toHaveBeenLastCalledWith('knowledge.save', {
      notebookId: 3,
      title: '新条目',
      content: '内容',
      tags: 'x'
    })

    api.startEdit(entry({ id: 9 }))
    await api.saveForm({ title: '改名', content: '正文', tags: '' })
    expect(api.links.requestJson).toHaveBeenLastCalledWith('knowledge.save', {
      id: 9,
      title: '改名',
      content: '正文'
    })
  })

  it('空标题或超长内容不发保存请求', async () => {
    const api = setup()
    api.startCreate()
    await api.saveForm({ title: '   ', content: '正文', tags: '' })
    await api.saveForm({ title: '标题', content: 'x'.repeat(8001), tags: '' })
    expect(api.links.requestJson).not.toHaveBeenCalledWith('knowledge.save', expect.anything())
  })

  it('删除被筛标签的最后一条后清掉筛选', async () => {
    const api = setup([entry()])
    api.tagCounts.value = []
    api.activeTag.value = 'build'

    await api.removeEntry(entry())
    expect(api.links.requestJson).toHaveBeenCalledWith('knowledge.delete', { id: 1 })
    expect(api.activeTag.value).toBe('')
    expect(api.links.requestJson).toHaveBeenLastCalledWith('knowledge.list', {})
  })

  it('高亮先转义再包 mark，标签串支持中英文分隔符', () => {
    const api = setup()
    api.query.value = 'script'
    expect(api.highlightHtml('<script>'))
      .toBe('&lt;<mark>script</mark>&gt;')
    expect(splitEntryTags('a, b，c；d')).toEqual(['a', 'b', 'c', 'd'])
  })

  it('写入后清空检索词以回到完整列表', async () => {
    const api = setup()
    api.query.value = '构建'
    await api.reloadAfterWrite()
    expect(api.query.value).toBe('')
    expect(api.links.requestJson).not.toHaveBeenCalled()
  })
})

