// @vitest-environment jsdom
/**
 * Tauri 兼容桥（tauri-bridge.ts）单测：
 * - Electron 环境（isTauri() 为 false）必须完全直通，不覆盖既有 window.haoyue；
 * - Tauri 环境下把 DesktopApi 每个方法映射到约定的 Tauri 命令名与 camelCase 参数；
 * - 事件订阅、取消订阅（含 listen 尚未 resolve 前就取消）、拖放回调与样式注入行为。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import type { DaemonMessage, DesktopApi } from '../../../shared/ipc'

type AnyFn = (...args: unknown[]) => unknown
const tauriModules = vi.hoisted(() => ({
  isTauri: false,
  invoke: vi.fn() as unknown as AnyFn,
  listen: vi.fn() as unknown as AnyFn,
  onDragDropEvent: undefined as AnyFn | undefined
}))

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => tauriModules.isTauri,
  invoke: (...args: unknown[]) => tauriModules.invoke(...args)
}))
vi.mock('@tauri-apps/api/event', () => ({
  listen: (...args: unknown[]) => tauriModules.listen(...args)
}))
vi.mock('@tauri-apps/api/webview', () => ({
  getCurrentWebview: () => ({
    onDragDropEvent: tauriModules.onDragDropEvent
      ? (...args: unknown[]) => tauriModules.onDragDropEvent!(...args)
      : undefined
  })
}))

interface FakeTauriOptions {
  withWebview?: boolean
  listen?: (event: string, handler: (event: { payload: unknown }) => void) => Promise<() => void>
}

interface FakeTauri {
  invoke: ReturnType<typeof vi.fn>
  listen: ReturnType<typeof vi.fn>
  onDragDropEvent: ReturnType<typeof vi.fn>
  /** 最近一次 listen 注册的回调（按事件名）。 */
  handlers: Map<string, (event: { payload: unknown }) => void>
  unlisten: Array<ReturnType<typeof vi.fn>>
}

type TestWindow = Window & {
  haoyue?: DesktopApi & { onDropFiles?: (listener: (paths: string[]) => void) => Promise<() => void> }
}

const testWindow = window as unknown as TestWindow

function installFakeTauri(options: FakeTauriOptions = {}): FakeTauri {
  const invoke = vi.fn(async (): Promise<unknown> => undefined)
  const handlers = new Map<string, (event: { payload: unknown }) => void>()
  const unlisten: Array<ReturnType<typeof vi.fn>> = []
  const listen = vi.fn(
    options.listen ??
      (async (event: string, handler: (event: { payload: unknown }) => void) => {
        handlers.set(event, handler)
        const dispose = vi.fn(() => {
          if (handlers.get(event) === handler) handlers.delete(event)
        })
        unlisten.push(dispose)
        return dispose
      })
  )
  const onDragDropEvent = vi.fn(async () => vi.fn())
  tauriModules.isTauri = true
  tauriModules.invoke = invoke as unknown as AnyFn
  tauriModules.listen = listen as unknown as AnyFn
  tauriModules.onDragDropEvent = options.withWebview === false ? undefined : (onDragDropEvent as unknown as AnyFn)
  return { invoke, listen, onDragDropEvent, handlers, unlisten }
}

async function loadBridge(): Promise<NonNullable<TestWindow['haoyue']> | undefined> {
  vi.resetModules()
  await import('./tauri-bridge')
  return testWindow.haoyue
}

/** 读取桥注入的 window.haoyue（桥在模块加载时按 isTauri() 判定运行时）。 */
function apiOf(): NonNullable<TestWindow['haoyue']> {
  expect(testWindow.haoyue).toBeDefined()
  return testWindow.haoyue!
}

beforeEach(() => {
  document.head.innerHTML = ''
  delete document.documentElement.dataset.runtime
  Reflect.deleteProperty(window, 'haoyue')
  tauriModules.isTauri = false
  tauriModules.onDragDropEvent = undefined
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('tauri-bridge：Electron 运行时直通', () => {
  it('isTauri() 为 false 时不覆盖既有 window.haoyue，也不标记 Tauri 运行时', async () => {
    const sentinel = { getAppInfo: vi.fn() } as unknown as DesktopApi
    testWindow.haoyue = sentinel

    const loaded = await loadBridge()

    expect(loaded).toBe(sentinel)
    expect(testWindow.haoyue).toBe(sentinel)
    expect(document.documentElement.dataset.runtime).toBeUndefined()
    expect(document.head.querySelector('style[data-haoyue-tauri]')).toBeNull()
  })
})

describe('tauri-bridge：Tauri 运行时适配', () => {
  it('标记 data-runtime=tauri（不再隐藏 Electron 标题栏占位，改由 AppTitleBar 渲染窗口按钮）', async () => {
    installFakeTauri()
    await loadBridge()

    expect(document.documentElement.dataset.runtime).toBe('tauri')
    expect(document.head.querySelector('style[data-haoyue-tauri]')).toBeNull()
  })

  it('把 DesktopApi 方法映射到约定的 Tauri 命令与 camelCase 参数', async () => {
    const tauri = installFakeTauri()
    await loadBridge()
    const api = apiOf()

    await api.getAppInfo()
    await api.selectFiles()
    api.getPathForFile(new File(['x'], 'a.txt'))
    await api.showItemInFolder('C:\\a\\b.txt')
    await api.saveTextFile('方案.md', '# 内容')
    await api.readDaemonLogTail(120)
    await api.setTheme('dark')
    await api.updates.check()
    await api.updates.skipVersion('1.3.50')
    await api.updates.setChannel('beta')
    await api.updates.install()
    await api.app.setStartupEnabled(true)
    await api.app.setShortcuts({ screenshot: 'Ctrl+Shift+A' })
    await api.assets.thumbnail('C:\\img.png')
    await api.assets.trash(['C:\\a.png'])
    await api.project.pushGitBranch('E:\\repo', true)
    await api.project.revertFileDiffs('E:\\repo', [{ filePath: 'a.ts', diff: '@@' }])
    await api.web.checkUrl('https://example.com')
    await api.connection.set({ mode: 'lan', host: '127.0.0.1', port: 8765 })
    await api.connection.test({ mode: 'lan', host: '127.0.0.1', port: 8765 })
    await api.daemon.connect()
    await api.daemon.request('session.list', { limit: 20 })

    // getPathForFile 在 WebView2 下不调用任何命令，固定返回空串（拖放走 onDropFiles）。
    expect(tauri.invoke.mock.calls[0]).toEqual(['app_info'])
    expect(tauri.invoke.mock.calls[1]).toEqual(['select_files'])
    expect(tauri.invoke.mock.calls[2]).toEqual(['show_item', { path: 'C:\\a\\b.txt' }])
    expect(tauri.invoke.mock.calls[3]).toEqual(['save_text_file', { defaultName: '方案.md', content: '# 内容' }])
    expect(tauri.invoke.mock.calls[4]).toEqual(['daemon_log_tail', { lines: 120 }])
    expect(tauri.invoke.mock.calls[5]).toEqual(['set_theme', { theme: 'dark' }])
    expect(tauri.invoke.mock.calls[6]).toEqual(['check_update', { force: false }])
    expect(tauri.invoke.mock.calls[7]).toEqual(['updates_skip', { version: '1.3.50' }])
    expect(tauri.invoke.mock.calls[8]).toEqual(['updates_set_channel', { channel: 'beta' }])
    expect(tauri.invoke.mock.calls[9]).toEqual(['updates_install'])
    expect(tauri.invoke.mock.calls[10]).toEqual(['startup_set', { enabled: true }])
    expect(tauri.invoke.mock.calls[11]).toEqual(['shortcuts_set', { bindings: { screenshot: 'Ctrl+Shift+A' } }])
    expect(tauri.invoke.mock.calls[12]).toEqual(['assets_thumbnail', { path: 'C:\\img.png' }])
    expect(tauri.invoke.mock.calls[13]).toEqual(['assets_trash', { paths: ['C:\\a.png'] }])
    expect(tauri.invoke.mock.calls[14]).toEqual(['project_git_push', { path: 'E:\\repo', forceWithLease: true }])
    expect(tauri.invoke.mock.calls[15]).toEqual([
      'project_revert_file_diffs',
      { workspace: 'E:\\repo', patches: [{ filePath: 'a.ts', diff: '@@' }] }
    ])
    expect(tauri.invoke.mock.calls[16]).toEqual(['web_check_url', { url: 'https://example.com' }])
    const lan = { mode: 'lan', host: '127.0.0.1', port: 8765 }
    expect(tauri.invoke.mock.calls[17]).toEqual(['connection_set', { update: lan }])
    expect(tauri.invoke.mock.calls[18]).toEqual(['connection_test', { update: lan }])
    expect(tauri.invoke.mock.calls[19]).toEqual(['daemon_connect'])
    // params/options 经 toIpcPayload 归一化（保证可结构化克隆）；缺省 options 传 null。
    expect(tauri.invoke.mock.calls[20]).toEqual([
      'daemon_request',
      { method: 'session.list', params: { limit: 20 }, options: null }
    ])
    expect(tauri.invoke).toHaveBeenCalledTimes(21)
  })

  it('桌面 API 的每个顶层分组都挂载到 window.haoyue 上并附带 onDropFiles 扩展', async () => {
    installFakeTauri()
    await loadBridge()
    const api = apiOf()

    for (const key of [
      'getAppInfo',
      'selectWorkspace',
      'selectFiles',
      'readFileBase64',
      'readMediaBase64',
      'selectSkillFiles',
      'selectModelDirectory',
      'selectGgufFile',
      'showItemInFolder',
      'saveTextFile',
      'readDaemonLogTail',
      'closeApp',
      'openDevTools',
      'setTheme',
      'notify',
      'onDropFiles'
    ] as const) {
      expect(typeof api[key], key).toBe('function')
    }
    for (const group of [
      'updates',
      'accel',
      'app',
      'system',
      'assets',
      'project',
      'web',
      'daemon',
      'connection'
    ] as const) {
      expect(typeof api[group], group).toBe('object')
    }
  })

  it('事件订阅把 Tauri 事件名映射到对应回调，取消订阅后不再收到消息', async () => {
    const tauri = installFakeTauri()
    await loadBridge()
    const api = apiOf()

    const onEvent = vi.fn()
    const offEvent = api.daemon.onEvent(onEvent)
    const onState = vi.fn()
    api.daemon.onState(onState)
    const onAction = vi.fn()
    api.app.onAction(onAction)
    const onChanged = vi.fn()
    api.assets.onChanged(onChanged)
    const onBlocked = vi.fn()
    api.web.onBlocked(onBlocked)
    const onStatus = vi.fn()
    api.updates.onStatus(onStatus)

    expect(tauri.listen.mock.calls.map((call) => call[0])).toEqual([
      'daemon:event',
      'daemon:state',
      'app:action',
      'assets:changed',
      'web:blocked',
      'updates:status-changed'
    ])

    // 等待 listen 的 promise 链把回调登记进 fake 运行时。
    await Promise.resolve()
    const message = { type: 'event', event: 'notification', data: {} } as unknown as DaemonMessage
    tauri.handlers.get('daemon:event')?.({ payload: message })
    expect(onEvent).toHaveBeenCalledWith(message)

    // assets:changed 只通知「变了」，不透传 payload。
    tauri.handlers.get('assets:changed')?.({ payload: { extra: 1 } })
    expect(onChanged).toHaveBeenCalledWith()
    // web:blocked 原样透传 payload。
    const notice = { url: 'https://blocked.example', reason: '黑名单' }
    tauri.handlers.get('web:blocked')?.({ payload: notice })
    expect(onBlocked).toHaveBeenCalledWith(notice)

    offEvent()
    tauri.handlers.get('daemon:event')?.({ payload: message })
    expect(onEvent).toHaveBeenCalledTimes(1)
  })

  it('listen 尚未 resolve 就取消订阅时，resolve 后立即解绑且不再回调', async () => {
    let resolveListen: (fn: () => void) => void = () => undefined
    const unlistenSpy = vi.fn()
    installFakeTauri({
      listen: (_event, handler) =>
        new Promise<() => void>((resolve) => {
          resolveListen = (fn) => {
            void handler
            resolve(fn)
          }
        })
    })
    await loadBridge()
    const api = apiOf()

    const listener = vi.fn()
    const dispose = api.updates.onStatus(listener)
    dispose()
    resolveListen(unlistenSpy)
    await new Promise((resolve) => setTimeout(resolve, 0))

    expect(unlistenSpy).toHaveBeenCalledTimes(1)
    expect(listener).not.toHaveBeenCalled()
  })

  it('listen 失败时只记录告警，不向调用方抛错', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    installFakeTauri({ listen: () => Promise.reject(new Error('event plugin unavailable')) })
    await loadBridge()
    const api = apiOf()

    expect(() => api.updates.onStatus(vi.fn())).not.toThrow()
    await new Promise((resolve) => setTimeout(resolve, 0))
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('updates:status-changed'), expect.any(Error))
  })

  it('onDropFiles 只在 drop 事件携带非空路径时回调，并转发取消订阅句柄', async () => {
    const tauri = installFakeTauri()
    const unlistenSpy = vi.fn()
    tauri.onDragDropEvent.mockResolvedValue(unlistenSpy)
    await loadBridge()
    const api = apiOf()

    const listener = vi.fn()
    const dispose = await api.onDropFiles!(listener)
    expect(tauri.onDragDropEvent).toHaveBeenCalledTimes(1)
    const handler = tauri.onDragDropEvent.mock.calls[0]?.[0] as (event: { payload: unknown }) => void
    expect(typeof handler).toBe('function')

    handler({ payload: { type: 'enter', paths: ['C:\\a.txt'] } })
    handler({ payload: { type: 'over' } })
    handler({ payload: { type: 'drop', paths: [] } })
    handler({ payload: { type: 'drop' } })
    expect(listener).not.toHaveBeenCalled()

    handler({ payload: { type: 'drop', paths: ['C:\\a.txt', 'C:\\b.png'] } })
    expect(listener).toHaveBeenCalledWith(['C:\\a.txt', 'C:\\b.png'])

    dispose()
    expect(unlistenSpy).toHaveBeenCalledTimes(1)
  })

  it('webview 不提供拖放 API 时 onDropFiles 返回空操作取消函数', async () => {
    const tauri = installFakeTauri({ withWebview: false })
    await loadBridge()
    const api = apiOf()

    const dispose = await api.onDropFiles!(vi.fn())
    expect(typeof dispose).toBe('function')
    expect(() => dispose()).not.toThrow()
    expect(tauri.onDragDropEvent).not.toHaveBeenCalled()
  })

  it('web.browser 把原生子 WebView 控制命令与 browser:state 事件映射到 Rust 侧', async () => {
    const tauri = installFakeTauri()
    await loadBridge()
    const api = apiOf()
    const browser = api.web.browser
    expect(browser).toBeTruthy()
    if (!browser) return

    await browser.open('https://example.com/')
    await browser.setBounds(12, 34, 560, 420)
    await browser.hide()
    await browser.close()
    await browser.reload()
    await browser.stop()
    await browser.back()
    await browser.forward()
    expect(tauri.invoke.mock.calls).toEqual([
      ['browser_open', { url: 'https://example.com/' }],
      ['browser_set_bounds', { x: 12, y: 34, width: 560, height: 420 }],
      ['browser_hide'],
      ['browser_close'],
      ['browser_reload'],
      ['browser_stop'],
      ['browser_back'],
      ['browser_forward']
    ])

    const onState = vi.fn()
    browser.onState(onState)
    expect(tauri.listen.mock.calls.map((call) => call[0])).toContain('browser:state')
    await new Promise((resolve) => setTimeout(resolve, 0))
    const state = { url: 'https://example.com/', loading: false, canBack: true, canForward: false }
    tauri.handlers.get('browser:state')?.({ payload: state })
    expect(onState).toHaveBeenCalledWith(state)
  })

  it('accel 把 CUDA12 加速扩展状态/安装/进度事件映射到 Rust 侧', async () => {
    const tauri = installFakeTauri()
    await loadBridge()
    const api = apiOf()
    const accel = api.accel
    expect(accel).toBeTruthy()
    if (!accel) return

    await accel.status()
    await accel.install()
    await accel.importLocal()
    await accel.remove()
    expect(tauri.invoke.mock.calls).toEqual([['accel_status'], ['accel_install'], ['accel_import'], ['accel_remove']])

    const onStatus = vi.fn()
    accel.onStatus(onStatus)
    expect(tauri.listen.mock.calls.map((call) => call[0])).toContain('accel:status-changed')
    await new Promise((resolve) => setTimeout(resolve, 0))
    const status = { supported: true, installed: false, phase: 'downloading', progress: 42 }
    tauri.handlers.get('accel:status-changed')?.({ payload: status })
    expect(onStatus).toHaveBeenCalledWith(status)
  })
})
