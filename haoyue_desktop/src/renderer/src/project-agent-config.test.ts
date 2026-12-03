import { describe, expect, it } from 'vitest'
import {
  AUTO_VERIFY_OPTIONS,
  INHERIT_MODEL_OPTION,
  applyAgentConfig,
  blankAgentForm,
  modelOptionsFromCatalog,
  snapshotAgentForm
} from './project-agent-config'

describe('project agent config (3.6 工作区覆盖)', () => {
  it('snapshots a blank form as all-null (pure inherit)', () => {
    expect(snapshotAgentForm(blankAgentForm())).toEqual({
      provider: null,
      model: null,
      temperature: null,
      mode: null,
      language: null,
      personality: null,
      autoVerify: null,
      verifyCommand: null,
      verifyCommands: null,
      systemPrompt: null
    })
  })

  it('trims text, splits the verify chain and drops empty steps', () => {
    const form = {
      ...blankAgentForm(),
      provider: '  local  ',
      verifyCommands: '  dotnet build \n\n dotnet test  \n',
      verifyCommand: '   '
    }
    const snapshot = snapshotAgentForm(form)
    expect(snapshot.provider).toBe('local')
    expect(snapshot.verifyCommands).toEqual(['dotnet build', 'dotnet test'])
    expect(snapshot.verifyCommand).toBeNull()
  })

  it('rejects a non-numeric temperature instead of writing NaN', () => {
    const snapshot = snapshotAgentForm({ ...blankAgentForm(), temperature: 'abc' })
    expect(snapshot.temperature).toBeNull()
    expect(snapshotAgentForm({ ...blankAgentForm(), temperature: '0.7' }).temperature).toBe(0.7)
  })

  it('maps the tri-state auto-verify switch to true / false / inherit', () => {
    expect(snapshotAgentForm({ ...blankAgentForm(), autoVerify: 'on' }).autoVerify).toBe(true)
    expect(snapshotAgentForm({ ...blankAgentForm(), autoVerify: 'off' }).autoVerify).toBe(false)
    expect(snapshotAgentForm({ ...blankAgentForm(), autoVerify: 'inherit' }).autoVerify).toBeNull()
    expect(AUTO_VERIFY_OPTIONS.map((option) => option.value)).toEqual(['inherit', 'on', 'off'])
  })

  it('hydrates the form from a config document and round-trips it', () => {
    const form = blankAgentForm()
    applyAgentConfig(form, {
      provider: 'local',
      model: 'local/qwen3',
      temperature: 0.3,
      mode: 'plan',
      language: 'zh',
      personality: 'friendly',
      autoVerify: false,
      verifyCommand: 'pnpm build',
      verifyCommands: ['pnpm build', 'pnpm test'],
      systemPrompt: '只改前端'
    })
    expect(form.temperature).toBe('0.3')
    expect(form.autoVerify).toBe('off')
    expect(form.verifyCommands).toBe('pnpm build\npnpm test')
    // 回填后立刻快照应与原配置一致（保存时 diff 为空，不会写无意义的覆盖项）。
    expect(snapshotAgentForm(form)).toEqual({
      provider: 'local',
      model: 'local/qwen3',
      temperature: 0.3,
      mode: 'plan',
      language: 'zh',
      personality: 'friendly',
      autoVerify: false,
      verifyCommand: 'pnpm build',
      verifyCommands: ['pnpm build', 'pnpm test'],
      systemPrompt: '只改前端'
    })
  })

  it('prepends the inherit option when building model choices', () => {
    const options = modelOptionsFromCatalog([
      { ref: 'local/qwen3', provider: 'local', contextWindow: 32768 }
    ])
    expect(options[0]).toEqual(INHERIT_MODEL_OPTION)
    expect(options[1]).toMatchObject({ value: 'local/qwen3', label: 'local/qwen3' })
    expect(options[1]?.description).toContain('32,768')
  })
})
