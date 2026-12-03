import { beforeEach, describe, expect, it, vi } from 'vitest'
import { nextTick } from 'vue'

vi.mock('./daemon-rpc', () => ({ daemonRequest: vi.fn() }))

import { daemonRequest } from './daemon-rpc'
import { useProviderEditor, type ProviderFormValue } from './use-provider-editor'

const daemonMock = vi.mocked(daemonRequest)

function value(overrides: Partial<ProviderFormValue> = {}): ProviderFormValue {
  return {
    id: 'openai',
    name: 'OpenAI',
    kind: 'openai',
    baseUrl: 'https://api.openai.com/v1',
    modelListUrl: '',
    apiKey: '',
    clearApiKey: false,
    models: 'gpt-5\ngpt-5-mini',
    modelsDirectory: '',
    enabled: true,
    priority: 0,
    timeoutSeconds: 120,
    proxy: '',
    promptCaching: true,
    organization: '',
    threads: null,
    localPrefixReuse: true,
    headersText: '',
    reasoningEffortMapText: '',
    ...overrides
  }
}

function setup(overrides: Partial<ProviderFormValue> = {}, editingId: string | null = 'openai') {
  const onSave = vi.fn()
  const api = useProviderEditor({
    open: () => true,
    editingId: () => editingId,
    value: () => value(overrides),
    saving: () => false,
    keyConfigured: () => false,
    defaultModelsDirectory: () => 'E:/models',
    onSave
  })
  return { ...api, onSave }
}

beforeEach(() => {
  vi.clearAllMocks()
})

describe('useProviderEditor', () => {
  it('回填时把 models 文本拆成模型列表，默认高级项关闭并回到默认值', async () => {
    const api = setup()
    await api.hydrate()
    expect(api.form.id).toBe('openai')
    expect(api.modelList.value.map((model) => model.id)).toEqual(['gpt-5', 'gpt-5-mini'])
    expect(api.showAdvanced.value).toBe(false)
    expect(api.form.timeoutSeconds).toBe(120)
  })

  it('存在自定义高级项时展开高级区并保留原值', async () => {
    const api = setup({ priority: 5, proxy: 'http://127.0.0.1:7890' })
    await api.hydrate()
    expect(api.showAdvanced.value).toBe(true)
    expect(api.form.priority).toBe(5)
    expect(api.form.proxy).toBe('http://127.0.0.1:7890')
  })

  it('添加模型支持逗号/换行批量并跳过重复 id', () => {
    const api = setup()
    api.newModelInput.value = 'gpt-5, gpt-5.1\nGPT-5'
    api.addModel()
    expect(api.modelList.value.map((model) => model.id)).toEqual(['gpt-5', 'gpt-5.1'])
    expect(api.newModelInput.value).toBe('')
  })

  it('cURL 导入回填地址、密钥与模型，并清空粘贴内容', () => {
    const api = setup({}, null)
    api.importText.value = `curl -X POST 'https://tokenhub.example.com/v1/chat/completions' \\
  -H 'Authorization: Bearer sk-test-key' \\
  -d '{"model": "deepseek/deepseek-flash"}'`
    api.applyImport()
    expect(api.form.baseUrl).toBe('https://tokenhub.example.com/v1')
    expect(api.form.apiKey).toBe('sk-test-key')
    expect(api.modelList.value.map((model) => model.id)).toContain('deepseek/deepseek-flash')
    expect(api.importText.value).toBe('')
    expect(api.importNote.value).toContain('已回填')
  })

  it('无法识别的内容给出错误且不动字段', async () => {
    const api = setup()
    await api.hydrate()
    api.importText.value = '今天天气不错'
    api.applyImport()
    expect(api.importError.value).toContain('未能识别')
    expect(api.form.baseUrl).toBe('https://api.openai.com/v1')
  })

  it('本地提供商保存时拦截非 GGUF 与 mmproj 文件', async () => {
    const api = setup({ kind: 'local', models: 'model.bin' })
    await api.hydrate()
    api.save()
    expect(api.localSaveError.value).toContain('必须为 .gguf')
    expect(api.onSave).not.toHaveBeenCalled()

    api.modelList.value = [{ id: 'mmproj-vision.gguf', contextWindow: 1000, maxOutput: 100, vision: false }]
    api.save()
    expect(api.localSaveError.value).toContain('mmproj')
    expect(api.onSave).not.toHaveBeenCalled()
  })

  it('未展开高级区时保存把高级字段压回默认', async () => {
    const api = setup({ priority: 5, proxy: 'http://x' })
    await api.hydrate()
    api.showAdvanced.value = false
    api.save()
    expect(api.onSave).toHaveBeenCalledTimes(1)
    const saved = api.onSave.mock.calls[0]![0] as ProviderFormValue
    expect(saved.priority).toBe(0)
    expect(saved.proxy).toBe('')
    expect(saved.timeoutSeconds).toBe(120)
    expect(saved.models).toBe('gpt-5\ngpt-5-mini')
  })

  it('关闭删除已存密钥优先于本次输入', async () => {
    const api = setup({ apiKey: 'sk-new', clearApiKey: true })
    await api.hydrate()
    api.save()
    expect((api.onSave.mock.calls[0]![0] as ProviderFormValue).apiKey).toBe('')
  })

  it('扫描目录不存在时把错误写进扫描提示', async () => {
    daemonMock.mockResolvedValue({
      data: JSON.stringify({ directory: 'E:/models', exists: false, models: [] })
    } as never)
    const api = setup({ kind: 'local', modelsDirectory: 'E:/models' })
    await api.scanLocalModels()
    expect(api.scanError.value).toContain('模型目录不存在')
    expect(api.scannedModels.value).toEqual([])
  })

  it('切换协议时只在地址为空或仍是旧预设时补默认地址', async () => {
    const api = setup({ kind: 'openai', baseUrl: '' })
    await api.hydrate()
    api.form.kind = 'deepseek'
    await nextTick()
    expect(api.form.baseUrl).toBe('https://api.deepseek.com/v1')

    api.form.baseUrl = 'https://gateway.internal/v1'
    api.form.kind = 'openai'
    await nextTick()
    expect(api.form.baseUrl).toBe('https://gateway.internal/v1')
  })
})
