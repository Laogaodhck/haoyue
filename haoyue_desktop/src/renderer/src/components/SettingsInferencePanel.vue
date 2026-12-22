<script setup lang="ts">
import { Download, Gauge, LoaderCircle, Save, Trash2, TriangleAlert, Zap } from '@lucide/vue'
import FieldLabel from './FieldLabel.vue'
import SelectMenu from './SelectMenu.vue'
import { useInferencePanel } from '../use-inference-panel'

/**
 * 设置 → 推理加速。
 *
 * 旧版这里是「本地推理参数」的第二个写入口：它写 provider.GpuLayers/FlashAttention/
 * KvCacheQuantization，而「模型与提供商 → 模型加载设置」写 model.Load.*；生效优先级是
 * 模型级覆盖提供商级，于是用户只要动过一次加载设置，本页的 FA/KV 就永久失效，
 * 界面没有任何提示。两个页面还各自写了不同字段来表达「上下文长度」。
 *
 * 现在的分工：
 * - 看板：每个本地模型最终生效的参数、来源层级、驻留状态（模型级 → 提供商级 → 默认）；
 * - 写入口唯一：模型级参数在「模型与提供商 → 模型加载设置」，本页只写「提供商级默认」
 *   并明确标注它会被模型级覆盖；
 * - 运维动作：预热 / 卸载 / 基准测试，以及显存治理的四个配置项。
 *
 * 回合预算与上下文压缩保留比例也从「智能体」搬到这里：它们决定单回合能烧多少推理资源。
 * 状态与动作全部在 use-inference-panel.ts，这里只保留模板绑定。
 */
const props = defineProps<{ connected: boolean }>()

const {
  models,
  selected,
  detail,
  loading,
  busy,
  note,
  error,
  governance,
  budgets,
  providerDefaults,
  providerLevelAvailable,
  providerLevelOpen,
  providerId,
  kvOptions,
  bench,
  benchResult,
  benchModel,
  modelOptions,
  overriddenByModel,
  effective,
  presets,
  presetName,
  formatBytes,
  relativeTime,
  saveGovernance,
  saveTurnBudgets,
  saveCompactionRatio,
  savePreset,
  applyPreset,
  removePreset,
  saveProviderLevel,
  preload,
  unload,
  runBenchmark
} = useInferencePanel(() => props.connected)
</script>

<template>
  <div class="inference-panel">
    <p v-if="error" class="inference-note is-error">{{ error }}</p>
    <p v-else-if="note" class="inference-note is-ok">{{ note }}</p>

    <section class="settings-group" aria-label="回合预算">
      <div class="settings-group-title">
        <strong>回合预算</strong>
        <small
          >单回合的 token、费用与墙钟时间上限（0 =
          不限）。超限的回合会先用一步给出进展总结再结束，并标记为「预算耗尽」。</small
        >
      </div>
      <div class="inference-grid">
        <label>
          <FieldLabel
            en="Turn Token Budget"
            zh="单回合 token 上限"
            help="本回合输入+输出 token 总量上限（0 = 不限）。只对回传用量的模型有效；达到上限后先用一步给出进展总结，仍不收尾则强制结束。"
          />
          <input v-model.number="budgets.turnTokenBudget" type="number" min="0" max="100000000" step="10000" />
        </label>
        <label>
          <FieldLabel
            en="Turn Cost Budget"
            zh="单回合费用上限"
            help="按模型 input/output 定价折算的本回合费用上限（0 = 不限），与用量统计同口径。"
          />
          <input v-model.number="budgets.turnCostBudget" type="number" min="0" max="100000" step="0.01" />
        </label>
        <label>
          <FieldLabel
            en="Turn Time Limit"
            zh="单回合时长上限（秒）"
            help="从发起到结束的墙钟时间上限（0 = 不限）。不依赖模型回传用量，本地模型也能靠它刹车。"
          />
          <input v-model.number="budgets.turnWallClockSeconds" type="number" min="0" max="86400" step="30" />
        </label>
      </div>
      <button type="button" class="secondary-button primary-action" :disabled="busy !== ''" @click="saveTurnBudgets">
        <LoaderCircle v-if="busy === 'budget'" class="spin" :size="14" />
        <Save v-else :size="14" /> 保存回合预算
      </button>
    </section>

    <section class="settings-group" aria-label="上下文压缩">
      <div class="settings-group-title">
        <strong>上下文压缩</strong>
        <small>上下文即将超出窗口时，最近对话按比例逐字保留，更早部分交给摘要代替。</small>
      </div>
      <div class="inference-grid">
        <label>
          <FieldLabel
            en="Compaction Tail Ratio"
            zh="压缩时保留的最近对话比例"
            help="上下文即将超出窗口时，最近对话按此比例逐字保留，更早部分交给摘要代替（0.1–0.9，默认 0.5）。大窗口云端模型可调小（多压缩，摘要调用命中前缀缓存更便宜）；小窗口本地模型可调大（多保留原文，少依赖摘要保真度）。"
          />
          <input v-model.number="budgets.compactionTailRatio" type="number" min="0.1" max="0.9" step="0.05" />
        </label>
      </div>
      <button
        type="button"
        class="secondary-button primary-action"
        :disabled="busy !== ''"
        @click="saveCompactionRatio"
      >
        <LoaderCircle v-if="busy === 'compaction'" class="spin" :size="14" />
        <Save v-else :size="14" /> 保存压缩比例
      </button>
    </section>

    <section v-if="models.length === 0" class="settings-group">
      <label class="provider-enabled-row">
        <span>
          <strong>暂无可配置的本地模型</strong>
          <small
            >本页只对 `kind: local` 的提供商与已注册的 GGUF 模型生效。请先在「模型与提供商」
            中添加本地提供商并注册模型。</small
          >
        </span>
      </label>
    </section>

    <template v-else>
      <section class="settings-group">
        <div class="inference-head">
          <div>
            <strong>当前生效参数</strong>
            <small
              >取值优先级：模型级（模型加载设置）→ 提供商级 →
              内置默认。自适应调优开启时最终档位由运行时按显存探测决定。</small
            >
          </div>
          <SelectMenu
            v-model="selected"
            class="settings-select"
            label="本地模型"
            :options="modelOptions"
            :menu-min-width="360"
            searchable
          />
        </div>

        <p v-if="loading" class="inference-note"><LoaderCircle class="spin" :size="14" /> 正在读取模型配置</p>

        <template v-else-if="detail">
          <div class="inference-params">
            <div v-for="row in effective" :key="row.label" class="inference-param">
              <span class="inference-param-label">{{ row.label }}</span>
              <span class="inference-param-value">{{ row.value }}</span>
              <span class="inference-param-source">{{ row.source }}</span>
              <span v-if="row.measured" class="inference-param-measured">实测 {{ row.measured }}</span>
            </div>
          </div>

          <p v-if="overriddenByModel.length > 0" class="inference-warning">
            <TriangleAlert :size="13" aria-hidden="true" />
            该模型已设置模型级参数（{{
              overriddenByModel.join('、')
            }}），下方「提供商级默认」对它的这些字段<b>不生效</b>。 要改它的这些参数，请到「模型与提供商 → 编辑该模型 →
            本地模型加载设置」。
          </p>

          <div class="inference-actions">
            <button type="button" class="secondary-button" :disabled="busy !== ''" @click="preload">
              <LoaderCircle v-if="busy === 'preload'" class="spin" :size="14" />
              <Download v-else :size="14" /> 预热权重
            </button>
            <button type="button" class="secondary-button" :disabled="busy !== ''" @click="unload">
              <LoaderCircle v-if="busy === 'unload'" class="spin" :size="14" />
              <Trash2 v-else :size="14" /> 卸载全部常驻
            </button>
            <span class="inference-inline-field">
              <input v-model.number="bench.runs" type="number" min="1" max="10" step="1" title="基准轮数" />
              <input
                v-model.number="bench.maxTokens"
                type="number"
                min="16"
                max="4096"
                step="16"
                title="每轮生成上限"
              />
              <button type="button" class="secondary-button" :disabled="busy !== ''" @click="runBenchmark">
                <LoaderCircle v-if="busy === 'bench'" class="spin" :size="14" />
                <Gauge v-else :size="14" /> 跑基准
              </button>
            </span>
          </div>

          <div v-if="benchResult && benchModel" class="inference-bench">
            <strong>{{ benchModel }}</strong>
            <span v-if="benchResult.steadyRuns === 0">轮数不足，无稳态样本（首轮含权重加载）</span>
            <template v-else>
              <span>TTFT 均值 {{ benchResult.ttftMsMean }} ms · P50 {{ benchResult.ttftMsP50 }} ms</span>
              <span
                >decode {{ benchResult.decodeTokensPerSecondMean }} tok/s · P50
                {{ benchResult.decodeTokensPerSecondP50 }}</span
              >
              <span>prefill {{ benchResult.prefillTokensPerSecondMean }} tok/s</span>
            </template>
          </div>
        </template>
      </section>

      <section class="settings-group">
        <div class="settings-group-title">
          <strong>驻留与显存治理</strong>
          <small>8GB 显卡上「同时驻留几个权重、闲置多久归还显存」比参数微调更影响体验。</small>
        </div>

        <div class="inference-grid">
          <label>
            <FieldLabel
              en="Max Resident"
              zh="同时驻留上限"
              help="本地权重同时驻留的最大个数（1-16，默认 2）。聊天模型与嵌入模型交替请求时不再互相卸载重载；超出后按最久未用驱逐。"
            />
            <input v-model.number="governance.localModelMaxResident" type="number" min="1" max="16" step="1" />
          </label>
          <label>
            <FieldLabel
              en="Concurrency"
              zh="推理并发槽"
              help="本地推理并发数（1-16，默认 1 = 严格串行、KV 前缀复用可用）。调大后每请求独立 context，显存随槽位增长，KV 前缀复用自动关闭。"
            />
            <input v-model.number="governance.localModelConcurrency" type="number" min="1" max="16" step="1" />
          </label>
          <label>
            <FieldLabel
              en="Idle Unload"
              zh="空闲回收（分钟）"
              help="权重空闲超过该时长后由运行时归还内存/显存（0 = 不回收，默认 20）。下一次请求按原签名重新加载。"
            />
            <input v-model.number="governance.localModelIdleUnloadMinutes" type="number" min="0" max="1440" step="5" />
          </label>
        </div>

        <label class="provider-enabled-row">
          <span>
            <strong>启动时预热活跃本地模型</strong>
            <small
              >运行时启动后在后台装入活跃模型权重（不阻塞启动、不占推理槽），第一条消息无需等加载。关闭则保持纯懒加载。</small
            >
          </span>
          <input v-model="governance.localModelPreload" class="sr-only" type="checkbox" />
          <span class="toggle-switch" aria-hidden="true"><span /></span>
        </label>

        <div v-if="detail?.residentInMemory" class="inference-resident">
          <Zap :size="13" aria-hidden="true" />
          <span
            >当前驻留 {{ detail.residentCount ?? 1 }}/{{ detail.maxResidentModels ?? governance.localModelMaxResident }}
            个权重 ·
            <template v-for="(slot, index) in detail.slots ?? []" :key="slot.path">
              <template v-if="index > 0">、</template>{{ slot.path?.split(/[\\/]/).pop() }} （{{
                formatBytes(slot.weightBytes)
              }}，最后使用 {{ relativeTime(slot.lastUsedUtc) }}）
            </template>
          </span>
        </div>
        <p v-else class="inference-note">
          当前没有常驻权重（首次请求会触发冷加载{{
            detail?.estimatedLoadMs ? `，预计约 ${Math.round((detail.estimatedLoadMs ?? 0) / 1000)} 秒` : ''
          }}）。
        </p>

        <button type="button" class="secondary-button primary-action" :disabled="busy !== ''" @click="saveGovernance">
          <LoaderCircle v-if="busy === 'governance'" class="spin" :size="14" />
          <Save v-else :size="14" /> 保存驻留策略
        </button>
      </section>

      <section v-if="providerLevelAvailable" class="settings-group">
        <button
          type="button"
          class="inference-disclosure"
          :aria-expanded="providerLevelOpen"
          @click="providerLevelOpen = !providerLevelOpen"
        >
          <strong>提供商级默认（{{ providerId }}）</strong>
          <small
            >{{
              providerLevelOpen ? '收起' : '展开'
            }}：仅对<b>没有</b>模型级设置的模型生效。模型级设置存在时这里改了也不会生效——这正是旧版「改了没用」的来源。</small
          >
        </button>

        <div v-if="providerLevelOpen">
          <div class="inference-grid">
            <label>
              <FieldLabel
                en="GPU Offload"
                zh="GPU 层卸载"
                help="卸载到 GPU 的层数（0-999，0 = 仅 CPU）。自适应调优开启时该值只作为上限参考。"
              />
              <input v-model.number="providerDefaults.gpuLayers" type="number" min="0" max="999" step="1" />
            </label>
            <label>
              <FieldLabel
                en="Context Length"
                zh="上下文长度"
                help="提供商级默认上下文（512-32768）。注意：模型注册的 contextWindow 与模型级加载设置都可能覆盖它。"
              />
              <input v-model.number="providerDefaults.contextLength" type="number" min="512" max="32768" step="512" />
            </label>
            <label>
              <FieldLabel
                en="KV Cache Quantization"
                zh="KV 缓存量化"
                help="量化 KV 缓存以降低显存占用；需要 Flash Attention 开启，否则保持 f16。"
              />
              <SelectMenu
                v-model="providerDefaults.kvCacheQuantization"
                class="settings-select"
                label="KV 缓存量化"
                :options="kvOptions"
              />
            </label>
          </div>
          <label class="provider-enabled-row">
            <span>
              <strong>Flash Attention（注意力加速）</strong>
              <small
                >启用 llama.cpp flash attention 内核，并解锁 KV 缓存量化。长上下文下对 decode/prefill
                与显存都有明显收益。</small
              >
            </span>
            <input v-model="providerDefaults.flashAttention" class="sr-only" type="checkbox" />
            <span class="toggle-switch" aria-hidden="true"><span /></span>
          </label>
          <div v-if="presets.length > 0" class="inference-presets">
            <span v-for="preset in presets" :key="preset.name" class="inference-preset-chip">
              <button
                type="button"
                class="preset-apply"
                :title="`GPU ${preset.gpuLayers} 层 · 上下文 ${preset.contextLength} · KV ${preset.kvCacheQuantization}`"
                @click="applyPreset(preset)"
              >
                {{ preset.name }}
              </button>
              <button
                type="button"
                class="preset-remove"
                :title="`删除预设 ${preset.name}`"
                @click="removePreset(preset)"
              >
                <Trash2 :size="12" />
              </button>
            </span>
          </div>
          <div class="inference-preset-save">
            <input
              v-model="presetName"
              placeholder="把当前提供商级默认存为预设，例如：GPU 全量卸载"
              @keydown.enter.prevent="savePreset"
            />
            <button type="button" class="secondary-button compact-button" @click="savePreset">
              <Save :size="13" /> 存为预设
            </button>
          </div>
          <button type="button" class="secondary-button" :disabled="busy !== ''" @click="saveProviderLevel">
            <LoaderCircle v-if="busy === 'provider'" class="spin" :size="14" />
            <Save v-else :size="14" /> 保存提供商级默认
          </button>
        </div>
      </section>
    </template>
  </div>
</template>

<style scoped src="./settings-inference-panel.css"></style>
