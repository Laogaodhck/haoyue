import { describe, expect, it } from 'vitest'
import { capDiagnosticsLog, redactDiagnostics } from './diagnostics-export'

describe('诊断包日志脱敏与截断', () => {
  it('遮蔽常见 API Key / Token 形态', () => {
    const raw = [
      'OPENAI_API_KEY=sk-abcdefghijklmnop123456',
      'Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.payload.sig',
      '{"apiKey":"sk-secretsecretsecret"}',
      'token: ghp_1234567890abcdefghij'
    ].join('\n')
    const safe = redactDiagnostics(raw)
    expect(safe).not.toContain('sk-abcdefghijklmnop123456')
    expect(safe).not.toContain('eyJhbGciOiJIUzI1NiJ9')
    expect(safe).not.toContain('sk-secretsecretsecret')
    expect(safe).not.toContain('ghp_1234567890abcdefghij')
    expect(safe).toContain('***')
  })

  it('超长日志截断并注明原始长度', () => {
    const text = 'a'.repeat(300)
    const capped = capDiagnosticsLog(text, 100)
    expect(capped.startsWith('a'.repeat(100))).toBe(true)
    expect(capped).toContain('原始长度 300 字符')
    expect(capDiagnosticsLog('short', 100)).toBe('short')
  })
})
