#!/usr/bin/env node
// Rust/Tauri 桌面壳的 UI 端到端冒烟（Windows）。
//
// 为什么直接走 WebView2 CDP 而不是 msedgedriver：tauri-driver 2.2 依赖 EdgeDriver 通过
// `WEBVIEW2_USER_DATA_FOLDER` 接管用户数据目录，而 Tauri 会强制指定 `app_local_data_dir`，
// 两者在 Windows 上无法对齐（表现为 EdgeDriver 60s 后报 `DevToolsActivePort file doesn't exist`）。
// 因此这里沿用同一套 WebView2 自动化能力，直接通过 `--remote-debugging-port` 连接页面 DOM，
// 不引入额外 npm 依赖（Node 22 内置 fetch / WebSocket）。
//
// 仅针对 debug 构建（`src-tauri/target/debug/haoyue-desktop.exe`）：主进程在 debug 下会把
// `WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS` 透传给 WebView2；release 安装包不含该通道。
// 运行时设置 `HAOYUE_E2E=1`，跳过阻塞式启动失败弹窗，并启用受控的 E2E 探针命令。

import { spawn, spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import net from 'node:net'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { setTimeout as delay } from 'node:timers/promises'

const DESKTOP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const APP = process.env.HAOYUE_TAURI_E2E_APP ?? join(DESKTOP_DIR, 'src-tauri', 'target', 'debug', 'haoyue-desktop.exe')
const SETTINGS_SECTIONS = 17
const results = []

function assert(condition, message) {
  if (!condition) throw new Error(message)
}

function record(name, detail = '') {
  results.push({ name, detail })
  console.log(`  ✓ ${name}${detail ? `（${detail}）` : ''}`)
}

async function freePort() {
  return await new Promise((resolvePort, reject) => {
    const server = net.createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address()
      server.close(() => resolvePort(port))
    })
  })
}

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl
    this.nextId = 1
    this.pending = new Map()
  }

  async connect() {
    this.ws = new WebSocket(this.wsUrl)
    await new Promise((resolveOpen, reject) => {
      const timer = setTimeout(() => reject(new Error('CDP WebSocket 连接超时')), 10_000)
      this.ws.addEventListener('open', () => {
        clearTimeout(timer)
        resolveOpen()
      })
      this.ws.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('CDP WebSocket 连接失败'))
      })
    })
    this.ws.addEventListener('message', (event) => {
      let message
      try {
        message = JSON.parse(String(event.data))
      } catch {
        return
      }
      if (typeof message.id !== 'number') return
      const pending = this.pending.get(message.id)
      if (!pending) return
      this.pending.delete(message.id)
      if (message.error) pending.reject(new Error(`${message.error.message ?? 'CDP 错误'}（${JSON.stringify(message.error)}）`))
      else pending.resolve(message.result)
    })
  }

  send(method, params = {}) {
    const id = this.nextId++
    return new Promise((resolveResult, reject) => {
      this.pending.set(id, { resolve: resolveResult, reject })
      try {
        this.ws.send(JSON.stringify({ id, method, params }))
      } catch (error) {
        this.pending.delete(id)
        reject(error)
      }
    })
  }

  async evaluate(expression) {
    const result = await this.send('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true,
      userGesture: true
    })
    if (result.exceptionDetails) {
      const description = result.exceptionDetails.exception?.description ?? result.exceptionDetails.text
      throw new Error(`页面脚本异常：${description}`)
    }
    return result.result?.value
  }

  close() {
    try {
      this.ws?.close()
    } catch {
      // 忽略关闭异常
    }
  }
}

async function listTargets(port) {
  try {
    const response = await fetch(`http://127.0.0.1:${port}/json/list`)
    if (!response.ok) return []
    return await response.json()
  } catch {
    return []
  }
}

async function waitFor(label, probe, timeoutMs = 20_000, intervalMs = 150) {
  const deadline = Date.now() + timeoutMs
  let lastError
  while (Date.now() < deadline) {
    try {
      const value = await probe()
      if (value) return value
    } catch (error) {
      lastError = error
    }
    await delay(intervalMs)
  }
  throw new Error(`等待超时：${label}${lastError ? `（最后一次错误：${lastError.message}）` : ''}`)
}

function killTree(pid) {
  if (!pid) return
  if (process.platform === 'win32') {
    spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' })
  } else {
    try {
      process.kill(pid, 'SIGTERM')
    } catch {
      // 进程可能已退出
    }
  }
}

async function main() {
  if (process.platform !== 'win32') {
    console.log('跳过 Rust 壳 UI 冒烟：仅支持 Windows（WebView2 CDP）。')
    return
  }
  assert(existsSync(APP), `找不到 debug 版可执行文件：${APP}。请先运行 ` +
    '`cargo build --manifest-path haoyue_desktop/src-tauri/Cargo.toml`（并确保已执行 `pnpm build` 生成 out/renderer）。')

  const port = await freePort()
  console.log(`Rust 壳 UI 冒烟启动应用：${APP}（CDP 端口 ${port}）`)
  const child = spawn(APP, [], {
    env: {
      ...process.env,
      HAOYUE_E2E: '1',
      TAURI_WEBVIEW_AUTOMATION: 'true',
      WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS:
        `--remote-debugging-port=${port} --disable-features=msWebOOUI,msPdfOOUI,msSmartScreenProtection`
    },
    stdio: ['ignore', 'ignore', 'pipe']
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk.toString()
    if (stderr.length > 20_000) stderr = stderr.slice(-20_000)
  })
  let exited = null
  child.on('exit', (code, signal) => {
    exited = { code, signal }
  })

  let session
  let approvalSession
  try {
    const mainTarget = await waitFor('主窗口 CDP 目标', async () => {
      if (exited) throw new Error(`应用提前退出：code=${exited.code} signal=${exited.signal}\n${stderr.slice(-2000)}`)
      const targets = await listTargets(port)
      return targets.find((target) => target.type === 'page' && !target.url.includes('approval.html'))
    }, 30_000)
    session = new CdpSession(mainTarget.webSocketDebuggerUrl)
    await session.connect()

    // 1. 首屏渲染与无边框自绘窗口按钮
    await waitFor('主窗口渲染完成', async () =>
      await session.evaluate(
        `document.readyState === 'complete' && !!document.querySelector('.account-row') && ` +
          `!!document.querySelector('textarea, [contenteditable="true"]')`
      )
    )
    const controls = await session.evaluate(`
      Array.from(document.querySelectorAll('.window-controls button.window-control-button'))
        .map((button) => button.getAttribute('aria-label'))
    `)
    assert(JSON.stringify(controls) === JSON.stringify(['最小化', '最大化', '关闭']),
      `自绘窗口按钮不完整：${JSON.stringify(controls)}`)
    const frameDelta = await session.evaluate('Math.abs(window.outerHeight - window.innerHeight)')
    assert(frameDelta <= 2, `窗口仍带系统标题栏（outerHeight-innerHeight=${frameDelta}）`)
    record('主窗口首屏渲染 + 无边框自绘窗口按钮（最小化 / 最大化 / 关闭）')

    // 2. 自绘最大化 / 还原按钮与窗口状态一致
    await session.evaluate(`document.querySelector('.window-controls button[aria-label="最大化"]').click()`)
    await waitFor('最大化生效', async () =>
      (await session.evaluate(`document.querySelector('.window-controls button[aria-label="向下还原"]') !== null`)) &&
      (await session.evaluate(`window.__TAURI_INTERNALS__.invoke('window_maximized')`)) === true
    )
    await session.evaluate(`document.querySelector('.window-controls button[aria-label="向下还原"]').click()`)
    await waitFor('还原生效', async () =>
      (await session.evaluate(`document.querySelector('.window-controls button[aria-label="最大化"]') !== null`)) &&
      (await session.evaluate(`window.__TAURI_INTERNALS__.invoke('window_maximized')`)) === false
    )
    record('自绘最大化 / 向下还原按钮切换与主进程窗口状态一致')

    // 3. 托盘与全局快捷键注册探针
    const probe = await session.evaluate(`window.__TAURI_INTERNALS__.invoke('e2e_runtime_probe')`)
    assert(probe?.trayReady === true, `托盘未创建：${JSON.stringify(probe)}`)
    assert(Number(probe?.shortcutCount) >= 1, `全局快捷键绑定未初始化：${JSON.stringify(probe)}`)
    record('托盘已创建 + 全局快捷键绑定已初始化', `shortcutCount=${probe.shortcutCount}`)

    // 4. 设置工作台 17 个分区逐一可切换
    await session.evaluate(`document.querySelector('.account-row').click()`)
    await waitFor('设置弹窗打开', async () => await session.evaluate(`!!document.querySelector('.settings-dialog')`))
    const sectionCount = await session.evaluate(`document.querySelectorAll('.settings-nav-item').length`)
    assert(sectionCount === SETTINGS_SECTIONS, `设置分区数量不符：${sectionCount} != ${SETTINGS_SECTIONS}`)
    for (let index = 0; index < SETTINGS_SECTIONS; index++) {
      const label = await session.evaluate(`(() => {
        const item = document.querySelectorAll('.settings-nav-item')[${index}]
        item.click()
        return item.textContent.trim()
      })()`)
      await waitFor(`设置分区 ${label} 激活`, async () =>
        await session.evaluate(`(() => {
          const item = document.querySelectorAll('.settings-nav-item')[${index}]
          return /active|selected|is-active/.test(item.className)
        })()`)
      )
    }
    await session.evaluate(`document.querySelector('.settings-dialog .page-back-button').click()`)
    await waitFor('设置弹窗关闭', async () => await session.evaluate(`!document.querySelector('.settings-dialog')`))
    record(`设置工作台 ${SETTINGS_SECTIONS} 个分区逐一切换成功`)

    // 5. 帮助菜单 → 关于 Haoyue：更新通道与 CUDA 12 加速扩展面板
    await session.evaluate(`(() => {
      const trigger = Array.from(document.querySelectorAll('.app-menu-trigger')).find((node) => node.textContent.trim() === '帮助')
      if (!trigger) throw new Error('未找到帮助菜单')
      trigger.click()
    })()`)
    await waitFor('帮助菜单展开', async () => await session.evaluate(`!!document.querySelector('.app-menu-popup')`))
    await session.evaluate(`(() => {
      const item = Array.from(document.querySelectorAll('.app-menu-item')).find((node) => node.textContent.includes('关于 Haoyue'))
      if (!item) throw new Error('未找到关于 Haoyue 菜单项')
      item.click()
    })()`)
    await waitFor('关于弹窗打开', async () => await session.evaluate(`!!document.querySelector('.about-dialog')`))
    // 加速扩展状态由异步命令返回后再渲染分支；等徽标与对应操作按钮都稳定下来再断言。
    await waitFor('CUDA 12 面板状态加载完成', async () =>
      await session.evaluate(`(() => {
        const panel = document.querySelector('.about-accel-panel')
        const badge = panel?.querySelector('.about-accel-badge')?.textContent.trim() ?? ''
        if (!badge) return false
        if (badge === '未安装') return panel.querySelectorAll('button').length >= 2
        if (badge === '已安装') return panel.querySelectorAll('button').length >= 1
        return true
      })()`)
    )
    const about = await session.evaluate(`(() => {
      const dialog = document.querySelector('.about-dialog')
      const version = dialog.querySelector('.about-version')?.textContent.trim() ?? ''
      const channelOptions = Array.from(dialog.querySelectorAll('.about-channel-option')).map((node) => node.textContent.trim())
      const accel = dialog.querySelector('.about-accel-panel')
      const badge = accel?.querySelector('.about-accel-badge')?.textContent.trim() ?? ''
      const buttons = Array.from(accel?.querySelectorAll('button') ?? []).map((node) => node.textContent.trim())
      const updateHint = dialog.querySelector('.about-update-status')?.textContent.trim() ?? ''
      return { version, channelOptions, hasAccel: !!accel, accelTitle: accel?.querySelector('.about-accel-title')?.textContent.trim() ?? '', badge, buttons, updateHint }
    })()`)
    assert(/^v\d+\.\d+\.\d+/.test(about.version), `版本号未渲染：${about.version}`)
    assert(about.channelOptions.includes('稳定版') && about.channelOptions.includes('测试版'), `更新通道选项缺失：${JSON.stringify(about.channelOptions)}`)
    assert(about.hasAccel && about.accelTitle.includes('CUDA 12'), `CUDA 12 扩展面板缺失：${JSON.stringify(about)}`)
    assert(['已安装', '未安装', '不可用'].includes(about.badge), `CUDA 12 面板状态徽标异常：${JSON.stringify(about.badge)}`)
    if (about.badge === '未安装') {
      assert(about.buttons.some((text) => text.includes('下载并安装加速扩展')), `未安装态缺少下载按钮：${JSON.stringify(about.buttons)}`)
      assert(about.buttons.some((text) => text.includes('导入本地扩展包')), `未安装态缺少离线导入按钮：${JSON.stringify(about.buttons)}`)
    } else if (about.badge === '已安装') {
      assert(about.buttons.some((text) => text.includes('移除加速扩展')), `已安装态缺少移除按钮：${JSON.stringify(about.buttons)}`)
    }
    await session.evaluate(`document.querySelector('.about-dialog .about-header .icon-button').click()`)
    await waitFor('关于弹窗关闭', async () => await session.evaluate(`!document.querySelector('.about-dialog')`))
    record('帮助菜单 / 关于弹窗：版本、更新通道与 CUDA 12 扩展面板渲染正确', `状态=${about.badge}，${about.version}`)

    // 6. 审批交互弹窗：通过 E2E 探针命令触发真实 approval 窗口并核对页面
    const shown = await session.evaluate(`window.__TAURI_INTERNALS__.invoke('e2e_show_approval')`)
    assert(shown === true, `审批弹窗未弹出：${JSON.stringify(shown)}；应用输出：${stderr.slice(-1000)}`)
    const approvalTarget = await waitFor('审批弹窗 CDP 目标', async () => {
      const targets = await listTargets(port)
      return targets.find((target) => target.type === 'page' && target.url.includes('approval.html'))
    }, 20_000)
    approvalSession = new CdpSession(approvalTarget.webSocketDebuggerUrl)
    await approvalSession.connect()
    await waitFor('审批弹窗内容渲染', async () =>
      await approvalSession.evaluate(
        `document.readyState === 'complete' && document.querySelector('#tool')?.textContent === 'shell' && ` +
          `document.querySelector('#body')?.textContent.includes('E2E 模拟命令执行')`
      )
    )
    const approvalText = await approvalSession.evaluate(`({
      tool: document.querySelector('#tool')?.textContent ?? '',
      body: document.querySelector('#body')?.textContent ?? '',
      buttons: Array.from(document.querySelectorAll('.actions button')).map((node) => node.textContent.trim())
    })`)
    assert(approvalText.body.includes('E2E 模拟命令执行 · E2E UI 冒烟'), `审批正文未渲染：${JSON.stringify(approvalText)}`)
    assert(approvalText.buttons.length === 3 &&
      approvalText.buttons.some((text) => text.includes('允许')) &&
      approvalText.buttons.some((text) => text.includes('拒绝')) &&
      approvalText.buttons.some((text) => text.includes('在应用中查看')),
    `审批弹窗按钮异常：${JSON.stringify(approvalText.buttons)}`)
    // 点击「在应用中查看」：收起弹窗并回到主窗口（不会向 Runtime 发送审批决定）
    await approvalSession.evaluate(`document.querySelector('#open-main').click()`)
    await waitFor('审批弹窗收起（待审批内容清空）', async () =>
      await session.evaluate(`window.__TAURI_INTERNALS__.invoke('approval_current').then((value) => value === null)`)
    )
    record('审批弹窗：内容渲染与按钮完整，点击「在应用中查看」可收起并回到主窗口')
  } finally {
    approvalSession?.close()
    session?.close()
    killTree(child.pid)
    await delay(300)
  }

  console.log(`\nRust 壳 UI 冒烟全部通过（${results.length} 项）。`)
}

main().catch((error) => {
  console.error(`\nRust 壳 UI 冒烟失败：${error.message}`)
  process.exitCode = 1
})