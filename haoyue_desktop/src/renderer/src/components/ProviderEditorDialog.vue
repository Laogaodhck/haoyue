<script setup lang="ts">
import { ClipboardPaste, Eye, EyeOff, FolderOpen, RefreshCw, Save, Wand2, X } from '@lucide/vue'
import { useFocusTrap } from '../use-focus-trap'
import { nextTick, onBeforeUnmount, ref, watch } from 'vue'
import FieldLabel from './FieldLabel.vue'
import SelectMenu from './SelectMenu.vue'
import ModelConfigModal, { type ModelDetailConfig } from './ModelConfigModal.vue'
import ModelLoadSettingsDialog from './ModelLoadSettingsDialog.vue'
import ProviderModelsSection from './ProviderModelsSection.vue'
import { PROVIDER_PROTOCOLS, providerProtocol } from '../provider-presets'
import type { LocalModelLoadSettings } from '../model-load-settings'
import { useProviderEditor, type ProviderFormValue } from '../use-provider-editor'

/// 提供商编辑器：表单域（回填 / 模型 / 导入 / 扫描 / 保存载荷）在 `use-provider-editor`，
/// 模型列表在 `ProviderModelsSection`；这里只留弹窗骨架、滚动区、快捷键与两个子弹窗。

const props = defineProps<{
  open: boolean
  editingId: string | null
  value: ProviderFormValue
  saving?: boolean
  error?: string
  defaultModelsDirectory?: string
  keyConfigured?: boolean
}>()
const dialogEl = ref<HTMLElement | null>(null)
useFocusTrap(
  () => props.open,
  () => dialogEl.value
)

const emit = defineEmits<{
  close: []
  save: [value: ProviderFormValue]
}>()

const protocolOptions = PROVIDER_PROTOCOLS
const firstInput = ref<HTMLInputElement | null>(null)
const modelConfigModalOpen = ref(false)
const selectedModelConfig = ref<ModelDetailConfig | null>(null)
const loadSettingsOpen = ref(false)
const loadSettingsModel = ref<ModelDetailConfig | null>(null)

const {
  form,
  modelList,
  newModelInput,
  revealKey,
  showAdvanced,
  importOpen,
  importText,
  importError,
  importNote,
  scannedModels,
  scanningModels,
  scanError,
  scanDirectory,
  localSaveError,
  apiKeyPlaceholder,
  modelInputPlaceholder,
  loadSettingsProviderId,
  isLocalKind,
  formatSize,
  onAdvancedToggle,
  addModel,
  removeModel,
  applyImport,
  scanLocalModels,
  browseModelsDirectory,
  registerScanned,
  registerAllScanned,
  applyLoadSettings,
  hydrate,
  save
} = useProviderEditor({
  open: () => props.open,
  editingId: () => props.editingId,
  value: () => props.value,
  saving: () => props.saving === true,
  keyConfigured: () => props.keyConfigured === true,
  defaultModelsDirectory: () => props.defaultModelsDirectory,
  onSave: (value) => emit('save', value)
})

function close(): void {
  if (!props.saving) emit('close')
}

function openModelConfig(model: ModelDetailConfig): void {
  selectedModelConfig.value = model
  modelConfigModalOpen.value = true
}

function handleModelConfigSave(updated: ModelDetailConfig): void {
  const index = modelList.value.findIndex((item) => item.id === updated.id)
  if (index !== -1) {
    modelList.value[index] = { ...updated }
  }
  modelConfigModalOpen.value = false
  selectedModelConfig.value = null
}

/** 打开「模型加载配置」页（仅本地 GGUF 模型）。 */
function openLoadSettings(model: ModelDetailConfig): void {
  loadSettingsModel.value = model
  loadSettingsOpen.value = true
}

function handleLoadSettingsSaved(load: LocalModelLoadSettings | null): void {
  const updated = applyLoadSettings(loadSettingsModel.value, load)
  if (updated) loadSettingsModel.value = updated
}

function handleKeydown(event: KeyboardEvent): void {
  if (event.key === 'Escape') close()
  if ((event.ctrlKey || event.metaKey) && event.key === 'Enter') {
    event.preventDefault()
    save()
  }
}

watch(
  () => props.open,
  (open, previous) => {
    if (open) {
      void hydrate().then(() => nextTick(() => firstInput.value?.focus()))
      document.addEventListener('keydown', handleKeydown)
      return
    }
    if (previous) document.removeEventListener('keydown', handleKeydown)
  },
  { immediate: true }
)

onBeforeUnmount(() => document.removeEventListener('keydown', handleKeydown))
</script>

<template>
  <Teleport to="body">
    <Transition name="modal-fade">
      <div v-if="open" class="modal-backdrop provider-editor-backdrop" @mousedown.self="close">
        <form
          ref="dialogEl"
          class="provider-editor-dialog"
          role="dialog"
          aria-modal="true"
          aria-labelledby="provider-editor-title"
          @submit.prevent="save"
        >
          <header class="provider-editor-header">
            <div>
              <h2 id="provider-editor-title">{{ editingId ? '编辑模型提供商' : '新增模型提供商' }}</h2>
            </div>
            <button class="icon-button" type="button" title="关闭" :disabled="saving" @click="close">
              <X :size="18" />
            </button>
          </header>

          <div class="provider-editor-body">
            <div class="provider-import">
              <button
                type="button"
                class="provider-import-toggle"
                :aria-expanded="importOpen"
                @click="importOpen = !importOpen"
              >
                <ClipboardPaste :size="15" />
                <span>从 cURL / Python 导入</span>
                <small>自动识别 API 地址、密钥与模型</small>
              </button>
              <div v-if="importOpen" class="provider-import-body">
                <textarea
                  v-model="importText"
                  rows="6"
                  spellcheck="false"
                  placeholder='粘贴任意 OpenAI 兼容调用片段，例如：&#10;curl -X POST &apos;https://api.example.com/v1/chat/completions&apos; \\&#10;  -H &apos;Authorization: Bearer sk-...&apos; \\&#10;  -d &apos;{"model": "deepseek/deepseek-flash", ...}&apos;&#10;&#10;或 Python：&#10;client = OpenAI(api_key="sk-...", base_url="https://api.example.com/v1")&#10;client.chat.completions.create(model="deepseek/deepseek-flash", ...)'
                />
                <div class="provider-import-actions">
                  <small>仅在本地解析，不会上传；API Key 仍按加密引用保存。</small>
                  <button
                    type="button"
                    class="secondary-button compact-button"
                    :disabled="!importText.trim()"
                    @click="applyImport"
                  >
                    <Wand2 :size="14" /> 解析并填入
                  </button>
                </div>
                <p v-if="importError" class="provider-import-error">{{ importError }}</p>
                <p v-else-if="importNote" class="provider-import-note">{{ importNote }}</p>
              </div>
            </div>

            <section class="provider-form-section">
              <div class="provider-section-heading">
                <strong>基本信息</strong>
              </div>
              <div class="provider-form-grid">
                <label>
                  <FieldLabel
                    en="Provider ID"
                    zh="提供商 ID"
                    help="用于模型引用和配置文件的唯一标识，例如 openai。创建后不可修改。"
                    required
                  />
                  <input
                    ref="firstInput"
                    v-model="form.id"
                    :disabled="!!editingId"
                    :placeholder="providerProtocol(form.kind)?.value ?? 'openai'"
                    autocomplete="off"
                  />
                </label>
                <label>
                  <FieldLabel en="Display Name" zh="显示名称" help="仅用于界面展示；留空时会使用提供商 ID。" />
                  <input
                    v-model="form.name"
                    :placeholder="providerProtocol(form.kind)?.label ?? 'OpenAI'"
                    autocomplete="off"
                  />
                </label>
                <label>
                  <FieldLabel
                    en="Protocol"
                    zh="接口协议"
                    help="选择服务端实际兼容的请求格式；协议与 API 地址必须匹配。"
                    required
                  />
                  <SelectMenu v-model="form.kind" label="接口协议" :options="protocolOptions" :menu-min-width="300" />
                </label>
                <label v-if="form.kind !== 'local'">
                  <FieldLabel
                    en="Base URL"
                    zh="API 地址"
                    help="模型服务的 API 根地址。OpenAI 兼容服务通常以 /v1 结尾。"
                    required
                  />
                  <input v-model="form.baseUrl" placeholder="https://api.openai.com/v1" spellcheck="false" />
                </label>
                <label v-if="form.kind !== 'local'" class="span-2">
                  <FieldLabel
                    en="Model List URL"
                    zh="模型列表 URL"
                    help="获取模型目录的地址；留空时自动使用 API 地址下的 /models 接口。"
                  />
                  <input v-model="form.modelListUrl" placeholder="留空自动推断 /models" spellcheck="false" />
                </label>
                <label v-if="form.kind === 'local'" class="span-2">
                  <FieldLabel
                    en="Models Directory"
                    zh="模型目录"
                    help="存放 GGUF 模型文件的目录；留空时使用运行时默认目录（仓库 models 目录或 ~/.haoyue/models）。"
                    required
                  />
                  <span class="directory-control">
                    <input
                      v-model="form.modelsDirectory"
                      placeholder="例如 E:\GitHub\haoyue\models"
                      spellcheck="false"
                      @keydown.enter.prevent="scanLocalModels"
                    />
                    <button type="button" class="secondary-button compact-button" @click="browseModelsDirectory">
                      <FolderOpen :size="14" /> 浏览…
                    </button>
                    <button
                      type="button"
                      class="secondary-button compact-button"
                      :disabled="scanningModels"
                      @click="scanLocalModels"
                    >
                      <RefreshCw :size="14" :class="{ spin: scanningModels }" />
                      {{ scanningModels ? '扫描中…' : '扫描模型' }}
                    </button>
                  </span>
                  <small v-if="scanError" class="scan-error">{{ scanError }}</small>
                  <small v-else-if="scanDirectory" class="scan-hint">扫描目录：{{ scanDirectory }}</small>
                </label>
              </div>
            </section>

            <section class="provider-form-section">
              <div class="provider-section-heading">
                <strong>{{ form.kind === 'local' ? '模型' : '鉴权与模型' }}</strong>
              </div>
              <div class="provider-form-grid">
                <div v-if="form.kind !== 'local'" class="span-2 key-field-block">
                  <label>
                    <FieldLabel
                      en="API Key"
                      zh="API 密钥"
                      help="已保存的密钥加密落盘且界面永不回显。留空保存表示保持不变；只有勾选删除才会清除。"
                    />
                    <span class="password-control">
                      <input
                        v-model="form.apiKey"
                        :type="revealKey ? 'text' : 'password'"
                        :placeholder="apiKeyPlaceholder"
                        autocomplete="new-password"
                      />
                      <button
                        type="button"
                        :title="revealKey ? '隐藏输入内容' : '显示输入内容'"
                        @click="revealKey = !revealKey"
                      >
                        <EyeOff v-if="revealKey" :size="16" />
                        <Eye v-else :size="16" />
                      </button>
                    </span>
                  </label>
                  <div v-if="keyConfigured" class="key-state-row">
                    <small class="scan-hint">已保存 API Key（输入新值可覆盖）</small>
                    <label class="provider-advanced-check">
                      <input v-model="form.clearApiKey" type="checkbox" />
                      <span>删除已保存的 API Key</span>
                    </label>
                  </div>
                </div>
                <ProviderModelsSection
                  :kind="form.kind"
                  :models="modelList"
                  :scanned="scannedModels"
                  :new-input="newModelInput"
                  :input-placeholder="modelInputPlaceholder"
                  :format-size="formatSize"
                  @update:new-input="newModelInput = $event"
                  @add="addModel"
                  @remove="removeModel"
                  @configure="openModelConfig"
                  @load-settings="openLoadSettings"
                  @register="registerScanned"
                  @register-all="registerAllScanned"
                />
              </div>
            </section>

            <div class="provider-advanced-section">
              <label class="provider-advanced-check" style="margin-top: 10px">
                <input v-model="showAdvanced" type="checkbox" @change="onAdvancedToggle" />
                <span>高级选项</span>
              </label>

              <div v-if="showAdvanced" class="provider-advanced-content">
                <div class="provider-section-heading">
                  <strong>请求与路由</strong>
                </div>
                <div class="provider-form-grid three-columns">
                  <label>
                    <FieldLabel
                      en="Timeout"
                      zh="超时（秒）"
                      help="单次模型请求允许等待的最长时间；网络较慢或推理模型可适当调高。"
                    />
                    <input v-model.number="form.timeoutSeconds" type="number" min="5" step="1" />
                  </label>
                  <label>
                    <FieldLabel
                      en="Priority"
                      zh="优先级"
                      help="自动路由时的模型提供商顺序。数值越小优先级越高；相同数值按配置顺序选择。"
                    />
                    <input v-model.number="form.priority" type="number" step="1" />
                  </label>
                  <label>
                    <FieldLabel
                      en="Proxy"
                      zh="代理地址"
                      help="仅此模型提供商使用的 HTTP/HTTPS 代理；留空表示遵循运行时默认网络设置。"
                    />
                    <input v-model="form.proxy" placeholder="http://127.0.0.1:7890" spellcheck="false" />
                  </label>
                </div>
                <label class="provider-enabled-row">
                  <span>
                    <strong>启用</strong>
                    <small>允许该模型提供商参与模型选择和自动路由</small>
                  </span>
                  <input v-model="form.enabled" class="sr-only" type="checkbox" />
                  <span class="toggle-switch" aria-hidden="true"><span /></span>
                </label>
                <label class="provider-enabled-row">
                  <span>
                    <strong>提示词缓存</strong>
                    <small>保持稳定前缀；Anthropic 会发送原生 cache_control 检查点</small>
                  </span>
                  <input v-model="form.promptCaching" class="sr-only" type="checkbox" />
                  <span class="toggle-switch" aria-hidden="true"><span /></span>
                </label>

                <div class="provider-section-heading">
                  <strong>鉴权与兼容</strong>
                </div>
                <div class="provider-form-grid two-columns">
                  <label>
                    <FieldLabel
                      en="Organization"
                      zh="组织标识"
                      help="OpenAI 兼容服务用于计费归集的组织头（organization）。留空表示不发送。"
                    />
                    <input v-model="form.organization" placeholder="org-xxxx（留空不发送）" spellcheck="false" />
                  </label>
                  <label v-if="isLocalKind()">
                    <FieldLabel
                      en="Threads"
                      zh="推理线程数"
                      help="本地模型 CPU 推理线程数；留空交给 llama.cpp 按逻辑核心自选。GPU 层卸载后会剩余部分 CPU 层，调对能提吞吐。"
                    />
                    <input v-model.number="form.threads" type="number" min="1" step="1" placeholder="自动" />
                  </label>
                </div>
                <label v-if="isLocalKind()" class="provider-enabled-row">
                  <span>
                    <strong>KV 前缀复用</strong>
                    <small
                      >新提示词以上次解码结果为前缀时复用 KV
                      缓存，多步回合省掉重复预填充；前缀不匹配时自动整体重算。</small
                    >
                  </span>
                  <input v-model="form.localPrefixReuse" class="sr-only" type="checkbox" />
                  <span class="toggle-switch" aria-hidden="true"><span /></span>
                </label>
                <label class="provider-field-block">
                  <FieldLabel
                    en="Headers"
                    zh="自定义请求头"
                    help="一行一条 Name: Value。用于网关鉴权或灰度头。密钥类（Authorization / api-key / token）的值不会回传，显示为空串，留空即保持已存值。"
                  />
                  <textarea
                    v-model="form.headersText"
                    rows="3"
                    spellcheck="false"
                    placeholder="X-Gateway-Key: ******&#10;X-Tenant: haoyue"
                  />
                </label>
                <label class="provider-field-block">
                  <FieldLabel
                    en="Reasoning Effort Map"
                    zh="思考档位映射"
                    help="一行一条 level=wire，把中性档位映射到该供应商认识的取值。例：medium=high。"
                  />
                  <textarea
                    v-model="form.reasoningEffortMapText"
                    rows="2"
                    spellcheck="false"
                    placeholder="medium=high&#10;xhigh=max"
                  />
                </label>
              </div>
            </div>

            <div v-if="error || localSaveError" class="provider-editor-error">{{ error || localSaveError }}</div>
          </div>

          <footer class="provider-editor-footer">
            <span>按 Ctrl + Enter 保存</span>
            <div>
              <button class="secondary-button" type="button" :disabled="saving" @click="close">取消</button>
              <button class="secondary-button primary-action" type="submit" :disabled="saving || !form.id.trim()">
                <Save :size="15" /> {{ saving ? '正在保存…' : '保存模型提供商' }}
              </button>
            </div>
          </footer>
        </form>
      </div>
    </Transition>
  </Teleport>

  <ModelConfigModal
    :open="modelConfigModalOpen"
    :model="selectedModelConfig"
    :is-local="isLocalKind()"
    @close="modelConfigModalOpen = false"
    @save="handleModelConfigSave"
  />

  <ModelLoadSettingsDialog
    :open="loadSettingsOpen"
    :provider-id="loadSettingsProviderId"
    :model-id="loadSettingsModel?.id ?? null"
    :initial-load="loadSettingsModel?.load ?? null"
    @close="loadSettingsOpen = false"
    @saved="handleLoadSettingsSaved"
  />
</template>
