import { test, expect, _electron as electron, type ElectronApplication, type Locator, type Page } from '@playwright/test'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const DESKTOP_DIR = resolve(fileURLToPath(new URL('.', import.meta.url)), '..')
const SETTINGS_SECTIONS = [
  '常规',
  '局域网连接',
  '模型与提供商',
  '智能体',
  '工具权限',
  '智能体团体',
  '专家',
  'MCP',
  '技能',
  '规则与记忆',
  '进化',
  '诊断与用量',
  '推理加速',
  '任务监控',
  '钩子',
  '编码',
  '高级设置'
]

let app: ElectronApplication
let win: Page
let userDataDir: string

/**
 * 离线时应用可能弹出「Runtime 连接已中断」遮罩并挡住目标控件。
 * 先直接尝试点击；被遮挡时点遮罩里的「取消」（强制点击，避免目标弹窗 z-index 更高导致被拦截），再重试。
 */
async function clickPastReconnect(item: Locator): Promise<void> {
  const backdrop = win.locator('.runtime-reconnect-backdrop')
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      await item.click({ timeout: 3000 })
      return
    } catch (error) {
      if (attempt === 4) throw error
    }
    if (await backdrop.isVisible().catch(() => false)) {
      await backdrop.locator('button', { hasText: '取消' }).first().click({ force: true, timeout: 3000 }).catch(() => undefined)
      await backdrop.waitFor({ state: 'hidden', timeout: 3000 }).catch(() => undefined)
    }
    await win.waitForTimeout(300)
  }
}

test.beforeAll(async () => {
  userDataDir = mkdtempSync(join(tmpdir(), 'haoyue-e2e-'))
  app = await electron.launch({
    args: ['.', `--user-data-dir=${userDataDir}`],
    cwd: DESKTOP_DIR,
    // HAOYUE_E2E=1：无 Runtime 可执行文件的环境（CI）跳过阻塞式错误弹窗，只渲染离线首屏。
    env: { ...process.env, HAOYUE_E2E: '1' }
  })
  win = await app.firstWindow()
  await win.waitForLoadState('domcontentloaded')
})

test.afterAll(async () => {
  await app?.close().catch(() => {})
  if (userDataDir) rmSync(userDataDir, { recursive: true, force: true })
})

test('首屏渲染：应用拉起并出现可交互的侧栏与输入区', async () => {
  await expect(win.locator('.account-row')).toBeVisible()
  await expect(win.locator('textarea, [contenteditable="true"]').first()).toBeVisible()
})

test('设置工作台：打开并逐一切换全部 17 个分区', async () => {
  await clickPastReconnect(win.locator('.account-row'))
  const dialog = win.locator('.settings-dialog')
  await expect(dialog).toBeVisible()

  const items = win.locator('.settings-nav-item')
  expect(await items.count()).toBe(SETTINGS_SECTIONS.length)

  for (let index = 0; index < SETTINGS_SECTIONS.length; index++) {
    const item = items.nth(index)
    await expect(item).toContainText(SETTINGS_SECTIONS[index])
    await clickPastReconnect(item)
    await expect(item).toHaveClass(/active|selected|is-active/)
  }
})

test('模型与提供商：打开「新增提供商」弹窗并取消（离线时验证只读态）', async () => {
  if (!(await win.locator('.settings-dialog').isVisible())) {
    await clickPastReconnect(win.locator('.account-row'))
  }
  await clickPastReconnect(win.locator('.settings-nav-item', { hasText: '模型与提供商' }))

  // CI 没有 Runtime：设置页处于整页只读，写入类弹窗不可操作，只验证离线提示与只读标记。
  const offlineBanner = win.locator('.settings-offline-banner')
  if (await offlineBanner.isVisible()) {
    await expect(offlineBanner).toContainText('运行时离线')
    await expect(win.locator('.settings-content')).toHaveClass(/is-offline/)
    return
  }

  await win.locator('.settings-dialog').getByRole('button', { name: '模型提供商' }).click()

  const editor = win.locator('.provider-editor-dialog')
  await expect(editor).toBeVisible()
  await editor.getByRole('button', { name: '取消' }).click()
  await expect(editor).toBeHidden()
})

test('帮助菜单：可打开首次使用引导与产物中心，并展示关于页更新通道', async () => {
  // 先关掉上一个用例可能仍打开的设置弹窗（期间可能冒出断线遮罩，统一经 clickPastReconnect 点击）
  if (await win.locator('.settings-dialog').isVisible()) {
    await clickPastReconnect(win.locator('.settings-dialog .page-back-button'))
    await expect(win.locator('.settings-dialog')).toBeHidden()
  }

  // 首次使用引导：显示本机环境探测与三条配置路径
  await clickPastReconnect(win.locator('.app-menu-trigger', { hasText: '帮助' }))
  await clickPastReconnect(win.locator('.app-menu-item', { hasText: '首次使用引导' }))
  const onboarding = win.locator('.onboarding-dialog')
  await expect(onboarding).toBeVisible()
  if (await onboarding.locator('.onboarding-done').isVisible()) {
    // 已配置过模型的机器上：直接显示「模型已就绪」完成态
    await expect(onboarding).toContainText('模型已就绪')
  } else {
    await expect(onboarding).toContainText('本地模型')
    await expect(onboarding).toContainText('云端 API')
    await expect(onboarding).toContainText('局域网 Runtime')
    await expect(onboarding.locator('.onboarding-detect-grid')).toContainText('内存', { timeout: 15000 })
  }
  await clickPastReconnect(onboarding.locator('button[title="关闭"]'))
  await expect(onboarding).toBeHidden()

  // 产物中心：侧栏入口打开统一资产库页面
  await clickPastReconnect(win.locator('.sidebar .nav-item', { hasText: '产物' }))
  const hub = win.locator('.asset-hub')
  await expect(hub).toBeVisible()
  await expect(hub).toContainText('产物中心')
  await clickPastReconnect(hub.locator('button[title="关闭"]'))
  await expect(hub).toBeHidden()

  // 关于页：展示更新通道与当前环境更新状态
  await clickPastReconnect(win.locator('.app-menu-trigger', { hasText: '帮助' }))
  await clickPastReconnect(win.locator('.app-menu-item', { hasText: '关于 Haoyue' }))
  const about = win.locator('.about-dialog')
  await expect(about).toBeVisible()
  await expect(about).toContainText('更新通道')
  await expect(about.locator('.about-update-panel')).toBeVisible()
  await clickPastReconnect(about.locator('button[title="关闭"]'))
  await expect(about).toBeHidden()
})