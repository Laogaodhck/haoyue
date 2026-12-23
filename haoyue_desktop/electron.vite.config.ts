import { resolve } from 'node:path'
import { defineConfig, externalizeDepsPlugin } from 'electron-vite'
import vue from '@vitejs/plugin-vue'

export default defineConfig({
  main: {
    plugins: [externalizeDepsPlugin()]
  },
  preload: {
    plugins: [externalizeDepsPlugin()],
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/preload/index.ts'),
          // 悬浮球独立窗口使用最小预加载脚本，只暴露打开主窗口。
          ball: resolve('src/preload/ball.ts')
        },
        output: {
          format: 'cjs',
          entryFileNames: '[name].cjs'
        }
      }
    }
  },
  renderer: {
    resolve: {
      alias: {
        '@renderer': resolve('src/renderer/src'),
        '@shared': resolve('src/shared')
      }
    },
    plugins: [
      // <webview> 是 Electron 的宿主自定义元素，不是 Vue 组件——不声明为自定义元素时
      // 模板编译会把它当未解析组件处理（运行期告警且属性/事件绑定语义不同）。
      vue({ template: { compilerOptions: { isCustomElement: (tag) => tag === 'webview' } } })
    ],
    build: {
      rollupOptions: {
        input: {
          index: resolve('src/renderer/index.html'),
          // Tauri 审批弹窗 / 边缘浮层独立窗口也走 Vite 打包，以便使用 @tauri-apps/api 模块。
          approval: resolve('src/renderer/approval.html'),
          overlay: resolve('src/renderer/overlay.html'),
          ball: resolve('src/renderer/ball.html')
        }
      }
    }
  }
})
