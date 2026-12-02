import { computed, ref } from 'vue'
import { confirmAction } from './confirmation'
import { type KnowledgeLinks, type SynonymsPayload, errorText } from './knowledge-types'

/// 同义词表编辑器：读取/保存 ~/.haoyue/knowledge/synonyms.txt，保存后检索立即生效。
/// 面板开关、脏检查与关页确认都在这里，页面只负责 Esc 分层的顺序。

export function useKnowledgeSynonyms(links: KnowledgeLinks) {
  const show = ref(false)
  const path = ref('')
  const content = ref('')
  const baseline = ref('')
  const saving = ref(false)

  const dirty = computed(() => content.value !== baseline.value)

  async function toggle(): Promise<void> {
    if (show.value) {
      await close()
      return
    }
    links.fail('')
    try {
      const payload = await links.requestJson<SynonymsPayload>('knowledge.synonyms.get')
      path.value = payload.path
      content.value = payload.content
      baseline.value = payload.content
      show.value = true
    } catch (reason) {
      links.fail(errorText(reason))
    }
  }

  async function close(): Promise<void> {
    if (!dirty.value) {
      show.value = false
      return
    }
    const confirmed = await confirmAction({
      title: '放弃同义词修改',
      message: '同义词表有未保存的修改，关闭后将丢失这些改动。',
      confirmLabel: '放弃修改'
    })
    if (confirmed) show.value = false
  }

  async function save(): Promise<void> {
    if (saving.value) return
    saving.value = true
    links.fail('')
    try {
      const payload = await links.requestJson<SynonymsPayload>('knowledge.synonyms.save', { content: content.value })
      content.value = payload.content
      baseline.value = payload.content
      links.say('同义词表已保存，检索立即生效（无需重启）')
    } catch (reason) {
      links.fail(errorText(reason))
    } finally {
      saving.value = false
    }
  }

  function openFolder(): void {
    if (path.value) void window.haoyue.showItemInFolder(path.value)
  }

  function reset(): void {
    show.value = false
    path.value = ''
    content.value = ''
    baseline.value = ''
  }

  return { show, path, content, baseline, saving, dirty, toggle, close, save, openFolder, reset }
}
