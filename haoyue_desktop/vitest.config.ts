import vue from '@vitejs/plugin-vue'
import { defineConfig } from 'vitest/config'

// vitest 独立配置：默认 node 环境跑纯逻辑用例；组件测试（.vue）用文件级
// `// @vitest-environment jsdom` 切换，避免 jsdom 全局开销拖慢既有 269 个用例。
export default defineConfig({
  plugins: [vue()],
  test: {
    include: ['src/**/*.test.ts', 'src/**/*.test.tsx'],
    coverage: {
      provider: 'v8',
      reporter: ['text-summary', 'lcov'],
      include: ['src/**/*.{ts,vue}'],
      exclude: ['src/**/*.test.ts', 'src/**/*.test.tsx', 'src/shared/daemon-contract.gen.ts'],
      // 基线门槛：2026-12-23 实测 lines 40.55% / branches 35.85% / functions 33.49% / statements 38.94%，
      // 覆盖范围含全部 .ts/.vue；门槛取整数下界防回退，新增代码需自带测试以维持/提升覆盖率。
      thresholds: {
        lines: 40,
        branches: 35,
        functions: 33,
        statements: 38
      }
    }
  },
})
