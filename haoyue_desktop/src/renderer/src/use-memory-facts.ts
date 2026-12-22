import { ref } from 'vue'
import { confirmAction } from './confirmation'
import { requestJson } from './daemon-json'

/**
 * 事实库：记忆页签的「长期事实」列表与仲裁操作。
 *
 * 事实只在记忆页签出现，读写都走 `facts.*`；从整页组件下沉后，模板仍由 RulesMemoryDialog
 * 持有，样式与布局不变，这里只负责状态与动作。
 */
interface FactEntry {
  id: string
  content: string
  topic: string | null
  source: 'user' | 'agent'
  confidence: number
  createdAt: string
  expiresAt: string | null
  supersededBy: string | null
  supersededAt: string | null
  pinned: boolean
  sourceSessionId: string | null
  kind: 'auto' | 'manual'
  confirmed: boolean
}

interface FactConflict {
  topic: string | null
  keptId: string
  keptContent: string
  replacedIds: string[]
  replacedContents: string[]
  at: string
}

interface FactsPayload {
  workspace: string
  activeCount: number
  capacity: number
  facts: FactEntry[]
  conflicts: FactConflict[]
  entry?: FactEntry
  superseded?: FactEntry[]
}

export function useMemoryFacts() {
  const facts = ref<FactEntry[]>([])
  const factConflicts = ref<FactConflict[]>([])
  const factsLoading = ref(false)
  const factsError = ref('')
  const factEditing = ref<Partial<FactEntry> | null>(null)
  const factSaving = ref(false)
  const factNotice = ref('')
  const factUndoId = ref('')

  async function loadFacts(): Promise<void> {
    factsLoading.value = true
    factsError.value = ''
    try {
      const payload = await requestJson<FactsPayload>('facts.list')
      facts.value = payload.facts
      factConflicts.value = payload.conflicts
    } catch (reason) {
      factsError.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      factsLoading.value = false
    }
  }

  function beginFactCreate(): void {
    factsError.value = ''
    factEditing.value = { content: '', topic: '', confidence: 0.9, pinned: false }
  }

  function beginFactEdit(fact: FactEntry): void {
    factsError.value = ''
    factEditing.value = { ...fact }
  }

  function cancelFactEdit(): void {
    factEditing.value = null
    factsError.value = ''
  }

  async function saveFact(): Promise<void> {
    const draft = factEditing.value
    if (!draft || factSaving.value) return
    if (!draft.content?.trim()) {
      factsError.value = '事实内容不能为空'
      return
    }
    factSaving.value = true
    factsError.value = ''
    factNotice.value = ''
    try {
      const payload = draft.id
        ? await requestJson<FactsPayload>('facts.update', {
            id: draft.id,
            content: draft.content,
            topic: draft.topic || undefined,
            confidence: draft.confidence,
            pinned: draft.pinned
          })
        : await requestJson<FactsPayload>('facts.add', {
            content: draft.content,
            topic: draft.topic || undefined,
            confidence: draft.confidence
          })
      facts.value = payload.facts
      factConflicts.value = payload.conflicts
      factEditing.value = null
      const superseded = payload.superseded ?? []
      if (superseded.length > 0) {
        factUndoId.value = payload.entry?.id ?? ''
        factNotice.value = `已用新事实取代 ${superseded.length} 条旧事实：${superseded
          .map((item) => item.content)
          .join('；')}`
      } else {
        factUndoId.value = ''
        factNotice.value = '事实已保存'
      }
    } catch (reason) {
      factsError.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      factSaving.value = false
    }
  }

  async function toggleFactPin(fact: FactEntry): Promise<void> {
    await runFactAction('facts.pin', { id: fact.id, pinned: !fact.pinned })
  }

  async function confirmFact(fact: FactEntry): Promise<void> {
    await runFactAction('facts.confirm', { id: fact.id, confirmed: true })
  }

  async function restoreFact(fact: FactEntry): Promise<void> {
    const confirmed = await confirmAction({
      title: '撤销这次仲裁？',
      message: `恢复旧事实「${fact.content}」，当前取代它的事实将转为失效。`,
      confirmLabel: '撤销仲裁'
    })
    if (!confirmed) return
    await runFactAction('facts.restore', { id: fact.id })
  }

  async function deleteFact(fact: FactEntry): Promise<void> {
    const confirmed = await confirmAction({
      title: '删除事实？',
      message: `「${fact.content}」将被永久删除，Agent 之后不会再记住它。`,
      confirmLabel: '删除',
      danger: true
    })
    if (!confirmed) return
    await runFactAction('facts.delete', { id: fact.id })
  }

  async function undoConsolidation(): Promise<void> {
    const group = factConflicts.value.find((item) => item.keptId === factUndoId.value)
    if (!group) {
      factUndoId.value = ''
      factNotice.value = ''
      await loadFacts()
      return
    }
    factsError.value = ''
    try {
      for (const id of group.replacedIds) {
        await requestJson('facts.restore', { id })
      }
      factUndoId.value = ''
      factNotice.value = '已撤销本次自动仲裁'
      await loadFacts()
    } catch (reason) {
      factsError.value = reason instanceof Error ? reason.message : String(reason)
    }
  }

  async function runFactAction(method: string, params: Record<string, unknown>): Promise<void> {
    factsError.value = ''
    try {
      const payload = await requestJson<FactsPayload>(method, params)
      facts.value = payload.facts
      factConflicts.value = payload.conflicts
      factNotice.value = ''
      factUndoId.value = ''
    } catch (reason) {
      factsError.value = reason instanceof Error ? reason.message : String(reason)
    }
  }

  function factState(fact: FactEntry): string {
    if (fact.supersededBy) return '已被取代'
    if (fact.expiresAt && new Date(fact.expiresAt).getTime() < Date.now()) return '已过期'
    if (fact.kind === 'auto' && !fact.confirmed) return '待确认'
    return '生效中'
  }

  /** 重新打开整页时清掉上一次的编辑态与提示，列表由 loadFacts 重新拉取。 */
  function resetFactsUi(): void {
    factEditing.value = null
    factsError.value = ''
    factNotice.value = ''
    factUndoId.value = ''
  }

  return {
    facts,
    factConflicts,
    factsLoading,
    factsError,
    factEditing,
    factSaving,
    factNotice,
    factUndoId,
    loadFacts,
    beginFactCreate,
    beginFactEdit,
    cancelFactEdit,
    saveFact,
    toggleFactPin,
    confirmFact,
    restoreFact,
    deleteFact,
    undoConsolidation,
    factState,
    resetFactsUi
  }
}
