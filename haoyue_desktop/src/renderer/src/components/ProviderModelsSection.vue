<script setup lang="ts">
import { Eye, Gauge, Plus, Settings2, Trash2 } from '@lucide/vue'
import FieldLabel from './FieldLabel.vue'
import type { ModelDetailConfig } from './ModelConfigModal.vue'
import type { ScannedLocalModel } from '../use-provider-editor'
import { formatTokenCount } from '../app-helpers'

/**
 * 提供商编辑器里的模型区：添加模型、本地 GGUF 扫描结果、已注册模型行。
 * 所有变更都以事件抛给父级，本组件不持有表单状态。
 */
const props = defineProps<{
  kind: string
  models: ModelDetailConfig[]
  scanned: ScannedLocalModel[]
  newInput: string
  inputPlaceholder: string
  formatSize: (bytes: number) => string
}>()

const emit = defineEmits<{
  'update:newInput': [value: string]
  add: []
  remove: [index: number]
  configure: [model: ModelDetailConfig]
  loadSettings: [model: ModelDetailConfig]
  register: [model: ScannedLocalModel]
  registerAll: []
}>()

function isRegistered(model: ScannedLocalModel): boolean {
  return props.models.some((item) => item.id.toLowerCase() === model.id.toLowerCase())
}

function isLocal(): boolean {
  return props.kind === 'local'
}
</script>

<template>
  <div class="span-2 provider-models-block">
    <div class="provider-models-header">
      <FieldLabel
        en="Models"
        zh="模型列表"
        help="此模型提供商可用的模型。可点击每行右侧设置按钮配置多模态、视觉支持与上下文参数。"
        required
      />
      <small class="models-count-badge">{{ models.length }} 个模型</small>
    </div>

    <div class="model-add-bar">
      <input
        class="model-add-input"
        :value="newInput"
        :placeholder="inputPlaceholder"
        @input="emit('update:newInput', ($event.target as HTMLInputElement).value)"
        @keydown.enter.prevent="emit('add')"
      />
      <button
        type="button"
        class="secondary-button compact-button add-model-btn"
        :disabled="!newInput.trim()"
        @click="emit('add')"
      >
        <Plus :size="14" /> 添加模型
      </button>
    </div>

    <div v-if="isLocal() && scanned.length > 0" class="local-scan-block">
      <div class="local-scan-header">
        <small>模型目录中的 GGUF 文件（{{ scanned.length }}）</small>
        <button type="button" class="secondary-button compact-button" @click="emit('registerAll')">
          <Plus :size="13" /> 注册全部
        </button>
      </div>
      <div class="local-scan-list">
        <div v-for="model in scanned" :key="model.id" class="model-table-row">
          <div class="model-row-left">
            <span class="model-row-id" :title="model.path">{{ model.displayName }}</span>
            <span v-if="model.architecture" class="model-badge" :title="`架构：${model.architecture}`">{{
              model.architecture
            }}</span>
            <span class="model-badge context-badge">{{ formatSize(model.sizeBytes) }}</span>
            <span class="model-badge context-badge" :title="`训练上下文：${model.trainedContext ?? '未知'} Tokens`">
              {{ formatTokenCount(model.contextWindow) }}
            </span>
            <span
              v-if="model.quantization?.advice"
              class="model-badge quant-hint-badge"
              :title="model.quantization.advice"
            >
              {{ model.quantization.label || '低效量化' }} · 建议换 Q4_K_M
            </span>
          </div>
          <div class="model-row-actions">
            <button
              type="button"
              class="secondary-button compact-button"
              :disabled="isRegistered(model)"
              @click="emit('register', model)"
            >
              {{ isRegistered(model) ? '已注册' : '注册' }}
            </button>
          </div>
        </div>
      </div>
    </div>

    <div v-if="models.length === 0" class="models-empty-tip">
      {{
        isLocal() ? '暂未注册模型；填写模型目录后点击「扫描模型」一键注册' : '暂未添加模型，请在上方输入框添加模型 ID'
      }}
    </div>

    <div v-else class="provider-models-table">
      <div v-for="(model, idx) in models" :key="model.id" class="model-table-row">
        <div class="model-row-left">
          <span class="model-row-id">{{ model.id }}</span>
          <span v-if="model.vision" class="model-badge vision-badge" title="支持多模态 / 视觉">
            <Eye :size="11" /> 多模态
          </span>
          <span v-if="model.alias" class="model-badge alias-badge" :title="`别名: ${model.alias}`">
            {{ model.alias }}
          </span>
          <span
            class="model-badge context-badge"
            :title="`上下文窗口: ${(model.contextWindow || 1000000).toLocaleString()} Tokens`"
          >
            {{ formatTokenCount(model.contextWindow) }}
          </span>
        </div>
        <div class="model-row-actions">
          <button
            type="button"
            class="icon-button compact"
            title="配置模型参数与多模态"
            @click="emit('configure', model)"
          >
            <Settings2 :size="15" />
          </button>
          <button
            v-if="isLocal()"
            type="button"
            class="icon-button compact"
            title="模型加载配置（上下文 / 性能 / 内存 / 采样）"
            @click="emit('loadSettings', model)"
          >
            <Gauge :size="15" />
          </button>
          <button type="button" class="icon-button compact danger-icon" title="删除模型" @click="emit('remove', idx)">
            <Trash2 :size="15" />
          </button>
        </div>
      </div>
    </div>
  </div>
</template>
