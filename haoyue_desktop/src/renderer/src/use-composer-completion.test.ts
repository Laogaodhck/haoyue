// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { ref, nextTick } from 'vue'
import { useComposerCompletion } from './use-composer-completion'

function setup(options: { disabled?: boolean; suggest?: (query: string) => Promise<string[]> } = {}) {
  const textarea = ref<HTMLTextAreaElement | null>(null)
  const value = ref('')
  const suggest = options.suggest ?? (async (query: string) => [`src/${query}.ts`])
  let inserted = 0
  const api = useComposerCompletion({
    textarea,
    value,
    disabled: () => options.disabled === true,
    suggestFiles: () => suggest,
    onInserted: () => {
      inserted += 1
    }
  })
  const typed = (text: string, caret = text.length) => {
    textarea.value = {
      value: text,
      selectionStart: caret,
      focus: () => undefined,
      setSelectionRange: () => undefined
    } as unknown as HTMLTextAreaElement
    value.value = text
  }
  return { ...api, typed, value, inserted: () => inserted, textarea }
}

afterEach(() => {
  vi.useRealTimers()
})

describe('useComposerCompletion', () => {
  it('行首输入 / 打开命令面板并按 query 过滤', () => {
    const api = setup()
    api.typed('/mo')
    api.refreshPanels()
    expect(api.slash.value?.query).toBe('mo')
    expect(api.slashCommands.value.map((command) => command.id)).toEqual(['model', 'mode'])
  })

  it('命令词后出现空格即收起面板（之后是参数）', () => {
    const api = setup()
    api.typed('/模型 编辑')
    api.refreshPanels()
    expect(api.slash.value).toBeNull()
  })

  it('命令面板出现时收起 @ 引用面板（互斥）', () => {
    const api = setup()
    api.typed('看看 @src/')
    api.refreshPanels()
    expect(api.mention.value?.query).toBe('src/')

    api.typed('/cl')
    api.refreshPanels()
    expect(api.slash.value?.query).toBe('cl')
    expect(api.mention.value).toBeNull()
  })

  it('选中带参数的命令后填入 label 加空格并把光标停在末尾', async () => {
    const api = setup()
    api.typed('/mo')
    api.refreshPanels()
    api.pickSlash()
    await nextTick()
    expect(api.value.value).toBe('/模型 ')
    expect(api.slash.value).toBeNull()
    expect(api.inserted()).toBe(1)
  })

  it('disabled 时不弹任何面板', () => {
    const api = setup({ disabled: true })
    api.typed('/mo')
    api.refreshPanels()
    expect(api.slash.value).toBeNull()

    api.typed('看看 @src/')
    api.refreshPanels()
    expect(api.mention.value).toBeNull()
  })

  it('@ 查询走 150ms 防抖，连续输入只发最后一次请求', async () => {
    vi.useFakeTimers()
    const suggest = vi.fn(async (query: string) => [`src/${query}.ts`])
    const api = setup({ suggest })

    api.typed('@s')
    api.refreshPanels()
    vi.advanceTimersByTime(100)
    api.typed('@sr')
    api.refreshPanels()
    vi.advanceTimersByTime(149)
    expect(suggest).not.toHaveBeenCalled()

    vi.advanceTimersByTime(1)
    await Promise.resolve()
    expect(suggest).toHaveBeenCalledTimes(1)
    expect(suggest).toHaveBeenCalledWith('sr')
    expect(api.mentionFiles.value).toEqual(['src/sr.ts'])
  })

  it('慢响应回到得更晚时被序号丢弃，不覆盖新查询结果', async () => {
    vi.useFakeTimers()
    const pending: Array<(files: string[]) => void> = []
    const suggest = vi.fn(
      (query: string) =>
        new Promise<string[]>((resolve) => pending.push((files) => resolve(files.length ? files : [`src/${query}.ts`])))
    )
    const api = setup({ suggest })

    api.typed('@s')
    api.refreshPanels()
    vi.advanceTimersByTime(150)
    await Promise.resolve()
    expect(pending).toHaveLength(1)

    api.typed('@sr')
    api.refreshPanels()
    vi.advanceTimersByTime(150)
    await Promise.resolve()
    expect(pending).toHaveLength(2)

    pending[1]!([`src/${'sr'}.ts`])
    await Promise.resolve()
    await Promise.resolve()
    expect(api.mentionFiles.value).toEqual(['src/sr.ts'])

    pending[0]!(['过期的候选'])
    await Promise.resolve()
    await Promise.resolve()
    expect(api.mentionFiles.value).toEqual(['src/sr.ts'])
    expect(api.mentionLoading.value).toBe(false)
  })

  it('选中引用后替换成 @路径 并收起面板', () => {
    const api = setup()
    api.typed('看看 @src/a')
    api.refreshPanels()
    api.mentionFiles.value = ['src/app.ts']
    api.pickMention('src/app.ts')
    expect(api.value.value).toBe('看看 @src/app.ts ')
    expect(api.mention.value).toBeNull()
  })
})
