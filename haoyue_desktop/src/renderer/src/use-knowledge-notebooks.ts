import { computed, reactive, ref } from 'vue'
import { confirmAction } from './confirmation'
import { type KnowledgeLinks, type KnowledgeNotebook, type NotebooksPayload, errorText } from './knowledge-types'

/// 笔记本侧栏：列表、当前选中项与新建/重命名/删除。删除笔记本会带走它的来源与条目，
/// 所以确认文案里把两类数量都报出来；删掉的正好是选中项时由页面把浏览状态一并复位。

export interface NotebookHooks {
  /** 删除的笔记本正好是当前选中项：页面需要清空来源预览等浏览状态并重载。 */
  onActiveRemoved: () => Promise<void>
}

export function useKnowledgeNotebooks(links: KnowledgeLinks, hooks: NotebookHooks) {
  const notebooks = ref<KnowledgeNotebook[]>([])
  const activeNotebookId = ref<number | null>(null)
  const showForm = ref(false)
  const editingId = ref<number | null>(null)
  const saving = ref(false)
  const form = reactive({ name: '', description: '' })

  const activeNotebook = computed(() =>
    activeNotebookId.value === null
      ? null
      : (notebooks.value.find((notebook) => notebook.id === activeNotebookId.value) ?? null)
  )

  const totalEntries = computed(() => notebooks.value.reduce((sum, notebook) => sum + notebook.entryCount, 0))

  async function loadNotebooks(): Promise<void> {
    try {
      const payload = await links.requestJson<NotebooksPayload>('knowledge.notebook.list', links.scopeParams())
      notebooks.value = payload.notebooks
    } catch {
      notebooks.value = []
    }
  }

  function startCreate(): void {
    editingId.value = null
    showForm.value = true
    form.name = ''
    form.description = ''
  }

  function startRename(notebook: KnowledgeNotebook): void {
    editingId.value = notebook.id
    showForm.value = true
    form.name = notebook.name
    form.description = notebook.description ?? ''
  }

  function cancelForm(): void {
    showForm.value = false
    editingId.value = null
  }

  async function saveForm(): Promise<void> {
    if (saving.value || !form.name.trim()) return
    saving.value = true
    links.fail('')
    try {
      const payload = await links.requestJson<NotebooksPayload>('knowledge.notebook.save', {
        ...links.scopeParams(),
        name: form.name.trim(),
        ...(form.description.trim() ? { description: form.description.trim() } : {}),
        ...(editingId.value !== null ? { id: editingId.value } : {})
      })
      notebooks.value = payload.notebooks
      links.say(editingId.value !== null ? '笔记本已更新' : `笔记本「${form.name.trim()}」已创建`)
      showForm.value = false
      editingId.value = null
    } catch (reason) {
      links.fail(errorText(reason))
    } finally {
      saving.value = false
    }
  }

  async function remove(notebook: KnowledgeNotebook): Promise<void> {
    const confirmed = await confirmAction({
      title: '删除笔记本',
      message: `确定删除「${notebook.name}」？其中的 ${notebook.sourceCount} 个来源与 ${notebook.entryCount} 条知识将一并删除。`,
      confirmLabel: '删除',
      danger: true
    })
    if (!confirmed) return
    links.fail('')
    try {
      const payload = await links.requestJson<NotebooksPayload>('knowledge.notebook.delete', {
        ...links.scopeParams(),
        id: notebook.id
      })
      notebooks.value = payload.notebooks
      if (activeNotebookId.value === notebook.id) {
        activeNotebookId.value = null
        await hooks.onActiveRemoved()
      }
      links.say(`笔记本「${notebook.name}」已删除`)
    } catch (reason) {
      links.fail(errorText(reason))
    }
  }

  function setActive(id: number | null): void {
    activeNotebookId.value = id
  }

  function reset(): void {
    notebooks.value = []
    activeNotebookId.value = null
    showForm.value = false
    editingId.value = null
    form.name = ''
    form.description = ''
  }

  return {
    notebooks,
    activeNotebookId,
    activeNotebook,
    totalEntries,
    showForm,
    editingId,
    saving,
    form,
    loadNotebooks,
    startCreate,
    startRename,
    cancelForm,
    saveForm,
    remove,
    setActive,
    reset
  }
}
