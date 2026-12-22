import type { Ref } from 'vue'
import { daemonRequest } from './daemon-rpc'
import {
  loadStoredActiveThreadId,
  pathName,
  pickStartupThread,
  samePath,
  type RuntimeModelCatalogItem,
  type RuntimeProject,
  type RuntimeWorkspace
} from './app-helpers'
import type { ConfigAnomaly } from './runtime-recovery'
import type { AppearanceTheme, DaemonState } from '../../shared/ipc'
import type { ProjectItem, ThreadItem } from './types'

export interface RuntimeStateLoaderDeps {
  theme: Ref<AppearanceTheme>
  daemonState: Ref<DaemonState>
  projects: Ref<ProjectItem[]>
  threads: Ref<ThreadItem[]>
  activeThreadId: Ref<string>
  selectedProjectId: Ref<string>
  runtimeWorkspacePath: Ref<string>
  models: Ref<string[]>
  modelCatalog: Ref<RuntimeModelCatalogItem[]>
  activeModel: Ref<string>
  mode: Ref<string>
  globalNetworkEnabled: Ref<boolean>
  configAnomaly: Ref<ConfigAnomaly | null>
  secretWarnings: Ref<string[]>
  activeThread: { value: ThreadItem | undefined }
  migrateStoredProjects: () => Promise<void>
  refreshEvolutionCandidates: () => Promise<unknown> | void
  removeInvalidProjectRows: () => Promise<void>
  refreshAllProjectSessions: () => Promise<void>
  migrateImplicitDocumentsProject: () => Promise<void>
  replayMissedTerminals: () => Promise<void>
  reconcileInterruptedTurns: () => Promise<void>
  selectThread: (id: string, fromHistory?: boolean) => Promise<void>
}

/** 主题应用与运行时全量状态拉取（项目 / 模型 / 会话恢复）。 */
export function createRuntimeStateLoader(deps: RuntimeStateLoaderDeps) {
  const {
    theme,
    daemonState,
    projects,
    threads,
    activeThreadId,
    selectedProjectId,
    runtimeWorkspacePath,
    models,
    modelCatalog,
    activeModel,
    mode,
    globalNetworkEnabled,
    configAnomaly,
    secretWarnings,
    activeThread,
    migrateStoredProjects,
    refreshEvolutionCandidates,
    removeInvalidProjectRows,
    refreshAllProjectSessions,
    migrateImplicitDocumentsProject,
    replayMissedTerminals,
    reconcileInterruptedTurns,
    selectThread
  } = deps

  function applyTheme(value: AppearanceTheme): void {
    theme.value = value
    document.documentElement.dataset.theme = value
    localStorage.setItem('haoyue-theme', value)
    void window.haoyue.setTheme(value)
  }

  async function handleScheduleUpdated(): Promise<void> {
    if (!daemonState.value.connected) return
    await refreshAllProjectSessions().catch(() => undefined)
  }

  async function loadRuntimeState(): Promise<void> {
    try {
      await migrateStoredProjects()
      void refreshEvolutionCandidates() // restore the candidate banner after reconnect
      const [
        projectResponse,
        modelResponse,
        workspaceResponse,
        modeResponse,
        catalogResponse,
        configStatusResponse,
        agentConfigResponse
      ] = await Promise.all([
        daemonRequest('project.list'),
        daemonRequest('model.list'),
        daemonRequest('workspace.get'),
        daemonRequest('agent.mode.get'),
        daemonRequest('model.catalog'),
        daemonRequest('config.status').catch(() => null),
        daemonRequest('agent.config.get').catch(() => null)
      ])
      if (configStatusResponse) {
        try {
          const status = JSON.parse(configStatusResponse.data) as {
            hasAnomaly: boolean
            detail?: string
            configFile?: string
            backupFile?: string
            secretWarnings?: string[]
          }
          secretWarnings.value = status.secretWarnings ?? []
          if (status.hasAnomaly) {
            configAnomaly.value = status
          } else {
            configAnomaly.value = null
          }
        } catch {
          /* ignore parse error */
        }
      }
      projects.value = (JSON.parse(projectResponse.data) as RuntimeProject[]).map((project) => ({
        id: project.id,
        name: project.name || pathName(project.path),
        path: project.path,
        loaded: false
      }))
      await removeInvalidProjectRows()
      const available = JSON.parse(modelResponse.data) as string[]
      const catalog = JSON.parse(catalogResponse.data) as RuntimeModelCatalogItem[]
      const workspace = JSON.parse(workspaceResponse.data) as RuntimeWorkspace
      const currentProject = projects.value.find((project) => samePath(project.path, workspace.path))
      if (currentProject && workspace.name) currentProject.name = workspace.name
      runtimeWorkspacePath.value = workspace.path
      if (!projects.value.some((project) => project.id === selectedProjectId.value))
        selectedProjectId.value = currentProject?.id ?? ''
      models.value = available
      modelCatalog.value = catalog
      activeModel.value =
        catalog.find((model) => model.active)?.ref ??
        (available.length > 0 ? (available.includes(activeModel.value) ? activeModel.value : (available[0] ?? '')) : '')
      mode.value = modeResponse.data
      if (agentConfigResponse) {
        try {
          const agentConfig = JSON.parse(agentConfigResponse.data) as { networkEnabled?: boolean }
          globalNetworkEnabled.value = agentConfig.networkEnabled ?? true
        } catch {
          /* 老版本 daemon 不回传该字段时保持默认为开 */
        }
      }
      await refreshAllProjectSessions()
      await migrateImplicitDocumentsProject()
      await replayMissedTerminals()
      await reconcileInterruptedTurns()

      if (!activeThread.value) {
        const recent = pickStartupThread(threads.value, loadStoredActiveThreadId())
        if (recent) {
          activeThreadId.value = recent.id
          selectedProjectId.value = recent.projectId ?? ''
          await selectThread(recent.id)
        }
      } else if (activeThread.value && !activeThread.value.sessionLoaded) {
        await selectThread(activeThread.value.id)
      }
    } catch {
      models.value = []
      modelCatalog.value = []
    }
  }

  return { applyTheme, handleScheduleUpdated, loadRuntimeState }
}
