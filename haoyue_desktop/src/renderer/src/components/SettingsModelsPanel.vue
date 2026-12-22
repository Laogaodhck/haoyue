<script setup lang="ts">
import { ref } from 'vue'
import { Check, GripVertical, KeyRound, LoaderCircle, Plus, RefreshCw, Settings2, Trash2, X } from '@lucide/vue'
import SelectMenu from './SelectMenu.vue'
import ProviderEditorDialog from './ProviderEditorDialog.vue'
import SettingsRoutingPanel from './SettingsRoutingPanel.vue'
import SettingsIntegrationsPanel from './SettingsIntegrationsPanel.vue'
import { providerKindLabel } from '../provider-presets'
import {
  capabilityChips,
  editProvider,
  fetchProviderModels,
  formatTokens,
  newProvider,
  removeProvider,
  saveProvider,
  switchModel,
  testProvider,
  useModelCatalog,
  useProvider,
  verifyModel
} from '../model-catalog'

const {
  providers,
  models,
  selectedModel,
  activeModel,
  modelOptions,
  action,
  providerEditorOpen,
  editingProviderId,
  providerForm,
  modelTestState,
  editorError
} = useModelCatalog()

const props = defineProps<{
  connected: boolean
  visionModel: string
  visionOptions: Array<{ value: string; label: string; description?: string; disabled?: boolean }>
}>()

const emit = defineEmits<{
  'update:visionModel': [value: string]
  saveVision: []
}>()

const showModelCatalog = ref(false)

/** 离线时空列表不能写成「尚未配置」——那会被读成"配置丢了"。 */
function emptyCopy(empty: string): string {
  return props.connected ? empty : '运行时未连接，暂时读不到数据（离线 ≠ 没有配置）'
}
</script>

<template>
  <div class="settings-section-heading">
    <div>
      <h3>模型与提供商</h3>
      <p>{{ activeModel?.ref || '未选择模型' }}</p>
    </div>
    <button class="secondary-button" @click="newProvider"><Plus :size="15" /> 模型提供商</button>
  </div>

  <section class="settings-group compact-group">
    <div class="settings-row">
      <div>
        <strong>视觉子智能体模型</strong
        ><small
          >处理图像回合（聊天附件、屏幕截图）的模型；仅列出支持视觉能力的模型，自动 =
          使用路由链中第一个支持视觉的模型</small
        >
      </div>
      <div class="row-actions model-actions">
        <SelectMenu
          :model-value="visionModel"
          class="settings-select model-select"
          :options="visionOptions"
          label="视觉子智能体模型"
          :menu-min-width="330"
          @update:model-value="emit('update:visionModel', $event)"
        />
        <button
          class="secondary-button primary-action"
          :disabled="action === 'agent.config.set:vision'"
          @click="emit('saveVision')"
        >
          保存
        </button>
      </div>
    </div>
    <div class="settings-row">
      <div>
        <strong>活动模型</strong
        ><small>{{ activeModel ? `${activeModel.contextWindow.toLocaleString()} 上下文` : '无可用模型' }}</small>
      </div>
      <div class="row-actions model-actions">
        <SelectMenu
          v-model="selectedModel"
          class="settings-select model-select"
          :options="modelOptions"
          label="活动模型"
          :menu-min-width="330"
        />
        <button class="secondary-button" :disabled="!selectedModel || action === 'model.verify'" @click="verifyModel">
          <LoaderCircle v-if="action === 'model.verify'" class="spin" :size="13" />
          <template v-else>加载验证</template>
        </button>
        <button class="secondary-button primary-action" :disabled="!selectedModel" @click="switchModel">使用</button>
      </div>
    </div>
    <div v-if="modelTestState" class="model-verify-state" :class="modelTestState.status" role="status">
      <LoaderCircle v-if="modelTestState.status === 'running'" class="spin" :size="14" />
      <Check v-else-if="modelTestState.status === 'ok'" :size="14" />
      <X v-else :size="14" />
      <span class="model-verify-detail">{{ modelTestState.detail }}</span>
      <button v-if="modelTestState.status === 'fail'" class="secondary-button compact-button" @click="verifyModel">
        <RefreshCw :size="13" /> 重试
      </button>
      <button class="icon-button compact model-verify-dismiss" title="收起" @click="modelTestState = null">
        <X :size="13" />
      </button>
    </div>
  </section>

  <section v-if="activeModel" class="settings-group" aria-label="模型参数">
    <div class="model-params-header">
      <strong>模型参数</strong>
      <button class="secondary-button compact-button" @click="showModelCatalog = !showModelCatalog">
        {{ showModelCatalog ? '收起全部模型' : `全部模型（${models.length}）` }}
      </button>
    </div>
    <div class="model-params-grid">
      <div class="model-param">
        <small>上下文窗口</small>
        <strong :title="`${activeModel.contextWindow.toLocaleString()} Tokens`">{{
          formatTokens(activeModel.contextWindow)
        }}</strong>
      </div>
      <div class="model-param">
        <small>最大输出</small>
        <strong :title="`${activeModel.maxOutput.toLocaleString()} Tokens`">{{
          formatTokens(activeModel.maxOutput)
        }}</strong>
      </div>
      <div class="model-param">
        <small>别名</small>
        <strong>{{ activeModel.alias || '—' }}</strong>
      </div>
      <div class="model-param">
        <small>提供商</small>
        <strong>{{ activeModel.provider }}</strong>
      </div>
    </div>
    <div v-if="capabilityChips(activeModel).length || activeModel.tags.length" class="model-capabilities">
      <span v-for="cap in capabilityChips(activeModel)" :key="cap" class="inline-badge cap-badge">{{ cap }}</span>
      <span v-for="tag in activeModel.tags" :key="tag" class="inline-badge tag-badge">{{ tag }}</span>
    </div>
    <div v-if="showModelCatalog" class="model-catalog" role="list">
      <div
        v-for="model in models"
        :key="model.ref"
        class="model-catalog-row"
        :class="{ active: model.active, disabled: !model.providerEnabled }"
        role="listitem"
      >
        <div class="model-catalog-main">
          <strong :title="model.ref">{{ model.ref }}</strong>
          <small
            >{{ model.provider }}<template v-if="model.alias"> · {{ model.alias }}</template></small
          >
        </div>
        <div class="model-catalog-params">
          <span class="model-param-chip" title="上下文窗口">{{ formatTokens(model.contextWindow) }} 上下文</span>
          <span class="model-param-chip" title="最大输出">{{ formatTokens(model.maxOutput) }} 输出</span>
          <span v-for="cap in capabilityChips(model)" :key="cap" class="inline-badge cap-badge">{{ cap }}</span>
          <span v-for="tag in model.tags" :key="tag" class="inline-badge tag-badge">{{ tag }}</span>
          <span v-if="model.active" class="inline-badge active-provider-badge">活动</span>
          <span v-if="!model.providerEnabled" class="inline-badge disabled-provider-badge">提供商已禁用</span>
        </div>
      </div>
    </div>
  </section>

  <section class="provider-switch-list" aria-label="提供商列表">
    <div v-if="providers.length === 0" class="empty-settings">{{ emptyCopy('尚未配置提供商') }}</div>
    <div
      v-for="provider in providers"
      :key="provider.id"
      class="provider-switch-card"
      :class="{ active: provider.active, disabled: !provider.enabled }"
      @click="!provider.active && useProvider(provider)"
    >
      <div class="provider-card-left">
        <GripVertical class="provider-drag-handle" :size="15" />
        <div class="provider-card-content">
          <div class="provider-card-header">
            <strong class="provider-card-title">{{ provider.name }}</strong>
            <span v-if="provider.active" class="inline-badge active-provider-badge">活动</span>
            <span v-if="!provider.enabled" class="inline-badge disabled-provider-badge">已禁用</span>
          </div>
          <div class="provider-card-sub">
            <span
              class="provider-url"
              :title="provider.kind === 'local' ? provider.defaultModelsDirectory : provider.baseUrl"
            >
              {{
                provider.kind === 'local'
                  ? provider.modelsDirectory || provider.defaultModelsDirectory || '默认模型目录'
                  : provider.baseUrl
              }}
            </span>
            <span class="provider-bullet">·</span>
            <span class="provider-meta-tag">{{ provider.models.length }} 个模型</span>
            <span class="provider-bullet">·</span>
            <span class="provider-meta-tag">{{ providerKindLabel(provider.kind) }}</span>
          </div>
        </div>
      </div>

      <div class="provider-card-actions" @click.stop>
        <span
          v-if="provider.kind !== 'local'"
          class="key-indicator"
          :title="provider.apiKeyConfigured ? '已配置 API Key' : '未配置 API Key'"
        >
          <KeyRound :size="15" :class="provider.apiKeyConfigured ? 'key-set' : 'key-missing'" />
        </span>
        <button
          class="secondary-button compact-button"
          :disabled="action === `provider.test:${provider.id}`"
          @click="testProvider(provider)"
        >
          <LoaderCircle v-if="action === `provider.test:${provider.id}`" class="spin" :size="13" />
          <template v-else>测试</template>
        </button>
        <button
          class="secondary-button compact-button"
          :disabled="action === `provider.models.fetch:${provider.id}`"
          @click="fetchProviderModels(provider)"
        >
          <RefreshCw :size="13" :class="{ spin: action === `provider.models.fetch:${provider.id}` }" />
          {{ provider.kind === 'local' ? '扫描注册' : '获取模型' }}
        </button>
        <button
          v-if="!provider.active"
          class="secondary-button compact-button primary-action"
          @click="useProvider(provider)"
        >
          使用
        </button>
        <button class="icon-button compact" title="编辑提供商与模型" @click="editProvider(provider)">
          <Settings2 :size="15" />
        </button>
        <button class="icon-button compact danger-icon" title="删除提供商" @click="removeProvider(provider)">
          <Trash2 :size="15" />
        </button>
      </div>
    </div>
  </section>
  <!-- 11. 凡是「模型相关」的都归到这一页：路由容灾、图像生成、文档渲染、嵌入模型。 -->
  <SettingsRoutingPanel :connected="connected" />

  <SettingsIntegrationsPanel :connected="connected" />

  <ProviderEditorDialog
    :open="providerEditorOpen"
    :editing-id="editingProviderId"
    :value="providerForm"
    :key-configured="providers.find((p) => p.id === editingProviderId)?.apiKeyConfigured ?? false"
    :saving="action === 'provider.save'"
    :error="editorError"
    :default-models-directory="providers.find((provider) => provider.kind === 'local')?.defaultModelsDirectory"
    @close="providerEditorOpen = false"
    @save="saveProvider"
  />
</template>
