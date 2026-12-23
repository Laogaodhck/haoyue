import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { describe, expect, it } from 'vitest'
import type { spawn } from 'node:child_process'
import { captureSelectedText, SELECTION_CAPTURE_SCRIPT } from './selection-capture.js'

function fakeChild(closeCode: number, stdoutText = '', stderrText = '') {
  const child = new EventEmitter() as EventEmitter & {
    stdout: PassThrough
    stderr: PassThrough
    kill: () => void
  }
  child.stdout = new PassThrough()
  child.stderr = new PassThrough()
  child.kill = () => undefined
  queueMicrotask(() => {
    if (stdoutText) child.stdout.write(stdoutText)
    if (stderrText) child.stderr.write(stderrText)
    child.emit('close', closeCode)
  })
  return child
}

describe('selection capture (全局划词提问)', () => {
  it('rejects on non-Windows platforms before spawning anything', async () => {
    let spawned = false
    await expect(
      captureSelectedText({
        platform: 'linux',
        spawnImpl: (() => {
          spawned = true
          return fakeChild(0)
        }) as unknown as typeof spawn
      })
    ).rejects.toThrow('仅支持 Windows')
    expect(spawned).toBe(false)
  })

  it('runs PowerShell copy shortcut and trims captured text', async () => {
    const calls: unknown[][] = []
    const spawnImpl = ((...args: unknown[]) => {
      calls.push(args)
      return fakeChild(0, '  选中的文字  \r\n')
    }) as unknown as typeof spawn

    await expect(captureSelectedText({ platform: 'win32', spawnImpl })).resolves.toBe('选中的文字')
    expect(calls).toHaveLength(1)
    expect(calls[0]![0]).toBe('powershell.exe')
    expect(calls[0]![1]).toContain(SELECTION_CAPTURE_SCRIPT)
  })

  it('surfaces stderr when PowerShell exits non-zero', async () => {
    const spawnImpl = ((..._args: unknown[]) => fakeChild(1, '', 'no clipboard')) as unknown as typeof spawn
    await expect(captureSelectedText({ platform: 'win32', spawnImpl })).rejects.toThrow('no clipboard')
  })
})
