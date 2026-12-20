import type { AppInfo } from '../../shared/ipc'
import { requestJson } from './daemon-json'
import {
  buildDiagnosticsBundle,
  diagnosticsFileName,
  type BundleCheck,
  type BundleModelUsage,
  type BundleTotals
} from './diagnostics-bundle'

/** 诊断包导出：设置页「诊断与用量」与顶部帮助菜单共用同一份采集与脱敏逻辑。 */

export interface DiagnosticsExportOptions {
  appInfo: AppInfo
  connected: boolean
  endpoint: string
  usageDays?: number
  logLines?: number
}

function totalFromUsage(usage: BundleModelUsage[]): BundleTotals {
  let calls = 0
  let failures = 0
  let tokens = 0
  let cachedTokens = 0
  let totalLatency = 0
  for (const item of usage) {
    calls += item.calls
    failures += item.failures
    const promptTokens = item.inputTokens
    const cached = 0
    tokens += promptTokens + item.outputTokens
    cachedTokens += cached
    totalLatency += item.avgLatencyMs * item.calls
  }
  const successRate = calls > 0 ? (calls - failures) / calls : 1.0
  const cacheEfficiency = tokens > 0 ? Math.min(100, Math.round((cachedTokens / tokens) * 100)) : 0
  const avgLatencyMs = calls > 0 ? Math.round(totalLatency / calls) : 0
  return { calls, failures, successRate, tokens, cachedTokens, cacheEfficiency, avgLatencyMs }
}

interface RawUsageRow extends BundleModelUsage {
  totalInputTokens?: number
  cachedInputTokens?: number
}

/** 导出脱敏诊断包并返回用户选择的保存路径；用户取消保存时返回 null。失败时抛错由调用方提示。 */
export async function exportDiagnosticsToFile(options: DiagnosticsExportOptions): Promise<string | null> {
  const usageDays = options.usageDays ?? 14
  const safe = async <T>(promise: Promise<T>, fallback: T): Promise<T> => {
    try {
      return await promise
    } catch {
      return fallback
    }
  }
  const [rawChecks, rawUsage, tail, crashDumps] = await Promise.all([
    safe(requestJson<BundleCheck[]>('doctor.run'), [] as BundleCheck[]),
    safe(requestJson<RawUsageRow[]>('usage.get', { days: usageDays }), [] as RawUsageRow[]),
    safe(window.haoyue.readDaemonLogTail(options.logLines ?? 400), { text: '', path: '', totalBytes: 0, skippedBytes: 0, error: '' }),
    safe(window.haoyue.app.getCrashDumps(), { dir: '', files: [] })
  ])
  const usage: BundleModelUsage[] = (Array.isArray(rawUsage) ? rawUsage : []).map((row) => ({
    provider: row.provider ?? '',
    model: row.model ?? '',
    calls: row.calls ?? 0,
    failures: row.failures ?? 0,
    inputTokens: (row.totalInputTokens && row.totalInputTokens > 0 ? row.totalInputTokens : row.inputTokens) ?? 0,
    outputTokens: row.outputTokens ?? 0,
    avgLatencyMs: row.avgLatencyMs ?? 0,
    successRate: row.successRate ?? 1
  }))
  // 缓存命中 token 不在 BundleModelUsage 中，单独累加后覆盖 totals。
  const cachedTokens = (Array.isArray(rawUsage) ? rawUsage : []).reduce(
    (sum, row) => sum + (row.cachedInputTokens ?? 0),
    0
  )
  const totals = totalFromUsage(usage)
  totals.cachedTokens = cachedTokens
  totals.cacheEfficiency = totals.tokens > 0 ? Math.min(100, Math.round((cachedTokens / totals.tokens) * 100)) : 0

  const generatedAt = new Date()
  const logTail = tail.error ? `读取失败：${tail.error}` : tail.text
  const bundle = buildDiagnosticsBundle({
    generatedAt,
    appVersion: options.appInfo.version,
    platform: options.appInfo.platform,
    logDir: options.appInfo.logDir,
    daemonLogFile: options.appInfo.daemonLogFile,
    daemonConnected: options.connected,
    daemonEndpoint: options.endpoint,
    usageDays,
    checks: Array.isArray(rawChecks) ? rawChecks : [],
    usage,
    totals,
    logTail,
    logBytes: tail.totalBytes,
    skippedLogBytes: tail.skippedBytes
  })
  const crashSection = [
    '',
    '## 本地崩溃转储（未上传）',
    `- 目录：${crashDumps.dir || '（无）'}`,
    ...(crashDumps.files.length > 0
      ? crashDumps.files.map((file) => `- ${file.name}（${file.sizeBytes} B，${file.modifiedAt}）`)
      : ['- （没有崩溃转储文件）']),
    ''
  ].join('\n')
  return window.haoyue.saveTextFile(diagnosticsFileName(generatedAt), `${bundle}${crashSection}`)
}