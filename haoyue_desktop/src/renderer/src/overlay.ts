/**
 * 边缘浮层独立页脚本（Tauri 原生窗口）。
 * 状态由 Rust 侧驱动：每次显示/隐藏都会广播 `overlay:active`；
 * 页面刚创建完成时主动查询一次当前状态，避免错过事件。
 */
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

function setActive(active: boolean): void {
  document.body.classList.toggle('active', Boolean(active))
}

void listen<boolean>('overlay:active', (event) => setActive(event.payload))
void invoke<boolean>('overlay_active')
  .then(setActive)
  .catch(() => undefined)
