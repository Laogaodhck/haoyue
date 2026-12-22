import { describe, expect, it } from 'vitest'
import type { ThreadItem } from './types'
import {
  cancelParams,
  classifyModelError,
  classifyTurnFailure,
  extractModelError,
  formatContextRatio,
  formatInferenceFootnote,
  formatPreloadLabel,
  formatTokenCount,
  formatTurnFailure,
  messageMatches,
  normalizePath,
  pathName,
  samePath,
  sessionStats,
  stripModelErrorBlock
} from './app-helpers'

describe('formatTokenCount', () => {
  it('formats millions with M suffix correctly without unnecessary trailing zeros', () => {
    expect(formatTokenCount(1_280_000)).toBe('1.28M')
    expect(formatTokenCount(1_000_000)).toBe('1M')
    expect(formatTokenCount(2_000_000)).toBe('2M')
    expect(formatTokenCount(1_500_000)).toBe('1.5M')
    expect(formatTokenCount(10_000_000)).toBe('10M')
  })

  it('formats thousands with k suffix correctly', () => {
    expect(formatTokenCount(128_000)).toBe('128k')
    expect(formatTokenCount(64_000)).toBe('64k')
    expect(formatTokenCount(32_000)).toBe('32k')
    expect(formatTokenCount(8_192)).toBe('8k')
    expect(formatTokenCount(1_000)).toBe('1k')
  })

  it('falls back to 1M default when undefined', () => {
    expect(formatTokenCount(undefined)).toBe('1M')
    expect(formatTokenCount(0)).toBe('1M')
  })

  it('formats values under 1000 as plain numbers', () => {
    expect(formatTokenCount(512)).toBe('512')
  })
})

describe('path helpers', () => {
  it('normalizes and compares paths correctly', () => {
    expect(normalizePath('C:\\Project\\Haoyue\\')).toBe('c:/project/haoyue')
    expect(samePath('C:\\Project\\Haoyue', 'c:/project/haoyue/')).toBe(true)
    expect(pathName('C:\\Project\\Haoyue')).toBe('Haoyue')
  })
})

describe('attachment helpers', () => {
  it('formats prompt with attached files including filenames and absolute paths', async () => {
    const { formatPromptWithFiles, parseAttachmentsFromText } = await import('./app-helpers')
    const files = [
      { id: '1', name: '简历.pdf', path: 'C:\\Users\\zhang\\Documents\\简历.pdf', sizeBytes: 1024, extension: 'pdf' },
      { id: '2', name: 'config.ts', path: 'E:\\Project\\Haoyue\\config.ts', sizeBytes: 2048, extension: 'ts' }
    ]
    const prompt = formatPromptWithFiles('帮我分析简历', files)
    expect(prompt).toContain('简历.pdf')
    expect(prompt).toContain('C:\\Users\\zhang\\Documents\\简历.pdf')
    expect(prompt).toContain('config.ts')
    expect(prompt).toContain('帮我分析简历')

    const parsed = parseAttachmentsFromText(prompt)
    expect(parsed.content).toBe('帮我分析简历')
    expect(parsed.files).toHaveLength(2)
    expect(parsed.files[0]!.name).toBe('简历.pdf')
    expect(parsed.files[0]!.path).toBe('C:\\Users\\zhang\\Documents\\简历.pdf')
    expect(parsed.files[0]!.extension).toBe('pdf')
    expect(parsed.files[1]!.name).toBe('config.ts')
    expect(parsed.files[1]!.extension).toBe('ts')
  })

  it('handles empty content with default instruction', async () => {
    const { formatPromptWithFiles, parseAttachmentsFromText } = await import('./app-helpers')
    const files = [{ id: '1', name: 'doc.txt', path: 'C:\\doc.txt', sizeBytes: 100, extension: 'txt' }]
    const prompt = formatPromptWithFiles('', files)
    expect(prompt).toContain('请直接查看、分析并处理以上附加的文件。')
    const parsed = parseAttachmentsFromText(prompt)
    expect(parsed.content).toBe('')
    expect(parsed.files).toHaveLength(1)
  })
})

describe('formatMessageTime', () => {
  it('formats timestamp into M月d日 H:mm format', async () => {
    const { formatMessageTime } = await import('./app-helpers')
    // 2026-09-15 02:11:00 UTC -> Local time
    const date = new Date(2026, 8, 15, 2, 11) // September is month index 8
    expect(formatMessageTime(date.getTime())).toBe('9月15日 2:11')

    const date2 = new Date(2026, 8, 26, 14, 5)
    expect(formatMessageTime(date2.getTime())).toBe('9月26日 14:05')
  })

  it('returns empty string for invalid or missing timestamp', async () => {
    const { formatMessageTime } = await import('./app-helpers')
    expect(formatMessageTime(undefined)).toBe('')
    expect(formatMessageTime(0)).toBe('')
    expect(formatMessageTime(NaN)).toBe('')
  })
})

describe('hydrateMessages', () => {
  it('preserves message timestamp from backend', async () => {
    const { hydrateMessages } = await import('./app-helpers')
    const ts1 = 1757890000000
    const ts2 = 1757890060000
    const hydrated = hydrateMessages({
      id: 'session-1',
      createdAt: '2026-09-15T02:11:00Z',
      updatedAt: '2026-09-15T02:12:00Z',
      messages: [
        { role: 'user', text: 'hello', timestamp: ts1 },
        { role: 'assistant', text: 'hi', timestamp: ts2 }
      ]
    })
    expect(hydrated).toHaveLength(2)
    expect(hydrated[0]!.createdAt).toBe(ts1)
    expect(hydrated[1]!.createdAt).toBe(ts2)
  })

  it('keys messages by session-global ordinal so paged windows cannot collide', async () => {
    const { hydrateMessages } = await import('./app-helpers')
    const saved = {
      id: 'session-1',
      createdAt: '2026-09-15T02:11:00Z',
      updatedAt: '2026-09-15T02:12:00Z',
      messages: [
        { role: 'assistant' as const, text: '调用工具', toolCalls: [{ id: 'call-1', name: 'read_file' }] },
        { role: 'tool' as const, text: '内容', toolName: 'read_file', toolCallId: 'call-1' }
      ]
    }
    // 第一页（窗口起点 4）与更早一页（起点 2）分别 hydrate 后拼接：
    // 序号必须按全局位置生成，否则两页会出现同名 key。
    const recent = hydrateMessages(saved, 4)
    const earlier = hydrateMessages(saved, 2)
    expect(recent.map((message) => message.id)).toEqual(['session-1:4'])
    expect(earlier.map((message) => message.id)).toEqual(['session-1:2'])
    expect(recent[0]!.tools![0]!.id).toBe('call-1')
    expect(recent[0]!.tools![0]!.detail).toBe('内容')
    expect(earlier[0]!.tools![0]!.detail).toBe('内容')
  })
})

describe('classifyModelError', () => {
  it.each([
    ['circuit open (cooling down)', '模型服务暂时不可用'],
    ['HTTP 429: rate limit exceeded', '请求被限流或配额不足'],
    ['quota exceeded for project', '请求被限流或配额不足'],
    ['HTTP 401 Unauthorized: invalid api key', '认证失败'],
    ['Request timed out after 120s', '请求超时'],
    ['Connection refused (ECONNRESET)', '网络连接失败'],
    ['no provider configured', '模型未配置'],
    ['something totally unexpected', '模型调用失败']
  ])('maps "%s" to a human summary', (detail, title) => {
    expect(classifyModelError(detail).title).toBe(title)
  })

  it('always provides an actionable suggestion', () => {
    const meta = classifyModelError('HTTP 500 internal error')
    expect(meta.suggestion.length).toBeGreaterThan(5)
    expect(meta.suggestion).toMatch(/重试|设置|检查|网络/)
  })
})

describe('extractModelError / stripModelErrorBlock', () => {
  const block = '半截回答\n\n模型调用失败：\n```text\n    HTTP 429: rate limit exceeded\n```'

  it('recovers the raw detail from persisted content', () => {
    expect(extractModelError(block)).toBe('HTTP 429: rate limit exceeded')
  })

  it('returns empty for content without an error block', () => {
    expect(extractModelError('正常回答')).toBe('')
  })

  it('strips the error block while keeping the real answer', () => {
    expect(stripModelErrorBlock(block)).toBe('半截回答')
    expect(stripModelErrorBlock('正常回答')).toBe('正常回答')
  })

  it('keeps earlier error blocks when a newer turn appended one', () => {
    const doubled = block + '\n\n后续正文\n\n模型调用失败：\n```text\n    boom\n```'
    expect(stripModelErrorBlock(doubled)).toBe('半截回答\n\n后续正文')
  })
})

describe('classifyTurnFailure / formatTurnFailure', () => {
  it('把首事件超时和连不上后台分开', () => {
    expect(classifyTurnFailure(new Error('请求超时：Runtime 在 30 秒内未响应'))).toBe('first_event_timeout')
    expect(classifyTurnFailure(new Error('Unable to connect to the named pipe'))).toBe('daemon_unreachable')
    expect(classifyTurnFailure(new Error('协议版本不兼容'))).toBe('daemon_unreachable')
    expect(classifyTurnFailure(new Error('daemon 返回错误：参数无效'))).toBe('request_failed')
  })

  it('文案不再一律说成连不上，且指出后台日志入口', () => {
    const timeout = formatTurnFailure(new Error('请求超时：Runtime 在 30 秒内未响应'))
    expect(timeout.content).not.toContain('无法连接')
    expect(timeout.content).toContain('设置 → 诊断')
    expect(timeout.detail).toBe('请求超时：Runtime 在 30 秒内未响应')
  })

  it('详情块可从 content 复原，正文只留提示语', () => {
    const failure = formatTurnFailure(new Error('HTTP 500: boom'))
    expect(extractModelError(failure.content)).toBe('HTTP 500: boom')
    expect(stripModelErrorBlock(failure.content)).not.toContain('```')
    expect(stripModelErrorBlock(failure.content)).toContain('这一回合失败了')
  })
})

describe('messageMatches', () => {
  const base = { id: 'm1', role: 'assistant' as const, content: '', createdAt: 1 }

  it('searches the answer text', () => {
    expect(messageMatches({ ...base, content: '读取了 src/main.ts' }, 'main.ts')).toBe(true)
  })

  it('also searches thinking content (H10)', () => {
    expect(messageMatches({ ...base, thinking: '先查 ContextPlanner 的预算逻辑' }, '预算')).toBe(true)
  })

  it('also searches tool names and details (H10)', () => {
    expect(
      messageMatches(
        {
          ...base,
          tools: [{ id: 't1', name: 'read_file', detail: 'haoyue_runtime/Agents/Agent.cs', state: 'done' }]
        },
        'agent.cs'
      )
    ).toBe(true)
    expect(
      messageMatches(
        {
          ...base,
          tools: [{ id: 't1', name: 'bash', detail: 'dotnet test', state: 'done' }]
        },
        'read_file'
      )
    ).toBe(false)
  })

  it('also searches the tool argument summary (P1-2.3)', () => {
    // 入参现在单独存 args，会话内搜索漏掉它就搜不到「到底跑的是哪条命令」。
    expect(
      messageMatches(
        {
          ...base,
          tools: [{ id: 't1', name: 'bash', args: 'pnpm typecheck', detail: 'exit 0', state: 'done' }]
        },
        'typecheck'
      )
    ).toBe(true)
  })
})

describe('cancelParams', () => {
  const thread = (extra: Partial<ThreadItem>): ThreadItem => ({
    id: 't1',
    title: '任务',
    updatedAt: 0,
    messages: [],
    ...extra
  })

  it('prefers the request id so only the stopped turn is affected', () => {
    expect(cancelParams(thread({ requestId: 7, sessionId: 's1' }))).toEqual({ requestId: 7 })
  })

  it('falls back to the session before the first event assigns a request id', () => {
    expect(cancelParams(thread({ sessionId: 's1' }))).toEqual({ sessionId: 's1' })
  })

  it('refuses an empty cancel, which would kill every turn on the connection', () => {
    expect(cancelParams(thread({}))).toBeNull()
  })
})

describe('formatContextRatio', () => {
  it('divides the latest single-round prompt by the model window', () => {
    expect(formatContextRatio(64_000, 128_000)).toBe(' | 上下文 50%')
    expect(formatContextRatio(20_000, 128_000)).toBe(' | 上下文 16%')
  })

  it('clamps runaway readings instead of showing absurd percentages', () => {
    expect(formatContextRatio(5_000_000, 128_000)).toBe(' | 上下文 999%')
  })

  it('stays silent without a reading or a known window', () => {
    expect(formatContextRatio(undefined, 128_000)).toBe('')
    expect(formatContextRatio(0, 128_000)).toBe('')
    expect(formatContextRatio(64_000, 0)).toBe('')
    expect(formatContextRatio(64_000, undefined)).toBe('')
  })
})

describe('formatPreloadLabel', () => {
  it('shows the warming percentage while weights load', () => {
    expect(formatPreloadLabel({ phase: 'Loading', percent: 0.624 })).toBe('本地模型预热中 62%')
  })

  it('frames a failed preload as recoverable, not as a broken client', () => {
    expect(formatPreloadLabel({ phase: 'Failed', percent: 1 })).toBe('本地模型预热失败，发送消息时将自动重试')
  })

  it('stays silent when there is nothing to report', () => {
    expect(formatPreloadLabel(null)).toBe('')
    expect(formatPreloadLabel(undefined)).toBe('')
  })
})

describe('formatInferenceFootnote', () => {
  const reading = {
    ttftMs: 1234.5,
    loadWaitMs: 300,
    prefillTokensPerSecond: 3400,
    decodeTokensPerSecond: 28,
    cacheHitRate: 0.92,
    prefixReuse: true
  }

  it('surfaces the full local inference reading as a composer footnote', () => {
    // 预热与 KV 复用的收益必须可感知：TTFT 含加载等待，prefill 为净口径。
    expect(formatInferenceFootnote(reading)).toBe(
      '首字 1.2s · 加载 0.3s · 预填 3.4k tok/s · 解码 28 tok/s · 缓存命中 92% · KV 复用'
    )
  })

  it('omits the load segment when weights were already warm', () => {
    expect(formatInferenceFootnote({ ...reading, loadWaitMs: 12 })).toBe(
      '首字 1.2s · 预填 3.4k tok/s · 解码 28 tok/s · 缓存命中 92% · KV 复用'
    )
  })

  it('omits the KV reuse tag when the prefix cache did not apply', () => {
    expect(formatInferenceFootnote({ ...reading, prefixReuse: false })).toBe(
      '首字 1.2s · 加载 0.3s · 预填 3.4k tok/s · 解码 28 tok/s · 缓存命中 92%'
    )
  })

  it('stays silent without telemetry (cloud calls) or without a first token', () => {
    expect(formatInferenceFootnote(null)).toBe('')
    expect(formatInferenceFootnote(undefined)).toBe('')
    expect(formatInferenceFootnote({ ...reading, ttftMs: 0 })).toBe('')
  })
})

describe('sessionStats', () => {
  const session = (extra: Record<string, unknown>) => ({
    id: 's1',
    createdAt: '2026-10-20T00:00:00Z',
    updatedAt: '2026-10-20T00:00:00Z',
    messages: [],
    ...extra
  })

  it('derives a per-round prompt proxy so the context ratio survives a reload', () => {
    // 累计口径 10 轮 × 20k = 200k：若直接拿来除以 128k 窗口会显示 156%（虚涨近 8 倍）。
    const stats = sessionStats(session({ llmRounds: 10, totalInputTokens: 200_000 }) as never)
    expect(stats.lastRoundInputTokens).toBe(20_000)
  })

  it('leaves the proxy undefined when no prompt was ever recorded', () => {
    expect(sessionStats(session({}) as never).lastRoundInputTokens).toBeUndefined()
  })
})
