<script setup lang="ts">
import { computed, onMounted, ref, watch } from 'vue'
import { Activity, Check, Clock, FolderOpen, Gauge, RefreshCw, Save, ScrollText, X, Zap } from '@lucide/vue'
import type { AppInfo } from '../../../shared/ipc'
import { requestJson } from '../daemon-json'
import { buildDiagnosticsBundle, diagnosticsFileName } from '../diagnostics-bundle'
import UsageTrendChart, { type TimelinePoint } from './UsageTrendChart.vue'
import UsageModelBarChart from './UsageModelBarChart.vue'

const props = defineProps<{
  connected: boolean
  endpoint: string
}>()

const emit = defineEmits<{
  notice: [message: string]
  error: [message: string]
}>()

interface HealthCheck {
  name: string
  ok: boolean
  detail: string
  kind: 'runtime' | 'provider'
}

interface UsageInfo {
  provider: string
  model: string
  calls: number
  failures: number
  inputTokens: number
  totalInputTokens?: number
  cachedInputTokens?: number
  cacheCreationInputTokens?: number
  outputTokens: number
  totalTokens?: number
  avgLatencyMs: number
  successRate: number
}

interface ToolMetricInfo {
  tool: string
  calls: number
  failures: number
  successRate: number
  avgMs: number
  p95Ms: number
  maxMs: number
  timeouts: number
}

const loading = ref(false)
const action = ref('')
const usageDays = ref(14)
const checks = ref<HealthCheck[]>([])
const usage = ref<UsageInfo[]>([])
const toolMetrics = ref<ToolMetricInfo[]>([])
const timeline = ref<TimelinePoint[]>([])
const desktopInfo = ref<AppInfo | null>(null)
const logTail = ref('')
const logNote = ref('')
const logBytes = ref(0)
const logSkippedBytes = ref(0)
const logBusy = ref(false)

function promptInputTokens(item: UsageInfo): number {
  return item.totalInputTokens && item.totalInputTokens > 0 ? item.totalInputTokens : item.inputTokens
}

function cacheHitRate(item: UsageInfo): number {
  const cached = item.cachedInputTokens ?? 0
  const total = promptInputTokens(item)
  return total > 0 ? Math.min(100, Math.round((cached / total) * 100)) : 0
}

const totalUsage = computed(() => {
  let calls = 0
  let failures = 0
  let tokens = 0
  let cachedTokens = 0
  let totalLatency = 0

  for (const item of usage.value) {
    calls += item.calls
    failures += item.failures
    tokens += promptInputTokens(item) + item.outputTokens
    cachedTokens += item.cachedInputTokens ?? 0
    totalLatency += item.avgLatencyMs * item.calls
  }

  const successRate = calls > 0 ? (calls - failures) / calls : 1.0
  const cacheEfficiency = tokens > 0 ? Math.min(100, Math.round((cachedTokens / tokens) * 100)) : 0
  const avgLatencyMs = calls > 0 ? Math.round(totalLatency / calls) : 0

  return { calls, failures, tokens, cachedTokens, successRate, cacheEfficiency, avgLatencyMs }
})

async function loadDiagnostics(): Promise<void> {
  if (!props.connected) return
  loading.value = true
  try {
    const [healthData, usageData, timelineData, toolMetricData] = await Promise.all([
      requestJson<HealthCheck[]>('doctor.run'),
      requestJson<UsageInfo[]>('usage.get', { days: usageDays.value }),
      requestJson<TimelinePoint[]>('usage.timeline', { days: usageDays.value }),
      requestJson<ToolMetricInfo[]>('tool.metrics', { days: usageDays.value }).catch(() => [] as ToolMetricInfo[])
    ])
    checks.value = healthData
    usage.value = usageData
    timeline.value = timelineData
    toolMetrics.value = toolMetricData
    void loadDaemonLogTail()
  } catch (reason) {
    emit('error', reason instanceof Error ? reason.message : String(reason))
  } finally {
    loading.value = false
  }
}

const logFile = computed(() => desktopInfo.value?.daemonLogFile ?? '')

/**
 * 尾部行由主进程读取并脱敏，渲染进程拿不到文件路径以外的能力。
 */
async function loadDaemonLogTail(lines = 200): Promise<void> {
  logBusy.value = true
  try {
    if (!desktopInfo.value) desktopInfo.value = await window.haoyue.getAppInfo()
    const tail = await window.haoyue.readDaemonLogTail(lines)
    logBytes.value = tail.totalBytes
    logSkippedBytes.value = tail.skippedBytes
    logTail.value = tail.error ? `读取失败：${tail.error}` : tail.text
    if (tail.error) {
      logNote.value = tail.error
    } else if (tail.totalBytes === 0) {
      logNote.value = '日志还没有内容（后台未启动过，或刚轮转）'
    } else {
      const skipped = tail.skippedBytes > 0 ? ` · 之前 ${Math.round(tail.skippedBytes / 1024)} KB 已省略` : ''
      logNote.value = `${Math.round(tail.totalBytes / 1024)} KB · 末尾 ${lines} 行${skipped}`
    }
  } catch (reason) {
    logTail.value = ''
    logNote.value = reason instanceof Error ? reason.message : String(reason)
  } finally {
    logBusy.value = false
  }
}

function copyLogPath(): void {
  if (!logFile.value) return
  void navigator.clipboard.writeText(logFile.value).then(
    () => emit('notice', `已复制日志路径：${logFile.value}`),
    () => emit('notice', logFile.value)
  )
}

function openDaemonLogFolder(): void {
  const info = desktopInfo.value
  if (!info) return
  // 日志文件还没生成时展示目录，否则展示文件本身——两种都让人能把日志拷出来。
  void window.haoyue.showItemInFolder(logFile.value || info.logDir)
}

async function exportDiagnosticsBundle(): Promise<void> {
  action.value = 'diagnostics.bundle'
  try {
    await loadDaemonLogTail(400)
    if (!desktopInfo.value) desktopInfo.value = await window.haoyue.getAppInfo()
    const generatedAt = new Date()
    const info = desktopInfo.value
    const bundle = buildDiagnosticsBundle({
      generatedAt,
      appVersion: info.version,
      platform: info.platform,
      logDir: info.logDir,
      daemonLogFile: info.daemonLogFile,
      daemonConnected: props.connected,
      daemonEndpoint: props.endpoint,
      usageDays: usageDays.value,
      checks: checks.value,
      usage: usage.value,
      totals: totalUsage.value,
      logTail: logTail.value,
      logBytes: logBytes.value,
      skippedLogBytes: logSkippedBytes.value
    })
    const saved = await window.haoyue.saveTextFile(diagnosticsFileName(generatedAt), bundle)
    emit('notice', saved ? `诊断包已导出到 ${saved}` : '已取消导出')
  } catch (reason) {
    emit('error', reason instanceof Error ? reason.message : String(reason))
  } finally {
    action.value = ''
  }
}

watch(usageDays, () => {
  void loadDiagnostics()
})

onMounted(() => {
  void loadDiagnostics()
})
</script>

<template>
  <div class="settings-section-heading">
    <div>
      <h3>诊断与用量</h3>
      <p>运行时健康体检与智能体调用效能看板</p>
    </div>
    <div class="row-actions">
      <div class="days-segmented-filter">
        <button type="button" class="filter-chip" :class="{ active: usageDays === 7 }" @click="usageDays = 7">
          近 7 天
        </button>
        <button type="button" class="filter-chip" :class="{ active: usageDays === 14 }" @click="usageDays = 14">
          近 14 天
        </button>
        <button type="button" class="filter-chip" :class="{ active: usageDays === 30 }" @click="usageDays = 30">
          近 30 天
        </button>
      </div>
      <button class="secondary-button" :disabled="loading" @click="loadDiagnostics">
        <RefreshCw :size="15" :class="{ spin: loading }" /> 重新检查
      </button>
    </div>
  </div>

  <!-- KPI Metric Cards (No Cost) -->
  <section class="usage-kpi-grid">
    <div class="kpi-card">
      <div class="kpi-icon-badge kpi-indigo">
        <Gauge :size="18" />
      </div>
      <div class="kpi-data">
        <span class="kpi-title">总调用量</span>
        <div class="kpi-main-metric">
          <strong>{{ totalUsage.calls.toLocaleString() }}</strong>
          <span class="kpi-tag" :class="{ 'tag-success': totalUsage.successRate >= 0.95 }">
            {{ Math.round(totalUsage.successRate * 100) }}% 成功
          </span>
        </div>
        <small class="kpi-subtext">异常失败 {{ totalUsage.failures }} 次</small>
      </div>
    </div>

    <div class="kpi-card">
      <div class="kpi-icon-badge kpi-purple">
        <Activity :size="18" />
      </div>
      <div class="kpi-data">
        <span class="kpi-title">消耗 Tokens</span>
        <div class="kpi-main-metric">
          <strong>{{ totalUsage.tokens.toLocaleString() }}</strong>
        </div>
        <small class="kpi-subtext">输入 + 输出累计上下文处理量</small>
      </div>
    </div>

    <div class="kpi-card">
      <div class="kpi-icon-badge kpi-teal">
        <Zap :size="18" />
      </div>
      <div class="kpi-data">
        <span class="kpi-title">缓存节省效率</span>
        <div class="kpi-main-metric">
          <strong>{{ totalUsage.cacheEfficiency }}%</strong>
          <span class="kpi-tag tag-cyan">Prompt Cache</span>
        </div>
        <small class="kpi-subtext"> 命中 {{ totalUsage.cachedTokens.toLocaleString() }} Tokens </small>
      </div>
    </div>

    <div class="kpi-card">
      <div class="kpi-icon-badge kpi-amber">
        <Clock :size="18" />
      </div>
      <div class="kpi-data">
        <span class="kpi-title">平均响应延迟</span>
        <div class="kpi-main-metric">
          <strong>{{ totalUsage.avgLatencyMs }}</strong>
          <span class="kpi-unit">ms</span>
        </div>
        <small class="kpi-subtext">端到端网络与生成延迟均值</small>
      </div>
    </div>
  </section>

  <!-- Visual Charts Dashboard -->
  <section class="usage-charts-dashboard">
    <UsageTrendChart :data="timeline" />
    <UsageModelBarChart :items="usage" />
  </section>

  <!-- System Doctor Diagnostics -->
  <div class="diagnostics-sub-heading">
    <div>
      <h4>系统健康体检</h4>
      <small>{{ checks.filter((c) => c.ok).length }} / {{ checks.length }} 项检查通过</small>
    </div>
  </div>

  <section class="settings-group diagnostic-list">
    <div v-for="check in checks" :key="check.name" class="settings-row">
      <div>
        <strong>{{ check.name }}</strong
        ><small>{{ check.detail }}</small>
      </div>
      <span class="check-status" :class="{ ok: check.ok }">
        <Check v-if="check.ok" :size="15" />
        <X v-else :size="15" />
        {{ check.ok ? '正常' : '异常' }}
      </span>
    </div>
  </section>

  <!-- Daemon log & diagnostics bundle -->
  <div class="diagnostics-sub-heading">
    <div>
      <h4>后台日志与诊断包</h4>
      <small>{{ logNote || '后台原生输出落盘位置；崩溃、显存不足、首字慢的线索都在这里' }}</small>
    </div>
    <div class="diagnostics-log-actions">
      <button class="secondary-button" :disabled="!desktopInfo" @click="openDaemonLogFolder">
        <FolderOpen :size="15" /> 打开日志
      </button>
      <button class="secondary-button" :disabled="!logFile" @click="copyLogPath"><Save :size="15" /> 复制路径</button>
      <button class="secondary-button" :disabled="logBusy" @click="loadDaemonLogTail()">
        <RefreshCw :size="15" :class="{ spin: logBusy }" /> 刷新末尾
      </button>
      <button class="secondary-button" :disabled="Boolean(action)" @click="exportDiagnosticsBundle">
        <ScrollText :size="15" /> 导出诊断包
      </button>
    </div>
  </div>

  <section class="settings-group diagnostics-log-group">
    <div class="settings-row">
      <div>
        <strong>日志文件</strong>
        <small class="diagnostics-log-path">{{ logFile || '尚未取得路径' }}</small>
      </div>
    </div>
    <pre class="diagnostics-log-tail">{{ logTail || '（暂无日志内容）' }}</pre>
  </section>

  <!-- Model Usage Detail Table -->
  <div v-if="usage.length > 0" class="diagnostics-sub-heading">
    <div>
      <h4>模型用量明细</h4>
      <small>共 {{ usage.length }} 个活跃模型配置记录</small>
    </div>
  </div>

  <section v-if="usage.length > 0" class="usage-table-wrap">
    <table class="usage-table">
      <thead>
        <tr>
          <th style="text-align: left">模型</th>
          <th>调用</th>
          <th>成功率</th>
          <th>缓存命中</th>
          <th>普通输入</th>
          <th>生成输出</th>
          <th>总 Tokens</th>
          <th>平均延迟</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="item in usage" :key="`${item.provider}/${item.model}`">
          <td style="text-align: left">
            <div class="model-row-identity">
              <strong>{{ item.model }}</strong>
              <small>{{ item.provider }}</small>
            </div>
          </td>
          <td>{{ item.calls.toLocaleString() }}</td>
          <td>{{ Math.round(item.successRate * 100) }}%</td>
          <td>
            <span class="cache-rate">{{ cacheHitRate(item) }}%</span>
            <small v-if="item.cachedInputTokens" class="table-sub-detail">
              命中 {{ item.cachedInputTokens.toLocaleString() }}
            </small>
          </td>
          <td>{{ Math.max(0, promptInputTokens(item) - (item.cachedInputTokens ?? 0)).toLocaleString() }}</td>
          <td>{{ item.outputTokens.toLocaleString() }}</td>
          <td>
            <strong class="total-tokens-cell">
              {{ (promptInputTokens(item) + item.outputTokens).toLocaleString() }}
            </strong>
          </td>
          <td>{{ Math.round(item.avgLatencyMs) }} ms</td>
        </tr>
      </tbody>
    </table>
  </section>

  <!-- Per-tool success rate & latency metrics -->
  <div class="diagnostics-sub-heading">
    <div>
      <h4>工具执行指标</h4>
      <small>
        {{
          toolMetrics.length > 0
            ? `共 ${toolMetrics.length} 个工具 · 反映成功率、平均 / P95 耗时与超时`
            : '暂无工具调用记录；执行一次工具后重新检查'
        }}
      </small>
    </div>
  </div>

  <section v-if="toolMetrics.length > 0" class="usage-table-wrap">
    <table class="usage-table">
      <thead>
        <tr>
          <th style="text-align: left">工具</th>
          <th>调用</th>
          <th>成功率</th>
          <th>平均耗时</th>
          <th>P95</th>
          <th>最大耗时</th>
          <th>超时</th>
        </tr>
      </thead>
      <tbody>
        <tr v-for="item in toolMetrics" :key="item.tool">
          <td style="text-align: left">
            <strong>{{ item.tool }}</strong>
            <small v-if="item.failures > 0" class="table-sub-detail">失败 {{ item.failures }} 次</small>
          </td>
          <td>{{ item.calls.toLocaleString() }}</td>
          <td>
            <span :class="['cache-rate', { 'rate-warn': item.successRate < 90 }]"
              >{{ Math.round(item.successRate) }}%</span
            >
          </td>
          <td>{{ Math.round(item.avgMs).toLocaleString() }} ms</td>
          <td>{{ item.p95Ms.toLocaleString() }} ms</td>
          <td>{{ item.maxMs.toLocaleString() }} ms</td>
          <td>{{ item.timeouts.toLocaleString() }}</td>
        </tr>
      </tbody>
    </table>
  </section>
</template>
