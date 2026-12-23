import { spawn } from 'node:child_process'

/**
 * 全局划词提问：读取当前前台应用中选中的文字。
 *
 * Windows 上没有无需原生模块的跨进程选区 API，这里通过 PowerShell 向当前焦点窗口
 * 发送一次 Ctrl+C（先等 80ms 让全局热键的修饰键松开），再读取剪贴板文本。
 * 非 Windows 平台直接返回不支持；调用方负责提示用户。
 */
export const SELECTION_CAPTURE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  'Add-Type -Namespace Haoyue -Name Keys -MemberDefinition \'[DllImport("user32.dll")] public static extern void keybd_event(byte bVk, byte bScan, uint dwFlags, UIntPtr dwExtraInfo);\'',
  'Start-Sleep -Milliseconds 80',
  '[Haoyue.Keys]::keybd_event(0x11, 0, 0, [UIntPtr]::Zero)',
  '[Haoyue.Keys]::keybd_event(0x43, 0, 0, [UIntPtr]::Zero)',
  '[Haoyue.Keys]::keybd_event(0x43, 0, 2, [UIntPtr]::Zero)',
  '[Haoyue.Keys]::keybd_event(0x11, 0, 2, [UIntPtr]::Zero)',
  'Start-Sleep -Milliseconds 140',
  '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
  '$text = Get-Clipboard -Raw -ErrorAction SilentlyContinue',
  'if ($null -ne $text) { [Console]::Out.Write($text) }'
].join('; ')

export interface CaptureSelectedTextOptions {
  platform?: NodeJS.Platform
  timeoutMs?: number
  /** 测试注入点；默认使用 child_process.spawn。 */
  spawnImpl?: typeof spawn
}

export function captureSelectedText(options: CaptureSelectedTextOptions = {}): Promise<string> {
  const platform = options.platform ?? process.platform
  if (platform !== 'win32') {
    return Promise.reject(new Error('全局划词提问目前仅支持 Windows'))
  }
  const spawnImpl = options.spawnImpl ?? spawn
  const timeoutMs = options.timeoutMs ?? 2500
  return new Promise((resolve, reject) => {
    const child = spawnImpl(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', SELECTION_CAPTURE_SCRIPT],
      { windowsHide: true }
    )
    let stdout = ''
    let stderr = ''
    let settled = false
    const finish = (fn: () => void): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      fn()
    }
    const timer = setTimeout(() => {
      try {
        child.kill()
      } catch {
        /* 已退出 */
      }
      finish(() => reject(new Error('读取选中文字超时')))
    }, timeoutMs)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => {
      stdout += chunk
    })
    child.stderr?.on('data', (chunk: string) => {
      stderr += chunk
    })
    child.on('error', (error) => finish(() => reject(error)))
    child.on('close', (code) => {
      finish(() => {
        if (code === 0) resolve(stdout.trim())
        else reject(new Error(stderr.trim() || `PowerShell 退出码 ${String(code)}`))
      })
    })
  })
}
