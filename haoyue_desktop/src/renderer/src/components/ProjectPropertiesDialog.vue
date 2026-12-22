<script setup lang="ts">
import { daemonRequest } from '../daemon-rpc'
import { useFocusTrap } from '../use-focus-trap'
import {
  Blocks,
  ExternalLink,
  Folder,
  FolderCog,
  GitBranch,
  Info,
  LoaderCircle,
  Power,
  RefreshCw,
  Save,
  Sparkles,
  Wrench,
  X
} from '@lucide/vue'
import { computed, ref, watch } from 'vue'
import type { GitOverview } from '../../../shared/ipc'
import type { ProjectItem, ThreadItem } from '../types'
import SelectMenu from './SelectMenu.vue'
import { useEscapeClose } from '../use-escape-close'
import { useProjectAgentConfig } from '../use-project-agent-config'
import { AUTO_VERIFY_OPTIONS, LANGUAGE_OPTIONS, MODE_OPTIONS, PERSONALITY_OPTIONS } from '../project-agent-config'

interface McpServerInfo {
  name: string
  scope: 'workspace' | 'global'
  transport: 'stdio' | 'sse' | 'http' | string
  command?: string
  args: string[]
  url?: string
  envKeys: string[]
  enabled: boolean
  connected: boolean
  toolCount: number
  error?: string
}

interface SkillInfo {
  name: string
  description?: string
  version?: string
  enabled: boolean
  directory: string
  scope: 'workspace' | 'global'
}

const props = defineProps<{
  open: boolean
  project?: ProjectItem
  threads?: ThreadItem[]
}>()
const dialogEl = ref<HTMLElement | null>(null)
useFocusTrap(
  () => props.open,
  () => dialogEl.value
)

const emit = defineEmits<{
  close: []
  initializeWorkspace: [project: ProjectItem]
  openExtensions: [tab: 'mcp' | 'skills' | 'experts']
}>()

useEscapeClose(
  () => props.open,
  () => emit('close')
)

const activeTab = ref<'general' | 'agent' | 'mcp' | 'skills'>('general')
const gitOverview = ref<GitOverview | null>(null)
const gitLoading = ref(false)
const mcpServers = ref<McpServerInfo[]>([])
const skills = ref<SkillInfo[]>([])
const loadingData = ref(false)
const error = ref('')

async function requestJson<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await daemonRequest(method, params)
  return JSON.parse(response.data) as T
}

async function loadProjectData(): Promise<void> {
  if (!props.project) return
  error.value = ''
  loadingData.value = true

  try {
    const [mcpData, skillsData] = await Promise.all([
      requestJson<McpServerInfo[]>('mcp.list').catch(() => [] as McpServerInfo[]),
      requestJson<SkillInfo[]>('skill.list').catch(() => [] as SkillInfo[])
    ])
    mcpServers.value = mcpData
    skills.value = skillsData
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  } finally {
    loadingData.value = false
  }

  gitLoading.value = true
  try {
    gitOverview.value = await window.haoyue.project.gitOverview(props.project.path)
  } catch {
    gitOverview.value = null
  } finally {
    gitLoading.value = false
  }
}

watch(
  () => [props.open, props.project?.id] as const,
  ([isOpen, projectId]) => {
    if (isOpen && projectId) {
      activeTab.value = 'general'
      void loadProjectData()
    }
  },
  { immediate: true }
)

const projectMcpServers = computed(() => mcpServers.value.filter((s) => s.scope === 'workspace'))

const projectSkills = computed(() => skills.value.filter((s) => s.scope === 'workspace'))

const activeTasksCount = computed(
  () => (props.threads ?? []).filter((t) => t.projectId === props.project?.id && !t.archived).length
)

const archivedTasksCount = computed(
  () => (props.threads ?? []).filter((t) => t.projectId === props.project?.id && t.archived).length
)

async function toggleMcp(server: McpServerInfo): Promise<void> {
  try {
    mcpServers.value = await requestJson<McpServerInfo[]>('mcp.upsert', {
      name: server.name,
      scope: 'workspace',
      enabled: !server.enabled
    })
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  }
}

async function toggleSkill(skill: SkillInfo): Promise<void> {
  try {
    skills.value = await requestJson<SkillInfo[]>('skill.toggle', {
      name: skill.name,
      enabled: !skill.enabled
    })
  } catch (err) {
    error.value = err instanceof Error ? err.message : String(err)
  }
}

// ---------------------------------------------------------------- 项目智能体（3.6）
// <workspace>/.haoyue/config.json 此前没有任何 UI：VerifyCommands（构建→测试链，fail-fast）
// 是自动验证功能的核心，用户想给非标准项目配 `python -m pytest` 只能自己摸到项目目录建文件。
// 表单模型与转换在 project-agent-config.ts，读写流程在 use-project-agent-config.ts。

const agent = useProjectAgentConfig({
  projectPath: () => props.project?.path,
  onError: (message) => {
    error.value = message
  }
})
// 模板沿用原变量名，避免整块模板为了改名而重排。
const agentForm = agent.form
const agentPath = agent.path
const agentSaving = agent.saving
const agentNotice = agent.notice
const modelOptions = agent.modelOptions
const loadWorkspaceAgent = agent.load
const saveWorkspaceAgent = agent.save
const modeOptions = MODE_OPTIONS
const languageOptions = LANGUAGE_OPTIONS
const personalityOptions = PERSONALITY_OPTIONS
const autoVerifyOptions = AUTO_VERIFY_OPTIONS

watch(activeTab, (tab) => {
  if (tab === 'agent') void loadWorkspaceAgent()
})

function navigateToExtensions(tab: 'mcp' | 'skills' | 'experts'): void {
  emit('close')
  emit('openExtensions', tab)
}
</script>

<template>
  <Transition name="modal-fade">
    <div v-if="open && project" class="modal-backdrop project-properties-backdrop" @mousedown.self="emit('close')">
      <section
        ref="dialogEl"
        class="project-properties-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="project-properties-title"
      >
        <!-- Minimal Header -->
        <header class="properties-header">
          <div class="header-title">
            <span class="project-icon">
              <Folder :size="20" />
            </span>
            <h2 id="project-properties-title">{{ project.name }}</h2>
          </div>
          <div class="header-actions">
            <button type="button" class="icon-button" title="刷新数据" :disabled="loadingData" @click="loadProjectData">
              <RefreshCw :size="14" :class="{ spin: loadingData }" />
            </button>
            <button type="button" class="icon-button" title="关闭" @click="emit('close')">
              <X :size="16" />
            </button>
          </div>
        </header>

        <!-- Clean Underline Tabs -->
        <nav class="properties-tabs">
          <button
            type="button"
            class="tab-item"
            :class="{ active: activeTab === 'general' }"
            @click="activeTab = 'general'"
          >
            <Info :size="14" />
            <span>概览属性</span>
          </button>
          <button
            type="button"
            class="tab-item"
            :class="{ active: activeTab === 'agent' }"
            @click="activeTab = 'agent'"
          >
            <Sparkles :size="14" />
            <span>智能体</span>
          </button>
          <button type="button" class="tab-item" :class="{ active: activeTab === 'mcp' }" @click="activeTab = 'mcp'">
            <Blocks :size="14" />
            <span>项目MCP</span>
            <span v-if="projectMcpServers.length > 0" class="tab-badge">{{ projectMcpServers.length }}</span>
          </button>
          <button
            type="button"
            class="tab-item"
            :class="{ active: activeTab === 'skills' }"
            @click="activeTab = 'skills'"
          >
            <Wrench :size="14" />
            <span>项目Skills</span>
            <span v-if="projectSkills.length > 0" class="tab-badge">{{ projectSkills.length }}</span>
          </button>
        </nav>

        <div v-if="error" class="properties-error">
          {{ error }}
        </div>

        <!-- Body Content -->
        <div class="properties-body">
          <!-- 1. Minimal Property List -->
          <div v-if="activeTab === 'general'" class="property-list">
            <!-- Row: Path -->
            <div class="property-row">
              <span class="row-label">项目路径</span>
              <div class="row-value">
                <span class="path-text" :title="project.path">{{ project.path }}</span>
              </div>
            </div>

            <!-- Row: Git -->
            <div class="property-row">
              <span class="row-label">Git 状态</span>
              <div class="row-value">
                <div v-if="gitLoading" class="inline-loading"><LoaderCircle :size="13" class="spin" /> 检查中…</div>
                <div v-else-if="gitOverview?.isRepository" class="git-status-inline">
                  <span class="branch-pill">
                    <GitBranch :size="12" />
                    {{ gitOverview.branch }}
                  </span>
                  <span :class="gitOverview.status.length > 0 ? 'status-text warning' : 'status-text clean'">
                    {{ gitOverview.status.length > 0 ? `${gitOverview.status.length} 个未提交更改` : '工作区整洁' }}
                  </span>
                </div>
                <span v-else class="text-muted">未检测到 Git 仓库</span>
              </div>
            </div>

            <!-- Row: Tasks -->
            <div class="property-row">
              <span class="row-label">关联任务</span>
              <div class="row-value">
                <span class="tasks-inline">
                  <strong>{{ activeTasksCount }}</strong> 个活跃
                  <span class="dot-sep">·</span>
                  <span class="text-muted">{{ archivedTasksCount }} 个已归档</span>
                </span>
              </div>
            </div>

            <!-- Row: Environment -->
            <div class="property-row">
              <span class="row-label">工作区环境</span>
              <div class="row-value row-actions-between">
                <span class="text-muted">.haoyue/ 专属配置目录</span>
                <button type="button" class="secondary-button compact" @click="emit('initializeWorkspace', project)">
                  <FolderCog :size="13" /> 初始化环境
                </button>
              </div>
            </div>
          </div>

          <!-- 1.5 Project Agent Tab：工作区级覆盖 -->
          <div v-else-if="activeTab === 'agent'" class="tab-content">
            <div class="tab-toolbar">
              <span class="tab-desc">
                写入 <code>{{ agentPath || '.haoyue/config.json' }}</code
                >，只覆盖与全局不同的项；留空 = 继承全局。
              </span>
              <button
                type="button"
                class="secondary-button compact"
                :disabled="agentSaving"
                @click="saveWorkspaceAgent"
              >
                <LoaderCircle v-if="agentSaving" :size="12" class="spin" />
                <Save v-else :size="12" /> 保存
              </button>
            </div>

            <div class="agent-form-grid">
              <label>
                <span>项目默认模型</span>
                <SelectMenu
                  v-model="agentForm.model"
                  :options="modelOptions"
                  label="项目默认模型"
                  :menu-min-width="300"
                />
              </label>
              <label>
                <span>提供商</span>
                <input v-model="agentForm.provider" placeholder="继承全局（留空）" spellcheck="false" />
              </label>
              <label>
                <span>温度</span>
                <input
                  v-model="agentForm.temperature"
                  type="number"
                  min="0"
                  max="2"
                  step="0.05"
                  placeholder="继承全局"
                />
              </label>
              <label>
                <span>Agent 模式</span>
                <SelectMenu v-model="agentForm.mode" :options="modeOptions" label="Agent 模式" />
              </label>
              <label>
                <span>回复语言</span>
                <SelectMenu v-model="agentForm.language" :options="languageOptions" label="回复语言" />
              </label>
              <label>
                <span>智能体人格</span>
                <SelectMenu v-model="agentForm.personality" :options="personalityOptions" label="智能体人格" />
              </label>
              <label>
                <span>自动验证</span>
                <SelectMenu v-model="agentForm.autoVerify" :options="autoVerifyOptions" label="自动验证" />
              </label>
              <label class="span-2">
                <span>单步验证命令</span>
                <input
                  v-model="agentForm.verifyCommand"
                  placeholder="例如：pnpm build（留空 = 自动探测）"
                  spellcheck="false"
                />
              </label>
              <label class="span-2">
                <span>多步验证链（每行一步，按顺序执行、失败即停）</span>
                <textarea
                  v-model="agentForm.verifyCommands"
                  rows="3"
                  placeholder="dotnet build&#10;dotnet test"
                  spellcheck="false"
                />
              </label>
              <label class="span-2">
                <span>项目系统提示词</span>
                <textarea v-model="agentForm.systemPrompt" rows="3" placeholder="仅在当前项目生效的补充指令" />
              </label>
            </div>
            <p v-if="agentNotice" class="agent-notice">{{ agentNotice }}</p>
            <p class="agent-hint">
              多步验证链非空时优先于单步命令（fail-fast，各步独立执行，不需要 <code>&amp;&amp;</code>）。
            </p>
          </div>

          <!-- 2. Project MCP Tab -->
          <div v-else-if="activeTab === 'mcp'" class="tab-content">
            <div class="tab-toolbar">
              <span class="tab-desc">仅对当前项目生效的 Model Context Protocol 扩展。</span>
              <button type="button" class="secondary-button compact" @click="navigateToExtensions('mcp')">
                <ExternalLink :size="12" /> 连接器管理
              </button>
            </div>

            <div v-if="projectMcpServers.length === 0" class="empty-hint">
              暂无项目专属 MCP 服务，可在项目根目录配置 <code>mcp/servers.json</code>。
            </div>

            <div v-else class="settings-list">
              <div v-for="server in projectMcpServers" :key="server.name" class="settings-list-row">
                <div class="row-main">
                  <div class="row-title">
                    <span class="name">{{ server.name }}</span>
                    <span class="transport-tag">{{ server.transport.toUpperCase() }}</span>
                    <span
                      class="status-indicator"
                      :class="{
                        'is-connected': server.connected,
                        'is-error': Boolean(server.error),
                        'is-disabled': !server.enabled
                      }"
                    >
                      <span class="dot" />
                      {{
                        !server.enabled ? '已禁用' : server.connected ? '已连接' : server.error ? '连接异常' : '未连接'
                      }}
                    </span>
                  </div>
                  <div class="row-subtitle">
                    <span v-if="server.command"
                      ><code>{{ server.command }} {{ server.args.join(' ') }}</code></span
                    >
                    <span v-else-if="server.url"
                      ><code>{{ server.url }}</code></span
                    >
                    <span v-if="server.toolCount > 0" class="text-muted">· {{ server.toolCount }} 个工具</span>
                  </div>
                  <div v-if="server.error" class="row-error">{{ server.error }}</div>
                </div>

                <button
                  type="button"
                  class="icon-button"
                  :class="{ 'is-active': server.enabled }"
                  :title="server.enabled ? '禁用服务' : '启用服务'"
                  @click="toggleMcp(server)"
                >
                  <Power :size="15" />
                </button>
              </div>
            </div>
          </div>

          <!-- 3. Project Skills Tab -->
          <div v-else-if="activeTab === 'skills'" class="tab-content">
            <div class="tab-toolbar">
              <span class="tab-desc">仅对当前项目生效的提示词技能。</span>
              <button type="button" class="secondary-button compact" @click="navigateToExtensions('skills')">
                <ExternalLink :size="12" /> 技能管理
              </button>
            </div>

            <div v-if="projectSkills.length === 0" class="empty-hint">
              暂无项目专属技能，可在项目根目录创建 <code>skills/&lt;技能名&gt;/prompt.txt</code>。
            </div>

            <div v-else class="settings-list">
              <div v-for="skill in projectSkills" :key="skill.name" class="settings-list-row">
                <div class="row-main">
                  <div class="row-title">
                    <span class="name">{{ skill.name }}</span>
                    <span v-if="skill.version" class="version-tag">v{{ skill.version }}</span>
                  </div>
                  <p v-if="skill.description" class="row-desc">{{ skill.description }}</p>
                  <span class="row-meta" :title="skill.directory">{{ skill.directory }}</span>
                </div>

                <button
                  type="button"
                  class="icon-button"
                  :class="{ 'is-active': skill.enabled }"
                  :title="skill.enabled ? '禁用技能' : '启用技能'"
                  @click="toggleSkill(skill)"
                >
                  <Power :size="15" />
                </button>
              </div>
            </div>
          </div>
        </div>

        <!-- Footer -->
        <footer class="properties-footer">
          <button type="button" class="secondary-button primary-action" @click="emit('close')">关闭</button>
        </footer>
      </section>
    </div>
  </Transition>
</template>
<style scoped src="./project-properties.css"></style>
