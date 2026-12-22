<script setup lang="ts">
import {
  ArrowLeft,
  ExternalLink,
  KeyRound,
  LoaderCircle,
  Plus,
  RefreshCw,
  Save,
  Settings2,
  Trash2,
  X
} from '@lucide/vue'
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { daemonRequest } from '../daemon-rpc'
import {
  MCP_CONNECTION_OPTIONS,
  MCP_PRESETS,
  MCP_SCOPE_OPTIONS,
  MCP_TRANSPORT_OPTIONS,
  buildMcpTogglePayload,
  type McpPreset,
  type McpServerSummary
} from '../mcp-form'
import { presetIcon, presetIconForServer } from '../mcp-preset-icons'
import { useMcpEditor } from '../use-mcp-editor'
import FieldLabel from './FieldLabel.vue'
import SelectMenu from './SelectMenu.vue'
import WorkspaceTrustNotice from './WorkspaceTrustNotice.vue'

const props = defineProps<{
  /** Active workspace directory, used by presets that serve a folder on disk. */
  workspacePath?: string
}>()

const MCP_ADMIN_TIMEOUT_MS = 120_000

// ---------------------------------------------------------------- shared state

const servers = ref<McpServerSummary[]>([])
const loading = ref(false)
const action = ref('')
const pendingToggles = ref<string[]>([])

async function requestJson<T>(method: string, params: Record<string, unknown> = {}): Promise<T> {
  const response = await daemonRequest(method, params, { timeoutMs: MCP_ADMIN_TIMEOUT_MS })
  return JSON.parse(response.data) as T
}

// 表单、凭据与保存/移除都交给编辑组合式，这里只保留列表侧的加载与启停。
const {
  detail,
  form,
  error,
  notice,
  nameTouched,
  advancedOpen,
  authMode,
  newEnvKey,
  newHeaderKey,
  detailIcon,
  detailDescription,
  editing,
  editingServer,
  remote,
  envRows,
  headerRows,
  message,
  githubTokenUrl,
  showGithubHint,
  connectionSummary,
  detailTitle,
  authModeOptions,
  clearMessages,
  openServer,
  openPreset,
  openBlank,
  closeDetail,
  syncDetailWithList,
  changeConnectionMode,
  updateEnvRows,
  updateHeaderRows,
  addEnvKey,
  addHeaderKey,
  changeAuthMode,
  save,
  removeServer
} = useMcpEditor({
  workspacePath: () => props.workspacePath,
  servers,
  action,
  requestJson
})

// ---------------------------------------------------------------- list helpers

function isPresetInstalled(preset: McpPreset): boolean {
  const presetName = preset.createForm({ workspacePath: props.workspacePath }).name
  return servers.value.some((server) => server.name === presetName)
}

function serverKey(server: { scope: string; name: string }): string {
  return `${server.scope}:${server.name}`
}

function isTogglePending(server: McpServerSummary): boolean {
  return server.connecting === true || pendingToggles.value.includes(serverKey(server))
}

/** LM Studio style status line: 已连接 · N 个工具已就绪. */
function statusLine(
  server: Pick<McpServerSummary, 'connected' | 'connecting' | 'enabled' | 'toolCount' | 'error'>
): string {
  if (server.connected) return `已连接 · ${server.toolCount} 个工具已就绪`
  if (server.connecting) return '连接中…'
  if (!server.enabled) return '已停用'
  return server.error?.trim() || '未连接'
}

function serverIcon(server: McpServerSummary): unknown {
  return presetIconForServer(server, props.workspacePath)
}

// ---------------------------------------------------------------- data

async function load(): Promise<void> {
  loading.value = true
  try {
    servers.value = await requestJson<McpServerSummary[]>('mcp.list')
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    loading.value = false
  }
}

onMounted(() => {
  void load()
  unsubscribe = window.haoyue.daemon.onEvent((evt) => {
    if (evt.event === 'mcp.updated') void refreshAfterEvent()
  })
})

let unsubscribe: (() => void) | null = null
onBeforeUnmount(() => unsubscribe?.())

/**
 * Enabling a server connects in the background; the runtime broadcasts
 * `mcp.updated` once the real status is known. In-flight mutations win.
 */
async function refreshAfterEvent(): Promise<void> {
  if (action.value.startsWith('mcp.')) return
  try {
    servers.value = await requestJson<McpServerSummary[]>('mcp.list')
    if (notice.value === 'MCP 正在重新加载…' && !servers.value.some((server) => server.connecting)) {
      notice.value = 'MCP 已重新加载'
    }
    syncDetailWithList()
  } catch {
    // Transient failure: the list keeps its previous content.
  }
}

// ---------------------------------------------------------------- list actions

async function toggleServer(server: McpServerSummary): Promise<void> {
  const key = serverKey(server)
  action.value = `mcp.toggle:${server.name}`
  clearMessages()
  pendingToggles.value = [...pendingToggles.value, key]
  try {
    servers.value = await requestJson<McpServerSummary[]>('mcp.upsert', {
      name: server.name,
      scope: server.scope,
      server: buildMcpTogglePayload(server)
    })
    syncDetailWithList()
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    pendingToggles.value = pendingToggles.value.filter((entry) => entry !== key)
    action.value = ''
  }
}

async function reloadAll(): Promise<void> {
  action.value = 'mcp.reload'
  clearMessages()
  try {
    servers.value = await requestJson<McpServerSummary[]>('mcp.reload')
    notice.value = servers.value.some((server) => server.connecting) ? 'MCP 正在重新加载…' : 'MCP 已重新加载'
  } catch (reason) {
    error.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    action.value = ''
  }
}
</script>

<template>
  <div class="mcp-panel">
    <!-- ============================== 列表视图 ============================== -->
    <template v-if="!detail">
      <section class="mcp-list-heading">
        <h3>
          已连接的 MCP 服务器 <span class="mcp-count-chip">{{ servers.length }}</span>
        </h3>
        <button class="icon-button" title="重新加载全部" :disabled="action === 'mcp.reload'" @click="reloadAll">
          <LoaderCircle v-if="action === 'mcp.reload'" class="spin" :size="15" />
          <RefreshCw v-else :size="15" />
        </button>
      </section>

      <p v-if="message" class="mcp-panel-message" :class="{ error: !!error }">{{ message }}</p>

      <WorkspaceTrustNotice :workspace-path="workspacePath" show-trusted @changed="load" />

      <section v-if="loading && servers.length === 0" class="mcp-empty-card">正在加载 MCP 服务器…</section>
      <section v-else-if="servers.length === 0" class="mcp-empty-card">
        尚未添加 MCP 服务器——从下方热门目录一键添加，或手动配置。
      </section>
      <section v-else class="mcp-server-list">
        <div
          v-for="server in servers"
          :key="serverKey(server)"
          class="mcp-server-card"
          role="button"
          tabindex="0"
          @click="openServer(server)"
          @keydown.enter.prevent="openServer(server)"
        >
          <span class="mcp-server-icon"><component :is="serverIcon(server)" :size="20" /></span>
          <div class="mcp-server-main">
            <strong :title="server.name">{{ server.name }}</strong>
            <small>
              <span
                class="mcp-status-dot"
                :class="{
                  online: server.connected,
                  pending: server.connecting,
                  off: !server.connected && !server.connecting
                }"
              />
              {{ statusLine(server) }}
            </small>
          </div>
          <div class="mcp-server-actions" @click.stop>
            <button class="icon-button" :title="`配置 ${server.name}`" @click="openServer(server)">
              <Settings2 :size="16" />
            </button>
            <label class="mcp-toggle-row">
              <input
                class="sr-only"
                type="checkbox"
                :checked="server.enabled"
                :disabled="isTogglePending(server)"
                :aria-label="isTogglePending(server) ? '正在连接' : server.enabled ? '停用' : '启用'"
                @change="toggleServer(server)"
              />
              <span class="toggle-switch" aria-hidden="true">
                <LoaderCircle v-if="isTogglePending(server)" class="spin mcp-toggle-spinner" :size="13" />
                <span v-else />
              </span>
            </label>
          </div>
        </div>
      </section>

      <section class="mcp-catalog">
        <div class="mcp-catalog-heading">
          <h3>热门 MCP</h3>
          <p>精心挑选、设置简单的 MCP 服务器。</p>
        </div>
        <div class="mcp-catalog-grid">
          <div v-for="preset in MCP_PRESETS" :key="preset.id" class="mcp-preset-card">
            <span class="mcp-server-icon large"><component :is="presetIcon(preset)" :size="22" /></span>
            <strong>{{ preset.label }}</strong>
            <p>{{ preset.description }}</p>
            <div class="mcp-preset-footer">
              <small>发布者：{{ preset.publisher ?? 'MCP 官方' }}</small>
              <button class="secondary-button primary-action compact-button" @click="openPreset(preset)">
                {{ isPresetInstalled(preset) ? '已添加' : '设置' }}
              </button>
            </div>
          </div>
        </div>
      </section>

      <section class="mcp-manual-card">
        <div>
          <strong>手动设置 MCP 服务器</strong>
          <small>添加本地命令或远程 MCP 服务器。</small>
        </div>
        <button class="secondary-button" @click="openBlank"><Plus :size="15" /> 添加自定义 MCP</button>
      </section>
    </template>

    <!-- ============================== 详情视图 ============================== -->
    <template v-else>
      <button class="mcp-back" @click="closeDetail"><ArrowLeft :size="15" /> 返回列表</button>

      <header class="mcp-detail-header">
        <span class="mcp-server-icon large"><component :is="detailIcon" :size="22" /></span>
        <div>
          <h3>{{ detailTitle }}</h3>
          <p>{{ detailDescription }}</p>
        </div>
      </header>

      <p v-if="message" class="mcp-panel-message" :class="{ error: !!error }">{{ message }}</p>
      <p v-else-if="notice" class="mcp-panel-message">{{ notice }}</p>

      <!-- 状态 -->
      <section class="mcp-detail-card">
        <div class="mcp-detail-card-title"><strong>状态</strong></div>
        <div class="mcp-status-row">
          <small v-if="editingServer">
            <span
              class="mcp-status-dot"
              :class="{
                online: form.enabled && editingServer.connected,
                pending: editingServer.connecting,
                off: !editingServer.connected && !editingServer.connecting
              }"
            />
            {{ statusLine(editingServer) }}
            <span v-if="editingServer.error" class="mcp-error-text">· {{ editingServer.error }}</span>
          </small>
          <small v-else>保存后将立即连接并注册工具</small>
          <label class="mcp-toggle-row">
            <input v-model="form.enabled" class="sr-only" type="checkbox" />
            <span class="toggle-switch" aria-hidden="true"><span /></span>
          </label>
        </div>
      </section>

      <!-- 配置 -->
      <section class="mcp-detail-card">
        <div class="mcp-detail-card-title"><strong>配置</strong></div>
        <div class="mcp-form-grid">
          <label class="form-field full-width">
            <FieldLabel en="Name" zh="名称" help="此 MCP 服务器显示的名称。创建后不可修改。" required />
            <input
              v-model="form.name"
              class="form-input"
              placeholder="github"
              :disabled="editing"
              autocomplete="off"
              spellcheck="false"
              @input="nameTouched = true"
            />
          </label>

          <div class="form-field full-width">
            <FieldLabel en="Connection" zh="连接" help="选择连接到此服务器的方式。" required />
            <SelectMenu
              :model-value="remote ? 'remote' : 'stdio'"
              :options="MCP_CONNECTION_OPTIONS"
              label="MCP 连接"
              @update:model-value="changeConnectionMode"
            />
            <input
              v-model="form.connection"
              class="form-input"
              autocomplete="off"
              spellcheck="false"
              :placeholder="remote ? 'https://example.com/mcp' : '@modelcontextprotocol/server-github 或启动命令'"
            />
            <small v-if="connectionSummary" class="mcp-connection-summary">{{ connectionSummary }}</small>
          </div>

          <div class="form-field full-width">
            <FieldLabel
              en="Authentication"
              zh="身份验证"
              :help="
                remote
                  ? '自动使用浏览器 OAuth 授权（支持的服务器）；或改用访问令牌。'
                  : '通过环境变量传递凭据，值加密存储，保存后不会回显；留空表示保持原值不变。'
              "
            />
            <SelectMenu
              v-if="remote"
              :model-value="authMode"
              :options="authModeOptions"
              label="身份验证方式"
              @update:model-value="changeAuthMode"
            />
            <small v-if="remote && authMode === 'auto' && editingServer?.oauthConfigured" class="mcp-auth-note">
              此服务器已通过浏览器授权，令牌会自动续期。
            </small>

            <div v-if="remote && authMode === 'token'" class="mcp-credential-list">
              <div v-for="(row, index) in headerRows" :key="row.key" class="mcp-credential-row">
                <code class="mcp-credential-key">{{ row.key }}</code>
                <input
                  class="form-input"
                  type="password"
                  :placeholder="editing ? '留空保持原值' : 'Bearer <token>'"
                  :value="row.value"
                  autocomplete="new-password"
                  @input="
                    updateHeaderRows(
                      headerRows.map((r, i) =>
                        i === index ? { ...r, value: ($event.target as HTMLInputElement).value } : r
                      )
                    )
                  "
                />
                <button
                  class="icon-button"
                  type="button"
                  title="删除"
                  @click="updateHeaderRows(headerRows.filter((_, i) => i !== index))"
                >
                  <X :size="14" />
                </button>
              </div>
              <div class="mcp-credential-add">
                <input
                  v-model="newHeaderKey"
                  class="form-input"
                  placeholder="请求头名称，如 X-Api-Key"
                  autocomplete="off"
                  spellcheck="false"
                  @keydown.enter.prevent="addHeaderKey"
                />
                <button class="secondary-button" type="button" :disabled="!newHeaderKey.trim()" @click="addHeaderKey">
                  <Plus :size="14" /> 添加
                </button>
              </div>
            </div>

            <div v-if="!remote" class="mcp-credential-list">
              <div v-for="(row, index) in envRows" :key="row.key" class="mcp-credential-row">
                <code class="mcp-credential-key">{{ row.key }}</code>
                <input
                  class="form-input"
                  type="password"
                  :placeholder="editing ? '留空保持原值' : '输入值'"
                  :value="row.value"
                  autocomplete="new-password"
                  @input="
                    updateEnvRows(
                      envRows.map((r, i) =>
                        i === index ? { ...r, value: ($event.target as HTMLInputElement).value } : r
                      )
                    )
                  "
                />
                <button
                  class="icon-button"
                  type="button"
                  title="删除"
                  @click="updateEnvRows(envRows.filter((_, i) => i !== index))"
                >
                  <X :size="14" />
                </button>
              </div>
              <div class="mcp-credential-add">
                <input
                  v-model="newEnvKey"
                  class="form-input"
                  placeholder="环境变量名，如 GITHUB_PERSONAL_ACCESS_TOKEN"
                  autocomplete="off"
                  spellcheck="false"
                  @keydown.enter.prevent="addEnvKey"
                />
                <button class="secondary-button" type="button" :disabled="!newEnvKey.trim()" @click="addEnvKey">
                  <Plus :size="14" /> 添加
                </button>
              </div>
            </div>

            <div v-if="showGithubHint" class="mcp-token-hint">
              <div class="mcp-token-hint-copy">
                <strong><KeyRound :size="13" /> 获取 GitHub 令牌</strong>
                <ol>
                  <li>点「去 GitHub 生成」打开令牌页，所需权限已预选（repo、read:org 等）</li>
                  <li>在页面底部点 Generate token，复制 ghp_ 开头的令牌</li>
                  <li>粘贴到上方 GITHUB_PERSONAL_ACCESS_TOKEN 的值输入框</li>
                </ol>
              </div>
              <a class="secondary-button" :href="githubTokenUrl" target="_blank" rel="noreferrer">
                <ExternalLink :size="14" /> 去 GitHub 生成
              </a>
            </div>
          </div>
        </div>
      </section>

      <!-- 高级设置 -->
      <section class="mcp-detail-card">
        <div class="mcp-advanced-row">
          <div>
            <strong>显示高级选项</strong>
            <small>配置可选的连接详细信息。</small>
          </div>
          <label class="mcp-toggle-row">
            <input v-model="advancedOpen" class="sr-only" type="checkbox" />
            <span class="toggle-switch" aria-hidden="true"><span /></span>
          </label>
        </div>
        <div v-if="advancedOpen" class="mcp-form-grid mcp-advanced-grid">
          <label class="form-field">
            <FieldLabel en="Scope" zh="范围" help="全局对所有工作区生效；工作区仅对当前项目生效。" />
            <SelectMenu v-model="form.scope" :options="MCP_SCOPE_OPTIONS" label="MCP 范围" />
          </label>
          <label v-if="remote" class="form-field">
            <FieldLabel en="Transport" zh="传输协议" help="网址默认使用 Streamable HTTP；老旧服务器可选 SSE。" />
            <SelectMenu
              v-model="form.transport"
              :options="MCP_TRANSPORT_OPTIONS.filter((o) => o.value !== 'stdio')"
              label="MCP 连接方式"
            />
          </label>
          <label v-if="!remote" class="form-field full-width">
            <FieldLabel
              en="Working directory"
              zh="工作目录"
              help="stdio 子进程的启动目录；留空默认使用当前工作区根目录，可填绝对路径或相对工作区的路径。"
            />
            <input
              v-model="form.cwd"
              class="form-input"
              type="text"
              placeholder="留空 = 工作区根目录"
              autocomplete="off"
              spellcheck="false"
            />
          </label>
          <label v-if="remote" class="form-field">
            <FieldLabel
              en="Connect timeout"
              zh="连接超时（秒）"
              help="1~120；留空使用默认 10 秒，内网慢服务器可调大。"
            />
            <input
              v-model="form.connectTimeoutSeconds"
              class="form-input"
              type="number"
              min="1"
              max="120"
              placeholder="10"
              autocomplete="off"
            />
          </label>
          <label class="form-field full-width">
            <FieldLabel
              en="Mutating tools"
              zh="视为变更类工具"
              help="每行一个工具名；这些工具始终按「会改动真实世界」处理，只读模式下默认拒绝执行。"
            />
            <textarea v-model="form.mutatingTools" class="form-input" rows="2" placeholder="send_email&#10;deploy" />
          </label>
          <label class="form-field full-width">
            <FieldLabel
              en="Read-only tools"
              zh="只读工具白名单"
              help="每行一个工具名；优先级高于变更类清单，命中即视为安全只读。"
            />
            <textarea v-model="form.readOnlyTools" class="form-input" rows="2" placeholder="search&#10;get_weather" />
          </label>
          <label class="mcp-inline-toggle full-width">
            <span>
              <strong>信任只读工具</strong>
              <small>勾选后，名称不含变更关键词的工具一律视为只读；仅对已知安全的服务器使用</small>
            </span>
            <input v-model="form.trustReadOnly" class="sr-only" type="checkbox" />
            <span class="toggle-switch" aria-hidden="true"><span /></span>
          </label>
          <label v-if="remote" class="mcp-inline-toggle full-width">
            <span>
              <strong
                >禁用 OAuth 自动授权
                <span v-if="editing && editingServer?.oauthConfigured" class="mcp-transport-tag">已授权</span></strong
              >
              <small>默认自动发起浏览器授权并静默刷新令牌；勾选后仅使用手动配置的凭证</small>
            </span>
            <input v-model="form.oauthDisabled" class="sr-only" type="checkbox" />
            <span class="toggle-switch" aria-hidden="true"><span /></span>
          </label>
        </div>
      </section>

      <!-- 安装 -->
      <section v-if="editing" class="mcp-detail-card">
        <div class="mcp-advanced-row">
          <div>
            <strong>移除 MCP</strong>
            <small>移除此 MCP 服务器及其存储的身份验证信息。</small>
          </div>
          <button class="secondary-button mcp-remove-button" :disabled="action === 'mcp.remove'" @click="removeServer">
            <LoaderCircle v-if="action === 'mcp.remove'" class="spin" :size="14" />
            <Trash2 v-else :size="14" /> 移除 MCP
          </button>
        </div>
      </section>

      <footer class="mcp-detail-footer">
        <span>按 Ctrl + Enter 保存</span>
        <div>
          <button class="secondary-button" :disabled="action === 'mcp.save'" @click="closeDetail">取消</button>
          <button class="secondary-button primary-action" :disabled="action === 'mcp.save'" @click="save">
            <LoaderCircle v-if="action === 'mcp.save'" class="spin" :size="15" />
            <Save v-else :size="15" /> {{ action === 'mcp.save' ? '正在连接…' : '保存并重载' }}
          </button>
        </div>
      </footer>
    </template>
  </div>
</template>

<style scoped src="./mcp-panel.css"></style>
