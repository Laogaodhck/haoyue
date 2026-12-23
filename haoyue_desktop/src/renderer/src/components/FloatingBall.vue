<script setup lang="ts">
/**
 * 豆包式桌面悬浮球：独立透明小窗（Electron）/ WebviewWindow（Tauri）。
 * 外圈可拖动（Electron 用 -webkit-app-region，Tauri 用 data-tauri-drag-region），
 * 中心按钮点击打开并聚焦主窗口。
 */
interface BallApi {
  openMain?: () => void
}

async function openMain(): Promise<void> {
  const electronApi = (window as unknown as { haoyueBall?: BallApi }).haoyueBall
  if (electronApi?.openMain) {
    electronApi.openMain()
    return
  }
  try {
    const { invoke } = await import('@tauri-apps/api/core')
    await invoke('floating_ball_open_main')
  } catch {
    /* 非桌面壳环境（例如浏览器直接打开）忽略 */
  }
}
</script>

<template>
  <div class="ball-shell" data-tauri-drag-region title="拖动调整位置，点击打开浩玥">
    <button type="button" class="ball-button" aria-label="打开 Haoyue 主窗口" @click="openMain">
      <span class="ball-glyph">玥</span>
    </button>
  </div>
</template>

<style>
html,
body,
#ball-app {
  width: 100%;
  height: 100%;
  margin: 0;
  padding: 0;
  background: transparent;
  overflow: hidden;
  user-select: none;
}
</style>

<style scoped>
.ball-shell {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 64px;
  height: 64px;
  border-radius: 50%;
  background: linear-gradient(145deg, #3b82f6, #1d4ed8);
  box-shadow: 0 6px 18px rgba(29, 78, 216, 0.35);
  -webkit-app-region: drag;
  cursor: grab;
}

.ball-button {
  display: flex;
  align-items: center;
  justify-content: center;
  width: 44px;
  height: 44px;
  border: 0;
  border-radius: 50%;
  background: rgba(255, 255, 255, 0.16);
  color: #ffffff;
  font-size: 18px;
  font-weight: 700;
  line-height: 1;
  cursor: pointer;
  -webkit-app-region: no-drag;
}

.ball-button:hover,
.ball-button:focus-visible {
  background: rgba(255, 255, 255, 0.28);
  outline: none;
}

.ball-glyph {
  pointer-events: none;
}
</style>
