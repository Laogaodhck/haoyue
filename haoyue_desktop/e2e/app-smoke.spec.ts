import { test, expect, _electron as electron, type ElectronApplication, type Page } from '@playwright/test'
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

test.beforeAll(async () => {
  userDataDir = mkdtempSync(join(tmpdir(), 'haoyue-e2e-'))
  app = await electron.launch({
    args: ['.', `--user-data-dir=${userDataDir}`],
    cwd: DESKTOP_DIR,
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
  await win.locator('.account-row').click()
  const dialog = win.locator('.settings-dialog')
  await expect(dialog).toBeVisible()

  const items = win.locator('.settings-nav-item')
  expect(await items.count()).toBe(SETTINGS_SECTIONS.length)

  for (let index = 0; index < SETTINGS_SECTIONS.length; index++) {
    const item = items.nth(index)
    await expect(item).toContainText(SETTINGS_SECTIONS[index])
    await item.click()
    await expect(item).toHaveClass(/active|selected|is-active/)
  }
})

test('模型与提供商：打开「新增提供商」弹窗并取消', async () => {
  if (!(await win.locator('.settings-dialog').isVisible())) {
    await win.locator('.account-row').click()
  }
  await win.locator('.settings-nav-item', { hasText: '模型与提供商' }).click()
  await win.locator('.settings-dialog').getByRole('button', { name: '模型提供商' }).click()

  const editor = win.locator('.provider-editor-dialog')
  await expect(editor).toBeVisible()
  await editor.getByRole('button', { name: '取消' }).click()
  await expect(editor).toBeHidden()
})