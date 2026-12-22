import { ref } from 'vue'
import { confirmAction } from './confirmation'
import { requestJson } from './daemon-json'

/**
 * 结构化规则：规则页签里按优先级注入的 managed 规则、冲突与生效链。
 *
 * 与事实库分开成两个 composable：两者各自有编辑态与错误提示，只有「规则文件」正文
 * （content/baseline）仍由整页组件持有。
 */
export interface ManagedRule {
  id: string
  title: string
  content: string
  enabled: boolean
  priority: number
  scope: 'global' | 'workspace'
  createdAt: string
  updatedAt: string
}

interface RuleConflict {
  title: string
  globalId: string
  workspaceId: string
  winner: 'global' | 'workspace'
}

interface EffectiveRule {
  id: string
  title: string
  scope: 'global' | 'workspace'
  priority: number
}

interface RuleHit {
  ruleId: string
  title: string
  scope: string
  sessionId: string | null
  at: string
  action?: string | null
  actor?: string | null
}

interface RuleResolution {
  ruleId: string
  title: string
  action: string
  actor: string
  at: string
}

export interface ManagedRulesSnapshot {
  managed?: ManagedRule[]
  conflicts?: RuleConflict[]
  effective?: EffectiveRule[]
  hits?: RuleHit[]
  resolutions?: RuleResolution[]
}

interface ManagedRulesHooks {
  reload: () => Promise<void>
  saved: (message: string) => void
}

export function useManagedRules(hooks: ManagedRulesHooks) {
  const managedRules = ref<ManagedRule[]>([])
  const ruleConflicts = ref<RuleConflict[]>([])
  const effectiveRules = ref<EffectiveRule[]>([])
  const ruleHits = ref<RuleHit[]>([])
  const ruleResolutions = ref<RuleResolution[]>([])
  const ruleEditing = ref<ManagedRule | null>(null)
  const ruleSaving = ref(false)
  const ruleError = ref('')

  function applyRulesPayload(payload: ManagedRulesSnapshot): void {
    managedRules.value = payload.managed ?? []
    ruleConflicts.value = payload.conflicts ?? []
    effectiveRules.value = payload.effective ?? []
    ruleHits.value = payload.hits ?? []
    ruleResolutions.value = payload.resolutions ?? []
  }

  function beginRuleCreate(): void {
    ruleError.value = ''
    ruleEditing.value = {
      id: '',
      title: '',
      content: '',
      enabled: true,
      priority: 50,
      scope: 'workspace',
      createdAt: '',
      updatedAt: ''
    }
  }

  function beginRuleEdit(rule: ManagedRule): void {
    ruleError.value = ''
    ruleEditing.value = { ...rule }
  }

  function cancelRuleEdit(): void {
    ruleEditing.value = null
    ruleError.value = ''
  }

  async function saveManagedRule(): Promise<void> {
    if (!ruleEditing.value || ruleSaving.value) return
    const draft = ruleEditing.value
    if (!draft.title.trim() || !draft.content.trim()) {
      ruleError.value = '请填写规则标题与内容'
      return
    }
    ruleSaving.value = true
    ruleError.value = ''
    try {
      await requestJson('rules.save', {
        kind: 'managed',
        id: draft.id || undefined,
        title: draft.title.trim(),
        content: draft.content,
        enabled: draft.enabled,
        priority: Number(draft.priority) || 50,
        scope: draft.scope
      })
      ruleEditing.value = null
      await hooks.reload()
      hooks.saved('规则已保存，下一回合生效')
    } catch (reason) {
      ruleError.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      ruleSaving.value = false
    }
  }

  async function toggleManagedRule(rule: ManagedRule): Promise<void> {
    ruleError.value = ''
    try {
      await requestJson('rules.save', {
        kind: 'managed',
        id: rule.id,
        title: rule.title,
        content: rule.content,
        enabled: !rule.enabled,
        priority: rule.priority,
        scope: rule.scope
      })
      await hooks.reload()
    } catch (reason) {
      ruleError.value = reason instanceof Error ? reason.message : String(reason)
    }
  }

  async function resolveRuleConflict(conflict: RuleConflict, mode: 'workspace' | 'global' | 'merge'): Promise<void> {
    if (ruleSaving.value) return
    ruleSaving.value = true
    ruleError.value = ''
    try {
      await requestJson('rules.resolve', { title: conflict.title, mode })
      await hooks.reload()
      hooks.saved(mode === 'merge' ? '已合并到项目规则' : mode === 'workspace' ? '已选择项目版本' : '已选择全局版本')
    } catch (reason) {
      ruleError.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      ruleSaving.value = false
    }
  }

  async function deleteManagedRule(rule: ManagedRule): Promise<void> {
    const confirmed = await confirmAction({
      title: '删除规则？',
      message: `「${rule.title}」将被删除，下一回合起不再注入。`,
      confirmLabel: '删除',
      danger: true
    })
    if (!confirmed) return
    ruleError.value = ''
    try {
      await requestJson('rules.delete', { id: rule.id, scope: rule.scope })
      await hooks.reload()
      hooks.saved('规则已删除')
    } catch (reason) {
      ruleError.value = reason instanceof Error ? reason.message : String(reason)
    }
  }

  return {
    managedRules,
    ruleConflicts,
    effectiveRules,
    ruleHits,
    ruleResolutions,
    ruleEditing,
    ruleSaving,
    ruleError,
    applyRulesPayload,
    beginRuleCreate,
    beginRuleEdit,
    cancelRuleEdit,
    saveManagedRule,
    toggleManagedRule,
    resolveRuleConflict,
    deleteManagedRule
  }
}
