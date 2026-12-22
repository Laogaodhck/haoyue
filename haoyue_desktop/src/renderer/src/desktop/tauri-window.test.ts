// @vitest-environment jsdom
/**
 * Tauri 无边框窗口辅助（tauri-window.ts）单测：
 * - Electron 运行时（isTauri() 为 false）不渲染窗口按钮；
 * - Tauri 运行时把最小化 / 最大化切换 / 关闭 / 状态查询映射到约定命令；
 * - 命令失败时静默降级（返回 false / undefined），不向界面抛错。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

type AnyFn = (...args: unknown[]) => unknown
const tauriCore = vi.hoisted(() => ({
  isTauri: false,
  invoke: vi.fn() as unknown as AnyFn
}))

vi.mock('@tauri-apps/api/core', () => ({
  isTauri: () => tauriCore.isTauri,
  invoke: (...args: unknown[]) => tauriCore.invoke(...args)
}))

async function loadModule(): Promise<typeof import('./tauri-window')> {
  vi.resetModules()
  return import('./tauri-window')
}

function installTauri(invoke: ReturnType<typeof vi.fn>): void {
  tauriCore.isTauri = true
  tauriCore.invoke = invoke as unknown as AnyFn
}

beforeEach(() => {
  tauriCore.isTauri = false
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('tauri-window：Electron 运行时直通', () => {
  it('isTauri() 为 false 时不启用自绘窗口按钮，调用为无副作用空操作', async () => {
    const mod = await loadModule()
    expect(mod.hasTauriWindowControls()).toBe(false)
    await expect(mod.minimizeWindow()).resolves.toBeUndefined()
    await expect(mod.toggleMaximizeWindow()).resolves.toBe(false)
    await expect(mod.closeMainWindow()).resolves.toBeUndefined()
    await expect(mod.queryWindowMaximized()).resolves.toBe(false)
  })
})

describe('tauri-window：Tauri 运行时', () => {
  it('启用自绘按钮并把操作映射到 Rust 窗口命令', async () => {
    const invoke = vi.fn(async (cmd: string) => {
      if (cmd === 'window_toggle_maximize') return true
      if (cmd === 'window_maximized') return false
      return undefined
    })
    installTauri(invoke)
    const mod = await loadModule()

    expect(mod.hasTauriWindowControls()).toBe(true)
    await mod.minimizeWindow()
    await expect(mod.toggleMaximizeWindow()).resolves.toBe(true)
    await mod.closeMainWindow()
    await expect(mod.queryWindowMaximized()).resolves.toBe(false)
    expect(invoke.mock.calls.map(([cmd]) => cmd)).toEqual([
      'window_minimize',
      'window_toggle_maximize',
      'window_close',
      'window_maximized'
    ])
  })

  it('命令失败时告警并降级，不向界面抛错', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    const invoke = vi.fn(async () => {
      throw new Error('ipc failed')
    })
    installTauri(invoke)
    const mod = await loadModule()

    await expect(mod.minimizeWindow()).resolves.toBeUndefined()
    await expect(mod.toggleMaximizeWindow()).resolves.toBe(false)
    await expect(mod.queryWindowMaximized()).resolves.toBe(false)
    expect(warn).toHaveBeenCalledTimes(3)
  })
})
