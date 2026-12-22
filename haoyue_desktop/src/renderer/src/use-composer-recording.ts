import { ref, type Ref } from 'vue'
import { isSpeechUnavailableError, startRecording, transcribeAudio, type RecordingSession } from './speech-client'

/**
 * 输入框里的语音输入：点一下开录，再点停止并转写，转写结果追加到已有文本后面。
 *
 * 会话与计时器都必须是单实例，组件卸载时统一释放；转写失败按「未配置语音服务」
 * 和「其他错误」分开提示，前者引导去设置页填 Key。
 */
export interface ComposerRecordingOptions {
  value: Ref<string>
  notice: Ref<string>
  disabled: () => boolean
  busy: () => boolean
  /** 文本变化后重算高度。 */
  onTranscribed: () => void
}

export function useComposerRecording(options: ComposerRecordingOptions) {
  const recording = ref(false)
  const recordingBusy = ref(false)
  const recordingSeconds = ref(0)
  let session: RecordingSession | null = null
  let timer: number | undefined

  async function stopAndTranscribe(): Promise<void> {
    const active = session
    if (!active) return
    session = null
    recording.value = false
    if (timer !== undefined) window.clearInterval(timer)
    timer = undefined
    recordingBusy.value = true
    options.notice.value = '正在转写语音…'
    try {
      const wavBase64 = await active.stop()
      const text = await transcribeAudio(wavBase64)
      options.value.value = (options.value.value.trim() ? options.value.value.trim() + ' ' : '') + text
      options.notice.value = '语音已转写为文本。'
      window.setTimeout(() => {
        if (options.notice.value === '语音已转写为文本。') options.notice.value = ''
      }, 3000)
      options.onTranscribed()
    } catch (error) {
      options.notice.value = isSpeechUnavailableError(error)
        ? '尚未配置语音服务（speech.apiKey）。请到「设置 → 语音服务」填写火山方舟语音 Key。'
        : error instanceof Error
          ? error.message
          : '语音转写失败'
    } finally {
      recordingBusy.value = false
    }
  }

  async function toggle(): Promise<void> {
    if (options.disabled() || options.busy() || recordingBusy.value) return
    if (recording.value) {
      await stopAndTranscribe()
      return
    }
    options.notice.value = ''
    try {
      session = startRecording()
    } catch (error) {
      options.notice.value = error instanceof Error ? error.message : '无法启动录音'
      return
    }
    recording.value = true
    recordingSeconds.value = 0
    timer = window.setInterval(() => {
      recordingSeconds.value = session?.seconds() ?? 0
    }, 500)
  }

  function dispose(): void {
    if (timer !== undefined) {
      window.clearInterval(timer)
      timer = undefined
    }
    if (session) {
      session.stop().catch(() => undefined)
      session = null
    }
  }

  return { recording, recordingBusy, recordingSeconds, toggle, dispose }
}
