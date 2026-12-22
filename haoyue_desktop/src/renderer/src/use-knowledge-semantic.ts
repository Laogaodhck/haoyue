import { computed, ref } from 'vue'
import { type KnowledgeLinks, type SemanticBuildPayload, type SemanticState } from './knowledge-types'

/// 语义索引面板：状态来自 knowledge.semantic.status，建索引按批循环调用
/// knowledge.semantic.build。整库靠逐批推进，因此循环与取消标记都留在这里。

/**
 * 单批嵌入条数。取小值是因为一次 RPC 只嵌这一批：本地 GGUF 首次调用还要把权重读进内存，
 * 批次越小越不容易顶穿单次请求超时；整库靠循环逐批推进。
 */
const BUILD_BATCH = 16
const BUILD_TIMEOUT_MS = 300_000
/** 防呆上限：正常库里 pending 会在远少于这个轮次内清零。 */
const BUILD_MAX_ROUNDS = 2_000

export function useKnowledgeSemantic(links: KnowledgeLinks) {
  const semantic = ref<SemanticState | null>(null)
  const indexing = ref(false)
  const indexProgress = ref('')

  let buildCancelled = false

  const semanticEnabled = computed(() => semantic.value?.enabled === true)
  const semanticPending = computed(() => semantic.value?.pending ?? 0)

  /** 语义通道的可读写状态：未启用时直接给出原因，启用时给出覆盖进度。 */
  const semanticLabel = computed(() => {
    const status = semantic.value
    if (!status) return '语义索引状态未知'
    if (!status.enabled) return '语义检索未启用'
    if (status.pending > 0)
      return `语义检索已启用 · 已嵌入 ${status.embedded}/${status.total}，${status.pending} 条待建`
    return `语义检索已启用 · ${status.total} 条已全部嵌入`
  })

  /** 为什么不是语义排序：未启用的原因（配置）优先，其次是本次检索的失败原因。 */
  const semanticDetail = computed(() => {
    const status = semantic.value
    if (!status) return ''
    return status.error || (status.enabled ? '' : status.reason) || ''
  })

  /** 未启用或已全部嵌入时不给点：按钮亮着却必然失败，不如让用户先读原因。 */
  const semanticBuildBlocked = computed(() => indexing.value || !semanticEnabled.value || semanticPending.value === 0)

  const semanticBuildTitle = computed(() => {
    if (indexing.value) return '正在分批建立语义索引'
    if (!semanticEnabled.value) return semanticDetail.value || '语义检索未启用'
    return '把剩余条目分批嵌入，直到待建数为 0'
  })

  /** 语义索引状态是辅助视图：读取失败静默降级为 null，不打断主列表。 */
  async function loadSemantic(): Promise<void> {
    try {
      semantic.value = await links.requestJson<SemanticState>('knowledge.semantic.status', links.scopeParams())
    } catch {
      semantic.value = null
    }
  }

  async function buildIndex(): Promise<void> {
    if (semanticBuildBlocked.value) return
    indexing.value = true
    buildCancelled = false
    links.fail('')
    const params = { ...links.scopeParams(), batch: BUILD_BATCH }
    let embeddedThisRun = 0
    try {
      for (let round = 0; round < BUILD_MAX_ROUNDS; round++) {
        const result = await links.requestJsonWithTimeout<SemanticBuildPayload>(
          'knowledge.semantic.build',
          params,
          BUILD_TIMEOUT_MS
        )
        embeddedThisRun += result.embedded
        if (result.error) {
          links.fail(`语义索引中断（本次已嵌入 ${embeddedThisRun} 条）：${result.error}`)
          break
        }
        indexProgress.value = `已嵌入 ${result.total - result.pending} / ${result.total} 条`
        if (result.pending <= 0) {
          links.say(
            embeddedThisRun > 0
              ? `语义索引已建完，本次新增 ${embeddedThisRun} 条向量`
              : '语义索引已是完整状态，无需重建'
          )
          break
        }
        if (result.embedded === 0) {
          // 一批里一条都没嵌上、又没给出错误：继续循环只会原地打转。
          links.fail(`语义索引未能推进，仍有 ${result.pending} 条待建`)
          break
        }
        if (buildCancelled) break
      }
    } catch (reason) {
      links.fail(reason)
    } finally {
      indexProgress.value = ''
      indexing.value = false
      await loadSemantic()
    }
  }

  /** 关页面即停掉在跑的建索引循环；daemon 那一批仍会跑完，但不再续下一批。 */
  function cancelBuild(): void {
    buildCancelled = true
  }

  function reset(): void {
    semantic.value = null
    indexProgress.value = ''
  }

  return {
    semantic,
    indexing,
    indexProgress,
    semanticEnabled,
    semanticPending,
    semanticLabel,
    semanticDetail,
    semanticBuildBlocked,
    semanticBuildTitle,
    loadSemantic,
    buildIndex,
    cancelBuild,
    reset
  }
}
