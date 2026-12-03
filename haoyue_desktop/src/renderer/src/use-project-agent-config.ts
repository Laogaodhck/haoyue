import { reactive, ref } from 'vue'
import { diffPatch, loadConfigDocument, saveConfigPatch, type ConfigObject } from './config-patch'
import { requestJson as daemonJson } from './daemon-json'
import {
  INHERIT_MODEL_OPTION,
  applyAgentConfig,
  blankAgentForm,
  modelOptionsFromCatalog,
  snapshotAgentForm,
  type AgentConfigForm,
  type CatalogModel,
  type ModelOption
} from './project-agent-config'

/**
 * 项目属性 → 智能体页的读写状态。
 *
 * 表单模型与转换在 project-agent-config.ts；这里只负责「读配置 → 填表」、
 * 「表单 → diff → 保存 → 回读」两段异步流程，以及保存提示与错误上报。
 */
export interface ProjectAgentConfigOptions {
  /** 当前项目路径；关闭或未选项目时返回 undefined。 */
  projectPath: () => string | undefined
  /** 错误上报：空串表示清除既有错误。 */
  onError: (message: string) => void
}

export function useProjectAgentConfig(options: ProjectAgentConfigOptions) {
  const form = reactive<AgentConfigForm>(blankAgentForm())
  const path = ref('')
  const saving = ref(false)
  const notice = ref('')
  /** 最近一次读回的规范化快照，保存时据此算 diff。 */
  const original = ref<ConfigObject>({})
  const modelOptions = ref<ModelOption[]>([INHERIT_MODEL_OPTION])

  async function load(): Promise<void> {
    const projectPath = options.projectPath()
    if (!projectPath) return
    options.onError('')
    notice.value = ''
    try {
      const [document, catalog] = await Promise.all([
        loadConfigDocument(projectPath),
        daemonJson<CatalogModel[]>('model.catalog').catch(() => [] as CatalogModel[])
      ])
      path.value = document.path
      modelOptions.value = modelOptionsFromCatalog(catalog)
      applyAgentConfig(form, document.config as Record<string, unknown>)
      original.value = snapshotAgentForm(form)
    } catch (err) {
      options.onError(err instanceof Error ? err.message : String(err))
    }
  }

  async function save(): Promise<void> {
    const projectPath = options.projectPath()
    if (!projectPath) return
    saving.value = true
    options.onError('')
    notice.value = ''
    try {
      const patch = diffPatch(original.value, snapshotAgentForm(form))
      const written = await saveConfigPatch(patch, projectPath)
      notice.value = written
        ? '已写入项目配置；验证命令在下一个回合生效'
        : '没有改动需要保存'
      if (written) await load()
    } catch (err) {
      options.onError(err instanceof Error ? err.message : String(err))
    } finally {
      saving.value = false
    }
  }

  /** 切走再切回时清掉上一次的保存提示。 */
  function resetNotice(): void {
    notice.value = ''
  }

  return { form, path, saving, notice, modelOptions, load, save, resetNotice }
}
