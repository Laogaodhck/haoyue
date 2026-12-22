<script setup lang="ts">
import { daemonRequest } from '../daemon-rpc'
import { ArrowLeft, Check, Circle, LoaderCircle, RefreshCw, Search, X } from '@lucide/vue'
import { computed, onBeforeUnmount, onMounted, reactive, ref, watch } from 'vue'
import ExpertsPanel from './ExpertsPanel.vue'
import McpPanel from './McpPanel.vue'
import ConnectorsPanel from './ConnectorsPanel.vue'
import SelectMenu from './SelectMenu.vue'
import { requestJson } from '../daemon-json'
import SettingsInferencePanel from './SettingsInferencePanel.vue'
import SettingsSubAgentsPanel from './SettingsSubAgentsPanel.vue'
import SettingsToolPermissionsPanel from './SettingsToolPermissionsPanel.vue'
import SettingsAgentTeamsPanel from './SettingsAgentTeamsPanel.vue'
import SettingsAgentExpertPanel from './SettingsAgentExpertPanel.vue'
import ConfigJsonEditor from './ConfigJsonEditor.vue'
import SettingsEvolutionPanel from './SettingsEvolutionPanel.vue'
import SettingsAdvancedPanel from './SettingsAdvancedPanel.vue'
import SettingsNetworkPanel from './SettingsNetworkPanel.vue'
import SettingsTaskMonitorPanel from './SettingsTaskMonitorPanel.vue'
import SettingsHooksPanel from './SettingsHooksPanel.vue'
import SettingsCodingPanel from './SettingsCodingPanel.vue'
import SettingsDiagnosticsPanel from './SettingsDiagnosticsPanel.vue'
import SettingsModelsPanel from './SettingsModelsPanel.vue'
import SettingsGeneralPanel from './SettingsGeneralPanel.vue'
import SettingsSkillsPanel from './SettingsSkillsPanel.vue'
import SettingsRulesMemoryPanel from './SettingsRulesMemoryPanel.vue'
import { bindModelCatalog, loadModelCatalog, switchModel, useModelCatalog } from '../model-catalog'
import { useEscapeClose } from '../use-escape-close'
import { filterSections, normalizeSection, sectionsForPage, type SettingsSection } from '../settings-sections'

/**
 * 设置工作台的外壳：左侧导航 + 分区路由 + 全局提示。
 *
 * 分区清单与搜索关键词在 settings-sections.ts；常规、技能、规则与记忆三页有独立组件，
 * 其余分区直接挂载各自的 Settings*Panel。这里只留外壳自己的状态（当前分区、提示、
 * 智能体页的模型与开关、进化面板的刷新句柄）。
 */
const props = defineProps<{
  open: boolean
  page?: 'settings' | 'extensions'
  theme: 'system' | 'light' | 'dark'
  daemonConnected: boolean
  daemonEndpoint: string
  /** Active workspace directory, used to prefill MCP presets that serve a folder. */
  workspacePath?: string
  initialSection?: SettingsSection
}>()

const emit = defineEmits<{
  close: []
  changeTheme: [theme: 'system' | 'light' | 'dark']
  reconnect: []
  openRulesMemory: []
  runtimeChanged: []
  startExpert: [expert: { id: string; name: string; avatar: string }]
}>()

const section = ref<SettingsSection>('general')
const evolutionPanel = ref<InstanceType<typeof SettingsEvolutionPanel> | null>(null)
const loading = ref(false)
const networkEnabled = ref(true)
const replyLanguage = ref<'auto' | 'zh' | 'en'>('auto')

const action = ref('')
const error = ref('')
const notice = ref('')

// 模型目录与提供商操作由共享 store 承担：智能体页的根模型 / 视觉模型下拉读同一份列表。
const { selectedModel, modelOptions, visionModelOptions, action: catalogAction } = useModelCatalog()

/** 智能体设置：视觉子智能体模型、探索者委派与自动验证。visionModel 为空表示自动选择。 */
const agentConfig = reactive({
  visionModel: '',
  delegationEnabled: true,
  autoVerify: false
})

// 模型动作的提示统一走设置页现有的提示区；运行时模型变更需 App 重新拉取目录。
bindModelCatalog({
  notice: (message) => {
    notice.value = message
  },
  error: (message) => {
    error.value = message
  },
  runtimeChanged: () => emit('runtimeChanged')
})

const pageTitle = computed(() => (props.page === 'extensions' ? '扩展' : '设置'))

const search = ref('')
const filteredSections = computed(() => filterSections(sectionsForPage(props.page), search.value))

/** 扩展页连接器类目内的二级视图：卡片商店 / MCP 高级配置。 */
const connectorsView = ref<'store' | 'advanced'>('store')

/** 连接器安装/卸载后让 MCP 面板状态随之刷新（重连由 daemon 后台完成）。 */
function onConnectorsChanged(): void {
  daemonRequest('mcp.reload', {}).catch(() => {})
}

function beginAction(name: string): void {
  action.value = name
  error.value = ''
  notice.value = ''
}

function endAction(): void {
  action.value = ''
}

function fail(reason: unknown): void {
  error.value = reason instanceof Error ? reason.message : String(reason)
}

function onPanelNotice(message: string): void {
  error.value = ''
  notice.value = message
}

function onPanelError(message: string): void {
  error.value = message
}

async function loadCurrentSection(): Promise<void> {
  if (!props.open || !props.daemonConnected) return
  // 专家目录、诊断看板、技能与规则记忆各自加载，避免外壳再套一层 loading。
  if (
    section.value === 'experts' ||
    section.value === 'diagnostics' ||
    section.value === 'skills' ||
    section.value === 'rules-memory'
  )
    return
  loading.value = true
  error.value = ''
  notice.value = ''
  try {
    if (section.value === 'general') await loadGeneral()
    if (section.value === 'models') await loadModelCatalog()
    if (section.value === 'agent') await loadAgent()
  } catch (reason) {
    fail(reason)
  } finally {
    loading.value = false
  }
}

async function loadGeneral(): Promise<void> {
  const advanced = await requestJson<{ language?: string }>('advanced.get')
  replyLanguage.value = normalizeReplyLanguage(advanced.language)
}

function normalizeReplyLanguage(value?: string): 'auto' | 'zh' | 'en' {
  return value === 'zh' || value === 'en' ? value : 'auto'
}

async function changeReplyLanguage(value: 'auto' | 'zh' | 'en'): Promise<void> {
  if (replyLanguage.value === value) return
  const previous = replyLanguage.value
  replyLanguage.value = value
  beginAction('language.set')
  try {
    const config = await requestJson<{ language: string }>('advanced.set', { language: value })
    replyLanguage.value = normalizeReplyLanguage(config.language)
    notice.value =
      replyLanguage.value === 'en'
        ? '回复语言已设为 English：模型将以英文回复'
        : replyLanguage.value === 'zh'
          ? '回复语言已设为中文：模型将以简体中文回复'
          : '回复语言已设为跟随系统：中文系统默认中文回复，其它系统默认英文回复'
  } catch (reason) {
    replyLanguage.value = previous
    fail(reason)
  } finally {
    endAction()
  }
}

async function loadAgent(): Promise<void> {
  const [config] = await Promise.all([
    requestJson<{
      networkEnabled: boolean
      delegationEnabled: boolean
      visionModel: string
      autoVerify: boolean
    }>('agent.config.get'),
    loadModelCatalog()
  ])
  networkEnabled.value = config.networkEnabled
  agentConfig.delegationEnabled = config.delegationEnabled
  agentConfig.visionModel = config.visionModel
  agentConfig.autoVerify = config.autoVerify
}

async function saveAgentConfig(params: Record<string, unknown>): Promise<{
  networkEnabled: boolean
  delegationEnabled: boolean
  visionModel: string
  autoVerify: boolean
}> {
  return requestJson('agent.config.set', params)
}

async function toggleAgentNetwork(): Promise<void> {
  beginAction('agent.config.set:network')
  try {
    const config = await saveAgentConfig({ networkEnabled: networkEnabled.value })
    networkEnabled.value = config.networkEnabled
    notice.value = networkEnabled.value
      ? '已开启网页搜索（智能体可使用 web_search 与 web_fetch 等网络工具）'
      : '已关闭网页搜索（智能体强制处于离线模式）'
  } catch (reason) {
    fail(reason)
    try {
      const config = await requestJson<{ networkEnabled: boolean }>('agent.config.get')
      networkEnabled.value = config.networkEnabled
    } catch {
      /* keep last known state */
    }
  } finally {
    endAction()
  }
}

async function toggleDelegation(): Promise<void> {
  beginAction('agent.config.set:delegation')
  try {
    const config = await saveAgentConfig({ delegationEnabled: agentConfig.delegationEnabled })
    agentConfig.delegationEnabled = config.delegationEnabled
    notice.value = agentConfig.delegationEnabled
      ? '已开启探索者智能体（独立子任务可委派给子智能体）'
      : '已关闭探索者智能体（子任务由主智能体自行完成）'
  } catch (reason) {
    fail(reason)
    try {
      const config = await requestJson<{ delegationEnabled: boolean }>('agent.config.get')
      agentConfig.delegationEnabled = config.delegationEnabled
    } catch {
      /* keep last known state */
    }
  } finally {
    endAction()
  }
}

async function toggleAgentAutoVerify(): Promise<void> {
  beginAction('agent.config.set:autoVerify')
  try {
    const config = await saveAgentConfig({ autoVerify: agentConfig.autoVerify })
    agentConfig.autoVerify = config.autoVerify
    notice.value = agentConfig.autoVerify
      ? '已开启自动验证与修复（修改文件后自动运行构建验证）'
      : '已关闭自动验证与修复'
  } catch (reason) {
    fail(reason)
    try {
      const config = await requestJson<{ autoVerify: boolean }>('agent.config.get')
      agentConfig.autoVerify = config.autoVerify
    } catch {
      /* keep last known state */
    }
  } finally {
    endAction()
  }
}

async function setVisionModel(): Promise<void> {
  beginAction('agent.config.set:vision')
  try {
    const config = await saveAgentConfig({ visionModel: agentConfig.visionModel })
    agentConfig.visionModel = config.visionModel
    notice.value = agentConfig.visionModel
      ? `图像回合将优先使用 ${agentConfig.visionModel} 处理`
      : '视觉子智能体模型已恢复自动选择'
  } catch (reason) {
    fail(reason)
    try {
      const config = await requestJson<{ visionModel: string }>('agent.config.get')
      agentConfig.visionModel = config.visionModel
    } catch {
      /* keep last known state */
    }
  } finally {
    endAction()
  }
}

watch(
  () => props.open,
  (open) => {
    if (!open) return
    section.value = normalizeSection(props.page, props.initialSection)
    void loadCurrentSection()
  },
  { immediate: true }
)
watch(
  () => props.initialSection,
  (value) => {
    if (!props.open || !value) return
    section.value = normalizeSection(props.page, value)
    void loadCurrentSection()
  }
)
watch(
  () => props.page,
  () => {
    if (!props.open) return
    section.value = normalizeSection(props.page, props.initialSection)
    void loadCurrentSection()
  }
)
watch(section, (next) => {
  if (next === 'mcp') connectorsView.value = 'store'
  void loadCurrentSection()
})

/**
 * 成功提示 4 秒自动消失（2.8）。
 * 此前 notice 只在开始下一个动作时被清掉，于是「已保存…」会一直挂在屏幕右下角，
 * 与之后手动改回的状态并存，读起来像当前值。错误提示不自动消失——需要用户处理。
 */
let noticeTimer: number | undefined
watch(notice, (value) => {
  window.clearTimeout(noticeTimer)
  if (!value) return
  noticeTimer = window.setTimeout(() => {
    notice.value = ''
  }, 4000)
})

let unsubscribeDaemonEvents: (() => void) | null = null

// Esc 返回应用页，与规则/知识/计划/归档四个整页页签一致。整页设置用的是 role="region"
// 而非 aria-modal，所以按键归属由栈管：嵌套模态打开时这一次 Esc 归模态，设置页不动。
useEscapeClose(
  () => props.open,
  () => emit('close')
)

onMounted(() => {
  unsubscribeDaemonEvents = window.haoyue.daemon.onEvent((message) => {
    if (message.event === 'evolution.reflected' && section.value === 'evolution') {
      void evolutionPanel.value?.refreshAfterReflect(message.details ?? {})
    }
  })
})

onBeforeUnmount(() => {
  window.clearTimeout(noticeTimer)
  unsubscribeDaemonEvents?.()
  unsubscribeDaemonEvents = null
  bindModelCatalog(null)
})
</script>

<template>
  <section v-if="open" class="settings-dialog settings-workbench embedded-page" role="region" :aria-label="pageTitle">
    <nav class="settings-nav" aria-label="页面导航">
      <div class="settings-nav-header">
        <button class="page-back-button" type="button" title="返回应用" @click="emit('close')">
          <ArrowLeft :size="16" />
          <span>返回应用</span>
        </button>
      </div>

      <div class="settings-nav-group-title">
        {{ pageTitle }}
      </div>

      <label class="settings-nav-search">
        <Search :size="14" aria-hidden="true" />
        <input v-model="search" type="search" placeholder="搜索设置项" aria-label="搜索设置项" />
        <button v-if="search" type="button" class="settings-nav-search-clear" title="清除搜索" @click="search = ''">
          <X :size="12" />
        </button>
      </label>

      <div class="settings-nav-list">
        <button
          v-for="item in filteredSections"
          :key="item.id"
          class="settings-nav-item"
          :class="{ active: section === item.id }"
          @click="section = item.id"
        >
          <component :is="item.icon" :size="17" />
          <span>{{ item.label }}</span>
        </button>
        <p v-if="filteredSections.length === 0" class="settings-nav-empty">
          没有匹配的设置项，试试「模型」「网络」「推理」
        </p>
      </div>
    </nav>

    <main class="settings-main">
      <!-- 2.3：运行时离线时整页只读。以前这里是直接 return，于是「尚未配置提供商」
           这类空态被读成"配置丢了"，开关显示的还是 ref 初值。 -->
      <div v-if="!daemonConnected" class="settings-offline-banner" role="status">
        <Circle :size="8" fill="currentColor" />
        <span v-if="section === 'network'"
          >运行时离线：连接设置仍可修改；连上目标 Runtime 后，其余设置才会重新加载。</span
        >
        <span v-else
          >运行时离线：以下内容是上次读取到的旧值，修改已全部禁用；列表为空只代表读不到，不代表没有配置。</span
        >
        <button class="secondary-button compact-button" type="button" @click="emit('reconnect')">
          <RefreshCw :size="13" /> 重新连接
        </button>
      </div>
      <!-- 局域网连接页不依赖 daemon（离线时正是要改连接目标），因此不受只读样式约束。 -->
      <div class="settings-content" :class="{ 'is-offline': !daemonConnected && section !== 'network' }">
        <div v-if="loading" class="settings-loading"><LoaderCircle class="spin" :size="20" /> 正在加载</div>

        <template v-else-if="section === 'general'">
          <SettingsGeneralPanel
            :theme="theme"
            :reply-language="replyLanguage"
            :action="action"
            :daemon-endpoint="daemonEndpoint"
            @change-theme="emit('changeTheme', $event)"
            @change-reply-language="changeReplyLanguage"
            @reconnect="emit('reconnect')"
          />
        </template>

        <template v-else-if="section === 'network'">
          <SettingsNetworkPanel
            :daemon-connected="daemonConnected"
            :daemon-endpoint="daemonEndpoint"
            @notice="onPanelNotice"
            @error="onPanelError"
          />
        </template>

        <template v-else-if="section === 'models'">
          <SettingsModelsPanel
            :connected="daemonConnected"
            :vision-model="agentConfig.visionModel"
            :vision-options="visionModelOptions"
            @update:vision-model="agentConfig.visionModel = $event"
            @save-vision="setVisionModel"
          />
        </template>
        <template v-else-if="section === 'mcp'">
          <!-- 扩展中心：连接器卡片商店为默认视图，MCP 高级配置收进二级视图；
               普通设置页维持原 MCP 面板直入。 -->
          <div v-if="page === 'extensions'" class="settings-section-heading">
            <div>
              <h3>连接器</h3>
              <p>一键接入常用外部服务；进阶配置（自定义服务器、凭据、OAuth）请切到 MCP 配置。</p>
            </div>
            <div class="row-actions">
              <div class="segmented-control">
                <button :class="{ active: connectorsView === 'store' }" @click="connectorsView = 'store'">
                  连接器商店
                </button>
                <button :class="{ active: connectorsView === 'advanced' }" @click="connectorsView = 'advanced'">
                  MCP 配置
                </button>
              </div>
            </div>
          </div>
          <ConnectorsPanel v-if="page === 'extensions' && connectorsView === 'store'" @changed="onConnectorsChanged" />
          <McpPanel v-else :workspace-path="workspacePath" />
        </template>

        <template v-else-if="section === 'skills'">
          <SettingsSkillsPanel
            :page="page"
            :connected="daemonConnected"
            @notice="onPanelNotice"
            @error="onPanelError"
          />
        </template>

        <template v-else-if="section === 'experts'">
          <template v-if="page === 'extensions'">
            <div class="settings-section-heading">
              <div>
                <h3>专家</h3>
                <p>内置领域专家：一键绑定到新任务，或将提示词粘贴到对话开头</p>
              </div>
            </div>
            <ExpertsPanel @start="(expert) => emit('startExpert', expert)" />
          </template>
          <template v-else>
            <div class="settings-section-heading">
              <div>
                <h3>专家</h3>
                <p>专家参数：回合步数与工具预算、超时与重试、委派配额，以及人格、系统提示词与额外可读目录</p>
              </div>
            </div>
            <SettingsAgentExpertPanel :connected="daemonConnected" />
            <section class="settings-group">
              <div class="settings-group-title">
                <strong>直接编辑配置文档（JSON）</strong>
                <small>上面没有覆盖到的字段都在这里：只提交你实际改动的叶子节点，没动过的配置不会被写回。</small>
              </div>
              <ConfigJsonEditor :connected="daemonConnected" />
            </section>
          </template>
        </template>

        <template v-else-if="section === 'rules-memory'">
          <SettingsRulesMemoryPanel
            :connected="daemonConnected"
            @notice="onPanelNotice"
            @error="onPanelError"
            @open-rules-memory="emit('openRulesMemory')"
          />
        </template>

        <template v-else-if="section === 'evolution'">
          <SettingsEvolutionPanel ref="evolutionPanel" @notice="onPanelNotice" @error="onPanelError" />
        </template>

        <template v-else-if="section === 'diagnostics'">
          <SettingsDiagnosticsPanel
            :connected="daemonConnected"
            :endpoint="daemonEndpoint"
            @notice="onPanelNotice"
            @error="onPanelError"
          />
        </template>

        <template v-else-if="section === 'inference'">
          <div class="settings-section-heading">
            <div>
              <h3>推理加速</h3>
              <p>
                本地加载参数、驻留与显存治理，以及单回合预算与上下文压缩保留比例；加载参数的写入口统一在「模型与提供商」
              </p>
            </div>
          </div>
          <SettingsInferencePanel :connected="daemonConnected" />
        </template>

        <template v-else-if="section === 'agent'">
          <div class="settings-section-heading">
            <div>
              <h3>智能体</h3>
              <p>配置智能体的模型选择、自主行为边界与可委派的子智能体</p>
            </div>
          </div>

          <section class="settings-group" aria-label="模型">
            <div class="settings-row">
              <div><strong>根模型</strong><small>智能体日常对话与任务执行使用的活动模型</small></div>
              <div class="row-actions model-actions">
                <SelectMenu
                  v-model="selectedModel"
                  class="settings-select model-select"
                  :options="modelOptions"
                  label="根模型"
                  :menu-min-width="330"
                />
                <button
                  class="secondary-button primary-action"
                  :disabled="!selectedModel || catalogAction === 'model.switch'"
                  @click="switchModel"
                >
                  使用
                </button>
              </div>
            </div>
          </section>

          <section class="settings-group" aria-label="行为">
            <label class="provider-enabled-row">
              <span>
                <strong>网页搜索</strong>
                <small
                  >允许智能体使用网页搜索 (web_search) 与网页抓取 (web_fetch)
                  等网络工具；关闭后所有任务强制处于离线模式，禁止外部网络请求。</small
                >
              </span>
              <input
                v-model="networkEnabled"
                class="sr-only"
                type="checkbox"
                :disabled="action === 'agent.config.set:network'"
                @change="toggleAgentNetwork"
              />
              <span class="toggle-switch" aria-hidden="true"><span /></span>
            </label>
            <label class="provider-enabled-row">
              <span>
                <strong>探索者智能体</strong>
                <small
                  >允许智能体通过 delegate_task 把独立子任务委派给子智能体并行探索； 关闭后 delegate_task
                  将从工具列表隐藏，所有子任务由主智能体自行完成。</small
                >
              </span>
              <input
                v-model="agentConfig.delegationEnabled"
                class="sr-only"
                type="checkbox"
                :disabled="action === 'agent.config.set:delegation'"
                @change="toggleDelegation"
              />
              <span class="toggle-switch" aria-hidden="true"><span /></span>
            </label>
          </section>

          <section class="settings-group" aria-label="自动验证">
            <label class="provider-enabled-row">
              <span>
                <strong>自动验证与修复</strong>
                <small>项目任务修改文件后自动运行构建/测试验证命令，失败时把错误反馈给智能体修复。</small>
              </span>
              <input
                v-model="agentConfig.autoVerify"
                class="sr-only"
                type="checkbox"
                :disabled="action === 'agent.config.set:autoVerify'"
                @change="toggleAgentAutoVerify"
              />
              <span class="toggle-switch" aria-hidden="true"><span /></span>
            </label>
          </section>

          <SettingsSubAgentsPanel :connected="daemonConnected" :workspace-path="workspacePath" />
        </template>

        <template v-else-if="section === 'tool-permissions'">
          <div class="settings-section-heading">
            <div>
              <h3>工具权限</h3>
              <p>项目级工具白名单、硬禁用与降级开关；保存后按回执提示是否已热生效</p>
            </div>
          </div>
          <SettingsToolPermissionsPanel :connected="daemonConnected" :workspace-path="workspacePath" />
        </template>

        <template v-else-if="section === 'teams'">
          <SettingsAgentTeamsPanel
            :connected="daemonConnected"
            :workspace-path="workspacePath"
            @notice="onPanelNotice"
            @error="onPanelError"
          />
        </template>

        <template v-else-if="section === 'monitor'">
          <SettingsTaskMonitorPanel :connected="daemonConnected" @notice="onPanelNotice" @error="onPanelError" />
        </template>

        <template v-else-if="section === 'hooks'">
          <SettingsHooksPanel :connected="daemonConnected" @notice="onPanelNotice" @error="onPanelError" />
        </template>

        <template v-else-if="section === 'coding'">
          <SettingsCodingPanel
            :connected="daemonConnected"
            :workspace-path="workspacePath"
            @notice="onPanelNotice"
            @error="onPanelError"
          />
        </template>

        <template v-else-if="section === 'advanced'">
          <SettingsAdvancedPanel
            :daemon-connected="daemonConnected"
            :network-enabled="networkEnabled"
            @notice="onPanelNotice"
            @error="onPanelError"
            @navigate-agent="section = 'agent'"
            @runtime-changed="emit('runtimeChanged')"
            @close="emit('close')"
          />
        </template>
      </div>
    </main>
  </section>
  <Teleport to="body">
    <Transition name="global-toast">
      <div
        v-if="open && (error || notice)"
        class="global-toast-layer"
        role="status"
        :aria-live="error ? 'assertive' : 'polite'"
      >
        <div class="global-toast" :class="{ error: error, success: !error && notice }">
          <X v-if="error" :size="15" />
          <Check v-else :size="15" />
          <span>{{ error || notice }}</span>
        </div>
      </div>
    </Transition>
  </Teleport>
</template>
