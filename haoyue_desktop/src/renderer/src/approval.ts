/**
 * 审批弹窗独立页脚本（Tauri 原生窗口）。
 * 通过 `@tauri-apps/api` 模块调用 Rust 命令与事件，不依赖 `withGlobalTauri` 注入的全局对象。
 */
import { invoke } from '@tauri-apps/api/core'
import { listen } from '@tauri-apps/api/event'

interface ApprovalPayload {
  callId?: string
  tool?: string
  body?: string
}

const currentRef: { value: ApprovalPayload | null } = { value: null }
let busy = false
const toolEl = document.getElementById('tool') as HTMLElement
const bodyEl = document.getElementById('body') as HTMLElement
const reasonEl = document.getElementById('reason') as HTMLElement
const allowBtn = document.getElementById('allow') as HTMLButtonElement
const denyBtn = document.getElementById('deny') as HTMLButtonElement
const openBtn = document.getElementById('open-main') as HTMLButtonElement

function setBusy(next: boolean): void {
  busy = next
  allowBtn.disabled = next
  denyBtn.disabled = next
  openBtn.disabled = next
}

function render(payload: ApprovalPayload): void {
  if (!payload || !payload.callId) return
  currentRef.value = payload
  toolEl.textContent = payload.tool || '工具调用'
  bodyEl.textContent = payload.body || '需要你的审批'
  reasonEl.textContent = ''
  reasonEl.title = ''
  setBusy(false)
}

function respond(approve: boolean): void {
  const current = currentRef.value
  if (!current || busy) return
  const callId = current.callId
  setBusy(true)
  void invoke('approval_respond', { callId, approve })
    .catch(() => {
      /* 与 Electron 通知按钮一致：转发失败时不阻塞，用户可在主窗口重新处理 */
    })
    .then(() => {
      currentRef.value = null
      setBusy(false)
    })
}

allowBtn.addEventListener('click', () => respond(true))
denyBtn.addEventListener('click', () => respond(false))
openBtn.addEventListener('click', () => {
  if (!currentRef.value || busy) return
  setBusy(true)
  void invoke('approval_open_main')
    .catch(() => undefined)
    .then(() => {
      currentRef.value = null
      setBusy(false)
    })
})

// 窗口隐藏后再次弹出时复用同一页面：Rust 侧先存待审批内容再发事件，
// 页面通过事件实时刷新，同时在加载完成时主动拉取一次避免错过首条。
void listen<ApprovalPayload>('approval:current', (event) => render(event.payload))
void invoke<ApprovalPayload>('approval_current')
  .then(render)
  .catch(() => undefined)
