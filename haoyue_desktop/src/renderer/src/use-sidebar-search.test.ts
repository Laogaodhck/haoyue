// @vitest-environment jsdom
import { nextTick } from 'vue'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { daemonRequest } from './daemon-rpc'
import { REMOTE_SEARCH_DEBOUNCE_MS, useSidebarSearch } from './use-sidebar-search'
import type { ThreadItem } from './types'

vi.mock('./daemon-rpc', () => ({ daemonRequest: vi.fn() }))

const threads = [
  { id: 'local-1', title: '本地会话', sessionId: 'sess-local', updatedAt: 1, messages: [], projectId: undefined }
] as unknown as ThreadItem[]

const hit = (id: string, title = '命中') => ({ id, title, snippet: '片段', updatedAt: 1, projectId: null })

function setup() {
  return useSidebarSearch({ threads: () => threads })
}

beforeEach(() => {
  vi.mocked(daemonRequest).mockReset()
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('useSidebarSearch', () => {
  it('键入两个字符后防抖发起全文检索并过滤已加载会话', async () => {
    vi.mocked(daemonRequest).mockResolvedValue({
      data: JSON.stringify([hit('sess-local'), hit('sess-remote', '远端命中')])
    } as never)
    const state = setup()
    state.query.value = '  发布  '
    await nextTick()
    expect(state.normalizedQuery.value).toBe('发布')
    expect(daemonRequest).not.toHaveBeenCalled()

    vi.advanceTimersByTime(REMOTE_SEARCH_DEBOUNCE_MS)
    await vi.runAllTimersAsync()
    expect(daemonRequest).toHaveBeenCalledWith('session.search', {
      query: '发布',
      limit: 20,
      includeArchived: true,
      all: true
    })
    expect(state.remoteHits.value.map((item) => item.id)).toEqual(['sess-remote'])
    expect(state.remoteSearching.value).toBe(false)
    expect(state.remoteError.value).toBe('')
  })

  it('单字符不发请求，并把上一次结果清空', async () => {
    const state = setup()
    state.remoteHits.value = [hit('sess-remote') as never]
    state.query.value = '发'
    await nextTick()
    vi.advanceTimersByTime(REMOTE_SEARCH_DEBOUNCE_MS)
    expect(daemonRequest).not.toHaveBeenCalled()
    expect(state.remoteHits.value).toEqual([])
  })

  it('检索失败记录错误文案', async () => {
    vi.mocked(daemonRequest).mockRejectedValue(new Error('daemon 未就绪') as never)
    const state = setup()
    state.query.value = '发布'
    await nextTick()
    vi.advanceTimersByTime(REMOTE_SEARCH_DEBOUNCE_MS)
    await vi.runAllTimersAsync()
    expect(state.remoteError.value).toBe('daemon 未就绪')
    expect(state.remoteHits.value).toEqual([])
    expect(state.remoteSearching.value).toBe(false)
  })

  it('dispose 取消挂起的定时器', async () => {
    const state = setup()
    state.query.value = '发布'
    await nextTick()
    state.dispose()
    vi.advanceTimersByTime(REMOTE_SEARCH_DEBOUNCE_MS * 2)
    expect(daemonRequest).not.toHaveBeenCalled()
  })
})
