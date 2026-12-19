import { defineConfig } from '@playwright/test'

/**
 * 桌面端 E2E 冒烟（Playwright Electron）：验证「构建产物能被真实拉起 + 首屏可交互」。
 * 运行前需要先 pnpm build（out/main/index.js 与 out/renderer/index.html）。
 * 与 vitest 单测分开：单测不启动 Electron，e2e 走真实主进程 + preload + 渲染进程。
 */
export default defineConfig({
  testDir: './e2e',
  timeout: 120_000,
  expect: { timeout: 15_000 },
  fullyParallel: false,
  workers: 1,
  retries: 0,
  reporter: [['list']]
})