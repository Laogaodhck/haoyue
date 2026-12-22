import { computed, getCurrentInstance, onBeforeUnmount, ref, watch } from 'vue'
import { daemonRequest } from './daemon-rpc'
import { filterUnloadedHits, shouldSearchRemotely } from './sidebar-search'
import type { SessionSearchHit, ThreadItem } from './types'

export const REMOTE_SEARCH_DEBOUNCE_MS = 300

export interface SidebarSearchOptions {
  threads: () => ThreadItem[]
}

/**
 * 侧栏检索：本地过滤用的关键词，以及「本地无匹配时补搜全部会话」的远端结果。
 *
 * 远端检索按 session.search 拉取（含归档与未加载项目），再把已加载会话的命中
 * 过滤掉——那些已经由本地列表展示。键入 2 字以上才发请求，300ms 防抖，并丢掉
 * 过期响应（seq 比对）。
 */
export function useSidebarSearch(options: SidebarSearchOptions) {
  const searching = ref(false)
  const query = ref('')

  const normalizedQuery = computed(() => query.value.trim().toLocaleLowerCase())

  const remoteHits = ref<SessionSearchHit[]>([])
  const remoteSearching = ref(false)
  const remoteError = ref('')
  let remoteSearchSeq = 0
  let remoteSearchTimer: ReturnType<typeof setTimeout> | undefined

  function clearRemoteSearch(): void {
    remoteSearchSeq += 1
    remoteHits.value = []
    remoteSearching.value = false
    remoteError.value = ''
  }

  async function runRemoteSearch(term: string): Promise<void> {
    const seq = ++remoteSearchSeq
    remoteSearching.value = true
    remoteError.value = ''
    try {
      const response = await daemonRequest('session.search', {
        query: term,
        limit: 20,
        includeArchived: true,
        all: true
      })
      if (seq !== remoteSearchSeq) return
      const hits = JSON.parse(response.data) as SessionSearchHit[]
      const knownSessionIds = new Set(
        options
          .threads()
          .map((thread) => thread.sessionId)
          .filter((id): id is string => Boolean(id))
      )
      remoteHits.value = filterUnloadedHits(hits, knownSessionIds)
    } catch (error) {
      if (seq !== remoteSearchSeq) return
      remoteHits.value = []
      remoteError.value = error instanceof Error ? error.message : String(error)
    } finally {
      if (seq === remoteSearchSeq) remoteSearching.value = false
    }
  }

  watch(normalizedQuery, (value) => {
    if (remoteSearchTimer) clearTimeout(remoteSearchTimer)
    if (!shouldSearchRemotely(value)) {
      clearRemoteSearch()
      return
    }
    remoteSearchTimer = setTimeout(() => void runRemoteSearch(value), REMOTE_SEARCH_DEBOUNCE_MS)
  })

  function dispose(): void {
    if (remoteSearchTimer) clearTimeout(remoteSearchTimer)
    remoteSearchTimer = undefined
  }

  // 组件卸载时自动清定时器；纯组合式测试可直接调 dispose()。
  if (getCurrentInstance()) onBeforeUnmount(dispose)

  return {
    searching,
    query,
    normalizedQuery,
    remoteHits,
    remoteSearching,
    remoteError,
    runRemoteSearch,
    clearRemoteSearch,
    dispose
  }
}
