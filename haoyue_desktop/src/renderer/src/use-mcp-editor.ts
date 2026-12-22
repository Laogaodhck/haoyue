import { computed, onBeforeUnmount, reactive, ref, watch, type Ref } from 'vue'
import { confirmAction } from './confirmation'
import { presetIcon, presetIconForServer, findPresetForServer } from './mcp-preset-icons'
import {
  MCP_AUTH_OPTIONS,
  buildMcpServerPayload,
  classifyTransport,
  createMcpFormValue,
  credentialRowsToText,
  envNeedsGithubToken,
  githubTokenCreateUrl,
  inferMcpName,
  isRemoteTransport,
  mcpFormError,
  mcpFormFromServer,
  normalizeConnection,
  parseCredentialRows,
  parseMcpJsonConfig,
  type CredentialRow,
  type McpFormValue,
  type McpPreset,
  type McpServerSummary
} from './mcp-form'

/// MCP 详情编辑：表单状态、凭据行、连接串识别（粘贴 JSON / 自动推断名称与传输方式）
/// 以及保存、移除两项写操作。列表侧只关心返回的服务器快照，通过 servers 回写。

export type McpDetailTarget = McpServerSummary | 'new' | { preset: McpPreset } | null

export interface McpEditorOptions {
  /** 当前工作区目录；带目录的预设（如 filesystem）会用它拼参数。 */
  workspacePath: () => string | undefined
  /** 面板持有的服务器快照，写操作返回的新快照直接替换它。 */
  servers: Ref<McpServerSummary[]>
  /** 共享的操作标记，保存/移除进行中会锁住按钮。 */
  action: Ref<string>
  /** mcp.* 调用通道；由面板注入超时等传输细节。 */
  requestJson: <T>(method: string, params?: Record<string, unknown>) => Promise<T>
}

export function useMcpEditor(options: McpEditorOptions) {
  const { servers, action, requestJson } = options

  // ---------------------------------------------------------------- state

  /** null = 列表视图；a server = 编辑它；'new' = 空白表单；'preset:<id>' = 预填表单。 */
  const detail = ref<McpDetailTarget>(null)
  const form = reactive<McpFormValue>(createMcpFormValue())
  const validationError = ref('')
  const nameTouched = ref(false)
  const advancedOpen = ref(false)
  /** 身份验证 for remote servers: OAuth auto vs manual token header. */
  const authMode = ref<'auto' | 'token'>('auto')
  const newEnvKey = ref('')
  const newHeaderKey = ref('')
  const detailIcon = ref<unknown>(presetIcon({ id: 'custom' } as McpPreset))
  const detailDescription = ref('')

  const error = ref('')
  const notice = ref('')

  const editing = computed(() => detail.value instanceof Object && 'name' in detail.value)
  /** 正在编辑的那台服务器的最新快照；新建/预设表单没有运行时状态。 */
  const editingServer = computed<McpServerSummary | null>(() =>
    editing.value ? (detail.value as McpServerSummary) : null
  )
  const remote = computed(() => isRemoteTransport(form.transport))
  const envRows = computed(() => parseCredentialRows(form.env))
  const headerRows = computed(() => parseCredentialRows(form.headers))
  const message = computed(() => validationError.value || error.value || '')
  const githubTokenUrl = githubTokenCreateUrl()
  const showGithubHint = computed(() => !remote.value && envNeedsGithubToken(form.env))
  const connectionSummary = computed(() => {
    if (remote.value) return ''
    const value = form.connection.trim()
    if (!value) return ''
    if (parseMcpJsonConfig(value)) return '检测到 JSON 配置，已自动填充各字段'
    return `本地命令：${value}`
  })
  const detailTitle = computed(() => {
    if (detail.value === 'new') return form.name.trim() || '添加自定义 MCP'
    if (detail.value && typeof detail.value === 'object' && 'preset' in detail.value) return detail.value.preset.label
    return form.name
  })

  function clearMessages(): void {
    error.value = ''
    notice.value = ''
  }

  // ---------------------------------------------------------------- detail navigation

  function openServer(server: McpServerSummary): void {
    Object.assign(form, mcpFormFromServer(server))
    detail.value = server
    detailIcon.value = presetIconForServer(server, options.workspacePath())
    detailDescription.value = describeServer(server)
    resetDetailState()
  }

  function describeServer(server: McpServerSummary): string {
    const preset = findPresetForServer(server, options.workspacePath())
    if (preset) return preset.description
    return isRemoteTransport(server.transport)
      ? '远程 MCP 服务器，通过 HTTP 与 Agent 共享工具。'
      : '本地 MCP 服务器，通过子进程与 Agent 共享工具。'
  }

  function openPreset(preset: McpPreset): void {
    Object.assign(form, preset.createForm({ workspacePath: options.workspacePath() }))
    detail.value = { preset }
    detailIcon.value = presetIcon(preset)
    detailDescription.value = preset.description
    resetDetailState()
  }

  function openBlank(): void {
    Object.assign(form, createMcpFormValue())
    detail.value = 'new'
    detailIcon.value = presetIcon({ id: 'custom' } as McpPreset)
    detailDescription.value = '添加本地命令或远程 MCP 服务器。'
    resetDetailState()
  }

  function resetDetailState(): void {
    validationError.value = ''
    clearMessages()
    nameTouched.value = editing.value
    newEnvKey.value = ''
    newHeaderKey.value = ''
    advancedOpen.value = Boolean(
      form.cwd ||
      form.connectTimeoutSeconds ||
      form.mutatingTools ||
      form.readOnlyTools ||
      form.trustReadOnly ||
      form.oauthDisabled ||
      (editing.value &&
        detail.value instanceof Object &&
        'name' in detail.value &&
        ((detail.value.readOnlyTools?.length ?? 0) > 0 || (detail.value.mutatingTools?.length ?? 0) > 0))
    )
    authMode.value = headerRows.value.length > 0 ? 'token' : 'auto'
    if (form.scope !== 'global') advancedOpen.value = true
    document.addEventListener('keydown', handleKeydown)
  }

  function closeDetail(): void {
    detail.value = null
    document.removeEventListener('keydown', handleKeydown)
  }

  function handleKeydown(event: KeyboardEvent): void {
    if (event.key === 'Escape') closeDetail()
    if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
      event.preventDefault()
      void save()
    }
  }

  onBeforeUnmount(() => document.removeEventListener('keydown', handleKeydown))

  /** 事件驱动的列表刷新后，把详情同步到最新快照；服务器消失则退回列表。 */
  function syncDetailWithList(): void {
    const server = editingServer.value
    if (!server) return
    const fresh = servers.value.find((entry) => entry.scope === server.scope && entry.name === server.name)
    if (fresh) detail.value = fresh
    else closeDetail()
  }

  // ---------------------------------------------------------------- connection & credentials

  function setConnectionMode(mode: 'stdio' | 'remote'): void {
    const target = mode === 'remote'
    if (remote.value === target) return
    // 切换连接方式时清空不再合法的连接串，避免带着命令去保存远程表单。
    const current = form.connection.trim()
    const isUrl = /^https?:\/\//i.test(current)
    if (target && !isUrl) form.connection = ''
    if (!target && isUrl) form.connection = ''
    form.transport = target ? 'http' : 'stdio'
  }

  function changeConnectionMode(mode: string): void {
    if (mode === 'stdio' || mode === 'remote') setConnectionMode(mode)
  }

  function updateEnvRows(rows: CredentialRow[]): void {
    form.env = credentialRowsToText(rows)
  }

  function updateHeaderRows(rows: CredentialRow[]): void {
    form.headers = credentialRowsToText(rows)
  }

  function addEnvKey(): void {
    const key = newEnvKey.value.trim()
    if (!key) return
    const rows = envRows.value
    if (rows.some((row) => row.key === key)) return
    updateEnvRows([...rows, { key, value: '' }])
    newEnvKey.value = ''
  }

  function addHeaderKey(): void {
    const key = newHeaderKey.value.trim()
    if (!key) return
    const rows = headerRows.value
    if (rows.some((row) => row.key === key)) return
    updateHeaderRows([...rows, { key, value: '' }])
    newHeaderKey.value = ''
  }

  /** 自动 = OAuth 浏览器授权，手动请求头一并清空；访问令牌 = 预置 Authorization 行。 */
  function setAuthMode(mode: 'auto' | 'token'): void {
    authMode.value = mode
    if (mode === 'auto') {
      form.headers = ''
      newHeaderKey.value = ''
      return
    }
    if (headerRows.value.length === 0) form.headers = 'Authorization='
  }

  const authModeOptions = computed(() =>
    MCP_AUTH_OPTIONS.map((option) =>
      option.value === 'auto' && form.oauthDisabled ? { ...option, label: `${option.label}（已禁用）` } : option
    )
  )

  function changeAuthMode(mode: string): void {
    if (mode === 'auto' || mode === 'token') setAuthMode(mode)
  }

  // ---------------------------------------------------------------- writes

  async function save(): Promise<void> {
    if (action.value) return
    const invalid = mcpFormError(form)
    if (invalid) {
      validationError.value = invalid
      return
    }
    action.value = 'mcp.save'
    validationError.value = ''
    error.value = ''
    try {
      servers.value = await requestJson<McpServerSummary[]>('mcp.upsert', {
        name: form.name.trim(),
        scope: form.scope,
        server: buildMcpServerPayload(form)
      })
      notice.value = 'MCP 配置已保存并重载'
      closeDetail()
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      action.value = ''
    }
  }

  async function removeServer(): Promise<void> {
    const target = editingServer.value
    if (!target) return
    if (
      !(await confirmAction({
        title: '移除 MCP 服务器',
        message: `移除 MCP 服务器 “${target.name}”？`,
        confirmLabel: '移除',
        danger: true
      }))
    )
      return
    action.value = 'mcp.remove'
    error.value = ''
    try {
      servers.value = await requestJson<McpServerSummary[]>('mcp.remove', { name: target.name, scope: target.scope })
      notice.value = `已移除 ${target.name}`
      closeDetail()
    } catch (reason) {
      error.value = reason instanceof Error ? reason.message : String(reason)
    } finally {
      action.value = ''
    }
  }

  // ---------------------------------------------------------------- connection recognition

  function applyJsonConfig(): void {
    const parsed = parseMcpJsonConfig(form.connection)
    if (!parsed) return
    const server = parsed.server
    const transport = typeof server.transport === 'string' ? server.transport : undefined
    const command = typeof server.command === 'string' ? server.command : ''
    const args = Array.isArray(server.args) ? server.args.map(String) : []
    const url = typeof server.url === 'string' ? server.url : ''

    if (parsed.name && !nameTouched.value) form.name = parsed.name
    form.transport = transport
      ? transport === 'sse'
        ? 'sse'
        : transport === 'stdio'
          ? 'stdio'
          : 'http'
      : classifyTransport(url || command)
    form.connection = url || [command, ...args].join(' ')
    const toText = (value: unknown) =>
      value && typeof value === 'object' && !Array.isArray(value)
        ? Object.entries(value as Record<string, unknown>)
            .map(([k, v]) => `${k}=${String(v ?? '')}`)
            .join('\n')
        : ''
    form.env = toText(server.env)
    form.headers = toText(server.headers)
    if (parseCredentialRows(form.headers).length > 0) authMode.value = 'token'
  }

  watch(
    () => form.connection,
    (value) => {
      if (detail.value === null) return
      if (parseMcpJsonConfig(value)) {
        applyJsonConfig()
        return
      }
      const isUrl = /^https?:\/\//i.test(value.trim())
      if (remote.value && !isUrl) {
        // 用户把 URL 换成了本地内容——切回本地命令。
        form.transport = 'stdio'
      }
      if (!remote.value && !isUrl) {
        const normalized = normalizeConnection(value)
        if (normalized !== value) {
          form.connection = normalized
          return
        }
      }
      form.transport = classifyTransport(value)
      if (!nameTouched.value) form.name = inferMcpName(value)
    }
  )

  watch(form, () => {
    if (validationError.value) validationError.value = ''
  })

  return {
    // state
    detail,
    form,
    error,
    notice,
    validationError,
    nameTouched,
    advancedOpen,
    authMode,
    newEnvKey,
    newHeaderKey,
    detailIcon,
    detailDescription,
    // derived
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
    // actions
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
  }
}
